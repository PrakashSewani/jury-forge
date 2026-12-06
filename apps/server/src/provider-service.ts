// The owner's provider API (provider-model-discovery §1 to §4, §7, §9; ADR-0011; ADR-0030; WP 1-19-2).
//
// - Only the owner. Adding a provider, replacing its key, and deleting it also need a fresh
//   re-authentication (spec §4); the other changes need the owner's session and CSRF token. A
//   refused attempt by a signed-in session that is not the owner is audited.
// - A key is validated before anything is stored (`verifyKey`), sealed under a context that names
//   the org, the provider, and the origin, opened only for the call that needs it, and never
//   returned, logged, or put in an audit row. An invalid key stores nothing.
// - Every outbound call goes through one egress built for that call and that provider only: a
//   hosted rule for its exact HTTPS origin, or, for `local`, the pinned rule (ADR-0030) that only
//   the owner can create, with the resolved addresses audited.
// - Calls that reach a provider share one rate limit (spec §9).

import { isIP } from 'node:net';
import {
  type AddProviderRequest,
  AddProviderRequestSchema,
  PatchProviderRequestSchema,
  parseSetupRequest,
} from '@jury-forge/contracts';
import { type MasterKey, open, seal } from '@jury-forge/crypto';
import {
  createTokenBucket,
  type ProviderKind,
  type ProviderRejection,
  presetOf,
  resolveProvider,
  takeToken,
  type WireKind,
} from '@jury-forge/domain';
import {
  createEgress,
  type Egress,
  type EgressRule,
  enrichModels,
  fetchCatalog,
  type InstanceSelf,
  type ListedModel,
  ProviderError,
  pinLocalOrigin,
  REGISTRY_SNAPSHOT,
  type Resolve,
  resolveWithSystem,
  verifyKey,
} from '@jury-forge/gateway';
import {
  type ActiveSession,
  createProvider,
  deleteProvider,
  listProviderModels,
  listProviders,
  markProviderVerified,
  ProviderNameTakenError,
  ProviderNotFoundError,
  type ProviderRow,
  ProviderStoreError,
  providerModelCounts,
  readProvider,
  readProviderKey,
  recordProviderRefusal,
  recordRefreshFailure,
  refreshCatalog,
  renameProvider,
  rotateProviderKey,
  type Store,
  setProviderStatus,
} from '@jury-forge/store';
import type { AuthService } from './auth-service.ts';
import { type ModelView, modelView, type ProviderView, providerView } from './provider-view.ts';
import { SetupProblem } from './setup-service.ts';

export interface ProviderContext {
  ip?: string | null;
  requestId?: string | null;
}

export interface ProviderServiceOptions {
  store: Store;
  masterKey: MasterKey;
  auth: Pick<AuthService, 'requireOwner' | 'requireFreshOwner' | 'session'>;
  /** What a provider may not be: this instance's own ports, addresses, and names (ADR-0030 §4). */
  self: () => InstanceSelf;
  /** `HTTPS_PROXY`, for hosted providers only; a `local` server is reached directly. */
  proxyUrl?: string | null;
  /** The name resolver for a `local` host. Defaults to the system's. */
  resolve?: Resolve;
  /** Builds the egress for one rule. Defaults to the real module; tests pass a fake network. */
  egressFor?: (rule: EgressRule) => Egress;
  /** Calls that may reach a provider each minute (spec §9). Defaults to 10. */
  networkBurst?: number;
  now?: () => number;
}

/** Calls that reach a provider: 10 a minute, for the one operator (spec §9). */
const NETWORK_BURST = 10;
const NETWORK_PERIOD_MS = 60_000;

type Form = { body: unknown; origin: string | undefined };

export interface RefreshSummary {
  added: number;
  changed: number;
  deprecated: string[];
  returned: number;
  unchanged: number;
  affected_reviewers: { slug: string; name: string }[];
  recovered: boolean;
}

export class ProviderService {
  readonly #o: ProviderServiceOptions;
  readonly #now: () => number;
  readonly #burst: number;
  #network;

  constructor(options: ProviderServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#burst = options.networkBurst ?? NETWORK_BURST;
    this.#network = createTokenBucket(this.#burst, NETWORK_PERIOD_MS, this.#now());
  }

