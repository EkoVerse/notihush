import { PROTECTED_REASONS } from './rules.ts';
import type { Rule, RuleAction, RuleKind } from './types.ts';

/** A mistake in the user's rules, explained so they can fix it. */
export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleError';
  }
}

const ACTIONS: RuleAction[] = ['keep', 'read', 'done', 'unsubscribe'];
const KINDS: RuleKind[] = ['bots', 'drafts', 'prereleases', 'closed', 'team_mentions', 'team_reviews', 'repos', 'older_than', 'focus'];
const REPO = /^[a-z0-9_.*-]+(\/[a-z0-9_.*-]+)?$/i;
const BOT = /^@?(app\/)?[a-z0-9_-]+(\[bot\])?$/i;

function textList(value: unknown, label: string, where: string, pattern: RegExp): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    if (typeof item !== 'string' || !pattern.test(item)) throw new RuleError(`${where}: "${String(item)}" is not a valid ${label}.`);
  }
  return list.length ? (list as string[]) : undefined;
}

/** Checks a rule from a settings file or the web app. Throws RuleError when something is wrong. */
export function checkRule(input: unknown, index = 0): Rule {
  if (typeof input === 'string') return { ...parseSentence(input), id: `rule-${index + 1}` };
  const where = `Rule ${index + 1}`;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new RuleError(`${where} must be a sentence or a group of settings.`);
  const raw = input as Record<string, unknown>;
  const known = ['id', 'kind', 'action', 'enabled', 'repos', 'bots', 'days', 'include'];
  const extra = Object.keys(raw).find((k) => !known.includes(k));
  if (extra) throw new RuleError(`${where}: "${extra}" is not a setting we know. Use: ${known.join(', ')}.`);
  if (!KINDS.includes(raw.kind as RuleKind)) throw new RuleError(`${where}: "kind" must be one of: ${KINDS.join(', ')}.`);
  const action = (raw.action ?? 'read') as RuleAction;
  if (!ACTIONS.includes(action)) throw new RuleError(`${where}: "action" must be one of: ${ACTIONS.join(', ')}.`);
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new RuleError(`${where}: "enabled" must be true or false.`);

  const rule: Rule = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `rule-${index + 1}`,
    kind: raw.kind as RuleKind,
    action,
    enabled: raw.enabled !== false,
  };
  const repos = textList(raw.repos, 'repository (use owner/name or owner/*)', where, REPO);
  const bots = textList(raw.bots, 'bot name', where, BOT);
  const include = textList(raw.include, 'reason', where, /^[a-z_]+$/);
  if (repos) rule.repos = repos;
  if (bots) rule.bots = bots;
  if (include) {
    const wrong = include.find((r) => !(r in PROTECTED_REASONS));
    if (wrong) throw new RuleError(`${where}: "include" only accepts: ${Object.keys(PROTECTED_REASONS).join(', ')}.`);
    rule.include = include;
  }
  if (rule.kind === 'repos' && !repos) throw new RuleError(`${where}: say which repositories, for example "acme/website" or "acme/*".`);
  if (rule.kind === 'older_than') {
    if (typeof raw.days !== 'number' || !Number.isInteger(raw.days) || raw.days < 1 || raw.days > 3650) {
      throw new RuleError(`${where}: "days" must be a whole number from 1 to 3650.`);
    }
    rule.days = raw.days;
  }
  if (rule.kind === 'drafts' && action === 'unsubscribe') {
    throw new RuleError(`${where}: drafts cannot be unsubscribed, because you would miss the moment they are ready for review. Use "read" or "done".`);
  }
  if (rule.kind === 'prereleases' && action === 'unsubscribe') {
    throw new RuleError(`${where}: GitHub does not let anyone unsubscribe from single releases. Use "read" or "done".`);
  }
  return rule;
}

export function checkRules(input: unknown): Rule[] {
  if (!Array.isArray(input)) throw new RuleError('"rules" must be a list.');
  if (input.length > 100) throw new RuleError('Please use 100 rules or fewer.');
  const rules = input.map((r, i) => checkRule(r, i));
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new RuleError(`Two rules share the id "${rule.id}". Give each one its own id.`);
    ids.add(rule.id);
  }
  return rules;
}

const EXAMPLES = 'Try "mute all bots", "mute draft pull requests in acme/website" or "mark as done anything older than 30 days".';

