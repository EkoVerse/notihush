import { GitHubClient, GitHubError } from '../../src/core/github.ts';
import { decrypt, encrypt, randomText, sha256 } from './crypto.ts';
import { nowMs, web, type Env, type UserRow } from './env.ts';

const SESSION_DAYS = 30;
const owner = (userId: number) => `user:${userId}`;
export const seal = (env: Env, userId: number, text: string) => encrypt(env.TOKEN_KEY, owner(userId), text);
export const unseal = (env: Env, userId: number, text: string) => decrypt(env.TOKEN_KEY, owner(userId), text);

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}
const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

function redirect(to: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: to, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}
async function askForToken(env: Env, body: Record<string, string>): Promise<TokenAnswer> {
  let res: Response;
  try {
    res = await web(env)('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'notihush' },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, ...body }),
    });
  } catch {
    throw new GitHubError('network', 'We could not reach GitHub. Please try again.');
  }
  if (!res.ok) throw new GitHubError('github', 'GitHub sign-in had a problem. Please try again.');
  return (await res.json()) as TokenAnswer;
}

export async function startLogin(env: Env): Promise<Response> {
  const state = randomText();
  const verifier = randomText();
  const url = new URL('https://github.com/login/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${env.SITE_URL}/auth/callback`, scope: 'notifications',
    state, code_challenge: await sha256(verifier), code_challenge_method: 'S256',
  }).toString();
  return redirect(url.href, [cookie('__Host-login', `${state}.${verifier}`, 600)]);
}

export async function finishLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const clear = cookie('__Host-login', '', 0);
  const failed = (why: string) => redirect(`${env.SITE_URL}/?login=${why}`, [clear]);
  const [state, verifier] = (readCookie(request, '__Host-login') ?? '').split('.');
  if (!state || !verifier || url.searchParams.get('state') !== state) return failed('expired');
  if (url.searchParams.get('error')) return failed('cancelled');
  const code = url.searchParams.get('code');
  if (!code) return failed('expired');

  try {
    const answer = await askForToken(env, { code, redirect_uri: `${env.SITE_URL}/auth/callback`, code_verifier: verifier });
    if (!answer.access_token) return failed('expired');
    if (!(answer.scope ?? '').split(/[ ,]+/).includes('notifications')) return failed('permission');
    const me = await new GitHubClient({ token: answer.access_token, fetch: web(env) }).me();
    const now = nowMs(env);
    await env.DB.prepare(
      `INSERT INTO users (id, login, token, refresh_token, token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET login = excluded.login, token = excluded.token, refresh_token = excluded.refresh_token,
         token_expires_at = excluded.token_expires_at, problem = NULL, problem_text = NULL, next_check_at = 0`,
    ).bind(
      me.id, me.login, await seal(env, me.id, answer.access_token),
      answer.refresh_token ? await seal(env, me.id, answer.refresh_token) : null,
      answer.expires_in ? now + answer.expires_in * 1000 : null, now,
    ).run();
    const session = randomText();
    await env.DB.prepare('INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(session), me.id, now + SESSION_DAYS * 86_400_000).run();
    return redirect(`${env.SITE_URL}/app`, [clear, cookie('__Host-session', session, SESSION_DAYS * 86_400)]);
  } catch (error) {
    if (error instanceof GitHubError) return failed('github');
    throw error;
  }
}

export async function currentUser(request: Request, env: Env): Promise<UserRow | null> {
  const session = readCookie(request, '__Host-session');
  if (!session) return null;
  return env.DB.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?')
    .bind(await sha256(session), nowMs(env)).first<UserRow>();
}

export async function logout(request: Request, env: Env): Promise<string> {
  const session = readCookie(request, '__Host-session');
  if (session) await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await sha256(session)).run();
  return cookie('__Host-session', '', 0);
}

/**
 * Returns a working token, renewing it when it is about to expire.
 * Call only while holding the user's lock: GitHub cancels the old pair as soon as it is renewed.
 */
export async function freshToken(env: Env, user: UserRow): Promise<string> {
  const now = nowMs(env);
  if (!user.token_expires_at || user.token_expires_at > now + 10 * 60_000) return unseal(env, user.id, user.token);
  const expired = new GitHubError('login', 'Your GitHub sign-in has expired. Please sign in again to continue.');
  if (!user.refresh_token) throw expired;
  const answer = await askForToken(env, { grant_type: 'refresh_token', refresh_token: await unseal(env, user.id, user.refresh_token) });
  if (!answer.access_token) throw expired;
  user.token = await seal(env, user.id, answer.access_token);
  user.refresh_token = answer.refresh_token ? await seal(env, user.id, answer.refresh_token) : null;
  user.token_expires_at = answer.expires_in ? now + answer.expires_in * 1000 : null;
  await env.DB.prepare('UPDATE users SET token = ?, refresh_token = ?, token_expires_at = ? WHERE id = ?')
    .bind(user.token, user.refresh_token, user.token_expires_at, user.id).run();
  return answer.access_token;
}

/** Tells GitHub to cancel our access completely. */
export async function revokeAccess(env: Env, token: string): Promise<boolean> {
  try {
    const res = await web(env)(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/grant`, {
      method: 'DELETE',
      headers: {
        Authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
        Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'notihush',
      },
      body: JSON.stringify({ access_token: token }),
    });
    return res.status === 204 || res.status === 404;
  } catch {
    return false;
  }
}
