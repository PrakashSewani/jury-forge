-- Up Migration
--
-- Re-authentication for sensitive owner actions (security.md §5; first-run-setup Stage 1.5 step 6;
-- ADR-0039; WP 1-16d). Expand-only.
--
-- A re-authentication is a fresh GitHub OAuth round trip (owner decision 2026-12-06). Its `state`
-- is a `reauth` intent bound to the session that asked, so the callback stamps that session and no
-- other: `user_sessions.reauthenticated_at`. A sensitive action (moving the origin) needs a stamp
-- from the last few minutes. The stamp is on the session, so signing out or revoking it drops it.

alter table user_sessions add column reauthenticated_at timestamptz;

alter table setup_intents drop constraint setup_intents_purpose_check;
alter table setup_intents add constraint setup_intents_purpose_check check (
  purpose in ('github_manifest', 'owner_claim', 'owner_claim_confirm', 'login', 'reauth')
);
alter table setup_intents drop constraint setup_intents_token_unless_login;
alter table setup_intents add constraint setup_intents_token_unless_login check (
  (purpose in ('login', 'reauth')) = (bootstrap_token_id is null)
);
-- `user_sessions` is instance-level identity (ADR-0035 exception), so this is a plain foreign key.
alter table setup_intents add column session_id uuid references user_sessions (id) on delete cascade;
alter table setup_intents add constraint setup_intents_session_iff_reauth check (
  (purpose = 'reauth') = (session_id is not null)
);

-- Down Migration

delete from setup_intents where purpose = 'reauth';
alter table setup_intents drop constraint setup_intents_session_iff_reauth;
alter table setup_intents drop column session_id;
alter table setup_intents drop constraint setup_intents_token_unless_login;
alter table setup_intents add constraint setup_intents_token_unless_login check (
  (purpose = 'login') = (bootstrap_token_id is null)
);
alter table setup_intents drop constraint setup_intents_purpose_check;
alter table setup_intents add constraint setup_intents_purpose_check check (
  purpose in ('github_manifest', 'owner_claim', 'owner_claim_confirm', 'login')
);
alter table user_sessions drop column reauthenticated_at;
