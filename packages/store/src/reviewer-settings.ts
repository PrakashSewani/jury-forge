// The built-in reviewer, as the owner edits it (WP 1-43; v1-ui "Reviewers"): its model, chosen from a provider's catalog,
// and its instructions. A change is a **new immutable version**, never an edit of the old one, so every past review still
// names the exact version that ran. The built-in reviewer is created the first time it is saved, and a repository with no
// explicit binding uses it (the router's default, router.ts): there is no per-repository switch in the MVP.

import { createHash } from 'node:crypto';
import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import type { Store } from './store.ts';

export const BUILT_IN_REVIEWER = {
  slug: 'correctness',
  name: 'Correctness',
  role: 'correctness',
} as const;
export const MAX_REVIEWER_INSTRUCTIONS = 4000;
/** Identifies the built-in juror prompt; each turn records the prompt's own content hash (WP 1-31). */
const PROMPT_HASH = createHash('sha256').update('builtin:juror-correctness').digest('hex');

export type ReviewerSaveCode =
  | 'model_not_found'
  | 'model_deprecated'
  | 'provider_disabled'
  | 'instructions_too_long'
  | 'instructions_invalid';

export class ReviewerSaveError extends Error {
  override name = 'ReviewerSaveError';
  readonly code: ReviewerSaveCode;
  constructor(code: ReviewerSaveCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ReviewerView {
  reviewerId: string;
  slug: string;
  name: string;
  status: string;
  /** The newest activated version; null before the reviewer has been set up. */
  version: null | {
    id: string;
    number: number;
    instructions: string | null;
    createdAt: Date;
    createdBy: string | null;
    model: null | {
      providerModelId: string;
      providerId: string;
      providerName: string;
      modelId: string;
      displayName: string | null;
      contextWindow: number | null;
      status: string;
    };
  };
  versions: number;
}

export async function readBuiltInReviewer(
  store: Store,
  orgId?: string,
): Promise<ReviewerView | null> {
  const org = orgId ?? (await instanceOrgId(store));
  const scope = store.forOrg(org);
  const reviewer = await scope
    .selectFrom('reviewers')
    .select(['id', 'slug', 'name', 'status'])
    .where('built_in', '=', true)
    .where('slug', '=', BUILT_IN_REVIEWER.slug)
    .executeTakeFirst();
  if (reviewer === undefined) return null;
  const versions = await scope
    .selectFrom('reviewer_versions')
    .select([
      'id',
      'version',
      'instructions',
      'provider_model_id',
      'created_at',
      'created_by',
      'activated_at',
    ])
    .where('reviewer_id', '=', reviewer.id)
    .orderBy('version', 'desc')
    .execute();
  const active = versions.find((v) => v.activated_at !== null);
  let model: NonNullable<ReviewerView['version']>['model'] = null;
  if (active?.provider_model_id != null) {
    const row = await scope
      .selectFrom('provider_models')
      .innerJoin('providers', (join) =>
        join
          .onRef('providers.id', '=', 'provider_models.provider_id')
          .onRef('providers.org_id', '=', 'provider_models.org_id'),
      )
      .select([
        'provider_models.id as id',
        'provider_models.model_id as model_id',
        'provider_models.display_name as display_name',
        'provider_models.context_window as context_window',
        'provider_models.status as status',
        'providers.id as provider_id',
        'providers.name as provider_name',
      ])
      .where('provider_models.id', '=', active.provider_model_id)
      .executeTakeFirst();
    if (row !== undefined) {
      model = {
        providerModelId: row.id,
        providerId: row.provider_id,
        providerName: row.provider_name,
        modelId: row.model_id,
        displayName: row.display_name,
        contextWindow: row.context_window,
        status: row.status,
      };
    }
  }
  let createdBy: string | null = null;
  if (active?.created_by != null) {
    createdBy =
      (
        await store.instance
          .selectFrom('users')
          .select('login')
          .where('id', '=', active.created_by)
          .executeTakeFirst()
      )?.login ?? null;
  }
  return {
    reviewerId: reviewer.id,
    slug: reviewer.slug,
    name: reviewer.name,
    status: reviewer.status,
    version:
      active === undefined
        ? null
        : {
            id: active.id,
            number: active.version,
            instructions: active.instructions,
            createdAt: active.created_at as Date,
            createdBy,
            model,
          },
    versions: versions.length,
  };
}

/** Instructions are plain text for a reviewer: no control characters but tab and newline, and bounded. */
export function checkInstructions(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.length > MAX_REVIEWER_INSTRUCTIONS) {
    throw new ReviewerSaveError(
      'instructions_too_long',
      `Keep the instructions under ${MAX_REVIEWER_INSTRUCTIONS} characters.`,
    );
  }
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      throw new ReviewerSaveError(
        'instructions_invalid',
        'The instructions have a control character.',
      );
    }
  }
  return trimmed;
}

