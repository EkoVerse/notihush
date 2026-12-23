/** What a rule does to a matching notification. "keep" always wins over the others. */
export type RuleAction = 'keep' | 'read' | 'done' | 'unsubscribe';
export type MuteAction = Exclude<RuleAction, 'keep'>;

export type RuleKind =
  | 'bots'
  | 'drafts'
  | 'prereleases'
  | 'closed'
  | 'team_mentions'
  | 'team_reviews'
  | 'repos'
  | 'older_than'
  | 'focus';

export interface Rule {
  id: string;
  kind: RuleKind;
  action: RuleAction;
  enabled: boolean;
  /** Only look at these repositories ("owner/name", "owner/*" or "owner"). Required for kind "repos". */
  repos?: string[];
  /** Only these bots. Empty means every bot. */
  bots?: string[];
  /** For kind "older_than". */
  days?: number;
  /** Protected reasons the user has clearly chosen to mute as well, e.g. "review_requested". */
  include?: string[];
}

/** The parts of a GitHub notification thread that we use. */
export interface Thread {
  id: string;
  unread: boolean;
  reason: string;
  updated_at: string;
  last_read_at: string | null;
  subject: { title: string; url: string | null; latest_comment_url: string | null; type: string };
  repository: { full_name: string; private: boolean; html_url?: string };
}

export interface Actor {
  login: string;
  bot: boolean;
}

/** Facts about the issue, pull request or release behind a notification. */
export interface Details {
  draft: boolean;
  prerelease: boolean;
  /** A closed or merged pull request, or a closed issue. */
  closed: boolean;
  /** You are personally asked to review. */
  reviewMe: boolean;
  /** It is assigned to you. */
  assignedMe: boolean;
}

/** Looks things up only when a rule needs them. null means "could not be checked". */
export interface Lookup {
  details(): Promise<Details | null>;
  /** Everyone who did something since you last read the thread, not counting you. */
  actors(): Promise<Actor[] | null>;
  /** Why GitHub links you personally to this thread. null when you only see it because you watch the repository. */
  personal(): Promise<string | null>;
  /** A team was asked to review, and you were never asked by name and did not take part. */
  teamReviewOnly(): Promise<boolean | null>;
}

export interface Verdict {
  action: RuleAction;
  ruleId: string | null;
  why: string;
  /** True when something could not be checked, so we chose the careful option. */
  careful: boolean;
}
