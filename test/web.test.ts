import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../web/src/index.ts';
import { checkUser, queueDueChecks } from '../web/src/check.ts';
import { decrypt, encrypt, randomText } from '../web/src/crypto.ts';
import type { Database, Env, Statement } from '../web/src/env.ts';
import { FakeGitHub, NOW, bot, daysAgo, human, thread } from './fake-github.ts';

const SITE = 'https://notihush.test';
const MINUTE = 60_000;

/** Cloudflare's database is SQLite, so Node's built-in SQLite can stand in for it. */
function database(): Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const file of ['0001_start.sql', '0002_full_look.sql']) raw.exec(readFileSync(new URL(`../web/migrations/${file}`, import.meta.url), 'utf8'));
  const prepare = (sql: string, values: any[] = []): Statement => ({
    bind: (...next: unknown[]) => prepare(sql, next as any[]),
    first: async () => (raw.prepare(sql).get(...values) ?? null) as any,
    all: async () => ({ results: raw.prepare(sql).all(...values) as any[] }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...values).changes) } }),
  });
  return {
    raw, prepare: (sql) => prepare(sql),
    batch: async (list) => {
      raw.exec('BEGIN');
      try { for (const s of list) await s.run(); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}

function site() {
  const gh = new FakeGitHub();
  const DB = database();
  const queue: number[] = [];
  const clock = { now: NOW.getTime() };
  const oauth = { answer: { access_token: 'gho_first', scope: 'notifications' } as Record<string, unknown>, asked: [] as any[], revoked: 0 };
  let person = { id: 1, login: 'aman' };
  const env = {
    DB, SITE_URL: SITE, GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'client-secret', TOKEN_KEY: randomText(32),
    CHECKS: {
      send: async (b: { userId: number }) => void queue.push(b.userId),
      sendBatch: async (list: { body: { userId: number } }[]) => void queue.push(...list.map((m) => m.body.userId)),
    },
    ASSETS: { fetch: async () => new Response('page') },
    now: () => clock.now, sleep: async () => {},
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = String(input);
      if (url === 'https://github.com/login/oauth/access_token') {
        oauth.asked.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(oauth.answer));
      }
      if (url.includes('/applications/')) { oauth.revoked++; return new Response(null, { status: 204 }); }
      if (url.endsWith('/user')) return new Response(JSON.stringify(person));
      return gh.fetch(input as any, init);
    }) as unknown as typeof fetch,
  } satisfies Env;

  const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(SITE + path, init), env);
  async function signIn(who = person) {
    person = who;
    const start = await visit('/auth/login');
    const to = new URL(start.headers.get('location')!);
    const login = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const back = await visit(`/auth/callback?code=abc&state=${to.searchParams.get('state')}`, { headers: { cookie: login } });
    const session = back.headers.getSetCookie().find((c) => c.startsWith('__Host-session'))?.split(';')[0] ?? '';
    const call = async (method: string, path: string, body?: unknown): Promise<Record<string, any>> => {
      const res = await visit(path, { method, headers: { cookie: session, origin: SITE }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, ...(await res.json() as Record<string, any>) };
    };
    return { to, back, session, call };
  }
  /** Runs everything in the queue, like Cloudflare would. */
  async function drain() {
    let rounds = 0;
    while (queue.length && rounds++ < 500) {
      const userId = queue.shift()!;
      await worker.queue({ messages: [{ body: { userId }, ack() {}, retry() { throw new Error('retried'); } }] }, env);
    }
    return rounds;
  }
  const plan = (id: string, user = 1) => DB.raw.prepare('UPDATE users SET plan = ? WHERE id = ?').run(id, user);
  const row = (user = 1) => DB.raw.prepare('SELECT * FROM users WHERE id = ?').get(user) as any;
  return { gh, DB, env, queue, clock, oauth, visit, signIn, drain, plan, row };
}
/** A signed-in user with rules already saved and switched on. */
async function ready(rules: unknown[], options: { plan?: string; wait?: number } = {}) {
  const s = site();
  const me = await s.signIn();
  s.plan(options.plan ?? 'pro');
  assert.equal((await me.call('PUT', '/api/rules', { rules })).status, 200);
  assert.equal((await me.call('PUT', '/api/settings', { apply: true, waitMinutes: options.wait ?? 60 })).status, 200);
  s.queue.length = 0;
  return { ...s, ...me };
}

