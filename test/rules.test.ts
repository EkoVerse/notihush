import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, repoMatches } from '../src/core/rules.ts';
import { checkRules } from '../src/core/config.ts';
import type { Thread } from '../src/core/types.ts';
import { FakeGitHub, NOW, bot, daysAgo, human, thread } from './fake-github.ts';

async function verdict(gh: FakeGitHub, t: Thread, rules: unknown[], keepThreads?: Set<string>) {
  const client = gh.client();
  return decide(t, checkRules(rules), client.lookup(t, 'aman'), { now: NOW, keepThreads });
}
const action = async (gh: FakeGitHub, t: Thread, ...rules: unknown[]) => {
  if (!gh.threads.has(t.id)) gh.add(t);
  return (await verdict(gh, t, rules)).action;
};

test('bots: mutes a pull request only a bot touched', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread(), { user: bot() });
  assert.equal(await action(gh, t, { kind: 'bots' }), 'read');
});

test('bots: keeps a bot pull request when a person commented or reviewed', async () => {
  const gh = new FakeGitHub();
  const a = gh.add(thread(), { user: bot() }, { comments: [{ user: human(), updated_at: daysAgo(1) }] });
  const b = gh.add(thread(), { user: bot() }, { reviews: [{ user: human(), submitted_at: daysAgo(1) }] });
  assert.equal(await action(gh, a, { kind: 'bots' }), 'keep');
  assert.equal(await action(gh, b, { kind: 'bots' }), 'keep');
});

test('bots: mutes a bot comment on a person\'s old thread, but not a new thread by a person', async () => {
  const gh = new FakeGitHub();
  const comments = [{ user: bot('codecov[bot]'), updated_at: daysAgo(1) }];
  const old = gh.add(thread({ last_read_at: daysAgo(3) }), { user: human(), created_at: daysAgo(9) }, { comments });
  const fresh = gh.add(thread(), { user: human() }, { comments });
  assert.equal(await action(gh, old, { kind: 'bots' }), 'read');
  assert.equal(await action(gh, fresh, { kind: 'bots' }), 'keep');
});

test('bots: a person\'s comment you already read does not count', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ last_read_at: daysAgo(3) }), { user: bot(), created_at: daysAgo(9) }, {
    comments: [{ user: human(), updated_at: daysAgo(5) }, { user: bot(), updated_at: daysAgo(1) }],
  });
  assert.equal(await action(gh, t, { kind: 'bots' }), 'read');
});

test('bots: your own comments are ignored', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread(), { user: bot() }, { comments: [{ user: human('Aman'), updated_at: daysAgo(1) }] });
  assert.equal(await action(gh, t, { kind: 'bots' }), 'read');
});

test('bots: a named bot rule leaves other bots alone, however the name is written', async () => {
  const gh = new FakeGitHub();
  const dep = gh.add(thread(), { user: bot('dependabot[bot]') });
  const ren = gh.add(thread(), { user: bot('renovate[bot]') });
  for (const name of ['dependabot', 'dependabot[bot]', 'app/dependabot', '@Dependabot']) {
    assert.equal(await action(gh, dep, { kind: 'bots', bots: [name] }), 'read', name);
  }
  assert.equal(await action(gh, ren, { kind: 'bots', bots: ['dependabot'] }), 'keep');
});

test('bots: a very long comment list we cannot fully read is kept', async () => {
  const gh = new FakeGitHub();
  const comments = Array.from({ length: 100 }, () => ({ user: bot(), updated_at: daysAgo(1) }));
  const v = await verdict(gh, gh.add(thread(), { user: bot() }, { comments }), [{ kind: 'bots' }]);
  assert.equal(v.action, 'keep');
  assert.equal(v.careful, true);
});

test('bots: passing workflow runs are muted, failed ones are kept', async () => {
  const gh = new FakeGitHub();
  const make = (title: string) => gh.add(thread({ type: 'CheckSuite', reason: 'ci_activity', title, url: null }));
  assert.equal(await action(gh, make('CI workflow run succeeded for main branch'), { kind: 'bots' }), 'read');
  assert.equal(await action(gh, make('CI workflow run failed for main branch'), { kind: 'bots' }), 'keep');
});

