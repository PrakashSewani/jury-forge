# Data model

Field-level reference for the PostgreSQL 17 schema of the accepted v1 stack
([`technical-approach.md`](technical-approach.md) §3.2 and §17, ADR-0004, ADR-0026). Table names
are normative for docs and contracts. The DDL is the SQL in
[`packages/store/migrations/`](../../packages/store/migrations/) (WP 1-08, 2026-11-28); the MVP
column lists below follow it, with the types and constraints left to the SQL. If this document and
a migration disagree, fix one of them in the same pull request.

**Schema conventions** (every migration follows them; the WP 1-08 integration tests check the
first three against the live catalog):

- **Tenant key (ADR-0035):** every tenant-owned table has `org_id uuid not null references orgs`
  and `unique (org_id, id)`, and references other tenant tables with composite keys that lead with
  `org_id`. Where a row names a thread or a turn, it names it with its session,
  `(org_id, session_id, …)`, so it cannot point at another session's thread or turn.
- **Deletes:** ownership edges cascade (org → installation → repository → session → turn → step),
  so deleting an org removes every row it owns. Reference edges (to reviewer versions, provider
  models, users) keep the default `NO ACTION`, so deleting a row that history still points at fails.
  Optional references to rows with their own retention (artefacts, turns) use
  `ON DELETE SET NULL (column)`.
- **IDs:** UUIDv7 from the SQL function `uuid_v7()`, the default of every `id` (PostgreSQL 17 has no
  built-in generator). It is the only generator: the store reads new ids back with `returning`
  (WP 1-09).
- **Types:** `packages/store/src/db.generated.ts` is generated from the migrated schema by
  kysely-codegen and checked in; an integration test regenerates it and fails on any difference.
- **Tenant access (security.md T-12):** code outside the store never holds a raw Kysely instance.
  `forOrg(orgId)` filters every read, update, and delete by `org_id`, sets it on every insert, and
  refuses an update to `org_id`; instance-level tables go through `instance`.
- **Enumerations** are `text` with a `CHECK`, so a value can be added in an expand step.
- **Migrations** are plain SQL files run by node-pg-migrate in one transaction, with a tested down
  step each; the bookkeeping table is `pgmigrations`.

Each table carries a **tier**: **MVP** (the first migrations, gate G1), **v1** (added by the v1
migrations), **v1.1**, or **v1.2**. Nothing is built ahead of its tier.

## Design rules

1. **Every tenant-owned table has `org_id NOT NULL`** ([ADR-0035](../decisions/ADR-0035-tenant-key-on-every-table.md)),
   even where a column list below does not repeat it. Tenant foreign keys are composite,
   `(org_id, <parent>_id) → <parent> (org_id, id)`, so the database refuses a cross-tenant link.
   The exceptions are `users`, `user_sessions`, `worker_heartbeats` (ADR-0037), graphile-worker's
   schema, and the migration table.
   The `store` package's repositories take `org_id` as a required argument and always filter by
   it, and cross-tenant tests prove it. Row-level security is **not used in v1**; revisit it with
   multi-installation (technical-approach §3.2).
2. **Configuration is versioned.** A turn references the exact reviewer versions, instruction files,
   and model bindings it used. Mutation never rewrites history.
3. **Postgres is the only datastore.** Relational data, the queue, the audit log, and artefacts all
   live here. Large bytes (raw diffs, model requests and responses, exports) are `bytea` rows in
   `artefacts`, each at most 2 MB, with `expires_at`. There is no object store in v1; an optional
   S3 adapter is v1.2.
4. **The queue is graphile-worker's own schema.** Jury Forge does not define job, lease, or
   dead-letter tables. Durable progress lives in `session_turns` and `turn_steps`. The one table
   beside the queue is `worker_heartbeats`, which records worker liveness so that a dead worker's
   locks can be released (ADR-0037); it holds no jobs.
5. **Every external effect has an idempotency key.** Step results are unique by `(turn_id, step)`;
   a publish checks a stored `external_id` before posting (technical-approach §3.3).