  // ---- reads -----------------------------------------------------------------------------

  async list(token: string | undefined): Promise<{ providers: ProviderView[] }> {
    await this.#o.auth.requireOwner(token);
    const [rows, counts] = await Promise.all([
      listProviders(this.#o.store),
      providerModelCounts(this.#o.store),
    ]);
    const now = new Date(this.#now());
    return { providers: rows.map((row) => providerView(row, counts.get(row.id), now)) };
  }

  async detail(token: string | undefined, id: string): Promise<ProviderView> {
    await this.#o.auth.requireOwner(token);
    return this.#view(await this.#provider(id));
  }

  async models(
    token: string | undefined,
    id: string,
  ): Promise<{ provider_id: string; models: ModelView[] }> {
    await this.#o.auth.requireOwner(token);
    const provider = await this.#provider(id);
    const rows = await listProviderModels(this.#o.store, provider.id);
    return { provider_id: provider.id, models: rows.map(modelView) };
  }

  // ---- add ---------------------------------------------------------------------------------

  async add(
    token: string | undefined,
    form: Form,
    context: ProviderContext,
  ): Promise<ProviderView> {
    const session = await this.#authorize('provider.add', 'fresh', token, form, context);
    const actor = actorOf(session);
    const parsed = parseSetupRequest(AddProviderRequestSchema, form.body);
    if (!parsed.ok) throw invalid(parsed.problems);
    const request: AddProviderRequest = parsed.value;

    const resolution = resolveProvider(request.kind, request.base_url);
    if (!resolution.ok) throw rejection(resolution.reason);
    const key = request.api_key ?? null;
    if (key === null && resolution.kind !== 'local') {
      throw new SetupProblem(422, 'key_required', 'This kind of provider needs an API key.');
    }
    this.#takeNetworkToken();

    const rule = await this.#ruleForNew(resolution, actor, context);
    const egress = this.#egress(rule);
    try {
      const adapter = { wire: resolution.wire, kind: resolution.kind, baseUrl: resolution.baseUrl };
      let catalog: ListedModel[];
      let check: Awaited<ReturnType<typeof verifyKey>>;
      try {
        const fetched = await fetchCatalog({ egress, adapter, key });
        catalog = fetched.models;
        check = await verifyKey({ egress, adapter, key, models: catalog });
      } catch (error) {
        if (error instanceof ProviderError) {
          await this.#refused('provider.add_failed', null, actor, context, {
            kind: resolution.kind,
            origin: resolution.origin,
            code: error.code,
            status: error.status,
          });
          throw providerProblem(error);
        }
        throw error;
      }
      const enriched = enrichModels(catalog, REGISTRY_SNAPSHOT);
      try {
        const created = await createProvider(this.#o.store, {
          wire: resolution.wire,
          name: request.name,
          baseUrl: resolution.baseUrl,
          allowedOrigin: resolution.origin,
          pinnedAddresses: rule.kind === 'local' ? rule.addresses : null,
          sealKey: key === null ? null : (ctx) => seal(this.#o.masterKey, key, ctx),
          models: enriched,
          actor,
          audit: {
            provider_kind: resolution.kind,
            key_check: check.method,
            key_check_model: check.model,
            ...(rule.kind === 'local'
              ? { plain_http: resolution.baseUrl.startsWith('http:') }
              : {}),
          },
          ...context,
        });
        return await this.#view(created);
      } catch (error) {
        if (error instanceof ProviderNameTakenError) {
          throw new SetupProblem(409, 'provider_name_taken', 'A provider already has this name.');
        }
        throw error;
      }
    } finally {
      await egress.close();
    }
  }

  // ---- verify and refresh -------------------------------------------------------------------

  /** Checks the key again, then refreshes the catalog. */
  async verify(
    token: string | undefined,
    id: string,
    form: Form,
    context: ProviderContext,
  ): Promise<{ provider: ProviderView; refresh: RefreshSummary }> {
    const session = await this.#authorize('provider.verify', 'owner', token, form, context);
    return this.#reach(id, session, context, true);
  }

  /** Re-fetches the catalog. */
  async refresh(
    token: string | undefined,
    id: string,
    form: Form,
    context: ProviderContext,
  ): Promise<{ provider: ProviderView; refresh: RefreshSummary }> {
    const session = await this.#authorize('provider.refresh', 'owner', token, form, context);
    return this.#reach(id, session, context, false);
  }

  async #reach(
    id: string,
    session: ActiveSession,
    context: ProviderContext,
    checkKey: boolean,
  ): Promise<{ provider: ProviderView; refresh: RefreshSummary }> {
    const provider = await this.#provider(id);
    if (provider.status === 'disabled') {
      throw new SetupProblem(
        409,
        'provider_disabled',
        'The provider is disabled; enable it first.',
      );
    }
    const actor = actorOf(session);
    const key = await this.#openKey(provider);
    this.#takeNetworkToken();
    const egress = this.#egress(ruleOf(provider));
    try {
      const adapter = adapterOf(provider);
      let models: ListedModel[];
      let method: string | null = null;
      try {
        models = (await fetchCatalog({ egress, adapter, key })).models;
        if (checkKey) method = (await verifyKey({ egress, adapter, key, models })).method;
      } catch (error) {
        if (error instanceof ProviderError) {
          await recordRefreshFailure(this.#o.store, {
            providerId: provider.id,
            code: error.code,
            actor,
            trigger: 'manual',
            ...context,
          });
          throw providerProblem(error);
        }
        throw error;
      }
      const result = await refreshCatalog(this.#o.store, {
        providerId: provider.id,
        models: enrichModels(models, REGISTRY_SNAPSHOT),
        actor,
        trigger: 'manual',
        ...context,
      });
      if (checkKey) {
        await markProviderVerified(this.#o.store, {
          providerId: provider.id,
          actor,
          detail: { key_check: method },
          ...context,
        });
      }
      return {
        provider: await this.#view(await this.#provider(provider.id)),
        refresh: {
          added: result.added.length,
          changed: result.changed.length,
          deprecated: result.removed,
          returned: result.returned.length,
          unchanged: result.unchanged,
          affected_reviewers: result.affectedReviewers.map((r) => ({ slug: r.slug, name: r.name })),
          recovered: result.recovered,
        },
      };
    } finally {
      await egress.close();
    }
  }

  // ---- change ------------------------------------------------------------------------------

  /** One change: a new name, a new key (fresh re-authentication), or enabling and disabling. */
  async patch(
    token: string | undefined,
    id: string,
    form: Form,
    context: ProviderContext,
  ): Promise<ProviderView> {
    const rotating = hasText((form.body as Record<string, unknown> | null)?.['api_key']);
    const session = await this.#authorize(
      rotating ? 'provider.key_rotate' : 'provider.update',
      rotating ? 'fresh' : 'owner',
      token,
      form,
      context,
    );
    const parsed = parseSetupRequest(PatchProviderRequestSchema, form.body);
    if (!parsed.ok) throw invalid(parsed.problems);
    const change = parsed.value;
    const actor = actorOf(session);
    const provider = await this.#provider(id);
    try {
      if (change.name !== undefined) {
        await renameProvider(this.#o.store, {
          providerId: id,
          name: change.name,
          actor,
          ...context,
        });
      } else if (change.status !== undefined) {
        await setProviderStatus(this.#o.store, {
          providerId: id,
          status: change.status,
          actor,
          ...context,
        });
      } else if (change.api_key !== undefined) {
        await this.#rotate(provider, change.api_key, actor, context);
      }
    } catch (error) {
      if (error instanceof ProviderNameTakenError) {
        throw new SetupProblem(409, 'provider_name_taken', 'A provider already has this name.');
      }
      if (error instanceof ProviderNotFoundError) throw notFound();
      if (error instanceof ProviderStoreError) {
        throw new SetupProblem(409, 'provider_state', error.message);
      }
      throw error;
    }
    return this.#view(await this.#provider(id));
  }

  /** The new key is checked against the provider first; a key that fails replaces nothing. */
  async #rotate(
    provider: ProviderRow,
    key: string,
    actor: { type: string; id: string },
    context: ProviderContext,
  ): Promise<void> {
    this.#takeNetworkToken();
    const egress = this.#egress(ruleOf(provider));
    try {
      const adapter = adapterOf(provider);
      let models: ListedModel[];
      let check: Awaited<ReturnType<typeof verifyKey>>;
      try {
        models = (await fetchCatalog({ egress, adapter, key })).models;
        check = await verifyKey({ egress, adapter, key, models });
      } catch (error) {
        if (error instanceof ProviderError) {
          await this.#refused('provider.key_rotation_failed', provider.id, actor, context, {
            code: error.code,
            status: error.status,
          });
          throw providerProblem(error);
        }
        throw error;
      }
      await rotateProviderKey(this.#o.store, {
        providerId: provider.id,
        sealKey: (ctx) => seal(this.#o.masterKey, key, ctx),
        audit: { key_check: check.method, key_check_model: check.model },
        actor,
        ...context,
      });
      // A different key can see different models.
      await refreshCatalog(this.#o.store, {
        providerId: provider.id,
        models: enrichModels(models, REGISTRY_SNAPSHOT),
        actor,
        trigger: 'manual',
        ...context,
      });
    } finally {
      await egress.close();
    }
  }

  async remove(
    token: string | undefined,
    id: string,
    form: Form,
    context: ProviderContext,
  ): Promise<{ deleted: true; affected_reviewers: { slug: string; name: string }[] }> {
    const session = await this.#authorize('provider.delete', 'fresh', token, form, context);
    try {
      const { affectedReviewers } = await deleteProvider(this.#o.store, {
        providerId: id,
        actor: actorOf(session),
        ...context,
      });
      return {
        deleted: true,
        affected_reviewers: affectedReviewers.map((r) => ({ slug: r.slug, name: r.name })),
      };
    } catch (error) {
      if (error instanceof ProviderNotFoundError) throw notFound();
      throw error;
    }
  }

  // ---- pieces ------------------------------------------------------------------------------

  /**
   * The owner's session, and for the credential actions a fresh re-authentication. A signed-in
   * session that is not the owner's, or one that must re-authenticate, is audited (spec §10).
   */
  async #authorize(
    action: string,
    level: 'owner' | 'fresh',
    token: string | undefined,
    form: Form,
    context: ProviderContext,
  ): Promise<ActiveSession> {
    try {
      return level === 'fresh'
        ? await this.#o.auth.requireFreshOwner(token, form)
        : await this.#o.auth.requireOwner(token, form);
    } catch (error) {
      if (
        error instanceof SetupProblem &&
        (error.code === 'not_owner' || error.code === 'reauth_required')
      ) {
        const session = await this.#o.auth.session(token);
        await this.#refused(
          'provider.refused',
          null,
          {
            type: 'user',
            id: session?.user.userId ?? null,
          },
          context,
          { action, code: error.code },
        );
      }
      throw error;
    }
  }

  /** The rule for a provider being added; a `local` one is resolved, judged, and pinned (ADR-0030). */
  async #ruleForNew(
    resolution: { kind: ProviderKind; wire: WireKind; baseUrl: string; origin: string },
    actor: { type: string; id: string },
    context: ProviderContext,
  ): Promise<EgressRule> {
    if (resolution.wire !== 'local') return { kind: 'hosted', origin: resolution.origin };
    const host = new URL(resolution.baseUrl).hostname.replace(/^\[|\]$/g, '');
    let addresses: string[];
    if (isIP(host) !== 0) addresses = [host];
    else {
      try {
        addresses = await (this.#o.resolve ?? resolveWithSystem)(host);
      } catch {
        throw new SetupProblem(422, 'local_unresolved', `The host ${host} does not resolve.`);
      }
    }
    if (addresses.length === 0) {
      throw new SetupProblem(422, 'local_unresolved', `The host ${host} does not resolve.`);
    }
    const pin = pinLocalOrigin(resolution.baseUrl, addresses, this.#o.self());
    if (!pin.ok) {
      await this.#refused('provider.add_refused', null, actor, context, {
        reason: pin.reason,
        origin: resolution.origin,
        addresses,
      });
      throw new SetupProblem(
        422,
        'local_refused',
        `A local provider cannot be added at ${resolution.origin}: ${pin.reason}.`,
        { reason: pin.reason },
      );
    }
    return pin.rule;
  }

  #egress(rule: EgressRule): Egress {
    if (this.#o.egressFor !== undefined) return this.#o.egressFor(rule);
    return createEgress({
      rules: [rule],
      // A `local` server is on this network: it is reached directly, never through the proxy.
      proxyUrl: rule.kind === 'hosted' ? (this.#o.proxyUrl ?? null) : null,
    });
  }

  async #openKey(provider: ProviderRow): Promise<string | null> {
    if (!provider.hasKey) return null;
    const stored = await readProviderKey(this.#o.store, provider.id);
    if (stored === null) return null;
    try {
      return open(this.#o.masterKey, stored.sealed, stored.context).toString('utf8');
    } catch {
      throw new SetupProblem(
        500,
        'provider_key_unreadable',
        'The stored key does not open under this instance. Replace the key.',
      );
    }
  }

  async #provider(id: string): Promise<ProviderRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
    const row = await readProvider(this.#o.store, id);
    if (row === null) throw notFound();
    return row;
  }

  async #view(row: ProviderRow): Promise<ProviderView> {
    const counts = await providerModelCounts(this.#o.store);
    return providerView(row, counts.get(row.id), new Date(this.#now()));
  }

  #takeNetworkToken(): void {
    const taken = takeToken(this.#network, this.#now());
    this.#network = taken.bucket;
    if (!taken.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'Too many provider checks. Wait a moment and try again.',
        {},
        Math.ceil(NETWORK_PERIOD_MS / this.#burst / 1000),
      );
    }
  }

  async #refused(
    action: string,
    providerId: string | null,
    actor: { type: string; id: string | null },
    context: ProviderContext,
    after: Record<string, string | number | string[] | null>,
  ): Promise<void> {
    await recordProviderRefusal(this.#o.store, { action, actor, providerId, after, ...context });
  }
}

function actorOf(session: ActiveSession): { type: string; id: string } {
  return { type: 'user', id: session.user.userId };
}

function ruleOf(provider: ProviderRow): EgressRule {
  if (provider.kind === 'local') {
    return {
      kind: 'local',
      origin: provider.allowedOrigin,
      addresses: provider.pinnedAddresses ?? [],
    };
  }
  return { kind: 'hosted', origin: provider.allowedOrigin };
}

function adapterOf(provider: ProviderRow) {
  return {
    wire: provider.kind,
    kind: kindOf(provider),
    baseUrl: provider.baseUrl,
  };
}

function kindOf(provider: ProviderRow): ProviderKind {
  return presetOf(provider.kind, provider.allowedOrigin);
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

function notFound(): SetupProblem {
  return new SetupProblem(404, 'provider_not_found', 'No such provider.');
}

function invalid(problems: string[]): SetupProblem {
  return new SetupProblem(
    400,
    'invalid_request',
    `The request is not valid: ${problems.join('; ')}.`,
    {
      problems,
    },
  );
}

const REJECTIONS: Record<ProviderRejection, string> = {
  not_a_url: 'The base URL is not a URL.',
  not_http: 'The base URL must start with https:// (or http:// for a local server).',
  has_credentials: 'The base URL must not contain a user name or password.',
  has_query_or_fragment: 'The base URL must not contain a query or a fragment.',
  base_url_required: 'This kind of provider needs a base URL.',
  not_https: 'This provider must use https://. Only a local server may use plain HTTP.',
  origin_mismatch:
    'This kind has one fixed host. For a gateway or another host, use openai-compatible (or anthropic).',
};

function rejection(reason: ProviderRejection): SetupProblem {
  return new SetupProblem(
    422,
    reason === 'origin_mismatch' ? 'origin_mismatch' : 'invalid_base_url',
    REJECTIONS[reason],
    {
      reason,
    },
  );
}

/** A provider failure as the HTTP answer: ours to fix (422), the provider's (502), or rate limited. */
function providerProblem(error: ProviderError): SetupProblem {
  const extra = {
    ...(error.status === null ? {} : { provider_status: error.status }),
    ...(error.detail === null ? {} : { reason: error.detail }),
  };
  switch (error.code) {
    case 'invalid_key_format':
    case 'provider_auth_failed':
    case 'provider_no_models_endpoint':
    case 'provider_empty_catalog':
    case 'provider_check_failed':
    case 'provider_egress_refused':
      return new SetupProblem(422, error.code, error.message, extra);
    case 'provider_rate_limited':
      return new SetupProblem(429, error.code, error.message, extra, 30);
    default:
      return new SetupProblem(502, error.code, error.message, extra);
  }
}
