import type { Rule, RuleKind } from '../../src/core/types.ts';
import { RuleError } from '../../src/core/config.ts';

export interface Plan {
  id: 'free' | 'pro' | 'team';
  name: string;
  /** How many muting rules. "Keep" rules are always free, because they only make things safer. */
  maxRules: number;
  kinds: RuleKind[];
  checkMinutes: number;
  historyDays: number;
}

const BASIC: RuleKind[] = ['bots', 'drafts', 'prereleases', 'closed', 'focus'];
const ALL: RuleKind[] = [...BASIC, 'team_mentions', 'team_reviews', 'repos', 'older_than'];

export const PLANS: Record<Plan['id'], Plan> = {
  free: { id: 'free', name: 'Free', maxRules: 3, kinds: BASIC, checkMinutes: 30, historyDays: 7 },
  pro: { id: 'pro', name: 'Pro', maxRules: 50, kinds: ALL, checkMinutes: 5, historyDays: 90 },
  team: { id: 'team', name: 'Team', maxRules: 50, kinds: ALL, checkMinutes: 5, historyDays: 90 },
};
export const planOf = (id: string): Plan => PLANS[id as Plan['id']] ?? PLANS.free;

const KIND_NAMES: Record<RuleKind, string> = {
  bots: 'bot', drafts: 'draft', prereleases: 'pre-release', focus: 'focus mode',
  closed: 'closed and merged', team_mentions: 'team mention', team_reviews: 'team review request', repos: 'repository', older_than: 'age',
};

/** Refuses rules the plan does not cover, when the user saves them. */
export function checkPlan(plan: Plan, rules: Rule[]): void {
  const muting = rules.filter((r) => r.action !== 'keep' && r.enabled);
  const locked = muting.find((r) => !plan.kinds.includes(r.kind));
  if (locked) throw new RuleError(`The ${KIND_NAMES[locked.kind]} rule is part of the Pro plan.`);
  if (muting.length > plan.maxRules) throw new RuleError(`The ${plan.name} plan covers ${plan.maxRules} muting rules at a time. Switch one off first.`);
}

/** The rules that really run. After a downgrade, extra muting rules rest; "keep" rules always run. */
export function activeRules(plan: Plan, rules: Rule[]): Rule[] {
  let left = plan.maxRules;
  return rules.filter((r) => r.enabled && (r.action === 'keep' || (plan.kinds.includes(r.kind) && left-- > 0)));
}