6. **Audit is append-only.** Triggers block `UPDATE` and `TRUNCATE` on `audit_events` always, and
   `DELETE` unless the transaction names its reason in `jury_forge.audit_delete`: `retention` (the
   daily job) or `org_purge` (deleting an org, which cascades to its audit rows); the store sets it with
   `allowAuditDelete` (migration 0006, owner decision 2026-11-28). Any other delete fails with
   SQLSTATE `JF001`. The guard stops application mistakes, not a database superuser.
7. **IDs are UUIDv7; times are UTC** (technical-approach §15).
8. **Deletion is explicit and cascading.** Retention is a policy run by the daily retention job.

## Instance, tenancy, and identity

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `orgs` | MVP | `id`, `slug`, `name`, `owner_user_id`, `created_at` | The tenant root (no `org_id` of its own). `slug` and `name` stay null until the owner claim fills them (WP 1-16). v1 is single-org per instance, but every tenant-owned table carries `org_id` (ADR-0035). The first migration creates the instance org with `owner_user_id` NULL, so rows written before the claim have a tenant; the claim sets `owner_user_id` (first-run-setup Stage 3). |
| `users` | MVP | `id`, `github_id`, `login`, `display_name`, `avatar_url`, `created_at` | Identity from GitHub OAuth. OIDC is v1.2. Instance-level, so no `org_id` (an ADR-0035 exception); org access is checked through `orgs.owner_user_id`, GitHub repo access, and v1.2 `role_bindings`. |
| `user_sessions` | MVP | `id`, `user_id`, `token_hash`, `created_at`, `last_seen_at`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`, `reauthenticated_at` | Opaque random IDs stored hashed; idle 8 h, absolute 7 d (technical-approach §3.9). Instance-level like `users` (no `org_id`, ADR-0035). `reauthenticated_at` is the last fresh GitHub round trip for a sensitive action (migration 0011, WP 1-16d); the origin move needs one from the last 5 minutes. |
| `instance_settings` | MVP | `org_id`, `key`, `value`, `version`, `updated_by`, `updated_at` | Layer 2 of the configuration model (technical-approach §14): set through the UI, versioned, audited. Includes `public_url` (ADR-0021), its TLS mode, `caddy` or `front` (ADR-0036), and the setup state (key `setup_state`, value `{ "state": … }`; no row means `uninitialized`; WP 1-15b). The GitHub App is key `github_app`: `app_id`, `slug`, `client_id`, `owner_login`, `owner_type`, `html_url`, `api_base_url`, `created_via` (`manifest`/`manual`), and the ids of its three `secrets` rows (WP 1-16a). The webhook check is key `webhook_check`: `requested_at` (the last self-test request), `verified` (`guid`, `event`, `at`, `host` of the last signed delivery that counted), and `front_proof` (`checked_at`, `ok`, `reason`, `origin`; ADR-0036) (WP 1-16c). As built (WP 1-43): `retention.artefact_days` (`{days}`, 1 to 365; absent means 30), versioned, audited. |
| `setup_intents` | MVP | `org_id`, `purpose` (`github_manifest`, `owner_claim`, `owner_claim_confirm`, `login`, `reauth`), `state_hash` (SHA-256, unique), `bootstrap_token_id` (null exactly for `login` and `reauth`), `session_id` (set exactly for `reauth`: the session that asked; migration 0011), `created_at`, `expires_at`, `used_at`, `pkce_verifier`, `claimant_github_id`, `claimant_login`, `claimant_name`, `claimant_avatar_url` | Single-use, 10-minute `state` values that travel through GitHub and back (migration 0009, WP 1-16a; widened by 0010, WP 1-16b). Setup intents are bound to the bootstrap token, and using one checks that the token is still live. A `login` or `reauth` intent is usable only after the claim; a `reauth` intent stamps only the session it names. `owner_claim_confirm` holds the identity awaiting confirmation. No retention job yet: used and expired rows stay until the retention work. |
| `bootstrap_tokens` | MVP | `org_id`, `token_hash` (SHA-256, 32 bytes, unique), `created_at`, `expires_at`, `attempts` (failed), `last_attempt_at`, `disabled_at`, `disabled_reason` (`rotated`, `expired`, `claimed`, `disabled`) | The bootstrap token (first-run-setup Stage 1; migration 0008, WP 1-15b). Only the hash is stored. At most one live (not disabled) row per org; disabled rows are kept as history. The pause is derived from the audit log (`setup.token_failed`, `setup.token_paused`), not stored. |
| `worker_heartbeats` | MVP | `pool_id`, `host`, `started_at`, `last_seen_at`, `released_at` | One row per running `worker` process, keyed by graphile-worker's pool ID (its `locked_by`); `last_seen_at` is updated every 30 s on the database clock. The stuck-turn sweep releases the locks of pools silent for 2 minutes and sets `released_at`, which fences the worker (ADR-0037). Instance-level, so no `org_id` (an ADR-0035 exception, added by ADR-0037). |
| `secrets` | MVP | `id`, `org_id`, `kind`, `ciphertext`, `wrapped_dek`, `key_id`, `created_at`, `rotated_at` | Envelope encryption: a DEK per secret, wrapped by the KEK from `JURY_MASTER_KEY_FILE`; `key_id` supports rotation (`jury-forge rotate-key`). Holds the GitHub App private key, client and webhook secrets, provider keys, and the receipt signing key. *WP 1-15a (migration 0007):* also the `key_probe`, at most one per org (a partial unique index), which `app` and `worker` open at start to detect a wrong master key (`encryption_key_mismatch`). |
| `audit_events` | MVP | `id`, `org_id`, `actor_type`, `actor_id`, `action`, `target_type`, `target_id`, `before`, `after`, `request_id`, `turn_id`, `ip`, `at` | Append-only (trigger); redacted; exportable. |
| `memberships` / `role_bindings` | v1.2 | `org_id`, `principal`, `role`, `scope` | The admin, SME, member, viewer, and auditor roles (ADR-0008, ADR-0016). In v1, maintainer and reader are derived from GitHub repo access at request time and are not stored as grants (`session-capacity-and-visibility` §4). |
| `api_tokens` | v1.2 | `id`, `org_id`, `user_id`, `name`, `token_hash`, `scopes`, `expires_at`, `last_used_at` | The API/CLI surface is v1.2 (`session-capacity-and-visibility`, release tiers). |

## Forge

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `installations` | MVP | `id`, `org_id`, `forge` (`github`), `external_id`, `account_login`, `account_type` (`user`/`organization`), `base_url`, `status` (`active`/`suspended`/`removed`), `created_at`, `updated_at` | Unique `(forge, base_url, external_id)`. `base_url` leaves room for GHES (v1.1). The GitHub App is one per instance: its id, slug, and client id are instance settings, and its private key, client secret, and webhook secret are rows in `secrets` (the draft column `app_secret_ids` was dropped: an id array cannot have a foreign key). *WP 1-16c:* the owner's choice is the one `active` row (`base_url` `https://github.com`); v1 keeps one. |
| `repositories` | MVP | `id`, `org_id`, `installation_id`, `external_id`, `full_name`, `private`, `default_branch`, `language`, `created_at` | No enable toggle (ADR-0013); review is manual-first and automatic review is config-as-code. |
| `webhook_deliveries` | MVP | `id`, `org_id`, `installation_id` (nullable: the `installation` event arrives before its row), `delivery_id`, `event`, `action`, `payload_artefact_id`, `received_at`, `processed_at`, `status` (`received`/`processed`/`ignored`/`failed`) | Unique `delivery_id`; inserted in the same transaction as its job (technical-approach §5.1). The raw payload is an artefact, kept 30 days. *WP 1-23 (migration 0013):* `intent` is what the worker mapped the event to (`review_requested`, `pr_opened`, `pr_pushed`, `pr_closed`, `reply`, `installation_changed`, `repositories_changed`, `ping`) or `ignored:<reason>`; a row that is not `received` always has `processed_at`. A delivery that is replayed too old or too large is recorded `ignored` at once, with no artefact. |
| `installation_write_gates` | MVP | `installation_id` (primary key), `org_id`, `next_write_at`, `blocked_until`, `consecutive_limits`, `updated_at` | *WP 1-25 (migration 0014):* the GitHub write queue's gate for one installation (job-pipeline.md, idempotency rule 5). `next_write_at` is when the next mutation may go out (a second after the last slot); `blocked_until` is the end of a hold-off after a limit; `consecutive_limits` is the run of limits that sets the backoff and ends with a write that goes through. Composite foreign key to the installation; removed with it. |

