// The demo runs the same rule engine as the product, on made-up notifications.
import { decide } from '../../src/core/rules.ts';
import type { Actor, Details, Rule, Thread } from '../../src/core/types.ts';
import { $, h } from './dom.ts';

const day = 86_400_000;
const now = new Date();
interface Sample { thread: Thread; details: Partial<Details>; actors: Actor[] }
let id = 0;
function sample(title: string, repo: string, type: string, reason: string, age: number, who: string, details: Partial<Details> = {}): Sample {
  return {
    thread: {
      id: String(++id), unread: true, reason, updated_at: new Date(now.getTime() - age * day).toISOString(), last_read_at: null,
      subject: { title, url: 'sample', latest_comment_url: null, type }, repository: { full_name: repo, private: false },
    },
    details, actors: [{ login: who, bot: who.endsWith('[bot]') }],
  };
}
const inbox: Sample[] = [
  sample('Fix login timeout on slow networks', 'acme/website', 'PullRequest', 'review_requested', 0.1, 'priya', { reviewMe: true }),
  sample('Bump vite from 7.1.2 to 7.1.3', 'acme/website', 'PullRequest', 'subscribed', 0.2, 'dependabot[bot]'),
  sample('Can you check the invoice totals?', 'acme/billing', 'Issue', 'mention', 0.3, 'marco'),
  sample('WIP: try a new cache', 'acme/api', 'PullRequest', 'subscribed', 0.4, 'lena', { draft: true }),
  sample('v4.0.0-beta.6', 'tools/bundler', 'Release', 'subscribed', 0.6, 'jo', { prerelease: true }),
  sample('Update dependency eslint to v10', 'acme/api', 'PullRequest', 'subscribed', 0.8, 'renovate[bot]'),
  sample('Office move: new desk plan', 'acme/everyone', 'Issue', 'team_mention', 1, 'sam'),
  sample('Remove the old banner', 'acme/website', 'PullRequest', 'subscribed', 1.5, 'lena', { closed: true }),
  sample('v3.9.2', 'tools/bundler', 'Release', 'subscribed', 2, 'jo'),
  sample('Bump actions/checkout from 5 to 6', 'acme/api', 'PullRequest', 'review_requested', 2.5, 'dependabot[bot]', { reviewMe: true }),
  sample('Discuss: rename the utils folder', 'acme/api', 'Issue', 'subscribed', 45, 'noor'),
];
const rules: (Rule & { label: string })[] = [
  { id: 'bots', kind: 'bots', action: 'read', enabled: true, label: 'Mute bots' },
  { id: 'drafts', kind: 'drafts', action: 'read', enabled: false, label: 'Mute draft pull requests' },
  { id: 'pre', kind: 'prereleases', action: 'read', enabled: false, label: 'Mute pre-releases' },
  { id: 'closed', kind: 'closed', action: 'read', enabled: false, label: 'Mute closed and merged' },
  { id: 'team', kind: 'team_mentions', action: 'read', enabled: false, label: 'Mute team mentions' },
  { id: 'old', kind: 'older_than', days: 30, action: 'read', enabled: false, label: 'Mute older than 30 days' },
  { id: 'focus', kind: 'focus', action: 'read', enabled: false, label: 'Focus mode' },
];

let latest = 0;
async function draw() {
  const turn = ++latest;
  let left = 0;
  const rows = await Promise.all(inbox.map(async ({ thread, details, actors }) => {
    const verdict = await decide(thread, rules, {
      details: async () => ({ draft: false, prerelease: false, closed: false, reviewMe: false, assignedMe: false, ...details }),
      actors: async () => actors,
      personal: async () => null,
      teamReviewOnly: async () => false,
    }, { now });
    const quiet = verdict.action !== 'keep';
    if (!quiet) left++;
    const safe = !quiet && verdict.why.startsWith('Kept because');
    return h('li', { className: quiet ? 'note quiet' : 'note' },
      h('span', { className: 'title' }, thread.subject.title),
      h('span', { className: `tag ${quiet ? 'muted' : safe ? 'kept' : ''}` }, quiet ? 'Muted' : safe ? 'Always kept' : 'Unread'),
      h('span', { className: 'meta' }, `${thread.repository.full_name} - ${quiet || safe ? verdict.why : `from ${actors[0]!.login}`}`));
  }));
  if (turn !== latest) return; // A newer click is already being drawn.
  $('demo-list').replaceChildren(...rows);
  $('demo-left').textContent = String(left);
  $('demo-text').textContent = `unread of ${inbox.length} in this sample inbox`;
}

for (const rule of rules) {
  $('demo-rules').append(h('label', { className: 'switch' },
    h('input', { type: 'checkbox', checked: rule.enabled, onchange: (e: Event) => { rule.enabled = (e.target as HTMLInputElement).checked; void draw(); } }),
    rule.label));
}
void draw();

const messages: Record<string, string> = {
  expired: 'That sign-in took too long or was interrupted. Please try again.',
  cancelled: 'Sign-in was cancelled. Nothing was connected.',
  permission: 'NotiHush needs the notifications permission to work. Please sign in again and allow it.',
  github: 'GitHub had a problem while signing you in. Please try again in a minute.',
};
const message = messages[new URLSearchParams(location.search).get('login') ?? ''];
if (message) {
  $('login-message').hidden = false;
  $('login-message').append(h('div', { className: 'banner' }, message, h('a', { className: 'button tight', href: '/auth/login' }, 'Try again')));
  history.replaceState(null, '', '/');
}
