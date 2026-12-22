import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { RuleError, checkRules } from './core/config.ts';
import type { Rule } from './core/types.ts';

export interface Settings {
  /** false = preview only. */
  apply: boolean;
  includeRead: boolean;
  keepThreads: string[];
  rules: Rule[];
}

export function parseSettings(text: string): Settings {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new RuleError(`Your settings file has a formatting mistake: ${(error as Error).message.split('\n')[0]}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new RuleError('Your settings file is empty. Add a "rules:" list.');
  const file = raw as Record<string, unknown>;
  const known = ['apply', 'include_read', 'keep_threads', 'rules'];
  const extra = Object.keys(file).find((k) => !known.includes(k));
  if (extra) throw new RuleError(`"${extra}" is not a setting we know. Use: ${known.join(', ')}.`);
  const flag = (key: string) => {
    if (file[key] !== undefined && typeof file[key] !== 'boolean') throw new RuleError(`"${key}" must be true or false.`);
    return file[key] === true;
  };
  const keep = file.keep_threads ?? [];
  if (!Array.isArray(keep) || keep.some((id) => !/^\d+$/.test(String(id)))) throw new RuleError('"keep_threads" must be a list of thread numbers.');
  return { apply: flag('apply'), includeRead: flag('include_read'), keepThreads: keep.map(String), rules: checkRules(file.rules) };
}

export async function loadSettings(path: string): Promise<Settings> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new RuleError(`We could not find your settings file at "${path}".`);
  }
  return parseSettings(text);
}

export const STARTER_SETTINGS = `# NotiHush settings
# Direct mentions, review requests, assignments and security alerts are always kept.

# false = only show what would happen. Change to true when you are happy.
apply: false

rules:
  - mute all bots
  - mute draft pull requests
  - mute pre-releases
  # - mute team mentions
  # - mute everything from some-org/noisy-repo
  # - mark as done anything older than 30 days
  # - focus mode
`;