## Providers and models

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `providers` | MVP | `id`, `org_id`, `kind` (`openai_compatible`/`anthropic_compatible`/`local`), `name`, `base_url`, `allowed_origin`, `pinned_addresses`, `secret_id`, `status` (`active`/`degraded`/`configuration_error`/`disabled`), `created_at`, `last_verified_at`, `catalog_fetched_at`, `last_refresh_error`, `deleted_at` | Keys are write-only and origin-bound (ADR-0011). `pinned_addresses` applies only to the `local` kind (ADR-0030). *WP 1-19 (migration 0012):* `kind` is the **wire format**, not the spec's six provider kinds: `openai`, `commandcode`, and `openrouter` are `openai_compatible` at their one origin, `anthropic` is `anthropic_compatible`, and `openai-compatible` is the same wire format at any other HTTPS origin, so the kind shown by the API is derived from `kind` and `allowed_origin` and cannot drift from them (`domain` `presetOf`). The key's seal context is `<org_id>/provider_api_key/<provider_id>/<allowed_origin>`, so a ciphertext copied to another provider or origin does not open. `degraded` is a failed refresh that kept the last catalog; `last_refresh_error` is a taxonomy code, never a message from the provider. The name is unique among live providers only, so a delete will be soft (`deleted_at`, status `disabled`, the key row removed); the delete itself is WP 1-19-2. |
| `provider_models` | MVP | `id`, `org_id`, `provider_id`, `model_id`, `display_name`, `context_window`, `max_output`, `input_price`, `output_price`, `cache_read_price`, `cache_write_price`, `price_updated_at`, `capabilities`, `supported_endpoints`, `pricing_source` (`provider`/`registry`/`admin`), `registry_version`, `lifecycle` (`active`/`deprecated`), `source`, `status` (`available`/`removed`), `first_seen_at`, `last_seen_at`, `removed_at` | Prices are per 1M tokens and null when unknown; the currency is not yet specified (one per instance is assumed). Fetched from `/models` and enriched from the bundled registry snapshot. A binding can only name a row here (no free-text model IDs). *WP 1-19 (migration 0012):* the API's words are `deprecated` for `removed`, and `catalog`/`manual`/`unknown` for `provider`/`admin`/null; `lifecycle` is the provider's own (Anthropic's `deprecated` models stay callable). A model that leaves the list is marked `removed`, never deleted, so reviewers and history keep pointing at it. A refresh never overwrites a price whose source is `admin`. |
| `model_probes` | MVP | `id`, `org_id`, `provider_model_id` (one key for the provider and model), `endpoint`, `probe_version`, `sdk_version`, `status` (`passed`/`failed`/`running`), `chosen_mode`, `mode_results`, `reasoning_share`, `cache_read_seen`, `tokens_used`, `triggered_by`, `actor_id`, `started_at`, `finished_at` | ADR-0029. A binding needs a `passed` probe for its provider, model, endpoint, and current probe version. Synthetic fixtures only. *WP 1-19a-2:* one probe `running` at a time (a stale one, over 30 minutes, is failed as `abandoned`); `mode_results` holds the reason, the per-mode runs and behaviour, and `supported_endpoints` as the model offered them when it was probed (codes and numbers only: no body, header, key, or provider message). A model is bindable only with a `passed` probe for its provider, model, endpoint, the current probe version and SDK version, and unchanged `supported_endpoints` (`checkBindable`). |

## Reviewers

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `reviewers` | MVP | `id`, `org_id`, `slug`, `name`, `role` (`security`/`correctness`/`tests`/…), `built_in`, `status`, `created_at`, `archived_at` | MVP binds one juror; v1 ships three built-in jurors (Security, Correctness, Tests) plus the non-voting verifier (ADR-0025). |
| `reviewer_versions` | MVP | `id`, `org_id`, `reviewer_id`, `version`, `prompt_file_id`, `prompt_hash`, `instructions`, `model_role` (`reasoning`/`fast`), `provider_model_id` (override), `params`, `output_schema`, `content_hash`, `created_by`, `created_at`, `activated_at` | Immutable once active. The factory default is a versioned prompt file; an operator edit creates a new version (technical-approach §16). As built (WP 1-43): the built-in reviewer's versions are created by the app (the owner's save); `prompt_hash` names the built-in prompt, and each turn records the prompt's own content hash. |
| `model_role_bindings` | v1 | `org_id`, `role` (`reasoning`/`fast`), `provider_model_id`, `updated_by`, `updated_at` | ADR-0025 §5. A reviewer may override `reasoning`. |
| `reviewer_repo_bindings` | MVP | `id`, `org_id`, `repository_id`, `reviewer_id`, `reviewer_version_id` (a pinned version of the same reviewer; null follows its active version, `reviewer-assignment-and-roles`), `enabled`, `selection` (`required`/`default`; `capability` is v1.2), `paths_include`, `paths_exclude`, `languages`, `budget`, `created_by`, `updated_at` | The binding is the enablement: no reviewer runs on a repo without an enabled binding, and the Check Run appears on PR open only in a bound repo (ADR-0013, ADR-0016, `agentic-review-sessions` §6). The MVP has one built-in reviewer and one binding; v1 adds path/language scopes for the three jurors. Added to technical-approach §17 on 2026-11-28. |
| `capabilities`, `capability_labels`, `reviewer_capabilities`, `reviewer_approvals`, `fallback_comments` | v1.2 | — | The capability registry and `jury:cap:*` labels (ADR-0016, capabilities.md v1.2). |

