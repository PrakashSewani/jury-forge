// The router's facts and the binding writes (agentic-review-sessions §6; ADR-0013, ADR-0016;
// WP 1-26a). The rules are `routeReviewers` in `domain`; this reads what they need from the reviewer
// catalogue, the model catalogue, the capability probes (the same gate that decides whether a model may
// be bound at all), and the budgets, and writes the repository bindings with their audit rows.
//
// A binding is the enablement (ADR-0013): a reviewer runs on a repository only through an enabled
// binding. There is no per-repository toggle beside it.

import type { ModelUnavailable, RouteCandidate, Selection } from '@jury-forge/domain';
import { sql } from 'kysely';
import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import { type CurrentVersions, checkBindable } from './probes.ts';
import type { Actor, RequestContext } from './setup.ts';
import { executorOf, type Store } from './store.ts';

export class BindingError extends Error {
  override name = 'BindingError';
}

export interface BudgetScopes {
  installationId: string;
  repositoryId: string;
  sessionId?: string | null;
  /** The login whose request this is. */
  requesterLogin?: string | null;
}

const PERIOD_STARTS: Record<'day' | 'week' | 'month', (now: Date) => Date> = {
  day: (n) => new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())),
  // Weeks start on Monday, UTC.
  week: (n) => {
    const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
    return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  },
  month: (n) => new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)),
};

/**
 * True when a blocking budget that applies to this request is used up for its period. A `warn` budget
 * never blocks, and a per-turn cap (`turn`) is enforced inside the turn, not here.
 */
export async function budgetBlocked(
  store: Store,
  orgId: string,
  scopes: BudgetScopes,
  now: Date = new Date(),
): Promise<boolean> {
  const scope = store.forOrg(orgId);
  const wanted: { type: 'installation' | 'repo' | 'session' | 'requester'; id: string }[] = [
    { type: 'installation', id: scopes.installationId },
    { type: 'repo', id: scopes.repositoryId },
  ];
  if (scopes.sessionId != null) wanted.push({ type: 'session', id: scopes.sessionId });
  if (scopes.requesterLogin != null) {
    wanted.push({ type: 'requester', id: scopes.requesterLogin.toLowerCase() });
  }
  const budgets = await scope
    .selectFrom('budgets')
    .select(['scope_type', 'scope_id', 'period', 'token_limit', 'cost_limit_micros'])
    .where('action', '=', 'block')
    .where('period', 'in', ['day', 'week', 'month'])
    .execute();
  for (const b of budgets) {
    const applies = wanted.some(
      (w) => w.type === b.scope_type && (b.scope_id === null || b.scope_id === w.id),
    );
    if (!applies) continue;
    const start = PERIOD_STARTS[b.period as 'day' | 'week' | 'month'](now);
    const rows = await scope
      .selectFrom('usage_rollups')
      .select(['tokens', 'cost_micros', 'scope_id'])
      .where('scope_type', '=', b.scope_type)
      .where('period_start', '>=', start)
      .execute();
    const used = rows.filter((r) => b.scope_id === null || r.scope_id === b.scope_id);
    const tokens = used.reduce((n, r) => n + Number(r.tokens), 0);
    const cost = used.reduce((n, r) => n + Number(r.cost_micros), 0);
    if (b.token_limit !== null && tokens >= Number(b.token_limit)) return true;
    if (b.cost_limit_micros !== null && cost >= Number(b.cost_limit_micros)) return true;
  }
  return false;
}

/** One candidate per binding of the repository, with the facts `routeReviewers` reads. */
export async function readRouteCandidates(
  store: Store,
  orgId: string,
  input: BudgetScopes & { current: CurrentVersions; now?: Date },
): Promise<RouteCandidate[]> {
  const scope = store.forOrg(orgId);
  const bindings = await scope
    .selectFrom('reviewer_repo_bindings')
    .innerJoin('reviewers', (join) =>
      join
        .onRef('reviewers.id', '=', 'reviewer_repo_bindings.reviewer_id')
        .onRef('reviewers.org_id', '=', 'reviewer_repo_bindings.org_id'),
    )
    .select([
      'reviewer_repo_bindings.reviewer_id as reviewer_id',
      'reviewer_repo_bindings.reviewer_version_id as pinned_version_id',
      'reviewer_repo_bindings.enabled as enabled',
      'reviewer_repo_bindings.selection as selection',
      'reviewers.slug as slug',
      'reviewers.name as name',
      'reviewers.status as status',
    ])
    .where('reviewer_repo_bindings.repository_id', '=', input.repositoryId)
    .execute();
  if (bindings.length === 0) {
    // No per-repository switch in the MVP (manual-first): a repository nobody has bound uses the built-in reviewer, if
    // the owner has set one up. Any explicit binding replaces this, so a repository can still be configured on its own.
    const builtIn = await scope
      .selectFrom('reviewers')
      .select(['id', 'slug', 'name', 'status'])
      .where('built_in', '=', true)
      .where('status', '!=', 'archived')
      .orderBy('created_at')
      .limit(1)
      .executeTakeFirst();
    if (builtIn === undefined) return [];
    bindings.push({
      reviewer_id: builtIn.id,
      pinned_version_id: null,
      enabled: true,
      selection: 'default',
      slug: builtIn.slug,
      name: builtIn.name,
      status: builtIn.status,
    });
  }

  const blocked = await budgetBlocked(store, orgId, input, input.now);
  const candidates: RouteCandidate[] = [];
  for (const b of bindings) {
    // A pinned version, else the newest the reviewer has activated.
    const versionQuery = scope
      .selectFrom('reviewer_versions')
      .select(['id', 'provider_model_id'])
      .where('reviewer_id', '=', b.reviewer_id);
    const version =
      b.pinned_version_id !== null
        ? await versionQuery.where('id', '=', b.pinned_version_id).executeTakeFirst()
        : await versionQuery
            .where('activated_at', 'is not', null)
            .orderBy('version', 'desc')
            .limit(1)
            .executeTakeFirst();
    candidates.push({
      reviewerId: b.reviewer_id,
      slug: b.slug,
      name: b.name,
      selection: b.selection as Selection,
      bindingEnabled: b.enabled,
      reviewerStatus: b.status as RouteCandidate['reviewerStatus'],
      versionId: version?.id ?? null,
      model: await modelAvailability(
        store,
        orgId,
        version?.provider_model_id ?? null,
        input.current,
      ),
      budgetBlocked: blocked,
    });
  }
  return candidates;
}

