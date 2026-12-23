import { GitHubClient, type ClientOptions } from '../src/core/github.ts';
import type { Thread } from '../src/core/types.ts';

export const NOW = new Date('2026-12-23T12:00:00Z');
export const API = 'https://api.github.com';
export const TOKEN = 'ghp_super_secret_value';
export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().replace('.000', '');

export const human = (login = 'priya') => ({ login, type: 'User' });
export const bot = (login = 'dependabot[bot]') => ({ login, type: 'Bot' });

let next = 1;
export function thread(over: Partial<Omit<Thread, 'subject' | 'repository'>> & {
  type?: string; title?: string; repo?: string; private?: boolean; url?: string | null;
} = {}): Thread {
  const id = over.id ?? String(next++);
  const repo = over.repo ?? 'acme/website';
  const type = over.type ?? 'PullRequest';
  const path = { PullRequest: 'pulls', Issue: 'issues', Release: 'releases' }[type];
  return {
    id,
    unread: over.unread ?? true,
    reason: over.reason ?? 'subscribed',
    updated_at: over.updated_at ?? daysAgo(1),
    last_read_at: over.last_read_at ?? null,
    subject: {
      title: over.title ?? `Thing ${id}`,
      url: over.url !== undefined ? over.url : path ? `${API}/repos/${repo}/${path}/${id}` : null,
      latest_comment_url: null,
      type,
    },
    repository: { full_name: repo, private: over.private ?? false },
  };
}

/** A small in-memory GitHub that behaves like the documented notifications API. */
export class FakeGitHub {
  threads = new Map<string, Thread>();
  done = new Set<string>();
  unsubscribed = new Set<string>();
  /** GitHub's own record of why you are involved. Without one, the label is used; "subscribed" means no record. */
  records = new Map<string, string>();
  /** Extra JSON by full URL without the query string. */
  pages = new Map<string, unknown>();
  log: string[] = [];
  sleeps: number[] = [];
  scopes = 'notifications';
  /** Return a Response to override normal behaviour for one request. */
  intercept: ((method: string, url: URL, count: number) => Response | Error | void) | null = null;

  add(t: Thread, subject?: Record<string, unknown>, extra: { comments?: unknown[]; reviews?: unknown[]; timeline?: unknown[] } = {}): Thread {
    this.threads.set(t.id, t);
    if (subject && t.subject.url) {
      const comments_url = `${t.subject.url}/comments`;
      this.pages.set(t.subject.url, {
        created_at: daysAgo(2), state: 'open', comments: extra.comments?.length ?? 0, comments_url,
        requested_reviewers: [], assignees: [], ...subject,
      });
      this.pages.set(comments_url, extra.comments ?? []);
      this.pages.set(`${t.subject.url}/reviews`, extra.reviews ?? []);
      this.pages.set(`${t.subject.url.replace('/pulls/', '/issues/')}/timeline`, extra.timeline ?? []);
    }
    return t;
  }

  writes() { return this.log.filter((l) => !l.startsWith('GET')); }

  client(options: Partial<ClientOptions> = {}): GitHubClient {
    return new GitHubClient({
      token: TOKEN, fetch: this.fetch, now: () => NOW, writeDelayMs: 0,
      sleep: async (ms) => { this.sleeps.push(ms); }, ...options,
    });
  }

  fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    this.log.push(`${method} ${url.pathname}${url.search}`);
    const forced = this.intercept?.(method, url, this.log.length);
    if (forced instanceof Error) throw forced;
    if (forced) return forced;
    const headers = { 'x-oauth-scopes': this.scopes, 'x-poll-interval': '60', 'last-modified': 'Wed, 23 Dec 2026 11:00:00 GMT' };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

    if (url.pathname === '/user') return json({ id: 1, login: 'aman' });
    if (url.pathname === '/notifications') {
      const since = (init.headers as Record<string, string>)['If-Modified-Since'];
      if (since === headers['last-modified']) return new Response(null, { status: 304, headers });
      const all = url.searchParams.get('all') === 'true';
      const size = Number(url.searchParams.get('per_page'));
      const page = Number(url.searchParams.get('page'));
      // Seen on the real GitHub: "all" also lists finished threads unless is_done=false is sent.
      const hideDone = !all || url.searchParams.get('is_done') === 'false';
      const inbox = [...this.threads.values()].filter((t) => !(hideDone && this.done.has(t.id)) && (all || t.unread))
        .filter((t) => !url.searchParams.has('before') || Date.parse(t.updated_at) < Date.parse(url.searchParams.get('before')!))
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || Number(a.id) - Number(b.id));
      return json(inbox.slice((page - 1) * size, page * size));
    }
    const match = /^\/notifications\/threads\/(\w+)(\/subscription)?$/.exec(url.pathname);
    if (match) {
      const found = this.threads.get(match[1]!);
      if (!found) return json({ message: 'Not Found' }, 404);
      if (match[2]) {
        // GitHub answers 204 for releases too, but nothing happens.
        if (method === 'DELETE') { if (found.subject.type !== 'Release') this.unsubscribed.add(found.id); return new Response(null, { status: 204, headers }); }
        if (method === 'GET') {
          const reason = this.records.get(found.id) ?? found.reason;
          return reason === 'subscribed' || found.subject.type === 'Release' ? json({ message: 'Not Found' }, 404) : json({ subscribed: true, ignored: false, reason });
        }
        if (method === 'PUT') { this.unsubscribed.delete(found.id); return json({ subscribed: true, ignored: false }); }
      }
      if (method === 'GET') return json(found);
      if (method === 'PATCH') { this.threads.set(found.id, { ...found, unread: false }); return new Response(null, { status: 205, headers }); }
      if (method === 'DELETE') { this.done.add(found.id); return new Response(null, { status: 204, headers }); }
    }
    let page = this.pages.get(url.origin + url.pathname);
    // Public threads always have a page on GitHub, even when a test does not care about it.
    const owner = [...this.threads.values()].find((t) => t.subject.url === url.origin + url.pathname);
    if (page === undefined && owner && !owner.repository.private) page = { state: 'open', user: { login: 'priya', type: 'User' } };
    return page === undefined ? json({ message: 'Not Found' }, 404) : json(page);
  }) as unknown as typeof fetch;
}
