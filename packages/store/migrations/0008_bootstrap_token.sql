-- Up Migration
--
-- The bootstrap token (first-run-setup Stage 1; WP 1-15b). Only the SHA-256 of the token is stored.
-- A row is live until it is disabled: rotated by `setup token`, expired and replaced at start, or
-- (WP 1-16) disabled by the owner claim. At most one live row per org. Disabled rows are kept as
-- history; the audit log holds every attempt, and the pause is derived from it.
-- `attempts` counts failed attempts against this token; `last_attempt_at` is any attempt.

create table bootstrap_tokens (
  id uuid primary key default uuid_v7(),
  org_id uuid not null references orgs (id) on delete cascade,
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  last_attempt_at timestamptz,
  disabled_at timestamptz,
  disabled_reason text check (disabled_reason in ('rotated', 'expired', 'claimed', 'disabled')),
  unique (org_id, id),
  constraint bootstrap_tokens_hash_length check (octet_length(token_hash) = 32),
  constraint bootstrap_tokens_expiry_after_creation check (expires_at > created_at),
  constraint bootstrap_tokens_disabled_with_reason check (
    (disabled_at is null) = (disabled_reason is null)
  )
);

create unique index bootstrap_tokens_one_live_per_org on bootstrap_tokens (org_id)
  where disabled_at is null;

-- Down Migration

drop table bootstrap_tokens;
