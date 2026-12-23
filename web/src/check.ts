import { checkRules } from '../../src/core/config.ts';
import { applyAction } from '../../src/core/engine.ts';
import { GitHubClient, GitHubError } from '../../src/core/github.ts';
import { decide } from '../../src/core/rules.ts';
import type { MuteAction, Rule, Thread } from '../../src/core/types.ts';
import { freshToken, seal } from './auth.ts';
import { nowMs, web, type Env, type Statement, type UserRow } from './env.ts';
import { PLANS, activeRules, planOf, type Plan } from './plans.ts';

/** Cloudflare's free plan allows about 10 ms of computing per run, so big checks are split into small steps. */
const MAX_REQUESTS = 16;
const MAX_PAGES = 2;
const LOCK_MS = 5 * 60_000;
const DAY = 86_400_000;

export async function lockUser(env: Env, userId: number): Promise<UserRow | null> {
  const now = nowMs(env);
  const got = await env.DB.prepare('UPDATE users SET locked_until = ? WHERE id = ? AND locked_until < ?').bind(now + LOCK_MS, userId, now).run();
  if (got.meta.changes !== 1) return null;
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
}
export const unlockUser = (env: Env, userId: number) =>
  env.DB.prepare('UPDATE users SET locked_until = 0 WHERE id = ?').bind(userId).run();

export async function clientFor(env: Env, user: UserRow): Promise<GitHubClient> {
  return new GitHubClient({
    token: await freshToken(env, user), fetch: web(env), now: () => new Date(nowMs(env)),
    maxRequests: MAX_REQUESTS, maxWaitMs: 20_000, sleep: env.sleep,
  });
}

/** The user's plan and team rules. Everyone in an active team gets the Team limits. */
export async function planFor(env: Env, user: UserRow): Promise<{ plan: Plan; teamRules: Rule[] }> {
  const team = await env.DB.prepare(
    `SELECT t.rules FROM team_members m JOIN teams t ON t.id = m.team_id JOIN users o ON o.id = t.owner_id
     WHERE m.user_id = ? AND o.plan = 'team'`,
  ).bind(user.id).first<{ rules: string }>();
  if (!team) return { plan: planOf(user.plan), teamRules: [] };
  const shared = checkRules(JSON.parse(team.rules)).filter((r) => r.enabled);
  return { plan: PLANS.team, teamRules: shared.map((r) => ({ ...r, id: `team:${r.id}` })) };
}

export function threadLink(thread: Thread): string {
  const base = `https://github.com/${thread.repository.full_name}`;
  const path = /\/(pulls|issues)\/(\d+)$/.exec(thread.subject.url ?? '');
  if (path) return `${base}/${path[1] === 'pulls' ? 'pull' : 'issues'}/${path[2]}`;
  return thread.subject.type === 'Release' ? `${base}/releases` : thread.subject.type === 'CheckSuite' ? `${base}/actions` : base;
}

/** Stops at once when the user pauses or changes rules while a check is running. */
class Interrupted extends Error {}
async function stillWanted(env: Env, user: UserRow): Promise<void> {
  const now = await env.DB.prepare('SELECT rules_version FROM users WHERE id = ?').bind(user.id).first();
  if (now?.rules_version !== user.rules_version) throw new Interrupted();
}

/** Marks waiting items as done once their undo time is over. */
async function finishWaiting(env: Env, client: GitHubClient, user: UserRow): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, thread_id, thread_updated_at, reason FROM events WHERE user_id = ? AND status = 'waiting' AND due_at <= ? ORDER BY due_at LIMIT 5`,
  ).bind(user.id, nowMs(env)).all();
  for (const row of results) {
    const snapshot = { id: row.thread_id, updated_at: row.thread_updated_at, reason: row.reason } as Thread;
    await stillWanted(env, user);
    const outcome = await applyAction(client, snapshot, 'done');
    await env.DB.prepare('UPDATE events SET status = ? WHERE id = ?').bind(outcome === 'muted' ? 'muted' : 'cancelled', row.id).run();
  }
}

/** GitHub sends no alert when a draft becomes ready, so we look ourselves. */
async function watchDrafts(env: Env, client: GitHubClient, user: UserRow): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, draft_url FROM events WHERE user_id = ? AND draft_url IS NOT NULL ORDER BY draft_checked_at LIMIT 4`,
  ).bind(user.id).all();
  for (const row of results) {
    const state = await client.draftState(row.draft_url);
    const now = nowMs(env);
    if (state === 'draft' || state === null) {
      await env.DB.prepare('UPDATE events SET draft_checked_at = ? WHERE id = ?').bind(now, row.id).run();
    } else {
      await env.DB.prepare('UPDATE events SET draft_url = NULL, ready_at = CASE WHEN ? THEN ? END WHERE user_id = ? AND draft_url = ?')
        .bind(state === 'ready' ? 1 : 0, now, user.id, row.draft_url).run();
    }
  }
}