test('sign-in asks only for notifications, uses state and PKCE, and stores the token encrypted', async () => {
  const s = site();
  const { to, back, session, call } = await s.signIn();
  assert.equal(to.searchParams.get('scope'), 'notifications');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(back.headers.get('location'), `${SITE}/app`);
  assert.ok(back.headers.getSetCookie().every((c) => /Secure; HttpOnly; SameSite=Lax/.test(c)));
  assert.ok(s.oauth.asked[0].code_verifier.length >= 43);
  const stored = JSON.stringify([s.row(), s.DB.raw.prepare('SELECT * FROM sessions').all()]);
  assert.ok(!stored.includes('gho_first'));
  assert.ok(!stored.includes(session.split('=')[1]!));
  const me = await call('GET', '/api/me');
  assert.equal(me.login, 'aman');
  assert.equal(me.apply, false, 'new users start in preview');
  assert.ok(!JSON.stringify(me).includes('token'));
});

test('sign-in refuses a wrong state, a cancelled login and a missing permission', async () => {
  const s = site();
  const start = await s.visit('/auth/login');
  const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
  const state = new URL(start.headers.get('location')!).searchParams.get('state');
  const where = async (query: string, c = cookie) => (await s.visit(`/auth/callback?${query}`, { headers: { cookie: c } })).headers.get('location');
  assert.equal(await where('code=abc&state=wrong'), `${SITE}/?login=expired`);
  assert.equal(await where(`code=abc&state=${state}`, ''), `${SITE}/?login=expired`);
  assert.equal(await where(`error=access_denied&state=${state}`), `${SITE}/?login=cancelled`);
  s.oauth.answer = { access_token: 'x', scope: '' };
  assert.equal(await where(`code=abc&state=${state}`), `${SITE}/?login=permission`);
  s.oauth.answer = { error: 'bad_verification_code' };
  assert.equal(await where(`code=abc&state=${state}`), `${SITE}/?login=expired`);
  assert.equal(s.row(), undefined);
});

test('the API needs a session and rejects other websites', async () => {
  const s = site();
  assert.equal((await s.visit('/api/me')).status, 401);
  const { session } = await s.signIn();
  for (const origin of ['https://evil.example', undefined]) {
    const res = await s.visit('/api/settings', { method: 'PUT', headers: { cookie: session, ...(origin ? { origin } : {}) }, body: '{"apply":true}' });
    assert.equal(res.status, 403);
  }
  s.clock.now += 31 * 86_400_000;
  assert.equal((await s.visit('/api/me', { headers: { cookie: session } })).status, 401);
});

test('encryption: a token copied to another user cannot be opened', async () => {
  const key = randomText(32);
  const sealed = await encrypt(key, 'user:1', 'secret');
  assert.equal(await decrypt(key, 'user:1', sealed), 'secret');
  assert.notEqual(await encrypt(key, 'user:1', 'secret'), sealed);
  await assert.rejects(decrypt(key, 'user:2', sealed));
  await assert.rejects(decrypt(randomText(32), 'user:1', sealed));
});

test('preview first: shows what would happen, changes nothing, then works when switched on', async () => {
  const s = site();
  const { call } = await s.signIn();
  s.gh.add(thread({ title: 'Bump lodash' }), { user: bot() });
  await call('PUT', '/api/rules', { rules: ['mute all bots'] });
  await s.drain();
  const preview = await call('GET', '/api/events');
  assert.deepEqual(preview.events.map((e: any) => [e.title, e.status, e.why]), [['Bump lodash', 'preview', 'Only bots posted']]);
  assert.deepEqual(s.gh.writes(), []);
  assert.ok(!JSON.stringify(s.DB.raw.prepare('SELECT * FROM events').all()).includes('lodash'), 'titles are stored encrypted');
  await call('PUT', '/api/settings', { apply: true });
  await s.drain();
  assert.deepEqual((await call('GET', '/api/events')).events.map((e: any) => e.status), ['muted']);
  assert.equal(s.gh.writes().length, 1);
});

