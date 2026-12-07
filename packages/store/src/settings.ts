// The instance's own settings (WP 1-43; v1-ui "Settings"): what the owner may change and the instance reads back. The MVP
// has one: how long raw artefacts (stored diffs and the model's requests and responses) are kept before the daily
// retention job deletes them. A change is versioned and audited in one transaction; saving the same value changes nothing.

import { appendAudit } from './audit.ts';
import { instanceOrgId } from './origin.ts';
import type { Store } from './store.ts';

export const ARTEFACT_DAYS_KEY = 'retention.artefact_days';
export const DEFAULT_ARTEFACT_DAYS = 30;
export const MIN_ARTEFACT_DAYS = 1;
export const MAX_ARTEFACT_DAYS = 365;

export interface InstanceSettings {
  artefactDays: number;
  /** How many times it has been saved; null while it is still the default. */
  version: number | null;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export class SettingsError extends Error {
  override name = 'SettingsError';
}

const valid = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= MIN_ARTEFACT_DAYS && n <= MAX_ARTEFACT_DAYS;

export async function readSettings(store: Store, orgId?: string): Promise<InstanceSettings> {
  const org = orgId ?? (await instanceOrgId(store));
  const row = await store
    .forOrg(org)
    .selectFrom('instance_settings')
    .select(['value', 'version', 'updated_at', 'updated_by'])
    .where('key', '=', ARTEFACT_DAYS_KEY)
    .executeTakeFirst();
  const days = (row?.value as { days?: unknown } | undefined)?.days;
  let updatedBy: string | null = null;
  if (row?.updated_by != null) {
    updatedBy =
      (
        await store.instance
          .selectFrom('users')
          .select('login')
          .where('id', '=', row.updated_by)
          .executeTakeFirst()
      )?.login ?? null;
  }
  return {
    artefactDays: valid(days) ? days : DEFAULT_ARTEFACT_DAYS,
    version: row?.version ?? null,
    updatedAt: (row?.updated_at as Date | undefined) ?? null,
    updatedBy,
  };
}

/** How long a new artefact is kept, in milliseconds, read at the moment it is stored. */
export async function artefactRetentionMs(store: Store, orgId?: string): Promise<number> {
  return (await readSettings(store, orgId)).artefactDays * 24 * 60 * 60 * 1000;
}

export async function saveSettings(
  store: Store,
  input: {
    artefactDays: number;
    actorUserId: string;
    requestId?: string | null;
    ip?: string | null;
  },
  orgId?: string,
): Promise<{ changed: boolean; settings: InstanceSettings }> {
  if (!valid(input.artefactDays)) {
    throw new SettingsError(
      `Keep artefacts between ${MIN_ARTEFACT_DAYS} and ${MAX_ARTEFACT_DAYS} whole days.`,
    );
  }
  const org = orgId ?? (await instanceOrgId(store));
  const changed = await store.transaction(async (tx) => {
    const scope = tx.forOrg(org);
    const existing = await scope
      .selectFrom('instance_settings')
      .select(['value', 'version'])
      .where('key', '=', ARTEFACT_DAYS_KEY)
      .executeTakeFirst();
    const before = (existing?.value as { days?: unknown } | undefined)?.days;
    const current = valid(before) ? before : DEFAULT_ARTEFACT_DAYS;
    if (existing !== undefined && current === input.artefactDays) return false;
    if (existing === undefined && input.artefactDays === DEFAULT_ARTEFACT_DAYS) return false;
    const value = JSON.stringify({ days: input.artefactDays });
    if (existing === undefined) {
      await scope
        .insertInto('instance_settings', {
          key: ARTEFACT_DAYS_KEY,
          value,
          updated_by: input.actorUserId,
        })
        .execute();
    } else {
      await scope
        .update('instance_settings', {
          value,
          version: existing.version + 1,
          updated_by: input.actorUserId,
          updated_at: new Date(),
        })
        .where('key', '=', ARTEFACT_DAYS_KEY)
        .execute();
    }
    await appendAudit(scope, {
      actorType: 'user',
      actorId: input.actorUserId,
      action: 'settings.update',
      targetType: 'instance_setting',
      targetId: ARTEFACT_DAYS_KEY,
      before: { artefact_days: current },
      after: { artefact_days: input.artefactDays },
      requestId: input.requestId ?? null,
      ip: input.ip ?? null,
    });
    return true;
  });
  return { changed, settings: await readSettings(store, org) };
}