test('bots: a release published by a bot is not bot noise', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ type: 'Release' }), { author: bot('github-actions[bot]'), prerelease: false });
  assert.equal(await action(gh, t, { kind: 'bots' }), 'keep');
});

test('drafts: mutes drafts, keeps ready, closed and non-pull-request threads', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'drafts' };
  assert.equal(await action(gh, gh.add(thread(), { user: human(), draft: true }), rule), 'read');
  assert.equal(await action(gh, gh.add(thread(), { user: human(), draft: false }), rule), 'keep');
  assert.equal(await action(gh, gh.add(thread(), { user: human(), draft: true, state: 'closed' }), rule), 'keep');
  assert.equal(await action(gh, gh.add(thread({ type: 'Issue' }), { user: human() }), rule), 'keep');
});

test('prereleases: mutes pre-releases and keeps full releases', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'prereleases' };
  assert.equal(await action(gh, gh.add(thread({ type: 'Release' }), { prerelease: true }), rule), 'read');
  assert.equal(await action(gh, gh.add(thread({ type: 'Release' }), { prerelease: false }), rule), 'keep');
});

test('team mentions: muted, while direct mentions stay', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'team_mentions', action: 'done' };
  assert.equal(await action(gh, gh.add(thread({ type: 'Issue', reason: 'team_mention' }), { user: human() }), rule), 'done');
  assert.equal(await action(gh, gh.add(thread({ reason: 'team_mention' }), { user: human() }), rule), 'done');
  assert.equal(await action(gh, gh.add(thread({ reason: 'mention' }), { user: human() }), rule), 'keep');
});

test('team mentions: a hidden personal review request or assignment is kept', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'team_mentions', action: 'done' };
  const a = gh.add(thread({ reason: 'team_mention' }), { user: human(), requested_reviewers: [human('aman')] });
  const b = gh.add(thread({ reason: 'team_mention' }), { user: human(), assignees: [human('aman')] });
  assert.equal(await action(gh, a, rule), 'keep');
  assert.equal(await action(gh, b, rule), 'keep');
  // The same protection covers every other rule that hits a team mention.
  assert.equal(await action(gh, a, { kind: 'focus', action: 'done' }), 'keep');
});

test('GitHub says "subscribed" but you are reviewer or assignee: every rule keeps it', async () => {
  // Seen on the real GitHub: a thread opened with a reviewer already set arrives as "subscribed".
  const gh = new FakeGitHub();
  const review = gh.add(thread({ updated_at: daysAgo(90) }), { user: bot(), draft: true, requested_reviewers: [human('AMAN')] });
  const assigned = gh.add(thread({ type: 'Issue', updated_at: daysAgo(90) }), { user: bot(), assignees: [human('aman')] });
  for (const rule of [{ kind: 'bots' }, { kind: 'drafts' }, { kind: 'repos', repos: ['acme'] }, { kind: 'older_than', days: 30 }, { kind: 'focus' }]) {
    assert.equal(await action(gh, review, { action: 'done', ...rule }), 'keep', rule.kind);
  }
  for (const rule of [{ kind: 'bots' }, { kind: 'repos', repos: ['acme'] }, { kind: 'older_than', days: 30 }]) {
    assert.equal(await action(gh, assigned, { action: 'done', ...rule }), 'keep', rule.kind);
  }
  assert.equal(await action(gh, assigned, { kind: 'focus', action: 'done' }), 'done');
  assert.equal(await action(gh, review, { kind: 'repos', repos: ['acme'], action: 'done', include: ['review_requested', 'assign'] }), 'done');
});

test('private threads: the real reason is found even when the label says "subscribed"', async () => {
  const gh = new FakeGitHub();
  const rules = [{ kind: 'focus' }, { kind: 'repos', repos: ['acme'] }, { kind: 'older_than', days: 1 }];
  for (const rule of rules) for (const action of ['read', 'done', 'unsubscribe']) for (const reason of ['review_requested', 'mention', 'security_alert', 'approval_requested']) {
    const t = gh.add(thread({ private: true, updated_at: daysAgo(3) }));
    gh.records.set(t.id, reason);
    const v = await verdict(gh, t, [{ ...rule, action }]);
    assert.equal(v.action, 'keep', `${rule.kind} ${action} ${reason}`);
    assert.match(v.why, /^Kept because/);
  }
});