test('done waits, can be fully undone while waiting, then really happens', async () => {
  const s = await ready([{ kind: 'focus', action: 'done' }]);
  const a = s.gh.add(thread({ type: 'Release', title: 'A' }));
  const b = s.gh.add(thread({ type: 'Release', title: 'B' }));
  await checkUser(s.env, 1);
  assert.deepEqual(s.gh.writes(), []);
  const { events } = await s.call('GET', '/api/events');
  assert.ok(events.every((e: any) => e.status === 'waiting'));
  const undone = await s.call('POST', `/api/events/${events.find((e: any) => e.title === 'A').id}/undo`, {});
  assert.match(undone.message, /never left your inbox/);
  s.clock.now += 61 * MINUTE;
  await checkUser(s.env, 1);
  assert.ok(s.gh.done.has(b.id));
  assert.ok(!s.gh.done.has(a.id));
  s.clock.now += 61 * MINUTE;
  await checkUser(s.env, 1);
  assert.ok(!s.gh.done.has(a.id), 'undone items stay untouched for good');
});

test('new activity while waiting cancels the plan and is judged again', async () => {
  const s = await ready([{ kind: 'focus', action: 'done' }]);
  const t = s.gh.add(thread({ type: 'Issue' }), { user: human() });
  await checkUser(s.env, 1);
  s.gh.threads.set(t.id, { ...t, reason: 'mention', updated_at: daysAgo(0) });
  s.clock.now += 61 * MINUTE;
  await checkUser(s.env, 1);
  assert.deepEqual(s.gh.writes(), []);
  assert.equal((await s.call('GET', '/api/me')).counts.waiting, 0);
});

test('saving rules again does not leave waiting items stuck', async () => {
  const s = await ready([{ kind: 'focus', action: 'done' }]);
  const t = s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 1);
  await s.call('PUT', '/api/rules', { rules: [{ kind: 'focus', action: 'done' }] });
  await s.drain();
  s.clock.now += 61 * MINUTE;
  await checkUser(s.env, 1);
  assert.ok(s.gh.done.has(t.id));
});

test('pausing takes effect in the middle of a check', async () => {
  const s = await ready([{ kind: 'focus', action: 'read' }]);
  for (let i = 0; i < 5; i++) s.gh.add(thread({ type: 'Release' }));
  let paused = false;
  s.gh.intercept = (method) => {
    if (method === 'PATCH' && !paused) {
      paused = true;
      s.DB.raw.exec('UPDATE users SET apply = 0, rules_version = rules_version + 1');
    }
  };
  await checkUser(s.env, 1);
  assert.equal(s.gh.writes().length, 1);
});

test('undo for read, unsubscribe and finished items says honestly what is possible', async () => {
  for (const [action, message] of [['read', /still in your GitHub inbox/], ['unsubscribe', /subscribed again/], ['done', /does not let apps move it back/]] as const) {
    const s = await ready([{ kind: 'focus', action }], { wait: 0 });
    const t = s.gh.add(thread(), { user: human() });
    await checkUser(s.env, 1);
    const id = (await s.call('GET', '/api/events')).events[0].id;
    const answer = await s.call('POST', `/api/events/${id}/undo`, {});
    assert.match(answer.message, message);
    assert.ok(!s.gh.unsubscribed.has(t.id));
    assert.match((await s.call('POST', `/api/events/${id}/undo`, {})).message, /already undone/);
  }
});

test('people cannot see or undo each other\'s items', async () => {
  const s = await ready([{ kind: 'focus' }]);
  s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 1);
  const id = (await s.call('GET', '/api/events')).events[0].id;
  const other = await s.signIn({ id: 2, login: 'mallory' });
  assert.deepEqual((await other.call('GET', '/api/events')).events, []);
  assert.equal((await other.call('POST', `/api/events/${id}/undo`, {})).status, 404);
});

