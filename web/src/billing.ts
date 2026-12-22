import type { Env, UserRow } from './env.ts';
import type { Plan } from './plans.ts';

/**
 * PAYMENTS ARE OFF. Nobody can pay, and nobody is charged.
 * To open them later, write one object that follows this interface for the chosen
 * provider (Dodo Payments or Paddle, for example) and return it from providerFor().
 */
export interface PaymentProvider {
  /** Makes a payment page and returns its address. */
  checkoutUrl(user: { id: number; login: string }, plan: 'pro' | 'team', returnTo: string): Promise<string>;
  /** Checks the message's signature. Must return null for anything that is not proven genuine. */
  readMessage(request: Request): Promise<{ userId: number; plan: Plan['id'] } | null>;
}

export function providerFor(env: Env): PaymentProvider | null {
  return env.payments ?? null;
}

export async function startCheckout(env: Env, user: UserRow, plan: 'pro' | 'team'): Promise<string | null> {
  return (await providerFor(env)?.checkoutUrl({ id: user.id, login: user.login }, plan, `${env.SITE_URL}/app`)) ?? null;
}