## Sessions and turns

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `pr_sessions` | MVP | `id`, `org_id`, `installation_id`, `repository_id`, `pr_number`, `state`, `generation`, `needs_human_reason`, `last_turn_at`, `archived_at` | One per `(installation_id, repository_id, pr_number)`. `state` = `created`/`active`/`waiting_for_user`/`resolved`/`archived` (`session-capacity-and-visibility` §2). *WP 1-26a:* `needs_human_reason` is `no_reviewer_bound`, `required_reviewer_unavailable`, or `no_reviewer_can_run` after a review request the router could not serve (cleared when one is routed); a session is created by the first admitted review request. As built (WP 1-39, migration 0017): `head_sha` is the head the current `generation` is for; a push naming it is a redelivery. |
| `session_threads` | MVP | `id`, `org_id`, `session_id`, `github_thread_id`, `file`, `line`, `created_by`, `owner_reviewer_id`, `state`, `resolved_by` (the GitHub login), `resolved_at` | `state` = `open`/`resolved`/`outdated`; `created_by` = `agent`/`user`. One per review-comment thread; only bot-owned threads can be bot-resolved (`auto`). |
| `session_messages` | MVP | `id`, `org_id`, `session_id`, `thread_id`, `role` (`user`/`agent`/`system`), `reviewer_version_id`, `github_comment_id`, `author_login`, `created_at` | Append-only; the body lives in `message_versions`. |
| `message_versions` | MVP | `id`, `org_id`, `session_message_id`, `body_hash`, `body`, `observed_at`, `answered_by_turn_id` | ADR-0024 §3; a turn answers one version. |
| `check_runs` | MVP | `session_id`, `head_sha` (primary key), `org_id`, `external_check_run_id` (null until the host's id is recorded), `claimed_at`, `last_phase`, `last_view_hash`, `progress_comment_id`, `created_at`, `updated_at` | *WP 1-27 (migration 0016):* one row for each (session, head SHA), the status surface of review-progress-and-completion §1. The row is claimed before the check is created on the host; a claim with no id older than a minute belongs to a dead worker and is taken over (it asks the host for its own check by `external_id` `<session>:<sha>` first). `last_view_hash` skips a repeat; `progress_comment_id` is the one progress comment for the session's generation. |
| `session_turns` | MVP | `id`, `org_id`, `session_id`, `generation`, `trigger` (`check_run`/`label`/`ui`/`reply`/`push`/`policy`), `intent`, `status` (`queued`/`running`/`completed`/`failed`/`superseded`/`budget_stopped`), `stop_reason` (why a turn that did not complete stopped: the runner writes `coalesced`, `generation_moved`, `orphaned`, `session_missing`, `step_input_changed:<step>`, or a step failure's reason code; later steps add `stuck` and `verifier_unavailable`), `config_snapshot`, `cost_micros`, `tokens`, `started_at`, `finished_at` | The durable unit of work, serialized per session by the queue (`queue_name = session:<id>`). `config_snapshot` freezes reviewer versions, prompt hashes, instruction-file hashes, and model bindings. *WP 1-26 (migration 0015):* `actor_login` is the public GitHub login of the person whose request or comment started the turn (null for one the product started), and `thread_id` is the thread a reply was in; the per-user hourly limit, the thread budget, and the once-only hand-off message are read from them. A turn a budget stopped is a row with `status = budget_stopped` and `stop_reason` `thread_budget`, `session_budget`, or `user_budget`; it does not count against any budget. *WP 1-26a:* a turn the router created has `config_snapshot` = `{ head_sha, untrusted, reviewers: [{reviewer_id, version_id, slug}], route: [{reviewer_id, slug, selection, decision, reason, version_id}] }`, so the timeline can say why each reviewer ran or was skipped. |
| `turn_steps` | MVP | `org_id`, `turn_id`, `step`, `input_hash`, `output`, `tokens`, `ms`, `created_at` | Unique `(turn_id, step)`. A retried job reads finished steps back instead of redoing them (technical-approach §3.3). Large outputs reference an artefact. |
| `session_findings` | MVP | `id`, `org_id`, `session_id`, `thread_id`, `turn_id`, `reviewer_version_id`, `fingerprint`, `category`, `severity`, `file`, `line`, `start_line`, `anchor_hash`, `status`, `evidence`, `confidence`, `external_id` | `status` = `open`/`fix_candidate`/`verified_fixed`/`outdated`/`addressed`/`dismissed`/`resolved`/`reopened` (ADR-0024). `external_id` is the GitHub comment ID used for idempotent publishing. |
| `finding_fingerprints` | MVP | `org_id`, `fingerprint`, `repository_id`, `category`, `path`, `anchor_hash`, `first_seen_turn_id`, `last_state` | ADR-0024 §4; the primary key is `(org_id, repository_id, fingerprint)` (ADR-0035 decision 3). Code-assigned only. |
| `coverage_manifests` | MVP | `id`, `org_id`, `turn_id`, `files` (path, state `reviewed`/`expanded`/`summarised`/`skipped`/`excluded`, reason, tokens) | ADR-0025 §2; part of the receipt. `expanded` appears from v1 (T0+). *WP 1-34:* written by the `publish` step in the transaction that records the review's findings (one row for a turn, with every changed file's state and reason, language, additions, deletions, and token estimate); a retry does not add a second. `session_findings` rows are written there too (`status` `open`, `external_id` the host's inline comment id or null for a finding listed in the review body), and `finding_fingerprints` is the repository's memory of each fingerprint. |
| `resolutions` | MVP | `id`, `org_id`, `thread_id`, `actor_type`, `actor_id`, `mode` (`suggest`/`auto`/`off`), `evidence`, `confidence`, `created_at` | In `suggest`, the actor is the human who resolved; in `auto`, the bot resolution is guarded (ADR-0024 §6). |
| `finding_feedback` | MVP | `id`, `org_id`, `finding_id`, `user_id` (a UI vote), `author_login` (a GitHub reaction; at least one of the two), `source` (`button`/`reaction`), `verdict` (`helpful`/`wrong`/`fixed`/`duplicate`), `reason`, `created_at` | The learning loop; reactions are polled (cron). As built (WP 1-38): one `button` row per person and finding (a new verdict replaces the person's last one; the audit log keeps both); only `wrong` is read, by suppression. |
| `session_findings` jury and verifier columns | v1 | `agreement`, `jurors`, `verifier_verdict` (`confirmed`/`unconfirmed`/`wrong`), `verifier_reason` | ADR-0025 §4. |
| `appeals` | v1 | `id`, `finding_id`, `appellant_user_id`, `argument_message_id`, `outcome` (`upheld`/`downgraded`/`withdrawn`/`escalated`), `votes`, `turn_id` | S1; one appeal per finding. |
| `suppressions` | v1 | `id`, `repository_id`, `fingerprint`, `category`, `path_glob`, `reason`, `source` (`feedback`/`appeal`/`reaction`), `created_by`, `expires_at`, `revoked_at` | S4; never applies to `critical`. |
| `repo_facts` | v1 | `id`, `repository_id`, `text`, `source_appeal_id`, `confirmed_by`, `confirmed_at`, `expires_at` | S4 positive memory; human-confirmed only. |
| `review_receipts` | v1 | `id`, `turn_id`, `canonical_json`, `hash`, `prev_hash`, `signature`, `key_id`, `created_at` | S5; RFC 8785 JCS, Ed25519, an append-only hash chain per installation. |
| `jury_charges` | v1 | `id`, `repository_id`, `charge_id`, `text`, `source_sha` | S12; read from the base-SHA `.jury-forge.yml`. |
| `charge_results` | v1 | `id`, `turn_id`, `charge_id`, `result` (`pass`/`fail`/`n_a`), `evidence` | S12; Check Run line items. |
| `tool_calls` | v1.1 | `id`, `turn_id`, `reviewer_version_id`, `tool`, `input`, `output`, `tokens`, `latency_ms`, `status` | Branch review only; PR review runs no model tool loop (technical-approach §3.4). |

### Session invariants

1. One `pr_sessions` row per `(installation_id, repository_id, pr_number)`.
2. One running turn per session: the queue serializes by `queue_name = session:<id>`, and replies
   inside the 30 s debounce window coalesce into one turn (`job_key` replace mode).
3. A turn carries `(session_id, generation)`; a step aborts as `superseded` when the generation has
   moved (ADR-0024).
4. A `session_threads` row is resolved by a human natively or in the UI (`suggest`/`off`), or by the
   bot in `auto`; a bot resolution needs a `resolutions` row with evidence and a prior human message.
5. A reviewer version references a `provider_models` row through its model role or override; a
   removed model marks the reviewer `configuration_error`.
6. Session visibility never exceeds repo visibility: a reader must have repo access on GitHub. The
   session belongs to the PR, not the user who triggered it.

## Artefacts, budgets, and usage

| Table | Tier | Key fields | Notes |
| ----- | ---- | ---------- | ----- |
| `artefacts` | MVP | `id`, `org_id`, `kind` (`diff`/`provider_request`/`provider_response`/`webhook_payload`/`export`), `bytes` (`bytea`), `size`, `sha256`, `redacted`, `created_at`, `expires_at` | ≤ 2 MB each; the daily retention job deletes expired rows (technical-approach §3.2). Never logged, never a span attribute. *WP 1-20:* a model call writes a `provider_request` and a `provider_response` per HTTP call, failed calls included, kept 30 days (Q-046); the body only, never a header, so never a key. |
| `budgets` | MVP | `id`, `org_id`, `scope_type` (`session`/`repo`/`installation`/`requester`), `scope_id` (text: an id, or a requester's GitHub login; null applies to every scope of the type), `period` (`turn`/`day`/`week`/`month`), `token_limit`, `cost_limit_micros`, `action` (`warn`/`block`), `created_at` | ADR-0024 §7 hard budgets fail closed; checked in `domain` before every model call. |
| `usage_rollups` | MVP | `org_id`, `scope_type`, `scope_id` (text, as in `budgets`), `period_start`, `tokens`, `cost_micros`, `turns` | Materialised for the dashboard and the scorecard. |

## Repository graph (v1.1) and knowledge (v1.2)

| Table | Tier | Notes |
| ----- | ---- | ----- |
| `repo_indexes`, `index_nodes`, `index_edges` | v1.1 | Postgres adjacency tables per `(repository, commit)` for branch review (ADR-0014); derived, rebuildable, never store secrets. |
| `context_manifests` | v1.1 | What a branch-review turn saw from the graph; PR review uses `coverage_manifests`. |
| `knowledge_sources`, `packs`, `pack_versions`, `pack_documents`, `pack_grants`, `knowledge_snapshots`, `knowledge_citations`, `reviewer_knowledge_bindings` | v1.2 | Knowledge packs, doc links, grants, and retrieval (ADR-0017). The single org conventions pack in v1 is an instruction source recorded in the turn's `config_snapshot` and the receipt. |

## Not in the schema

- **Queue tables** (`jobs`, `dead_letters`, `outbox`): graphile-worker owns its schema; a job that
  exhausts its attempts stays there as permanently failed, inspectable, and retryable by an admin
  with audit (ADR-0006). The transactional outbox is `add_job` in the same transaction.
- **A separate run model** (`review_requests`, `runs`, `run_steps`, `review_publications`,
  `provider_calls`): a review is a `session_turn`; its steps are `turn_steps`; model requests and
  responses are artefacts referenced from `turn_steps.output`; publish idempotency is
  `session_findings.external_id` plus the `(turn_id, 'publish')` step result.
- **Agent tables** (`agent_definitions`, `agent_versions`, `agent_scopes`): reviewers are the only
  agent definition.

## Retention and deletion

Defaults (Q-046, `security.md` §10), all configurable:

- Raw model requests and responses (artefacts): **30 days**.
- Webhook payloads: 30 days.
- Findings, sessions, and receipts: 1 year.
- Audit: 1 year; exportable.
- Idempotency records (`webhook_deliveries`, `turn_steps`): at least the forge's retry window plus the
  retention of the related turn.
- Deleting an organisation cascades through all tenant rows, artefacts included; the operation is
  audited and confirmed.

## Why this is not the PoC schema

| PoC | Target | Reason |
| --- | ------ | ------ |
| One `github_app` row with plaintext-adjacent secrets | `installations` + envelope-encrypted `secrets` | GHES later, key rotation |
| Mutable `reviewers` | `reviewers` + `reviewer_versions` | Reproducibility, rollback, prompt hashes |
| `runs` without steps | `session_turns` + `turn_steps` | Durable sessions, observability, idempotency |
| Findings embedded as JSON | `session_findings` + `finding_fingerprints` | Feedback, dedup, re-anchoring |
| `activity_log` | `audit_events` (append-only) + a derived activity feed | Compliance and export |
| No budgets | `budgets` + `usage_rollups` | Cost control |
| Byte fields | Token estimates + the model catalog | Model-aware budgets |
| A Durable Object per run | graphile-worker jobs + session rows | Reliability and serialization |
| No tenant column | `org_id` everywhere | Teams and isolation |
