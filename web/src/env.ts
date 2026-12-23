import type { PaymentProvider } from './billing.ts';

/** The small part of Cloudflare's database and queue that we use. */
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, any>>(): Promise<T | null>;
  all<T = Record<string, any>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown>;
}
export interface Env {
  DB: Database;
  CHECKS: { send(body: { userId: number }): Promise<unknown>; sendBatch(messages: { body: { userId: number } }[]): Promise<unknown> };
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Public address of the site, for example https://notihush.ekoverse.in */
  SITE_URL: string;
  GITHUB_CLIENT_ID: string;
  /** Secrets: stored in Cloudflare, never in the code. */
  GITHUB_CLIENT_SECRET: string;
  TOKEN_KEY: string;
  /** Not set: payments are off. See billing.ts. */
  payments?: PaymentProvider;
  /** Tests only: replaces the network. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface UserRow {
  id: number;
  login: string;
  plan: string;
  interest: string | null;
  token: string;
  refresh_token: string | null;
  token_expires_at: number | null;
  rules: string;
  rules_version: number;
  apply: number;
  wait_minutes: number;
  problem: string | null;
  problem_text: string | null;
  last_modified: string | null;
  resume_before: string | null;
  last_check_at: number | null;
  full_look_at: number | null;
  next_check_at: number;
  locked_until: number;
  created_at: number;
}

export const nowMs = (env: Env) => env.now?.() ?? Date.now();
export const web = (env: Env): typeof fetch => env.fetch ?? ((...args) => fetch(...args));
