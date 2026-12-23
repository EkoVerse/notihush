import type { Actor, Lookup, MuteAction, Rule, RuleAction, Thread, Verdict } from './types.ts';

/** Never muted unless a rule names the reason in "include". */
export const PROTECTED_REASONS: Record<string, string> = {
  mention: 'you were mentioned directly',
  review_requested: 'a review was requested',
  assign: 'it is assigned to you',
  security_alert: 'it is a security alert',
  approval_requested: 'your approval was requested',
  invitation: 'it is an invitation',
};

/** Gentlest first. When rules disagree, the gentlest one wins. */
const STRENGTH: MuteAction[] = ['read', 'done', 'unsubscribe'];

export function normalizeBot(name: string): string {
  return name.trim().toLowerCase().replace(/^@/, '').replace(/^app\//, '').replace(/\[bot\]$/, '');
}

export function repoMatches(fullName: string, pattern: string): boolean {
  const name = fullName.toLowerCase();
  const wanted = pattern.trim().toLowerCase();
  if (!wanted.includes('/')) return name.startsWith(`${wanted}/`);
  const source = wanted.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${source}$`).test(name);
}

function isAllowedToMute(reason: string, rule: Rule): boolean {
  if (!(reason in PROTECTED_REASONS)) return true;
  if (rule.include?.includes(reason)) return true;
  // Focus mode is the user clearly choosing "only reviews and mentions", so assignments go quiet too.
  return rule.kind === 'focus' && reason === 'assign';
}

function botsMatch(actors: Actor[], rule: Rule): boolean {
  if (actors.length === 0) return false;
  const named = (rule.bots ?? []).map(normalizeBot);
  if (named.length > 0) return actors.every((a) => named.includes(normalizeBot(a.login)));
  return actors.every((a) => a.bot);
}

type Match = boolean | 'unknown';

async function matches(rule: Rule, thread: Thread, lookup: Lookup, now: Date): Promise<Match> {
  switch (rule.kind) {
    case 'repos':
    case 'focus':
      return true;
    case 'team_mentions':
      return thread.reason === 'team_mention';
    case 'older_than': {
      const age = now.getTime() - Date.parse(thread.updated_at);
      return age > (rule.days ?? Infinity) * 86_400_000;
    }
    case 'drafts': {
      if (thread.subject.type !== 'PullRequest') return false;
      const details = await lookup.details();
      return details ? details.draft : 'unknown';
    }
    case 'prereleases': {
      if (thread.subject.type !== 'Release') return false;
      const details = await lookup.details();
      return details ? details.prerelease : 'unknown';
    }
    case 'bots': {
      // Releases are usually published by a bot on behalf of people, so the bot rule leaves them alone.
      if (thread.subject.type === 'Release') return false;
      const actors = await lookup.actors();
      return actors ? botsMatch(actors, rule) : 'unknown';
    }
  }
}

export function describeRule(rule: Rule): string {
  const where = rule.repos?.length && rule.kind !== 'repos' ? ` in ${rule.repos.join(', ')}` : '';
  switch (rule.kind) {
    case 'bots':
      return `${rule.bots?.length ? `Only ${rule.bots.join(', ')} posted` : 'Only bots posted'}${where}`;
    case 'drafts':
      return `Draft pull request${where}`;
    case 'prereleases':
      return `Pre-release${where}`;
    case 'team_mentions':
      return `Team mention, not you personally${where}`;
    case 'repos':
      return `From ${rule.repos?.join(', ')}`;
    case 'older_than':
      return `No activity for more than ${rule.days} days${where}`;
    case 'focus':
      return `Focus mode: only reviews and mentions${where}`;
  }
}

const needsLookup = (rule: Rule) =>
  rule.kind === 'bots' || rule.kind === 'drafts' || rule.kind === 'prereleases';

/**
 * Decides what happens to one notification.
 * Order of safety: things you rescued, protected reasons, "keep" rules, then the gentlest mute.
 */
export async function decide(
  thread: Thread,
  rules: Rule[],
  lookup: Lookup,
  options: { now?: Date; keepThreads?: ReadonlySet<string> } = {},
): Promise<Verdict> {
  const now = options.now ?? new Date();
  const keep = (why: string, ruleId: string | null = null, careful = false): Verdict => ({
    action: 'keep', ruleId, why, careful,
  });

  if (options.keepThreads?.has(thread.id)) return keep('You asked us to leave this one alone');

  const inScope = rules.filter(
    (r) => r.enabled && (!r.repos?.length || r.repos.some((p) => repoMatches(thread.repository.full_name, p))),
  );
  const keepRules = inScope.filter((r) => r.action === 'keep');
  const muteRules = inScope.filter((r) => r.action !== 'keep' && isAllowedToMute(thread.reason, r));

  if (muteRules.length === 0) {
    const reason = PROTECTED_REASONS[thread.reason];
    return keep(reason ? `Kept because ${reason}` : 'No rule matched');
  }

  let careful = false;
  for (const rule of keepRules) {
    const hit = await matches(rule, thread, lookup, now);
    if (hit === 'unknown') return keep('A "keep" rule could not be checked, so we kept it', rule.id, true);
    if (hit) return keep(`Your "keep" rule: ${describeRule(rule)}`, rule.id);
  }

  let best: Rule | null = null;
  const strength = (a: RuleAction) => STRENGTH.indexOf(a as MuteAction);
  // Cheap rules first, so we can skip lookups that cannot change the answer.
  for (const rule of [...muteRules].sort((a, b) => Number(needsLookup(a)) - Number(needsLookup(b)))) {
    if (best && strength(best.action) <= strength(rule.action)) continue;
    const hit = await matches(rule, thread, lookup, now);
    if (hit === 'unknown') careful = true;
    else if (hit) best = rule;
  }
  if (!best) return keep(careful ? 'We could not check this one, so we kept it' : 'No rule matched', null, careful);

  // Releases and workflow runs have no people attached, so there is nothing more to check.
  const { type } = thread.subject;
  if (type !== 'Release' && type !== 'CheckSuite' && type !== 'WorkflowRun') {
    // The label on a thread can say "subscribed" even when you were mentioned or made reviewer as it was
    // opened. GitHub's own record of why you are involved has the real reason, also for private repositories.
    const personal = await lookup.personal();
    if (personal && !isAllowedToMute(personal, best)) return keep(`Kept because ${PROTECTED_REASONS[personal]}`);

    // That record keeps only one reason, so look at the thread itself too.
    const mayHideReview = type !== 'PullRequest' || isAllowedToMute('review_requested', best);
    const mayHideAssigned = (type !== 'PullRequest' && type !== 'Issue') || isAllowedToMute('assign', best);
    if (personal === 'unknown' || !(mayHideReview && mayHideAssigned)) {
      const details = await lookup.details();
      if (details?.reviewMe && !mayHideReview) return keep('Kept because a review was requested from you');
      if (details?.assignedMe && !mayHideAssigned) return keep('Kept because it is assigned to you');
      // No record at all means you only watch the repository, so nobody is waiting for you there.
      if (!details && personal !== null) {
        if (personal !== 'team_mention') return keep('You are involved and we could not check how, so we kept it', best.id, true);
        return { action: 'read', ruleId: best.id, why: `${describeRule(best)}. We could not rule out a review request, so it stays in your inbox`, careful: true };
      }
    }
  }
  // GitHub accepts "unsubscribe" for these but ignores it: every release or run is its own thread.
  if (best.action === 'unsubscribe' && (thread.subject.type === 'Release' || thread.subject.type === 'CheckSuite')) {
    return { action: 'read', ruleId: best.id, why: `${describeRule(best)}. This kind cannot be unsubscribed, so it was only marked read`, careful };
  }
  return { action: best.action, ruleId: best.id, why: describeRule(best), careful };
}
