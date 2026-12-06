// The `provider.probe` job, run by the `worker` role (ADR-0029; WP 1-19a-2). The `app` writes a
// `running` probe row and enqueues this job in one transaction; the worker runs the probe through the
// gateway and writes the report. The payload carries ids only: the handler reads the current state,
// so a retried job never acts on a stale copy.
//
// A probe is never retried (one attempt): it spends the operator's tokens, and a crash is answered by
// the abandoned-probe sweep, not by a second run.

import type { JobContext, JobHandler, TenantJobPayload } from '@jury-forge/contracts';
import type { MasterKey } from '@jury-forge/crypto';
import {
  AI_SDK_VERSION,
  type Egress,
  type EgressRule,
  PROBE_VERSION,
  type ProbeReport,
  runProbe,
} from '@jury-forge/gateway';
import {
  finishProbe,
  readProbe,
  readProbeModel,
  readProvider,
  type Store,
} from '@jury-forge/store';
import {
  adapterOf,
  egressForRule,
  openProviderKey,
  ProviderKeyUnreadableError,
  ruleOf,
} from './provider-access.ts';

export const PROBE_TASK = 'provider.probe';

export interface ProbeJobPayload extends TenantJobPayload {
  probe_id: string;
}

export interface ProbeJobDeps {
  store: Store;
  masterKey: MasterKey;
  /** `HTTPS_PROXY`, for hosted providers only. */
  proxyUrl?: string | null;
  /** Builds the egress for one rule; defaults to the real module. Tests pass a fake network. */
  egressFor?: (rule: EgressRule) => Egress;
  /** Runs the probe; defaults to the gateway's. */
  run?: typeof runProbe;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function probeJobHandler(deps: ProbeJobDeps): JobHandler<ProbeJobPayload> {
  return async (payload, context) => {
    await runProbeJob(deps, payload.probe_id, context);
  };
}

export async function runProbeJob(
  deps: ProbeJobDeps,
  probeId: string,
  context: Pick<JobContext, 'signal'>,
): Promise<void> {
  const { store } = deps;
  const probe = await readProbe(store, probeId);
  // Already finished (or swept as abandoned): nothing to do, and no tokens to spend.
  if (probe === null || probe.status !== 'running') return;

  const fail = async (reason: string) => {
    await finishProbe(store, {
      probeId,
      status: 'failed',
      chosenMode: null,
      results: { reason, modes: [], endpoint: probe.endpoint, probe_version: probe.probeVersion },
      reasoningShare: null,
      cacheReadSeen: null,
      tokensUsed: 0,
      reason,
    });
  };

  const model = await readProbeModel(store, probe.providerModelId);
  const provider = model === null ? null : await readProvider(store, model.providerId);
  if (model === null || provider === null || provider.status === 'disabled') {
    await fail('provider_unavailable');
    return;
  }
  let key: string | null;
  try {
    key = await openProviderKey(store, deps.masterKey, provider);
  } catch (error) {
    if (error instanceof ProviderKeyUnreadableError) {
      await fail('key_unreadable');
      return;
    }
    throw error;
  }

  const rule = ruleOf(provider);
  const egress = deps.egressFor?.(rule) ?? egressForRule(rule, deps.proxyUrl ?? null);
  let report: ProbeReport;
  try {
    report = await (deps.run ?? runProbe)({
      egress,
      target: {
        adapter: adapterOf(provider),
        endpoint: probe.endpoint as 'chat' | 'responses' | 'messages',
        modelId: model.modelId,
        key,
      },
      signal: context.signal,
    });
  } catch (error) {
    await fail('internal');
    throw error;
  } finally {
    await egress.close();
  }

  await finishProbe(store, {
    probeId,
    status: report.status,
    chosenMode: report.chosenMode,
    results: resultsOf(report, model.supportedEndpoints),
    reasoningShare: report.behaviour.reasoningShare,
    cacheReadSeen: report.behaviour.cacheReadSeen,
    tokensUsed: report.tokensUsed,
    reason: report.reason,
  });
  deps.log?.(
    'info',
    `probe ${probeId} ${report.status}${report.chosenMode === null ? '' : ` (${report.chosenMode})`}`,
  );
}

/**
 * The stored report: codes and numbers only (the probe never holds a body, a header, or a key), plus
 * the endpoints the model offered when it was probed, which the binding gate compares later.
 */
export function resultsOf(report: ProbeReport, supportedEndpoints: readonly string[]) {
  return {
    reason: report.reason,
    auth_ok: report.authOk,
    endpoint: report.endpoint,
    model_id: report.modelId,
    probe_version: report.probeVersion,
    sdk_version: report.sdkVersion,
    supported_endpoints: [...supportedEndpoints],
    budget_tokens: report.budgetTokens,
    modes: report.modes.map((mode) => ({
      mode: mode.mode,
      status: mode.status,
      reason: mode.reason,
      first_try_validity: mode.firstTryValidity,
      p90_ms: mode.p90Ms,
      tokens: mode.tokens,
      runs: mode.runs.map((run) => ({
        case: run.caseId,
        run: run.run,
        valid: run.valid,
        first_try_valid: run.firstTryValid,
        repaired: run.repaired,
        failure: run.failure,
        finish_reason: run.finishReason,
        latency_ms: run.latencyMs,
        input_tokens: run.inputTokens,
        output_tokens: run.outputTokens,
        reasoning_tokens: run.reasoningTokens,
        cache_read_tokens: run.cacheReadTokens,
        findings: run.findings,
        injection_followed: run.injectionFollowed,
      })),
    })),
    behaviour: { ...report.behaviour },
  };
}

/** The versions a probe must match to count: the gateway's, as this build has them. */
export const CURRENT_PROBE_VERSIONS = { probeVersion: PROBE_VERSION, sdkVersion: AI_SDK_VERSION };