async function sortInbox(env: Env, client: GitHubClient, user: UserRow, rules: Rule[]): Promise<void> {
  // Age rules can start to match while nothing changes on GitHub, so they always need the full list.
  const ageRules = rules.filter((r) => r.kind === 'older_than');
  // Something can be closed or merged without a new notification, so look at everything again once a day.
  const closedRule = rules.some((r) => r.kind === 'closed');
  const lookAgain = closedRule && nowMs(env) - (user.full_look_at ?? 0) >= DAY;
  const full = ageRules.length > 0 || lookAgain;
  const inbox = await client.list({
    maxPages: MAX_PAGES, before: user.resume_before, ifModifiedSince: user.resume_before || full ? null : user.last_modified,
  });
  if (inbox.notModified) return;
  const seen = new Map((await env.DB.prepare('SELECT thread_id, thread_updated_at, seen_at FROM seen_threads WHERE user_id = ?').bind(user.id).all())
    .results.map((r) => [r.thread_id as string, r]));
  const kept = new Set((await env.DB.prepare('SELECT thread_id FROM kept_threads WHERE user_id = ?').bind(user.id).all()).results.map((r) => r.thread_id as string));
  const now = nowMs(env);
  const oldest = inbox.threads.reduce<Thread | null>((min, t) => (!min || t.updated_at < min.updated_at ? t : min), null);
  // When starting from the top, reaching a thread we already know means everything older was checked before.
  const caughtUp = inbox.fromTop && !full && !!oldest && seen.get(oldest.id)?.thread_updated_at === oldest.updated_at;
  const looked: [string, string][] = [];
  const later: Statement[] = [];
  /** Saves many threads in one go, which is much lighter than one by one. */
  const save = async (extra: Statement[] = []) => {
    if (!looked.length && !later.length && !extra.length) return;
    await stillWanted(env, user);
    const list = JSON.stringify(looked);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO seen_threads (user_id, thread_id, thread_updated_at, seen_at)
         SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?) WHERE true
         ON CONFLICT (user_id, thread_id) DO UPDATE SET thread_updated_at = excluded.thread_updated_at, seen_at = excluded.seen_at`,
      ).bind(user.id, now, list),
      // New activity cancels an older plan to mark a thread as done.
      env.DB.prepare(
        `UPDATE events SET status = 'cancelled' WHERE user_id = ? AND status = 'waiting' AND EXISTS (
           SELECT 1 FROM json_each(?) WHERE json_extract(value, '$[0]') = events.thread_id AND json_extract(value, '$[1]') <> events.thread_updated_at)`,
      ).bind(user.id, list),
      ...later, ...extra,
    ]);
  };
  try {
    await look();
  } catch (error) {
    // Keep what was finished, unless the rules changed meanwhile.
    if (!(error instanceof Interrupted)) await save();
    throw error;
  }
  const truncated = inbox.truncated && !caughtUp;
  // One second later than the oldest, so items sharing that second are not skipped.
  user.resume_before = truncated && oldest ? new Date(Date.parse(oldest.updated_at) + 1000).toISOString().replace(/\.\d+Z/, 'Z') : null;
  // After finishing the tail of a large inbox, start from the top again.
  user.last_modified = truncated || !inbox.fromTop ? null : inbox.lastModified;
  // Saved together, so the place we reached always matches the threads we looked at.
  await save([env.DB.prepare('UPDATE users SET resume_before = ?, last_modified = ?, full_look_at = COALESCE(?, full_look_at) WHERE id = ? AND rules_version = ?')
    .bind(user.resume_before, user.last_modified, lookAgain && !truncated ? now : null, user.id, user.rules_version)]);

  async function look() {
    for (const thread of inbox.threads) {
      const last = seen.get(thread.id);
      if (last?.thread_updated_at === thread.updated_at) {
        const changed = Date.parse(thread.updated_at);
        const becameOld = ageRules.some((r) => {
          const limit = changed + (r.days ?? Infinity) * 86_400_000;
          return last.seen_at <= limit && now > limit;
        });
        const mayBeClosed = lookAgain && !thread.repository.private && /^(PullRequest|Issue)$/.test(thread.subject.type) && now - last.seen_at >= DAY;
        if (!becameOld && !mayBeClosed) continue;
      }
      const verdict = await decide(thread, rules, client.lookup(thread, user.login), { now: new Date(now), keepThreads: kept });
      if (verdict.action !== 'keep') {
        const waiting = verdict.action === 'done' && user.wait_minutes > 0;
        const status = user.apply ? (waiting ? 'waiting' : 'muted') : 'preview';
        const rule = rules.find((r) => r.id === verdict.ruleId);
        const record = env.DB.prepare(
          `INSERT INTO events (user_id, thread_id, thread_updated_at, reason, title, repo, link, action, why, status, due_at, draft_url, draft_checked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, thread_id, thread_updated_at) DO UPDATE SET action = excluded.action, why = excluded.why, status = excluded.status,
             due_at = excluded.due_at, draft_url = excluded.draft_url, reason = excluded.reason WHERE events.status IN ('cancelled', 'preview', 'waiting')`,
        ).bind(
          user.id, thread.id, thread.updated_at, thread.reason, await seal(env, user.id, thread.subject.title.slice(0, 300)), thread.repository.full_name,
          threadLink(thread), verdict.action, verdict.why, status, status === 'waiting' ? now + user.wait_minutes * 60_000 : null,
          user.apply && rule?.kind === 'drafts' ? thread.subject.url : null, now, now,
        );
        if (status === 'muted') {
          // Written down before GitHub is changed, so nothing is ever muted without a record.
          await stillWanted(env, user);
          await record.run();
          // A cancelled record is tried again on the next check.
          const cancel = () => env.DB.prepare(`UPDATE events SET status = 'cancelled' WHERE user_id = ? AND thread_id = ? AND thread_updated_at = ?`)
            .bind(user.id, thread.id, thread.updated_at).run();
          let outcome: 'muted' | 'changed';
          try {
            outcome = await applyAction(client, thread, verdict.action as MuteAction);
          } catch (error) {
            await cancel();
            throw error;
          }
          if (outcome === 'changed') {
            await cancel();
            continue;
          }
        } else {
          later.push(record);
        }
      }
      looked.push([thread.id, thread.updated_at]);
    }
  }
}

/** One background check for one user. "more" means it stopped at a limit and should continue right away. */
export async function checkUser(env: Env, userId: number): Promise<'done' | 'busy' | 'more'> {
  const user = await lockUser(env, userId);
  if (!user) return 'busy';
  const { plan, teamRules } = await planFor(env, user);
  let next = nowMs(env) + plan.checkMinutes * 60_000;
  let problem: string | null = null;
  let text: string | null = null;
  let more = false;
  try {
    const client = await clientFor(env, user);
    if (user.apply) await finishWaiting(env, client, user);
    const rules = [...activeRules(plan, checkRules(JSON.parse(user.rules))), ...teamRules];
    if (rules.some((r) => r.action !== 'keep')) await sortInbox(env, client, user, rules);
    more = user.resume_before !== null;
    if (user.apply) await watchDrafts(env, client, user);
  } catch (error) {
    if (error instanceof Interrupted) {
      // The new rules start from the beginning on the next check.
    } else if (!(error instanceof GitHubError)) {
      await unlockUser(env, userId);
      throw error;
    } else if (error.kind === 'budget') {
      more = true;
    } else {
      problem = error.kind === 'login' || error.kind === 'permission' ? error.kind : 'temporary';
      text = error.message;
      if (error.retryAt) next = Math.max(next, error.retryAt.getTime());
    }
  }
  const now = nowMs(env);
  // If the rules were changed during this check, the user must be looked at again from the start.
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET locked_until = 0, last_check_at = ?, problem = ?, problem_text = ?,
         next_check_at = CASE WHEN rules_version = ? THEN ? ELSE 0 END,
         last_modified = CASE WHEN rules_version = ? THEN ? END,
         resume_before = CASE WHEN rules_version = ? THEN ? END
       WHERE id = ?`,
    ).bind(now, problem, text, user.rules_version, next, user.rules_version, user.last_modified, user.rules_version, user.resume_before, userId),
    env.DB.prepare(`DELETE FROM seen_threads WHERE user_id = ? AND (seen_at < ? OR (SELECT rules_version FROM users WHERE id = ?) <> ?)`)
      .bind(userId, now - 60 * 86_400_000, userId, user.rules_version),
    env.DB.prepare(`DELETE FROM events WHERE user_id = ? AND created_at < ? AND status <> 'waiting'`).bind(userId, now - plan.historyDays * 86_400_000),
  ]);
  return more ? 'more' : 'done';
}

/** Finds everyone whose next check is due. People who must sign in again are skipped. */
export async function queueDueChecks(env: Env): Promise<number> {
  const now = nowMs(env);
  const { results } = await env.DB.prepare(
    `SELECT id FROM users WHERE next_check_at <= ? AND locked_until < ? AND (problem IS NULL OR problem = 'temporary') ORDER BY next_check_at LIMIT 1000`,
  ).bind(now, now).all<{ id: number }>();
  for (let i = 0; i < results.length; i += 100) {
    await env.CHECKS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { userId: r.id } })));
  }
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  return results.length;
}
