import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRules } from '../src/core/config.ts';
import { run } from '../src/core/engine.ts';
import { GitHubError } from '../src/core/github.ts';
import { FakeGitHub, NOW, TOKEN, bot, daysAgo, human, thread } from './fake-github.ts';

const go = (gh: FakeGitHub, rules: unknown[], extra: Partial<Parameters<typeof run>[0]> = {}) =>
  run({ client: gh.client(), rules: checkRules(rules), me: 'aman', apply: true, now: NOW, ...extra });
const everything = (action: string) => [{ kind: 'focus', action }];
const reply = (status: number, headers: Record<string, string> = {}, message = '') =>
  new Response(JSON.stringify({ message }), { status, headers });

test('read: stays in the inbox but is no longer unread', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread());
  const result = await go(gh, everything('read'));
  assert.equal(result.decisions[0]!.outcome, 'muted');
  assert.equal(gh.threads.get(t.id)!.unread, false);
  assert.equal(gh.done.size, 0);
});

test('done: leaves the inbox', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread());
  await go(gh, everything('done'));
  assert.ok(gh.done.has(t.id));
});

test('unsubscribe: stops the thread, marks it read, and can be reversed', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread());
  await go(gh, everything('unsubscribe'));
  assert.ok(gh.unsubscribed.has(t.id));
  assert.equal(gh.threads.get(t.id)!.unread, false);
  await gh.client().subscribe(t.id);
  assert.ok(!gh.unsubscribed.has(t.id));
});

test('undo: a rescued thread is never touched again', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread());
  await go(gh, everything('done'), { keepThreads: new Set([t.id]) });
  assert.deepEqual(gh.writes(), []);
});

test('preview changes nothing on GitHub', async () => {
  const gh = new FakeGitHub();
  gh.add(thread());
  gh.add(thread({ reason: 'mention' }));
  const result = await go(gh, everything('done'), { apply: false });
  assert.deepEqual(result.decisions.map((d) => d.outcome), ['planned', 'kept']);
  assert.deepEqual(gh.writes(), []);
});

test('huge inbox: every page is handled once, even while items disappear', async () => {
  const gh = new FakeGitHub();
  for (let i = 0; i < 1234; i++) gh.add(thread({ reason: i % 100 === 0 ? 'mention' : 'subscribed' }));
  const result = await go(gh, everything('done'));
  assert.equal(result.decisions.length, 1234);
  assert.equal(gh.done.size, 1234 - 13);
  assert.equal(result.truncated, false);
});

test('huge inbox: limits stop the run and say so', async () => {
  const gh = new FakeGitHub();
  for (let i = 0; i < 120; i++) gh.add(thread());
  const capped = await go(gh, everything('read'), { maxChanges: 10 });
  assert.equal(capped.truncated, true);
  assert.equal(gh.writes().length, 10);
  assert.equal((await go(gh, everything('read'), { maxPages: 1 })).truncated, true);
});

test('new activity during the run protects the thread', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread());
  gh.intercept = (method, url) => {
    if (method === 'GET' && /\/threads\/\w+$/.test(url.pathname)) gh.threads.set(t.id, { ...t, reason: 'mention', updated_at: daysAgo(0) });
  };
  const result = await go(gh, everything('done'));
  assert.equal(result.decisions[0]!.outcome, 'changed');
  assert.deepEqual(gh.writes(), []);
});

test('rate limit: short pauses are waited out', async () => {
  const gh = new FakeGitHub();
  gh.add(thread());
  gh.intercept = (_m, _u, count) => (count === 1 ? reply(429, { 'retry-after': '7' }) : undefined);
  const result = await go(gh, everything('read'));
  assert.equal(result.decisions[0]!.outcome, 'muted');
  assert.deepEqual(gh.sleeps, [7000]);
});

test('rate limit: long pauses stop the run, keep finished work and give a time', async () => {
  const gh = new FakeGitHub();
  for (let i = 0; i < 5; i++) gh.add(thread());
  const reset = String(NOW.getTime() / 1000 + 1800);
  gh.intercept = (method) =>
    method === 'PATCH' && gh.writes().length > 2 ? reply(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }) : undefined;
  const result = await go(gh, everything('read'));
  assert.equal(result.decisions.length, 2);
  assert.equal(result.stopped?.kind, 'rate_limit');
  assert.match(result.stopped!.message, /after 12:30 UTC/);
});

