-- Up Migration
--
-- The owner claim and sign-in (first-run-setup Stage 3; security.md §5; WP 1-16b). Expand-only.
--
-- `setup_intents` becomes the table of every single-use `state` that travels through GitHub:
-- - `owner_claim`: the OAuth round trip of the claim, bound to the bootstrap token;
-- - `owner_claim_confirm`: after the callback, the identity waiting for the operator's
--   confirmation (first-run-setup Stage 3 step 2: nothing is written until they confirm). Its hash
--   is of the nonce in the short-lived claim cookie;
-- - `login`: a sign-in after the claim, bound to no bootstrap token.
-- `pkce_verifier` is the OAuth PKCE verifier (RFC 7636): single use, 10 minutes, and worthless
-- without the authorization code, which only the browser sees.

alter table setup_intents drop constraint setup_intents_purpose_check;
alter table setup_intents add constraint setup_intents_purpose_check check (
  purpose in ('github_manifest', 'owner_claim', 'owner_claim_confirm', 'login')
);
alter table setup_intents alter column bootstrap_token_id drop not null;
alter table setup_intents add constraint setup_intents_token_unless_login check (
  (purpose = 'login') = (bootstrap_token_id is null)
);
alter table setup_intents add column pkce_verifier text;
alter table setup_intents add column claimant_github_id bigint;
alter table setup_intents add column claimant_login text;
alter table setup_intents add column claimant_name text;
alter table setup_intents add column claimant_avatar_url text;
alter table setup_intents add constraint setup_intents_confirm_has_claimant check (
  purpose <> 'owner_claim_confirm' or (claimant_github_id is not null and claimant_login is not null)
);

-- Down Migration

delete from setup_intents where purpose in ('owner_claim_confirm', 'login');
alter table setup_intents drop constraint setup_intents_confirm_has_claimant;
alter table setup_intents drop column claimant_avatar_url;
alter table setup_intents drop column claimant_name;
alter table setup_intents drop column claimant_login;
alter table setup_intents drop column claimant_github_id;
alter table setup_intents drop column pkce_verifier;
alter table setup_intents drop constraint setup_intents_token_unless_login;
alter table setup_intents alter column bootstrap_token_id set not null;
alter table setup_intents drop constraint setup_intents_purpose_check;
alter table setup_intents add constraint setup_intents_purpose_check check (
  purpose in ('github_manifest', 'owner_claim')
);