test('private threads: muted when you only watch the repository, kept when you are involved in an unknown way', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'repos', repos: ['acme'], action: 'done' };
  assert.equal(await action(gh, thread({ private: true }), rule), 'done');
  for (const reason of ['comment', 'author', 'manual', 'state_change']) {
    const v = await verdict(gh, gh.add(thread({ private: true, reason })), [rule]);
    assert.deepEqual([v.action, v.careful], ['keep', true], reason);
  }
  gh.intercept = (_m, url) => (url.pathname.endsWith('/subscription') ? new Response('{}', { status: 451 }) : undefined);
  assert.equal(await action(gh, thread({ private: true }), rule), 'keep');
});

test('a mention hidden behind the label "subscribed" is kept in public repositories and discussions too', async () => {
  const gh = new FakeGitHub();
  for (const type of ['PullRequest', 'Issue', 'Discussion']) {
    const t = gh.add(thread({ type }), { user: bot() });
    gh.records.set(t.id, 'mention');
    assert.equal(await action(gh, t, { kind: 'focus' }), 'keep', type);
  }
});

test('releases cannot be unsubscribed, so they are marked read and the reason says so', async () => {
  const gh = new FakeGitHub();
  const v = await verdict(gh, gh.add(thread({ type: 'Release' })), [{ kind: 'repos', repos: ['acme'], action: 'unsubscribe' }]);
  assert.equal(v.action, 'read');
  assert.match(v.why, /cannot be unsubscribed/);
});

test('team mentions: private pull requests we cannot check are only marked read', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ reason: 'team_mention', private: true }));
  const v = await verdict(gh, t, [{ kind: 'team_mentions', action: 'unsubscribe' }]);
  assert.equal(v.action, 'read');
  assert.equal(v.careful, true);
});

test('repos: mutes a repository or organization, except when you are needed', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'repos', repos: ['acme/*'] };
  assert.equal(await action(gh, thread(), rule), 'read');
  assert.equal(await action(gh, thread({ repo: 'other/website' }), rule), 'keep');
  for (const reason of ['mention', 'review_requested', 'assign', 'security_alert', 'approval_requested', 'invitation']) {
    assert.equal(await action(gh, thread({ reason }), rule), 'keep', reason);
  }
});

test('repos: name patterns match exactly what they say', () => {
  assert.ok(repoMatches('Acme/Website', 'acme/website'));
  assert.ok(repoMatches('acme/web-app', 'acme/web-*'));
  assert.ok(repoMatches('acme/website', 'acme'));
  assert.ok(!repoMatches('acme-labs/website', 'acme'));
  assert.ok(!repoMatches('acme/website-old', 'acme/website'));
  assert.ok(!repoMatches('acmexwebsite/a', 'acme.website/a'));
});

test('older than: respects the exact age', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'older_than', days: 30, action: 'done' };
  assert.equal(await action(gh, thread({ updated_at: daysAgo(31) }), rule), 'done');
  assert.equal(await action(gh, thread({ updated_at: daysAgo(30) }), rule), 'keep');
  assert.equal(await action(gh, thread({ updated_at: daysAgo(400), reason: 'review_requested' }), rule), 'keep');
});

test('focus mode: shows only review requests, mentions and security alerts', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'focus' };
  for (const reason of ['subscribed', 'comment', 'author', 'state_change', 'ci_activity', 'assign', 'manual']) {
    assert.equal(await action(gh, thread({ reason }), rule), 'read', reason);
  }
  for (const reason of ['mention', 'review_requested', 'security_alert']) {
    assert.equal(await action(gh, thread({ reason }), rule), 'keep', reason);
  }
});

test('protected reasons can be muted only when the user names them', async () => {
  const gh = new FakeGitHub();
  const t = thread({ reason: 'review_requested' });
  assert.equal(await action(gh, t, { kind: 'repos', repos: ['acme'], include: ['review_requested'] }), 'read');
  assert.equal(await action(gh, t, { kind: 'repos', repos: ['acme'], include: ['mention'] }), 'keep');
});