test('ready drafts appear in the dashboard once', async () => {
  const s = await ready(['mute drafts']);
  const t = s.gh.add(thread({ title: 'Login page' }), { user: human(), draft: true });
  await checkUser(s.env, 1);
  assert.deepEqual((await s.call('GET', '/api/events?show=ready')).events, []);
  s.gh.pages.set(t.subject.url!, { state: 'open', draft: false, user: human() });
  await checkUser(s.env, 1);
  const found = (await s.call('GET', '/api/events?show=ready')).events;
  assert.deepEqual(found.map((e: any) => [e.title, e.link]), [['Login page', `https://github.com/acme/website/pull/${t.id}`]]);
});

test('huge inbox: stays inside the request limit per run and still finishes', async () => {
  const s = await ready(['mute all bots', { kind: 'older_than', days: 30, action: 'read' }]);
  for (let i = 0; i < 700; i++) {
    const old = i % 10 === 0;
    s.gh.add(thread({ type: 'Release', updated_at: new Date(NOW.getTime() - (old ? 60 : 1) * 86_400_000 - i * 1000).toISOString() }));
  }
  for (let i = 0; i < 40; i++) s.gh.add(thread({ updated_at: new Date(NOW.getTime() - 86_400_000 * 2 - i * 1000).toISOString() }), { user: bot() });
  let most = 0;
  let before = 0;
  s.queue.push(1);
  while (s.queue.length) {
    s.queue.shift();
    before = s.gh.log.length;
    await worker.queue({ messages: [{ body: { userId: 1 }, ack() {}, retry() {} }] }, s.env);
    most = Math.max(most, s.gh.log.length - before);
    assert.ok(s.gh.log.length < 5000, 'must not loop forever');
  }
  assert.ok(most <= 16, `used ${most} requests in one run`);
  assert.equal([...s.gh.threads.values()].filter((t) => !t.unread).length, 70 + 40);
});

test('huge inbox: after the first full look, new activity is found without reading everything again', async () => {
  const s = await ready([{ kind: 'prereleases', action: 'read' }]);
  for (let i = 0; i < 700; i++) s.gh.add(thread({ type: 'Release', updated_at: new Date(NOW.getTime() - 86_400_000 - i * 1000).toISOString() }));
  // The oldest one is a pre-release, so finding it proves the first look reached the end.
  const last = s.gh.add(thread({ type: 'Release', updated_at: daysAgo(3) }), { prerelease: true });
  const runs = async () => {
    s.queue.length = 0;
    s.queue.push(1);
    const from = s.gh.log.length;
    let most = 0;
    while (s.queue.length) {
      s.queue.shift();
      const before = s.gh.log.length;
      await worker.queue({ messages: [{ body: { userId: 1 }, ack() {}, retry() {} }] }, s.env);
      most = Math.max(most, s.gh.log.length - before);
    }
    return { total: s.gh.log.length - from, most };
  };
  assert.ok((await runs()).most <= 16, 'small steps');
  assert.equal(s.gh.threads.get(last.id)!.unread, false);
  s.clock.now += 5 * MINUTE;
  const fresh = s.gh.add(thread({ type: 'Release', updated_at: new Date(s.clock.now).toISOString() }), { prerelease: true });
  const next = await runs();
  assert.equal(s.gh.threads.get(fresh.id)!.unread, false);
  assert.ok(next.total <= 6, `used ${next.total} requests`);
});

test('quiet inbox: the next check costs a single request', async () => {
  const s = await ready(['mute all bots']);
  s.gh.add(thread(), { user: human() });
  await checkUser(s.env, 1);
  s.gh.log = [];
  await checkUser(s.env, 1);
  assert.equal(s.gh.log.length, 1);
});

test('age rule: a notification that becomes old later is muted then, without any new activity', async () => {
  const s = await ready([{ kind: 'older_than', days: 30, action: 'read' }]);
  const t = s.gh.add(thread({ type: 'Release', updated_at: daysAgo(29) }));
  await checkUser(s.env, 1);
  await checkUser(s.env, 1);
  assert.equal(s.gh.threads.get(t.id)!.unread, true);
  s.clock.now += 2 * 86_400_000;
  await checkUser(s.env, 1);
  assert.equal(s.gh.threads.get(t.id)!.unread, false);
  assert.equal((await s.call('GET', '/api/events')).events.length, 1);
});

