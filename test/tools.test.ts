import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main as action } from '../src/action.ts';
import { main as cli } from '../src/cli.ts';
import { STARTER_SETTINGS, parseSettings } from '../src/settings.ts';
import { FakeGitHub, NOW, TOKEN, bot, human, thread } from './fake-github.ts';

async function setup(t: TestContext, settings: string) {
  const home = await mkdtemp(join(tmpdir(), 'notihush-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, 'notihush.yml');
  await writeFile(config, settings);
  const gh = new FakeGitHub();
  const lines: string[] = [];
  const client = { now: () => NOW, writeDelayMs: 0, sleep: async () => {} };
  const type = (...args: string[]) => {
    lines.length = 0;
    return cli([...args, '--config', config], {
      env: { NOTIHUSH_TOKEN: TOKEN }, out: (l) => lines.push(l), home, fetch: gh.fetch, client, ghToken: async () => null,
    });
  };
  return { home, config, gh, lines, client, type };
}

test('starter settings are valid and start in preview mode', () => {
  const settings = parseSettings(STARTER_SETTINGS);
  assert.equal(settings.apply, false);
  assert.equal(settings.rules.length, 3);
});

test('command line: preview, apply, history, undo, and undo is remembered', async (t) => {
  const { gh, lines, type } = await setup(t, 'rules: [{ kind: bots, action: unsubscribe }]');
  const pr = gh.add(thread({ title: 'Bump left-pad' }), { user: bot() });
  gh.add(thread({ title: 'Real work' }), { user: human() });

  assert.equal(await type('run'), 0);
  assert.match(lines.join('\n'), /Would unsubscribe: Bump left-pad[\s\S]*would mute 1, kept 1[\s\S]*Nothing was changed/);
  assert.deepEqual(gh.writes(), []);

  assert.equal(await type('run', '--apply'), 0);
  assert.match(lines.join('\n'), /Did unsubscribe: Bump left-pad[\s\S]*Muted 1, kept 1/);
  assert.ok(gh.unsubscribed.has(pr.id));

  await type('history');
  assert.match(lines[0]!, /^1\. unsubscribe: Bump left-pad \[acme\/website\] - Only bots posted$/);
  assert.equal(await type('undo', '1'), 0);
  assert.ok(!gh.unsubscribed.has(pr.id));

  gh.threads.set(pr.id, pr);
  await type('run', '--apply');
  assert.match(lines.join('\n'), /Muted 0, kept 2/);
});

test('command line: tells you once when a muted draft becomes ready', async (t) => {
  const { gh, lines, type } = await setup(t, 'apply: true\nrules: [mute drafts]');
  const pr = gh.add(thread({ title: 'New login page' }), { user: human(), draft: true });
  await type('run');
  await type('run');
  assert.ok(!lines.join().includes('Now ready'));
  gh.pages.set(pr.subject.url!, { state: 'open', draft: false, user: human() });
  await type('run');
  assert.match(lines[0]!, /^Now ready for review: New login page \[acme\/website\] https:\/\/github\.com\/acme\/website\/pull\/\d+$/);
  await type('run');
  assert.ok(!lines.join().includes('Now ready'));
});

test('command line: undoing "done" is honest about what GitHub allows', async (t) => {
  const { gh, lines, type } = await setup(t, 'apply: true\nrules: [{ kind: focus, action: done }]');
  gh.add(thread());
  await type('run');
  await type('undo', '1');
  assert.match(lines.join('\n'), /does not let apps move it back[\s\S]*is%3Adone|does not let apps move it back.*is%3Adone/);
});

test('command line: mistakes give one clear line and never the token', async (t) => {
  const { gh, home, lines, type } = await setup(t, 'rules: [mute the weather]');
  assert.equal(await type('run'), 1);
  assert.match(lines[0]!, /did not understand "weather"/);
  assert.equal(await type('dance'), 1);
  assert.equal(await type('run', '--wat'), 1);
  assert.equal(await type('undo', '9'), 1);
  assert.equal(await type('init'), 1);
  assert.match(lines[0]!, /already exists/);
  gh.intercept = () => new Response('{}', { status: 401 });
  assert.equal(await type('undo', '1'), 1);
  assert.equal(await cli(['run', '--config', join(home, 'none.yml')], { env: {}, out: (l) => lines.push(l), home, ghToken: async () => null }), 1);
  assert.match(lines.at(-1)!, /not signed in/);
  assert.ok(!lines.join().includes(TOKEN));
});

test('command line: a damaged history stops the run instead of forgetting undos', async (t) => {
  const { gh, home, lines, type } = await setup(t, 'apply: true\nrules: [focus mode]');
  gh.add(thread());
  await type('run');
  await writeFile(join(home, '.notihush', 'history.json'), '{oops');
  gh.log = [];
  assert.equal(await type('run'), 1);
  assert.match(lines[0]!, /damaged/);
  assert.deepEqual(gh.writes(), []);
});

test('command line: titles cannot send codes to the terminal', async (t) => {
  const { gh, lines, type } = await setup(t, 'rules: [focus mode]');
  gh.add(thread({ title: 'hi\u001b[2Jthere' }));
  await type('run');
  assert.ok(!lines.join('').includes('\u001b'));
});

test('action: hides the token, keeps titles out unless asked, and defuses them', async (t) => {
  const { gh, home, config, client } = await setup(t, 'apply: true\nrules: [focus mode]');
  gh.add(thread({ title: 'Secret | <img> @everyone\n::error::boo' }));
  const summary = join(home, 'summary.md');
  const lines: string[] = [];
  const start = (details: string) => action({
    env: { INPUT_TOKEN: TOKEN, INPUT_CONFIG: config, INPUT_DETAILS: details, GITHUB_STEP_SUMMARY: summary },
    out: (l) => lines.push(l), fetch: gh.fetch, client,
  });
  assert.equal(await start('false'), 0);
  assert.equal(lines[0], `::add-mask::${TOKEN}`);
  assert.ok(!lines.slice(1).join().includes('Secret'));
  assert.ok(!(await readFile(summary, 'utf8')).includes('Secret'));

  gh.add(thread({ title: 'Secret | <img> @everyone\n::error::boo' }));
  await start('true');
  const text = await readFile(summary, 'utf8');
  assert.match(text, /Secret \\\| &lt;img> \\@everyone ::error::boo/);
  assert.ok(!text.includes(TOKEN));
});

test('action: fails on a bad login, only warns on a rate limit', async (t) => {
  const { gh, config, client } = await setup(t, 'apply: true\nrules: [focus mode]');
  gh.add(thread());
  const lines: string[] = [];
  const start = (token?: string) => action({ env: { INPUT_TOKEN: token, INPUT_CONFIG: config }, out: (l) => lines.push(l), fetch: gh.fetch, client });
  assert.equal(await start(undefined), 1);
  assert.match(lines.at(-1)!, /^::error::No token found/);
  gh.intercept = (method) => (method === 'PATCH' ? new Response('{}', { status: 429, headers: { 'retry-after': '900' } }) : undefined);
  assert.equal(await start(TOKEN), 0);
  assert.match(lines.at(-1)!, /^::warning::GitHub asked us to slow down/);
  gh.intercept = () => new Response('{}', { status: 401 });
  assert.equal(await start(TOKEN), 1);
  assert.match(lines.at(-1)!, /^::error::GitHub no longer accepts/);
});

test('installing from GitHub stays small: no script name makes npm download the development tools', () => {
  // npm fetches every development tool first when a GitHub package has one of these scripts.
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of ['build', 'install', 'preinstall', 'postinstall', 'prepack', 'prepare']) assert.equal(scripts[name], undefined, name);
});
