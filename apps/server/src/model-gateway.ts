// The `ModelGateway` of the pipeline (contracts `model-gateway.ts`; WP 1-20), wired to this
// instance: it turns a provider-model id into the key, the egress, and the structured-output mode
// the capability probe chose, calls `gateway.complete()`, keeps the redacted request and response of
// every HTTP call as artefacts, and throws the turn runner's `StepFailure`.
//
// A model that cannot be bound (no passing probe at the current versions, a deprecated model, a
// disabled provider) is refused here with `provider_not_bindable` and a reason, before any request:
// the gateway never guesses a mode (ADR-0029, spec §3). The key is opened for the call and not kept.

import type { ModelCallInput, ModelCallOutput, ModelGateway } from '@jury-forge/contracts';
import type { MasterKey } from '@jury-forge/crypto';
import { StepFailure } from '@jury-forge/domain';
import {
  createGateway,
  type Egress,
  type EgressRule,
  type Exchange,
  ModelCallError,
  type ProviderLimiter,
  type Redact,
  type ResolvedModel,
  redactSecrets,
} from '@jury-forge/gateway';
import {
  artefactRetentionMs,
  checkBindable,
  instanceOrgId,
  putArtefact,
  readProbe,
  readProbeModel,
  readProvider,
  type Store,
} from '@jury-forge/store';
import { CURRENT_PROBE_VERSIONS } from './probe-job.ts';
import {
  adapterOf,
  egressForRule,
  openProviderKey,
  ProviderKeyUnreadableError,
  ruleOf,
} from './provider-access.ts';

/** Routes in the order a model's own preference would be tried: chat, then messages (spec §3). */
const ROUTES = ['chat', 'messages'] as const;

export interface ModelGatewayDeps {
  store: Store;
  masterKey: MasterKey;
  /** `HTTPS_PROXY`, for hosted providers only. */
  proxyUrl?: string | null;
  /** Builds the egress for one rule; defaults to the real module. Tests pass a fake network. */
  egressFor?: (rule: EgressRule) => Egress;
  /** One limiter for the process, so concurrent turns share a provider's turn. */
  limiter?: ProviderLimiter;
  /** Applied to the stored copies; defaults to withholding secrets (WP 1-22). */
  redact?: Redact;
  now?: () => number;
}

export function createModelGateway(deps: ModelGatewayDeps): ModelGateway {
  const { store } = deps;
  const now = deps.now ?? Date.now;

  async function resolve(providerModelId: string): Promise<ResolvedModel> {
    const model = await readProbeModel(store, providerModelId);
    const provider = model === null ? null : await readProvider(store, model.providerId);
    if (model === null || provider === null) throw notBindable('model_not_found');

    // The first route the model offers that has a passing probe: its mode is the probe's choice.
    let refusal: string | null = null;
    for (const endpoint of ROUTES.filter((route) => model.supportedEndpoints.includes(route))) {
      const gate = await checkBindable(store, {
        providerModelId,
        endpoint,
        current: CURRENT_PROBE_VERSIONS,
      });
      if (!gate.bindable) {
        refusal ??= gate.reason;
        continue;
      }
      const probe = await readProbe(store, gate.probeId);
      const mode = probe?.chosenMode;
      if (mode !== 'tool' && mode !== 'schema' && mode !== 'prompt')
        throw notBindable('probe_stale');
      let key: string | null;
      try {
        key = await openProviderKey(store, deps.masterKey, provider);
      } catch (error) {
        if (error instanceof ProviderKeyUnreadableError) throw notBindable('key_unreadable');
        throw error;
      }
      const rule = ruleOf(provider);
      return {
        providerId: provider.id,
        adapter: adapterOf(provider),
        endpoint,
        modelId: model.modelId,
        key,
        mode,
        contextWindow: model.contextWindow,
        egress: deps.egressFor?.(rule) ?? egressForRule(rule, deps.proxyUrl ?? null),
      };
    }
    throw notBindable(refusal ?? 'endpoint_not_supported');
  }

  const gateway = createGateway({
    resolve,
    ...(deps.limiter === undefined ? {} : { limiter: deps.limiter }),
    // Secrets are withheld from the prompt before it is sent, and from the copies that are kept.
    scrub: (text) => redactSecrets(text),
    redact: deps.redact ?? ((text) => redactSecrets(text).text),
    now,
  });

  /** Stores each exchange's request and response as artefacts; returns their ids. */
  async function keep(
    exchanges: readonly Exchange[],
  ): Promise<{ request: string; response: string }[]> {
    if (exchanges.length === 0) return [];
    const orgId = await instanceOrgId(store);
    // Raw model traffic is kept for the owner's setting (30 days unless changed, Q-046), then the daily retention job
    // deletes it. It is read as it is stored, so a change applies to what is kept from then on.
    const expiresAt = new Date(now() + (await artefactRetentionMs(store, orgId)));
    const ids: { request: string; response: string }[] = [];
    for (const exchange of exchanges) {
      const scope = store.forOrg(orgId);
      const request = await putArtefact(
        scope,
        {
          kind: 'provider_request',
          bytes: Buffer.from(exchange.request, 'utf8'),
          redacted: exchange.redacted,
          expiresAt,
        },
        new Date(now()),
      );
      const response = await putArtefact(
        scope,
        {
          kind: 'provider_response',
          bytes: Buffer.from(exchange.response, 'utf8'),
          redacted: exchange.redacted,
          expiresAt,
        },
        new Date(now()),
      );
      ids.push({ request: request.id, response: response.id });
    }
    return ids;
  }

  return {
    async complete<T>(input: ModelCallInput<T>): Promise<ModelCallOutput<T>> {
      try {
        const result = await gateway.complete({
          providerModelId: input.providerModelId,
          system: input.system,
          messages: input.messages,
          schema: input.schema,
          schemaName: input.schemaName,
          ...(input.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: input.maxOutputTokens }),
          ...(input.maxInputTokens === undefined ? {} : { maxInputTokens: input.maxInputTokens }),
          ...(input.inputTokensEstimate === undefined
            ? {}
            : { inputTokensEstimate: input.inputTokensEstimate }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return {
          output: result.output,
          mode: result.mode,
          endpoint: result.endpoint,
          modelId: result.modelId,
          finishReason: result.finishReason,
          usage: { ...result.usage },
          latencyMs: result.latencyMs,
          repaired: result.repaired,
          redactions: result.redactions,
          artefactIds: await keep(result.exchanges),
        };
      } catch (error) {
        if (error instanceof ModelCallError) {
          // A failed call is still on the record: what was sent, and what came back.
          const ids = await keep(error.exchanges).catch(() => []);
          const failure = error.toStepFailure();
          throw Object.assign(failure, {
            artefactIds: ids,
            tokens: error.tokens,
            retryAfterSeconds: error.retryAfterSeconds,
          });
        }
        throw error;
      }
    },
  };
}

/** The model cannot be called yet: say why, as a terminal failure that ends the turn visibly. */
function notBindable(reason: string): StepFailure {
  return new StepFailure(
    'terminal',
    'provider_not_bindable',
    `The model cannot be used: ${reason}. Run a capability probe, or choose another model.`,
    { cause: new Error(reason) },
  );
}