test('closed rule: something merged later without a new notification is found within a day, cheaply', async () => {
  const s = await ready([{ kind: 'closed', action: 'read' }], { plan: 'free' });
  const t = s.gh.add(thread({ updated_at: daysAgo(2) }), { user: human() });
  const run = async () => { const from = s.gh.log.length; await checkUser(s.env, 1); return s.gh.log.length - from; };
  await run();
  assert.equal(s.gh.threads.get(t.id)!.unread, true);
  s.gh.pages.set(t.subject.url!, { ...(s.gh.pages.get(t.subject.url!) as object), state: 'closed', merged: true });
  s.clock.now += 60 * MINUTE;
  assert.equal(await run(), 1, 'normal checks stay cheap');
  s.clock.now += 86_400_000;
  await run();
  assert.equal(s.gh.threads.get(t.id)!.unread, false);
});

test('closed rule: the daily look finishes a huge inbox in small steps', async () => {
  const s = await ready([{ kind: 'closed', action: 'read' }], { plan: 'free' });
  const all = Array.from({ length: 150 }, (_, i) => s.gh.add(thread({ updated_at: new Date(NOW.getTime() - 86_400_000 - i * 1000).toISOString() }), { user: human() }));
  const runs = async () => {
    let most = 0;
    s.queue.push(1);
    for (let n = 0; s.queue.length; n++) {
      assert.ok(n < 100, 'must not loop forever');
      s.queue.shift();
      const before = s.gh.log.length;
      await worker.queue({ messages: [{ body: { userId: 1 }, ack() {}, retry() {} }] }, s.env);
      most = Math.max(most, s.gh.log.length - before);
    }
    return most;
  };
  assert.ok((await runs()) <= 16);
  for (const t of all) s.gh.pages.set(t.subject.url!, { ...(s.gh.pages.get(t.subject.url!) as object), state: 'closed' });
  s.clock.now += 86_400_000 + 60 * MINUTE;
  assert.ok((await runs()) <= 16);
  assert.equal([...s.gh.threads.values()].filter((t) => t.unread).length, 0);
  s.gh.log.length = 0;
  s.clock.now += 60 * MINUTE;
  await runs();
  assert.equal(s.gh.log.length, 1, 'the daily look is over');
});

test('two checks at once: only one runs', async () => {
  const s = await ready(['mute all bots']);
  const results = await Promise.all([checkUser(s.env, 1), checkUser(s.env, 1)]);
  assert.deepEqual(results.sort(), ['busy', 'done']);
});

test('expired GitHub login: clear message, no more checks, fixed by signing in', async () => {
  const s = await ready(['mute all bots']);
  s.gh.intercept = () => new Response('{}', { status: 401 });
  await checkUser(s.env, 1);
  const me = await s.call('GET', '/api/me');
  assert.equal(me.problem.kind, 'login');
  assert.match(me.problem.text, /sign in again/);
  s.clock.now += 100 * MINUTE;
  assert.equal(await queueDueChecks(s.env), 0);
  s.gh.intercept = null;
  await s.signIn();
  assert.equal(await queueDueChecks(s.env), 1);
  await checkUser(s.env, 1);
  assert.equal(s.row().problem, null);
});

test('rate limit: waits until GitHub\'s time, and a half-finished item is completed later', async () => {
  const s = await ready([{ kind: 'focus', action: 'unsubscribe' }]);
  const t = s.gh.add(thread(), { user: human() });
  const reset = NOW.getTime() + 45 * MINUTE;
  s.gh.intercept = (method) => method === 'PATCH'
    ? new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset / 1000) } }) : undefined;
  await checkUser(s.env, 1);
  assert.ok(s.row().next_check_at >= reset);
  assert.equal((await s.call('GET', '/api/me')).problem.kind, 'temporary');
  s.gh.intercept = null;
  s.clock.now = reset + MINUTE;
  assert.equal(await queueDueChecks(s.env), 1);
  await checkUser(s.env, 1);
  assert.equal(s.gh.threads.get(t.id)!.unread, false);
  assert.deepEqual((await s.call('GET', '/api/events')).events.map((e: any) => e.status), ['muted']);
});

