import { RuleError, checkRules, parseSentence } from '../../src/core/config.ts';
import { GitHubError } from '../../src/core/github.ts';
import { describeRule } from '../../src/core/rules.ts';
import { currentUser, finishLogin, logout, revokeAccess, startLogin, unseal } from './auth.ts';
import { providerFor, startCheckout } from './billing.ts';
import { checkUser, clientFor, lockUser, planFor, queueDueChecks, unlockUser } from './check.ts';
import { randomText, sha256 } from './crypto.ts';
import { nowMs, type Env, type UserRow } from './env.ts';
import { PLANS, checkPlan } from './plans.ts';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

async function readBody(request: Request): Promise<Record<string, any>> {
  const text = await request.text();
  if (text.length > 100_000) throw new HttpError(413, 'That is too much at once.');
  try {
    const body = JSON.parse(text || '{}');
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) return body;
  } catch { /* handled below */ }
  throw new HttpError(400, 'We could not read that request.');
}

/** Changing rules means every unread thread must be looked at again. */
const restart = (env: Env, where: string, ...values: unknown[]) => [
  env.DB.prepare(`DELETE FROM seen_threads WHERE user_id IN (SELECT id FROM users WHERE ${where})`).bind(...values),
  env.DB.prepare(`DELETE FROM events WHERE status = 'preview' AND user_id IN (SELECT id FROM users WHERE ${where})`).bind(...values),
  env.DB.prepare(`UPDATE events SET status = 'cancelled' WHERE status = 'waiting' AND user_id IN (SELECT id FROM users WHERE ${where})`).bind(...values),
  env.DB.prepare(`UPDATE users SET rules_version = rules_version + 1, last_modified = NULL, resume_before = NULL, next_check_at = 0 WHERE ${where}`).bind(...values),
];

async function overview(env: Env, user: UserRow) {
  const { plan } = await planFor(env, user);
  const counts = await env.DB.prepare(
    `SELECT COUNT(CASE WHEN status = 'muted' THEN 1 END) AS muted, COUNT(CASE WHEN status = 'waiting' THEN 1 END) AS waiting,
       COUNT(CASE WHEN status = 'preview' THEN 1 END) AS preview,
       COUNT(CASE WHEN status = 'muted' AND created_at > ? THEN 1 END) AS week FROM events WHERE user_id = ?`,
  ).bind(nowMs(env) - 7 * 86_400_000, user.id).first();
  const team = await env.DB.prepare(
    `SELECT t.id, t.name, t.owner_id, t.rules, o.plan AS owner_plan, (SELECT COUNT(*) FROM team_members x WHERE x.team_id = t.id) AS members
     FROM team_members m JOIN teams t ON t.id = m.team_id JOIN users o ON o.id = t.owner_id WHERE m.user_id = ?`,
  ).bind(user.id).first();
  return {
    login: user.login, plan, interest: user.interest, paymentsOpen: providerFor(env) !== null, apply: user.apply === 1, waitMinutes: user.wait_minutes,
    rules: JSON.parse(user.rules), problem: user.problem ? { kind: user.problem, text: user.problem_text } : null,
    lastCheckAt: user.last_check_at, nextCheckAt: user.next_check_at, checking: user.locked_until > nowMs(env), counts,
    team: team && { name: team.name, owner: team.owner_id === user.id, active: team.owner_plan === 'team', members: team.members, rules: JSON.parse(team.rules) },
  };
}

