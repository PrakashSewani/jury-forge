-- Up Migration
--
-- The GitHub write queue's gate (WP 1-25; ADR-0024 section 7). Expand-only. One row for each
-- installation holds when its next mutation may go out (at most one a second) and until when writes are
-- held off after GitHub limited it. It is a table, not worker memory, so the rule holds across worker
-- processes and survives a restart.

create table installation_write_gates (
  installation_id uuid primary key,
  org_id uuid not null references orgs (id) on delete cascade,
  next_write_at timestamptz not null default now(),
  blocked_until timestamptz,
  consecutive_limits integer not null default 0 check (consecutive_limits >= 0),
  updated_at timestamptz not null default now(),
  foreign key (org_id, installation_id) references installations (org_id, id) on delete cascade
);

-- Down Migration

drop table installation_write_gates;
