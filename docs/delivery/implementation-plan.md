# Implementation plan (MVP → v1 → v1.1 → v1.2)

- Status: accepted plan, 2026-11-16. Implementation starts only when the owner says go (AGENTS.md).
- Inputs: accepted ADRs 0001–0026; [`../architecture/technical-approach.md`](../architecture/technical-approach.md);
  [`../product/capabilities.md`](../product/capabilities.md) release tiers; [`quality-gates.md`](quality-gates.md).
- Unit of work: one **work package (WP)** is one feature branch and one PR (sometimes 2–3 small PRs),
  each leaving `pnpm check` green. IDs are stable; reference them in branch names (`feat/wp-1-05-…`).
- Sizes are relative effort (S ≈ ≤ 2 days, M ≈ 3–5, L ≈ 6–10 working days for one developer plus agents).
  They are for sequencing, not promises.

---

## 0. How to read and run this plan

1. Work packages run **in order inside a milestone** unless they are marked ∥ (parallel-safe).
2. A milestone closes only when its **exit evidence** exists and the matching gate rows in
   `quality-gates.md` are ticked, with links to that evidence.
3. Every WP follows the same loop: **spec check → tests first for `domain` logic → implement →
   docs updated in the same PR → security notes for new boundaries → status.md updated**.
4. If a WP shows that an accepted doc is wrong, stop, write a superseding ADR or amend the spec, and
   only then continue (AGENTS.md "stop on contradiction").
5. The cut order and the "never cut" list in `capabilities.md` apply to the v1 scope.

### Critical path at a glance

```mermaid
flowchart LR
  M10[M1.0 Repo+CI] --> M11[M1.1 Data+Queue]
  M11 --> M12[M1.2 Install+Setup]
  M11 --> M13[M1.3 Providers+Egress]
  M12 --> M14[M1.4 Webhooks+Safety]
  M13 --> M15[M1.5 First review]
  M14 --> M15
  M15 --> M16[M1.6 Conversation]
  M16 --> M17[M1.7 UI]
  M17 --> M18[M1.8 G1 hardening]
  M18 --> P2[Phase 2: v1 trust loop]
  P2 --> P3[Phase 3: quality proof]
  P2 --> P4[Phase 4: ops+release]
  P3 --> P5[Phase 5: v1.0.0]
  P4 --> P5
  P5 --> V11[v1.1 depth]
  V11 --> V12[v1.2 platform]
```

---

## Phase 1b — Walking skeleton (MVP, gate G1)

**Goal:** an operator installs on a clean host, connects GitHub and a provider, triggers a review,
replies, gets a second answer, and resolves in `suggest`. All of it is safe against abuse on public
repos.

### M1.0 — Repository and CI

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-01 | Workspace skeleton | S | pnpm workspace; layout per approach §4; `tsconfig` base (TS 7 + 5.x fallback job); Biome; `.editorconfig`; LF/UTF-8 | `pnpm install && pnpm check` passes on an empty skeleton |
| 1-02 | Dependency-rule lint | S | Import boundaries (`domain` → `contracts` only; apps wire ports) via Biome/`dependency-cruiser` | A violating import fails CI |
| 1-03 | Test harness | S | vitest workspaces, fast-check, testcontainers Postgres helper, coverage thresholds (`domain` ≥ 90 % branches) | Sample tests run in CI on Linux amd64 |
| 1-04 | Licence and supply chain | S | Licence allowlist check, Renovate config, pinned versions verified live (the remaining tools in approach §13) | A BSL/SSPL test dependency fails CI |
| 1-05 | CI pipeline | S | GitHub Actions: PR check stages (approach §18), cache, multi-arch build (no push) | Green PR on `feat/walking-skeleton` |
| 1-06 | Spike S-A (queue) ∥ | S | graphile-worker serialization and debounce under concurrency; pg-boss adapter proof. **Done 2026-11-28** ([result](../analysis/spikes/2026-11-28-queue-serialization-debounce.md)): criterion met, graphile-worker stays, no ADR amendment; Q-051 and Q-052 opened and closed the same day (a licence exception; ADR-0037) | Written result in `docs/analysis/spikes/` |
| 1-07 | Spike S-C (structured output) ∥ | S | `ai` SDK structured output across OpenAI-compatible, Anthropic, and Ollama; measure the repair rate. **Partly done 2026-11-27** (CommandCode, both API formats; [result](../analysis/spikes/2026-11-27-commandcode-structured-output.md)); **closed 2026-11-28** by owner decision: the OpenAI-compatible result freezes the gateway interface; Ollama and a Claude model are skipped for now, and the capability probe (WP 1-19a) covers each provider at bind time | Written result; gateway interface frozen |

**Exit evidence:** a CI run link; both spike notes; ADR amendments if a spike failed.

