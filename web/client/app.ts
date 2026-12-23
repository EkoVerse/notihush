import type { Rule, RuleAction, RuleKind } from '../../src/core/types.ts';
import { $, h } from './dom.ts';

interface Me {
  login: string; apply: boolean; waitMinutes: number; rules: Rule[]; interest: string | null; checking: boolean; paymentsOpen: boolean;
  plan: { id: string; name: string; kinds: RuleKind[]; maxRules: number; checkMinutes: number; historyDays: number };
  problem: { kind: string; text: string } | null; lastCheckAt: number | null; nextCheckAt: number;
  counts: { muted: number; waiting: number; preview: number; week: number };
  team: { name: string; owner: boolean; active: boolean; members: number; rules: Rule[] } | null;
}
interface Item { id: number; title: string; repo: string; link: string; action: RuleAction; why: string; status: string; dueAt: number | null; at: number }

const KINDS: Record<RuleKind, { label: string; hint: string }> = {
  bots: { label: 'Mute bots', hint: 'When only bots did something, like Dependabot or Renovate' },
  drafts: { label: 'Mute draft pull requests', hint: 'We tell you here when one is ready' },
  prereleases: { label: 'Mute pre-releases', hint: 'Full releases still come through' },
  closed: { label: 'Mute closed and merged', hint: 'Finished review requests and assignments too. Direct mentions stay' },
  focus: { label: 'Focus mode', hint: 'Only review requests, direct mentions and security alerts' },
  team_mentions: { label: 'Mute team mentions', hint: 'Mentions of you personally stay' },
  team_reviews: { label: 'Mute team review requests', hint: 'Requests sent to you personally stay' },
  repos: { label: 'Mute repositories', hint: 'Everything from them, except when you are needed' },
  older_than: { label: 'Mute old threads', hint: 'No activity for the number of days you choose' },
};
const ACTIONS: Record<RuleAction, string> = { read: 'Mark as read', done: 'Mark as done', unsubscribe: 'Unsubscribe', keep: 'Always keep' };
const DID: Record<string, string> = { read: 'Marked read', done: 'Marked done', unsubscribe: 'Unsubscribed' };

let me: Me;
let items: Item[] = [];
let more = false;
let readyDrafts: Item[] = [];
let toastTimer = 0;

function toast(text: string, link?: string) {
  $('toast').replaceChildren(text, ...(link ? [' ', h('a', { href: link, target: '_blank', rel: 'noopener' }, 'Open GitHub')] : []));
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { $('toast').hidden = true; }, link ? 12_000 : 5000);
}

class SignedOut extends Error {}
async function call(method: string, path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('We could not reach NotiHush. Check your internet connection.');
  }
  const answer = await res.json().catch(() => ({ error: 'Something went wrong. Please try again.' }));
  if (res.status === 401) throw new SignedOut();
  if (!res.ok) throw new Error(answer.error);
  return answer;
}
async function refresh() {
  const [next, list, ready] = await Promise.all([call('GET', '/api/me'), call('GET', '/api/events'), call('GET', '/api/events?show=ready')]);
  me = next; items = list.events; more = list.more; readyDrafts = ready.events;
  draw();
}
/** Runs one change, shows the answer, and always ends with what the server really has. */
type Work = () => Promise<{ message?: string; link?: string } | void>;
/** Runs one action and says how it went. true when it worked. */
async function act(work: Work): Promise<boolean> {
  try {
    const answer = await work();
    if (answer?.message) toast(answer.message, answer.link);
    await refresh();
    return true;
  } catch (error) {
    if (error instanceof SignedOut) signedOut();
    else {
      toast((error as Error).message);
      if (me) draw();
    }
    return false;
  }
}
/** For actions that start a check. */
async function actAndFollow(work: Work) {
  const before = me.lastCheckAt;
  if (await act(work)) await followCheck(before);
}
/** Refreshes the page until a check newer than "before" is finished. */
async function followCheck(before: number | null) {
  for (let i = 0; i < 20 && (me.checking || me.lastCheckAt === before); i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try { await refresh(); } catch { return; }
  }
}
const saveRules = (rules: Rule[], team = false) =>
  (team ? act : actAndFollow)(() => call('PUT', team ? '/api/team/rules' : '/api/rules', { rules }));

