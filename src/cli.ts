import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { RuleError } from './core/config.ts';
import { run } from './core/engine.ts';
import { GitHubClient, GitHubError, type ClientOptions } from './core/github.ts';
import type { MuteAction } from './core/types.ts';
import { STARTER_SETTINGS, loadSettings } from './settings.ts';

const HELP = `NotiHush: quiet your GitHub notifications with simple rules.

  notihush init             Create a starter settings file (notihush.yml)
  notihush run              Preview what your rules would do
  notihush run --apply      Really do it
  notihush history          Show what was muted
  notihush undo <number>    Undo one item from the history

Options
  --config <file>           Settings file (default: notihush.yml)
  --help                    Show this help

Login: set NOTIHUSH_TOKEN or GITHUB_TOKEN to a classic token with the
"notifications" permission, or sign in with the GitHub CLI (gh auth login).`;

export interface HistoryItem {
  thread: string;
  title: string;
  repo: string;
  action: MuteAction;
  why: string;
  at: string;
  undone?: boolean;
  /** Set while a muted draft is waiting to become ready. GitHub sends no alert for that, so we check. */
  draft?: string;
}

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  home: string;
  fetch?: typeof fetch;
  client?: Partial<ClientOptions>;
  ghToken?: () => Promise<string | null>;
}

async function tokenFromGh(): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)('gh', ['auth', 'token'], { windowsHide: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function readHistory(path: string): Promise<HistoryItem[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new RuleError(`We could not read your history file at "${path}".`);
  }
  try {
    return JSON.parse(text) as HistoryItem[];
  } catch {
    // Carrying on would forget which threads you rescued, so stop instead.
    throw new RuleError(`Your history file at "${path}" is damaged. Rename or delete it to start fresh.`);
  }
}

async function writeHistory(path: string, items: HistoryItem[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(items, null, 1), 'utf8');
  await rename(`${path}.tmp`, path);
}

/** Titles come from other people, so remove characters that could disturb the terminal. */
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const DONE_WORD: Record<MuteAction, string> = { read: 'mark read', done: 'mark done', unsubscribe: 'unsubscribe' };

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const { out, env } = deps;
  const historyPath = join(deps.home, '.notihush', 'history.json');
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv, allowPositionals: true,
        options: { apply: { type: 'boolean' }, config: { type: 'string', default: 'notihush.yml' }, help: { type: 'boolean', short: 'h' } },
      });
    } catch (error) {
      throw new RuleError(`${(error as Error).message.split('.')[0]}. Run "notihush --help" to see what you can use.`);
    }
    const { values, positionals } = parsed;
    const command = positionals[0];
    if (values.help || !command) { out(HELP); return 0; }

    if (command === 'init') {
      const exists = await access(values.config).then(() => true, () => false);
      if (exists) throw new RuleError(`"${values.config}" already exists, so we left it alone.`);
      await writeFile(values.config, STARTER_SETTINGS, 'utf8');
      out(`Created ${values.config}. Open it to choose your rules, then type: notihush run`);
      return 0;
    }

    if (command === 'history') {
      const items = await readHistory(historyPath);
      if (!items.length) out('Nothing has been muted yet.');
      items.slice(-50).forEach((item, i) => {
        const number = Math.max(0, items.length - 50) + i + 1;
        out(`${number}. ${item.undone ? '(undone) ' : ''}${DONE_WORD[item.action]}: ${clean(item.title)} [${item.repo}] - ${item.why}`);
      });
      return 0;
    }

    if (command !== 'run' && command !== 'undo') throw new RuleError(`"${command}" is not a command. Run "notihush --help".`);
    const token = env.NOTIHUSH_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || (await (deps.ghToken ?? tokenFromGh)());
    if (!token) throw new GitHubError('login', 'You are not signed in. Set NOTIHUSH_TOKEN, or run: gh auth login --scopes notifications');
    const client = new GitHubClient({ token, fetch: deps.fetch, ...deps.client });

    if (command === 'undo') {
      const items = await readHistory(historyPath);
      const item = items[Number(positionals[1]) - 1];
      if (!item) throw new RuleError('Which one? Run "notihush history" and use the number, for example: notihush undo 3');
      if (item.action === 'unsubscribe') await client.subscribe(item.thread);
      item.undone = true;
      await writeHistory(historyPath, items);
      out(`NotiHush will leave "${clean(item.title)}" alone from now on.`);
      if (item.action === 'unsubscribe') out('You are subscribed to it again.');
      if (item.action === 'done') out('GitHub does not let apps move it back. Do it with one click here: https://github.com/notifications?query=is%3Adone');
      if (item.action === 'read') out('It is still in your inbox, marked as read: https://github.com/notifications');
      return 0;
    }

    const settings = await loadSettings(values.config);
    const history = await readHistory(historyPath);
    const keepThreads = new Set([...settings.keepThreads, ...history.filter((h) => h.undone).map((h) => h.thread)]);
    const apply = values.apply ?? settings.apply;
    const me = await client.me();
    const seen = new Set<string>();
    for (const item of history.filter((h) => h.draft).slice(-50)) {
      const state = seen.has(item.draft!) ? 'closed' : await client.draftState(item.draft!);
      if (state === 'ready') {
        seen.add(item.draft!);
        out(`Now ready for review: ${clean(item.title)} [${item.repo}] ${item.draft!.replace('api.github.com/repos', 'github.com').replace('/pulls/', '/pull/')}`);
      }
      if (state === 'ready' || state === 'closed') delete item.draft;
    }
    await writeHistory(historyPath, history);
    let muted = 0;
    const result = await run({
      client, rules: settings.rules, me: me.login, apply, includeRead: settings.includeRead, keepThreads,
      onDecision: async ({ thread, verdict, outcome }) => {
        if (outcome === 'kept' || outcome === 'changed' || verdict.action === 'keep') return;
        muted++;
        out(`${apply ? 'Did' : 'Would'} ${DONE_WORD[verdict.action]}: ${clean(thread.subject.title)} [${thread.repository.full_name}] - ${verdict.why}`);
        if (!apply) return;
        history.push({
          thread: thread.id, title: thread.subject.title, repo: thread.repository.full_name,
          action: verdict.action, why: verdict.why, at: new Date().toISOString(),
          ...(settings.rules.find((r) => r.id === verdict.ruleId)?.kind === 'drafts' && thread.subject.url ? { draft: thread.subject.url } : {}),
        });
        // Saved after every item, so stopping halfway never loses an undo.
        await writeHistory(historyPath, history);
      },
    });
    const kept = result.decisions.length - muted;
    out(`${apply ? 'Muted' : 'Preview: would mute'} ${muted}, kept ${kept}.`);
    if (!apply && muted) out('Nothing was changed. To really do it, type: notihush run --apply');
    if (result.truncated) out('Your inbox is very large, so this run covered only part of it. Run again to continue.');
    if (result.stopped) { out(`Stopped early: ${result.stopped.message}`); return 1; }
    return 0;
  } catch (error) {
    if (error instanceof RuleError || error instanceof GitHubError) { out(error.message); return 1; }
    throw error;
  }
}

export const realDeps = (): CliDeps => ({ env: process.env, out: (line) => console.log(line), home: homedir() });
