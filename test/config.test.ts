import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RuleError, checkRules, parseSentence } from '../src/core/config.ts';

const good: [string, Record<string, unknown>][] = [
  ['mute all bots', { kind: 'bots', action: 'read' }],
  ['Mute all bot notifications.', { kind: 'bots', action: 'read' }],
  ['mute dependabot in acme/website', { kind: 'bots', bots: ['dependabot'], repos: ['acme/website'], action: 'read' }],
  ['mute dependabot and renovate', { kind: 'bots', bots: ['dependabot', 'renovate'], action: 'read' }],
  ['mute my-robot[bot]', { kind: 'bots', bots: ['my-robot[bot]'], action: 'read' }],
  ['mark renovate as done', null as never],
  ['mute draft pull requests until they\'re ready for review', { kind: 'drafts', action: 'read' }],
  ['mute drafts and mark as done', { kind: 'drafts', action: 'done' }],
  ['mute pre-releases', { kind: 'prereleases', action: 'read' }],
  ['mute team mentions', { kind: 'team_mentions', action: 'read' }],
  ['mute closed and merged', { kind: 'closed', action: 'read' }],
  ['mute merged and closed pull requests and issues in acme/website', { kind: 'closed', repos: ['acme/website'], action: 'read' }],
  ['mark closed or merged as done', null as never],
  ['mark as done closed and merged issues and PRs', { kind: 'closed', action: 'done' }],
  ['mute team review requests', { kind: 'team_reviews', action: 'read' }],
  ['mute review requests to my team', { kind: 'team_reviews', action: 'read' }],
  ['mute everything from acme/website', { kind: 'repos', repos: ['acme/website'], action: 'read' }],
  ['mute everything from acme/* except when I\'m mentioned or asked to review', { kind: 'repos', repos: ['acme/*'], action: 'read' }],
  ['mute everything from acme/website and acme/api', { kind: 'repos', repos: ['acme/website', 'acme/api'], action: 'read' }],
  ['unsubscribe from acme/old-site', { kind: 'repos', repos: ['acme/old-site'], action: 'unsubscribe' }],
  ['mark as done anything older than 30 days', { kind: 'older_than', days: 30, action: 'done' }],
  ['mute threads older than 2 weeks in acme/website', { kind: 'older_than', days: 14, repos: ['acme/website'], action: 'read' }],
  ['focus mode', { kind: 'focus', action: 'read' }],
  ['only show review requests and mentions', { kind: 'focus', action: 'read' }],
  ['keep everything from acme/website', { kind: 'repos', repos: ['acme/website'], action: 'keep' }],
  ['never mute dependabot', { kind: 'bots', bots: ['dependabot'], action: 'keep' }],
];

test('plain-language rules are understood', () => {
  for (const [sentence, want] of good) {
    if (!want) continue;
    assert.deepEqual(parseSentence(sentence), { enabled: true, ...want }, sentence);
  }
});

test('unclear sentences are refused, never guessed', () => {
  for (const sentence of [
    '', 'mute', 'mute everything', 'bots', 'mute the weather', 'mute bots on tuesdays',
    'mute all bots except dependabot', 'mute everything from acme/* but not acme/website',
    'mute merged pull requests', 'mute closed issues', 'mute closed and merged pull requests', 'mute closed and merged bots',
    'mute review requests', 'mute team reviews and team mentions', 'mute bots and drafts', 'keep and mute bots', 'mark as done and unsubscribe from acme/website',
    'unsubscribe from drafts', 'mute older than 0 days', 'mute bots without comments', 'x'.repeat(400),
  ]) {
    assert.throws(() => parseSentence(sentence), RuleError, sentence.slice(0, 60));
  }
});

test('mistakes in a settings file are explained', () => {
  const bad: [unknown, RegExp][] = [
    ['nope', /must be a list/],
    [[42], /Rule 1 must be/],
    [[{ kind: 'bots', acton: 'done' }], /"acton" is not a setting/],
    [[{ kind: 'robots' }], /"kind" must be one of/],
    [[{ kind: 'bots', action: 'delete' }], /"action" must be one of/],
    [[{ kind: 'bots', enabled: 'no' }], /true or false/],
    [[{ kind: 'repos' }], /which repositories/],
    [[{ kind: 'repos', repos: ['a/b/c'] }], /not a valid repository/],
    [[{ kind: 'bots', bots: ['bad name'] }], /not a valid bot/],
    [[{ kind: 'older_than' }], /whole number/],
    [[{ kind: 'older_than', days: -1 }], /whole number/],
    [[{ kind: 'drafts', action: 'unsubscribe' }], /ready for review/],
    [[{ kind: 'prereleases', action: 'unsubscribe' }], /single releases/],
    [[{ kind: 'focus', include: ['everything'] }], /only accepts/],
    [[{ id: 'a', kind: 'bots' }, { id: 'a', kind: 'drafts' }], /share the id/],
    [Array(101).fill('mute all bots'), /100 rules/],
  ];
  for (const [input, message] of bad) assert.throws(() => checkRules(input), message);
});