**Progress (2026-11-27):** WP 1-01 to 1-05 are merged into `dev` (PR #5). CI evidence:
[run 46020023291](https://github.com/PrakashSewani/jury-forge/actions/runs/46020023291), all three
jobs green, including the testcontainers PostgreSQL integration test (see [`status.md`](status.md)).
Still open: spike 1-06 (1-07 closed 2026-11-28). The image build and size gate in 1-05
move to M1.2, when there is a Dockerfile to build; CI covers linux/amd64 and linux/arm64 with
typecheck and unit tests until then.

**Progress (2026-11-28):** spike 1-06 (S-A) is done, so the M1.0 exit evidence is complete: the CI
run above, the [S-A note](../analysis/spikes/2026-11-28-queue-serialization-debounce.md), and the
[S-C note](../analysis/spikes/2026-11-27-commandcode-structured-output.md). Neither spike failed its
criterion, so no ADR is amended.

### M1.1 — Data layer and queue

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-08 | Migrations v0 | M | SQL migrations for the MVP schema (approach §17); `org_id NOT NULL` and composite tenant foreign keys on every tenant-owned table, and the unclaimed instance org row (ADR-0035); `migrate` entrypoint; up/down tests | Fresh DB → latest → down → up in CI; a test fails if a non-exempt table lacks a non-null `org_id` |
| 1-09 | Store package | M | Kysely codegen; repositories with mandatory `org_id`; UUIDv7; audit append-only trigger; artefacts with expiry | Cross-tenant tests pass, including a database-level case: a child row that points at another org's parent is rejected |
| 1-10 | `JobQueue` port | M | graphile-worker adapter: `enqueue`, `enqueueTx`, `cancel`, `schedule`, `onJob`; per-session `queue_name`; `job_key` debounce; cron registry; a two-worker cron test (audit Q-E, [`job-pipeline.md`](../architecture/job-pipeline.md)) | Serialization, debounce, and txn-enqueue tests pass; with two `worker` processes, each cron tick fires exactly once (until this passes, only one `worker` replica is documented as safe) |
| 1-11 | Step runner core | M | `turn_steps` persistence, `(turn_id, step)` idempotency, generation check, `superseded` abort, retry policy | Fault-injection test: kill mid-step → resumes without duplicate effects |

**Progress (2026-11-28): WP 1-08 is written.** Five SQL migrations in `packages/store/migrations/`
create the 30 MVP tables (technical-approach §17 plus `worker_heartbeats`), the `uuid_v7()` id
function, and the unclaimed instance org. `migrate()` in the store runs them, and
`apps/server/src/migrate.ts` is the entrypoint. Integration tests on PostgreSQL 17:
- fresh → latest → all down → up gives an identical schema, and one-at-a-time down works;
- a non-exempt table without a non-null `org_id` that references `orgs` fails the check, as does a
  tenant foreign key that is not composite on `org_id` (each check has a negative case);
- a cross-tenant child row is rejected;
- deleting an org removes its rows in every tenant table and nothing else;
- the entrypoint reads `DATABASE_URL_FILE` and never prints the password.

The audit append-only trigger and the store's own UUIDv7 generation stay in WP 1-09.

**Progress (2026-11-28): WP 1-09 is written.** Its three scope decisions (owner, 2026-11-28):
- the generated types are checked in, with a drift test (`AGENTS.md` exception);
- audit deletes need a named reason;
- the store is a tenant-scoped layer plus the artefact and audit repositories; the other
  repositories land with the features that use them.

What it contains:
- **Migration 0006**, the audit guard.
- **`db.generated.ts`** from kysely-codegen, with its drift test.
- **`createStore`**, with `forOrg`, `instance`, `transaction`, `allowAuditDelete`, and
  `deleteExpiredArtefacts`.
- **The repositories** `putArtefact`/`getArtefact` and `appendAudit`.

UUIDv7 stays the SQL default only, so there is one generator. The Q-051 `argparse` exception landed
here, because kysely-codegen brings the same package.

**Progress (2026-11-28): WP 1-10 is written.**
- **The port** is `JobQueue` in `contracts` (where port interfaces now live). The adapter is
  `GraphileJobQueue` in `store`, with `start`, `stop`, `cleanup`, and `releaseDeadWorkers`.
  `migrate` also installs graphile-worker's schema.
- **Integration tests with worker processes:**
  - one job at a time per serial key, in order, across two workers;
  - 50 concurrent coalescing triggers become one run per key;
  - transactional enqueue: none on rollback, one after commit;
  - cancel;
  - each cron tick fires once with two worker processes (two consecutive ticks);
  - a graceful stop hands the aborted job to another worker (R3);
  - a killed worker's locks are released once its heartbeat is silent, and the session resumes in
    order;
  - a live worker with a silent heartbeat is fenced and exits before its job runs elsewhere;
  - queue cleanup (R6).
- **As built, ADR-0037's release waits one heartbeat plus 5 s** between marking a pool and
  unlocking it, so a slow but live worker stops first. A fenced handler that still finishes throws
  instead of completing, because graphile-worker completes a job by id whoever holds it
  (`job-pipeline.md`).

**Progress (2026-11-28): WP 1-11 is written, so M1.1's four WPs are complete.**
- **The parts:**
  - `runTurn` in `pipeline`, over the `TurnStore` port in `contracts`;
  - `createTurnStore` in `store`;
  - `canonicalJson` (step input hashes) and `decideFailure` (the retry policy) in `domain`, at 100%
    branch coverage.
- **Behaviour:** `(turn_id, step)` idempotency with first write wins, a generation check before
  every step, the `superseded` abort, older unfinished turns closed at start (R2), and the abort
  signal honoured at step boundaries and passed to each step (R4).
- **The exit test** (`apps/server`): a worker killed inside a step; another worker resumes the turn
  through the ADR-0037 release; finished steps are not run again and no effect is duplicated.
- **Left for M1.5:** the `resolve` step that reads pending inputs (R1; payloads already carry ids
  only), and steps that stop within 5 s of the abort (R4).

**Carried from spike S-A and the decisions it led to.** The owner closed both S-A questions on
2026-11-28. The recommendations R1–R9 are not decided; each WP settles its own.

- **WP 1-08:** the `worker_heartbeats` table, and its place in the migration test's list of tables
  without `org_id` (ADR-0037).
- **WP 1-10 (done 2026-11-28):** the `argparse` exception (landed in WP 1-09); the ADR-0037
  heartbeat, fencing, and release with both tests; complete and fail writes awaited on shutdown (R3)
  with a graceful-stop test; `maxAttempts` explicit (R7); `GraphileJobQueue.cleanup()` (R6; the
  retention cron that calls it is WP 1-28a); the debounce bound written down (R8, `job-pipeline.md`).
- **WP 1-11 (done 2026-11-28):** orphaned turns are closed when a turn starts (R2), and the runner
  honours and passes on the abort signal (R4). Still open for M1.5: `resolve` reads the pending inputs
  (R1), and each step stops within 5 s of the abort (R4).
- **WP 1-13 (done 2026-11-28):** the `worker` stop grace period is 15 s, above graphile-worker's
  5 s abort timeout (R4).
- **WP 1-14:** both TLS modes of [ADR-0036](../decisions/ADR-0036-tls-terminated-in-front.md),
  `caddy` and `front`, with `first-run-setup` criterion 23; the `front` path is first run on the
  owner's VPS behind a Cloudflare Tunnel (`deployment.md` §4 C1).
- **WP 1-28a:** the stuck-turn sweep calls `releaseDeadWorkers` and writes the `queue.lock_released`
  audit event; the retention cron calls `GraphileJobQueue.cleanup()`.

### M1.2 — Install and setup

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-12 | Image | M | Multi-stage distroless image, non-root, read-only root FS, amd64/arm64; **spike S-B** (tree-sitter WASM on distroless/arm64) | Image ≤ 250 MB; S-B note written |
| 1-13 | Compose bundle | M | `compose.yaml` (caddy, migrate, app, worker, postgres), healthchecks, loopback `SETUP_BIND`, volumes, `.env.example` | `docker compose up` healthy on a clean VM |
| 1-14 | Caddy and origin | M | On-demand TLS with an `ask` endpoint; the origin step (ADR-0021); `PUBLIC_URL` freeze | A valid certificate for the configured domain; others refused |
| 1-15 | Bootstrap and crypto | M | KEK file loading; envelope encryption (`crypto` package); bootstrap token; setup state machine | Unit + integration tests; the key never appears in logs |
| 1-16 | GitHub App and OAuth | L | App manifest flow, installation callback, verify-before-claim, OAuth login, first-owner claim, user sessions (hashed, cookie flags), CSRF | Clean-VM setup reaches "claimed" |
| 1-17 | CLI v0 ∥ | S | Bash `jury-forge`: `install`, `setup domain`, `doctor` (DB, migrations, queue, App auth, clock, disk, KEK) | `doctor` catches seeded faults |

**Progress (2026-11-28): WP 1-12 is written.**
- **The image:** the `Dockerfile` builds onto distroless Node 24 (Debian 13, `nonroot`), with both
  bases pinned by multi-arch digest. Its entrypoint is `node /app/dist/main.js <command>`, and it
  holds plain JS emitted by `pnpm run build`.
- **Size,** as the unpacked root filesystem: 207.6 MB on amd64 and 213.5 MB on arm64, against the
  250 MB gate.
- **Checks:** `migrate` runs as `nonroot` with a read-only root filesystem and all capabilities
  dropped, on both architectures (arm64 under QEMU locally). The CI `image` job builds natively on
  amd64 and arm64, applies the size gate, and runs that smoke test.
- **Renovate** regex managers keep the base-image digests and the CI `postgres` tag current.
- **Spike S-B is done** ([note](../analysis/spikes/2026-11-28-tree-sitter-distroless.md)): distroless
  stays.
- **Carried forward:**
  - to the `parsing` WP (v1, T0+): ship only the grammar `.wasm` files, measure arm64 natively, and
    bound the worker pool (S-B R1–R3);
  - before T0+: remove the 31 MB `typescript` optional peer from the image (S-B R4).
- **Also moved here from WP 1-05:** the image build and size gate.

**Progress (2026-11-28): WP 1-13 is written.**
- **The bundle:** `deploy/` holds `compose.yaml`, `Caddyfile`, `.env.example`, and
  `init-secrets.sh`. `deployment.md` §3 ("The bundle as built") lists where it differs from the
  illustrative shape: three networks, secret ownership, users, probes, and the stop grace.
- **The roles,** in the image:
  - `app`: Fastify with `/healthz` and `/readyz` (database, migrations at head, queue schema; 503
    with a breakdown and no error text), plus the setup listener on `SETUP_BIND` with `/healthz`;
  - `worker`: the queue with its ADR-0037 heartbeat; exit 0 on `SIGTERM`, exit 1 when fenced;
  - `healthcheck <url>`: loopback HTTP only.
- **Image size:** 217.9 MB on amd64 with Fastify and pino, against the 250 MB gate.
- **The exit check:** `scripts/compose-smoke-test.sh`. CI runs it on fresh amd64 and arm64 runner
  VMs in the `image` job. It checks:
  - first start healthy, and `migrate` exit 0;
  - hardening on all five containers;
  - setup on host loopback only;
  - `:80` redirects, and `:443` issues no certificate;
  - postgres and port 3000 not published, and no egress on `internal`;
  - a clean worker stop;
  - `down` and `up` with 0 migrations.

  A mutation run (setup published on `0.0.0.0`) fails it as expected.
- **Tests:** `checkReadiness` (5 integration tests); the role tests (3 integration tests:
  readiness before and after `migrate`, the heartbeat, fencing); and unit tests for the listen
  address, the environment, the logger, HTTP, and the healthcheck.
- **Carried forward:**
  - **WP 1-14 (done 2026-11-28):** `/readyz` reports the origin state in its body without failing
    readiness (owner decision); the `ask` endpoint. Caddy 2.11 has no `interval`/`burst`
    (ADR-0038). `TRUSTED_PROXIES` moved to WP 1-15, and the `front` variant files to WP 1-16.
  - **WP 1-15:** the master key secret file, its `/readyz` component, and the zod environment
    schema in `contracts` (technical-approach §14). WP 1-13 parses its three variables by hand.
  - **WP 1-17:** `jury-forge init` replaces `init-secrets.sh`, including the file ownership.
  - **WP 4-05:** digest-pinned published images replace `build:` in `compose.yaml`.
  - **Open, not owned by a WP yet:**
    - TLS to the bundled Postgres; the connection stays on the `internal` network;
    - a least-privilege database role for `app` and `worker`; today all three roles connect as
      `jury_forge`, the cluster's owner;
    - user-namespace-remapped and rootless Docker (secret uids).

**Progress (2026-11-28): WP 1-14 is written, split by the owner.** The origin step sits behind the
bootstrap token (WP 1-15), and the `front` proof needs the App (WP 1-16). So WP 1-14 builds the
origin plumbing, and the origin is set only by `PUBLIC_URL` until WP 1-15.
- **Built:**
  - `parseOrigin` with typed reasons, and a token bucket (`domain`, 100% branch coverage);
  - the stored origin with compare-and-set and audit (`store`);
  - `OriginService`, the `ask` endpoint, `Host` pinning (`421`, and `503 origin_unset`), and the
    `PUBLIC_URL` freeze;
  - both TLS modes and their readiness states, and the TLS handshake check (`apps/server`).

  `deployment.md` §3 ("The origin and TLS as built") has the details.
- **Owner decisions (2026-11-28):**
  - the split above;
  - `/readyz` keeps its status code for the process's dependencies, with the origin state in the
    body;
  - the issuance check is a handshake to Caddy;
  - Pebble in CI proves the exit.
- **ADR-0038 (accepted by the owner 2026-11-28):** the issuance limit is the app's alone, 5 per 2 minutes, because Caddy
  2.11 refuses `interval`.
- **The exit:** `scripts/compose-smoke-test.sh` phase 2, with `PUBLIC_URL` set and Caddy pointed at
  Pebble:
  - the configured name gets a valid certificate, and another name fails the handshake;
  - another `Host` gets `421`, and internal paths answer `404` from outside;
  - `/readyz` reports `tls_issued`.
- **Carried forward:**
  - **WP 1-15:** the Stage 1.5 setup route behind the bootstrap token. It uses `parseOrigin`,
    `writeOriginSetting`, and `OriginService.invalidate()`, and adds:
    - pre-save DNS and port validation;
    - the "I terminate TLS in front" confirmation (it sets `front`);
    - the read-only origin field when `PUBLIC_URL` freezes it.

    *Corrected in WP 1-15a:* `TRUSTED_PROXIES` is not needed for the token. The setup listener has
    no proxy in front of it, so its per-peer limit uses the socket address. The variable arrives with
    the first limit behind Caddy that is keyed on a client address (WP 1-16, OAuth and webhooks).
  - **WP 1-16:**
    - the ADR-0036 proof, a verified delivery plus `insecure_ssl` = 0, which makes `tls_front`;
    - `PATCH /app` and re-login on an origin change, and the 3-changes-per-hour cap;
    - the `front` deployment files for the owner's VPS (Caddy on plain HTTP, no published ports).
  - **WP 1-17:** `doctor` reports the origin, the mode, and the `ask` refusals.

**Progress (2026-11-28): WP 1-15a is written; WP 1-15 is two PRs (owner).** 1-15a is the master key;
1-15b is the bootstrap token, the setup state machine, and the Stage 1.5 route.
- **Owner decisions (2026-11-28):**
  - the split;
  - the key file is one line of base64 (32 bytes);
  - `jury-forge setup token` rotates the token, because only its hash is stored;
  - the pre-save DNS check is "resolves publicly" (`dns_unresolved`, `dns_private`), with the
    path to this host proven after the save.

  The last two are recorded in first-run-setup and built in 1-15b.
- **Built:**
  - **`crypto`:** the key loader (format, non-random values, file permissions) and `MasterKey`,
    which never shows its bytes; AES-256-GCM envelope encryption with context binding.
    `encryption_key_mismatch` versus an integrity error. 100% coverage, now gated at 90% like
    `domain`.
  - **`store`:** migration 0007 (the `key_probe` kind, at most one per org) and `ensureKeyProbe`.
  - **`contracts`:** `RoleEnvironmentSchema` (zod 4.6.7).
  - **`apps/server`:** `app` and `worker` open the probe at start and refuse another key. `/readyz`
    gains a `master_key` component.
  - **`deploy`:** the `master_key` secret, for `app` and `worker` only. `init-secrets.sh` prints
    the key id.
  - **The image build** now refuses a workspace package that would ship TypeScript exports
    (`scripts/apply-publish-config.ts`). `crypto` had no production build setup, and that was found
    only when `migrate` crashed in the smoke test.
- **The exit:** unit and integration tests, and the key never appears in logs. Checked by:
  - the role test, which logs the whole environment at `trace` and starts, stops, and is refused;
  - the smoke test, which greps every container's log for the key file's content.

  The smoke test also swaps the key and expects `encryption_key_mismatch`.
- **Image:** 224.7 MB on amd64 (+6.8 MB, almost all zod), against the 250 MB gate. With the T0+
  grammars (about 20.6 MB) the headroom is small, so removing the 31 MB `typescript` peer (S-B R4)
  moves up in priority.
- **Fixed on the way:** the logger's verbose-mode warning wrote `{ level }`, which overwrote pino's
  own `level` field, so the warning was labelled `"debug"`, not 40.
- **Carried forward:**
  - **WP 1-15b:** the bootstrap token (256-bit, SHA-256 at rest, 24 h, 5 failures in 15 minutes
    pause it, rotation by `setup token`), the setup state machine with compare-and-set, the
    Stage 1.5 route with the DNS check, and `Host` checks on the setup listener against DNS
    rebinding.
  - **Later:** `rotate-key` (a keyring) and backups with the key.

**Progress (2026-11-29): WP 1-15b is written.**
- **Owner decisions (2026-11-29):**
  - the token travels in the body of every pre-claim setup POST until the claim disables it (no
    setup cookie);
  - the pause lifts 15 minutes after the failure that started it, and is audited, logged at
    `error`, and shown in `/readyz`;
  - the app issues a token at start when none is live.
- **Built:**
  - **`domain`:** the setup state machine (`uninitialized → bootstrapping → claimed → ready ⇄
    degraded`), the next step, and the pause rule (`tokenLockout`).
  - **`crypto`:** the token (`jfs_` + 256 bits in base64url) and its SHA-256.
  - **`contracts`:** the zod request bodies of the setup API.
  - **`store`:** migration 0008 `bootstrap_tokens`, and the setup state in `instance_settings`.
    Issuing and checking lock the instance org row, so concurrent guesses are serialised. The pause
    is derived from the audit log, with times from `clock_timestamp()` read under the lock.
  - **`apps/server`:**
    - the setup API on the setup listener, with the per-peer and global limits;
    - the loopback-`Host` check (421) and the cross-origin check (403);
    - the Stage 1.5 origin step: `parseOrigin`, then the "resolves publicly" DNS check, then the
      compare-and-set write, then the post-save state;
    - the boot token, and `main.js setup token`;
    - `setup` in the `/readyz` body.
- **The exit:**
  - unit tests, and integration tests through the real `app` role and against PostgreSQL;
  - a fault-injection test: 10 concurrent wrong guesses give exactly one pause;
  - the smoke test's new "setup token" phase (logged token, wrong token, rebinding `Host`, rotation,
    and the rotated token absent from every log).
- **Found and fixed on the way:** `now()` is the transaction's start time. A request that waited
  for the lock saw the pause row as "from the future" and ignored it. That let 7 of 10 concurrent
  guesses be compared instead of 5.
- **Carried forward:**
  - **WP 1-16:** the claim disables the token (`disabled_reason = 'claimed'`, state → `claimed`).
    Setup refuses an origin change once the App exists (`setup_step_out_of_order`); that change
    becomes the owner action.
  - **WP 1-17:** `jury-forge setup token` and `setup domain` wrap the API and `main.js setup
    token`. `setup disable` and `create-admin --recover` are not built yet. `doctor` runs the DNS
    check for a frozen origin.
  - **WP 1-18:** the egress module may take over the public-address classifier
    (`apps/server/src/dns-check.ts`).
  - **WP 1-41:** the setup pages over this API.

**Progress (2026-11-29): WP 1-15b is merged (PR #21); WP 1-16 is three PRs (owner), and 1-16a is
written.**
- **Owner decisions (2026-11-29):**
  - the split:
    - 1-16a, the App;
    - 1-16b, OAuth login, sessions, CSRF, and the first-owner claim;
    - 1-16c, the origin change with `PATCH /app`, the ADR-0036 proof, and the `front` files;
  - the manifest callback is on the loopback setup listener;
  - a minimal client pinned to `api.github.com` until WP 1-18.
- **Built (1-16a):**
  - **`domain`:** the pinned App surface with an exact-match diff, and the manifest.
  - **`crypto`:** the RS256 App JWT and the private-key check (RSA, 2048 bits or more).
  - **`contracts`:** the request schemas.
  - **`store`:** migration 0009 `setup_intents`, and the `github_app` setting with its three
    sealed `secrets` rows (`github_app.created`).
  - **`apps/server`:**
    - the undici client;
    - the manifest hand-off, the callback, and manual entry;
    - the minimal `GET /setup` page;
    - setup refuses to move the origin once the App exists;
    - the setup listener logs request paths without the query.
- **The exit so far:**
  - unit tests;
  - integration tests through the real `app` role (a fake GitHub transport; the master key,
    sealing, the store, and the routes are real);
  - the smoke test's "GitHub App step" phase.

  The real round trip with github.com needs the owner's GitHub account. It is the 1-16b exit
  ("clean-VM setup reaches claimed").
- **Found on the way:** Fastify's request log recorded the callback URL with its one-time code.
- **Carried forward:**
  - **1-16b:**
    - OAuth start and callback on the public origin. The OAuth callback's query also needs
      path-only logging on the main server.
    - The claim intent (`owner_claim` in `setup_intents`) and the claim itself: the token
      disabled, and state → `claimed`.
    - Installation selection (never `installations[0]`).
  - **1-16c:** as listed above.
  - **WP 1-18:** the pinned client moves under the egress dispatcher.
  - **WP 1-41:** the setup pages replace `GET /setup`.

**Progress (2026-11-29): WP 1-16a is merged (PR #22); 1-16b is written.**
- **Owner decisions (2026-11-29):**
  - no email check: the pinned surface has no `email_addresses` permission;
  - the claimant must see an installation of the App (install before the claim);
  - installation selection and the webhook self-test move to 1-16c.
- **Built (1-16b):**
  - **`domain`:** the OAuth authorization URL with PKCE.
  - **`store`:**
    - migration 0010 widens `setup_intents` with `owner_claim_confirm`, `login`, the PKCE
      verifier, and the claimant;
    - the claim in one transaction (user, owner, org slug and name, tokens disabled, state →
      `claimed`, `owner_claimed`, first session);
    - sessions with idle and absolute limits, a sliding idle limit, and revocation.
  - **`apps/server`:**
    - the OAuth calls on the pinned client (`github.com` added for the token exchange);
    - `AuthService`;
    - the claim start on the loopback listener;
    - callback, confirmation, sign-in, session, and sign-out on the main server;
    - `__Host-` cookies;
    - CSRF by exact Origin plus a derived token;
    - a global limit on the public sign-in routes;
    - path-only request logs on the main server;
    - a minimal `GET /`.
- **The exit so far:**
  - integration tests through the real `app` role, with a fake GitHub that checks PKCE;
  - store tests, including concurrent claims;
  - the smoke test: `/` is 200 and `/api/auth/session` is 401 through Caddy, and the claim before
    the App is out of order.

  **Not yet:** "clean-VM setup reaches claimed" with real github.com. It needs the owner's GitHub
  account and a public DNS name.
- **Found on the way:**
  - the claim refusal's audit row was rolled back by the throw. It now returns from the
    transaction, then throws;
  - `fetch` cannot set `Host`, so WP 1-15b's "other Host gets 421" check passed without testing
    pinning. It now uses undici's `request` and also checks that the origin is served.
- **Carried forward:**
  - **1-16c:**
    - installation selection (never `installations[0]`) and the webhook self-test;
    - the ADR-0036 proof;
    - `PATCH /app` with re-auth and the 3-per-hour cap;
    - the `front` files;
    - `TRUSTED_PROXIES` (per-client limits on the public sign-in routes, and the client IP in the
      audit).
  - **Later:**
    - a retention job for used and expired `setup_intents`;
    - re-auth and the session list (security.md §5).

**Progress (2026-11-29): WP 1-16b is merged (PR #23); WP 1-16c is written.**
- **Owner decisions (2026-11-29):**
  - 1-16c is two PRs: 1-16c (`TRUSTED_PROXIES`, installation selection, the webhook self-test, the
    ADR-0036 proof, the `front` files) and 1-16d (the origin move);
  - GitHub has no `PATCH /app`: the origin move updates the webhook URL by API and the owner pastes
    the callback URL ([ADR-0039](../decisions/ADR-0039-origin-change-without-patch-app.md),
    amending ADR-0021);
  - a minimal webhook receiver until WP 1-23, and the self-test is a redelivery (GitHub has no
    ping for an App's webhook).
- **Built (1-16c):**
  - **`domain`:** the ADR-0036 hook-config check; the `installation` and `webhook` setup steps.
  - **`crypto`:** the webhook signature (HMAC-SHA256, constant-time).
  - **`contracts`:** `TRUSTED_PROXIES` in the environment schema.
  - **`store`:** the active installation (one, audited) and the `webhook_check` setting (the
    verified delivery per host, the test request, the `front` proof). No migration.
  - **`apps/server`:**
    - `TRUSTED_PROXIES` (Fastify `trustProxy`, `/0` refused); `request.ip` in the audit and the
      request log; a per-client limit of 10 a minute on the public sign-in routes;
    - the App's installations, deliveries, redelivery, and hook config on the pinned client;
    - `GithubSetup`: installation selection, the self-test, the `front` proof, the receiver;
    - the owner routes and `POST /api/webhooks/github` (raw JSON, 25 MB);
    - `/readyz` reports `tls_front` or `tls_front_unverified` with a reason;
    - the two steps on `/` for the owner.
  - **`deploy`:** `TRUSTED_PROXIES` on `app`; `compose.front.yaml` and `Caddyfile.front`.
- **The exit so far:**
  - integration tests through the real `app` role with a fake GitHub: installation listing and
    selection (CSRF, unknown, another App's, suspended, repeat, a second refused), the receiver
    (415, unsigned, a changed body, another `Host`, counted once), the self-test (no deliveries,
    redelivery of the newest, counted again), the audit IP behind a forged `X-Forwarded-For`, the
    per-client limit, and the `front` proof (`no_verified_delivery` → `proof_pending` →
    `insecure_ssl` → `tls_front` after the recheck interval);
  - store tests, including four concurrent first deliveries counting once;
  - the smoke test: a forged `X-Forwarded-For` through Caddy is not the logged address, the
    receiver refuses before the App, and a third phase runs the `front` variant.

  **Not yet:** a real delivery from github.com, and the real tunnel (the owner's VPS, M1.2).
- **Found on the way:**
  - GitHub has no `PATCH /app` (ADR-0039 above);
  - Fastify's built-in `text/plain` parser took a non-JSON webhook body, which then failed the
    signature (401) instead of the media type (415). The route now refuses anything but raw JSON.
- **Carried forward:**
  - **1-16d (written 2026-12-06, below):** the origin move (ADR-0039).
  - **WP 1-17:** `doctor` re-checks `insecure_ssl` (ADR-0036 §4).
  - **WP 1-23:** full ingest replaces the minimal receiver (dedup, age check, persist and enqueue).
  - **Later:** "change installation" (a recovery path), the reachability checklist after N
    minutes.

**Progress (2026-12-06): WP 1-16c is merged (PR #24, merge `0a9f43f`); WP 1-16d is written.**
- **Owner decisions (2026-12-06):**
  - re-authentication is a fresh GitHub OAuth round trip (the other options were a loopback-only
    move and a session-age check);
  - 1-16d is one pull request.

  The 5-minute window of a re-authentication is the implementer's default, open to the owner
  (recorded in first-run-setup Stage 1.5 step 6).
- **Built (1-16d):**
  - **`store`:** migration 0011 (`user_sessions.reauthenticated_at`; the `reauth` intent with
    `session_id`); `stampReauth`; `moveOrigin` (the cap counted from the audit, the origin
    compare-and-set, and every session ended, in one transaction under the instance lock);
    `auditHookUrl`; `readPendingOriginMove` (derived from the audit: a move with no sign-in after
    it). The origin write moved into `writeOriginIn` so the move can wrap it.
  - **`domain`:** `originMoveCap`, `reauthIsFresh`, and the URL builders (`webhookUrl`,
    `callbackUrl`, `appSettingsUrl`: the user's or the organization's settings page).
  - **`contracts`:** `OriginMoveRequestSchema`.
  - **`apps/server`:**
    - `AuthService.startReauth` and `requireFreshOwner`; the sign-in callback uses a `reauth`
      intent as a third purpose, and refuses it unless the request carries the cookie of the session
      that asked (`reauth_session_mismatch`);
    - `OriginMover` (webhook first, then the transaction; a failed transaction restores the
      webhook URL; moves run one at a time in the process);
    - `PATCH` in the GitHub transport and `setHookUrl` (the URL alone, read back);
    - `requirePublicName`, the Stage 1.5 DNS refusals shared with `SetupService`, and `appJwt`,
      shared with `GithubSetup`;
    - `POST /api/auth/reauth`, `POST /api/setup/origin/move`, `origin_move` in
      `GET /setup/api/state`, and the origin section and the confirmation page on `/`.
- **The exit so far:**
  - unit tests, including a property test that the cap's `retryAt` is exact;
  - `store` integration tests (the transaction, the cap, a stale version, two concurrent moves, the
    pending state, and the audit);
  - `app`-role integration tests with a fake GitHub: no session, CSRF, and no re-auth refused; a
    second GitHub account cannot confirm the owner; a stale stamp refused; the move (URL alone sent,
    sessions ended, old host 421, the loopback state, sign-in on the new origin, `ready` waiting
    for a delivery on the new host); a refused or unapplied webhook update stores nothing; the
    restore after a conflict and `hook_out_of_sync` when the restore fails; `dns_private`; the
    fourth move refused; a re-authentication link followed by the owner in another browser, with no
    cookie, or with a junk cookie stamps nothing;
  - the smoke test: the two owner routes refuse a request with no session through Caddy, and the
    setup state carries `origin_move: null`.

  **Not yet:** the real round trip with github.com (the webhook update, the paste, the sign-in on a
  new origin). CI on PR #25 passed all five jobs, the smoke test's new checks included.
- **Found on the way:** the sign-in callback tried two intent purposes in a fixed `if`; it is now a
  loop over three. Every `consumeSetupIntent` result gained `sessionId`.
- **Carried forward:**
  - **WP 1-17:** `doctor` re-checks `insecure_ssl` (ADR-0036 §4) and can report `origin_move` still
    pending;
  - **WP 1-41:** the paste step and the move form in the setup UI;
  - **Later:** changing only the TLS mode, a retention job for `reauth` intents with the other
    setup intents, and re-auth for credential changes (M1.3).

**Progress (2026-12-06): WP 1-16d is merged (PR #25, merge `afd95dd`); WP 1-17 is two PRs (owner),
and 1-17a is written.**
- **Owner decisions (2026-12-06):**
  - **a bash wrapper on the host, and the checks that need the database, the key, or GitHub from
    inside the stack in the image** (`main.js doctor`), because Postgres is not published and the
    image is distroless, so a host script cannot open the key probe or call GitHub with the App JWT;
  - two PRs: 1-17a, the host script; 1-17b, `main.js doctor` and its seeded-fault tests;
  - the command is `init`, as the spec and ADR-0020 say; the plan row's `install` was read as
    `init`.
- **Built (1-17a):** `deploy/jury-forge`, one portable bash script (Linux and macOS):
  - `init [--freeze-origin <host>]`: replaces `init-secrets.sh` (deleted). It writes `.env` for the
    person who ran `sudo`, and the three secret files with their container owners. `--origin-hint`
    is not built: the server has no hint to read;
  - `setup token`: runs the image's rotation inside `app`;
  - `setup domain <host> [--front]`: the loopback `POST /setup/api/origin`, with the token read
    from the terminal or stdin and sent in the body, never an argument;
  - `doctor`: the host-visible checks of `operations.md` §7, each with a remedy, exit 1 on any
    failure.
- **The exit so far:**
  - 40 tests (`scripts/jury-forge-cli.test.ts`) run the real script under bash with `docker`,
    `curl`, `id`, and `chown` stubbed: `init` (modes, owners, no values printed, no overwrite, no
    non-root, each bad `--freeze-origin`), `setup domain` (body, `--front`, refusal, bad token or
    host, listener down, token in no argument), and 14 seeded `doctor` faults (Docker absent or old,
    Compose v1, group-readable, sample, and short master keys, a missing secret, no secrets,
    `PUBLIC_URL` not HTTPS or with a port, a stopped service, the setup listener down, GitHub
    unreachable), plus warnings for a pending certificate, clock skew, and an unconfirmed origin
    move;
  - the smoke test now runs `jury-forge init` (and its refusal to overwrite) and `jury-forge doctor`
    on the healthy stack.

  **Not yet:** the in-image checks (1-17b). CI on PR #26 passed all five jobs, the smoke test's new
  lines included.
- **Carried forward:**
  - **1-17b (written 2026-12-06, below):** `main.js doctor`. `setup disable` and
    `create-admin --recover` are still not built.
  - **Later:** `jury-forge verify`, `upgrade`, `backup`/`restore`, and `doctor --bundle` (WP 4-xx);
    rootless and user-namespace Docker in `init`.

**Progress (2026-12-06): WP 1-17a is merged (PR #26, merge `784bec2`); WP 1-17b is written.**
- **Built (1-17b):**
  - **`store`:** `readQueueStatus` (worker pools from `worker_heartbeats`; jobs overdue, failed, and
    held, from graphile-worker's tables) and `readSetupStartedAt` (read-only).
  - **`apps/server`:** `main.js doctor` (`doctor.ts`): small checks that return `ok`, `warn`, or
    `FAIL` with a `fix:` line, in the host script's layout, and exit 1 on any failure. Checks:
    - the environment, `TRUSTED_PROXIES`, the database, migrations, and queue schema;
    - the master key probe (`encryption_key_mismatch` names both key ids);
    - worker pools, queue lag, and failed jobs;
    - the origin, its DNS, its TLS state, and an unconfirmed origin move;
    - GitHub as the stack reaches it: `github.com`, the App JWT call, the webhook's `insecure_ssl`
      and URL (ADR-0036 §4), the installation, and a signed delivery on the origin;
    - setup left incomplete for 7 days.
  - **`deploy/jury-forge doctor`** runs it in `app` and prints both, counted in one exit code.
- **The exit:** `doctor.int.test.ts` seeds each fault below against PostgreSQL, a booted `app`, and the
  fake GitHub. On the healthy stack there is no warning or failure; then each of these is named
  with its remedy: invalid environment (a variable named, the key never printed), a key file with
  loose permissions, `TRUSTED_PROXIES` unset, a wrong master key, a frozen origin with no DNS record,
  a private address, or a resolver error, a pending certificate, `insecure_ssl` on, a webhook URL
  that is not the origin's, a suspended or missing installation, refused App credentials, GitHub
  unreachable, setup stale for 8 days, PostgreSQL unreachable (no password printed), a missing
  migration, no worker and a silent worker, a silent pool beside a live one, an overdue job, a
  permanently failed job, and an origin move whose callback is unconfirmed (with the stale webhook
  URL). The host script's tests cover its side (the in-image lines printed and counted, a silent or
  crashing in-image doctor, no in-image run when the stack is down). The smoke test runs the
  in-image doctor with another master key and expects exit 1 and the remedy.

  CI on PR #27 passed all five jobs, the smoke test's new lines included.
- **Not built, by design:** the org IP allowlist and SAML checks (they need an org member's token),
  the `ask` refusals (logged only), and provider reachability (M1.3).
- **Carried forward:** provider checks with M1.3 (`local` provider addresses, ADR-0030); `doctor
  --bundle` (WP 4-xx).

### M1.3 — Providers and egress

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-18 | Egress module | M | `undici` dispatcher: allowlist, DNS re-check, private-range block, redirect re-check, size and time caps, `HTTPS_PROXY` | SSRF corpus passes |
| 1-19 | Provider onboarding | M | Add/verify key (write-only, encrypted, origin-bound), `/models` discovery, catalog + registry enrichment, refresh, deprecation | No free-text model; an invalid key stores nothing |
| 1-19a | Capability probe | M | Auth check by authenticated call; structured-output modes on synthetic fixtures; budget + estimate; `model_probes`; re-probe triggers; binding gate (ADR-0029) | A model with no passing mode cannot be bound; a bad key fails even where `/models` is public |
| 1-20 | Gateway `complete()` | M | `ai` SDK inside; zod → structured output in the probe-chosen mode; one repair attempt (prompt mode only); `finish=length` fails; per-provider token bucket; hard caps; redacted I/O persisted | Contract tests per provider kind with recorded fixtures |
| 1-21 | Stub provider ∥ | S | Deterministic scripted provider in `testkit`; `pnpm dev:stub` | The full pipeline runs offline |
| 1-22 | Secret redaction | M | gitleaks-derived ruleset, entropy check, placeholders, per-rule tests, counts recorded | Redaction corpus passes; no secret reaches the gateway |

**Progress (2026-12-07): the MVP is ready for verification.** The owner marked the build complete; the guided install (WP 1-46) and the G1 review (WP 1-48) are next, both the owner's. G1 is not passed yet.

**Progress (2026-12-07): WP 1-47 is written** (WP 1-45 merged in PR #58). **The MVP is built.**
- **Written:** `docs/operators/` (overview, install and upgrade and backup, first run, everyday use, troubleshooting, the `doctor` reference, security notes), from the code as it is, marked v0, with each step a real run must confirm marked.
- **The exit:** "docs reviewed against the real run": reviewed against the code and the CI-exercised install path; the real run is WP 1-46, the owner's. **Recorded (Q-081).**
- **Remaining, both the owner's:** WP 1-46 (the clean-machine install test) and WP 1-48 (the G1 review and sign-off).

**Progress (2026-12-07): WP 1-45 is written** (WP 1-44 merged in PR #57).
- **Built:** the fault table: duplicate, crash (after each of six steps and in the model call), publish-then-fail, cancel, superseded generation, exhausted retries, lost webhook, each through the real stack and each ending in one checked state.
- **The exit:** "all pass". **Found and fixed two real bugs** on the way (a check left in progress after a push; two concurrent admissions of one delivery). **Recorded (Q-080):** cancel by label removal, ending early on close or merge, and archiving a session are not built.
- **Carried forward:** WP 1-47 (operator docs, which I can write), and the owner's 1-46 and 1-48.

**Progress (2026-12-07): WP 1-44 is written** (WP 1-43 merged in PR #56).
- **Built:** the eval harness: 25 labelled fixtures (bugs, clean, hallucinations, adversarial, coverage, memory) through the real pipeline steps on a scripted model, with the fixtures' expectations, invariants on everything published, an exact gate, and two known limits shown and scored.
- **The exit:** a required check on every PR: it is part of `pnpm check`. **Recorded (Q-079):** the model is scripted (the pipeline around it is real), the gate is exact, and a real model's quality is measured after v1.
- **Carried forward:** WP 1-45 (fault injection), and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-43 is written** (WP 1-42 merged in PR #55).
- **Built:** the built-in reviewer and its model and instructions (versioned, audited), retention as a setting, "Try on a PR" (a dry run that posts nothing), and the pages for them, with the capability check and the Setup step.
- **The exit:** "audited changes": every change to the reviewer and to settings is audited; a dry run is shown to post and record nothing. **Closes a gap:** nothing created the reviewer or bound it to a repository before. **Recorded (Q-078):** one reviewer, a repository nobody bound uses it,
  and only retention is editable (caps and budgets are fixed, shown, not settings).
- **Carried forward:** WP 1-44 (the eval harness), 1-45 (fault injection), and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-42 is written** (WP 1-41 merged in PR #54).
- **Built:** the sessions read API and the Sessions inbox and detail pages, with the one-click verdicts from WP 1-38 on each finding.
- **The exit:** "matches the v1-ui spec subset": the subset the MVP has data for (Q-077). The jury and receipt panels, appeals, and the page's own actions are not built; replying and resolving stay on GitHub.
- **Carried forward:** WP 1-43 (settings and the reviewer), 1-44 to 1-45, and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-41 is written** (WP 1-40 merged in PR #53).
- **Built:** the Providers and Setup pages in the app, and sign-in landing on `/app/`.
- **The exit, as far as it can be shown here:** everything after the claim is UI-only and browser-tested; the clean-machine run is the owner's (WP 1-46). **Recorded (Q-076):** the steps before the claim stay on the server-rendered
  `/setup` pages (loopback, token-guarded, no JavaScript), and there is no reviewer step until WP 1-43.
- **Carried forward:** WP 1-42 (sessions; needs read endpoints first), 1-43 (settings and the reviewer), 1-44 to 1-45, and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-40 is written** (WP 1-39 merged in PR #52).
- **Built:** the UI shell and what serves it: `apps/web` (tokens, layout, auth guard, error taxonomy, command palette, the four states), the static handler under a strict CSP, the CSRF token in the session
  response, the image's `web/`, and a CI job for the browser tests.
- **The exit:** a Playwright smoke and an axe run, clean in both themes and at 320 px, with no console error or CSP violation. **Deviations recorded (Q-075):** native `<dialog>` instead of Radix (CSP), and axe-core as a
  dev-only MPL-2.0 licence exception.
- **Carried forward:** WP 1-41 (setup and providers pages), 1-42 (sessions), 1-43 (settings and the reviewer), 1-44 to 1-45, and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-39 is written** (WP 1-38 merged in PR #51).
- **Built:** push handling, basic: the session moves to a new generation on a new head (idempotent, audited), the turns of older generations are stopped, the old head's Check Run is completed as cancelled.
- **The exit:** a stale turn never publishes, shown end to end with a model call held open across a push. **Deviation recorded (Q-074):** findings are not marked `needs_recheck`; ADR-0024 §5 replaced that with
  re-anchoring (WP 2-08), so the MVP changes no finding on a push.
- **Carried forward:** WP 1-40 to 1-43 (the UI), 1-44 (the eval harness), 1-45 (fault injection), and the owner's 1-46 to 1-48.

**Progress (2026-12-07): WP 1-38 is written** (WP 1-37 merged in PR #50).
- **Built:** the feedback API (`POST` and `GET /api/v1/findings/:id/feedback`), the store's one-verdict-a-person rule, audit with before and after.
- **The exit:** a verdict is recorded and visible (listed) and audited; `wrong` suppresses the finding on that pull request and a later verdict lifts it. The timeline view itself is in the UI work packages.
- **Carried forward:** WP 1-39 moves the generation on a push; WP 1-40 to 1-43 put the buttons and the timeline on the page.

**Progress (2026-12-07): WP 1-37 is written** (WP 1-36 merged in PR #49).
- **Built:** `suggest` resolution (a concession asks a person to resolve) and the sync of `isResolved` into findings at each turn and on `cron:thread-sync`, marker-trusted only on the App's own first comment.
- **The exit:** a native GitHub resolve updates the finding (and an unresolve reopens it), audited, idempotent, and never over a dismissal.
- **Carried forward:** WP 1-38 records feedback on a finding; WP 1-39 moves the generation on a push.

**Progress (2026-12-07): WP 1-36 is written** (WP 1-35 merged in PR #48).
- **Built:** the reply turn: prompt, schema, the two steps, the trigger (versions, addressing, safety core, budgets, the window, the one hand-off), the job's second chain, the store's thread and turn helpers.
- **The exit:** reply to second response, end to end against the fake GitHub, idempotent on a retry and bounded by the budgets.
- **Carried forward:** WP 1-37 turns the reply's stance into a proposed resolution and syncs `isResolved`; WP 1-38 records feedback on a finding; WP 1-39 moves the generation on a push.

**Progress (2026-12-07): WP 1-35 is written** (WP 1-34 merged in PR #47, which completed M1.5).
- **Built:** comment versions: the intent carries text and edits, the store keeps each body as a version, the answer rule, and the worker keeps every comment on a reviewed pull request.
- **The exit:** an edit after the read creates a new version, and the version a turn read is kept as it was.
- **Carried forward:** WP 1-36 reads `decideForVersion` and calls `markVersionAnswered`; it creates the thread rows for a person's own inline comments.

**Progress (2026-12-07): WP 1-34 is written, which completes M1.5** (WP 1-33 merged in PR #46).
- **Built:** the review's text and volume rules, the `publish` step, the recorder, and the `turn.run` job that runs all six steps.
- **The exit:** a review request runs end to end against the fake GitHub and is idempotent on a retry; **a real review on a test repository is the owner's to run** (Q-058).
- **Carried forward:** WP 1-35 to 1-39 read the hidden marker in each comment and the recorded `session_findings`; WP 1-44 is the labelled eval; WP 1-45 uses the `afterStep` hook.

**Progress (2026-12-07): WP 1-33 is written** (WP 1-32 merged in PR #45).
- **Built:** the grounding rules, the fingerprint, the merge, and the `ground` step with its suppression lookup.
- **The exit:** property tests: fingerprints are stable under whitespace changes; evidence not in the diff is never grounded.
- **Carried forward:** WP 1-34 publishes `ground.grounded`, lists `ground.suppressed` in the receipt, writes `session_findings` and `coverage_manifests`, and
  registers and enqueues the turn's job.

**Progress (2026-12-07): WP 1-32 is written** (WP 1-31 merged in PR #44).
- **Built:** the juror's strict output schema and the `juror` step.
- **The exit:** the stub path passes through the real gateway (a scripted provider); "a real PR gets findings" is not verified (no provider key here).
- **Carried forward:** WP 1-33 reads `juror.findings` and grounds them; WP 1-34 runs the steps as a job and publishes; WP 1-44 is the labelled eval.

**Progress (2026-12-07): WP 1-31 is written** (WP 1-30 merged in PR #43).
- **Built:** the prompt builder, the prompt files, the data blocks with nonce escaping, the `prompt` step, and the worker's prompt check.
- **The exit:** injection corpus v0 does not change the trusted text (containment proved for sixteen payloads in six places).
- **Carried forward:** WP 1-32 calls `assemblePrompt` and checks the recorded hash; the eval harness (WP 1-44) measures obedience; WP 2-31 widens the
  corpus to replies, edited comments, linked issues, SARIF, and packs.

**Progress (2026-12-07): WP 1-30 is written** (WP 1-29 merged in PR #42).
- **Built:** the diff splitter, the planner, the coverage wording, and the `plan` step.
- **The exit:** the large-PR corpus: every changed file is in the manifest once; partial coverage is said in the first line and is never a
  clean result; the plan is deterministic.
- **Carried forward:** WP 1-31 reads `plan.order` and the stored diff's patches for the prompt; WP 1-34 uses `cleanWording` and `coverage_line`
  in the review's first line and the Check Run title, and writes `coverage_manifests`; WP 1-32 must not run the juror when `plan.reviewable`
  is false.

**Progress (2026-12-06): WP 1-29 is written** (WP 1-28 and 1-28a merged in PR #41).
- **Built:** the `fetch` step, the instruction-file and config rules, and the forge's directory listing.
- **The exit:** a pull request that changes the instruction files is flagged; edits at the head are ignored (the rules are read from the base commit
  only, proven by the requests made).
- **Carried forward:** WP 1-30 reads `diff` (stored, `too_large`, or `over_cap`) and `pr.changed_files`; WP 1-31 builds the prompt from
  `instructions.files` (trust-labelled) and matches `applyTo` per hunk; WP 1-34 enqueues the turn and drives the Check Run's later phases.

**Progress (2026-12-06): WP 1-28 and 1-28a are written** (WP 1-27 merged in PR #40).
- **Built:** the reconciler, the stuck-turn sweep, the daily catalogue refresh, and retention (`apps/server`), their store
  queries, and the forge's label listing; the worker registers them.
- **The exit:** a dropped delivery is recovered; a seeded stuck turn is failed and its Check Run completed; a model removed from
  a fixture list disables its reviewer; an expired artefact is deleted.
- **Carried forward:** WP 1-29 gives the routed turn its job; the settings page (WP 1-43) owns the stuck threshold and the
  retention period; the PR-checkbox trigger is v1 (WP 2-32).

**Progress (2026-12-06): WP 1-27 is written** (WP 1-26a merged in PR #39).
- **Built:** the phase texts (`domain`); `check_runs` and the claim (`store`); the reporter, `startReview`, and the
  forge lookups for a check by our id and a comment by marker (`apps/server`, `forge`, `testkit`).
- **The exit:** one Check Run for each (session, head SHA) from `queued` to `completed`; a trigger updates it; a
  retry or a dead worker makes no second; the fallbacks are `action_required` with the remedy.
- **Carried forward:** WP 1-28a's stuck-turn sweep and the pipeline steps (1-29 to 1-34) call `reporter.report`
  for the later phases; the routed turn is enqueued with the first step (WP 1-29); WP 1-39 cancels a check.

**Progress (2026-12-06): WP 1-26a is written** (WP 1-26 merged in PR #38).
- **Built:** the router (`domain`); the router's facts, the budget check, and `setBinding` (`store`); `admitReview`
  and the worker's `onAdmitted` (`apps/server`).
- **The exit:** no binding gives the `needs_human_reason` fallback and no turn; an unavailable required reviewer
  gives no review; the turn's snapshot (or the audit row of a fallback) shows why.
- **Carried forward:** WP 1-27 enqueues the routed turn and posts `action_required` for the fallbacks; WP 1-41 and
  1-43 seed the built-in reviewer and bind it from the setup and settings pages.

**Progress (2026-12-06): WP 1-26 is written** (WP 1-25 merged in PR #37).
- **Built:** the trigger rules and budgets (`domain`); the permission lookup (`forge`); migration 0015 and the
  budget counts (`store`); the evaluator and the worker's listener (`apps/server`).
- **The exit:** the abuse corpus passes (non-collaborator, bot, self, and fork start no turn), with an audit row
  for each refusal.
- **Carried forward:** WP 1-26a turns `onAdmitted` into a session and a turn; WP 1-36 calls `evaluateReply` with
  the thread and mention check, records a budget stop with `recordBudgetStop`, and posts the hand-off message.

**Progress (2026-12-06): WP 1-25 is written** (WP 1-24 merged in PR #36).
- **Built:** the durable write gate (migration 0014, `store`); `writeBackoffSeconds` (`domain`); the paced
  adapter and `publishReviewOnce` (`forge`); the `publish.github` job around a pipeline-supplied step
  (`apps/server`).
- **The exit:** publish, crash, retry gives one review; jobs for an installation run in order a second
  apart; a limit puts a job back for the time given.
- **Carried forward:** WP 1-27 and 1-31 use `createPacedForge` and `publishReviewOnce`; WP 1-31 registers
  `publish.github` in the worker with its publish step; WP 1-28 reads the gate in `doctor` if useful.

**Progress (2026-12-06): WP 1-24 is written** (WP 1-23 merged in PR #35).
- **Built:** the `ForgeAdapter` port; the GitHub implementation, tokens, and error mapping
  (`packages/forge`); the instance's adapter (`apps/server`); the fake GitHub API (`testkit`).
- **The exit:** the contract suite passes against the fake. **Spike S-D** (live thread resolve and reaction
  limits) is not run: it needs the owner's App (Q-058).
- **Carried forward:** WP 1-25 uses `findReviewByExternalId` for idempotent publishing; WP 1-27 the check
  calls; WP 1-29 the diff and `getFile` at the base SHA; WP 1-37 the thread calls.

**Progress (2026-12-06): WP 1-23 is written** (WP 1-21 and 1-22 merged in PR #34).
- **Built:** the event-to-intent mapper and replay window (`domain`); delivery rows, payload artefacts,
  and installation and repository upkeep (`store`, migration 0013); the request path and the
  `webhook.ingest` job (`apps/server`); GitHub payload fixtures (`testkit`).
- **The exit:** fixture replay passes; a duplicate delivery gives one job (twelve simultaneous copies, one
  wins); 202 under 300 ms at p99.
- **Carried forward:** WP 1-26 and 1-31 give the intent hook its listener; WP 1-28 recovers a delivery
  dropped during downtime.

**Progress (2026-12-06): WP 1-21 and 1-22 are written** (WP 1-20 merged in PR #33).
- **Built:** the redaction ruleset and `redactSecrets`; `complete()`'s `scrub` hook and the instance
  gateway's use of it; and the stub provider with `pnpm dev:stub`.
- **The exits:** the redaction corpus passes and no secret reaches the gateway's request; a whole probe and
  `complete()` run against the stub on both routes in every mode (the pipeline runs offline).
- **Carried forward:** the eval harness (WP 1-44) and the fault-injection tests (WP 1-45) use the stub.

**Progress (2026-12-06): WP 1-20 is written** (WP 1-19a-2 merged in PR #32).
- **Built:** `domain` `model-caps.ts`; `gateway` `structured.ts` (the shared SDK call) and `complete/`
  (`complete()`, `ProviderLimiter`, `captureFetch`, `ModelCallError`); the `ModelGateway` port in
  `contracts`; provider answers in `testkit`; and `apps/server` `model-gateway.ts` (resolution through the
  probe gate, artefacts, `StepFailure`).
- **The exit:** contract tests for every provider kind and mode pass (answers written from the API
  references, not live).
- **Carried forward:** WP 1-22 supplies the `redact` hook; WP 1-32 is the first step to call the gateway;
  Q-055 holds the numeric defaults.

**Progress (2026-12-06): WP 1-19a-2 is written** (WP 1-19a-1 merged in PR #31).
- **Built (1-19a-2):** `store` `probes.ts` (start, finish, sweep, reads, and the binding gate
  `checkBindable`); the `provider.probe` job in the `worker`; `ProbeService` and the probe routes; the
  shared `provider-access.ts`; and, at the owner's request, `CLAUDE.md`, `.claude/` wrappers over the
  shared agents and skills, the `work-package` skill, and a test that keeps them in step.
- **Carried forward:** WP 1-26a and 1-43 call `checkBindable` when a reviewer is bound; M1.5 adds the
  re-probe after 3 consecutive structured-output failures; WP 1-41 shows the gate in the model list;
  WP 1-20 uses the chosen mode.

**Progress (2026-12-06): WP 1-19a-1 is written** (WP 1-19-2 merged in PR #30). WP 1-19a is two pull
requests (owner, 2026-12-06): the engine (1-19a-1), then the store, routes, and gate (1-19a-2).
- **Built (1-19a-1):** `domain` `probe.ts` (the judgement and the mode choice); `gateway/src/probe/`
  (schema, three synthetic cases, an egress-backed `fetch`, the SDK model builders, one run in one mode,
  the runner with the budget, fail-fast, and the estimate); the `ai` 7.1.1 dependencies; and the
  Dockerfile's removal of `typescript` (the image is 221.0 MB).
- **Carried to 1-19a-2:** `model_probes` writes and a `running` row; the routes and the estimate;
  audit and the rate limit; the re-probe triggers; the binding gate. Q-054 holds the probe's numeric
  defaults for the owner.
- **Carried to 1-20:** `complete()` builds on `probeModel`, `egressFetch`, and the chosen mode.

**Progress (2026-12-06): WP 1-19-2 is written** (WP 1-19-1 merged in PR #29).
- **Built (1-19-2):** the add and change schemas (`contracts`); rename, status, key replacement, soft
  delete, verification, and the refusal audit (`store`); `ProviderService` and `/api/v1/providers`
  (`apps/server`): owner only, fresh re-authentication for add, key replacement, and delete, one egress
  per call, a `local` host resolved, judged, and pinned, a rate limit of 10 a minute, and an audit row
  for every action; and `doctor`'s provider checks (carried from 1-18).
- **Not built:** the admin price route (needs the owner's approval), the probe routes (1-19a), the UI.
- **Carried forward:** WP 1-19a reuses `verifyKey`'s request shape; WP 1-28a calls `refreshCatalog` and
  `recordRefreshFailure` unchanged; WP 1-41 builds the providers page over this API.

**Progress (2026-12-06): WP 1-19-1 is written.** WP 1-19 is two pull requests (owner, 2026-12-06):
1-19-1, the catalog core, and 1-19-2, the service and API.
- **Built (1-19-1):**
  - migration 0012 and the regenerated types;
  - `domain`: provider kinds, base URLs, exact price conversion, catalog freshness;
  - `gateway/src/providers/`: the per-kind `/models` parsers, `fetchCatalog`, `verifyKey`, the safe
    error taxonomy, and the registry (a TypeScript module, so the build carries it);
  - `store`: `createProvider`, `refreshCatalog`, `recordRefreshFailure`, and the reads.
- **Decisions:** 1-19 does the authenticated completion itself where `/models` is public, so 1-19a only
  reuses it; the registry has four verified Claude entries and no prices; the API shows the spec's
  words and the store keeps its own.
- **Carried to 1-19-2:** the API and service; `InstanceSelf` for `pinLocalOrigin` (the app, setup, and
  metrics ports, this host's addresses, and the database host); re-authentication on every add, rotate,
  and delete; the rate limit; rotation, disable, and soft delete; the admin price route (needs the
  owner's approval); `doctor`'s `local` providers. Q-053 holds three defaults open to the owner.
- **Reused by later work:** the refresh function is the one the WP 1-28a catalog cron calls; the key
  check's request shape is the capability probe's auth step (1-19a).

**Progress (2026-12-06): WP 1-18 is merged (PR #28, merge `c499410`).**
- **Built (`packages/gateway/src/egress/`):**
  - `address.ts`: the class of an address, with the metadata endpoints named and IPv4-in-IPv6 refused
    in any spelling;
  - `policy.ts`: hosted and local rules (ADR-0030), `checkAddresses`, and `pinLocalOrigin` (it refuses
    the instance itself);
  - `guarded-lookup.ts`: the DNS rule at connect time, so the address checked is the address used;
  - `request.ts`: `createEgress().request`: the allowlist by exact origin, HTTPS (plain HTTP only to a
    `local` rule on loopback or private), no credentials in a URL, no redirect by default (hops are
    re-validated when asked for; never from a `local` rule; credentials dropped across origins), 10 s
    and 1 MiB by default, and a proxy path that judges the addresses first.
  - The GitHub client and `dns-check.ts` now use it. The `gateway` package is built into the image
    (`tsconfig.build.json`, `publishConfig`).
- **The exit:** the SSRF corpus passes: 165 tests in `gateway` (address classes with properties,
  the allowlist and URL tricks, hosted and local address rules, ADR-0030's list, live loopback servers
  for size and time caps and refused connections, `MockAgent` for redirects, and the lookup for
  rebinding).
  CI on PR #28 passed all five jobs: the image builds with the new package and passes its size gate.
- **Changed:** `NO_PROXY` is no longer read (technical-approach §3.11 names `HTTPS_PROXY` only).
- **Carried forward:**
  - **WP 1-19:** provider onboarding uses `pinLocalOrigin` and the key-to-origin binding, and saves a
    `local` rule only for the owner, after re-authentication, with the addresses audited;
  - **WP 1-17 follow-up:** `doctor` reports each `local` provider's pinned addresses and plain HTTP
    (ADR-0030), with the providers;
  - TLS to a `local` HTTPS server with a private CA is not handled (undici verifies against the system
    store); no setting yet.

### M1.4 — Webhooks and safety core

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-23 | Webhook ingest | M | Raw-body HMAC, age check, `webhook_deliveries` dedup, event → intent mapping, persist + enqueue in one txn, 202 in < 300 ms p99 | Fixture replay tests; duplicate delivery → one job |
| 1-24 | Forge adapter | L | `ForgeAdapter` port; GitHub implementation (installation tokens, diff, contents at SHA, checks, reviews, comments, thread GraphQL); **spike S-D**; contract suite | The adapter passes the contract suite against fixtures |
| 1-25 | Write queue | S | `publish.github` per-installation queue, ≤ 1 mutation/s, `Retry-After`, secondary-limit backoff, `external_id` idempotency | Publish-then-crash test: no duplicate review |
| 1-26 | ADR-0024 safety core | M | Trigger authz (`author_association`), self-detection by App ID, bot/fork skip, per-thread/session/user turn budgets, hand-off message | Abuse corpus: non-collaborator, bot, self, and fork start no turn |
| 1-26a | Router, bindings, and fallback | M | `reviewer_repo_bindings` for the one built-in reviewer (`required`/`default`; ADR-0013, ADR-0016); the router steps of `agentic-review-sessions` §6 (MVP subset: binding, availability, budget); the reason each reviewer ran or was skipped recorded in the timeline; no runnable reviewer → the configuration or required-unavailable fallback, never a clean review (`review-progress-and-completion` §1 and §5) | No binding → `action_required` fallback and no turn; an unavailable required reviewer → no review; the timeline shows why |
| 1-27 | Check Run lifecycle | S | `queued → in_progress → completed`, actions (`review`), failure reasons, placeholder comment option | Matches the review-progress spec |
| 1-28 | Reconciler cron ∥ | S | Every 10 min: open PRs with a pending `jury:pr-review` label, enqueue what was missed. Built in the MVP ahead of its v1 capability row; the PR-checkbox trigger is v1 (WP 2-32) | A delivery dropped during downtime is recovered |
| 1-28a | MVP maintenance crons ∥ | S | The MVP cron jobs of technical-approach §3.3 not covered elsewhere: **stuck-turn sweep** (every 5 min; a turn `running` > 20 min, configurable, fails as `stuck` and its Check Run completes under the RP-03 failure rules), **catalog refresh** (daily, staggered per provider; a removed model marks its reviewer `configuration_error` and never switches a binding), and **retention** (daily; deletes expired `artefacts`) | A seeded stuck turn is failed and its Check Run completed; a model removed from a fixture `/models` disables its reviewer; an expired artefact is deleted |

### M1.5 — First review

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-29 | Fetch and instructions | M | Diff at head; base-SHA instruction files (S11 set, capped, trust-labelled); base-SHA `.jury-forge.yml` parse and validate | A PR that changes the instruction files is flagged; head edits are ignored |
| 1-30 | Plan: fitting + coverage | M | Exclusion list, language priority, additions before deletions, token-aware fitting, coverage manifest, first-line partial note | Large-PR corpus: nothing silently dropped |
| 1-31 | Prompt builder | M | Prompt files (approach §16), fixed cache-friendly order, nonce-delimited untrusted blocks, hash recording | Injection corpus v0 does not change the output |
| 1-32 | Juror step (1 reviewer) | M | Built-in Correctness juror; output schema; per-turn caps | Stub eval passes; a real PR gets findings |
| 1-33 | Ground + fingerprint | M | File/line/quote checks at the SHA; `anchor_hash`; fingerprint (ADR-0024 §4); recurrence suppression on the same PR | Property tests: fingerprints stable under whitespace changes |
| 1-34 | Publish | M | Single review + inline comments within forge limits, compact provenance, coverage line, Check Run completion | A real review on a test repo; idempotent on retry |

### M1.6 — Conversation

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-35 | Message versions | S | Store comment versions; a turn answers the version it read | An edit after the read creates a new version |
| 1-36 | Reply turn | M | Debounced reply → answer from the originating juror; prior agent output labelled advisory; loop budgets | Reply → second response demo |
| 1-37 | `suggest` resolution + sync | M | Proposed-resolution text; GraphQL `isResolved` sync on each turn and in the reconciler; a reply reopens | A native GitHub resolve updates the finding |
| 1-38 | Feedback | S | One-click valid / wrong / fixed / duplicate (UI + API), audited | Recorded and visible in the timeline |
| 1-39 | Push handling (basic) | S | `synchronize` → generation++, cancel stale jobs, findings `needs_recheck` (the full re-anchor comes in v1) | A stale turn never publishes |

### M1.7 — UI

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-40 | UI shell | M | Vite + React + TanStack, design tokens, layout, auth guard, error taxonomy mapping, command palette | Playwright smoke + axe clean |
| 1-41 | Setup and providers pages | M | Setup wizard (origin → App → claim → provider → reviewer), provider catalog | Clean-VM run is UI-only |
| 1-42 | Sessions list and detail | M | Inbox; detail timeline (trigger, steps, findings, replies, resolution), coverage panel, cost strip | Matches the v1-ui spec subset |
| 1-43 | Settings and reviewer | S | Caps, retention, the one reviewer's model and instructions, "Try on a PR" (no publish) | Audited changes |

### M1.8 — G1 hardening

| WP | Title | Size | Contents | Done when |
| -- | ----- | ---- | -------- | --------- |
| 1-44 | Eval harness v0 | M | ≈ 20 labelled fixture PRs (bugs, clean, adversarial) on the stub model in CI; regression blocking | Required check on every PR |
| 1-45 | Fault injection | S | Duplicate, crash, publish-then-fail, cancel, superseded generation | All pass |
| 1-46 | Clean-machine install test | S | Scripted VM run; timings recorded (median target ≤ 15 min) | Install log in evidence |
| 1-47 | Operator docs v0 | S | Install, setup, troubleshooting, security notes, `doctor` output reference | Docs reviewed against the real run |
| 1-48 | **G1 review** | S | Tick the G1 rows with links; status.md; tag `v0.1.0-mvp` (pre-release) | The owner signs G1 |

**MVP done = G1 passed.**

---

## Phase 2 — The trust loop (v1 features, gate G2)

Ordered so each theme builds on the previous one. Themes match the v1 tier groups.

### M2.1 — Jury and pipeline (ADR-0025)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-01 | Model roles | S | Instance `reasoning`/`fast` bindings; per-reviewer override; settings UI |
| 2-02 | Three jurors | M | Security, Correctness, Tests prompt files; parallel review bounded by the provider bucket |
| 2-03 | T0+ expansion | M | tree-sitter enclosing-unit queries for 8 grammars, worker-thread pool, timeouts, ±20 fallback, recorded in the coverage manifest |
| 2-04 | Verifier | M | Non-voting verify step; `confirmed/unconfirmed/wrong`; drop/collapse rules; metrics |
| 2-05 | Code-only chair | M | Fingerprint merge, highest confirmed severity capped by policy, agreement ratio, ranking, dissent text by the `fast` model |
| 2-06 | Presets + estimate | S | `quick/standard/deep`, the 6-step resolution order, pre-run estimate in the Check Run |
| 2-07 | Evidence ingest ∥ | M | Linked issue + CI SARIF from check runs as trust-labelled evidence |

### M2.2 — Conversation (rest of ADR-0024 + S1/S2)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-08 | Re-anchoring | L | Exact-then-fuzzy anchor match, `fix_candidate`/`outdated`, re-anchor corpus (rebase, rename, reformat, force-push) |
| 2-09 | Recheck + verified fixed | M | Cheap recheck turn per changed thread; "Verified fixed in `<sha>`" / "Still present" |
| 2-10 | Incremental review | M | New-commits-only diff when a trigger is active; never repeats open findings |
| 2-11 | Reply intent + appeal | M | `fast` intent classifier; appeal flow (originating juror + one other, then the verifier, then code decides); one appeal per finding |
| 2-12 | `auto` guard | S | ADR-0024 §6 conditions; reversible; wrong-resolution metric |
| 2-13 | Enforced budgets | M | Session/repo/installation/requester budgets that fail closed; Check Run reason; owner notice |
| 2-14 | Stalled sessions ∥ | S | Hourly cron: 7-day `needs human` flag and one nudge, 30-day drop from the default inbox; archive only on PR merge/close (`session-capacity-and-visibility` §2) |

### M2.3 — Output

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-15 | Comment ceiling + withheld count | S | ADR-0033: fixed 50-comment safety ceiling (code constant), optional `review.max_inline_comments` repo cap, `critical` always inline, overflow in a collapsed section, withheld count in the summary, ceiling-hit metric |
| 2-16 | Risk score | S | Deterministic factors (paths, size, max severity, disagreement); shown in the Check Run; inbox sort |
| 2-17 | Jury charges | M | `.jury-forge.yml` charges → Check Run line items with evidence |
| 2-18 | Suggestion blocks | M | Single-hunk GitHub `suggestion` validated to apply cleanly at the SHA |
| 2-19 | Fix-prompt handoff ∥ | S | Per-finding and "all open" fix prompts |
| 2-20 | Merge-gate policy | S | Check Run conclusion policy: `neutral` / `critical` / `charges` |
| 2-21 | PR summary ∥ | S | 3-line summary by the `fast` model in the review body |

### M2.4 — Learning

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-22 | Reaction feedback | S | Poll 👍/👎 from write-access users (5 min, open sessions) |
| 2-23 | Implicit acceptance | S | A finding fixed in a later commit counts as accepted |
| 2-24 | Repo memory | M | Suppressions (never `critical`, 90-day expiry), human-confirmed facts from appeals, Memory UI |
| 2-25 | Per-juror scorecard | S | Posted/accepted/wrong/appealed table per juror and rule |

### M2.5 — Trust

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-26 | Receipt v1 | M | Full receipt fields (jury-output spec), JCS, Ed25519, hash chain, public-key endpoint, download |
| 2-27 | Offline verifier | S | `jury-forge receipt verify` (Node script, `@noble/ed25519`); tamper and deletion tests |
| 2-28 | Egress preview | S | Exact redacted payload preview per repo before the first call |
| 2-29 | Roles | M | owner/maintainer/reader enforced server-side; an authz test per mutating route generated from the route table |
| 2-30 | Retention + audit export | M | 30-day raw / 1-year findings and receipts, per-repo purge, JSONL export, optional syslog/OTLP sink |
| 2-31 | Injection corpus v1 | M | Diff, reply, edited comment, instruction file, linked issue, SARIF, pack; a release gate |

### M2.6 — Ops (v1)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 2-32 | PR-checkbox trigger ∥ | S | Detect the checked box in the PR body; reconciler covers missed edits |
| 2-33 | Bot-author defaults ∥ | S | `authors.exclude` defaults (dependabot, renovate) |
| 2-34 | Conventions pack (one) | S | One org pack, versioned, cited `slug@hash` |
| 2-35 | **G2 review** | S | Red team (internal), tick G2, tag `v0.5.0-beta` |

---

## Phase 3 — Quality proof (gate G3)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 3-01 | Dogfood | S | Run Jury Forge on its own repo for every PR from this point |
| 3-02 | Pilot repos | S | 2–3 consenting repos (OSS or friendly teams); data-handling agreement written |
| 3-03 | Replay tool (internal) | M | Re-run stored turn inputs against another model or preset without posting (the public UI arrives in v1.1) |
| 3-04 | Baseline comparison | M | Jury vs a single strong model at **equal token budget**; precision from feedback/appeals, recall from human review comments and later fixes |
| 3-05 | Calibration | M | Confidence buckets vs acceptance; tune the verifier threshold, the comment ceiling, and chair parameters (as code constants with ADR notes) |
| 3-06 | Cost and latency report | S | Cost per accepted finding, p50/p95 latency per preset; publish the ranges in the docs |
| 3-07 | Branch-review decision | S | Record whether T0+ recall is enough, or whether branch review leads v1.1 |
| 3-08 | **G3 review** | S | Scorecard, dogfood report, method published |

---

## Phase 4 — Operations and release (gate G4) ∥ with Phase 3

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 4-01 | Backup/restore | M | `backup` (DB + optional key), `restore` with a key prompt, a drill that verifies the receipt chain |
| 4-02 | Upgrade/rollback | M | N-1 → N with seeded data, rollback, pre-upgrade automatic backup; nightly drill |
| 4-03 | Observability pack | M | `/metrics` complete, Grafana dashboard JSON, alert rules, SLO doc |
| 4-04 | Support bundle | S | Redacted bundle via the CLI |
| 4-05 | Release pipeline | M | SBOM, cosign keyless, SLSA provenance, minisign bundle, changelog automation |
| 4-06 | Load/soak + sizing | M | Footprint budgets (approach §6) verified; sizing table for 5/50/200 devs published |
| 4-07 | Docs complete | M | Install, upgrade, backup, security model, troubleshooting, runbooks, `.jury-forge.yml` reference |
| 4-08 | Community files ∥ | S | `CODE_OF_CONDUCT.md`, issue/PR templates, governance note |
| 4-09 | **G4 review** | S | Drills, signed digests, docs review |

## Phase 5 — v1.0.0 launch (gate G5)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 5-01 | Release candidate | S | `v1.0.0-rc.N`; external dogfood team for 2 weeks |
| 5-02 | Security review | M | External or community review; no open S1/S2 |
| 5-03 | Launch assets | S | Docs site, read-only demo instance (no customer code), public scorecard, comparison page (facts only) |
| 5-04 | **G5 + tag `v1.0.0`** | S | Owner sign-off |

---

## v1.1 — Depth (after v1.0.0)

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 11-01 | Replay UI + public scorecard | M | Operator-facing replay (no posting), comparison views |
| 11-02 | Git fetch at SHA | M | Git client in the image, sparse/partial clone, cache, retention |
| 11-03 | Callers index | L | tree-sitter symbol extraction, callers-of-changed-symbols in Postgres adjacency tables |
| 11-04 | Branch review (T2) | L | `jury:branch-review`, estimate/cancel, tool-calling jurors through the gateway, coverage manifest |
| 11-05 | Full graph (gated) | L | Only if 3-07/11-04 data justifies it (ADR-0014) |
| 11-06 | Analyzer sandbox | L | **New ADR first**; no-network read-only container; pinned analyzers; results as evidence |
| 11-07 | Provider fallback | S | Per-reviewer fallback model; recorded in the receipt |
| 11-08 | Skills + read-only MCP | M | `code-review` skill folder at base SHA; allowlisted MCP with egress logged |
| 11-09 | SARIF upload | S | Findings to code scanning |
| 11-10 | Rule auto-tuning suggestions | S | Suggest disabling low-acceptance rules (never auto-apply) |
| 11-11 | GHES | M | Configurable API base, GHES contract fixtures, docs |
| 11-12 | CLI `--staged` | M | Local diff review through the operator's instance (B-03) |

## v1.2 — Platform

| WP | Title | Size | Contents |
| -- | ----- | ---- | -------- |
| 12-01 | Reviewer catalog + studio + approval | L | ADR-0016 in full |
| 12-02 | Capability registry + `jury:cap:*` labels | L | Label sync to all repos, groups, disabled fallback |
| 12-03 | Wider roles | M | SME/admin/viewer/auditor; domain-scoped resolution |
| 12-04 | Knowledge system | L | Packs, doc links with snapshots and SSRF guards, grants, retrieval UI, signed packs (ADR-0017) |
| 12-05 | History-seeded conventions | M | Draft pack from human review history; approval |
| 12-06 | OIDC | M | Generic OIDC (Keycloak/Entra/Okta) alongside GitHub OAuth |
| 12-07 | Helm chart | L | ADR-0022 gates (`kind` e2e, `helm test`, values schema) |
| 12-08 | Provider allowlists / data zones | M | Per-repo provider policy (B-02) |
| 12-09 | Analytics UI + notifications | M | Trends; Slack/email/webhook with redaction |
| 12-10 | Object storage adapter | S | Optional S3-compatible artefacts |
| 12-11 | GitLab self-managed | L | Adapter against the forge contract suite |

---

## Cross-cutting tracks (run alongside every phase)

| Track | Rule |
| ----- | ---- |
| **Security** | Every WP that adds a route, egress, secret, or prompt input updates `security.md` and adds corpus cases. A threat-model refresh runs at each gate. |
| **Docs** | Behaviour changes update the spec and operator docs in the same PR. `status.md` is updated per merged WP. |
| **Quality** | The stub eval and corpora are required checks. Prompt changes need an eval pass and a changelog entry. |
| **Footprint** | The image size and idle-RAM gates run on `dev` merges. |
| **Licences** | The allowlist check is required, and every new grammar or dependency has its licence recorded. |

## Risks to the plan, and responses

| Risk | Early signal | Response |
| ---- | ------------ | -------- |
| v1 too big (R-039) | Phase 2 runs past 2× its estimate | Apply the cut order; ship `v1.0` without the cut items; they move to `v1.0.x` |
| Spike failure (S-A..S-E) | A spike misses its criterion | Switch to the documented fallback (pg-boss, slim image, bash CLI) and amend ADR-0026 |
| Re-anchoring accuracy (R-035) | Corpus pass rate < 95 % | Default doubtful anchors to `outdated`; never repost |
| Provider structured-output gaps | Repair rate > 5 % for a provider | Mark the provider "basic" in the catalog; restrict it to the `fast` role |
| GitHub API limits | Secondary-limit hits in soak | Lower the write rate; batch comments into the review body |

## Immediate next steps (when the owner says go)

1. Create the branch `feat/walking-skeleton` from `dev`.
2. WP 1-01 → 1-05 (M1.0), with spikes 1-06/1-07 in parallel.
3. Report the M1.0 exit evidence and spike results before M1.1.