/** A model runs when it is available, its provider is live, and a probe passed at today's versions. */
async function modelAvailability(
  store: Store,
  orgId: string,
  providerModelId: string | null,
  current: CurrentVersions,
): Promise<RouteCandidate['model']> {
  const no = (reason: ModelUnavailable) => ({ ok: false as const, reason });
  if (providerModelId === null) return no('no_model');
  const model = await store
    .forOrg(orgId)
    .selectFrom('provider_models')
    .select('supported_endpoints')
    .where('id', '=', providerModelId)
    .executeTakeFirst();
  if (model === undefined) return no('model_unavailable');
  let worst: ModelUnavailable = 'probe_missing';
  for (const endpoint of model.supported_endpoints) {
    const gate = await checkBindable(store, { providerModelId, endpoint, current });
    if (gate.bindable) return { ok: true };
    if (gate.reason === 'provider_unavailable') worst = 'provider_unavailable';
    else if (gate.reason === 'model_not_found' || gate.reason === 'model_deprecated') {
      worst = 'model_unavailable';
    }
  }
  return no(model.supported_endpoints.length === 0 ? 'model_unavailable' : worst);
}

export interface SetBinding extends RequestContext {
  repositoryId: string;
  reviewerId: string;
  selection: Selection;
  enabled: boolean;
  /** Pin one version; null follows the reviewer's active version. */
  reviewerVersionId?: string | null;
  actor: Actor;
}

/** Creates or updates a repository's binding for a reviewer, with its audit row, in one transaction. */
export async function setBinding(
  store: Store,
  input: SetBinding,
): Promise<{ bindingId: string; created: boolean }> {
  const orgId = await instanceOrgId(store);
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const reviewer = await scope
      .selectFrom('reviewers')
      .select(['id', 'status'])
      .where('id', '=', input.reviewerId)
      .executeTakeFirst();
    if (reviewer === undefined) throw new BindingError('The reviewer does not exist.');
    if (reviewer.status === 'archived')
      throw new BindingError('An archived reviewer cannot be bound.');
    const repository = await scope
      .selectFrom('repositories')
      .select('id')
      .where('id', '=', input.repositoryId)
      .executeTakeFirst();
    if (repository === undefined) throw new BindingError('The repository does not exist.');
    const existing = await scope
      .selectFrom('reviewer_repo_bindings')
      .select(['id', 'enabled', 'selection', 'reviewer_version_id'])
      .where('repository_id', '=', input.repositoryId)
      .where('reviewer_id', '=', input.reviewerId)
      .executeTakeFirst();
    const values = {
      enabled: input.enabled,
      selection: input.selection,
      reviewer_version_id: input.reviewerVersionId ?? null,
      updated_at: new Date(),
    };
    let bindingId: string;
    if (existing === undefined) {
      bindingId = (
        await scope
          .insertInto('reviewer_repo_bindings', {
            repository_id: input.repositoryId,
            reviewer_id: input.reviewerId,
            created_by: input.actor.type === 'user' ? (input.actor.id ?? null) : null,
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    } else {
      bindingId = existing.id;
      await scope.update('reviewer_repo_bindings', values).where('id', '=', existing.id).execute();
    }
    await appendAudit(scope, {
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      action: existing === undefined ? 'binding.create' : 'binding.update',
      targetType: 'reviewer_binding',
      targetId: bindingId,
      before:
        existing === undefined
          ? null
          : { enabled: existing.enabled, selection: existing.selection },
      after: {
        enabled: input.enabled,
        selection: input.selection,
        repository_id: input.repositoryId,
        reviewer_id: input.reviewerId,
      },
      requestId: input.requestId ?? null,
      ip: input.ip ?? null,
    });
    return { bindingId, created: existing === undefined };
  });
}

/**
 * Takes the lock of one delivery for a session until the transaction ends, then reads the turn that delivery made, if any.
 * Two admissions of the same delivery at the same moment (a retried job beside a slow first attempt) wait here, so the
 * second finds the first's turn instead of making another: one delivery is never two reviews. `store` is the transaction.
 */
export async function lockAndReadTurnByDelivery(
  tx: Store,
  orgId: string,
  sessionId: string,
  deliveryId: string,
): Promise<{ id: string; config_snapshot: unknown } | undefined> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`turn-delivery:${sessionId}:${deliveryId}`}, 0))`.execute(
    executorOf(tx),
  );
  return readTurnByDelivery(tx, orgId, sessionId, deliveryId);
}

/** The turn a webhook delivery already made for a session, so a retried job does not make another. */
export async function readTurnByDelivery(
  store: Store,
  orgId: string,
  sessionId: string,
  deliveryId: string,
): Promise<{ id: string; config_snapshot: unknown } | undefined> {
  return store
    .forOrg(orgId)
    .selectFrom('session_turns')
    .select(['id', 'config_snapshot'])
    .where('session_id', '=', sessionId)
    .where(sql<string>`config_snapshot->>'delivery_id'`, '=', deliveryId)
    .executeTakeFirst();
}