async function undo(env: Env, user: UserRow, eventId: number) {
  const event = await env.DB.prepare('SELECT * FROM events WHERE id = ? AND user_id = ?').bind(eventId, user.id).first();
  if (!event) throw new HttpError(404, 'We could not find that item. It may have been removed from your history.');
  if (event.status === 'undone') return { message: 'This was already undone.' };
  if (event.status !== 'waiting' && event.status !== 'muted') throw new HttpError(409, 'Nothing was changed for this item, so there is nothing to undo.');
  // Taking the lock first means a background check cannot finish the item while we undo it.
  const locked = await lockUser(env, user.id);
  if (!locked) throw new HttpError(409, 'A check is running right now. Please try again in a few seconds.');
  try {
    const now = await env.DB.prepare('SELECT status FROM events WHERE id = ?').bind(eventId).first();
    const wasWaiting = now?.status === 'waiting';
    if (!wasWaiting && event.action === 'unsubscribe') await (await clientFor(env, locked)).subscribe(event.thread_id);
    await env.DB.batch([
      env.DB.prepare('INSERT INTO kept_threads (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(user.id, event.thread_id),
      env.DB.prepare(`UPDATE events SET status = 'undone', draft_url = NULL WHERE user_id = ? AND thread_id = ? AND (id = ? OR status = 'waiting')`)
        .bind(user.id, event.thread_id, eventId),
    ]);
    if (wasWaiting) return { message: 'Undone. It never left your inbox, and we will leave it alone.' };
    if (event.action === 'unsubscribe') return { message: 'You are subscribed again, and we will leave it alone.' };
    if (event.action === 'read') return { message: 'It is still in your GitHub inbox, marked as read. We will leave it alone from now on.' };
    return {
      message: 'We will leave it alone from now on. GitHub does not let apps move it back, but you can with one click.',
      link: 'https://github.com/notifications?query=is%3Adone',
    };
  } finally {
    await unlockUser(env, user.id);
  }
}

async function teamAction(env: Env, user: UserRow, method: string, path: string, body: Record<string, any>) {
  const own = await env.DB.prepare('SELECT * FROM teams WHERE owner_id = ?').bind(user.id).first();
  const members = 'id IN (SELECT user_id FROM team_members WHERE team_id = ?)';
  if (method === 'POST' && path === '/api/team') {
    if (user.plan !== 'team') throw new HttpError(402, 'Shared team rules are part of the Team plan.');
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 60) throw new HttpError(400, 'Give your team a name of up to 60 letters.');
    const member = await env.DB.prepare('SELECT 1 FROM team_members WHERE user_id = ?').bind(user.id).first();
    if (own || member) throw new HttpError(409, 'You are already in a team.');
    await env.DB.batch([
      env.DB.prepare('INSERT INTO teams (name, owner_id) VALUES (?, ?)').bind(name, user.id),
      env.DB.prepare('INSERT INTO team_members (user_id, team_id) SELECT ?, id FROM teams WHERE owner_id = ?').bind(user.id, user.id),
    ]);
    return { message: 'Your team is ready.' };
  }
  if (method === 'POST' && path === '/api/team/join') {
    const team = await env.DB.prepare(`SELECT t.id FROM teams t JOIN users o ON o.id = t.owner_id WHERE t.invite_hash = ? AND o.plan = 'team'`)
      .bind(await sha256(String(body.code ?? ''))).first();
    if (!team) throw new HttpError(404, 'This invite link does not work any more. Ask your team for a new one.');
    const joined = await env.DB.prepare('INSERT INTO team_members (user_id, team_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(user.id, team.id).run();
    if (joined.meta.changes !== 1) throw new HttpError(409, 'You are already in a team. Leave it first.');
    await env.DB.batch(restart(env, 'id = ?', user.id));
    return { message: 'You joined the team. Its rules now work for you too.' };
  }
  if (method === 'POST' && path === '/api/team/leave') {
    if (own) {
      await env.DB.batch([...restart(env, members, own.id), env.DB.prepare('DELETE FROM team_members WHERE team_id = ?').bind(own.id), env.DB.prepare('DELETE FROM teams WHERE id = ?').bind(own.id)]);
      return { message: 'The team was closed.' };
    }
    await env.DB.batch([env.DB.prepare('DELETE FROM team_members WHERE user_id = ?').bind(user.id), ...restart(env, 'id = ?', user.id)]);
    return { message: 'You left the team.' };
  }
  if (!own) throw new HttpError(403, 'Only the team owner can do that.');
  if (user.plan !== 'team') throw new HttpError(402, 'Shared team rules are part of the Team plan.');
  if (method === 'POST' && path === '/api/team/invite') {
    const code = randomText(18);
    await env.DB.prepare('UPDATE teams SET invite_hash = ? WHERE id = ?').bind(await sha256(code), own.id).run();
    return { link: `${env.SITE_URL}/app#join=${code}`, message: 'New invite link made. The old one no longer works.' };
  }
  if (method === 'PUT' && path === '/api/team/rules') {
    const rules = checkRules(body.rules);
    checkPlan(PLANS.team, rules);
    await env.DB.batch([env.DB.prepare('UPDATE teams SET rules = ? WHERE id = ?').bind(JSON.stringify(rules), own.id), ...restart(env, members, own.id)]);
    return { message: 'Team rules saved.' };
  }
  throw new HttpError(404, 'Not found.');
}

async function api(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  // Only our own pages may change anything.
  if (method !== 'GET' && request.headers.get('origin') !== env.SITE_URL) throw new HttpError(403, 'This request did not come from our site.');
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'Please sign in first.');
  const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(request);

  if (method === 'GET' && path === '/api/me') return json(await overview(env, user));
  if (method === 'GET' && path === '/api/events') {
    const query = new URL(request.url).searchParams;
    const before = Number(query.get('before')) || Number.MAX_SAFE_INTEGER;
    const filter = query.get('show') === 'ready' ? 'AND ready_at IS NOT NULL' : `AND status <> 'cancelled'`;
    const { results } = await env.DB.prepare(`SELECT * FROM events WHERE user_id = ? AND id < ? ${filter} ORDER BY id DESC LIMIT 51`).bind(user.id, before).all();
    const events = await Promise.all(results.slice(0, 50).map(async (e) => ({
      id: e.id, title: await unseal(env, user.id, e.title).catch(() => '(title not available)'), repo: e.repo, link: e.link, action: e.action, why: e.why,
      status: e.status, dueAt: e.due_at, readyAt: e.ready_at, at: e.created_at,
    })));
    return json({ events, more: results.length > 50 });
  }
  if (method === 'POST' && path === '/api/parse') {
    const rule = parseSentence(String(body.text ?? ''));
    return json({ rule, description: describeRule({ ...rule, id: 'new' }) });
  }
  if (method === 'PUT' && path === '/api/rules') {
    const rules = checkRules(body.rules);
    checkPlan((await planFor(env, user)).plan, rules);
    await env.DB.batch([env.DB.prepare('UPDATE users SET rules = ? WHERE id = ?').bind(JSON.stringify(rules), user.id), ...restart(env, 'id = ?', user.id)]);
    await env.CHECKS.send({ userId: user.id });
    return json({ message: 'Saved.' });
  }
  if (method === 'PUT' && path === '/api/settings') {
    const apply = body.apply ?? user.apply === 1;
    const wait = body.waitMinutes ?? user.wait_minutes;
    if (typeof apply !== 'boolean' || ![0, 10, 60, 360, 1440].includes(wait)) throw new HttpError(400, 'That setting is not valid.');
    const changed = apply !== (user.apply === 1);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET apply = ?, wait_minutes = ? WHERE id = ?').bind(apply ? 1 : 0, wait, user.id),
      ...(changed ? restart(env, 'id = ?', user.id) : []),
    ]);
    if (changed) await env.CHECKS.send({ userId: user.id });
    return json({ message: changed ? (apply ? 'NotiHush is on.' : 'Paused. Nothing will be changed.') : 'Saved.' });
  }
  if (method === 'POST' && path === '/api/check') {
    if (user.problem === 'login') throw new HttpError(409, 'Please sign in again first.');
    const wait = (user.last_check_at ?? 0) + 60_000 - nowMs(env);
    if (wait > 0) throw new HttpError(429, `We just checked. You can check again in ${Math.ceil(wait / 1000)} seconds.`);
    await env.CHECKS.send({ userId: user.id });
    return json({ message: 'Checking now.' });
  }
  const undoing = /^\/api\/events\/(\d{1,15})\/undo$/.exec(path);
  if (method === 'POST' && undoing) return json(await undo(env, user, Number(undoing[1])));
  if (method === 'POST' && path === '/api/interest') {
    if (body.plan !== 'pro' && body.plan !== 'team') throw new HttpError(400, 'Choose Pro or Team.');
    await env.DB.prepare('UPDATE users SET interest = ? WHERE id = ?').bind(body.plan, user.id).run();
    return json({ message: 'Thanks! Paid plans are not open yet. We have noted your interest.' });
  }
  if (method === 'POST' && path === '/api/upgrade') {
    if (body.plan !== 'pro' && body.plan !== 'team') throw new HttpError(400, 'Choose Pro or Team.');
    const link = await startCheckout(env, user, body.plan);
    if (!link) throw new HttpError(409, 'Paid plans are not open yet.');
    return json({ link });
  }
  if (path === '/api/team' || path.startsWith('/api/team/')) return json(await teamAction(env, user, method, path, body));
  if (method === 'POST' && path === '/api/logout') return json({ message: 'Signed out.' }, 200, { 'Set-Cookie': await logout(request, env) });
  if (method === 'DELETE' && path === '/api/account') {
    const locked = await lockUser(env, user.id);
    if (!locked) throw new HttpError(409, 'A check is running right now. Please try again in a few seconds.');
    const token = await unseal(env, user.id, locked.token).catch(() => null);
    const revoked = token ? await revokeAccess(env, token) : false;
    const own = await env.DB.prepare('SELECT id FROM teams WHERE owner_id = ?').bind(user.id).first();
    await env.DB.batch([
      ...(own ? restart(env, 'id IN (SELECT user_id FROM team_members WHERE team_id = ?)', own.id) : []),
      ...(own ? [env.DB.prepare('DELETE FROM team_members WHERE team_id = ?').bind(own.id), env.DB.prepare('DELETE FROM teams WHERE id = ?').bind(own.id)] : []),
      ...['team_members', 'sessions', 'events', 'kept_threads', 'seen_threads'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(user.id)),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    const message = revoked ? 'Your account and data were deleted.' : 'Your data was deleted. To be thorough, also remove NotiHush at github.com/settings/applications.';
    return json({ message }, 200, { 'Set-Cookie': '__Host-session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0' });
  }
  throw new HttpError(404, 'Not found.');
}

/** Messages from the payment provider. Closed while payments are off. */
async function paymentMessage(request: Request, env: Env): Promise<Response> {
  const provider = providerFor(env);
  if (!provider) throw new HttpError(404, 'Not found.');
  const change = await provider.readMessage(request);
  if (!change || !Object.hasOwn(PLANS, change.plan)) throw new HttpError(400, 'This message could not be verified.');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET plan = ? WHERE id = ?').bind(change.plan, change.userId),
    ...restart(env, 'id = ? OR id IN (SELECT m.user_id FROM team_members m JOIN teams t ON t.id = m.team_id WHERE t.owner_id = ?)', change.userId, change.userId),
  ]);
  return json({ ok: true });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      if (path === '/auth/login' && request.method === 'GET') return await startLogin(env);
      if (path === '/auth/callback' && request.method === 'GET') return await finishLogin(request, env);
      if (path === '/hooks/payments' && request.method === 'POST') return await paymentMessage(request, env);
      if (path.startsWith('/api/')) return await api(request, env, path);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (error instanceof RuleError) return json({ error: error.message }, 400);
      if (error instanceof GitHubError) return json({ error: error.message }, 502);
      // Only the kind of error is logged, never its content.
      console.error('unexpected', path.replace(/\d+/g, 'N'), (error as Error)?.name);
      return json({ error: 'Something went wrong on our side. Please try again.' }, 500);
    }
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await queueDueChecks(env);
  },
  async queue(batch: { messages: { body: { userId: number }; ack(): void; retry(options?: { delaySeconds: number }): void }[] }, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        // Large inboxes are handled in several short runs, one after the other.
        if ((await checkUser(env, message.body.userId)) === 'more') await env.CHECKS.send({ userId: message.body.userId });
        message.ack();
      } catch (error) {
        console.error('check failed', (error as Error)?.name);
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};
