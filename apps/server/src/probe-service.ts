// The owner's probe API (provider-model-discovery §2.1, §7; ADR-0029; WP 1-19a-2):
//   POST /api/v1/providers/:id/models/:modelId/probe   the estimate, or (confirm) start a probe
//   GET  /api/v1/providers/:id/models/:modelId/probes  the history and whether each route is bindable
//
// Starting a probe writes a `running` row and enqueues the `provider.probe` job in one transaction,
// so a probe exists only if its job does. The `worker` runs it (probe-job.ts). One probe runs at a
// time, and a request is the owner's only: it spends the operator's tokens.

import { type JobQueue, ProbeRequestSchema, parseSetupRequest } from '@jury-forge/contracts';
import { createTokenBucket, takeToken } from '@jury-forge/domain';
import { estimateProbe, PROBED_ENDPOINTS } from '@jury-forge/gateway';
import {
  checkBindable,
  findModel,
  type GateResult,
  instanceOrgId,
  listProbes,
  type ProbeModel,
  ProbeModelNotFoundError,
  type ProbeRow,
  ProbeRunningError,
  readProvider,
  type Store,
  startProbe,
  sweepAbandonedProbes,
} from '@jury-forge/store';
import { CURRENT_PROBE_VERSIONS, PROBE_TASK } from './probe-job.ts';
import { authorizeOwnerAction, type OwnerGate } from './provider-access.ts';
import { SetupProblem } from './setup-service.ts';

export interface ProbeServiceOptions {
  store: Store;
  auth: OwnerGate;
  queue: Pick<JobQueue<Store>, 'enqueueTx'>;
  /** Probes that may start each minute; defaults to 3. */
  startBurst?: number;
  now?: () => number;
}

type Form = { body: unknown; origin: string | undefined };
interface Context {
  ip?: string | null;
  requestId?: string | null;
}

/** Probe starts: 3 a minute is far more than an owner needs, and each one spends tokens. */
const START_BURST = 3;

const ENDPOINT_PREFERENCE = ['chat', 'responses', 'messages'] as const;

export class ProbeService {
  readonly #o: ProbeServiceOptions;
  readonly #now: () => number;
  #bucket;

  constructor(options: ProbeServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#bucket = createTokenBucket(options.startBurst ?? START_BURST, 60_000, this.#now());
  }

  /** Without `confirm`, the estimate and the route that would be probed. With it, starts the probe. */
  async probe(
    token: string | undefined,
    providerId: string,
    modelId: string,
    form: Form,
    context: Context,
  ) {
    const session = await authorizeOwnerAction(this.#o.auth, this.#o.store, {
      action: 'provider.probe',
      level: 'owner',
      token,
      form,
      context,
    });
    const parsed = parseSetupRequest(ProbeRequestSchema, form.body);
    if (!parsed.ok) {
      throw new SetupProblem(
        400,
        'invalid_request',
        `The request is not valid: ${parsed.problems.join('; ')}.`,
        {
          problems: parsed.problems,
        },
      );
    }
    const { model, provider } = await this.#target(providerId, modelId);
    if (provider.status === 'disabled') {
      throw new SetupProblem(
        409,
        'provider_disabled',
        'The provider is disabled; enable it first.',
      );
    }
    if (model.status !== 'available') {
      throw new SetupProblem(
        409,
        'model_deprecated',
        'The model is no longer in the provider’s list.',
      );
    }
    const endpoint = chooseEndpoint(model, parsed.value.endpoint);
    const estimate = estimateProbe();
    const summary = {
      endpoint,
      probe_version: CURRENT_PROBE_VERSIONS.probeVersion,
      sdk_version: CURRENT_PROBE_VERSIONS.sdkVersion,
      estimate: {
        modes: estimate.modes,
        calls: estimate.calls,
        expected_tokens: estimate.expectedTokens,
        budget_tokens: estimate.budgetTokens,
      },
    };
    if (!parsed.value.confirm) return { started: false as const, ...summary };

