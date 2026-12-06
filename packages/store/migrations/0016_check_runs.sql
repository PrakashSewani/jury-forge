-- Up Migration
--
-- The Check Run of a pull request's head commit (WP 1-27; review-progress-and-completion §1). Expand-only.
-- One row for each (session, head SHA): "one Check Run per (repository, PR, head SHA)". The row is claimed
-- before the check is created on the host, so two workers cannot both create one, and a worker that died
-- between claiming and recording is taken over after a minute (it asks the host for its own check by
-- `external_id` first). `last_view_hash` is the hash of what the check last said, so saying it again is a
-- no-op. The progress comment's id is kept beside it (§3: one comment for each session and generation).

create table check_runs (
  org_id uuid not null references orgs (id) on delete cascade,
  session_id uuid not null,
  head_sha text not null,
  external_check_run_id bigint,
  claimed_at timestamptz not null default now(),
  last_phase text,
  last_view_hash text,
  progress_comment_id bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (session_id, head_sha),
  foreign key (org_id, session_id) references pr_sessions (org_id, id) on delete cascade
);
create index check_runs_org_idx on check_runs (org_id, session_id);

-- Down Migration

drop table check_runs;
