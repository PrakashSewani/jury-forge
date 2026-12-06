-- Up Migration
--
-- Provider onboarding (provider-model-discovery §1, §2, §6; WP 1-19). Expand-only: it adds what
-- migration 0003 left out.
--
-- Providers: a `degraded` status (a failed refresh keeps the last catalog, spec §1), a soft delete
-- (the name is free again, but agents and audit rows keep pointing at the row), when the catalog
-- was last fetched, and the safe code of the last refresh failure (never a body or a header).
--
-- Models: when a model was first seen, when its price was last resolved ("with a date", spec §10),
-- the registry version that enriched it, the provider's lifecycle (`deprecated` is still callable),
-- and when it left the list. The API says "deprecated" for what is stored as `removed`
-- (data-model.md, "Providers and models").

alter table providers drop constraint providers_status_check;
alter table providers add constraint providers_status_check check (
  status in ('active', 'degraded', 'configuration_error', 'disabled')
);
alter table providers add column deleted_at timestamptz;
alter table providers add column catalog_fetched_at timestamptz;
alter table providers add column last_refresh_error text;
alter table providers add constraint providers_deleted_is_disabled check (
  deleted_at is null or status = 'disabled'
);

-- A soft-deleted provider keeps its name in the row but not in the unique set.
alter table providers drop constraint providers_org_id_name_key;
create unique index providers_live_name_idx on providers (org_id, name) where deleted_at is null;

alter table provider_models add column first_seen_at timestamptz not null default now();
alter table provider_models add column removed_at timestamptz;
alter table provider_models add column price_updated_at timestamptz;
alter table provider_models add column registry_version integer check (registry_version >= 1);
alter table provider_models add column lifecycle text not null default 'active' check (
  lifecycle in ('active', 'deprecated')
);
alter table provider_models add constraint provider_models_removed_iff_removed check (
  (status = 'removed') = (removed_at is not null)
);

-- Down Migration

alter table provider_models drop constraint provider_models_removed_iff_removed;
alter table provider_models drop column lifecycle;
alter table provider_models drop column registry_version;
alter table provider_models drop column price_updated_at;
alter table provider_models drop column removed_at;
alter table provider_models drop column first_seen_at;

drop index providers_live_name_idx;
-- Soft-deleted rows may share a name; give them a unique one before the constraint returns.
update providers set name = name || ' (deleted ' || id::text || ')' where deleted_at is not null;
alter table providers add constraint providers_org_id_name_key unique (org_id, name);
alter table providers drop constraint providers_deleted_is_disabled;
alter table providers drop column last_refresh_error;
alter table providers drop column catalog_fetched_at;
alter table providers drop column deleted_at;
update providers set status = 'configuration_error' where status = 'degraded';
alter table providers drop constraint providers_status_check;
alter table providers add constraint providers_status_check check (
  status in ('active', 'configuration_error', 'disabled')
);