    const taken = takeToken(this.#bucket, this.#now());
    this.#bucket = taken.bucket;
    if (!taken.taken) {
      throw new SetupProblem(
        429,
        'rate_limited',
        'Too many probes. Wait a minute and try again.',
        {},
        20,
      );
    }
    try {
      const started = await startProbe(this.#o.store, {
        providerModelId: model.id,
        endpoint,
        probeVersion: CURRENT_PROBE_VERSIONS.probeVersion,
        sdkVersion: CURRENT_PROBE_VERSIONS.sdkVersion,
        triggeredBy: 'owner',
        actor: { type: 'user', id: session.user.userId },
        audit: { model_id: model.modelId, estimate_tokens: estimate.expectedTokens },
        ...context,
        inTransaction: async (tx, probe) => {
          await this.#o.queue.enqueueTx(tx, {
            task: PROBE_TASK,
            payload: { org_id: await instanceOrgId(tx), probe_id: probe.id },
            serialKey: 'provider-probe',
            maxAttempts: 1,
          });
        },
      });
      return { started: true as const, ...summary, probe: probeView(started) };
    } catch (error) {
      if (error instanceof ProbeRunningError) {
        throw new SetupProblem(
          409,
          'probe_running',
          'A probe is already running. Wait for it to finish.',
        );
      }
      if (error instanceof ProbeModelNotFoundError) throw notFound();
      throw error;
    }
  }

  async history(token: string | undefined, providerId: string, modelId: string) {
    await this.#o.auth.requireOwner(token);
    const { model } = await this.#target(providerId, modelId);
    // A probe whose worker died would otherwise show `running` for ever.
    await sweepAbandonedProbes(this.#o.store, new Date(this.#now()));
    const probes = await listProbes(this.#o.store, model.id);
    const binding: Record<string, GateResult> = {};
    for (const endpoint of model.supportedEndpoints) {
      binding[endpoint] = await checkBindable(this.#o.store, {
        providerModelId: model.id,
        endpoint,
        current: CURRENT_PROBE_VERSIONS,
      });
    }
    return {
      model_id: model.modelId,
      probe_version: CURRENT_PROBE_VERSIONS.probeVersion,
      sdk_version: CURRENT_PROBE_VERSIONS.sdkVersion,
      binding: Object.fromEntries(
        Object.entries(binding).map(([endpoint, gate]) => [
          endpoint,
          {
            bindable: gate.bindable,
            reason: gate.reason,
            probe_id: gate.probeId,
            mode: gate.mode,
            probeable: PROBED_ENDPOINTS.includes(endpoint as 'chat' | 'messages'),
          },
        ]),
      ),
      probes: probes.map(probeView),
    };
  }

  async #target(providerId: string, modelId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(providerId)) throw notFound();
    const provider = await readProvider(this.#o.store, providerId);
    if (provider === null) throw notFound();
    const model = await findModel(this.#o.store, providerId, modelId);
    if (model === null)
      throw new SetupProblem(404, 'model_not_found', 'No such model for this provider.');
    return { provider, model };
  }
}

/** The route to probe: the one asked for, else the first the model offers that can be probed. */
function chooseEndpoint(model: ProbeModel, requested: string | undefined): 'chat' | 'messages' {
  const probeable = ENDPOINT_PREFERENCE.filter(
    (endpoint): endpoint is 'chat' | 'messages' =>
      model.supportedEndpoints.includes(endpoint) &&
      (PROBED_ENDPOINTS as readonly string[]).includes(endpoint),
  );
  if (requested !== undefined) {
    if (!model.supportedEndpoints.includes(requested)) {
      throw new SetupProblem(
        422,
        'endpoint_not_offered',
        `The model does not offer the ${requested} route.`,
      );
    }
    if (!(probeable as readonly string[]).includes(requested)) {
      throw new SetupProblem(
        422,
        'endpoint_unsupported',
        `The ${requested} route cannot be probed yet.`,
      );
    }
    return requested as 'chat' | 'messages';
  }
  const first = probeable[0];
  if (first === undefined) {
    throw new SetupProblem(
      422,
      'endpoint_unsupported',
      'None of the routes this model offers can be probed yet, so it cannot be bound.',
      { supported_endpoints: model.supportedEndpoints },
    );
  }
  return first;
}

function notFound(): SetupProblem {
  return new SetupProblem(404, 'provider_not_found', 'No such provider.');
}

export function probeView(probe: ProbeRow) {
  const results = probe.results ?? {};
  return {
    id: probe.id,
    endpoint: probe.endpoint,
    status: probe.status,
    chosen_mode: probe.chosenMode,
    reason: typeof results['reason'] === 'string' ? results['reason'] : null,
    probe_version: probe.probeVersion,
    sdk_version: probe.sdkVersion,
    tokens_used: probe.tokensUsed,
    reasoning_share: probe.reasoningShare,
    cache_read_seen: probe.cacheReadSeen,
    triggered_by: probe.triggeredBy,
    started_at: probe.startedAt.toISOString(),
    finished_at: probe.finishedAt?.toISOString() ?? null,
    /** Per-mode results and recorded behaviour, as the worker stored them. */
    modes: Array.isArray(results['modes']) ? results['modes'] : [],
    behaviour: results['behaviour'] ?? null,
  };
}
