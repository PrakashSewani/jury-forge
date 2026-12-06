// A review request, from "the safety core said yes" to "the pull request shows it" (WP 1-26a and 1-27):
// admit it (session, router, turn or fallback), then put it on the Check Run and, for the triggers that
// get one, the progress comment. Retry-safe end to end: admission is keyed by the delivery, the Check Run
// is claimed and found by our own id, and a repeated message is skipped. A retry after a GitHub outage
// therefore finishes the report; it does not start a second review.

import type { ForgeAdapter } from '@jury-forge/contracts';
import { createPacedForge } from '@jury-forge/forge';
import { readGithubApp, type Store, writeGateFor } from '@jury-forge/store';
import { type AdmitDeps, type AdmitResult, admitReview } from './admit-review.ts';
import {
  type CheckRunReporter,
  createCheckRunReporter,
  type ReportContext,
} from './check-run-reporter.ts';
import type { Admitted } from './trigger-gate.ts';

export interface StartReviewDeps extends AdmitDeps {
  store: Store;
  /** The adapter for this org, or null before the GitHub App exists. */
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** Defaults to the stored App's `<slug>[bot]`. */
  botLogin?: () => Promise<string | null>;
  commentOnForks?: boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  writeIntervalMs?: number;
}

export async function startReview(
  deps: StartReviewDeps,
  orgId: string,
  admitted: Admitted,
): Promise<AdmitResult> {
  const result = await admitReview(deps, orgId, {
    intent: admitted.intent,
    untrusted: admitted.untrusted,
    deliveryId: admitted.delivery.deliveryId,
  });
  if (result.outcome === 'unknown_repository') return result;

  const inner = await deps.forgeFor(orgId);
  const reporter = await reporterFor(deps, orgId, result.installationId, inner);
  // Without the App there is nothing to report on; the turn or fallback is recorded all the same.
  if (reporter === null || inner === null) return result;

  const { intent } = admitted;
  const [owner = '', name = ''] = intent.repo.fullName.split('/');
  const repo = { installationId: intent.installationId, owner, name };
  const headSha =
    intent.headSha ?? (await inner.getPullRequest({ repo, number: intent.prNumber })).headSha;
  const context: ReportContext = {
    orgId,
    sessionId: result.sessionId,
    generation: result.generation,
    repo,
    prNumber: intent.prNumber,
    headSha,
    trigger: intent.via === 'label' ? 'label' : 'check_run',
    fromFork: intent.fromFork,
  };
  await reporter.report(
    context,
    result.outcome === 'turn'
      ? { phase: 'queued', actor: intent.sender.login }
      : { phase: 'fallback', fallback: result.fallback },
  );
  return result;
}

export interface ReporterFactoryDeps {
  store: Store;
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** Defaults to the stored App's `<slug>[bot]`. */
  botLogin?: () => Promise<string | null>;
  commentOnForks?: boolean;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The installation's write interval; tests shorten it (the default is one second, ADR-0024 §7). */
  writeIntervalMs?: number;
}

/**
 * The reporter for one installation's pull requests: the adapter paced by the installation's gate, and
 * the App's bot login. Null before the GitHub App exists.
 */
export async function reporterFor(
  deps: ReporterFactoryDeps,
  orgId: string,
  installationUuid: string,
  adapter?: ForgeAdapter | null,
): Promise<CheckRunReporter | null> {
  const inner = adapter === undefined ? await deps.forgeFor(orgId) : adapter;
  let botLogin: string | null = (await deps.botLogin?.()) ?? null;
  if (botLogin === null) {
    const app = await readGithubApp(deps.store);
    botLogin = app === null ? null : `${app.slug}[bot]`;
  }
  if (inner === null || botLogin === null) return null;
  const gate = writeGateFor(deps.store, orgId, installationUuid, {
    ...(deps.writeIntervalMs === undefined ? {} : { intervalMs: deps.writeIntervalMs }),
  });
  return createCheckRunReporter({
    store: deps.store,
    forge: createPacedForge(inner, gate, {
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    }),
    botLogin,
    ...(deps.commentOnForks === undefined ? {} : { commentOnForks: deps.commentOnForks }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
}
