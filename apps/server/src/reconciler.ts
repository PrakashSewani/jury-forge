// The reconciler (job-pipeline.md, "Scheduled work"; WP 1-28): every ten minutes, find the open pull
// requests that carry the `jury:pr-review` label and whose current commit never had its request
// handled, and run each through the same path a webhook takes. A delivery GitHub could not make while
// the instance was down (or that was lost) is recovered; one that was handled is never repeated.
//
// Nothing here is trusted because it was found: the labeler is read from the host's history and judged
// by the safety core exactly as a live request is (a label from someone without write access is refused),
// and a refusal is recorded once, not every ten minutes. A request is keyed by repository, pull request,
// and commit, so a commit is reconciled at most once however many ticks see it.

import { type ForgeAdapter, ForgeError } from '@jury-forge/contracts';
import { REVIEW_LABEL, type WebhookIntent } from '@jury-forge/domain';
import {
  type ClaimedDelivery,
  hasHandledHead,
  hasRefusal,
  listActiveRepositories,
  type Store,
} from '@jury-forge/store';

export const RECONCILER_TASK = 'cron:reconciler';
export const RECONCILER_CRON = '*/10 * * * *';
/** A tick walks at most this many repositories, so one instance cannot spend GitHub's hourly limit. */
export const MAX_REPOSITORIES_PER_TICK = 200;

export interface ReconcilerDeps {
  store: Store;
  /** The adapter for this org, or null before the GitHub App exists. */
  forgeFor: (orgId: string) => Promise<ForgeAdapter | null>;
  /** The same listener a webhook's intent goes to: the safety core, then admission and the report. */
  listener: (intent: WebhookIntent, delivery: ClaimedDelivery) => Promise<void>;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface ReconcileResult {
  repositories: number;
  /** Labelled open pull requests seen. */
  labelled: number;
  /** Handed to the safety core and admission. */
  recovered: number;
  /** Already handled for the current commit, or refused before. */
  skipped: number;
  /** Repositories or pull requests that could not be read this tick (the next tick tries again). */
  failed: number;
}

export function reconcileDeliveryId(
  installationExternalId: number,
  repositoryExternalId: number,
  prNumber: number,
  headSha: string,
): string {
  return `reconcile:${installationExternalId}:${repositoryExternalId}:${prNumber}:${headSha}`;
}

export async function reconcileLabels(
  deps: ReconcilerDeps,
  orgId: string,
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    repositories: 0,
    labelled: 0,
    recovered: 0,
    skipped: 0,
    failed: 0,
  };
  const forge = await deps.forgeFor(orgId);
  if (forge === null) return result;
  const repositories = (await listActiveRepositories(deps.store, orgId)).slice(
    0,
    MAX_REPOSITORIES_PER_TICK,
  );

  for (const repository of repositories) {
    result.repositories += 1;
    const [owner = '', name = ''] = repository.fullName.split('/');
    const repo = { installationId: repository.installationExternalId, owner, name };
    try {
      for (const number of await forge.listLabeledPullRequests(repo, REVIEW_LABEL)) {
        result.labelled += 1;
        const ref = { repo, number };
        const pull = await forge.getPullRequest(ref);
        if (pull.state !== 'open') continue;
        if (
          await hasHandledHead(deps.store, orgId, {
            installationId: repository.installationId,
            repositoryId: repository.repositoryId,
            prNumber: number,
            headSha: pull.headSha,
          })
        ) {
          result.skipped += 1;
          continue;
        }
        const deliveryId = reconcileDeliveryId(
          repository.installationExternalId,
          repository.repositoryExternalId,
          number,
          pull.headSha,
        );
        if (await hasRefusal(deps.store, orgId, deliveryId)) {
          result.skipped += 1;
          continue;
        }
        const actor = await forge.findLabelActor(ref, REVIEW_LABEL);
        if (actor === null) {
          // The host's history does not say who asked: nobody is vouched for, so nothing starts.
          deps.log?.(
            'warn',
            `reconciler: ${repository.fullName}#${number} has the label but no labeler.`,
          );
          result.failed += 1;
          continue;
        }
        const intent: WebhookIntent = {
          kind: 'review_requested',
          via: 'label',
          headSha: pull.headSha,
          installationId: repository.installationExternalId,
          repo: {
            externalId: repository.repositoryExternalId,
            fullName: repository.fullName,
            private: repository.private,
            defaultBranch: repository.defaultBranch,
          },
          prNumber: number,
          sender: { login: actor.login, type: actor.type, id: actor.id },
          prAuthor: pull.author.login,
          fromFork: pull.fromFork,
        };
        await deps.listener(intent, {
          id: deliveryId,
          deliveryId,
          event: 'reconcile',
          action: 'labeled',
          installationId: repository.installationId,
          receivedAt: new Date(),
          payload: null,
        });
        result.recovered += 1;
      }
    } catch (error) {
      // One repository's trouble (removed, suspended, a limit) does not stop the rest.
      result.failed += 1;
      const what = error instanceof ForgeError ? error.code : 'error';
      deps.log?.('warn', `reconciler: ${repository.fullName} could not be read (${what}).`);
    }
  }
  deps.log?.(
    'info',
    `reconciler: ${result.repositories} repositories, ${result.labelled} labelled, ${result.recovered} recovered, ${result.skipped} skipped, ${result.failed} failed.`,
  );
  return result;
}