test('conflicts: keep wins, then the gentlest action, in any order', async () => {
  const gh = new FakeGitHub();
  const t = thread();
  const read = { id: 'a', kind: 'focus', action: 'read' };
  const done = { id: 'b', kind: 'repos', repos: ['acme'], action: 'done' };
  const leave = { id: 'c', kind: 'repos', repos: ['acme'], action: 'unsubscribe' };
  const keep = { id: 'd', kind: 'repos', repos: ['acme/website'], action: 'keep' };
  assert.equal(await action(gh, t, leave, done, read), 'read');
  assert.equal(await action(gh, t, leave, done), 'done');
  assert.equal(await action(gh, t, leave, done, read, keep), 'keep');
});

test('conflicts: a gentler bot rule beats a stronger repository rule', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread(), { user: bot() });
  assert.equal(await action(gh, t, { id: 'a', kind: 'repos', repos: ['acme'], action: 'unsubscribe' }, { id: 'b', kind: 'bots' }), 'read');
});

test('a keep rule that cannot be checked keeps the thread', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread({ private: true }));
  assert.equal(await action(gh, t, { id: 'a', kind: 'focus' }, { id: 'b', kind: 'bots', action: 'keep' }), 'keep');
});

test('no match, disabled rules, other scopes and rescued threads are all kept', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread(), { user: human() });
  assert.equal(await action(gh, t, { kind: 'bots' }), 'keep');
  assert.equal(await action(gh, t, { kind: 'focus', enabled: false }), 'keep');
  assert.equal(await action(gh, t, { kind: 'focus', repos: ['other/*'] }), 'keep');
  assert.equal((await verdict(gh, t, [{ kind: 'focus' }], new Set([t.id]))).action, 'keep');
});

test('private threads: no pointless request, and kept when unknown', async () => {
  const gh = new FakeGitHub();
  const client = gh.client();
  await client.me();
  const t = thread({ private: true });
  const v = await decide(t, checkRules([{ kind: 'bots' }, { kind: 'drafts' }]), client.lookup(t, 'aman'), { now: NOW });
  assert.equal(v.action, 'keep');
  assert.equal(v.careful, true);
  assert.deepEqual(gh.log, ['GET /user']);
});

test('protected threads cost no extra requests', async () => {
  const gh = new FakeGitHub();
  await action(gh, gh.add(thread({ reason: 'mention' }), { user: bot() }), { kind: 'bots' });
  assert.equal(gh.log.length, 0);
});

test('closed: mutes closed and merged pull requests and closed issues, keeps open ones', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'closed', action: 'done' };
  assert.equal(await action(gh, gh.add(thread(), { user: human(), state: 'closed', merged: true }), rule), 'done');
  assert.equal(await action(gh, gh.add(thread(), { user: human(), state: 'closed', merged: false }), rule), 'done');
  assert.equal(await action(gh, gh.add(thread({ type: 'Issue' }), { user: human(), state: 'closed' }), rule), 'done');
  assert.equal(await action(gh, gh.add(thread(), { user: human() }), rule), 'keep');
  assert.equal(await action(gh, gh.add(thread({ type: 'Issue' }), { user: human() }), rule), 'keep');
  assert.equal(await action(gh, gh.add(thread({ type: 'Release' }), { user: human() }), rule), 'keep');
});

test('closed: finished review requests and assignments go quiet, open ones and all mentions stay', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'closed' };
  for (const [reason, open, closed] of [['review_requested', 'keep', 'read'], ['assign', 'keep', 'read'], ['mention', 'keep', 'keep'], ['security_alert', 'keep', 'keep']] as const) {
    const facts = { user: human(), requested_reviewers: reason === 'review_requested' ? [human('aman')] : [], assignees: reason === 'assign' ? [human('aman')] : [] };
    const v = await verdict(gh, gh.add(thread({ reason }), facts), [rule]);
    assert.equal(v.action, open, `open ${reason}`);
    assert.match(v.why, /^Kept because/, 'the reason stays clear');
    assert.equal(await action(gh, gh.add(thread({ reason }), { ...facts, state: 'closed' }), rule), closed, `closed ${reason}`);
  }
  const hidden = gh.add(thread(), { user: human(), state: 'closed' });
  gh.records.set(hidden.id, 'mention');
  assert.equal(await action(gh, hidden, rule), 'keep');
});

