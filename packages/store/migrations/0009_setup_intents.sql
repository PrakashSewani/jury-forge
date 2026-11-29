-- Up Migration
--
-- Single-use setup intents (first-run-setup Stages 2 and 3; WP 1-16a). An intent is the opaque
-- `state` that travels through GitHub and back: the manifest flow now, the claim's OAuth round
-- trip in WP 1-16b. Only its SHA-256 is stored. It is bound to the bootstrap token that created
-- it, lives 10 minutes, and is used at most once (`used_at`).

create table setup_intents (
  id uuid primary key default uuid_v7(),
  org_id uuid not null references orgs (id) on delete cascade,
  purpose text not null check (purpose in ('github_manifest', 'owner_claim')),
  state_hash bytea not null unique,
  bootstrap_token_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  unique (org_id, id),
  foreign key (org_id, bootstrap_token_id)
    references bootstrap_tokens (org_id, id) on delete cascade,
  constraint setup_intents_hash_length check (octet_length(state_hash) = 32),
  constraint setup_intents_expiry_after_creation check (expires_at > created_at)
);
create index setup_intents_token_idx on setup_intents (org_id, bootstrap_token_id);

-- Down Migration

drop table setup_intents;
