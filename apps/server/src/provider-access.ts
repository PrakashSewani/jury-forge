// What the provider API (WP 1-19-2) and the probe job (WP 1-19a-2) share: how a stored provider
// becomes an egress rule and an adapter, how its key is opened, and how its egress is built. One
// place, so a probe reaches a provider by exactly the rule a refresh does (ADR-0030).

import { type MasterKey, open } from '@jury-forge/crypto';
import { type ProviderKind, presetOf } from '@jury-forge/domain';
import { type Adapter, createEgress, type Egress, type EgressRule } from '@jury-forge/gateway';
import {
  type ActiveSession,
  type ProviderRow,
  readProviderKey,
  recordProviderRefusal,
  type Store,
} from '@jury-forge/store';
import type { AuthService } from './auth-service.ts';
import { SetupProblem } from './setup-service.ts';

/** The stored key does not open under this instance's master key and the provider's context. */
export class ProviderKeyUnreadableError extends Error {
  override name = 'ProviderKeyUnreadableError';
}

/** The one rule a provider's calls may use: its exact origin, pinned for a `local` server. */
export function ruleOf(provider: ProviderRow): EgressRule {
  if (provider.kind === 'local') {
    return {
      kind: 'local',
      origin: provider.allowedOrigin,
      addresses: provider.pinnedAddresses ?? [],
    };
  }
  return { kind: 'hosted', origin: provider.allowedOrigin };
}

export function kindOf(provider: ProviderRow): ProviderKind {
  return presetOf(provider.kind, provider.allowedOrigin);
}

export function adapterOf(provider: ProviderRow): Adapter {
  return { wire: provider.kind, kind: kindOf(provider), baseUrl: provider.baseUrl };
}

/** An egress for one rule. A `local` server is on this network, so it is never reached by proxy. */
export function egressForRule(rule: EgressRule, proxyUrl: string | null): Egress {
  return createEgress({ rules: [rule], proxyUrl: rule.kind === 'hosted' ? proxyUrl : null });
}

/** The provider's key in the clear, or null when it has none. Open it only for the call that needs it. */
export async function openProviderKey(
  store: Store,
  masterKey: MasterKey,
  provider: ProviderRow,
): Promise<string | null> {
  if (!provider.hasKey) return null;
  const stored = await readProviderKey(store, provider.id);
  if (stored === null) return null;
  try {
    return open(masterKey, stored.sealed, stored.context).toString('utf8');
  } catch {
    throw new ProviderKeyUnreadableError('The stored key does not open.');
  }
}

export interface OwnerGate {
  requireOwner: AuthService['requireOwner'];
  requireFreshOwner: AuthService['requireFreshOwner'];
  session: AuthService['session'];
}

/**
 * The owner's session (and, for a credential action, a fresh re-authentication). A signed-in session
 * that is not the owner's, or that must re-authenticate, is audited before the refusal is thrown
 * (provider-model-discovery §10). A request with no session or a bad CSRF token has no actor to name.
 */
export async function authorizeOwnerAction(
  auth: OwnerGate,
  store: Store,
  input: {
    action: string;
    level: 'owner' | 'fresh';
    token: string | undefined;
    form: { body: unknown; origin: string | undefined };
    context: { ip?: string | null; requestId?: string | null };
  },
): Promise<ActiveSession> {
  try {
    return input.level === 'fresh'
      ? await auth.requireFreshOwner(input.token, input.form)
      : await auth.requireOwner(input.token, input.form);
  } catch (error) {
    if (
      error instanceof SetupProblem &&
      (error.code === 'not_owner' || error.code === 'reauth_required')
    ) {
      const session = await auth.session(input.token);
      await recordProviderRefusal(store, {
        action: 'provider.refused',
        actor: { type: 'user', id: session?.user.userId ?? null },
        providerId: null,
        after: { action: input.action, code: error.code },
        ...input.context,
      });
    }
    throw error;
  }
}