const ago = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
const until = (at: number) => { const m = Math.max(1, Math.round((at - Date.now()) / 60_000)); return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`; };
/** Items are marked done by the first check after their waiting time ends. */
const doneAt = (dueAt: number) => {
  const step = me.plan.checkMinutes * 60_000;
  const next = Math.max(me.nextCheckAt, Date.now());
  return next + Math.max(0, Math.ceil((dueAt - next) / step)) * step;
};
const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function detail(rule: Rule): string {
  const parts: string[] = [];
  if (rule.bots) parts.push(`Bots: ${rule.bots.join(', ')}`);
  if (rule.repos) parts.push(`${rule.kind === 'repos' ? '' : 'Only in '}${rule.repos.join(', ')}`);
  if (rule.days) parts.push(`${rule.days} days`);
  return parts.join('. ') || KINDS[rule.kind].hint;
}

function ruleRow(rule: Rule, rules: Rule[], team: boolean): HTMLElement {
  const locked = !team && rule.action !== 'keep' && !me.plan.kinds.includes(rule.kind);
  const label = rule.action === 'keep' ? 'Always keep' : KINDS[rule.kind].label;
  const change = (patch: Partial<Rule>) => saveRules(rules.map((r) => (r.id === rule.id ? { ...r, ...patch } : r)), team);
  const actions = (Object.keys(ACTIONS) as RuleAction[]).filter((a) => a !== 'keep' && !((rule.kind === 'drafts' || rule.kind === 'prereleases') && a === 'unsubscribe'));
  return h('div', { className: 'rule' }, h('div', { className: 'row' },
    h('label', { className: 'switch' },
      h('input', { type: 'checkbox', checked: rule.enabled && !locked, disabled: locked, onchange: (e: Event) => change({ enabled: (e.target as HTMLInputElement).checked }) }),
      h('span', {}, label, h('span', { className: 'hint' }, locked ? 'Resting: part of the Pro plan' : detail(rule)))),
    h('div', { className: 'row' },
      rule.action !== 'keep' && h('select', { 'aria-label': `Action for: ${label}`, disabled: locked, onchange: (e: Event) => change({ action: (e.target as HTMLSelectElement).value as RuleAction }) },
        ...actions.map((a) => h('option', { value: a, selected: a === rule.action }, ACTIONS[a]))),
      h('button', { className: 'button plain tight', 'aria-label': `Remove rule: ${label}, ${detail(rule)}`, onclick: () => saveRules(rules.filter((r) => r.id !== rule.id), team) }, 'Remove'))));
}

/** Rules the user has not added yet, shown as switches that are off. */
function offRow(kind: RuleKind, rules: Rule[], team: boolean): HTMLElement {
  const locked = !team && !me.plan.kinds.includes(kind);
  const add = (extra: Partial<Rule> = {}) => saveRules([...rules, { id: newId(), kind, action: 'read', enabled: true, ...extra }], team);
  const box = h('div', { className: 'rule' });
  const toggle = h('input', {
    type: 'checkbox', disabled: locked,
    onchange: () => {
      if (kind !== 'repos' && kind !== 'older_than') return void add();
      if (!toggle.checked) return void box.lastElementChild!.remove();
      const input = kind === 'repos'
        ? h('input', { type: 'text', placeholder: 'acme/website, acme/*', 'aria-label': 'Repositories, separated by commas' })
        : h('input', { type: 'number', min: '1', max: '3650', value: '30', 'aria-label': 'Days without activity' });
      box.append(h('form', {
        className: 'field',
        onsubmit: (e: Event) => {
          e.preventDefault();
          void add(kind === 'repos' ? { repos: input.value.split(',').map((r) => r.trim()).filter(Boolean) } : { days: Number(input.value) });
        },
      }, input, h('button', { className: 'button main tight' }, 'Add')));
      input.focus();
    },
  });
  box.append(h('div', { className: 'row' }, h('label', { className: 'switch' }, toggle,
    h('span', {}, KINDS[kind].label, h('span', { className: 'hint' }, KINDS[kind].hint))), locked && h('span', { className: 'tag' }, 'Pro')));
  return box;
}

function rulesPanel(title: string, rules: Rule[], team: boolean): HTMLElement {
  const missing = (Object.keys(KINDS) as RuleKind[]).filter((k) => !rules.some((r) => r.kind === k && r.action !== 'keep'));
  const text = h('input', { type: 'text', placeholder: 'mute dependabot in acme/website', 'aria-label': 'Write a rule' });
  return h('section', { className: 'panel' }, h('h2', {}, title),
    h('div', {}, ...rules.map((r) => ruleRow(r, rules, team)), ...missing.map((k) => offRow(k, rules, team))),
    h('form', {
      className: 'field',
      onsubmit: (e: Event) => {
        e.preventDefault();
        void (team ? act : actAndFollow)(async () => {
          const { rule } = await call('POST', '/api/parse', { text: text.value });
          await call('PUT', team ? '/api/team/rules' : '/api/rules', { rules: [...rules, { ...rule, id: newId() }] });
          return { message: 'Rule added.' };
        });
      },
    }, text, h('button', { className: 'button tight' }, 'Add rule')),
    h('p', { className: 'small soft' }, 'Or write one, like "keep everything from acme/website" or "mute renovate and mark as done".'),
    h('p', { className: 'small soft' }, 'Private repositories: we ask GitHub only for your notifications, so we can\'t see who posted or what is a draft or closed. Bot, draft, pre-release, closed and team review rules leave private items alone. Other rules keep a private item when you are involved in it.'));
}

function itemRow(item: Item): HTMLElement {
  const state = item.status === 'preview' ? 'Would mute' : item.status === 'waiting' ? `Done in about ${until(doneAt(item.dueAt ?? Date.now()))}`
    : item.status === 'undone' ? 'Undone' : DID[item.action];
  return h('li', { className: 'note' },
    h('a', { className: 'title', href: item.link, target: '_blank', rel: 'noopener' }, item.title),
    item.status === 'muted' || item.status === 'waiting'
      ? h('button', { className: 'button plain tight', 'aria-label': `Undo: ${item.title}`, onclick: () => act(() => call('POST', `/api/events/${item.id}/undo`, {})) }, 'Undo')
      : h('span', {}),
    h('span', { className: 'meta' }, h('strong', {}, state ?? ''), ` - ${item.repo} - ${item.why} - ${ago(item.at)}`));
}

function teamPanel(): HTMLElement {
  if (!me.team) {
    if (me.plan.id !== 'team') return h('section', { className: 'panel' }, h('h2', {}, 'Team'), h('p', { className: 'soft' }, 'Share rules with your whole team. Part of the Team plan. To join a team, open the invite link you were sent.'));
    const name = h('input', { type: 'text', maxLength: 60, placeholder: 'Team name', 'aria-label': 'Team name' });
    return h('section', { className: 'panel' }, h('h2', {}, 'Team'), h('form', { className: 'field', onsubmit: (e: Event) => { e.preventDefault(); void act(() => call('POST', '/api/team', { name: name.value })); } }, name, h('button', { className: 'button main tight' }, 'Create team')));
  }
  const { team } = me;
  const link = h('input', { type: 'text', readOnly: true, hidden: true, 'aria-label': 'Invite link' });
  return h('section', { className: 'panel' }, h('h2', {}, team.name),
    h('p', { className: 'soft' }, `${team.members} ${team.members === 1 ? 'person' : 'people'}. ${team.active ? 'Team rules run for everyone, next to their own rules.' : 'Team rules are resting because the Team plan is not active.'}`),
    team.owner && team.active ? h('div', { className: 'field' }, h('button', {
      className: 'button tight',
      onclick: async () => { try { const a = await call('POST', '/api/team/invite', {}); link.value = a.link; link.hidden = false; link.select(); toast(a.message); } catch (e) { toast((e as Error).message); } },
    }, 'Make invite link'), link) : !team.owner && h('ul', {}, ...team.rules.map((r) => h('li', {}, `${r.action === 'keep' ? 'Always keep' : KINDS[r.kind].label}: ${detail(r)}`))),
    h('div', {}, h('button', {
      className: 'button danger tight',
      onclick: () => { if (confirm(team.owner ? 'Close this team for everyone?' : 'Leave this team?')) void act(() => call('POST', '/api/team/leave', {})); },
    }, team.owner ? 'Close team' : 'Leave team')));
}

function draw() {
  $('account').replaceChildren(h('span', { className: 'soft' }, me.login),
    h('button', { className: 'button plain tight', onclick: async () => { try { await call('POST', '/api/logout', {}); } catch { /* already signed out */ } location.href = '/'; } }, 'Sign out'));
  const hasRules = me.rules.some((r) => r.enabled && r.action !== 'keep') || !!me.team;
  const banner = me.problem
    ? h('div', { className: 'banner', role: 'alert' }, h('p', {}, me.problem.text), me.problem.kind !== 'temporary' && h('a', { className: 'button tight', href: '/auth/login' }, 'Sign in again'))
    : !me.apply && h('div', { className: 'banner calm' },
      h('p', {}, hasRules ? `Preview: your rules would mute ${me.counts.preview}. Nothing has been changed on GitHub.` : 'Welcome! Switch on a rule below to see what it would mute. Nothing changes on GitHub yet.'),
      hasRules && h('button', { className: 'button main', onclick: () => actAndFollow(() => call('PUT', '/api/settings', { apply: true })) }, 'Turn on NotiHush'));
  const stat = (n: number, label: string) => h('div', {}, h('strong', {}, String(n)), h('span', { className: 'soft small' }, label));
  const status = h('section', { className: 'panel' },
    h('div', { className: 'row' }, h('h1', { className: 'small-title' }, me.apply ? 'NotiHush is on' : 'Preview mode'),
      h('div', { className: 'row' },
        me.apply && h('button', { className: 'button plain tight', onclick: () => act(() => call('PUT', '/api/settings', { apply: false })) }, 'Pause'),
        h('button', { className: 'button tight', disabled: me.checking, onclick: () => actAndFollow(() => call('POST', '/api/check', {})) }, me.checking ? 'Checking...' : 'Check now'))),
    h('div', { className: 'stats' }, stat(me.counts.week, 'muted in 7 days'), stat(me.counts.waiting, 'waiting to be marked done'), stat(me.counts.preview, 'would be muted')),
    h('p', { className: 'small soft' }, `${me.lastCheckAt ? `Last check ${ago(me.lastCheckAt)}. ` : ''}Checks every ${me.plan.checkMinutes} minutes.`));
  const drafts = readyDrafts.length > 0 && h('section', { className: 'panel' }, h('h2', {}, 'Ready for review'),
    h('p', { className: 'soft small' }, 'These were drafts when we muted them.'),
    h('ul', { className: 'note-list' }, ...readyDrafts.map((d) => h('li', { className: 'note' }, h('a', { className: 'title', href: d.link, target: '_blank', rel: 'noopener' }, d.title), h('span', { className: 'meta' }, d.repo)))));
  const activity = h('section', { className: 'panel' }, h('h2', {}, me.apply ? 'What was muted' : 'What would be muted'),
    items.length ? h('ul', { className: 'note-list' }, ...items.map(itemRow)) : h('p', { className: 'soft' }, 'Nothing yet. Matching notifications will appear here with the reason.'),
    more && h('div', {}, h('button', { className: 'button plain tight', onclick: async () => {
      try { const list = await call('GET', `/api/events?before=${items.at(-1)!.id}`); items = [...items, ...list.events]; more = list.more; draw(); } catch (e) { toast((e as Error).message); }
    } }, 'Show older')));
  const waits: [number, string][] = [[0, 'No wait'], [10, '10 minutes'], [60, '1 hour'], [360, '6 hours'], [1440, '1 day']];
  const settings = h('section', { className: 'panel' }, h('h2', {}, 'Settings'),
    h('label', { className: 'row' }, 'Wait before marking as done',
      h('select', { onchange: (e: Event) => act(() => call('PUT', '/api/settings', { waitMinutes: Number((e.target as HTMLSelectElement).value) })) },
        ...waits.map(([v, t]) => h('option', { value: String(v), selected: v === me.waitMinutes }, t)))),
    h('p', { className: 'small soft' }, `You can fully undo an item during this time. It is marked done at the first check after that, and checks run every ${me.plan.checkMinutes} minutes.`),
    h('div', {}, h('button', { className: 'button danger tight', onclick: async () => {
      if (!confirm('Delete your account and all your data? This cannot be undone.')) return;
      try { const a = await call('DELETE', '/api/account'); alert(a.message); location.href = '/'; } catch (e) { toast((e as Error).message); }
    } }, 'Delete my account')));
  const plan = h('section', { className: 'panel' }, h('h2', {}, `${me.plan.name} plan`),
    h('p', {}, `${me.plan.maxRules} muting rules, checks every ${me.plan.checkMinutes} minutes, ${me.plan.historyDays} days of history.`),
    me.plan.id === 'free' && (me.paymentsOpen ? h('div', { className: 'field' }, ...(['pro', 'team'] as const).map((p) => h('button', { className: 'button tight', onclick: async () => {
      try { location.href = (await call('POST', '/api/upgrade', { plan: p })).link; } catch (e) { toast((e as Error).message); }
    } }, `Upgrade to ${p === 'pro' ? 'Pro' : 'Team'}`))) : me.interest ? h('p', { className: 'soft' }, `You asked about ${me.interest === 'pro' ? 'Pro' : 'Team'}. It is not open yet.`)
      : h('div', { className: 'field' }, ...(['pro', 'team'] as const).map((p) => h('button', { className: 'button tight', onclick: () => act(() => call('POST', '/api/interest', { plan: p })) }, `I want ${p === 'pro' ? 'Pro' : 'Team'}`)))));
  $('app').replaceChildren(...[banner, status, drafts, rulesPanel('Your rules', me.rules, false), activity,
    teamPanel(), me.team?.owner && me.team.active && rulesPanel('Team rules', me.team.rules, true), settings, plan].filter((x): x is HTMLElement => !!x));
}

function signedOut() {
  $('account').replaceChildren();
  $('app').replaceChildren(h('section', { className: 'panel' }, h('h1', {}, 'Please sign in'),
    h('p', {}, 'NotiHush asks GitHub for one permission: your notifications.'), h('div', {}, h('a', { className: 'button main', href: '/auth/login' }, 'Sign in with GitHub'))));
}

async function start() {
  const invite = /^#join=([\w-]+)$/.exec(location.hash)?.[1];
  if (invite) {
    sessionStorage.setItem('invite', invite);
    history.replaceState(null, '', '/app');
  }
  try {
    await refresh();
  } catch (error) {
    if (error instanceof SignedOut) return signedOut();
    $('app').replaceChildren(h('div', { className: 'banner', role: 'alert' }, (error as Error).message, h('button', { className: 'button tight', onclick: () => location.reload() }, 'Try again')));
    return;
  }
  const code = sessionStorage.getItem('invite');
  if (code) {
    sessionStorage.removeItem('invite');
    if (confirm('Join this team? Its shared rules will also run on your notifications.')) await act(() => call('POST', '/api/team/join', { code }));
  }
  if (me.checking || (me.rules.length > 0 && !me.lastCheckAt)) void followCheck(me.lastCheckAt);
  // Keep the page current, but never redraw while someone is typing.
  setInterval(() => {
    const typing = document.activeElement?.matches('input[type=text], input[type=number], select');
    if (!document.hidden && !typing) refresh().catch((e) => { if (e instanceof SignedOut) signedOut(); });
  }, 60_000);
}
void start();
