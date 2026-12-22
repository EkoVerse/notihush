import { decide } from './rules.ts';
import { GitHubError, type GitHubClient } from './github.ts';
import type { MuteAction, Rule, Thread, Verdict } from './types.ts';

export interface Decision {
  thread: Thread;
  verdict: Verdict;
  /** "changed" means the thread got new activity while we were working, so we left it alone. */
  outcome: 'kept' | 'planned' | 'muted' | 'changed';
}

export interface RunResult {
  decisions: Decision[];
  /** Friendly message when the run had to stop early. What was already done stays done. */
  stopped: GitHubError | null;
  truncated: boolean;
}

/**
 * Applies one action, but first checks nothing new happened.
 * This stops us from hiding a mention that arrived a second ago.
 */
export async function applyAction(client: GitHubClient, thread: Thread, action: MuteAction): Promise<'muted' | 'changed'> {
  const fresh = await client.getThread(thread.id);
  if (!fresh || fresh.updated_at !== thread.updated_at || fresh.reason !== thread.reason) return 'changed';
  if (action === 'done') {
    await client.markDone(thread.id);
  } else {
    if (action === 'unsubscribe') await client.unsubscribe(thread.id);
    await client.markRead(thread.id);
  }
  return 'muted';
}

export async function run(options: {
  client: GitHubClient;
  rules: Rule[];
  me: string;
  apply: boolean;
  includeRead?: boolean;
  keepThreads?: ReadonlySet<string>;
  now?: Date;
  maxChanges?: number;
  maxPages?: number;
  onDecision?: (decision: Decision) => void | Promise<void>;
}): Promise<RunResult> {
  const { client, rules, me, apply } = options;
  const result: RunResult = { decisions: [], stopped: null, truncated: false };
  if (!rules.some((r) => r.enabled && r.action !== 'keep')) return result;

  const inbox = await client.list({ includeRead: options.includeRead, maxPages: options.maxPages });
  result.truncated = inbox.truncated;
  let changes = 0;
  for (const thread of inbox.threads) {
    if (changes >= (options.maxChanges ?? Infinity)) { result.truncated = true; break; }
    try {
      const verdict = await decide(thread, rules, client.lookup(thread, me), options);
      // Marking a read thread as read again would do nothing.
      const pointless = verdict.action === 'read' && !thread.unread;
      let outcome: Decision['outcome'] = 'kept';
      if (verdict.action !== 'keep' && !pointless) {
        outcome = apply ? await applyAction(client, thread, verdict.action) : 'planned';
        changes++;
      }
      const decision: Decision = { thread, verdict, outcome };
      result.decisions.push(decision);
      await options.onDecision?.(decision);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      result.stopped = error;
      break;
    }
  }
  return result;
}
