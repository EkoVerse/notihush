import type { Actor, Details, Lookup, Thread } from './types.ts';

export type GitHubErrorKind = 'login' | 'permission' | 'rate_limit' | 'network' | 'github' | 'budget';

/** An error with a message a person can act on. Never contains the token. */
export class GitHubError extends Error {
  kind: GitHubErrorKind;
  retryAt: Date | null;
  constructor(kind: GitHubErrorKind, message: string, retryAt: Date | null = null) {
    super(message);
    this.name = 'GitHubError';
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

export interface ClientOptions {
  token: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** GitHub asks for at least one second between changes. */
  writeDelayMs?: number;
  /** Longest pause we will sit through before giving up until the next run. */
  maxWaitMs?: number;
  /** Stop with a "budget" error after this many requests. */
  maxRequests?: number;
}

export interface ListResult {
  notModified: boolean;
  threads: Thread[];
  lastModified: string | null;
  pollSeconds: number;
  /** True when the inbox was larger than we were allowed to read this time. */
  truncated: boolean;
  /** False when we continued from the middle of a very large inbox. */
  fromTop: boolean;
}

/** Ordinary user accounts that are really bots. GitHub does not label these. */
const BOT_ACCOUNTS = new Set([
  'renovate-bot', 'codecov-commenter', 'coveralls', 'snyk-bot', 'k8s-ci-robot', 'googlebot',
  'greenkeeperio-bot', 'dependabot-preview', 'pyup-bot', 'rust-highfive', 'rustbot', 'bors',
]);

const PAGE_SIZE = 50;

interface Json { [key: string]: any }

export class GitHubClient {
  private token: string;
  private baseUrl: string;
  private doFetch: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private now: () => Date;
  private writeDelayMs: number;
  private maxWaitMs: number;
  private maxRequests: number;
  private lastWrite = 0;
  private scopes: string[] | null = null;
  requests = 0;

  constructor(options: ClientOptions) {
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
    this.doFetch = options.fetch ?? ((...args) => fetch(...args));
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? (() => new Date());
    this.writeDelayMs = options.writeDelayMs ?? 1000;
    this.maxWaitMs = options.maxWaitMs ?? 60_000;
    this.maxRequests = options.maxRequests ?? Infinity;
  }

  /** Sends one request, waiting politely when GitHub asks us to slow down. */
  private async send(method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
    const url = path.startsWith('http') ? path : this.baseUrl + path;
    // The token must never leave GitHub, even if a response contains an odd link.
    if (new URL(url).origin !== new URL(this.baseUrl).origin) {
      throw new GitHubError('github', 'GitHub returned a link to another site, so we did not open it.');
    }
    if (method !== 'GET') {
      const wait = this.lastWrite + this.writeDelayMs - Date.now();
      if (this.lastWrite && wait > 0) await this.sleep(wait);
      this.lastWrite = Date.now();
    }
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= this.maxRequests) throw new GitHubError('budget', 'There is more to do. We will continue in a moment.');
      let res: Response;
      try {
        this.requests++;
        res = await this.doFetch(url, {
          method,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${this.token}`,
            'User-Agent': 'notihush',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...init.headers,
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        });
      } catch {
        if (attempt < 2) { await this.sleep(1000 * 2 ** attempt); continue; }
        throw new GitHubError('network', 'We could not reach GitHub. Check your internet connection and try again.');
      }
      const scopeHeader = res.headers.get('x-oauth-scopes');
      if (scopeHeader !== null) this.scopes = scopeHeader.split(',').map((s) => s.trim()).filter(Boolean);

      if (res.status >= 500 && attempt < 2) { await this.sleep(1000 * 2 ** attempt); continue; }
      if (res.status === 403 || res.status === 429) {
        const pause = await this.rateLimitPause(res);
        if (pause !== null) {
          if (pause <= this.maxWaitMs && attempt < 2) { await this.sleep(pause); continue; }
          const at = new Date(this.now().getTime() + pause);
          throw new GitHubError('rate_limit', `GitHub asked us to slow down. We will carry on after ${at.toISOString().slice(11, 16)} UTC.`, at);
        }
      }
      return res;
    }
  }

  /** How long to wait in ms, or null when the refusal is not about rate limits. */
  private async rateLimitPause(res: Response): Promise<number | null> {
    const retryAfter = Number(res.headers.get('retry-after'));
    if (retryAfter > 0) return retryAfter * 1000;
    if (res.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      return Math.max(1000, reset - this.now().getTime() + 1000);
    }
    const text = await res.clone().text().catch(() => '');
    if (res.status === 429 || /rate limit/i.test(text)) return 60_000;
    return null;
  }

  private fail(res: Response): GitHubError {
    if (res.status === 401) {
      return new GitHubError('login', 'GitHub no longer accepts this login. Please sign in again or create a new token.');
    }
    if (res.status === 403 || res.status === 404) {
      if (res.headers.get('x-github-sso')) {
        return new GitHubError('permission', 'Your organization needs you to approve this login for single sign-on in your GitHub settings.');
      }
      return new GitHubError('permission', 'This login cannot read notifications. Use a classic token with the "notifications" permission; the newer fine-grained tokens do not work for this.');
    }
    return new GitHubError('github', `GitHub had a problem (code ${res.status}). We will try again on the next run.`);
  }

  async me(): Promise<{ id: number; login: string }> {
    const res = await this.send('GET', '/user');
    if (!res.ok) throw this.fail(res);
    const user = (await res.json()) as Json;
    return { id: user.id, login: user.login };
  }

  /** Reads the whole inbox first, so later changes cannot shift the pages under us. */
  async list(options: { includeRead?: boolean; ifModifiedSince?: string | null; maxPages?: number; before?: string | null } = {}): Promise<ListResult> {
    const maxPages = options.maxPages ?? 40;
    const byId = new Map<string, Thread>();
    let lastModified: string | null = null;
    let pollSeconds = 60;
    for (let page = 1; page <= maxPages; page++) {
      const query = `per_page=${PAGE_SIZE}&page=${page}${options.includeRead ? '&all=true&is_done=false' : ''}${options.before ? `&before=${encodeURIComponent(options.before)}` : ''}`;
      const fromTop = !options.before;
      const headers = page === 1 && options.ifModifiedSince ? { 'If-Modified-Since': options.ifModifiedSince } : undefined;
      const res = await this.send('GET', `/notifications?${query}`, { headers });
      if (page === 1) {
        pollSeconds = Number(res.headers.get('x-poll-interval')) || 60;
        lastModified = res.headers.get('last-modified') ?? options.ifModifiedSince ?? null;
        if (res.status === 304) return { notModified: true, threads: [], lastModified, pollSeconds, truncated: false, fromTop };
      }
      if (!res.ok) throw this.fail(res);
      const batch = (await res.json()) as Thread[];
      for (const t of batch) byId.set(t.id, t);
      if (batch.length < PAGE_SIZE) return { notModified: false, threads: [...byId.values()], lastModified, pollSeconds, truncated: false, fromTop };
    }
    return { notModified: false, threads: [...byId.values()], lastModified, pollSeconds, truncated: true, fromTop: !options.before };
  }

  async getThread(id: string): Promise<Thread | null> {
    const res = await this.send('GET', `/notifications/threads/${encodeURIComponent(id)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw this.fail(res);
    return (await res.json()) as Thread;
  }

  private async change(method: string, path: string, body?: unknown): Promise<void> {
    const res = await this.send(method, path, { body });
    // 304 means it was already that way; 404 means the thread is gone. Both are fine.
    if (!res.ok && res.status !== 304 && res.status !== 404) throw this.fail(res);
  }

  markRead(id: string) { return this.change('PATCH', `/notifications/threads/${encodeURIComponent(id)}`); }
  markDone(id: string) { return this.change('DELETE', `/notifications/threads/${encodeURIComponent(id)}`); }
  unsubscribe(id: string) { return this.change('DELETE', `/notifications/threads/${encodeURIComponent(id)}/subscription`); }
  async subscribe(id: string): Promise<void> {
    const res = await this.send('PUT', `/notifications/threads/${encodeURIComponent(id)}/subscription`, { body: { ignored: false } });
    if (res.status === 404) throw new GitHubError('github', 'GitHub no longer has this thread, so we could not subscribe you again.');
    if (!res.ok) throw this.fail(res);
  }

  /** Reads one page of extra facts. null when we are not allowed to see it or it is gone. */
  private async peek(url: string): Promise<any | null> {
    const res = await this.send('GET', url);
    if (res.status === 401) throw this.fail(res);
    return res.ok ? res.json() : null;
  }

  /** "ready", "draft", or "closed" for a pull request; null when it cannot be checked. */
  async draftState(url: string): Promise<'ready' | 'draft' | 'closed' | null> {
    const pr = await this.peek(url);
    if (!pr) return null;
    return pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'ready';
  }

  lookup(thread: Thread, me: string): Lookup {
    const self = me.toLowerCase();
    const { type, url } = thread.subject;
    const actor = (user: Json | null | undefined): Actor => {
      const login = user?.login ?? 'ghost';
      return { login, bot: user?.type === 'Bot' || login.endsWith('[bot]') || BOT_ACCOUNTS.has(login.toLowerCase()) };
    };
    const isMe = (user: Json | null | undefined) => user?.login?.toLowerCase() === self;

    let subject: Promise<Json | null> | null = null;
    const getSubject = () => {
      // Without the broad "repo" permission, asking about a private repository always fails. Save the request.
      const hidden = thread.repository.private && this.scopes !== null && !this.scopes.includes('repo');
      return (subject ??= !url || hidden ? Promise.resolve(null) : this.peek(url));
    };

    const details = async (): Promise<Details | null> => {
      const s = await getSubject();
      if (!s) return null;
      return {
        draft: s.draft === true && s.state !== 'closed',
        prerelease: s.prerelease === true,
        closed: s.state === 'closed',
        reviewMe: (s.requested_reviewers ?? []).some(isMe),
        assignedMe: (s.assignees ?? []).some(isMe),
      };
    };

    const actors = async (): Promise<Actor[] | null> => {
      if (type === 'CheckSuite' || type === 'WorkflowRun') {
        // A failed run may need you, so only passing or cancelled runs count as bot noise.
        return /fail/i.test(thread.subject.title) ? null : [{ login: 'github-actions[bot]', bot: true }];
      }
      if (type !== 'PullRequest' && type !== 'Issue') return null;
      const s = await getSubject();
      if (!s) return null;
      const since = thread.last_read_at;
      const isNew = (when: string | null | undefined) => !since || (when != null && Date.parse(when) > Date.parse(since));
      const people: (Json | null)[] = [];
      if (isNew(s.created_at)) people.push(s.user);
      const sources: { url: string; when: string }[] = [];
      if (s.comments_url && s.comments !== 0) {
        sources.push({ url: `${s.comments_url}?per_page=100${since ? `&since=${encodeURIComponent(since)}` : ''}`, when: 'updated_at' });
      }
      if (type === 'PullRequest') sources.push({ url: `${url}/reviews?per_page=100`, when: 'submitted_at' });
      for (const source of sources) {
        const items = (await this.peek(source.url)) as Json[] | null;
        // A full page may hide a person's comment on the next page, so treat it as "could not check".
        if (!items || items.length >= 100) return null;
        for (const item of items) if (isNew(item[source.when])) people.push(item.user);
      }
      const others = people.filter((p) => !isMe(p));
      return (others.length ? others : [s.user]).map(actor);
    };

    const personal = async (): Promise<string | null> => {
      const res = await this.send('GET', `/notifications/threads/${encodeURIComponent(thread.id)}/subscription`);
      if (res.status === 401) throw this.fail(res);
      if (res.status === 404) return null;
      return res.ok ? ((await res.json()) as Json).reason ?? 'unknown' : 'unknown';
    };

    const teamReviewOnly = async (): Promise<boolean | null> => {
      const s = await getSubject();
      if (!s) return null;
      if ((s.requested_reviewers ?? []).some(isMe) || isMe(s.user)) return false;
      // Only the history shows whether you were ever asked by name, or already took part.
      const history = (await this.peek(`${url!.replace(/\/pulls\/(\d+)$/, '/issues/$1')}/timeline?per_page=100`)) as Json[] | null;
      if (!history || history.length >= 100) return null;
      const asked = history.filter((e) => e.event === 'review_requested');
      const involved = asked.some((e) => isMe(e.requested_reviewer))
        || history.some((e) => (e.event === 'reviewed' || e.event === 'commented') && isMe(e.user ?? e.actor));
      // GitHub hides the team's name from most logins, so a request that names no person is a team request too.
      return !involved && asked.some((e) => !e.requested_reviewer);
    };

    let personalOnce: Promise<string | null> | null = null;
    let detailsOnce: Promise<Details | null> | null = null;
    let actorsOnce: Promise<Actor[] | null> | null = null;
    return { details: () => (detailsOnce ??= details()), actors: () => (actorsOnce ??= actors()), personal: () => (personalOnce ??= personal()), teamReviewOnly };
  }
}