export async function saveBuiltInReviewer(
  store: Store,
  input: {
    providerModelId: string;
    instructions: string | null;
    actorUserId: string;
    requestId?: string | null;
    ip?: string | null;
  },
  orgId?: string,
): Promise<{ changed: boolean; reviewer: ReviewerView }> {
  const org = orgId ?? (await instanceOrgId(store));
  const instructions = checkInstructions(input.instructions);
  const changed = await store.transaction(async (tx) => {
    const scope = tx.forOrg(org);
    const model = await scope
      .selectFrom('provider_models')
      .innerJoin('providers', (join) =>
        join
          .onRef('providers.id', '=', 'provider_models.provider_id')
          .onRef('providers.org_id', '=', 'provider_models.org_id'),
      )
      .select([
        'provider_models.status as status',
        'provider_models.model_id as model_id',
        'providers.status as provider_status',
        'providers.deleted_at as deleted_at',
      ])
      .where('provider_models.id', '=', input.providerModelId)
      .executeTakeFirst();
    if (model === undefined || model.deleted_at !== null) {
      throw new ReviewerSaveError(
        'model_not_found',
        'That model is not in any provider’s catalog.',
      );
    }
    if (model.status !== 'available') {
      throw new ReviewerSaveError(
        'model_deprecated',
        'That model is no longer offered by its provider.',
      );
    }
    if (model.provider_status === 'disabled') {
      throw new ReviewerSaveError('provider_disabled', 'That model’s provider is disabled.');
    }
    let reviewer = await scope
      .selectFrom('reviewers')
      .select(['id'])
      .where('built_in', '=', true)
      .where('slug', '=', BUILT_IN_REVIEWER.slug)
      .executeTakeFirst();
    if (reviewer === undefined) {
      reviewer = await scope
        .insertInto('reviewers', { ...BUILT_IN_REVIEWER, built_in: true })
        .returning('id')
        .executeTakeFirstOrThrow();
    }
    const contentHash = createHash('sha256')
      .update(JSON.stringify([input.providerModelId, instructions ?? '']))
      .digest('hex');
    const versions = await scope
      .selectFrom('reviewer_versions')
      .select([
        'id',
        'version',
        'content_hash',
        'activated_at',
        'provider_model_id',
        'instructions',
      ])
      .where('reviewer_id', '=', reviewer.id)
      .orderBy('version', 'desc')
      .execute();
    const active = versions.find((v) => v.activated_at !== null);
    if (active?.content_hash === contentHash) return false;
    const number = (versions[0]?.version ?? 0) + 1;
    const created = await scope
      .insertInto('reviewer_versions', {
        reviewer_id: reviewer.id,
        version: number,
        prompt_hash: PROMPT_HASH,
        instructions,
        model_role: 'reasoning',
        provider_model_id: input.providerModelId,
        content_hash: contentHash,
        created_by: input.actorUserId,
        activated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await appendAudit(scope, {
      actorType: 'user',
      actorId: input.actorUserId,
      action: 'reviewer.version_created',
      targetType: 'reviewer_version',
      targetId: created.id,
      before:
        active === undefined
          ? null
          : {
              version: active.version,
              provider_model_id: active.provider_model_id,
              instructions_set: active.instructions !== null,
            },
      after: {
        version: number,
        provider_model_id: input.providerModelId,
        instructions_set: instructions !== null,
      },
      requestId: input.requestId ?? null,
      ip: input.ip ?? null,
    });
    return true;
  });
  const reviewer = (await readBuiltInReviewer(store, org)) as ReviewerView;
  return { changed, reviewer };
}