test('rate limit: the hidden "secondary" limit is recognised', async () => {
  const gh = new FakeGitHub();
  gh.add(thread());
  gh.intercept = () => reply(403, {}, 'You have exceeded a secondary rate limit.');
  await assert.rejects(go(gh, everything('read')), (e: GitHubError) => e.kind === 'rate_limit');
  assert.deepEqual(gh.sleeps, [60_000, 60_000]);
});

test('expired login, missing permission and outages give clear, secret-free messages', async () => {
  const cases: [Response | Error, string, RegExp][] = [
    [reply(401), 'login', /sign in again/],
    [reply(403), 'permission', /classic token/],
    [reply(403, { 'x-github-sso': 'required' }), 'permission', /single sign-on/],
    [reply(500), 'github', /try again on the next run/],
    [new Error(`socket closed ${TOKEN}`), 'network', /internet connection/],
  ];
  for (const [answer, kind, message] of cases) {
    const gh = new FakeGitHub();
    gh.intercept = () => (answer instanceof Error ? answer : answer.clone());
    await assert.rejects(go(gh, everything('read')), (e: GitHubError) => {
      assert.equal(e.kind, kind);
      assert.match(e.message, message);
      assert.ok(!e.message.includes(TOKEN));
      return true;
    });
  }
});

test('login that expires halfway stops the run and reports it', async () => {
  const gh = new FakeGitHub();
  gh.add(thread());
  gh.intercept = (method) => (method === 'PATCH' ? reply(401) : undefined);
  assert.equal((await go(gh, everything('read'))).stopped?.kind, 'login');
});

test('the token is only ever sent to GitHub', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ url: 'https://evil.example/steal' }));
  const result = await go(gh, [{ kind: 'drafts' }]);
  assert.ok(result.stopped);
  assert.ok(!gh.log.some((l) => l.includes('steal')));
  assert.equal(gh.threads.get(t.id)!.unread, true);
});

test('empty inbox, no rules and only-keep rules do nothing', async () => {
  const gh = new FakeGitHub();
  assert.equal((await go(gh, everything('read'))).decisions.length, 0);
  gh.log = [];
  await go(gh, []);
  await go(gh, [{ kind: 'focus', action: 'keep' }]);
  assert.deepEqual(gh.log, []);
});

test('already-read threads: skipped by "read", cleared by "done" when asked', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ unread: false }));
  await go(gh, everything('read'), { includeRead: true });
  assert.deepEqual(gh.writes(), []);
  await go(gh, everything('done'), { includeRead: true });
  assert.ok(gh.done.has(t.id));
  gh.log = [];
  await go(gh, everything('done'), { includeRead: true });
  assert.deepEqual(gh.writes(), [], 'finished threads are not finished again');
});

test('nothing new: GitHub\'s "not modified" answer is understood', async () => {
  const gh = new FakeGitHub();
  gh.add(thread());
  const first = await gh.client().list();
  const second = await gh.client().list({ ifModifiedSince: first.lastModified });
  assert.equal(second.notModified, true);
  assert.equal(second.lastModified, first.lastModified);
});

test('changes are spaced out the way GitHub asks', async () => {
  const gh = new FakeGitHub();
  for (let i = 0; i < 3; i++) gh.add(thread());
  await run({ client: gh.client({ writeDelayMs: 1000 }), rules: checkRules(everything('read')), me: 'aman', apply: true, now: NOW });
  assert.equal(gh.sleeps.length, 2);
  assert.ok(gh.sleeps.every((ms) => ms > 800 && ms <= 1000));
});

test('all rules together on a realistic inbox', async () => {
  const gh = new FakeGitHub();
  const dep = gh.add(thread(), { user: bot() });
  const draft = gh.add(thread(), { user: human(), draft: true });
  const beta = gh.add(thread({ type: 'Release' }), { prerelease: true });
  const full = gh.add(thread({ type: 'Release' }), { prerelease: false });
  const team = gh.add(thread({ type: 'Issue', reason: 'team_mention' }), { user: human() });
  const review = gh.add(thread({ reason: 'review_requested' }), { user: bot() });
  const chat = gh.add(thread({ type: 'Issue' }), { user: human() });
  const result = await go(gh, [
    'mute all bots', 'mute draft pull requests', 'mute pre-releases', 'mark as done team mentions',
  ]);
  assert.equal(result.stopped, null);
  const muted = result.decisions.filter((d) => d.outcome === 'muted').map((d) => d.thread.id);
  assert.deepEqual(muted, [dep, draft, beta, team].map((t) => t.id));
  assert.ok([full, review, chat].every((t) => gh.threads.get(t.id)!.unread));
});
