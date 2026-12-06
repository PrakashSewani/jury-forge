-- Up Migration
--
-- Who started a turn, and in which thread (WP 1-26; ADR-0024 section 2). Expand-only. The per-user
-- hourly limit counts turns by the login that started them, and the thread budget and its one
-- hand-off message are kept per thread; neither can be read from the columns migration 0004 gave a turn.
-- `actor_login` is the public GitHub login of the person whose comment or request started the turn
-- (nothing secret); it is null for a turn the product started itself (a push, a policy).

alter table session_turns add column actor_login text;
alter table session_turns add column thread_id uuid;
alter table session_turns add constraint session_turns_thread_fk
  foreign key (org_id, session_id, thread_id)
  references session_threads (org_id, session_id, id) on delete set null (thread_id);
alter table session_turns add constraint session_turns_actor_login_not_empty check (actor_login <> '');

-- The per-user hourly count and the hand-off look-ups.
create index session_turns_actor_idx on session_turns (org_id, lower(actor_login), created_at)
  where actor_login is not null;
create index session_turns_thread_idx on session_turns (org_id, thread_id) where thread_id is not null;

-- Down Migration

drop index session_turns_thread_idx;
drop index session_turns_actor_idx;
alter table session_turns drop constraint session_turns_actor_login_not_empty;
alter table session_turns drop constraint session_turns_thread_fk;
alter table session_turns drop column thread_id;
alter table session_turns drop column actor_login;