test('short-lived tokens are renewed before they expire, and a dead renewal asks for sign-in', async () => {
  const s = site();
  s.oauth.answer = { access_token: 'gho_first', refresh_token: 'ghr_one', expires_in: 28_800, scope: 'notifications' };
  const { call } = await s.signIn();
  await call('PUT', '/api/rules', { rules: ['mute all bots'] });
  s.clock.now += 7.9 * 60 * MINUTE;
  s.oauth.answer = { access_token: 'gho_second', refresh_token: 'ghr_two', expires_in: 28_800, scope: 'notifications' };
  await checkUser(s.env, 1);
  assert.deepEqual([s.oauth.asked.at(-1).grant_type, s.oauth.asked.at(-1).refresh_token], ['refresh_token', 'ghr_one']);
  assert.equal(await decrypt(s.env.TOKEN_KEY, 'user:1', s.row().token), 'gho_second');
  assert.equal(await decrypt(s.env.TOKEN_KEY, 'user:1', s.row().refresh_token), 'ghr_two');
  s.clock.now += 9 * 60 * MINUTE;
  s.oauth.answer = { error: 'bad_refresh_token' };
  await checkUser(s.env, 1);
  assert.equal(s.row().problem, 'login');
});

test('plan limits: free is refused extra and Pro-only rules, keep rules are always free', async () => {
  const s = site();
  const { call } = await s.signIn();
  assert.match((await call('PUT', '/api/rules', { rules: ['mute team mentions'] })).error, /team mention rule is part of the Pro plan/);
  const four = ['mute all bots', 'mute drafts', 'mute pre-releases', 'focus mode'];
  assert.match((await call('PUT', '/api/rules', { rules: four })).error, /covers 3 muting rules/);
  assert.equal((await call('PUT', '/api/rules', { rules: [...four.slice(0, 3), 'keep everything from acme/website'] })).status, 200);
  s.plan('pro');
  assert.equal((await call('PUT', '/api/rules', { rules: [...four, 'mute team mentions'] })).status, 200);
});

test('plan limits: after a downgrade Pro rules rest but keep rules still protect', async () => {
  const s = await ready([{ kind: 'repos', repos: ['noisy'], action: 'read' }, 'focus mode', 'keep everything from acme/website']);
  s.plan('free');
  const noisy = s.gh.add(thread({ repo: 'noisy/a', type: 'Release' }));
  const kept = s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 1);
  assert.equal(s.gh.threads.get(kept.id)!.unread, true);
  assert.equal(s.gh.threads.get(noisy.id)!.unread, false, 'focus mode is free and still runs');
});

test('plan limits: check speed and history length follow the plan', async () => {
  const s = await ready(['focus mode']);
  s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 1);
  assert.equal(s.row().next_check_at - s.clock.now, 5 * MINUTE);
  s.plan('free');
  await checkUser(s.env, 1);
  assert.equal(s.row().next_check_at - s.clock.now, 30 * MINUTE);
  assert.equal((await s.call('GET', '/api/events')).events.length, 1);
  s.clock.now += 8 * 86_400_000;
  await checkUser(s.env, 1);
  assert.equal((await s.call('GET', '/api/events')).events.length, 0);
});

test('team: owner shares rules by invite, members get them, leaving stops them', async () => {
  const s = site();
  const boss = await s.signIn();
  assert.equal((await boss.call('POST', '/api/team', { name: 'Acme' })).status, 402);
  s.plan('team');
  assert.equal((await boss.call('POST', '/api/team', { name: 'Acme' })).status, 200);
  await boss.call('PUT', '/api/team/rules', { rules: [{ kind: 'repos', repos: ['acme'], action: 'read' }] });
  const { link } = await boss.call('POST', '/api/team/invite', {});
  const code = link.split('join=')[1];

  const mate = await s.signIn({ id: 2, login: 'mate' });
  assert.equal((await mate.call('POST', '/api/team/join', { code: 'wrong' })).status, 404);
  assert.equal((await mate.call('POST', '/api/team/join', { code })).status, 200);
  assert.equal((await mate.call('POST', '/api/team/join', { code })).status, 409);
  assert.equal((await mate.call('PUT', '/api/team/rules', { rules: [] })).status, 403);
  await mate.call('PUT', '/api/settings', { apply: true });
  assert.equal((await mate.call('GET', '/api/me')).plan.checkMinutes, 5, 'members get the Team limits');
  assert.equal((await mate.call('PUT', '/api/rules', { rules: ['mute team mentions'] })).status, 200);
  s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 2);
  assert.equal((await mate.call('GET', '/api/me')).counts.muted, 1);

  await mate.call('POST', '/api/team/leave', {});
  assert.equal((await mate.call('GET', '/api/me')).plan.id, 'free');
  const again = s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 2);
  assert.equal(s.gh.threads.get(again.id)!.unread, true);
});