/** Understands a fixed set of sentences. Asks instead of guessing when a word is left over. */
export function parseSentence(sentence: string): Omit<Rule, 'id'> {
  let text = ` ${sentence.toLowerCase().replace(/[’‘]/g, "'").replace(/["“”.!]+(?=\s|$)/g, ' ').replace(/,/g, ' , ').replace(/\s+/g, ' ').trim()} `;
  if (!text.trim() || text.length > 300) throw new RuleError(`Please write one short rule. ${EXAMPLES}`);
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const found = pattern.exec(text);
    if (found) text = `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`;
    return found;
  };

  // Mentions and reviews are always protected, so this common ending needs no extra setting.
  take(/ (,? ?)(except|unless|but not)( when| if| for)? (i'm |i am |i get )?(directly )?(@?mention(ed|s)( me)?|asked to review|review requests?)(( or| and) (i'm |i am )?(@?mention(ed|s)( me)?|asked to review|review requests?))? /);
  if (/ (except|unless|but|not|don't|without) /.test(text) && !/ (don't|do not) (mute|hide|touch) /.test(text)) {
    throw new RuleError(`We did not understand the exception in "${sentence.trim()}". Write it as a separate rule, for example "keep everything from acme/website".`);
  }

  // Must come before the actions, because "only show" would otherwise look like "show" (keep).
  const focus = take(/ focus mode(?= )| (only show|show only)( me)?( direct)? (review requests?|mentions)( and| or)( direct)? (review requests?|mentions)( of me)?(?= )/);

  let action: RuleAction | null = null;
  const setAction = (next: RuleAction, pattern: RegExp) => {
    if (!take(pattern)) return;
    if (action && action !== next) throw new RuleError(`"${sentence.trim()}" asks for two different actions. Please choose one.`);
    action = next;
  };
  setAction('unsubscribe', / (and )?unsubscribe( me)?( from)?(?= )/);
  setAction('done', / (and )?(mark( them| it)? as done|archive|clear)(?= )/);
  setAction('read', / (and )?mark( them| it)? as read(?= )/);
  setAction('keep', / (always )?(keep|show)(?= (?!only))| (never|don't|do not) (mute|hide|touch)(?= )/);
  const muted = take(/ (mute|silence|hide|quiet|ignore)(?= )/);
  if (muted && action === 'keep') throw new RuleError(`"${sentence.trim()}" says both keep and mute. Please choose one.`);

  const rule: Omit<Rule, 'id'> = { kind: 'focus', action: action ?? 'read', enabled: true };
  const kinds: RuleKind[] = [];
  const set = (kind: RuleKind) => { if (!kinds.includes(kind)) kinds.push(kind); };

  const age = take(/ (older than|untouched for|with no activity for)( more than)? (\d+) (day|week|month)s?(?= )/);
  if (age) {
    rule.days = Number(age[3]) * { day: 1, week: 7, month: 30 }[age[4] as 'day' | 'week' | 'month'];
    set('older_than');
  }
  if (focus) set('focus');

  const repos: string[] = [];
  for (let m; (m = take(/ (,|and|or|in|from|for|by)? ?([a-z0-9_.-]+\/(?:[a-z0-9_.-]+|\*))(?= )/)); ) repos.push(m[2]!);
  if (take(/ (draft (pull requests?|prs?)|drafts)( until (they're|they are|it's) ready( for review)?)?(?= )/)) set('drafts');
  if (take(/ (pre-?releases?|beta releases?)(?= )/)) set('prereleases');
  if (take(/ team[- ]mentions?(?= )/)) set('team_mentions');
  if (take(/ (team[- ]review requests?|team[- ]reviews?|(review requests?|reviews) (to|for) (my |a |the |whole |entire )*teams?)(?= )/)) set('team_reviews');
  const ended = take(/ (closed|merged)( (and|or) (closed|merged))?( (pull requests?|prs?|issues?))?( (and|or) (pull requests?|prs?|issues?))?(?= )/)?.[0];
  if (ended) {
    const pulls = / (pull requests?|prs?)(?= |$)/.test(ended);
    if (!ended.includes('closed') || !ended.includes('merged') || pulls !== ended.includes('issue')) {
      throw new RuleError('This rule covers closed issues and closed or merged pull requests together. Write it as "mute closed and merged".');
    }
    set('closed');
  }

  const bots: string[] = [];
  for (let m; (m = take(/ (,|and|or|from|by)? ?([a-z0-9-]+\[bot\]|dependabot|renovate|github-actions|codecov|snyk|mergify|sonarcloud|vercel|netlify|coderabbitai|copilot)(?= )/)); ) bots.push(m[2]!);
  if (bots.length) { rule.bots = bots; set('bots'); }
  if (take(/ (all |every )?(the )?bots?(?= )/)) { if (!bots.length) set('bots'); }
  const everything = take(/ (everything|anything|all)(?= )/);
  if (repos.length) {
    rule.repos = repos;
    if (kinds.length === 0) set('repos');
  }

  text = text.replace(/ (notifications?|alerts?|threads?|updates?|messages?|repos?|repositories|the|my|any|all|from|in|by|on|for|and|please|that|is|are|which|turn|,)(?= )/g, '')
    .replace(/ (notifications?|alerts?|threads?|updates?|from|in|by|on|for|and|the|that|are|,)(?= )/g, '');
  const leftover = text.trim();
  if (leftover) throw new RuleError(`We did not understand "${leftover}" in "${sentence.trim()}". ${EXAMPLES}`);
  if (kinds.length > 1) throw new RuleError(`"${sentence.trim()}" describes more than one thing. Please write one rule for each.`);
  if (kinds.length === 0) {
    throw new RuleError(everything ? 'That would mute your whole inbox. Say which notifications, or use "focus mode".' : `We did not understand "${sentence.trim()}". ${EXAMPLES}`);
  }
  if (!action && !muted && kinds[0] !== 'focus') throw new RuleError(`Say what to do in "${sentence.trim()}", for example "mute" or "mark as done".`);
  rule.kind = kinds[0]!;
  const { id: _id, ...checked } = checkRule(rule);
  return checked;
}