test('closed and team reviews: private items we cannot see are kept, and a keep rule wins', async () => {
  const gh = new FakeGitHub();
  for (const kind of ['closed', 'team_reviews']) {
    const v = await verdict(gh, gh.add(thread({ private: true, reason: 'review_requested' })), [{ kind, action: 'done' }]);
    assert.deepEqual([v.action, v.careful], ['keep', true], kind);
  }
  const t = gh.add(thread(), { user: human(), state: 'closed' });
  assert.equal(await action(gh, t, { id: 'a', kind: 'closed' }, { id: 'b', kind: 'repos', repos: ['acme/*'], action: 'keep' }), 'keep');
});

const team = { event: 'review_requested', requested_team: { slug: 'web' } };
const mine = { event: 'review_requested', requested_reviewer: human('Aman') };

test('team reviews: mutes a request to a team, keeps a request to you', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'team_reviews', action: 'done' };
  const ask = (timeline: unknown[], facts = {}, over = {}) => gh.add(thread({ reason: 'review_requested', ...over }), { user: human(), ...facts }, { timeline });
  assert.equal(await action(gh, ask([team]), rule), 'done');
  // Seen on the real GitHub: without access to the organization's teams, the request names nobody.
  const hidden = { event: 'review_requested', review_requester: human() };
  assert.equal(await action(gh, ask([hidden]), rule), 'done', 'team name hidden');
  assert.equal(await action(gh, ask([hidden, mine]), rule), 'keep', 'team name hidden, and you');
  assert.equal(await action(gh, ask([{ event: 'review_requested', requested_reviewer: human('priya') }]), rule), 'keep', 'only somebody else was asked');
  assert.equal(await action(gh, ask([mine], { requested_reviewers: [human('aman')] }), rule), 'keep', 'only you');
  assert.equal(await action(gh, ask([team, mine], { requested_reviewers: [human('aman')] }), rule), 'keep', 'team and you');
  assert.equal(await action(gh, ask([team, mine]), rule), 'keep', 'you were asked earlier');
  assert.equal(await action(gh, ask([team, { event: 'reviewed', user: human('aman') }]), rule), 'keep', 'you already reviewed');
  assert.equal(await action(gh, ask([team, { event: 'commented', actor: human('aman') }]), rule), 'keep', 'you already commented');
  assert.equal(await action(gh, ask([team], { assignees: [human('aman')] }), rule), 'keep', 'assigned to you');
  assert.equal(await action(gh, ask([]), rule), 'keep', 'no team request to be seen');
  assert.equal(await action(gh, ask([team], {}, { reason: 'mention' }), rule), 'keep', 'mention');
});

test('team reviews: finds requests labelled "subscribed", and leaves pull requests you only watch alone', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'team_reviews' };
  const hidden = gh.add(thread(), { user: human() }, { timeline: [team] });
  gh.records.set(hidden.id, 'review_requested');
  assert.equal(await action(gh, hidden, rule), 'read');
  assert.equal(await action(gh, gh.add(thread(), { user: human() }, { timeline: [team] }), rule), 'keep');
});

test('team reviews: a very long or unreadable history is kept', async () => {
  const gh = new FakeGitHub();
  const rule = { kind: 'team_reviews' };
  const long = gh.add(thread({ reason: 'review_requested' }), { user: human() }, { timeline: [team, ...Array(99).fill({ event: 'labeled' })] });
  const lost = gh.add(thread({ reason: 'review_requested' }), { user: human() }, { timeline: [team] });
  gh.pages.delete(lost.subject.url!.replace('/pulls/', '/issues/') + '/timeline');
  for (const t of [long, lost]) {
    const v = await verdict(gh, t, [rule]);
    assert.deepEqual([v.action, v.careful], ['keep', true]);
  }
});

test('when the gentlest rule may not touch a thread, the next rule still gets its turn', async () => {
  const gh = new FakeGitHub();
  const t = gh.add(thread(), { user: bot(), state: 'closed' });
  gh.records.set(t.id, 'review_requested');
  assert.equal(await action(gh, t, { id: 'a', kind: 'bots' }), 'keep');
  assert.equal(await action(gh, t, { id: 'a', kind: 'bots' }, { id: 'b', kind: 'closed', action: 'done' }), 'done');
});
