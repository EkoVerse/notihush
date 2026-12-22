import { appendFile } from 'node:fs/promises';
import { RuleError } from './core/config.ts';
import { run } from './core/engine.ts';
import { GitHubClient, GitHubError, type ClientOptions } from './core/github.ts';
import { loadSettings } from './settings.ts';

export interface ActionDeps {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  fetch?: typeof fetch;
  client?: Partial<ClientOptions>;
}

/** Keeps other people's titles from being read as workflow commands. */
const command = (text: string) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const cell = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/[\\`*_[\]|@]/g, '\\$&');

export async function main({ env, out, fetch, client: clientOptions }: ActionDeps): Promise<number> {
  const token = env.INPUT_TOKEN?.trim();
  try {
    if (!token) throw new GitHubError('login', 'No token found. Add a classic token with the "notifications" permission as a secret named NOTIHUSH_TOKEN.');
    out(`::add-mask::${command(token)}`);
    const settings = await loadSettings(env.INPUT_CONFIG || 'notihush.yml');
    const client = new GitHubClient({ token, fetch, ...clientOptions });
    const me = await client.me();
    const result = await run({
      client, rules: settings.rules, me: me.login, apply: settings.apply, includeRead: settings.includeRead,
      keepThreads: new Set(settings.keepThreads), maxChanges: 200,
    });

    const muted = result.decisions.filter((d) => d.outcome === 'muted' || d.outcome === 'planned');
    const title = settings.apply ? `Muted ${muted.length}` : `Preview: would mute ${muted.length}`;
    // Counts only in the log. Titles can be private, so they appear only when asked for.
    out(`${title}, kept ${result.decisions.length - muted.length}.`);
    const lines = [`## NotiHush\n`, `**${title}, kept ${result.decisions.length - muted.length}.**\n`];
    if (!settings.apply) lines.push('Nothing was changed. Set `apply: true` in your settings file when you are happy.\n');
    if (env.INPUT_DETAILS === 'true' && muted.length) {
      lines.push('| Notification | Repository | Action | Why | Thread |', '|---|---|---|---|---|');
      for (const d of muted) {
        lines.push(`| ${cell(d.thread.subject.title)} | ${cell(d.thread.repository.full_name)} | ${d.verdict.action} | ${cell(d.verdict.why)} | ${d.thread.id} |`);
      }
      lines.push('\nWant one left alone? Add its thread number to `keep_threads` in your settings file.');
    }
    if (result.truncated) lines.push('\nYour inbox is very large, so this run covered only part of it. The next run continues.');
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
    if (result.stopped) {
      const level = result.stopped.kind === 'rate_limit' ? 'warning' : 'error';
      out(`::${level}::${command(result.stopped.message)}`);
      return level === 'error' ? 1 : 0;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof RuleError || error instanceof GitHubError)) throw error;
    out(`::error::${command(error.message)}`);
    return 1;
  }
}