test('payments are off: no checkout, no payment messages, nobody can change their own plan', async () => {
  const s = site();
  const { call } = await s.signIn();
  assert.equal((await call('GET', '/api/me')).paymentsOpen, false);
  assert.match((await call('POST', '/api/upgrade', { plan: 'pro' })).error, /not open yet/);
  assert.equal((await s.visit('/hooks/payments', { method: 'POST', body: '{"userId":1,"plan":"pro"}' })).status, 404);
  await call('PUT', '/api/settings', { plan: 'pro' });
  assert.equal(s.row().plan, 'free');
});

test('payments can be connected later: only verified messages change a plan', async () => {
  const s = site();
  const env: Env = s.env;
  env.payments = {
    checkoutUrl: async (user, plan) => `https://pay.test/${user.id}/${plan}`,
    readMessage: async (request) => (request.headers.get('signature') === 'good' ? await request.json() as any : null),
  };
  const { call } = await s.signIn();
  assert.equal((await call('POST', '/api/upgrade', { plan: 'pro' })).link, 'https://pay.test/1/pro');
  const send = (signature: string, plan: string) => s.visit('/hooks/payments', { method: 'POST', headers: { signature }, body: JSON.stringify({ userId: 1, plan }) });
  assert.equal((await send('bad', 'pro')).status, 400);
  assert.equal(s.row().plan, 'free');
  assert.equal((await send('good', 'pro')).status, 200);
  assert.equal(s.row().plan, 'pro');
  assert.equal((await send('good', 'gold')).status, 400);
  assert.equal((await send('good', 'free')).status, 200);
  assert.equal(s.row().plan, 'free');
});

test('deleting the account removes everything and cancels GitHub access', async () => {
  const s = await ready(['focus mode']);
  s.gh.add(thread({ type: 'Release' }));
  await checkUser(s.env, 1);
  assert.match((await s.call('DELETE', '/api/account')).message, /were deleted/);
  assert.equal(s.oauth.revoked, 1);
  for (const table of ['users', 'sessions', 'events', 'kept_threads', 'seen_threads', 'teams', 'team_members']) {
    assert.equal((s.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n, 0, table);
  }
  assert.equal((await s.call('GET', '/api/me')).status, 401);
});

test('bad input gives friendly errors, and logs never contain secrets', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => logs.push(a.join(' ')));
  const s = await ready(['focus mode']);
  assert.match((await s.call('POST', '/api/parse', { text: 'mute the weather' })).error, /did not understand/);
  assert.equal((await s.call('POST', '/api/parse', { text: 'mute drafts in acme/website' })).description, 'Draft pull request in acme/website');
  assert.equal((await s.call('PUT', '/api/settings', { waitMinutes: 7 })).status, 400);
  assert.equal((await s.call('PUT', '/api/rules', { rules: 'x' })).status, 400);
  assert.equal((await s.call('GET', '/api/nope')).status, 404);
  assert.equal((await s.visit('/api/settings', { method: 'PUT', headers: { cookie: s.session, origin: SITE }, body: '{bad' })).status, 400);
  s.DB.raw.exec('DROP TABLE events');
  const broken = await s.call('GET', '/api/events');
  assert.equal(broken.status, 500);
  assert.match(broken.error, /our side/);
  assert.ok(logs.length > 0 && !logs.join().includes('gho_'));
});
