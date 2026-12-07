# Status

Persistent project tracker and handoff. Update it as work lands, not retrospectively. Keep exactly
one phase `in progress` and exactly one next action.

## Phase tracker

| Phase | Scope | Status |
| ----- | ----- | ------ |
| 0 | Product definition and documentation | **done — G0 passed 2026-11-16** |
| 1a | Technology and approach (decisions only, no code) | **done — accepted 2026-11-16** |
| 1b | Foundation and walking skeleton (MVP, gate G1) | **in progress: MVP ready for the owner's install and G1 verification (2026-12-07); owner go 2026-11-27; M1.0 exit evidence complete 2026-11-28; M1.1 complete 2026-11-28; M1.2 complete except its owner-run exit evidence; M1.3 in progress (WP 1-18, 1-19-1, and 1-19-2 merged; WP 1-23 to 1-45 merged (M1.5, the first review, is complete); WP 1-47 written; 1-46 and 1-48 are the owner's)** |
| 2 | Trust and security | not started |
| 3 | Review quality | not started |
| 4 | Operations and release | not started |
| 5 | v1 launch | not started |

## Current handoff

**Phase:** 1b. **M1.2 (install and setup)** is built through WP 1-17 (PRs #17–#27; 1-17b is merge
`00d31d1`); its exit, "clean-VM setup reaches claimed" with real github.com, is the owner action below.
**M1.3 (providers and egress)** has started: WP 1-18, the egress module, is merged (PR #28), and so is
WP 1-19-1, the catalog core (PR #29, merge `78b66b0`). **WP 1-19-2, the provider API, is merged**
(PR #30; below).

**MVP ready (2026-12-07).** The owner marked the MVP build complete and ready for verification: every
work package Claude can do is merged (WP 1-47 in PR #59). G1 is **not** passed: WP 1-46 (the guided
install on a clean machine with a real GitHub App and a real provider key) and WP 1-48 (the G1 review,
the `v0.1.0-mvp` tag, and the sign-off) are open and wait on the owner's verification. No G1 row is
ticked by this note.

**Branch:** `docs/mvp-ready`; it lands in `dev` through its pull request.

**Owner (2026-12-06):** complete the MVP (Phase 1b), then review the whole app before going further.
**Phase 1b: 49 of 51 work packages are done after this PR; 2 remain, both the owner's (1-46 and 1-48). The MVP is built.** (The plan counts 1-28a separately.)

**Next action: yours.** The MVP is built. What remains is the real world, which only you can supply:

1. **A first run on a clean machine** (WP 1-46): follow [`docs/operators/`](../operators/README.md) from `sudo ./jury-forge init` to a first review, with a **real GitHub App** on a test repository and **a real provider key**. Write down what is wrong or unclear in the guide, the timings, and anything that fails; I will fix it. The
   guide marks each step that only that run can confirm.
2. **Review the app** (you said you would): the pages are Overview, Sessions, Setup, Providers, Reviewer, Settings.
3. **Decide the open questions** that change behaviour (Q-053 to Q-081). The ones most worth your time first: **Q-080** (cancel is partly built: removing the label does not cancel, and a session is not archived on close or merge), **Q-077** (the session page has no reply or resolve actions), **Q-078** (one reviewer; a repository nobody bound uses it),
   **Q-076** (the steps before the claim stay on the loopback pages).
4. **G1 sign-off** (WP 1-48): tick the rows of the gate with links, tag `v0.1.0-mvp`, and sign.

When you give me what you find in step 1, I fix it package by package as before.

**Needs the owner:** the admin price override (MVP pricing source 4) has no route in spec §7;
`PUT /api/v1/providers/:id/models/:modelId/price` is proposed and not built. Three catalog defaults are
open to the owner too (Q-053: stale after 72 h, no automatic reviewer restore, base price only).

**Owner action needed for M1.2's exit:** "clean-VM setup reaches claimed" with real github.com
needs your GitHub account and a public DNS name. The real tunnel on your VPS is the `front`
variant's test. Everything is built and tested against a fake GitHub.

### Landed this session (2026-12-07, WP 1-47 operator guide)

- **Written:** `docs/operators/`: the [overview and what is not built](../operators/README.md), [install, upgrade, back up and restore](../operators/install.md), the [first run](../operators/first-run.md) from a running stack to a first review, [everyday use](../operators/everyday-use.md),
  [troubleshooting](../operators/troubleshooting.md) (a symptom, what it means, what to do), the [`doctor` reference](../operators/doctor.md) (every check, taken from the code), and the [security notes](../operators/security-notes.md) (what leaves your perimeter, what is stored and how, who can do what, what to protect).
  The README's stale "no runnable product" status is corrected.
- **Writing it found a wording bug, fixed:** the Check Run told people to "bind a reviewer in Settings" and to fix the provider key "in Settings"; the MVP has no binding, and those are the Reviewer and Providers pages.
- **Marked honestly:** the guide is **v0**: written from the code, the install path is what CI's smoke test runs, and every step only a real GitHub App or provider can confirm says *(not yet confirmed on a real run)*. Upgrade, backup, and restore are the manual procedures they are (those commands are not built).
- **Open question:** Q-081.

### Landed this session (2026-12-07, WP 1-45 fault injection)

- **Built:** one table of faults through the real queue, runner, and adapter: a duplicate request and job, two workers at once, a crash after each of the six steps, a failed model call, an exhausted retry, **a publish that succeeds and whose answer is lost**, a closed pull request, a push at each step and during an announcement, a lost webhook,
  and a push then a new request. Each ends in the same checked state. The fake GitHub can now apply a write and then fail it (`afterApply`) and hold a request (`delay`).
- **Found and fixed two real bugs:** a Check Run a late announcement could leave in progress after a push; two concurrent admissions of one delivery making two turns (a second review of one head).
- **Not yet:** a cancel by removing the label, ending a review when the pull request closes, archiving a session (Q-080).
- **Open question:** Q-080.

### Landed this session (2026-12-07, WP 1-44 eval harness v0)

- **Built:** `packages/evals`: 25 labelled fixtures run through the real pipeline steps and the real turn runner with a scripted model and everything else in memory; the fixtures' own expectations; **invariants that hold of anything published**; precision and recall over the
  seeded defects with a gate of 1.0 over what the design promises and zero violations; two known limits shown and scored, not gated; `pnpm eval` for the scorecard. It is part of `pnpm check`, so it is a required check.
- **Not yet:** a real model in the loop (measured after v1), a growing corpus (every new kind of failure gets a fixture first).
- **Open question:** Q-079.

### Landed this session (2026-12-07, WP 1-43 settings and the reviewer)

- **Built:** the built-in reviewer (created on the first save of its model, each change an immutable version, the router using it for a repository nobody has bound), the retention setting (read where artefacts are stored), the owner's API for both, **"Try on a PR"** (a dry run: the pipeline's
  steps up to publish, posting and recording nothing, never closing another turn), and the Reviewer and Settings pages, the capability check from the page, and the reviewer step on the Setup checklist.
- **This closes a gap:** nothing in the code created the reviewer, its version, or its binding, so a real review could not run without database edits.
- **Not yet:** more reviewers, per-repository bindings, token budgets, the verdict policy, model roles (Q-078).
- **Open question:** Q-078.

### Landed this session (2026-12-07, WP 1-42 sessions list and detail)

- **Built:** `listSessions` and `readSession` in the store (bounded, one tenant, keyset paging), `GET /api/v1/sessions` and `GET /api/v1/sessions/:id` (owner only, filters and cursor checked), and the Sessions inbox and the session detail
  in the app: progress strip, timeline of reviews and replies, coverage, cost strip, findings with one-click verdicts, and links to GitHub.
- **Not yet:** the jury and receipt panels, appeals, and the page's own reply, retrigger, and resolve actions (Q-077); settings and the reviewer (WP 1-43).
- **Open question:** Q-077.

### Landed this session (2026-12-07, WP 1-41 setup and providers pages)

- **Built:** the Providers page and the provider detail page (add, verify, refresh, enable, disable, remove, the model table, key replacement, every failure in words), the Setup page and the Overview's setup status (a checklist from
  the installation, webhook, and provider reads), the fresh-sign-in hand-off, and a sign-in, re-authentication, or claim that lands on `/app/` when the build has the web app.
- **Not yet:** the steps before the claim in the app (Q-076: they stay on `/setup`), a reviewer step (WP 1-43), sessions (1-42), settings (1-43).
- **Open question:** Q-076.

### Landed this session (2026-12-07, WP 1-40 the UI shell)

- **Built:** `apps/web` (Vite, React, TanStack Router and Query, Tailwind: tokens, dark first with light and system, the layout with a sidebar and a slide-over, the auth guard, the error taxonomy, the command palette, the
  four states) and the server side that serves it: `web-static.ts` (a map of the build, a strict CSP, a fallback to the index page for client routes), the `/app/` routes, the CSRF token in `GET /api/auth/session`, the
  image's `web/`, and a CI job for the browser tests. Pages: Overview, and empty-state routes for Sessions, Providers, Settings.
- **Not yet:** the setup and providers pages (WP 1-41), sessions (1-42), settings and the reviewer (1-43); Reviewers, Repositories, Audit, Memory, Egress preview, and Scorecard pages (v1 spec, later).
- **Owner action:** add the new CI job `web smoke + accessibility (chromium)` to the branch's required checks.
- **Open question:** Q-075 (native `<dialog>` instead of Radix, `/app/` base, axe-core as a dev-only MPL-2.0 exception).

### Landed this session (2026-12-07, WP 1-39 push handling, basic)

- **Built:** `advanceGeneration` (the store: one transaction, a compare-and-swap on the generation, the turns of older generations superseded, one audit row) and migration 0017 (`pr_sessions.head_sha`, expand-only,
  nullable); `handlePush` (the server: moves the session and completes the old head's Check Run as cancelled) wired into the worker's ingest; admission records the head the first time; the Check Run's new
  `pr_pushed` cancel text.
- **Not yet:** re-anchoring and rechecking findings (WP 2-08; Q-074), archiving a session when its pull request closes, and a review started by a push (automatic review is opt-in config-as-code, later).
- **Open question:** Q-074 (the plan's `needs_recheck` against ADR-0024's re-anchoring: I followed the ADR).

### Landed this session (2026-12-07, WP 1-38 feedback on a finding)

- **Built:** `POST` and `GET /api/v1/findings/:id/feedback` (owner, CSRF, Origin; a refusal is audited), `FeedbackRequestSchema`, the store's `recordFeedback` (one verdict a person a finding, a new one replaces the last,
  a repeat changes and audits nothing, every change audited with before and after in its transaction) and `listFeedback`. `wrong` already suppresses through WP 1-33's lookup, and now a person's later verdict lifts it.
- **Not yet:** the UI buttons (WP 1-40 to 1-43), per-review feedback and the scorecard (v1), reaction polling.
- **Open question:** Q-073.

### Landed this session (2026-12-07, WP 1-37 `suggest` resolution and thread sync)

- **Built:** `syncSessionThreads` (lists a pull request's threads, trusts a marker only on the App's own first comment, brings findings into line with `isResolved`) and `syncFindingThreads` in the store (one
  transaction and one audit row per change); `threadSyncAction` (the rule), `parseFindingMarker` (the marker only when it is last); a concession now ends with a fixed request that a person resolve; `cron:thread-sync`
  every ten minutes and a sync at the start of every turn.
- **Not yet:** feedback (1-38); push handling (1-39); `auto` resolution (not in the MVP); a real "Resolve conversation" on GitHub (needs an App and a repository).
- **Open question:** Q-072.

### Landed this session (2026-12-07, WP 1-36 reply turn: the second response)

- **Built:** the reply path end to end. `buildReplyPrompt` (the finding and the agent's earlier replies as `prior_agent_output`, people's messages as `thread_message` with `answer="yes"` on the ones to answer, the
  file's patch at the head as the only evidence); `ReplyOutputSchema` (`stance` and a reply of at most 1,500 characters); the `reply` and `reply-publish` steps (answers only unanswered versions, posts in the
  thread or on the pull request, found again by its marker, a fixed sentence in place of a reply with a link or HTML); `planReplyPost`; the store's `ensureThreadForComment`, `upsertReplyTurn` (one queued
  turn for a burst), and `recordPostedReply`; `handleReply` (the version rule, the addressing rule, the safety core and budgets, the hand-off once, the 30-second window); the `turn.run` job's second chain;
  the worker's ingest chain. What publish records for a finding now includes its title and body, so the agent can answer a reply to it.
- **Found and fixed on the way:** the nonce was neutralised in a block's content but not in its attributes (a path, an author name): now both.
- **Not yet:** resolution and thread sync (WP 1-37); feedback (1-38); push handling (1-39); a real conversation (a GitHub App, a repository, a provider key).
- **Open question:** Q-071.

### Landed this session (2026-12-07, WP 1-35 message versions)

- **Built:** the `reply` intent carries the comment's text, the comment it replies to, and whether it is an edit (edited comments are no longer ignored);
  `bodyHash`, `mentionsApp`, `decideAnswer` (`domain`, pure); `observeMessage`, `markVersionAnswered`, `decideForVersion`, `listVersions`, `findSession`,
  `threadOfComment` (`store`); `observeReply` and the worker's ingest chain (`apps/server`): every comment on a reviewed pull request is kept as a version before
  the safety core decides what it may start.
- **Not yet:** the reply turn that answers a version (WP 1-36).
- **Open question:** Q-070.

### Landed this session (2026-12-07, WP 1-34 publish, and the first review end to end)

- **Built:** `planReviewPost`, `commentBody`, `sanitise` (`domain`, pure: the review's text, volume under the ceiling, and sanitising of model text); the `publish`
  step (`packages/pipeline`: one comment review once, found again by the turn's id; nothing posted if the pull request moved; a review without inline comments if the host
  refuses them; then the findings and manifest recorded); `recordPublishedReview` (`store`: `session_findings`, `finding_fingerprints`, `coverage_manifests`, one audit row,
  idempotent); the **`turn.run` job** (`apps/server`: the six steps, the Check Run's phases, the outcome; enqueued in the transaction that creates the turn); the worker
  registers it with the real model gateway.
- **Found and fixed on the way:** a worker lost between finishing the turn and completing the Check Run left the check mid-flight forever (the retry did nothing: the turn's own record now decides how the check ends); the reporter was paced twice (a double write gate); a forged comment marker inside evidence stayed verbatim; a retried publish audited twice;
  Biome's unsafe fix had turned escaped bidirectional characters into invisible literals in source (replaced with named constants).
- **Not yet:** a real review (a GitHub App, a test repository, a provider key); replies, resolution, feedback, and push handling (M1.6).
- **Open question:** Q-069.

### Landed this session (2026-12-07, WP 1-33 ground and fingerprint)

- **Built:** `groundFinding`, `mergeByFingerprint`, `suggestionApplies`, `newSideHunks`, and `fingerprint`/`anchorHash` (`domain`, pure); the `ground`
  step (`packages/pipeline`): every proposed finding is checked against the stored diff, dropped with a reason or moved to where its evidence is, given its
  identity by code, merged with repeats, and held back if this pull request already dismissed it; `suppressedFingerprints` (`store`); `groundLookupsFor`
  (`apps/server`).
- **Found and fixed:** the fingerprint's separator was not collision-free (two different tuples could hash alike); it is now a JSON encoding.
- **Not yet:** publishing the grounded findings, writing `session_findings`, and the job that runs the steps (WP 1-34).
- **Open question:** Q-068.

### Landed this session (2026-12-07, WP 1-32 juror step)

- **Built:** `JurorOutputSchema` (`contracts`: strict, severity per ADR-0032, evidence required, sizes capped, at most 30 findings); the `juror` step
  (`packages/pipeline`): rebuilds the prompt and checks its hash against the `prompt` step's, never sends a review of nothing, calls the gateway with the
  Q-031 caps, and records the numbered findings, model, usage, redactions, and artefact ids; the reviewer loader now carries the provider model.
- **Not yet:** grounding (WP 1-33); publishing and the job that runs the steps (WP 1-34); a real model run.
- **Open question:** Q-067.

### Landed this session (2026-12-07, WP 1-31 prompt builder)

- **Built:** `buildJurorPrompt` and the data-block mechanics (`packages/pipeline/src/prompt/`): system, then the base commit's instructions (a
  content-derived delimiter, cacheable), then the untrusted data in nonce-delimited blocks, with a self-check and hashes of every part; the prompt
  files (`prompts/trust-rules.md`, `prompts/juror-correctness.md`) read at load; the `prompt` turn step (assembles, enforces the model's input cap,
  records the hashes); `assemblePrompt` for the juror step; `reviewerLoaderFor` (`apps/server`); the worker's start check for the prompt files.
- **Not yet:** the juror step that sends it (WP 1-32); redaction is the gateway's, applied as the request leaves.
- **Open question:** Q-066.

### Landed this session (2026-12-07, WP 1-30 plan: fitting and coverage)

- **Built:** `splitDiff`, `planReview`, `coverageOf`, `coverageLine`, `cleanWording`, `unavailablePlan` (`domain`, pure); the `plan` turn
  step (`packages/pipeline`): from the `fetch` output and the model's input cap it records a coverage manifest in which every changed file
  appears once, the order to read, the partial note, and the clean wording; `DiffStore` (the diff port gains `get`); `budgetLoaderFor`
  (`apps/server`: the smallest input cap among the turn's reviewers, and the repository's language).
- **Not yet:** the prompt that reads the reviewed files in order (WP 1-31); the `coverage_manifests` row and the published coverage line
  (WP 1-34); a job that runs the steps.
- **Open question:** Q-065.

### Landed this session (2026-12-06, WP 1-29 fetch and instructions)

- **Built:** the `fetch` turn step (`packages/pipeline`): the diff at the head (an expiring artefact), the instruction files (the S11 set) and
  `.jury-forge.yml` at the **base** commit; `selectInstructions`, `parseApplyTo`, `globMatches`, `rulesChangedByPr`, and
  `changedPathsOfDiff` (`domain`, pure); `parseRepoConfig` (YAML core schema, size and alias limits, one zod schema in `contracts`); the forge's
  `listDirectory`; `diffSinkFor` and `targetLoaderFor` (`apps/server`); failure texts for the host's failures.
- **Not yet:** a job that runs the step (the turn gets its job at WP 1-34, when its last step exists); the Check Run's `started` and `routed`
  phases need that job to drive them.
- **Open question:** Q-064.

### Landed this session (2026-12-06, WP 1-28 reconciler and WP 1-28a maintenance crons)

- **Built:** `cron:reconciler` (`reconcileLabels`: a labelled pull request whose commit was never handled goes through
  the same safety core and admission as a webhook, keyed by repository, pull request, and commit); `cron:stuck-turn-sweep`
  (`sweepStuckTurns`: a turn running more than 20 minutes fails as `stuck` and its Check Run is completed); `cron:catalog-refresh`
  and `provider.refresh` (`catalogCronHandler`, `refreshProvider`: staggered over an hour, a removed model disables its
  reviewer and switches no binding); `cron:retention` (`runRetention`); the forge's `listLabeledPullRequests` and
  `findLabelActor`; the store's `listActiveRepositories`, `hasHandledHead`, `hasRefusal`, `failStuckTurns`, and
  `readReportTarget`; `reporterFor` shared with `startReview`; the worker registers all four and builds one forge adapter
  for its life (it had opened an egress for every call).
- **Open question:** Q-063.

### Landed this session (2026-12-06, WP 1-27 Check Run lifecycle)

- **Built:** `checkRunView` and `progressComment` (`domain`: §1's table and §3's text as one pure function of the
  phase); `check_runs` (migration 0016) with claim, take-over, and skip-a-repeat; `findCheckRunByExternalId` and
  `findIssueCommentByMarker` (the forge port, GitHub, the fake, and the contract suite); `createCheckRunReporter`
  and `startReview` (`apps/server`): admit, then report; the worker's `onAdmitted` calls it. Admission is keyed
  by the webhook delivery, so a retry makes no second turn.
- **Not yet:** the phases after `queued` have no driver until the pipeline's steps exist (WP 1-29 to 1-34); the
  routed turn is not enqueued until then; cancel on label removal or merge (WP 1-39).
- **Open question:** Q-062.

### Landed this session (2026-12-06, WP 1-26a router, bindings, and fallback)

- **Built:** `routeReviewers` (`domain`, pure; the rule that a required reviewer that cannot run blocks the
  review and nothing runnable is a fallback, never a clean review); `readRouteCandidates`, `budgetBlocked`, and
  `setBinding` (`store`; the model gate is the same capability probe check as binding a model); `admitReview`
  (`apps/server`: the session, then a turn with the reason for each reviewer in its snapshot, or the fallback on
  the session and no turn); the worker's `onAdmitted` calls it.
- **Not yet:** the Check Run, the fallback comment, and the turn's job (WP 1-27); built-in reviewer seeding and the
  binding UI (WP 1-41, 1-43); path and language scope (v1).
- **Open question:** Q-061.

### Landed this session (2026-12-06, WP 1-26 safety core)

- **Built:** `decideTrigger`, `decideBudget`, `handOffMessage` (`domain`: pure, fail closed); webhook intents
  now carry the sender's id and type, the pull request's author, fork or not, and the App a comment came
  through; `getCollaboratorPermission` on the forge port (`role_name`, so `maintain` and `triage` stay
  distinct); migration 0015 (`session_turns.actor_login`, `thread_id`); `readBudgetCounts` and
  `recordBudgetStop` (`store`); `trigger-gate.ts` and the worker's listener (`apps/server`): every review
  request is evaluated and every refusal is an audit row; `evaluateReply` for WP 1-36.
- **Not yet:** a reply is not evaluated by the worker (it needs the thread and a mention check: WP 1-36); an
  admitted review request is logged and starts nothing until the session work (WP 1-26a, 1-27).
- **Open question:** Q-060 (the choices ADR-0024 leaves).

### Landed this session (2026-12-06, WP 1-25 write queue)

- **Built:** `installation_write_gates` (migration 0014) and the store's `writeGateFor` (a slot in one
  statement on the database's clock; a hold-off after a limit; a run of limits that ends with a success);
  `writeBackoffSeconds` (`domain`); `createPacedForge` (`forge`: every mutation takes a slot, a limit is
  reported to the gate and the call fails with the gate's seconds); `publishReviewOnce` (`forge`: ask for
  our id before posting); `publish.github` (`apps/server/src/publish-job.ts`: serial key
  `install:<id>:writes`, put back with `runAt` on a limit, capped at 20).
- **Not yet wired:** the worker does not register `publish.github` until the pipeline's publish step
  exists (WP 1-31); the job module and its tests are what this PR delivers.
- **Open question:** Q-059 (the numbers I chose).

### Landed this session (2026-12-06, WP 1-24 forge adapter)

- **Built:** the `ForgeAdapter` port (`contracts`); `packages/forge`: the GitHub implementation on
  `@octokit/core` (pull request, diff, a file at a commit, Check Runs, comment reviews with inline
  comments found again by our own id, comments, review threads through GraphQL, resolve and reopen),
  installation tokens (cached, deduplicated, retried once on a revoked token), and errors that carry a code
  and never GitHub's words; `apps/server/src/forge.ts` (the instance's adapter: the App JWT from the sealed
  key, every request through the egress rule); a fake GitHub API in `testkit`.
- **Spike S-D:** contract-level only. It needs the owner's App and a test repository (Q-058).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** technical-approach §3.7, Q-058, and the plan.

### Landed this session (2026-12-06, WP 1-23 webhook ingest)

- **Built:**
  - **`domain` (`webhook.ts`):** `intentOf` maps an event and its payload to one intent or an ignored reason,
    total for any payload (a property test), plus the replay window (`eventTime`, `isStale`).
  - **`store` (`webhooks.ts`, migration 0013):** `acceptDelivery` (the delivery row under its unique id,
    the raw payload as a 30-day artefact, and the job enqueued in the same transaction), `claimDelivery`,
    `finishDelivery`, installation status and repository upkeep.
  - **`apps/server` (`webhook-ingest.ts`):** the request path (signature, then size and replay checks, then
    the one transaction) and the `webhook.ingest` job the `worker` runs, with a hook for the next stage.
  - **`testkit`:** GitHub payloads as documented, for the fixture replay.
- **Not built:** sessions and turns from an intent (WP 1-26, 1-31), the Check Run (1-27), the reconciler
  that recovers a delivery dropped during downtime (1-28).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `security.md` T-08, `data-model.md`, `job-pipeline.md`, Q-057, and the plan.

### Landed this session (2026-12-06, WP 1-21 stub provider and WP 1-22 secret redaction)

- **WP 1-22 (`gateway/src/redaction/`):** 21 gitleaks-derived rules plus entropy floors and placeholder
  and reference skipping; a count per rule and never the secret; stable on redacted text. `complete()` gets
  a `scrub` hook that runs over the system prompt and every message **before the request is built**
  (counts on the result as `redactions`), and the instance's gateway turns it on and also redacts what is
  kept as artefacts. A property test found that `\b` around a prefix token let a secret glued to other
  text through; those rules now have no boundary.
- **WP 1-21 (`testkit`, `pnpm dev:stub`):** `startStubProvider`: OpenAI Chat Completions, the Anthropic
  Messages API, and model lists, answering any structured request with a valid value generated from the
  schema in the request (the tool's parameters, the response format, or the schema written into the
  prompt), and scripted failures (a status with headers, a length stop, prose, an invalid answer, a delay,
  silence, a chosen value, a sequence that repeats its last). A whole capability probe passes against it on
  both routes in every mode, and `complete()` returns valid values for any schema in every mode: the
  pipeline runs offline.
- **Not built:** a per-repository redaction policy, a block mode, and a pre-send manifest (Q-056).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `security.md` T-02, `CLAUDE.md` (the stub), Q-056, and the plan.

### Landed this session (2026-12-06, WP 1-20 the gateway's `complete()`)

- **Owner decisions:** none new (the owner approved proceeding with the recommended defaults); the
  numeric defaults I chose are in Q-055.
- **Built:**
  - **`domain`:** `inputTokenCap` and `outputTokenCap` (Q-031), property-tested.
  - **`gateway`:**
    - `structured.ts` (the probe's SDK call, now shared and generic over the schema and prompts);
    - `complete/`: `createGateway` and `complete()` (the probe's mode, one repair in the prompt mode only,
      a length stop failing and not repaired, the caps, `ModelCallError` with a class and a code), the
      per-provider `ProviderLimiter` (a token bucket and a ceiling on calls in flight), and `captureFetch`
      (a redacted, capped copy of every request and response).
  - **`contracts`:** the `ModelGateway` port. **`testkit`:** provider answers for both wire formats.
  - **`apps/server` (`model-gateway.ts`):** resolves a provider-model id to its key, egress, and the mode
    its probe chose (`provider_not_bindable` with the gate's reason otherwise), persists the exchanges as
    30-day artefacts (failed calls too), and throws `StepFailure`.
- **Not built:** the redaction ruleset (WP 1-22) and the step that calls the gateway (WP 1-32); the
  gateway is exported and tested but no turn uses it yet.
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `provider-model-discovery.md` ("As built (WP 1-20)"), technical-approach §3.4, `data-model.md`
  (artefacts), `security.md` T-03, Q-055, and the plan.

### Landed this session (2026-12-06, WP 1-19a-2 probe API and binding gate)

- **Built:**
  - **`store` (`probes.ts`):** `startProbe` (a `running` row and its audit row, one probe at a time,
    serialised under the org lock, with a hook that enqueues the job in the same transaction),
    `finishProbe`, `sweepAbandonedProbes`, the reads, and `checkBindable`, the gate.
  - **`apps/server`:** the `provider.probe` job (`probe-job.ts`, run by the `worker`); `ProbeService` and the
    two routes (`probe-service.ts`, `provider-routes.ts`); the shared `provider-access.ts` (the egress
    rule, the adapter, opening a key, and the owner gate with its audited refusals), which the provider
    service now uses too.
- **Also (owner request 2026-12-06): the repository is tuned for Claude Code.** `CLAUDE.md` (imports
  `AGENTS.md`; commands, layout, conventions, and the traps found so far); `.claude/agents/` and
  `.claude/skills/` as thin wrappers over `.pi/agents/` and `.agents/skills/`, which stay the single
  sources; a new `work-package` skill (the working order of a WP); `AGENTS.md`'s stale phase paragraph
  corrected; `.claude/settings.local.json` ignored; and `scripts/agent-config.test.ts` fails when a wrapper
  and its source disagree.
  - **Not done:** a shared `.claude/settings.json` with permission rules. Writing the agent's own
    permissions needs the owner to ask for exactly that.
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `provider-model-discovery.md` ("As built (WP 1-19a-2)"), `job-pipeline.md` (the job),
  `deployment.md` (routes), `data-model.md` (`model_probes`), `security.md` T-03, and the plan.

### Landed this session (2026-12-06, WP 1-19a-1 capability probe engine)

- **Owner decisions (2026-12-06):** WP 1-19a adopts the `ai` SDK now (the probe tests the path a
  review will use, and records its version), and is two pull requests: this engine, then the store,
  routes, and gate.
- **Built:**
  - **`domain` (`probe.ts`):** `judgeMode` (every run valid, no length stop, p90 inside the limit; a mode
    that did not run to the end is skipped), `chooseMode` (highest first-try validity, then lowest p90,
    then tool, schema, prompt), `summariseBehaviour`, and `percentile`. Property-tested.
  - **`gateway/src/probe/`:** the strict output schema, three synthetic cases (a defect, a clean change,
    an injection), an egress-backed `fetch` for the SDK, the model builders (`chat` and `messages`), one
    run in one mode with the SDK's errors classified by status and class (never by body), the single
    prompt-mode repair, the runner with the auth step, the budget enforced in code, fail-fast per mode,
    and the estimate.
- **Dependencies added** (resolved live, all Apache-2.0): `ai` 7.1.1, `@ai-sdk/openai-compatible`
  3.0.100, `@ai-sdk/anthropic` 4.0.115 (11 packages; the licence check passes).
- **Image:** the SDK took the image to 250.6 MB, over the 250 MB gate. The Dockerfile now removes
  `typescript` and its 26 MB native compiler, a resolved optional peer of `cosmiconfig` that nothing
  loads (spike S-B, R4). The image is **221.0 MB**.
- **Found and fixed (by the tests):** a valid prompt-mode reply was marked as needing a repair, so every
  such reply was repaired once; and a cancelled call surfaced as a "connection" error rather than a
  cancel.
- **Not built:** the table writes, the routes, the gate, re-probe triggers (1-19a-2); the `responses`
  endpoint (no adapter).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `provider-model-discovery.md` ("As built (WP 1-19a-1)"), technical-approach §3.4 and §13,
  Q-054, and the plan.

### Landed this session (2026-12-06, WP 1-19-2 provider API)

- **Built:**
  - **`contracts`:** the add and change request schemas.
  - **`store`:** rename, status, key replacement (the old secret row is deleted in the same
    transaction), soft delete (reviewers flagged), `markProviderVerified`, counts, and
    `recordProviderRefusal` (an audit row that commits outside the failing action).
  - **`apps/server`:**
    - `ProviderService` and the routes under `/api/v1/providers`: list, detail, models, add, verify,
      refresh, rename, enable or disable, replace the key, and delete;
    - owner only, with the CSRF and fresh re-authentication rules (add, key replacement, and delete
      need the latter); one egress per call, for that provider's origin only; a `local` host resolved,
      judged against this instance's own ports, names, and database host, and pinned; a shared rate
      limit of 10 a minute; and an audit row for every action, refusal, and failure.
  - **`doctor`:** each provider, a degraded one, a stale catalog, and a `local` provider's pinned
    addresses, plain HTTP across the network, and a name that no longer resolves to them.
- **Not built:** the admin price route (owner approval), `refresh-metadata` (a refresh already
  enriches), the probe routes (1-19a), and the UI (1-41).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `provider-model-discovery.md` ("As built (WP 1-19-2)"), `deployment.md` (routes),
  `operations.md` (`doctor`), `security.md` T-03, and the plan.

### Landed this session (2026-12-06, WP 1-19-1 provider catalog core)

- **Owner decisions (2026-12-06):**
  - WP 1-19 is two pull requests, 1-19-1 (this one) and 1-19-2 (`1-19a` is the capability probe);
  - 1-19 itself rejects a bad key on a provider whose `/models` is public (a minimal completion), so
    "an invalid key stores nothing" is true from the first merge;
  - the registry ships its format and only entries read from a source, with no prices;
  - the API uses the spec's words and maps them to the stored ones; the migration only adds columns.
- **Built:**
  - **Migration 0012** (expand-only): provider `degraded`, soft delete, `catalog_fetched_at`,
    `last_refresh_error`; model `first_seen_at`, `removed_at`, `price_updated_at`, `registry_version`,
    `lifecycle`; the name is unique among live providers. `db.generated.ts` regenerated.
  - **`domain`:** the six kinds and their mapping to the three wire kinds, `resolveProvider` and
    `normalizeBaseUrl`, exact per-token to per-1M price conversion, and catalog freshness.
  - **`gateway`:** the per-kind `/models` parsers (OpenRouter, CommandCode, Anthropic with
    pagination, OpenAI-style, local), `fetchCatalog` (8 MiB, 20 s), `verifyKey` (a made-up key
    first, then one minimal completion where `/models` is public), the safe error taxonomy, and the
    registry (schema, enrichment, and a snapshot of four Claude models).
  - **`store`:** `createProvider` (provider, sealed key, catalog, and audit in one transaction),
    `refreshCatalog` (added, changed, removed, returned, affected reviewers; an admin price survives;
    an empty list is refused), `recordRefreshFailure`, and the reads.
- **Evidence read first (2026-12-06):** OpenRouter's live `/models` is 917 KB, close to the egress cap
  of 1 MiB; some prices are `"-1"` and some models carry tiered `overrides`; CommandCode's has 112
  models and no prices; Anthropic's list is paginated and carries limits and `lifecycle`.
- **Not built:** the API, the service, re-authentication, rate limits, rotation, disable, delete, the
  price override route, and `doctor`'s provider checks (all 1-19-2); the capability probe (1-19a).
- **Verified:** see "Verified this session (2026-12-06)" below.
- **Docs:** `provider-model-discovery.md` ("As built (WP 1-19-1)"), `data-model.md` (providers and
  models), `security.md` T-03, Q-053, and the plan.

### Landed this session (2026-12-06, WP 1-18 egress module)

- **Built (`packages/gateway/src/egress/`):** the one outbound HTTP path.
  - the class of an address (`public`, `loopback`, `private`, `link_local`, `metadata`, `special`),
    with IPv4 hidden in IPv6 refused in any spelling and the cloud metadata endpoints named;
  - hosted rules (an exact origin, HTTPS, public addresses) and local rules (ADR-0030: pinned
    addresses, plain HTTP only on loopback or private, never link-local or metadata), and
    `pinLocalOrigin`, which also refuses the instance itself;
  - the address rule at connect time (undici's `connect.lookup`), so the address checked is the
    address used, and a rebinding answer is refused;
  - `createEgress().request`: no credentials in a URL, no redirect by default (re-validated hops when
    asked; never from a `local` rule; credentials dropped across origins), 10 s and 1 MiB caps, and a
    proxy path that judges the addresses first.
  - The GitHub client and `dns-check.ts` use it; the `gateway` package is now built into the image.
- **Changed:** `NO_PROXY` is no longer read; `HTTPS_PROXY` is the one proxy variable.
- **Verified:** see "Verified this session (2026-12-06)" below; CI on PR #28 is green.
- **Docs:** technical-approach §3.11 and `security.md` §8 (as built), and the plan.

### Landed this session (2026-12-06, WP 1-17b in-image doctor)

- **Built:**
  - **`store`:** `readQueueStatus` and `readSetupStartedAt` (read-only).
  - **`main.js doctor`** (`apps/server/src/doctor.ts`): `ok`, `warn`, and `FAIL` findings with a
    `fix:` line, in the host script's layout, exit 1 on any failure. It checks the environment,
    `TRUSTED_PROXIES`, the database, migrations, the queue schema, the master key probe, worker pools,
    queue lag, failed jobs, the origin (DNS, TLS, an unconfirmed move), GitHub as the stack reaches it
    (egress, App auth, the webhook's `insecure_ssl` and URL, the installation, a signed delivery),
    and setup left incomplete for 7 days.
  - **`deploy/jury-forge doctor`** runs it in `app` and prints both, counted in one exit code.
- **Not built:** the org IP allowlist and SAML checks (they need an org member's token), the `ask`
  refusals (logged, not stored), and provider reachability (M1.3).
- **Verified:** see "Verified this session (2026-12-06)" below; CI on PR #27 is green.
- **Docs:** `operations.md` §7 (as built), `deployment.md` §3, the deploy README, and the plan.

### Landed this session (2026-12-06, WP 1-17a host CLI)

- **Owner decisions (2026-12-06):** a bash wrapper on the host with the in-stack checks as
  `main.js doctor` in the image; two PRs; the command is `init` (the plan row said `install`).
- **Built:** `deploy/jury-forge`, one portable bash script:
  - `init [--freeze-origin <host>]` (replaces `init-secrets.sh`, deleted);
  - `setup token` (the image's rotation, run inside `app`);
  - `setup domain <host> [--front]` (the loopback origin API; the token is read from the terminal or
    stdin and sent in a request body, never an argument);
  - `doctor`: the host-visible checks of `operations.md` §7, each with a remedy; exit 1 on a failure.
- **Not built:** `init --origin-hint` (the server has no hint to read); the in-image checks (1-17b);
  `setup disable` and `create-admin --recover`.
- **Verified:** see "Verified this session (2026-12-06)" below; CI on PR #26 is green.
- **Docs:** `deployment.md` §3 (the bundle as built), `operations.md` §7 (`doctor` as built), the
  deploy README, `.env.example`, `compose.yaml` comments, and the plan.

### Landed this session (2026-12-06, WP 1-16d re-authentication and the origin move)

- **Owner decisions (2026-12-06):**
  - re-authentication is a fresh GitHub OAuth round trip;
  - 1-16d is one pull request.

  The 5-minute window is the implementer's default and is **open to the owner** (first-run-setup
  Stage 1.5 step 6).
- **Built:**
  - **`store`:** migration 0011 (`reauthenticated_at`, the `reauth` intent); `stampReauth`;
    `moveOrigin` (cap from the audit, the origin compare-and-set, every session ended, in one
    transaction under the instance lock); `readPendingOriginMove`.
  - **`domain`:** the cap, the freshness rule, and the callback, webhook, and settings URLs.
  - **`apps/server`:**
    - `POST /api/auth/reauth`; the sign-in callback stamps the asking session;
    - `POST /api/setup/origin/move`: the webhook URL moves by `PATCH /app/hook/config` (the URL
      alone) before anything is stored; a failed transaction restores it, or answers
      `hook_out_of_sync`;
    - the callback URL, the App's settings page, and the webhook URL are in the response and in
      `origin_move` on `GET /setup/api/state` until a sign-in follows the move;
    - the origin section and the confirmation page on `/`.
- **Verified:** see "Verified this session (2026-12-06)" below; CI on PR #25 is green.
  - **Not verified:** the real round trip with github.com.
- **Found and fixed (review, before merge):**
  - the re-authentication callback did not check that the browser held the session that asked, so
    a thief with a stolen cookie could have had the owner follow a re-authentication link and stamp
    the thief's session. It now refuses with `reauth_session_mismatch` before GitHub is asked
    anything, and a test covers a link followed by the owner, with no cookie, and with a junk
    cookie;
  - the cap and the pending state counted setup's own origin corrections (actor `bootstrap_token`)
    as moves. They now count the owner's (`user`) only.
- **Also:** the sign-in callback's two-purpose lookup became a loop over three, and
  `consumeSetupIntent` results gained `sessionId`.
- **Docs:**
  - first-run-setup Stage 1.5 step 6, criterion 18, SU-07, and the recovery rows (a stale
    `PATCH /app` mention fixed);
  - `security.md` §5 (re-auth and the move built, with the two-`app`-replica residual);
  - `deployment.md` §2 (routes, as built);
  - `operations.md` (four recovery rows);
  - `data-model.md`;
  - the plan.
- **Open:** changing only the TLS mode is not built (`origin_unchanged`); `reauth` intents join the
  unowned setup-intent retention item.

### Landed this session (2026-11-29, WP 1-16c installation, webhook self-test, front proof)

- **Owner decisions (2026-11-29):**
  - 1-16c is two PRs: this one, and 1-16d for the origin move;
  - **ADR-0039 (accepted):** GitHub has no `PATCH /app`, so the move updates the webhook URL with
    `PATCH /app/hook/config`, and the owner pastes the callback URL on GitHub, confirmed by the
    first sign-in. It amends ADR-0021 and first-run-setup Stage 1.5 step 6, criterion 18, and
    SU-07;
  - a minimal webhook receiver until WP 1-23; the self-test is a redelivery.

  Recorded in first-run-setup Stage 2.
- **Built:**
  - `TRUSTED_PROXIES` on the main server, the per-client sign-in limit, and the client in the audit;
  - installation selection on GitHub's list, read back before it is stored;
  - `POST /api/webhooks/github` (signature over the raw body), the redelivery self-test, and the
    ADR-0036 proof with `tls_front` in `/readyz`;
  - `deploy/compose.front.yaml` and `deploy/Caddyfile.front`, and `TRUSTED_PROXIES` in
    `compose.yaml`.
- **Verified:**
  - `pnpm check` green locally (Windows): 360 unit and 99 integration tests, all run;
  - the flow through the `app` role with a fake GitHub (see the plan's progress entry), and the
    store's concurrent first deliveries;
  - the webhook signature against GitHub's documented test vector;
  - `Caddyfile.front` adapted by Caddy 2.11.9, and the merged `front` Compose config rendered (no
    Caddy ports);
  - the smoke test's new checks, syntax-checked here; they run in the CI `image` job.
  - **Not verified:** a real delivery from github.com, and the real tunnel.
- **Found and fixed:** a non-JSON webhook body failed the signature check instead of getting 415.
- **Docs:**
  - ADR-0039 and the ADR index; the ADR-0021 status pointer;
  - first-run-setup Stages 1.5, 2, and 3, the recovery table, criterion 18, and SU-07;
  - `security.md` §5, `deployment.md` §2, §3, and §4 C1, `operations.md` §3 and the recovery
    table, `data-model.md`, and `deploy/README.md`;
  - the plan.

### Landed this session (2026-11-29, WP 1-16b owner claim and sessions)

- **Owner decisions (2026-11-29):**
  - no email check;
  - install before the claim (`no_installation`);
  - installation selection and the self-test move to 1-16c.

  Recorded in first-run-setup Stage 3.
- **Built:**
  - **`store`:** migration 0010 (claim and login intents), the one-transaction claim, and
    sessions.
  - **`apps/server`:**
    - the OAuth calls (PKCE);
    - `AuthService`;
    - `POST /setup/api/claim` on loopback;
    - `GET /api/auth/github`, its callback, `POST /api/auth/github/claim`, `GET /api/auth/session`,
      and `POST /api/auth/logout` on the main server;
    - `__Host-` cookies, CSRF by exact Origin plus a derived token, owner-only sign-in;
    - path-only request logs on the main server;
    - `GET /`.
- **Verified:**
  - `pnpm check` green locally (Windows): 327 unit and 94 integration tests;
  - the claim and sign-in flow end to end through the `app` role, with a fake GitHub that checks
    PKCE: no installation, a bad verifier, a replayed state, four CSRF failures, the claim, a
    replayed confirmation, owner sign-in, a stranger refused, sign-out; no secret in logs or audit;
  - concurrent claims in the store: one wins, one refusal audited;
  - the smoke test's new checks, syntax-checked here; they run in the CI `image` job.
  - **Not verified:** the round trip with real github.com (owner action, above).
- **Found and fixed:**
  - the claim refusal's audit row was rolled back by its own throw;
  - WP 1-15b's Host-pinning check used `fetch`, which cannot send `Host`, so it passed without
    testing pinning. It now uses undici's `request`.
- **Docs:**
  - first-run-setup Stage 3;
  - `security.md` §5 (as built);
  - `deployment.md` §2 (routes);
  - `data-model.md` (`setup_intents`);
  - the plan.

### Landed this session (2026-11-29, WP 1-16a GitHub App)

- **Owner decisions (2026-11-29):**
  - WP 1-16 is three PRs;
  - the manifest callback is on the loopback setup listener (`deployment.md` §2 amended);
  - a minimal client pinned to `api.github.com` until WP 1-18.
- **Built:**
  - **`domain`:** the pinned surface and the manifest.
  - **`crypto`:** the App JWT.
  - **`store`:** migration 0009 `setup_intents`, and the `github_app` setting plus three sealed
    secrets.
  - **`apps/server`:**
    - the undici 8.13.1 client;
    - `POST /setup/api/github/manifest`, `GET /setup/github/manifest/callback`, and
      `POST /setup/api/github/app`;
    - `GET /setup`;
    - `github_app` in the setup state;
    - the origin is locked once the App exists.
- **Verified:**
  - `pnpm check` green locally (Windows): 321 unit and 88 integration tests;
  - the App step's integration tests: the manifest flow once, with the credentials opening under
    the key and their context only, and a replay refused; surface mismatch stores nothing; GitHub
    unreachable; manual entry checked against a JWT-verifying fake;
  - the smoke test's new phase, syntax-checked here; it runs in the CI `image` job.
  - **Not verified:** the round trip with github.com (needs the owner's account; the 1-16b exit).
- **Found and fixed:** Fastify's request log recorded the callback URL with the one-time manifest
  code and state. The setup listener now logs paths only.
- **Docs:**
  - first-run-setup Stage 2 (decisions and as-built);
  - `deployment.md` §2 (manifest callback);
  - `data-model.md` (`setup_intents`, `github_app`);
  - technical-approach §13 (undici);
  - the plan.

### Landed this session (2026-11-29, WP 1-15b bootstrap token and origin step)

- **Owner decisions (2026-11-29):**
  - the token travels in the body of every pre-claim setup POST until the claim (no setup cookie);
  - the pause lifts 15 minutes after the failure that started it, and is audited, logged at
    `error`, and shown in `/readyz`;
  - the app issues a token at start when none is live.

  Recorded in first-run-setup Stage 1.
- **`domain`:** the setup state machine, the next step, and the pause rule.
- **`crypto`:** the `jfs_` token and its SHA-256.
- **`contracts`:** the setup request schemas.
- **`store`:** migration 0008 `bootstrap_tokens`, and the setup state with compare-and-set and
  audit. Issue and check run under the instance-org lock, and the pause is derived from the audit
  log.
- **`apps/server`:**
  - `GET /setup/api/state`, `POST /setup/api/token`, and `POST /setup/api/origin`;
  - the loopback-`Host` (421) and cross-origin (403) guards;
  - per-peer and global limits;
  - the "resolves publicly" DNS check (`dns_unresolved`, `dns_private`, `dns_error`);
  - the boot token log line;
  - `main.js setup token` (rotation);
  - `setup` in the `/readyz` body.
- **Verified:**
  - `pnpm check` green locally (Windows): 286 unit and 81 integration tests;
  - the new integration tests: 10 store tests (including 10 concurrent wrong guesses giving exactly
    one pause) and 5 through the `app` role;
  - `scripts/compose-smoke-test.sh` has a setup-token phase. Syntax-checked here, **not yet run**:
    it runs in the CI `image` job.
- **Found and fixed:**
  - `now()` is the transaction's start time, so a request that waited for the lock ignored a
    pause committed meanwhile. It now uses `clock_timestamp()` under the lock;
  - Node's `BlockList` matched IPv4 against an IPv4-mapped IPv6 rule, which refused every IPv4
    address. Mapped addresses are now refused by prefix.
- **Docs:**
  - first-run-setup Stages 1 and 1.5 (decisions and as-built);
  - `data-model.md` (`bootstrap_tokens`, `setup_state`);
  - `deployment.md` §3 (the setup API) and the secrets table;
  - the implementation plan.
- **Open:** `setup disable` and `create-admin --recover` are not built (WP 1-17). The setup pages
  are WP 1-41.

### Landed this session (2026-11-28, WP 1-15a master key)

- **Owner decisions:**
  - WP 1-15 is two PRs;
  - the key file is one line of base64 (32 bytes);
  - `setup token` rotates, because the token is stored as a hash;
  - the pre-save DNS check is "resolves publicly". The last two are in first-run-setup, for 1-15b.
- **`crypto`:**
  - the key loader;
  - `MasterKey`, which never prints its bytes;
  - AES-256-GCM envelope encryption bound to `<org_id>/<kind>`;
  - `encryption_key_mismatch` versus an integrity error.

  100% coverage, gated at 90%.
- **`store`:** migration 0007 (`key_probe`, at most one per org) and `ensureKeyProbe`.
- **`contracts`:** `RoleEnvironmentSchema` (zod 4.6.7), replacing the hand parsing (TA §14).
- **`app`, `worker`:** the probe opens at start or the process refuses to run; `/readyz` has a
  `master_key` component.
- **`deploy`:** a `master_key` secret for `app` and `worker` only. `init-secrets.sh` writes it
  and prints its id.
- **Build guard:** the image build refuses a workspace package that would ship TypeScript.
- **Fixed:** the logger's verbose warning overwrote pino's `level` field.
- **Docs:**
  - technical-approach §3.9 and §14;
  - `security.md` §7, `data-model.md` (secrets), and `operations.md` §3 (`JURY_MASTER_KEY_FILE`);
  - `deployment.md` §3, first-run-setup Stages 1 and 1.5, `deploy/README.md`, and the plan.

### Landed earlier this session (2026-11-28, WP 1-14 Caddy and origin)

Merged into `dev` through PR #19 (merge `72df9c2`, CI green on all five jobs). ADR-0038 was accepted
by the owner on 2026-11-28.


- **Owner decisions:**
  - WP 1-14 is split: the origin plumbing now, the setup route with WP 1-15, and the `front` proof
    with WP 1-16;
  - `/readyz` reports the origin state in its body without failing readiness;
  - the app checks issuance with a TLS handshake to Caddy;
  - Pebble in CI proves the exit.
- **`domain`:** `parseOrigin`, with typed reasons for DEP-08 and DEP-10, and `hostOf`; a token
  bucket. 100% branch coverage.
- **`store`:** the `origin` setting, with compare-and-set, the race on the first insert as a
  conflict, and audit only for what changed (`origin.set`, `origin.changed`,
  `origin.tls_mode_set`). Validated on read and write.
- **`app`:**
  - `OriginService`: `PUBLIC_URL` freezes the origin, and the stored mode applies;
  - the `ask` endpoint: the origin only, in `caddy` mode, 5 per 2 minutes;
  - `Host` pinning (`421`, and `503 origin_unset`);
  - internal routes refuse proxied requests;
  - the TLS handshake check, and the origin state in `/readyz`.
- **ADR-0038 (accepted 2026-11-28):** Caddy 2.11 refuses `interval`, so the issuance limit is the app's alone.
  ADR-0021 has a status-line pointer.
- **The exit check:** the smoke test's Pebble phase. Renovate tracks the Pebble pin.
- **Docs:**
  - `deployment.md` §2 and §3 (the origin and TLS as built, and the reference Caddyfile);
  - `observability.md` §9 and first-run-setup Stage 1.5 (the `/readyz` decision);
  - technical-approach §3.13, and the plan.

### Landed earlier this session (2026-11-28, WP 1-13 Compose bundle)

Merged into `dev` through PR #18 (merge `3df3755`, CI green on all five jobs).


- **The bundle** (`deploy/`):
  - `compose.yaml`: `caddy`, `migrate`, `app`, `worker`, and `postgres`, with healthchecks, the
    start order, the setup port on host loopback only, named volumes, and file secrets;
  - three networks: `edge`, `internal` without egress on the pinned `172.28.0.0/24`, and `egress`
    for `app` and `worker`;
  - all five containers run with a read-only root filesystem, every capability dropped (`caddy`
    keeps `NET_BIND_SERVICE`), `no-new-privileges`, limits, and log rotation;
  - a minimal `Caddyfile` that issues no certificate until WP 1-14's `ask` endpoint, plus
    `.env.example` and `init-secrets.sh`.

  Compose ignores `uid`/`mode` for file secrets, so each secret file is owned by the container user
  that reads it (`deployment.md` §3, "The bundle as built").
- **The roles,** in the image:
  - `app`: Fastify 5.12.8 and pino 10.4.0, serving `/healthz` and `/readyz` (database, migrations at
    head, queue schema), and the setup listener on `SETUP_BIND`;
  - `worker`: the queue with its heartbeat, no tasks yet;
  - `healthcheck`: loopback HTTP only, because distroless has no curl.

  The image is 217.9 MB on amd64.
- **The exit check:** `scripts/compose-smoke-test.sh`, run by the CI `image` job on fresh amd64 and
  arm64 VMs.
- **Docs:** `deployment.md` §3 (as built), `operations.md` §3 (`ROLE` is not read),
  technical-approach §3.13 and §14, and the plan (progress and carried items).

### Landed earlier this session (2026-11-28, WP 1-12 image and spike S-B)

Merged into `dev` through PR #17 (merge `bce0f24`, CI green on all five jobs).


- **The image** (`Dockerfile`, `.dockerignore`):
  - a multi-stage build: `node:24-trixie-slim` builds, and `gcr.io/distroless/nodejs24-debian13:nonroot`
    runs, both pinned by multi-arch digest;
  - `pnpm run build` emits `dist/` (`tsconfig.build.json`, with `.ts` imports rewritten to `.js`);
  - `pnpm deploy --prod` assembles the server, and `scripts/apply-publish-config.ts` points the
    workspace packages at `dist` (pnpm 12's deploy keeps `files` but not `publishConfig.exports`;
    unit-tested);
  - the entrypoint is `node /app/dist/main.js <command>`, with a new dispatcher, `main.ts`, whose
    one command is `migrate`.

  Measured as the unpacked root filesystem: **207.6 MB on amd64 and 213.5 MB on arm64**. `migrate`
  ran as `nonroot` with a read-only root filesystem, all capabilities dropped, and the URL from a
  file secret: 6 migrations, then 0. The arm64 build ran under QEMU.
- **CI:** a new `image` job builds natively on `ubuntu-24.04` and `ubuntu-24.04-arm`, gates the
  size at 250 MB, and runs the read-only `migrate` smoke test twice.
- **Renovate:** regex managers for the Dockerfile base images (tag plus digest) and the CI
  `postgres` tag, checked against the files.
- **Spike S-B** ([note](../analysis/spikes/2026-11-28-tree-sitter-distroless.md)):
  - `web-tree-sitter` 0.27.2 and ten upstream grammar `.wasm` files run in the distroless image on
    amd64 and arm64, read-only and as `nonroot`, with identical results;
  - a 1 MB file parses in 153–311 ms on amd64, and 2.2–4.8 s on arm64 under QEMU (native arm64 is
    not measured);
  - the `.wasm` files are 15.9 MB, but the grammar packages are about 227 MB, so only the `.wasm`
    files ship;
  - TQ-1 stays distroless, and ADR-0026 is unchanged.
- **Found:** 31.1 MB of the image is `typescript`, a resolved optional peer of graphile-worker's
  `cosmiconfig`. Removing it is recommended before T0+ adds the grammars (S-B R4).
- **Docs:** technical-approach §3.8, §3.13, §12 (TQ-1), and §13; `deployment.md` (the `migrate`
  command); the spike index; and the plan.

### Landed earlier this session (2026-11-28, WP 1-11 step runner core)

Merged into `dev` through PR #16 (merge `150fd5f`, CI green on all three jobs). **M1.1 complete.**


- **`domain`:**
  - `canonicalJson`, RFC 8785 style, which refuses anything that is not JSON (lone surrogates,
    non-finite numbers, class instances);
  - `decideFailure`: `transient` and unknown errors retry while attempts remain, then fail with the
    job left permanently failed; `terminal` fails now; `budget` is `budget_stopped`; an abort is
    rethrown and never finished.

  11 tests, including fast-check properties, at 100% branch coverage.
- **`contracts`:** the `TurnStore` port.
- **`pipeline`:** `runTurn`:
  - start once, close older unfinished turns (R2), and check the abort and the generation before
    every step;
  - hash each step's input, read a finished step back, and record a new result with first write
    wins;
  - apply the retry policy.

  10 unit tests, including a fast-check property: with any sequence of crashes, every effect lands
  once and a step runs again only when a crash was inside it.
- **`store`:** `createTurnStore`, with 4 integration tests: tenant scoping, the first start time
  kept, first write wins with JSON arrays kept, token totals, a finished turn never reopened, and
  the R2 closing rules.
- **The exit test** (`apps/server`, real processes): a worker SIGKILLed inside step `b`; after the
  ADR-0037 release, another worker ran `b` again and then `c`. `a` did not run again, each effect
  landed once, and the turn completed with 21 tokens.
- **Docs:** `job-pipeline.md` ("The runner as built"), the `data-model.md` stop reasons,
  technical-approach §3.4, and the plan. R1 (`resolve` reads the pending inputs) and the per-step
  5 s abort are M1.5 work.

### Landed earlier this session (2026-11-28, WP 1-10 `JobQueue` port)

Merged into `dev` through PR #15 (merge `e4f7629`, CI green on all three jobs).


- **The port:** `JobQueue` in `contracts`, where port interfaces now live because `contracts` is
  the leaf that `pipeline` and the implementing packages both import. Every payload carries
  `org_id`, and `maxAttempts` is required.
- **The adapter:** `GraphileJobQueue` in `store`.
  - The serial key is `queue_name`, `coalesce` is `job_key <key>:pending` in replace mode,
    `enqueueTx` adds the job in a store transaction, `cancel` uses `remove_job`, and crons are
    registered with handlers.
  - Concurrency is 2 and the poll interval 1000 ms. The batch delays are 0, so a graceful stop
    writes the aborted job's failure.
  - Handlers get one abort signal for shutdown and fencing. `cleanup()` runs graphile-worker's queue
    GC.
- **`migrate`** also installs graphile-worker's schema. The generated types now cover `public` only.
- **ADR-0037 as built:**
  - a 30 s heartbeat in `worker_heartbeats`, and a worker fences itself when its row is released;
  - `releaseDeadWorkers` marks silent pools, **waits one heartbeat plus 5 s**, then force-unlocks
    what they still hold, so a slow but live worker stops before its job runs elsewhere;
  - found in graphile-worker's source: it completes a job by deleting it by id, whoever holds it
    (`dist/sql/completeJobs.js`), so a fenced handler that finishes anyway throws `FencedError`
    instead of completing.

  These refine how ADR-0037 is carried out; its order (mark, then unlock) and its "about 7 minutes"
  stand.
- **Docs:** `job-pipeline.md` (the port and adapter, settings, the cron task-name rule, cleanup, the
  debounce bound, the two-worker cron result, the release as built), `deployment.md` (more than one
  `worker` replica is safe for cron), technical-approach §3.3, §4 (where ports live), and §13
  (graphile-worker), and the plan.

### Landed earlier this session (2026-11-28, WP 1-09 store package)

Merged into `dev` through PR #14 (merge `e2ed831`, CI green on all three jobs).

**Owner decisions (2026-11-28):**

1. The Kysely types are checked in with a drift test; `AGENTS.md` names the one exception.
2. Audit deletes need a named reason, `retention` or `org_purge`.
3. WP 1-09 builds the tenant-scoped layer plus the artefact and audit repositories; the other
   repositories land with their features.

What landed:
- **Migration 0006:** `audit_events` triggers. `UPDATE` and `TRUNCATE` always fail, and `DELETE` only
  in a transaction that set `jury_forge.audit_delete` (SQLSTATE `JF001` otherwise).
- **`db.generated.ts`** (kysely-codegen 0.20.0, checked in), with a drift test that regenerates it and
  fails on any difference. It is excluded from Biome.
- **`createStore`:**
  - `forOrg(orgId)` filters reads, updates, and deletes by `org_id`, sets it on inserts (overwriting
    a smuggled one), and refuses an update to it;
  - `instance` serves the tables without `org_id`;
  - `transaction` refuses nesting, and `allowAuditDelete` works only inside a transaction;
  - `deleteExpiredArtefacts` serves the retention job.

  `TENANT_TABLES` is checked against both the types and the live catalog.
- **Repositories:** `putArtefact` and `getArtefact` (the 2 MiB cap is checked before the database,
  the size and SHA-256 are computed, an expiry in the future is required, and an expired artefact or
  one in another org returns null), and `appendAudit`.
- **The Q-051 `argparse` exception** in `licence-policy.json`: it landed early, because kysely-codegen
  brings the same package.
- **Docs:**
  - `AGENTS.md` (the codegen exception);
  - `data-model.md` (rule 6 and the conventions);
  - technical-approach §3.2 and §13;
  - `security.md` (T-12, now built, with its residual join risk; audit §10);
  - the plan, Q-051's closing row, and this file.
- **UUIDv7:** one generator, the SQL default; the store reads ids back with `returning`.

### Landed this session (2026-11-28, WP 1-08 migrations v0)

Merged into `dev` through PR #13 (merge `37649eb`, CI green on all three jobs).

- **Five SQL migrations** in `packages/store/migrations/`, run by node-pg-migrate 9.0.0 (verified
  live; technical-approach §13). They create the 30 MVP tables, the `uuid_v7()` function (the default
  of every `id`), and the unclaimed instance org (ADR-0035 decision 5).
  - **Conventions:** `org_id not null references orgs` and composite tenant keys on every tenant
    table; ownership edges cascade, references `NO ACTION`; enumerations are `text` with `CHECK`.
- **Code:** `migrate()` and `resolveDatabaseUrl()` in the store (`DATABASE_URL_FILE` or
  `DATABASE_URL`, never both; no error repeats the URL), and the entrypoint
  `apps/server/src/migrate.ts` (`up` only).
- **Docs:** `data-model.md` (the DDL is now the SQL; schema conventions; every MVP row aligned with
  the migrations), technical-approach §13 (node-pg-migrate), and the WP 1-08 progress note in the
  plan.
- **Modelling choices made in the SQL (recorded in `data-model.md`):**
  - `installations.app_secret_ids` was dropped: the App's credentials are instance settings plus
    `secrets` rows.
  - `model_probes` keys on `provider_model_id`.
  - Bindings use `repository_id`, and a null `reviewer_version_id` follows the active version.
  - `session_turns` gains `stop_reason` and the trigger value `ui`.
  - `finding_feedback` gains `id` and `author_login`.
  - The budget and usage `scope_id` columns are text.
- **Open, not blocking:** the docs name no currency for prices and costs; the schema assumes one
  per instance.

### Landed this session (2026-11-28, spike S-A)

[Spike S-A](../analysis/spikes/2026-11-28-queue-serialization-debounce.md) ran graphile-worker 0.18.0
and pg-boss 12.38.2 behind one throwaway `JobQueue` port on PostgreSQL 17.12, with two worker
processes, ten experiments, and synthetic payloads only.

- **Criterion met; graphile-worker stays; no ADR amended.** 0 same-session overlaps in 4,000 job
  runs on both libraries; 20 concurrent triggers per session became exactly one turn; a rolled-back
  enqueue never ran; cron fired 3 of 3 ticks once with two workers. The pg-boss adapter fits the
  same port.
- **Found (graphile-worker):**
  - A crashed worker's lock and its session's queue are held for **4 hours**, hard-coded.
  - A default graceful stop loses the aborted job's failure write, with the same effect; batch
    delays of 0 fixed it.
  - A trigger during a running turn removes that turn's retries.
  - Queue order is `priority, run_at`, not insertion.
  - Per-session queue rows accumulate (pickup p95 7 ms → 284 ms at 100,000) until `cleanup` runs.
  - Its tree includes `argparse` 2.0.1 (Python-2.0), which `licence-policy.json` does not allow.
- **Found (pg-boss):** `key_strict_fifo` serializes, but a permanently failed job blocks its
  session; the default polling drained 500 jobs in 30.7 s (3.8 s tuned); crash recovery took 60 s.
- **Docs changed:** [`job-pipeline.md`](../architecture/job-pipeline.md) (ordering, debounce while
  running, the pg-boss proof, housekeeping, crash and graceful-stop behaviour, three failure-matrix
  rows), technical-approach §3.3 (a dated S-A note), the spike index, WP 1-06 and the S-A carry-over
  list in [`implementation-plan.md`](implementation-plan.md), and two new questions, Q-051 and Q-052, in
  [`open-questions.md`](../analysis/open-questions.md). The spike changed no ADR or spec; both questions
  were closed later the same day (below).

### Landed this session (2026-11-28, Cloudflare Tunnel ingress)

**Owner (2026-11-28):** the first install is a test instance on the owner's 1 vCPU / 4 GB VPS, one
repository at a time, behind a Cloudflare Tunnel; document the tunnel as a supported ingress. The VPS
is below the 2 vCPU floor (Q-048), which stays as it is; the install gives the first real numbers.

- **[`deployment.md` §4 C1](../architecture/deployment.md#c1-outbound-tunnel-cloudflare-tunnel-as-the-worked-example):**
  an outbound tunnel as a model C variant, with Cloudflare Tunnel as the example. It covers:
  - the ADR-0001 boundary (an operator-chosen ingress, not a product dependency) and the privacy
    trade-off (the edge sees inbound traffic in plain text);
  - an illustrative `cloudflared` service with `--token-file`, and a plain-HTTP Caddyfile that trusts
    only the pinned `edge` subnet;
  - the `Host` header setting, Bot Fight Mode (off for the zone), and keeping Access and challenges
    off the GitHub paths;
  - the request-body limit and the 125 s proxy read timeout.
  The facts were checked against Cloudflare's and Caddy's documentation on 2026-11-28; nothing was
  run.
- **New DEP-13:** the approved `first-run-setup` spec's post-save TLS check waits for Caddy to issue a
  certificate, which never happens when TLS ends in front. Decided the same day by ADR-0036 (below).
- **`operations.md`:** three tunnel troubleshooting rows, and the crashed-job row now states the
  4-hour lock from spike S-A.

### Landed this session (2026-11-28, gaps closed)

**Owner (2026-11-28):** close the three open gaps with their recorded defaults, consistent with the
Cloudflare Tunnel decision, then merge this branch into `dev`.

- **Q-051 closed:** `argparse` 2.0.1 (Python-2.0) gets a named `scope: all` exception in
  `licence-policy.json`, with its reason, in the WP 1-10 pull request that adds graphile-worker.
  Python-2.0 is not added to the allowlist (technical-approach §13).
- **Q-052 closed by [ADR-0037](../decisions/ADR-0037-dead-worker-lock-release.md):**
  - every worker process writes a heartbeat every 30 s to a new instance-level table,
    `worker_heartbeats`;
  - the 5-minute stuck-turn sweep fences any pool silent for 2 minutes, then calls
    `forceUnlockWorkers`; a fenced worker aborts its jobs and exits;
  - a crashed worker's sessions resume within about 7 minutes instead of 4 hours.

  It adds fencing to the recorded default, so that a slow but live worker cannot run a session's
  turn at the same time as its retry. It amends ADR-0035's exception list (status-line pointer
  added) and technical-approach §3.2 and §3.3.
- **DEP-13 closed by [ADR-0036](../decisions/ADR-0036-tls-terminated-in-front.md):**
  - the "I terminate TLS in front" confirmation sets a `front` TLS mode, and setup no longer
    waits for Caddy to issue;
  - `ready` needs the signed webhook delivery that setup already requires, plus `insecure_ssl` =
    `0` on the App's webhook (`GET /app/hook/config`), so GitHub's certificate check proves the
    path.

  **Changed from the recorded default:** that default was a request from the instance to its own
  origin. It was rejected because it needs NAT hairpinning and an egress exception; the intent (skip
  Caddy issuance, prove that HTTPS reaches this instance) is kept. It amends ADR-0021 (status-line
  pointer added) and the approved `first-run-setup` MVP rows: Stage 1.5, `/readyz`, Stage 2, the
  failure table, the security notes, and a new criterion 23. The owner approved this with the
  instruction to close the gaps.
- **Also updated:**
  - `data-model.md`: rule 1, rule 4, the `worker_heartbeats` row, and the TLS mode in
    `instance_settings`;
  - `job-pipeline.md` (two failure-matrix rows), `operations.md` (two rows), and
    `deployment.md` (C1 setup, DEP-13);
  - the WP carry-over list (WP 1-08, 1-10, 1-14, 1-28a), the ADR index, `overview.md`, the spike
    index, and `open-questions.md`.

### Landed earlier this session (2026-11-28, readiness review)

A full pass over the docs, the plan, and the gates against the approved MVP specs and
technical-approach found MVP work that no work package owned, and a G1 checklist that asked for
v1 behaviour. Fixed in [`implementation-plan.md`](implementation-plan.md) and
[`quality-gates.md`](quality-gates.md):

- **WP 1-26a (new), router, bindings, and fallback:** G1 and the approved `agentic-review-sessions`
  §6 require bindings, the router's reasons, and the configuration fallback; no WP built them.
- **WP 1-28a (new), MVP maintenance crons:** the stuck-turn sweep and catalog refresh (MVP since the
  audit Q-D decision) and the daily retention job (MVP in `job-pipeline.md`) had no WP.
- **WP 1-10:** now includes the two-worker cron test (audit Q-E); until it passes, only one `worker`
  replica is documented as safe.
- **WP 1-28:** the reconciler covers the `jury:pr-review` label only; the PR-checkbox trigger is v1
  (WP 2-32). The reconciler is built in the MVP ahead of its v1 capability row.
- **G1:** "Stack ADRs accepted" ticked with evidence; `auto` removed (v1, gated at G2); "tool call"
  records replaced by step records and the router's reasons (tool calls are v1.1); a stuck-turn
  sweep row added; `npm run check` → `pnpm check`.
- **Tracker drift:** this file's "Blocked by" and open-question list, the decision table (ADR-0033),
  the `overview.md` decision table (ADR-0031–0033), and the `AGENTS.md` phase line.

**Decided (the owner delegated both decisions, 2026-11-28):**

1. **[ADR-0034](../decisions/ADR-0034-adr-amendments.md), how an accepted ADR changes.** An accepted
   ADR's body is frozen. A change to its decision is a new ADR with `Amends:` (partial) or
   `Supersedes:` (whole), and the older ADR gets only a dated status-line pointer. The
   [ADR index](../decisions/README.md) gains an **Amended by** column. "Accepted as amended" is
   retired as a status: ADR-0010 and ADR-0022 now read `accepted` with pointers. The missing pointers
   were added to ADR-0008, ADR-0014, ADR-0016, ADR-0018, ADR-0023, and ADR-0026. Earlier in-place body
   edits are not reverted. The rule is propagated to `AGENTS.md` (rule 3, "stop on contradiction"),
   the ADR template in `ways-of-working.md`, the `docs-editor` agent, and the `architecture-decisions`
   skill.
2. **[ADR-0035](../decisions/ADR-0035-tenant-key-on-every-table.md), the tenant key.** `org_id NOT
   NULL` goes on every tenant-owned table, with composite tenant foreign keys
   `(org_id, parent_id) → parent (org_id, id)`, so the database refuses a cross-tenant link.
   - The exceptions are `users` and `user_sessions` (instance-level identity), graphile-worker's
     schema, and the migration table.
   - The first migration creates the unclaimed instance org, so rows written before the owner claim
     have a tenant. Every job payload carries `org_id`.
   - Propagated to `data-model.md` (rule 1, `orgs`, `users`, `user_sessions`), technical-approach
     §3.2, `security.md` T-12, WP 1-08 and WP 1-09, and the ADR-0008 and ADR-0026 status lines.

### Landed earlier this session (2026-11-28, development-readiness check)

A final sanity check before development continues. **The six MVP-gate specs are approved** for
their MVP-tier rows, so M1.1 onward is unblocked.

**Owner decisions (2026-11-28):**

1. **MVP-gate specs approved:** `first-run-setup`, `provider-model-discovery`,
   `agentic-review-sessions`, `review-progress-and-completion`, `large-pr-handling`, and
   `session-capacity-and-visibility`, MVP-tier rows only. Each header and the
   [specs index](../product/specs/README.md) record it.
2. **Q-031 per-turn caps:** output ≤ 4,000 tokens per model call; input ≤ min(70 % of the model's
   context, 100k tokens); ≤ 10 min per turn. Recorded in technical-approach §14 and
   `capabilities.md`.
3. **Comment volume ([ADR-0033](../decisions/ADR-0033-comment-volume.md), closes SF-01):** no default
   noise budget. Reviewers are kept focused by how they are defined. An optional repo cap
   (`review.max_inline_comments`, replacing `noise.budget` in technical-approach §14) and a fixed
   50-comment safety ceiling against injected or runaway output; `critical` always inline; nothing
   dropped silently. ADR-0025 and ADR-0032 status lines point to it; S3, `capabilities.md`, the
   architecture docs, and WP 2-15 follow it.
4. **Q-049 and Q-050 defaults confirmed** and moved to "Closed by the owner (2026-11-28)" in
   [`open-questions.md`](../analysis/open-questions.md); ADR-0028's status line notes Q-049.

**Doc alignment:**

- The stalled-session rule in `scope.md`, `roadmap.md`, `quality-gates.md` (G2), and WP 2-14 still
  said "archived after 30 days". It now follows the 2026-11-27 decision (`needs human` at 7 days,
  out of the default inbox at 30, archived only on PR merge/close). `agentic-review-sessions` no
  longer archives on "retention expiry", and AG-07 (90-day session retention) is closed by Q-046
  (1 year).

5. **S-C (WP 1-07) closed** on the 2026-11-27 CommandCode result. The OpenAI-compatible path is
   enough to freeze the gateway interface for the MVP. Ollama and a Claude model are skipped for now.
   This narrows the spike, not the product: Anthropic-compatible and local providers stay required
   (AGENTS.md non-negotiable 7), and the capability probe (ADR-0029, WP 1-19a) tests each provider and
   model before it can be bound. CommandCode's public catalog lists 12 Claude models on `/messages`, so
   the Anthropic check can run later with the same key.

**Local validation (2026-11-28):** with Docker running, `pnpm check` exits 0 here: typecheck, Biome,
dependency rules, licences, 28 unit tests, and the integration test against a real PostgreSQL 17
container.

**Tooling fix:** `pnpm check` failed on this machine because the integration glob
`**/*.int.test.ts` also matched a leftover checkout in `.claude/worktrees/`. The integration project
now includes only `apps/*/src`, `packages/*/src`, and `scripts/`, the same roots as the unit project.
`pnpm check` then passed locally (integration tests skipped: Docker was not running; CI runs them).

### Landed this session (2026-11-28, architecture audit and alignment)

The [architecture audit](../analysis/architecture-audit-2026-11-28.md) read every document in
`docs/architecture/` against technical-approach (ADR-0026) and the accepted ADRs. It recorded about
80 findings and fixed all of them except two decisions for the owner. No accepted ADR body was
changed.

- **Runtime:** a thin turn runner, not LangGraph (ADR-0010 as amended); the chair is code and the
  verifier is a non-voting call in every v1 review (ADR-0025 §4). This replaced "LangGraph
  recommended", "optional chair model call", and "optional verifier" in `overview`, `components`,
  `agentic-review`, `ai-pipeline`, and `extensibility`.
- **Queue:** [`job-pipeline.md`](../architecture/job-pipeline.md) was rebuilt on graphile-worker:
  the TA §3.3 jobs, per-session `queue_name`, `job_key` debounce, cron in `worker`, permanently
  failed jobs instead of a DLQ table, and the step list of TA §3.4.
- **Data model:** [`data-model.md`](../architecture/data-model.md) was rebuilt on the TA §17 tables
  with a tier per table (MVP, v1, v1.1, v1.2). The `runs`/`run_steps`/`jobs`/`outbox`/`agent_*` model
  is gone; RLS is not used in v1; retention is 30 days raw (Q-046). **TA §17 amended:**
  `reviewer_repo_bindings` (the MVP specs need it) and `model_probes` (ADR-0029) were added.
- **Security:** no RLS and no KMS in v1 (the KEK file); sessions idle 8 h / absolute 7 d; API tokens,
  OIDC, and the wider roles tiered v1.2; two closed open decisions marked closed.
- **Observability:** metrics and trace steps follow TA §3.12 and §3.4; `/readyz` no longer checks
  object storage.
- **Outside `docs/architecture/`:** G1 in `quality-gates.md` names the real containers;
  `roadmap.md`, `capabilities.md` (Helm, queue, artefact, and Compose rows), `principles.md`, the
  `repo-knowledge-graph` spec (no Redis, artefacts in Postgres), and "janitor" in two specs and
  `success.md` (wording only). `decisions/README.md` no longer says the stack ADRs "stay proposed".
- **New [ADR-0031](../decisions/ADR-0031-helm-chart-runtime-shape.md) (accepted by the owner,
  2026-11-28; audit Q-B):** the v1.2 Helm chart runs the Compose roles (`app`, `worker` with cron, a
  migration Job); no scheduler Deployment. ADR-0022's status line now points to it.

**Owner decision (2026-11-28): [ADR-0032](../decisions/ADR-0032-finding-severity-scale.md)**, audit
Q-A. The finding severity scale is `critical`/`high`/`medium`/`low`, the same words as the risk
score. The chair's ranking weights are 8/4/2/1, fixed in v1 and printed in the receipt. SARIF maps
critical/high → `error`, medium → `warning`, low → `note`. The `jury-output` spec and `ai-pipeline.md`
point to it.

**Owner decision (2026-11-28): ADR-0031 accepted** (audit Q-B). Its cron premise depends on the
M1.1 two-worker test (Q-E).

**Owner decision (2026-11-28), audit Q-D:** technical-approach §3.3 gains two MVP cron jobs.

- A stuck-turn sweep every 5 min. A turn `running` for more than 20 min (configurable; RP-03 is
  now decided) is failed, and its Check Run is completed with the reason.
- A daily catalog refresh.

Abandoned setup is not a cron job: `/metrics` (`jf_setup_incomplete_seconds`) and `doctor` (after
7 days) report it. The cron lists in `job-pipeline`, `components`, `operations`, `deployment`, and
`overview` match it, and the summaries in `agentic-review` and ADR-0031 point to §3.3.

**Owner decision (2026-11-28), audit Q-F:** when the verifier fails (after retries, or at
`finish=length`), nothing is published. The turn fails as `verifier_unavailable` and is retryable;
the Check Run follows the provider-failure rule (`neutral`, or `failure` under a blocking gate); and
a retry re-runs only `verify`. This is recorded in `jury-output` §5 (with a v1 acceptance
criterion), `review-progress-and-completion` §5, `ai-pipeline`, and `job-pipeline`. The same pass
fixed `jury-output`'s stale "if the chair fails, publish anyway" rule: the chair is code, so its
failure is an internal error that fails visibly.

**Still open from the audit:** only Q-E, the two-worker cron test, which is a task for M1.1 and
needs no decision.

### Landed earlier this session (2026-11-28, deployment and operations rewrite)

[`deployment.md`](../architecture/deployment.md) and [`operations.md`](../architecture/operations.md)
were rewritten to match the accepted v1 stack ([`technical-approach.md`](../architecture/technical-approach.md),
ADR-0026), and both drift notes are gone. No ADR or spec was changed.

- **Topology:** four containers (`caddy`, `app`, `worker`, `postgres`) plus the one-shot `migrate`,
  one image for `migrate`/`app`/`worker`. The Compose example gains the `migrate` service,
  `depends_on: service_completed_successfully`, `postgres:17`, and named volumes; the `scheduler`
  service is gone.
- **Removed from v1:** Redis, MinIO/S3, the artefact volume, `OBJECT_STORAGE_*`, object-storage
  backups, and the separate scheduler. Artefacts are bounded `bytea` in Postgres, so one `pg_dump`
  covers all durable state; the master key is backed up separately (`--include-key` opt-in, TQ-3).
  Cron (reconciler, retention, stalled sessions, reaction poll) runs inside `worker`.
- **Helm is v1.2** (model E, DEP-11, DEP-12, the operations matrix); the v1 install commands for the
  chart are removed. Air-gapped (F) is "not in v1".
- **Environment:** only the technical-approach §14 names; `NO_PROXY` and the knowledge-pack body cap
  were dropped. The retired names appear once, in `operations.md` §3, marked "none in v1".
- **Added from accepted documents:** the ADR-0030 `local` provider egress exception and its
  `doctor` and troubleshooting rows; the Q-048 hardware floor row in sizing; the receipt signing key
  row in secrets; the `doctor` checks from technical-approach §3.12 and first-run-setup criterion 2.
- **Kept:** the loopback setup listener, the pinned Compose subnet for `TRUSTED_PROXIES`,
  file-based secrets, Caddy on-demand TLS, the public-surface section, and the section numbering
  that other documents link to. The Helm anchor changed to `deployment.md#e-kubernetes-and-helm-v12`,
  and its one inbound link was updated.

**Follow-ups found (all since fixed by the architecture alignment above; the ADR-0022 chart list is
amended by ADR-0031):**

- Other documents still describe a separate scheduler, Redis, or MinIO as v1:
  `architecture/agentic-review.md` (around line 246), `architecture/components.md` §12,
  `architecture/overview.md` (around lines 73 and 78), `delivery/quality-gates.md` G1 (around line 45),
  `delivery/roadmap.md` (around line 43), `product/capabilities.md` (the Helm row, around line 247), and
  `product/specs/repo-knowledge-graph.md` (around line 127, Redis cache).
- The **bodies** of ADR-0003, ADR-0004, ADR-0006, and ADR-0022 predate technical-approach: they still
  name a scheduler, Redis/MinIO, object storage, Postgres 16+, and (ADR-0004) row-level security,
  which technical-approach §3.2 does not use in v1. Their status lines carry the amendments, so the
  rewrite follows those. ADR-0022's chart component list (a separate scheduler Deployment) needs a
  superseding decision before the v1.2 chart is specified.
- Before more than one `worker` replica is documented as safe for cron, an M1.1 integration test
  must show that graphile-worker fires each cron tick once across two workers.

### Landed earlier this session (2026-11-27, MVP spec review)

The six MVP-gate specs were reviewed against the accepted ADRs and revised. **None is approved yet**;
each header and the [specs index](../product/specs/README.md) say "revised, awaiting owner approval".

- **Every spec now has a release-tier section**, and the acceptance criteria carry their tier, so
  approving a spec for the MVP approves only its MVP rows.
- **first-run-setup:** environment variables and secrets match technical-approach §14
  (`JURY_MASTER_KEY_FILE`, no session secret, no `BOOTSTRAP_TOKEN` override, no egress-allowlist
  variable); no object storage in v1; the bootstrap token is never in a URL; the capability probe
  (ADR-0029) gates Stage 5; evaluation mode (criterion 11) is after G1; Helm is v1.2; F-042 and
  F-013 replace the "F-0xx" placeholders.
- **provider-model-discovery:** the `local` kind follows the new ADR-0030; owner-only provider
  management (ADR-0028); master key, not KMS; the registry is the bundled snapshot with no default
  fetch; the signed manifest is untiered (MVP rejects providers without `/models`); Non-goals,
  Metrics, Rollout, and SSRF/local criteria added.
- **agentic-review-sessions:** ADR-0010 as amended (no harness); **PR review runs no model tool
  loop** (the tool table is the v1.1 branch-review set); capability labels are v1.2;
  `.jury-forge.yml` uses the §14 keys and is read from the base SHA; a comment never creates a
  session; a mention is a reply turn; `pull_request_review` and default-branch `push` are v1.1 event
  expansions; a manual request never bypasses bindings; the 2026-11-15 idea list is an untiered
  appendix; AG-01 and AG-08 closed.
- **review-progress-and-completion:** Check Run on open only in bound repos and never on forks;
  failure conclusions per decision 4; the placeholder is found only among the App's own comments; a
  security section; the large-PR estimate goes into the placeholder.
- **large-pr-handling:** aligned to ADR-0025 §2 (states, deterministic fitting); the 100 %
  no-clean-result rule is fixed in the MVP; split/continuation/threshold untiered; Rollout fixed.
- **session-capacity-and-visibility:** one lifecycle (the data-model states); open PRs' sessions are
  never archived; ADR-0024 hard budgets plus ADR-0015's soft quota and loop guard (Q-050); a v1
  owner/maintainer/reader table; reply rights per ADR-0024; pricing points to the provider spec.
- **New [ADR-0030](../decisions/ADR-0030-local-provider-egress.md)** (egress rule for local model
  servers), indexed; ADR-0011's status line, technical-approach §3.11, and `security.md` point to it.
- **technical-approach §14 amended:** `TRUSTED_PROXIES` and `DATABASE_URL_FILE` added (see decision
  1); retired variable names listed.
- **`deployment.md` and `operations.md`:** the Compose example, the secrets table, the environment
  table, and the support matrix now match technical-approach; a drift note marks the remaining
  Redis/MinIO/S3/Helm-in-v1 passages, which still need a full rewrite.
- **New Q-050** in [`open-questions.md`](../analysis/open-questions.md).

**Owner decisions (2026-11-27, "fix with defaults"):** each default was checked against the
accepted ADRs before it was applied; three were changed because the literal default would have
conflicted with an ADR or weakened the product.

1. **Environment variables:** technical-approach §14 is the list. **Changed:** `TRUSTED_PROXIES`
   and `DATABASE_URL_FILE` were *added* to §14 instead of moved to the database: the app needs the
   trusted proxy before any setup state exists, or every pre-auth rate limit collapses into the
   proxy's single IP, and a `DATABASE_URL` value in the environment leaks the password.
2. **Mentions:** **changed.** A mention cannot be a review trigger (ADR-0013 names the Check Run
   action and the label only). An `@jury-forge` mention from a repo-write user is a **reply turn** in
   an existing session (ADR-0024 §1); it never starts a review and gets no placeholder.
3. **Check Run on PR open:** only in repos with an enabled binding, never on a fork PR. Applied as
   proposed.
4. **Provider outage:** **changed.** `neutral` with the remedy under the default `gate: neutral` (and
   always in the MVP), but `failure` when a repo opted into a blocking gate (v1): GitHub counts
   `neutral` as passing a required check, so the literal default would merge unreviewed code during an
   outage.
5. **Local models:** applied as proposed, but it contradicts ADR-0011's accepted egress rule, so it
   is recorded as **ADR-0030** (owner-only, the exact host pinned, plain HTTP only to loopback/private
   addresses, metadata and link-local always blocked, the instance's own listeners refused). Its
   safeguards were drafted in this pass and are open to amendment.
6. **Stalled sessions:** a session is archived only when its PR closes; after 30 days waiting it is
   marked `needs human`. Applied as proposed; it matches ADR-0015 ("archive only after PR close").
7. **Model registry:** the bundled snapshot, no default fetch; a signed refresh is opt-in and
   untiered. Applied as proposed.

### Landed earlier this session (2026-11-27, M1.0 walking skeleton)

Merged into `dev` through PR #5 (`feat/walking-skeleton`, commit `769bc1c`, merge `1182ff7`); no
product behaviour, only the skeleton and the checks.

- **WP 1-01, workspace:** pnpm workspace with `apps/{server,web,cli}` and
  `packages/{contracts,domain,pipeline,gateway,forge,parsing,store,crypto,testkit}` per
  technical-approach §4, each a typed placeholder. `tsconfig.json` (strict, `nodenext`,
  `erasableSyntaxOnly`), `biome.json`, `.editorconfig`, `.node-version`. Exact versions only;
  dependency install scripts are denied (`allowBuilds`).
- **WP 1-02, import boundaries:** `.dependency-cruiser.cjs` enforces the §4 rule (`domain` →
  `contracts` only and no I/O modules; `contracts` is a leaf; `pipeline` does not import
  gateway/forge/store/crypto; `testkit` only from tests; no cycles, no undeclared or
  unresolvable imports). `scripts/dependency-rules.test.ts` runs the real rules over deliberate
  violations in `scripts/fixtures/boundaries/` and expects exactly those four.
- **WP 1-03, test harness:** vitest projects `unit` and `integration`, v8 coverage with the
  `packages/domain` ≥ 90 % threshold, fast-check, and `@jury-forge/testkit` with a PostgreSQL 17
  container helper. A missing container runtime skips integration tests with a warning locally
  and **fails** in CI.
- **WP 1-04, licences and supply chain:** `scripts/check-licences.ts` + `licence-policy.json`
  (see technical-approach §13 for why not `license-checker`), with unit, property, and CLI tests
  that a BUSL-1.1 or SSPL-1.0 dependency fails. `renovate.json`: grouped weekly updates, pinned
  ranges and action digests, PostgreSQL held below 18.
- **WP 1-05, CI:** `.github/workflows/ci.yml` with three jobs: `pnpm check` on linux/amd64,
  typecheck + unit on linux/arm64, and the TypeScript 5.9.3 fallback typecheck. Actions are
  pinned to commit SHAs; `contents: read` only.
- **Found:** dependency-cruiser cannot use TypeScript 7.0's API and passed silently on 0 modules.
  Fixed with a private TS 5.9.3 for it (`packageExtensions`) and guarded by the fixture test.
- **Docs:** `AGENTS.md` and `README.md` phase lines, `CONTRIBUTING.md` checks,
  technical-approach §3.14 and §13 (verified tool versions), and the M1.0 progress note in
  `implementation-plan.md`.

### Earlier this session (2026-11-27, docs and capabilities review)

A review after G0 found that the 2026-11-16 consistency pass had covered only T0/T0+ wording.
Fixed in this pass:

- **`capabilities.md` §0 added:** 33 v1 trust-loop rows (verifier, chair, presets, model roles,
  T0+, instruction files, evidence ingest, conventions pack, ADR-0024, appeal, verified-fixed, noise budget, risk
  score, charges, fix handoff, merge gate, reactions, repo memory, signed receipt, egress preview,
  retention, checkbox trigger, bot-author defaults, reconciler, sizing floor, injection corpus),
  each with its source. Four rows have no spec section yet and are marked *spec gap*.
- **Row tiers aligned with the tier table:** 55 rows in §2–§12 now carry MVP / v1 / v1.1 /
  v1.2 instead of a bare `Planned` or `v1.x`. Fixed rows that contradicted it: resolution policy
  (was MVP with SME/admin override), provider fallback (was Deferred), the benchmark (Phase 3 +
  v1.1 replay UI), the chair (code, not configurable), the competitor teardown (Done). The
  status key gained Rejected, Done, and *(partial)*.
- **Backlog promotions recorded** (§13, the specs README, and five spec headers): B-04 → MVP
  (Q-040), B-03 and the B-07 reviewer client → v1.1, B-02 and B-06 → v1.2; B-01, B-05, B-08 stay
  backlog.
- **Conventions pack:** `scope.md` now has the one v1 org conventions pack that ADR-0017/0023 and
  WP 2-34 already had; the deferred row covers only further packs.
- **`standout-features.md`:** S6 split (egress preview v1, replay Phase 3 internal / v1.1 UI);
  SF-04 closed by Q-045; S1–S6 vs S7–S13 labelled.
- **`security.md` §6:** v1 role note (owner/maintainer/reader; the other columns are v1.2); the
  "Enable repositories" row renamed to reviewer binding (ADR-0013).

**Owner decisions (2026-11-27):**

1. **Instruction files → the S11 set** ([ADR-0027](../decisions/ADR-0027-instruction-files.md)):
   six file types from the base SHA, capped, trust-labelled, on by default (closes KN-01), MVP.
   Amends Q-032. Propagated to `scope.md`, `capabilities.md`, `knowledge-system.md`,
   `standout-features.md`, Q-032, ADR-0017/0023 status lines, and the ADR indexes.
2. **Spec approval → per milestone.** The six MVP specs are marked *MVP gate* and must be approved
   before Phase 1b work that implements them; every other spec is approved before its milestone.
   Recorded in [`../product/specs/README.md`](../product/specs/README.md). No spec is approved yet.
3. **Maintainer rights → override, owner decides critical**
   ([ADR-0028](../decisions/ADR-0028-v1-resolution-rights.md)): in v1 a maintainer accepts,
   dismisses, and reopens; only the owner dismisses or resolves a `critical` finding. Amends
   ADR-0012 and Q-028. Propagated to `scope.md`, `v1-ui.md`, `jury-output.md`, `security.md` §6,
   `agentic-review-sessions.md`,
   `capabilities.md`, and Q-028. New **Q-049** records the default for GitHub-native resolves of
   critical findings and the merge gate.

**Spike: CommandCode discovery + structured output (2026-11-27)** —
[`../analysis/spikes/2026-11-27-commandcode-structured-output.md`](../analysis/spikes/2026-11-27-commandcode-structured-output.md),
run with the owner's key on `deepseek/deepseek-v4.1-flash`; throwaway code outside the repository.

- CommandCode `/models` answers 200 **without a key**, so it cannot validate one; it has no pricing
  and no capability flags. `provider-model-discovery.md` §1 now validates with an authenticated
  minimal call.
- Structured output, 108 trials: the forced-tool mode on `/messages` was 18/18 valid; `json_schema`
  on `/chat/completions` was 16/18, with a whitespace runaway to the token cap on empty results;
  `output_format` on `/messages` appears to be ignored (0/18); prompt-only JSON needed one repair in
  about 20 % of trials.
- WP 1-07 is only partly done: Ollama and Anthropic-native models are not covered.

**Capability review against the spike (2026-11-27):** a row-by-row pass over `capabilities.md`.
Reworked: structured output (probe-chosen mode, MVP), tool use (v1.1; a forced tool is only a
structured-output mode in PR review), hard caps (reasoning tokens, `finish=length`), cost budgets
and presets (registry/admin prices; "cost unknown"), model roles (reasoning share, caching
confirmed), local servers and streaming (untested; probe first), capability registry (claims until
probed), rate limits (classify errors by status), diagnostics (last probe). Also S7 in
`standout-features.md`, Q-031 evidence, and `provider-model-discovery.md` pricing and catalog rows.

**Model capability probes (owner decision, 2026-11-27)** —
[ADR-0029](../decisions/ADR-0029-model-capability-probes.md): before a model is bound, a budgeted
probe on synthetic fixtures checks auth with a real call, picks the structured-output mode that
works, and records reasoning share and caching; `finish=length` is a failure, not a repair. MVP.
Propagated to `capabilities.md`, `scope.md`, `provider-model-discovery.md` (§2.1, binding, API, UI,
acceptance), `technical-approach.md` §3.4, `ai-pipeline.md`, `components.md`, `data-model.md`
(`model_probes`), `implementation-plan.md` (WP 1-19a, 1-07, 1-20), G1 in `quality-gates.md`, the
glossary (also removed a stale duplicate "Coverage manifest" entry), ADR-0011/0026 status lines,
and the ADR indexes. New [`../analysis/spikes/README.md`](../analysis/spikes/README.md): spike
index, S-A…S-E status, Mermaid charts of the results, and how to run a spike. The pre-v1 quality
spike stays dropped (ADR-0023).

Also noted, not changed: ADRs are amended in place (`accepted as amended`, edited status lines),
while `AGENTS.md` and `decisions/README.md` say to supersede; the status list has no `amended`.
*(Decided 2026-11-28 by ADR-0034.)*

### Earlier: 2026-11-16 consistency pass

- **T0+ propagated.** ADR-0025 now names what it amends (ADR-0007, 0011, 0014, 0016, 0018, 0019,
  0023) and states its tier: the MVP stays strict T0, T0+ ships in v1. Fifteen documents that said
  "strict T0 / no repository file reads" now say diff-only with **no file outside the diff read**:
  `ADR-0007`, `ADR-0014`, `ADR-0016`, `ADR-0018`, `ADR-0019` (note only), `ai-pipeline.md`,
  `overview.md`, `agentic-review.md`, `quality-gates.md`, `capabilities.md`, `glossary.md`,
  `agentic-review-sessions.md`, `reviewer-assignment-and-roles.md`, `pr-walkthrough.md`,
  `knowledge-system.md`.
- **Open questions closed.** Q-028 and Q-032–Q-048 moved to a "Closed at G0" table that keeps the
  IDs and names the document each decision lives in. A second pass closed the questions an accepted
  ADR had already answered (Q-002–Q-009, Q-012–Q-016, Q-019, Q-021–Q-027, Q-029) into a
  "Closed at Phase 1a and earlier" table. Eight questions remain open — Q-001, Q-010, Q-011, Q-017,
  Q-018, Q-020, Q-030, Q-031 — none of which blocks Phase 1b.
- **G0 ticked with evidence** in [`quality-gates.md`](quality-gates.md); the tracker no longer
  duplicates the gate list.
- **`technical-approach.md` header fixed** (it called itself accepted and still-proposed at once) and
  the local Node claim corrected to the observed `v24.19.0`.
- **`overview.md` decision table fixed**: sixteen rows moved from `Proposed` to their real status,
  and ADR-0024/0025/0026 added.
- **This file rewritten**: branch, phase, one next action, ADR table, and history collapsed.

### Earlier this phase (2026-11-16)

- G0 passed: owner accepted ADR-0007, 0008, 0011–0018, 0021–0025 and the default answers to Q-028 and
  Q-032–Q-048. Quality spike removed by the owner; quality is measured after v1 by replay.
- ADR-0024 (conversation safety, finding identity, evidence-gated resolution), ADR-0025 (v1 review
  pipeline), ADR-0026 (v1 stack) written and accepted.
- `product/specs/standout-features.md` (S1–S13) and the competitive scan added the v1 differentiators
  and table stakes.
- Phase 1a delivered [`technical-approach.md`](../architecture/technical-approach.md): 12 stack
  decisions T-01–T-12, repository layout, runtime flows, footprint budgets, threat→control map, and
  the M1.0–M1.8 plan with five time-boxed spikes.
- [`implementation-plan.md`](implementation-plan.md): 127 work packages across Phases 1b–5 plus
  v1.1/v1.2, with a critical path and per-milestone exit evidence.

## Verified this session (2026-12-06)

**WP 1-47 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (449 modules, 0 violations), licences, 1572 unit tests, and 432 integration tests (56 files).
- **Checked against the code, not the other way round:** each command in the guide is one `deploy/jury-forge` accepts (`init`, `init --freeze-origin`, `setup token`, `setup domain [--front]`, `doctor`); the ports, the secret files, their owners and modes, the services and their order, the `.env` variables, and the `postgres` user and database are from `compose.yaml` and the script;
  the setup token's lifetime and pause are `BOOTSTRAP_TOKEN_TTL_MS` and `PAUSE_WINDOW_MS`/`PAUSE_FAILURES`; the App's permissions and events are `REQUIRED_PERMISSIONS` and `REQUIRED_EVENTS`; the label is `REVIEW_LABEL`; the `doctor` reference lists every check in `doctor.ts` and the host script; the failure sentences are the Check Run's own.
- **A fact the guide had to get right and the code settled:** a pull request opening does **not** create a Check Run or start a review (`pr_opened` only records the repository); only the `jury:pr-review` label does, and a push does not start one either, so a new commit needs the label removed and added again.
- Every relative link and every path the new pages name was checked to exist (a script, below).
- **Not verified:** any of it on a clean machine with a real GitHub App and provider (WP 1-46, the owner's); the manual backup and restore commands (no restore drill has been run); how the GitHub pages look today.

**WP 1-45 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (449 modules, 0 violations), licences, 1572 unit tests, and 432 integration tests (56 files).
- `fault-injection.int.test.ts`: 21 tests, stable over repeated runs (PostgreSQL 17, the real queue, runner, and adapter, the fake GitHub, a scripted model): duplicates (a delivery twice; two at once; a job again and again after it ended); a worker lost after each of **fetch, plan, prompt, juror, ground, publish** (the model asked twice only after a loss
  right after it was asked); a model call that fails once; **retries exhausted** (the turn `failed`, the check says so, the model never asked, nothing left running); **publish succeeds and the answer is lost** (the retry finds the review, posts nothing, ties the findings to the comments GitHub made); a pull request closed mid-review; a push after each of
  fetch, plan, prompt, juror, and ground; **a push during an announcement still in flight**; a push, then asked again; a push GitHub never told us about. Each case ends in the same state: every turn ended; reviews on the host as expected and never two; each finding recorded once; one coverage manifest per review; at most one progress comment and one Check Run, completed.
- **Two real bugs found and fixed** (see the table in `job-pipeline.md`): a late "reviewing" reopened a check the push had cancelled, leaving it in progress; two concurrent admissions of one delivery each made a turn.
- **Deliberate breaks, each caught:** the job not ending a superseded check (the in-flight announcement test, **after I found the first version of that test passed without the fix, because it looked before the late write landed, and made it wait for the host to go quiet**); concurrent admissions not serialised; the publish step not looking for its earlier review (two tests); a recorded step run again (three tests).
- **Not verified:** the same faults against the real GitHub (the fake applies and fails as modelled); a real worker process killed with SIGKILL through the whole review path (the queue's own tests kill one).

**WP 1-44 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck (the server and the web app), Biome, dependency rules (448 modules, 0 violations),
  licences, 1572 unit tests (44 of them the eval and its checker), and 411 integration tests. The image builds with the new workspace package: 229,105,664 bytes (limit 250,000,000), and the package is not in it.
- **The eval:** 25 fixtures; gated precision 100.0% and recall 100.0% (24 fixtures); with the two known limits, 94.4% and 94.4%; 0 invariant violations. Each fixture ran through the real fetch, plan, prompt, juror, ground, and publish steps under the real runner.
- Unit tests of the checker itself (the scoring with its tolerance and its single claim of a defect, a property that posting exactly the seeded defects scores perfectly, the totals with and without known limits, the scorecard, **every invariant flagging its violation** and passing the legitimate cases such as an at sign inside code, and the expectation messages).
- **Six deliberate breaks of the real code each failed the eval, and the sources are restored:** forbidden content (links, markup) no longer dropped; a mention no longer broken; a finding whose evidence is not found kept; a partial review's clean wording not limited to what was read; dismissed findings not held back; block delimiters in a diff not neutralised.
  **Two of them were not caught at first** (the partial-wording one and the delimiter one): each exposed a gap in a fixture's expectations, which was closed, and then they were caught. A fixture that was testing two things at once was also made to test one.
- **Not verified:** a real model (the answers are scripted), the pipeline's behaviour on real pull requests.

**WP 1-43 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck (the server and the web app), Biome, dependency rules (440 modules, 0 violations),
  licences, 1528 unit tests, and 411 integration tests; `pnpm e2e`: 46 browser tests.
- Unit: the catalog grouped by provider and the model label; **readiness from the capability check** (ready, not checked, running, failed, stale, blocked, no code ever shown); why a dry run could not start, in words (the router's codes never reach the page);
  the repository and pull request number checks; the retention rule (whole days from 1 to 365); the Setup checklist's reviewer step (held until a provider is verified, then next, done, or unknown); the error parser keeping a problem's extra fields; a dry run's words in the timeline;
  **the runner closes older turns unless it is a dry run** (and the break that makes it close them fails the test).
- Integration, store (PostgreSQL 17): settings (30 days until saved, versioned, audited, the same value again changes and audits nothing, 1 and 365 accepted and the rest refused); the reviewer (absent until saved, then one active version naming the model and instructions; a change is a new version and the
  old one is kept; the same content again is nothing; refusals for a model not in a catalog, a removed model, a disabled provider, instructions too long or with a control character; each audited); **the router's default** (a repository nobody bound uses the built-in reviewer once set up,
  can run once the model's check has passed, an explicit binding replaces it, an archived reviewer is not used).
- Integration, HTTP (the real app and database): the owner gate, the CSRF token and Origin on every change, a refused attempt audited; the catalog offers only available models of providers that are not disabled; every refusal in words with nothing stored; **EXIT: the reviewer set up as version 1,
  a change as version 2, a repeat ignored**; settings validated, versioned, audited; the try endpoints' gate, validation, and "no such repository" and "no such dry run".
- Integration, end to end (the real queue, runner, and adapter, the fake GitHub, the scripted model): **EXIT: a dry run runs the pipeline on a pull request and says what it would post, with nothing posted** (no review, comment, Check Run, finding, coverage manifest, or write of any kind, and the session
  unmarked); a dry run beside a real review disturbs neither; a reviewer that cannot run is said so before any work and nothing is recorded; an unknown repository and a missing pull request; only dry runs can be read as dry runs.
- Browser (`pnpm e2e`, now 46 tests, stable over three repeats): the reviewer (the empty catalog, setting it up with no free-text model and errors before any request, a new version, the instruction limit, readiness and the check), the dry run (the form, the result as text with nothing run,
  nothing posted, a reviewer that cannot run, an unknown repository, a failed dry run), settings, the Setup step, 320 px, each axe-clean, with no console error.
- **Two deliberate breaks each failed the right tests:** the dry run also publishing (two integration tests); the dry run closing older turns (the runner test). In the browser: a dry-run finding rendered as HTML (the text-not-markup test) and the model typed as free text (two tests). Restored.
- **A test race found because CI failed on it in three of four PRs, and fixed (PR #56):** `queue.int.test.ts` ("fences a live worker…") back-dated the worker's heartbeat, waited, then swept; the worker's own heartbeat (every second in that test)
  could land in between, so the worker looked alive, was never fenced, and the test waited for its exit for ever (the 120 s timeout). It now backs-dates and sweeps in a short retry loop and fails with a message. The queue itself was not at fault.
- **Not verified:** a real provider's capability check and a real model's answer to a dry run (the model is scripted here); a dry run on a large real pull request; the reviewer's instructions changing a real model's behaviour.

**WP 1-42 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck (the server and the web app), Biome, dependency rules (424 modules, 0 violations),
  licences, 1515 unit tests, and 390 integration tests; `pnpm e2e`: 32 browser tests.
- Unit: the words for every state, trigger, phase, and stop reason (**a property test that no stop reason code reaches the words**); the sort (standing first, then severity, file, line); the signed-in person's verdict; the
  timeline's order (turns and messages interleaved, a turn before a message at the same instant, each turn with its own findings); coverage; durations; cost ("cost not calculated", never a price from tokens); the page cursor (a property
  test that any time and id round-trip, and a list of malformed and injected cursors that decode to nothing).
- Integration, store (PostgreSQL 17): the list (newest activity first, the latest turn, the findings that still stand), filters, paging that neither repeats nor skips, the page cap, one session whole (turns with route, steps, coverage,
  findings with reviewer and verdicts, messages with their latest version and how many versions), an empty session, an unknown id, and one tenant's scope reading none of another's.
- Integration, HTTP (the real app and database): no session 401 and a non-owner 403 on both endpoints; the list and its links to GitHub; paging by a cursor it gave; **a bad cursor, limit, state, or repository is 400**; **EXIT: one session whole,
  as data**, with a finding's text returned as it is; a verdict shows on the finding; a non-UUID and an unknown id are 404.
- Browser (`pnpm e2e`, now 32 tests, stable over three repeats): the inbox (words, link, paging, filters, a repository checked before asking, the empty state, 320 px); the detail (the timeline in order, the progress strip for completed,
  cancelled, and failed, an unknown stop reason in general words, coverage and cost, the one-click verdict sent with the CSRF token and shown, light theme, 320 px, a missing session), each axe-clean, and **a finding and a reply holding HTML
  and a script show as text and nothing runs**.
- **Found by the browser tests and fixed:** an unbroken run of characters in a finding widened the page at 320 px (text now wraps anywhere inside the main content).
- **Two deliberate breaks each failed the right tests:** a finding's title rendered as HTML (five browser tests, including the text-not-markup test); severity ignored when sorting (the sort test). Restored.
- **Not verified:** a session from a real review (the data here is seeded or mocked), a long session with many turns, and the page with a real GitHub link.

**WP 1-41 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck (the server and the web app), Biome, dependency rules (410 modules, 0 violations),
  licences, 1500 unit tests, and 380 integration tests; `pnpm e2e`: 22 browser tests.
- Unit: the add form's rules (a name; an address only for a kind with no fixed host; a key for every kind but local; bounds; a blank optional field left out of the request); the display of token counts, prices ("cost unknown"
  rather than a made-up figure), and times; the refresh summary; the setup checklist (order, waiting, unknown, install-the-App, verify-a-provider); every provider failure code in words, with a retry only where it can help, and the
  server's sentence not shown.
- Integration: a claim lands on `/app/` when a web build is present, `/app/` is served without a session, and a missing asset is a 404 (and the existing sign-in tests are now independent of whether `apps/web/dist` exists).
- Browser (`pnpm e2e`, now 22 tests, stable over three repeats): the add form (errors before any request, then a local provider added and checked, with the CSRF token and no key sent when none was typed); **a key is typed in a
  password field, sent once, and never on the page, in its text or its markup**; a change needing a fresh sign-in says so and goes to GitHub; a failed check in words, without the code, the server's detail, or the key; disable, enable,
  and remove (asking first); the model table; key replacement; a missing provider; 320 px with a table that scrolls inside itself and can be reached by keyboard; the Setup checklist and both of its controls; the App not installed;
  GitHub not answering ("unknown"); each axe-clean, with no console error or CSP violation.
- **Found by the accessibility run and fixed:** a scrollable table was not keyboard reachable; a button's accessible name did not contain its visible text. **Found by the browser tests:** a check's summary was lost when the form that
  started it closed.
- **Two deliberate breaks each failed the right tests:** the key field as plain text (the key test); no kind needing a key (two unit tests). Restored.
- **Not verified:** a clean-machine run through the UI (WP 1-46, the owner's); a real provider; a real fresh sign-in round trip with GitHub.

**WP 1-40 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck (the server and the web app, each with its own tsconfig), Biome, dependency rules (395 modules, 0 violations), licences (418 package versions; axe-core and its Playwright binding as
  dev-only exceptions), 1486 unit tests, and 379 integration tests.
- Unit: the error taxonomy (the words for each problem an operator meets, the status fallbacks, the server's sentence only for an unknown client error and never for a 5xx or with a code in it, a wait time, **a property
  test that no machine code reaches the words for any code, status, or sentence**, an unreadable body read by its status); the command filter (word starts, every word, label above keyword, case and punctuation) and the
  shortcut; the theme; the static handler (every file by its path, the index page for client routes and never cached, hashed assets cached a year only under `assets/`, the CSP and hardening headers on everything,
  a missing file is 404, **traversal attempts reach nothing**, a malformed escape is 400, no build is said so); the app server serving `/app/` or not.
- Integration: `GET /api/auth/session` carries the CSRF token.
- Browser (`pnpm e2e`: Playwright, Chromium, the built app behind the real static handler and its CSP, the API answered by the tests): 11 tests, 110 passes in ten repeated runs, each **axe-clean (WCAG 2.0 and 2.1 A and AA)
  in dark and light** where it looks at a page, and each failing on a console error or a CSP violation: sign-in (and an inner route when signed out), every route, the skip link, the palette, the theme, 320 px (no sideways
  scroll, the menu, 44 px targets), not found, sign out sending the CSRF token, a 500 (words, no code, no detail, then retry), an unreachable server, an unreadable answer.
- **Found and fixed on the way (by the browser tests):** a late native `close` event could shut the palette just after it reopened; the header overflowed at 320 px; focus did not move to the heading after a
  navigation; an HTML 502 was called "unreadable" instead of a server error.
- **Deliberate breaks:** a low-contrast light-theme colour failed two axe runs; Restored. (Removing the palette input's label did not fail anything: the placeholder names it for Playwright; the visible label stays.)
- The image builds with the web app in `web/` and its unpacked root filesystem is 228,981,248 bytes (limit 250,000,000).
- **A test race, found because CI failed twice on it and fixed (PR #53):** `publish-job.int.test.ts` read a job's run record just after its write, before the job had recorded it, so the last run was sometimes
  missing and the spread of the writes looked like two seconds instead of three. It now waits for the runs, and asserts the spacing on the writes the host received. Two tests in that file had the race.
- **Not verified:** the app on a real phone or in Safari or Firefox (the run is Chromium only); a screen reader; the app against the real API (the tests answer it).

**WP 1-39 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (361 modules, 0 violations), licences, 1457 unit
  tests, and 379 integration tests (50 files).
- Integration, store (PostgreSQL 17): a new head moves the generation once and supersedes exactly the `queued` and `running` turns of older generations (a review, a reply, but not a completed one), audited with before and
  after; a redelivery (the same head) moves nothing and audits nothing; **three events for the same head at once move it once**; a turn already for the new generation is left alone until the next push; a pull request with
  no session, or another installation, touches nothing. The migration tests list 0017 and revert and reapply it.
- Integration, end to end (PostgreSQL 17, the real queue and runner and adapter, the fake GitHub, a model call held open): **EXIT: a review in flight when the pull request is pushed never publishes** (no review
  posted, no finding recorded, the turn `superseded:generation_moved`), **and its Check Run is completed as cancelled with the new text**; a redelivered push is ignored and a new head moves on again, leaving a finished
  review and its findings untouched; a push to a pull request with no session creates no session and makes no write to the host; a review requested after a push runs at the new generation and publishes.
- **Three deliberate breaks each failed the right tests:** the generation not moving (seven tests, including the exit); the Check Run not completed (the exit); a redelivery treated as a push (four). Restored.
- **Not verified:** a real `synchronize` delivery from GitHub (Q-058); a push during a real model call.

**WP 1-38 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (357 modules, 0 violations), licences, 1457 unit
  tests, and 370 integration tests (48 files).
- Unit: the request schema (each verdict with and without a reason, blank as none, an unknown or missing verdict and an over-long reason refused, the CSRF field and unknown keys ignored).
- Integration, store (PostgreSQL 17): a verdict is recorded with its reason and person and audited; a new verdict replaces the person's last and another person's stays; the same verdict again changes and audits
  nothing; **`wrong` suppresses the fingerprint and a later `helpful` from the same person lifts it** (`fixed` and `duplicate` hide nothing); the finding's status is unchanged; a missing finding is refused and audits nothing.
- Integration, HTTP (the real app and database): no session is 401; a signed-in non-owner is 403 and audited; no or wrong CSRF token and a foreign Origin are refused; an unknown verdict, an over-long reason, a
  missing finding, and a non-UUID id are refused and store nothing; **EXIT: record, replace, repeat (200, not 201), and list, audited**.
- **Two deliberate breaks each failed the right tests:** the old verdict kept (two tests); a repeat treated as a change (one test). Restored.
- **Not verified:** the buttons (no UI yet); a reviewer using it on a real pull request.

**WP 1-37 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (350 modules, 0 violations), licences, 1453 unit
  tests, and 361 integration tests (46 files).
- Unit: the sync rule over every status and both thread states (a resolve closes only a standing finding; an unresolve reopens only a resolved one; a dismissal, a verified fix, or an outdated finding is never undone; total
  over every status); the marker (read only when last, not when short or non-hex); a reply proposes a resolution only when it concedes and never in a replaced one.
- Integration (PostgreSQL 17, the real queue and runner and adapter, the fake GitHub): **EXIT: a native resolve updates the finding, and an unresolve reopens it** (audited with before and after; syncing again changes and
  audits nothing); a dismissed finding stays dismissed through a resolve and an unresolve; **a marker is trusted only on the App's first comment** (a stranger's thread holding a forged marker, resolved on the host, changes
  nothing); nothing syncs before the App exists; the cron finds, reads, and syncs a session and counts a host failure without throwing; a turn reads a resolve that happened since the last one before it starts.
- **Two deliberate breaks each failed the right tests:** any author's marker trusted (the forged-thread test failed); a resolve closing a dismissed finding (two unit tests and the dismissal test failed). Restored.
- **Not verified:** a real "Resolve conversation" on GitHub and the GraphQL `reviewThreads` shape against GitHub itself (Q-058).

**WP 1-36 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (345 modules, 0 violations), licences, 1446 unit
  tests, and 356 integration tests (45 files).
- Unit: the reply text (the marker last, a fixed sentence for a link, an image, HTML, or nothing, a mention broken, a forged marker neutralised, the limit: a property test); the output schema (strict); the reply
  prompt (the agent's words advisory, people's messages as data with the ones to answer marked, the rules first, an empty diff block when the file left the change, a comment outside any thread, the latest 20
  messages, **a corpus of seven payloads in six places and a property test: the system message and prefix are byte-identical to the benign build and the nonce appears only where the builder wrote it**); the reply
  step (only the unanswered version, no call when nothing is waiting, over the cap stops and is not trimmed, an unknown field rejected); the publish step (in the thread or on the pull request, found again by its marker and
  not posted again, someone else's comment holding our marker is not ours, a link replaced, nothing posted when skipped, every host failure mapped).
- Integration (PostgreSQL 17, the real queue and runner and adapter, the fake GitHub; the model scripted): **EXIT: a person replies in a finding's thread and the reviewer that raised it answers there** (the reply
  in the thread from the App with its marker, the model shown its finding as `prior_agent_output` and the person's message as `answer="yes"` with the diff, the version marked answered by the turn, the agent's message kept in
  the thread, one audit row); **a burst of three replies is one turn, one model call, one answer, and all three versions answered**; a stranger's comment is kept and starts nothing, a bot's and the App's own
  are ignored, and a comment on the pull request not meant for the App is ignored; **an edit is answered again only with a mention or a waiting thread** (a typo fix is not); **the thread's budget stops the turn and says
  so once in fixed words, and the next reply over it says nothing**; a mention on the pull request is answered on the pull request; **a worker lost right after posting posts no second answer on the retry**; a hostile
  reply stays inside its block. Four clean runs in a row after two races in my tests were fixed (they asserted before the turn had finished).
- **Two deliberate breaks each failed the right tests:** an edit answered whatever it says; no look-up for a reply already posted. Restored.
- **Not verified:** a real conversation (a GitHub App, a repository, a provider key); real GitHub review-comment reply payloads (Q-058).

**WP 1-35 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (331 modules, 0 violations), licences, 1416 unit
  tests, and 348 integration tests (44 files).
- Unit: the body hash (SHA-256, any change another version, equal exactly when equal: a property test); `mentionsApp` (whole-word, any case, `[bot]`, near misses
  like `@jury-forge-fan` and `someone@jury-forge` refused, a slug with regex characters as plain text); `decideAnswer` (a first version yes, an answered one never,
  an edit only with a mention or a waiting thread: property test); the intent mapper (the text, the edit flag, the comment replied to, the 20,000-character cap).
- Integration (PostgreSQL 17): **an edit after the read creates a new version, and the version the turn read is kept as it was** (1 answered by its turn, 2 not);
  a redelivery or a return to earlier words is not a new version; a version is answered once and the first answer stays, with one audit row; the answer rule over
  stored facts (a waiting thread, a mention in an edit, an agent reply in between); the session found by the host's ids; the thread of one of our comments; a stranger's
  comment kept as context; the App's own comments kept as the agent's; a reply put in its thread; nothing kept for a pull request with no review.
- **Two deliberate breaks each failed the right tests:** an edit not making a new version; a version that could be answered twice. Restored.
- **Not verified:** real GitHub `edited` payloads (Q-058); the reply turn that uses all of this (WP 1-36).

**WP 1-34 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (325 modules, 0 violations), licences, 1396 unit
  tests, and 336 integration tests (42 files).
- Unit: sanitising (a mention, a comment marker, a tag, control and bidirectional characters, length; a property test that nothing returned can mention, forge a marker,
  open a tag, or run on); one comment (severity, evidence as code in a longer fence, suggestion offered or shown, provenance, the marker last, a forged marker in any field is
  not a marker, never over the limit); the first line (no issues only for a whole review that found none; partial coverage first; **a property test that no input opens with
  "No issues found" while coverage is partial**); volume (a ceiling of 50, a repository's lower cap and never a higher one, ranked overflow, comments in file order, and a
  property test that no finding is lost); the rest of the body (a summary with a link left out, held-back findings, rule-change and config notes, provenance, never over
  the limit); the step (one review for the head commit with the turn's id, recorded with comment ids, safe to run twice, nothing posted for a moved or closed pull request,
  posted without inline comments when refused, every host failure mapped, a failure to record fails the step so a retry records).
- Integration (PostgreSQL 17, the real queue and runner and adapter, the fake GitHub; the model scripted): **a review request runs end to end:** one `COMMENT` review for the
  head commit with the two grounded findings inline and the invented one gone; the Check Run goes through its phases to `review posted` (neutral, `1 blocking, 1 advisory · 2 findings`);
  the progress comment becomes the posted message; findings, fingerprints, and the coverage manifest are recorded with the host's comment ids. **A worker lost right after posting
  posts no second review on the retry** (one review, the model asked once, one set of rows, one audit row). A clean review of a whole change says "No issues found."; a change of
  only generated files, or one over the model's budget, gets no model call, no review, and an honest failed-neutral Check Run; GitHub refusing the inline comments gives a review
  without them that says so; a push while the model thinks posts nothing; a rate-limited provider is retried without telling the check it failed; a refused key ends the turn with
  the remedy and no provider text; **a job run again for a turn that already finished (a worker lost before the Check Run was completed) completes the check.** The tests wait for the
  Check Run and the progress comment, which the job completes after it finishes the turn (an early version of them raced it and failed under load).
- **Four deliberate breaks each failed the right tests:** no look-up before posting (a second review), no head-moved guard, mentions not defanged, and (earlier) the cuts in the
  prompt and ground steps. (One attempt did not apply because the formatter had rewrapped the line; it was repeated.)
- **Not verified:** a real review on a test repository (needs a GitHub App, a repository, and a provider key); real GitHub accepting these review and comment payloads (Q-058).

**WP 1-33 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (317 modules, 0 violations), licences, 1363 unit
  tests, and 327 integration tests (41 files).
- Unit: the new side of a patch (numbers, added and context lines, no-newline markers, never throws); **fingerprints: a SHA-256 of repository, category, path, and
  anchor; equal spellings of a path equal; two different tuples never equal (this found a real NUL-separator collision); stable under any change to
  whitespace in the anchored code (a property test) and in the reformatted patch end to end (another); independent of the line number and the model's
  wording; changed by a changed token**; grounding (a finding grounded at its line, with whitespace normalised and across lines; relocated to its evidence
  and nearest when several; every drop reason; **never grounded on evidence that is not in the diff, and a grounded finding's evidence always occurs in
  its anchored lines: two property tests**; ranges kept or trimmed; suggestions kept, refused, or dropped without the finding); forbidden content with
  generics and prose left alone; one finding for each fingerprint with nothing lost (a property test); the step (identity, every drop and its reason, a
  relocation, a merge, a suppression, the failures).
- Integration (PostgreSQL 17, real runner and store): fetch, plan, prompt, a juror with a scripted gateway, and ground, on a proposal set of five (a real
  finding, the same finding off by three lines, an invented quote, a file the reviewer did not see, the same code in another category): two stand, two are
  dropped with their reasons, one is merged into the other, and after a human dismisses the first on this pull request a second run holds it back as
  suppressed. The store's lookup says dismissed or wrong, ignoring open, resolved, helpful, another session's, and unseen fingerprints.
- **Three deliberate breaks each failed the right tests:** grounding that does not drop invented evidence; a fingerprint that depends on something that
  changes; whitespace not normalised. (A first attempt at the fingerprint break did not apply because the formatter had wrapped the line; it was repeated.)
- **Not verified:** grounding on a real model's output (the eval set, WP 1-44); real files at the head commit are not read, by design (Q-068).

**WP 1-32 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (311 modules, 0 violations), licences, 1333 unit
  tests, and 325 integration tests (41 files). (A first run failed on lint and on an undeclared test dependency: fixed.)
- Unit: the output schema (a finding with evidence, a range, and a suggestion; unknown fields rejected at both levels and in a suggestion; no evidence, no
  finding; exactly the four severities and no mapping; every size and the count capped; whole lines in order and a confidence from 0 to 1; never throws on
  anything); the step (the prompt it recorded sent with the strict schema, the caps, the signal, and the timeout; numbered findings and the recorded model,
  usage, redactions, and artefacts; an empty answer kept; a review of nothing never sent; a moved plan or diff not sent; no reviewer, and the gateway's
  failures passed through; a bad answer rejected before it is a step output).
- Integration (PostgreSQL 17, the real gateway and AI SDK, the egress rule, the sealed key, redaction, and the artefact table; a scripted provider on
  loopback): the provider receives the trusted system message and the diff in its nonce-delimited block, and the step returns the findings validated; a
  clean answer; **a GitHub token in the diff is withheld from the request and absent from the output**; an unknown field or no evidence is a terminal failure;
  a 429 is transient and a 401 terminal, neither carrying the provider's text or the key. **Dropping the prompt-hash check and loosening the schema to accept
  unknown fields each failed the right tests**; restored.
- **Not verified:** a real model's answer to this prompt ("a real PR gets findings" needs a provider key and a test repository); the labelled eval set (WP 1-44).

**WP 1-31 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (307 modules, 0 violations), licences, 1319 unit
  tests, and 320 integration tests (41 files). (A first run failed on two lint rules in my tests: fixed.)
- Unit: the prompt files (front matter, id equals name, hashed whole, refused when malformed); the fixed order; path-specific instructions only for a
  reviewed file; the rules-changed and outside-pull-request statements; operator notes in the system message only and capped; long text cut and
  recorded; the recorded hashes; equal content hashes across nonces; a stable cacheable prefix across pull requests; **injection corpus v0: sixteen
  payloads in six places, plus file paths and base-commit rule files, plus a property test over arbitrary text with the real nonce injected,** each
  proving the system message and prefix are byte-identical to the benign build, the template text is unchanged, the blocks are exactly those given,
  the nonce appears only where the builder wrote it, and no block boundary survives in data; the block mechanics; the step (the stored outputs, a review
  of nothing refused, an unknown role refused, a prompt over the cap stopped and never trimmed, the hash a rebuild reproduces).
- Integration (PostgreSQL 17, the real adapter, the fake GitHub, the real turn runner): fetch, plan, and prompt on a benign and a hostile pull request
  (hostile title, description, and diff): the system and prefix hashes are equal, only the content hash differs, and a rebuild with another nonce
  reproduces the recorded content hash with the payload contained. **Breaking the nonce escape, the block-syntax escape, and the keeping of the title
  out of the system message each failed the corpus.** (My first attempt at the block-syntax break did not apply, because Biome had rewrapped the line;
  I repeated it, and I restored an untracked file by hand after a `git checkout` could not.)
- The compiled package loads its prompt files from `dist`; the worker refuses to start without them.
- **Not verified:** that a real model resists an injected instruction (the eval harness, WP 1-44); the image running with the prompt files (the CI `image`
  job for this PR will start the worker).

**WP 1-30 locally (2026-12-07):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (300 modules, 0 violations), licences, 1278 unit
  tests, and 319 integration tests (41 files). (A first run failed on a lint rule in my test: fixed.)
- Unit: `splitDiff` (status, counts, renames, binary, a `+++`-looking line inside a hunk, every line in exactly one patch, never throws);
  the never-quote and generated lists (including near misses that are read); `planReview` (a small change whole; policy exclusions with their
  reasons and not counted as unreviewed; a generated marker; a secret even when renamed; the repository's language first, additions before
  deletion-only files, the largest patch first; a large change partial, with its first line; one giant patch summarised and not dropped; a
  budget of nothing reads nothing and drops nothing; a path named twice merged); **the large-PR corpus as properties over random patches,
  paths, and budgets: every changed path is in the manifest exactly once with a reason unless read, nothing over the budget is read,
  excluded files are never read, the same input gives the same manifest in any order, and "no issues found" is never the wording while a
  reviewable file is summarised or skipped.** The plan step (10): the budget less the prompt and instruction files, the partial note, the
  three unreadable-diff cases, the repository language, and the failures.
- Integration (PostgreSQL 17, the real adapter, the fake GitHub, the real turn runner): fetch then plan on a small pull request (complete
  manifest, budget 97,000); a forty-file pull request with a lock file and a `.env` against a 5,000-token window (every file named as not
  read, none clean) and a 12,000-token window (partial, 42 entries in the manifest, the two excluded, the first line naming partial coverage);
  a retried turn plans nothing again. Breaking the clean wording (ignoring partial coverage) and the planner (dropping a file that does not
  fit) each failed the properties and tests that should catch them; restored.
- **Not verified:** a real model's context window through the catalogue; a real large pull request (Q-058); the CI `image` job for this PR.

**WP 1-29 locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (294 modules, 0 violations), licences, 1219 unit
  tests, and 316 integration tests (40 files). It found, and a test now holds, that the YAML library writes
  warnings quoting the repository's file to the process's output (a log-injection path): its logging is off.
- Unit: the S11 set is exactly the S11 set; `applyTo` front matter; the glob matcher (including a hostile glob answered in well under two seconds);
  diff paths (renames, adds, deletes, quoted names, never throws); selection (fixed order whatever the arrival order, path-specific only when it
  matches, a cut on a character boundary, the total cap, the 20-file cap, caps never exceeded for any files: a property test); the "rules
  changed" note; the config (defaults, v1 keys, unknown keys warned, every bad file the defaults plus a note, no YAML tags, an alias bomb refused, the
  note never quotes the file: a test with a secret in six file shapes); the step (the diff and artefact, base-only reads, the flag, skipped and cut
  files, host failures mapped to transient or terminal with no host text).
- Integration (PostgreSQL 17, the real adapter, the fake GitHub, the real turn runner): the diff is an artefact byte for byte with a 30-day expiry;
  **a pull request that edits `AGENTS.md`, a path-specific file, and `.jury-forge.yml` is flagged and the review is given the base text, with the head's
  hostile text absent from the output and every contents request pinned to the base commit**; a retried turn fetches nothing again; a closed pull
  request fails terminally as `pr_closed` and an outage is a transient failure that leaves the turn running. **Reading the rules at the head commit on
  purpose failed both the unit and the integration tests**; restored.
- **Not verified:** a real repository's instruction files and directory listing (Q-058); the CI `image` job for this PR.

**WP 1-28 and 1-28a locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (283 modules, 0 violations), licences, 1159 unit
  tests, and 312 integration tests (39 files). (A first run failed on three lint rules in my test: fixed.)
- Integration (PostgreSQL 17, the fake GitHub, a stub provider), 16 tests: **a label whose delivery was dropped is recovered** (turn,
  Check Run, comment); a second tick and a request a webhook already made are skipped and write nothing; a new commit under a
  label that is still on is reconciled again; a labeler without write access starts nothing and is audited once across three
  ticks; a label with no recorded labeler starts nothing; unlabelled and closed pull requests are left alone; with no reviewer
  bound the fallback is posted and audited once; one unreadable repository does not stop the other, and nothing runs before the
  App exists. **A seeded stuck turn is failed and its Check Run completed** (`neutral`, the remedy, the comment edited, one audit
  row); a turn that is young or not started is left; a second sweep writes nothing; an unreachable Check Run still fails the
  turn; the threshold is a parameter. The daily tick queues one staggered refresh for each live provider and none for a disabled
  one; **a model removed from a provider's list marks its reviewer `configuration_error`, the model `removed`, and leaves the
  binding and the version as they were**; an unreachable provider keeps its catalogue and is `degraded`; **an expired artefact is
  deleted** and a live one kept. Breaking the handled-commit check and the stuck threshold each failed the right tests.
- **Not verified:** a cron firing on a real schedule (the queue's own two-worker test covers that a tick fires once); the
  reconciler against a real GitHub's issues and events APIs (Q-058); the CI `image` job for this PR.

**WP 1-27 locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (277 modules, 0 violations), licences, 1158 unit
  tests, and 296 integration tests (38 files). (A first run failed on a lint rule in my test: fixed.)
- Unit (13): every phase's Check Run and progress comment against the spec's table; conclusions are only
  `neutral`, `action_required`, or `cancelled`; a completed view always has a conclusion; the review action only
  where a review can be requested, under the identifier the webhook reads; no machine code in any title,
  summary, or comment; deterministic.
- Contract and adapter: a check run found by its own id and not by another id, name, or commit; a progress
  comment found by marker only when the App's bot wrote it (a user's copy and another App's bot are ignored).
- Integration (PostgreSQL 17, the fake GitHub): a label request gives one Check Run (`queued`, the `PR review`
  action, our `external_id`, a details link from the stored origin) and one progress comment; every later phase
  updates the same two, ending `completed` and `neutral`; a Check Run action gets no comment; a second trigger
  updates the existing check and does not repeat what it already said; a retried delivery makes no second turn,
  check, or comment; a worker that died after creating the check finds it and makes no second; a fresh claim
  makes the next worker retry; no reviewer bound and a required reviewer that cannot run are `action_required`
  with the remedy, a fallback comment, and no turn; a fork under `commentOnForks: false` gets the check only; no
  origin means no details link; a missing head commit is read from the host; no App means the turn is recorded
  and nothing is posted. Breaking the look-up-before-create and the claim each failed the right tests.
- **Not verified:** GitHub accepting a completed check run going back to `queued` on a re-trigger (Q-058, Q-062);
  the three-at-once race is not proven by its own test (the claim is, by the busy and repeat tests); the CI
  `image` job for this PR.

**WP 1-26a locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (271 modules, 0 violations), licences, 1142 unit
  tests, and 281 integration tests (37 files).
- Unit: the router's rules, including a property test that a reviewer runs only when available and nothing runs
  when a required bound reviewer cannot. Breaking the required-reviewer block and the no-bindings fallback on
  purpose failed the tests that should catch them; restored.
- Integration (PostgreSQL 17): no binding gives the fallback, a session marked `no_reviewer_bound`, and no turn; a
  disabled binding is no binding; a required reviewer with no version, no model, an unprobed model, archived, or
  misconfigured means no review and the reason is recorded; a removed model, a disabled provider, and a stale
  probe each make a reviewer unavailable; a runnable reviewer gets a queued turn whose snapshot lists who runs and
  why, and clears an earlier fallback; an unavailable default reviewer is skipped with its reason while the rest
  run, and a required one blocks the lot (`blocked_by_required`); a used-up blocking budget stops the review and a
  warning budget does not; one session per pull request; bindings are audited and an archived reviewer is refused.
- **Not verified:** a real provider's probe through the router (the probe itself is covered by WP 1-19a); the CI
  `image` job for this PR.

**WP 1-26 locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (266 modules, 0 violations), licences, 1126 unit
  tests, and 267 integration tests (36 files).
- The abuse corpus (18 rows: non-collaborator, first-timer, contributor who is not the author, no association,
  three kinds of bot, the App by login, by bot user id under another name, and by App id, a comment through
  another App, not addressed, review requests from read, triage, and none, an unlooked-up permission, an
  automatic review of a fork and of an unknown head) and four properties over 2,000 random cases each. Three
  deliberate breaks (no bot check, any association counts as an insider, no self check) each failed the tests
  that should catch them; restored. (A first attempt at the bot break silently did not apply, because Biome
  had rewrapped the line: that run proved nothing and was repeated.)
- Integration (PostgreSQL 17, the fake GitHub): a writer, a maintainer, and an admin start a review (a Check
  Run action too); a stranger, a reader, and a triager start nothing and are in the audit trail; a bot and the
  App itself start nothing and the host is not even asked; a stranger on a fork starts nothing and a writer's
  request on a fork is untrusted; a refused permission read is a refusal and an outage retries without a row;
  nothing starts before the App exists. Replies: insider and the PR's own author start, others do not; a bot, the
  App's own comment, and a comment through another App do not; a comment not for us leaves no row; the thread,
  session, and per-user budgets stop at their limits, each says its hand-off once, a stopped turn uses no
  budget, and a new generation starts the session's count again. Through the real worker, a label delivery is
  refused and audited when no adapter can vouch for the sender.
- **Not verified:** real GitHub (permission lookup, Q-058); the reply path through the worker (WP 1-36); the CI
  `image` job for this PR.

**WP 1-25 locally:**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (260 modules, 0 violations), licences, 1085 unit
  tests, and 249 integration tests (34 files). A first run failed on the schema test (the new table had no
  direct `org_id` reference to `orgs` and was not in the seed list: fixed) and on my own gate test, which
  compared waits measured at different moments (now bounded by the burst's elapsed time).
- Unit: the backoff rule with a property test (never below what GitHub said, never shrinking on a repeat,
  never over an hour); the paced adapter (reads skip the gate, all seven mutations take a slot and report,
  a long wait fails as `rate_limited` without posting, a limit is reported and the gate's seconds replace
  GitHub's, an abort ends a wait). Breaking `publishReviewOnce` on purpose (skipping its look-up) failed
  both publish tests; restored.
- Integration (PostgreSQL 17): the gate gives the first write now and each next one a second later; forty
  simultaneous writers get forty slots at least 0.9 s apart; installations are apart; a limit holds writes
  off and doubles on a repeat; two limits at once are counted once each; another org's installation is
  refused. The job: **publish, die, retry gives one review and one comment**; one installation's jobs
  never overlap and are a second or more apart while another installation is not held up; a 403 with
  `Retry-After: 2` puts the job back and the post goes out at least 1.9 s later, ending the run of limits;
  at the cap nothing is re-enqueued.
- **Not verified:** GitHub's real secondary-limit behaviour (Q-058, Q-059); the CI `image` job for this PR.

**WP 1-24 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (251 modules, 0 violations), licences, 1072 unit
  tests, and 239 integration tests (32 files).
- The contract suite (9 tests, adapter-agnostic) and the GitHub tests (25) run against the fake API:
  every operation, a review about another commit or a comment outside the diff refused with nothing
  half-published, a review found again by its id past a hundred reviews, every thread across three pages,
  token reuse until five minutes before expiry (one mint for twelve simultaneous calls), a revoked token
  replaced and the call retried once, the status and header mapping to codes (rate limit with `Retry-After`
  or the reset time), an unreachable host and an egress refusal, and no GitHub text or JWT in any error.
  It found that a diff arrives as bytes unless GitHub's content type carries a charset: handled.
- `forge.int.test.ts` (PostgreSQL 17): no adapter before the App; the JWT's issuer is the App id and it is
  used only to mint; calls carry an installation token; an address the egress rule does not allow is refused.
- **Not verified:** real GitHub (the fake and the adapter follow the same references: Q-058); the CI `image`
  job for this PR.

**WP 1-23 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (241 modules, 0 violations), licences, 1038 unit
  tests, and 237 integration tests (31 files).
- `webhook-intents.test.ts` (45 tests): the fixture replay of every event: review label, Check Run action,
  opened, reopened, ready, push, close and merge, check suite, comments, review comments, reviews,
  installations, repository changes, a ping, and an unknown event; a comment never starts a review; and a
  payload of any shape is ignored, never an error (a property test over arbitrary JSON).
- `webhooks.int.test.ts` (13 tests): through the real `app` and `worker`: a signed delivery kept and
  queued and answered 202; a repeat answered 202 with no second job; unsigned, wrongly signed, not JSON,
  and missing headers refused with nothing kept; a replay and an oversized payload recorded as ignored; **p99
  under 300 ms** for 100 in a row and 20 at once; no GitHub call, session, or turn in the request; and the
  worker's mapping, repository upkeep, and installation status with its audit rows.
- `store/webhooks.int.test.ts` (10 tests, PostgreSQL 17): twelve simultaneous copies, one wins and one job;
  a failed enqueue stores nothing and the delivery can be sent again; claim and finish happen once.
- **Not verified:** a real GitHub delivery (the payloads are shaped from the webhook reference, not
  recorded); the CI `image` job for this PR.

**WP 1-21 and 1-22 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (234 modules, 0 violations), licences, 993 unit
  tests, and 214 integration tests (29 files).
- `redaction/redact.test.ts` (53 tests): every rule has a positive case built at run time (so the repo
  holds no token-shaped string), a lookalike that must stay (placeholders, references like
  `process.env.X`, git hashes, UUIDs, lockfile integrity hashes), a mixed diff corpus where no secret
  survives and the code around it is unchanged, stability under a second pass, and properties (ordinary
  text is untouched; a token wherever it sits is removed).
- `complete.test.ts` and `model-gateway.int.test.ts`: a secret in the system prompt or any message never
  reaches the server and is counted; the kept artefacts hold no secret even when the model's own answer
  echoed one; the input cap is sized on what is sent.
- `stub-provider.test.ts` (23 tests): the generator, both wire formats in every mode for any schema,
  every scripted failure, a whole probe on both routes, the catalog and key check, and a locked stub.
  `node scripts/dev-stub.ts` was run and answered `/v1/models` and a completion.
- **Not verified:** the redaction ruleset against a real repository's history (false-positive rate); the
  CI `image` job for this PR.

**WP 1-20 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (227 modules, 0 violations), licences, 914 unit
  tests, and 213 integration tests (29 files).
- `complete.test.ts` (51 tests) drives the real AI SDK and egress module against a server that replays
  provider answers for **every provider kind and every mode** (OpenAI, OpenRouter, CommandCode on chat and
  on messages, Anthropic, a local server; tool, schema, prompt): the value and usage, the path and the
  credential header, the 4,000-token cap in the request, the key in no stored copy, and the egress closed.
  It also covers a length stop (never repaired), 401, 429 with `Retry-After`, 400, and 5xx or 529 as codes
  and classes; an answer that does not match the schema (no repair outside the prompt mode, one in it, then
  give up); prose instead of a tool call; a fenced JSON answer; the input cap before any request; a
  timeout and a cancel; the per-provider ceiling, a queue timeout, and the turn given back on failure;
  the redaction hook and a cut copy; and the mapping to the runner's retry policy.
- `limiter.test.ts` (13 tests): pacing on a virtual clock, the ceiling under load (never above it), a
  timeout, a cancel, and a release counted once.
- `model-gateway.int.test.ts` (8 tests, PostgreSQL 17): the mode and route follow the probe; every refusal
  (never probed, an older SDK's probe, a disabled provider, a deprecated model, an unknown id, a wrong
  master key) makes no request and keeps nothing; failed calls are kept; the input cap stops on the budget.
- Deliberate breaks caught: repairing outside the prompt mode, and lifting the 4,000-token output cap.
- **Not verified:** a real provider (the replies are written from API references, not recorded from a
  live account); the compose smoke test with this branch (it runs in the CI `image` job).

**WP 1-19a-2 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (213 modules, 0 violations), licences, 840 unit
  tests, and 205 integration tests (28 files).
- `apps/server/src/probes.int.test.ts` (9 tests) runs the real `app` and a real `worker`, the AI SDK, and
  the egress module against a fake provider: the estimate shown and nothing run without a confirmation; a
  stranger and a missing CSRF token refused, the refusal audited; a model id with a slash and a colon; a
  probe run by the worker that records every mode and opens the gate (and the key only ever a header); a
  failed probe (every mode invalid) that closes it; a refused key (`auth_failed`, no mode run); a probe
  refused while another runs; the start rate limit; and a route the model does not offer, one that cannot
  be probed, a deprecated model, and a disabled provider.
- `packages/store/src/probes.int.test.ts` (12 tests, PostgreSQL 17): one probe at a time (three
  simultaneous starts, one wins), a failed enqueue takes the row with it, the abandoned sweep, and the
  gate in every state. Deliberate break caught: dropping the probe-version comparison fails the gate test.
- `scripts/agent-config.test.ts` (21 checks); changing one wrapper's tool list fails it.
- **Not verified:** a real provider and a real owner session in a browser; the compose smoke test with
  this branch (it runs in the CI `image` job).

**WP 1-19a-1 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (205 modules, 0 violations), licences (374
  package versions), 819 unit tests, and 184 integration tests.
- `probe.test.ts` (31 tests) drives the real SDK, the real egress module, and a scripted fake provider
  on loopback that speaks Chat Completions and the Anthropic Messages API. It asserts what each mode puts
  on the wire, that the key is only ever a header (never a body, and the process environment is never
  sent), that only the built-in cases are sent, and every outcome: all modes passing, a mode failing at
  its first bad run, a length stop that is not repaired, the one repair, a provider refusing a mode
  (400), a call that times out, an injected instruction followed (recorded, not failed), the budget
  (no pass for a mode it stopped, and never over it), 401, 403, 429, 500, a missing route, an outage, a
  refused address, a cancel, and no key or provider message in any report.
- Deliberate break caught: removing the `finish=length` rule fails the two tests that cover it.
- The domain rules have property tests (a mode passes only when nothing is wrong; the chosen mode always
  passed; the reasoning share stays between 0 and 1).
- `docker build` succeeds, the unpacked root filesystem is **221.0 MB** (limit 250 MB), and inside the
  distroless image the store (with graphile-worker) and the gateway import and `typescript` is absent.
- **Not verified:** a real provider (the SDK's wire format is observed against a fake, so a provider that
  rejects a strict JSON Schema keyword shows up as a failed mode only on a real probe); the Messages API
  under `anthropic-version: 2026-10-21` (the SDK sends `2023-06-01`); the compose smoke test with the
  `typescript`-free image (it runs in the CI `image` job).

**WP 1-19-2 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (195 modules, 0 violations), licences, 768 unit tests, and 184 integration tests (26 files).
- `apps/server/src/providers.int.test.ts` (24 tests) runs the real `app` role against PostgreSQL 17,
  with a scripted fake provider on loopback and undici's `MockAgent` for a hosted one: no session; a
  signed-in stranger (403, audited); a missing or wrong CSRF token or another Origin; a stale
  re-authentication (403, audited); a local provider stored with its key sealed to its origin (the
  ciphertext opens under that context and under no other, and holds no plaintext); an invalid key stores
  nothing, including where `/models` answers any key; every unsafe local address (this instance's own
  app and setup ports, link-local, plain HTTP to a public address, an unresolved name) refused before a
  request and audited; a hosted name that resolves to a private address refused; refresh, deprecation
  with a flagged reviewer, degraded then recovered, verify, rename, disable, key replacement (a wrong
  new key leaves the old one), delete (the name is free, the history stays), and the rate limit. No key
  appears in any log line or audit row.
- Deliberate break caught: downgrading `add` from a fresh re-authentication to a plain owner session
  fails the re-authentication test.
- The store's new operations have their own integration tests (rename, status, key replacement with an
  atomic secret swap, soft delete, the refusal audit), and `doctor` has two (a mix of local, hosted,
  degraded, stale, and disabled providers).
- **CI on PR #30** (run [47642259600](https://github.com/PrakashSewani/jury-forge/actions/runs/47642259600),
  head `feat/provider-api`): all five jobs passed on the second attempt. The first `pnpm check` failed
  on `queue.int.test.ts`, "fences a live worker whose heartbeat went silent before its job runs
  elsewhere" (ADR-0037, WP 1-10), which timed out at 120 s on a loaded runner. That PR did not touch
  the queue, and the rerun passed, so it is a **flaky test, not fixed**: it should get its own look
  before it hides a real fencing fault.
- **Not verified:** the same flows with a real provider and a real owner session in a browser.

**WP 1-19-1 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check`: typecheck, Biome, dependency rules (189 modules, 0 violations), licences, 745 unit
  tests with the coverage gate, and the integration suite (25 files, 150 tests; 16 new in
  `providers.int.test.ts` against PostgreSQL 17) all passed. A first Biome run failed on a control
  character in a regular expression; it is now a character-code loop.
- `gateway` tests drive the real egress module against a scripted loopback server (a `local` rule):
  the catalog fetch (Bearer and Anthropic headers, pagination and its two loops, every status code
  mapped, no body or key in any error, a catalog above 1 MiB accepted and one above its 8 MiB cap
  refused, a refused connection, an egress refusal, header-unsafe keys refused before a request) and the
  key check (the made-up key, the public-`/models` case, both token-limit spellings, three candidates,
  a rate limit, Messages and Responses routes). The parsers read fixtures cut from the live OpenRouter
  and CommandCode answers of the day.
- The store tests were checked with two deliberate breaks, each caught: removing the admin-price guard,
  and flagging a reviewer by any activated version instead of its current one.
- Migration 0012 passes the up, down, and up round trip; the drift test regenerates
  `db.generated.ts` with no difference; `main.js migrate` now applies 12.
- `docker build` of the image succeeds, and inside the distroless image `@jury-forge/gateway`,
  `@jury-forge/domain`, and the registry snapshot load and enrich `claude-opus-5-5` to 128,000 output
  tokens.
- **Not verified:** a real provider key, on any provider (no key was used; the OpenAI response shape is
  from the shape OpenRouter and CommandCode share, not from OpenAI); a minimal completion on
  CommandCode's `/messages` (the key check tries chat routes first for that reason); a third-party
  Anthropic-compatible gateway with `anthropic-version: 2026-10-21`; the CI `image` job for this PR.

**WP 1-18 locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (170 modules, 0 violations), licences,
  577 unit tests (165 in `gateway`), and 134 integration tests. A first run failed the dependency
  rules because the gateway's test imports `fast-check` without declaring it; it is now a dev
  dependency of the package.
- The SSRF corpus: address classes (with properties: an IPv4 address in an IPv6 wrapper is never
  public; no address in 10/8, 172.16/12, 192.168/16, or 127/8 is public), the allowlist against URL
  tricks (userinfo, backslash, fragments, decimal/octal/hex IPs, trailing dots, another port or
  scheme), hosted and local address rules including ADR-0030's list, live loopback servers (size by
  declared length and by streaming, time, an abort signal, a refused connection, a redirect from a
  `local` rule), `MockAgent` for hosted redirects (re-validation, credentials dropped across origins,
  loops, method and body rules), the proxy path, and the guarded lookup for rebinding.
- `docker build` of the image succeeds with the new package, and `@jury-forge/gateway` imports inside
  the distroless runtime.
- **CI on PR #28** (run [47625198236](https://github.com/PrakashSewani/jury-forge/actions/runs/47625198236),
  head `6aabdc1`): all five jobs passed, so the image builds with the new package, passes its size gate,
  and the smoke test (GitHub calls now go through the egress module) is green on amd64 and arm64.
- **Not verified:** the proxy path against a real proxy; TLS to a `local` server with a private CA.

**WP 1-17b locally (macOS, Node v26.13.0, Docker Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (162 modules, 0 violations), licences,
  412 unit tests, and 134 integration tests (20 new in `doctor.int.test.ts`, 3 more host-script
  tests).
- `doctor.int.test.ts` runs the real `runDoctor` against PostgreSQL 17, a booted `app` role, and the
  fake GitHub: the healthy stack gives no warning or failure, and each seeded fault (listed in the
  plan's 1-17b entry) is named with its remedy. No output contained the master key, a database
  password, or a webhook secret.
- `bash -n` passes on both scripts. The smoke test's new lines (the in-image doctor on the healthy
  stack, and again with another master key, expecting exit 1 and the remedy) are **not yet run**:
  they run in the CI `image` job.
- **CI on PR #27** (run [47623708564](https://github.com/PrakashSewani/jury-forge/actions/runs/47623708564),
  head `5cc338f`): all five jobs passed. Both `image` jobs ran the smoke test's new lines: the host
  `doctor` with the in-image `doctor` inside `app` on the healthy stack, and the in-image `doctor`
  with another master key (exit 1, `encryption_key_mismatch`, and its remedy).
- **Not verified:** the in-image `doctor` against real github.com, and the wording of its remedies
  by someone who has not read the code.

**WP 1-17a locally (macOS, Node v26.13.0, bash 3.2, Docker Engine 29.8.2 through OrbStack):**

- `jury-forge` ran against this machine's real Docker and GitHub: `doctor` printed the Docker and
  Compose versions, the clock (within 4 s of GitHub), and disk, and failed on the missing secrets and
  stopped stack, as it should.
- `scripts/jury-forge-cli.test.ts`: 40 tests under real bash with `docker`, `curl`, `id`, and
  `chown` stubbed. They cover `init`, `setup token`, `setup domain`, 14 seeded `doctor` faults and
  3 warnings, and usage.
- `bash -n scripts/compose-smoke-test.sh` passes. The smoke test's new lines (`jury-forge init`, its
  refusal to overwrite, and `jury-forge doctor` on the healthy stack) are **not yet run**: they run
  in the CI `image` job.
- **CI on PR #26** (run [47622284912](https://github.com/PrakashSewani/jury-forge/actions/runs/47622284912),
  head `6303ecf`): all five jobs passed. Both `image` jobs ran the smoke test's new lines on Linux with
  real `sudo` and `chown`: `jury-forge init` (owners 65532 and 70, mode 0400), its refusal to
  overwrite, and `jury-forge doctor` on the healthy stack.
- **Not verified:** `setup domain` and `setup token` against the real stack (the tests stub `curl`
  and `docker`; the smoke test exercises the same APIs directly); `doctor` as a non-root user on
  Linux; bash 3.2 and the CI runner's bash are the only versions tried.

**WP 1-16d locally (macOS, Node v26.13.0 against the repository's Node 24 pin, pnpm 12.4.2, Docker
Engine 29.8.2 through OrbStack):**

- `pnpm check` exited 0: typecheck, Biome (158 files), dependency rules (158 modules, 0 violations),
  licences (363 package versions), 369 unit tests, and 114 integration tests (15 new: 9 in `store`,
  6 through the `app` role). Two earlier runs failed on things outside the new behaviour: a strict
  assertion that gained the `sessionId` field (updated), and a flaky WP 1-14 test that ordered two
  audit rows of one transaction by UUIDv7 `id`, which orders only by the millisecond (now ordered
  by `at, action`; it passed 6 of 6 runs after).
- The migrations tests run up, down, and up again with migration 0011; the generated types were
  regenerated with the test's `-u` and the drift test passes.
- **Mutations,** each reverted: with the freshness check replaced by `true`, and with the check that
  the callback's browser holds the asking session removed, the move's integration tests fail.
- **CI on PR #25** (run [47620954642](https://github.com/PrakashSewani/jury-forge/actions/runs/47620954642),
  head `cc01ce4`): all five jobs passed. `pnpm check (linux/amd64)` (Node 24) took 2m26s; both
  `image` jobs ran the smoke test with the new owner-route checks (no `Origin` is 403, no session is
  401, `origin_move: null`); `typecheck + unit (linux/arm64)` and the TypeScript 5.x fallback
  passed.
- **Not verified:** a real webhook update, callback paste, and sign-in on github.com; the 5-minute
  window with a real clock (the test ages the stamp by SQL). Node 24 locally (this machine has Node
  26 only; CI ran Node 24).

## Verified earlier (2026-11-28, as written then)

**WP 1-15a locally (Windows 11, Docker Engine 29.9.3; the stack in Docker-in-Docker 29.10.1):**

- `pnpm check` exited 0: typecheck, Biome (109 files), dependency rules (106 modules, 0
  violations), licences (363 package versions), 233 unit tests, and 66 integration tests.
- `crypto`: 100% statements, branches, functions, and lines.
- The smoke test passed every phase. The master-key phase:
  - `master_key` is owned by 65532 with mode 0400;
  - `/readyz` reports `"master_key":"ok"`;
  - no container log contains the key;
  - with another key, `compose run app` exited 1 with `"code":"encryption_key_mismatch"`;
  - with the original restored, the stack was ready again.
- `init-secrets.sh` printed the same key id as `MasterKey.keyId` (checked with one key in both).
- Mutation: removing `crypto`'s `publishConfig` fails the image build with "would ship TypeScript
  exports".
- Image: 224,681,984 bytes unpacked on amd64.
- **Not verified yet:** CI on the 1-15a pull request.


**WP 1-14 locally (Windows 11, Docker Engine 29.9.3; the stack in Docker-in-Docker 29.10.1):**

- `pnpm check` exited 0: typecheck, Biome (99 files), dependency rules (94 modules, 0 violations),
  licences (363 package versions), 193 unit tests, and 61 integration tests.
- `caddy validate` (`caddy:2.11.9-alpine`) refuses `interval 2m` in `on_demand_tls` with "no longer
  supported" (ADR-0038).
- `scripts/compose-smoke-test.sh` passed both phases in Docker-in-Docker. With `PUBLIC_URL` set:
  - Caddy (pointed at Pebble 2.10.3) got a certificate with SAN `DNS:review.jury-forge.test`, from
    `Pebble Intermediate CA`;
  - `other.jury-forge.test` failed the handshake (curl exit 35), and the app logged `other_name`;
  - `Host: evil.jury-forge.test` got `421`;
  - `/readyz`, `/healthz`, `/metrics`, and `ask` answered `404` from outside;
  - `/readyz` reported `tls_issued`, `frozen: true`.
- Image: 217,922,048 bytes unpacked on amd64.
- **CI on PR #19** (run 46166345192, head `a36b810`): all five jobs passed. The Pebble phase passed on
  both runners, with a certificate for `review.jury-forge.test` and `tls_issued`. Unpacked image:
  217,922,048 bytes on amd64 and 223,797,760 on arm64.
- **Not verified yet:** a real ACME certificate (the owner's VPS).


**WP 1-13 locally (Windows 11, Docker Engine 29.9.3; the stack in Docker-in-Docker 29.10.1, Compose
v5.8.0, for real Linux file ownership):**

- `pnpm check` exited 0: typecheck, Biome (89 files), dependency rules (83 modules, 0 violations),
  licences (363 package versions, 258 production), 117 unit tests, and 50 integration tests.
- Image: 217,896,960 bytes unpacked on amd64 (WP 1-12: 207,618,048; Fastify and pino add
  10.3 MB).
- `scripts/compose-smoke-test.sh` passed in Docker-in-Docker:
  - first start healthy in about 40 s, and `migrate` exit 0 with 6 applied;
  - hardening on all five containers; `nonroot` for `migrate`, `app`, and `worker`, and `70:70`
    for `postgres`;
  - setup answers on `127.0.0.1:8080` and refuses on the host's other address;
  - `:80` returns 301, and `:443` fails the handshake (curl exit 35). The app logged Caddy's
    `ask` from `172.28.0.5`, the pinned subnet, and answered it 404;
  - no egress from `internal`;
  - the worker stopped on `SIGTERM` in about 1 s with exit 0 and no heartbeat left;
  - `down` and `up` kept the volume, and `migrate` applied 0.
- Mutation: the setup port published on all interfaces fails the smoke test at the loopback check.
- By hand: a `SIGKILL`ed `app` process came back through the restart policy (restart count 1,
  healthy).
- **CI on PR #18** (run 46163765980): all five jobs passed. The smoke test printed its `OK` line on
  both runners. Unpacked image: 217,896,960 bytes on amd64 and 223,772,672 on arm64.
- **Not verified yet:** the stack on the owner's VPS.

**WP 1-12 locally (Windows 11, Docker Engine 29.9.3):**

- `docker build` on amd64 (37 s); `docker buildx build --platform linux/arm64` under QEMU (66 s).
- Image: user `nonroot` (UID 65532), Node v24.22.3, entrypoint `/nodejs/bin/node /app/dist/main.js`.
  Unpacked root filesystem (`docker export | wc -c`): 207,618,048 bytes on amd64 and 213,493,760 on
  arm64. (Docker Desktop's containerd store lists 288 MB, which counts more than the root filesystem.)
- `migrate` on both architectures, with `--read-only --tmpfs /tmp --cap-drop ALL --security-opt
  no-new-privileges:true` and `DATABASE_URL_FILE`: 6 migrations applied, then 0. An unknown command
  exits 2.
- The deploy tree also ran outside Docker with plain Node (no type stripping): `migrate` applied 6.
- `apply-publish-config` has 3 unit tests. The Renovate regexes match exactly the intended values in
  the Dockerfile, `ci.yml`, and the testkit file (a script; Renovate itself was not run).
- **CI on PR #17** (run 46149236643): all five jobs passed. The `image` job measured the same sizes
  as the local builds: 207,618,048 bytes on amd64 and 213,493,760 on arm64. Native arm64 `migrate`
  applied 6, then 0.

**WP 1-11 locally (Windows 11, Node v24.19.0, Docker Engine 29.9.3):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (60 modules, 0 violations; `pipeline`
  imports only `contracts` and `domain`), licences, 62 unit tests, and 42 integration tests.
- `domain` coverage: 100% of statements, branches, functions, and lines (threshold 90%).
- The fault-injection test passed with the exact run sequence: `a` attempt 1 on w1, `b` attempt 1
  on w1 (killed), then `b` and `c` at attempt 2 on w2; three effects and three `turn_steps` rows.
- **Not verified yet:** CI (the WP 1-11 pull request).

**WP 1-10 locally (Windows 11, Node v24.19.0, Docker Engine 29.9.3):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (49 modules, 0 violations), licences
  (317 package versions), 41 unit tests, and 37 integration tests on `postgres:17.12-alpine`.
- **Queue integration tests:** 9 tests, using worker processes spawned from `queue.fixture.ts`
  (133 s, most of it the cron test waiting for two minute boundaries).
  - **The WP exit:**
    - 8 sessions × 5 jobs across two workers ran in order, with no overlap within a session and
      more than one job running at once;
    - 50 concurrent coalescing triggers gave one run for each of 5 keys and left no job behind;
    - a rolled-back transaction added no job and its delivery row was gone, and a committed one
      added one;
    - each cron tick fired once across two worker processes, for two consecutive ticks 60 s apart.
  - **Carry-over:**
    - cancel removed a pending job;
    - a graceful stop: the aborted job was retried by the other worker and the heartbeat row was
      removed;
    - SIGKILL: nothing was released while the heartbeat was recent, then 1 job was released and
      the session ran attempt 2 and then its next job, in order;
    - fencing: the worker exited with code 3 and its job was force-unlocked 0 times (it released
      the job itself), and the retry started after the aborted attempt ended;
    - cleanup removed 500 stale queue rows.
- **Unit tests:** 5 on input checks (`org_id`, `maxAttempts`, `coalesce` without a key, the cron
  grammar, duplicate handlers).
- **The drift check failed** when `migrate` began installing graphile-worker's schema (the types
  picked up its tables). It was fixed by introspecting `public` only, and then passed under `CI=1`
  with the committed file unchanged.
- **Not verified yet:** CI (the WP 1-10 pull request), and a real SIGTERM (Windows cannot deliver
  one; the graceful test uses the runner's `stop()`).

**WP 1-09 locally (Windows 11, Node v24.19.0, Docker Engine 29.9.3):**

- 28 integration tests in 5 files pass on `postgres:17.12-alpine`. They cover:
  - the migrations, now 6, including a down/up snapshot that compares triggers;
  - the drift check on the generated types;
  - the store;
  - the entrypoint (6 migrations applied).
- **Cross-tenant (the WP 1-09 exit):**
  - org A reads only its rows;
  - an update or delete aimed at org B's row touches 0 rows;
  - a smuggled `org_id` on insert is overwritten, and the type system also rejects it
    (`@ts-expect-error`);
  - an update to `org_id` throws;
  - a child row pointing at org B's parent is rejected by the database (`23503`).
- **Audit:** `UPDATE`, `TRUNCATE`, and an unflagged `DELETE` fail with `JF001`; a `retention`
  delete inside a transaction works, and the next unflagged delete fails again. The org deletion in
  the migration tests is refused without `org_purge` and succeeds with it.
- **Artefacts:** the round trip returns the right SHA-256; another org or an expired row gets null;
  every kind is accepted; oversize or already-expired bytes are refused; exactly 2 MiB is accepted;
  `deleteExpiredArtefacts` removes only expired rows, across orgs, and nulls the webhook delivery's
  reference.
- **The drift test fails on a stale file:** with one field type changed in `db.generated.ts`, it
  failed under `CI=1`. The file was then regenerated and is byte-identical to the original.
- **Not verified yet:** CI (the WP 1-09 pull request).

**WP 1-08 locally (Windows 11, Node v24.19.0, Docker Engine 29.9.3):**

- `pnpm check` exited 0: typecheck, Biome, dependency rules (36 modules, 0 violations), licences
  (276 package versions, node-pg-migrate's tree included), 36 unit tests, and 16 integration tests on
  `postgres:17.12-alpine`.
- The migration tests cover: up from empty, a second up that does nothing, all down and up to an
  identical schema snapshot, one-at-a-time down, the tenant-key and composite-key checks with a
  negative case each, cross-tenant rejection, org deletion across all 26 tenant tables, a referenced
  reviewer version that cannot be deleted, UUIDv7 format and order, the 2 MiB artefact cap, and the
  fail-fast advisory lock.
- The entrypoint tests run the real process: it applies 5 migrations from `DATABASE_URL_FILE`, then
  0; it exits 1 on a wrong password without printing it; it refuses both URL forms; it exits 2 on an
  unknown command.
- **Not verified yet:** CI (runs on the WP 1-08 pull request), Linux and arm64, and the migrations in
  the real `migrate` container (M1.2).

**Spike S-A (throwaway code outside the repository; Windows 11, Node v24.19.0, Docker Engine
29.9.3):**

- Package versions resolved live from npm before installing: graphile-worker 0.18.0 (latest),
  pg-boss 12.38.2 (pinned; 12.40.0 is latest), pg 8.23.1. Installed with `--ignore-scripts`.
- Every number in the note comes from a run against `postgres:17.12-alpine`, measured on the
  database clock for overlaps and on the Node clock for latency. Results were kept as JSON in the
  scratch folder.
- Each library behaviour the note explains is cited to a file and line in the installed package;
  the two fixes (batch delays, `forceUnlockWorkers`) were run, not only read. The graceful-stop fix
  was run twice.
- **Not verified:** Linux or arm64, a real SIGTERM (Windows cannot deliver one to a child process),
  more than 500 jobs and 16 slots, and Postgres resource use.

**Architecture audit and alignment (docs only):**

- Every document in `docs/architecture/` was read in full; findings cite the pre-fix line numbers
  at `c8a76d2`.
- Each replacement was applied by exact match: a pattern had to match exactly once, or the file was
  not written.
- Stale-term grep over `docs/architecture/`, `docs/delivery/`, and `docs/product/` (Redis, MinIO,
  object storage, S3, janitor, LangGraph, DLQ, `webhook_events`, `run_steps`, row-level security, KMS,
  lease, heartbeat, Postgres 16, OIDC). Every remaining hit is one of:
  - a "none in v1" statement;
  - a v1.1/v1.2 item;
  - a rejected option;
  - the PoC history;
  - the standout-feature ID "S3".
- The relative-link and anchor check result is recorded below with the deployment rewrite run; it
  covers this branch.
- **Not verified:** nothing was implemented, so the indicative table and column lists in
  `data-model.md` are unchecked until the M1.1 migrations exist.

**Deployment and operations rewrite (docs only):**

- Relative-link and heading-anchor check over all 124 Markdown files: 526 relative links, 0 broken. A
  negative test confirmed that the checker flags a missing file and a missing anchor.
- Stale-term grep over both documents (Redis, MinIO, S3, `OBJECT_STORAGE`, scheduler,
  `ENCRYPTION_KEY`, `SESSION_SECRET`, `PROVIDER_EGRESS_ALLOWLIST`, "PostgreSQL 16"): every remaining hit
  says "v1.2" or "none in v1". Postgres 16 is still mentioned twice as "tested for an external
  database", which is ADR-0004's status line and technical-approach TQ-4.
- Every environment variable named in the two documents is on the §14 list, apart from the retired
  names (marked "none in v1") and the `postgres` image's own `POSTGRES_DB` and `POSTGRES_PASSWORD_FILE`.
- `git diff --check`: clean; both documents are LF.
- **Not verified:** the Compose and Caddy examples were not run (there is no image yet); they stay
  illustrative until M1.2 produces the real files.

## Verified earlier (2026-11-27)

**MVP spec review (docs only):**

- Relative-link and heading-anchor check over all 124 Markdown files: 0 broken.
- `git diff --check`: clean (no whitespace errors); edited files are LF.
- Stale-term grep over the six specs (`ENCRYPTION_KEY`, `SESSION_SECRET`,
  `PROVIDER_EGRESS_ALLOWLIST`, `BOOTSTRAP_TOKEN`, object storage, `F-0xx`, LangGraph, `v1.x`): every
  remaining hit is intended (a "none in v1" statement, the closed harness question, or a post-v1
  "later").
- Each default was checked against ADR-0011, ADR-0013, ADR-0015, ADR-0024, ADR-0025 §2, and
  technical-approach §3.4, §3.9, §3.11, and §14 before it was applied.
- **Not verified:** `deployment.md` and `operations.md` beyond the corrected sections (the drift
  note lists what remains), and the specs not in the MVP gate.

**M1.0 in CI (GitHub Actions):**

- **PR run** [46020023291](https://github.com/PrakashSewani/jury-forge/actions/runs/46020023291)
  on head `769bc1c` (`pull_request`): all three jobs succeeded.
  - [`pnpm check (linux/amd64)`](https://github.com/PrakashSewani/jury-forge/actions/runs/46020023291/job/140576955358):
    dependency-cruiser 28 modules, 16 dependencies, 0 violations; licence check passed on 260
    package versions (162 production; 261 on Windows, where the set of platform-specific
    optional packages differs); unit 28/28 passed; **integration 1/1 passed**. This is
    the first run of the testcontainers test: PostgreSQL 17 started and answered a query.
  - [`typecheck + unit (linux/arm64)`](https://github.com/PrakashSewani/jury-forge/actions/runs/46020023291/job/140576955420):
    succeeded.
  - [`typecheck (TypeScript 5.x fallback)`](https://github.com/PrakashSewani/jury-forge/actions/runs/46020023291/job/140576955091):
    succeeded.
- **`dev` push run** [46020282734](https://github.com/PrakashSewani/jury-forge/actions/runs/46020282734)
  on merge `1182ff7`: succeeded.
- **Still not verified:** `renovate.json` against Renovate's validator, and whether the Renovate
  app is installed on the repository (no Renovate PR or onboarding issue has been seen yet).

**M1.0 locally, on Windows 11, Node v24.19.0, pnpm 12.4.2:**

- `pnpm check` exited 0: typecheck (TS 7.0.2), `biome ci` (37 files), dependency-cruiser
  (28 modules, 16 dependencies, 0 violations), licence check (261 package versions, 162
  production), 28 unit tests passed.
- **Boundary rule fails a violating import:** a declared `@jury-forge/store` import added to
  `packages/domain` made `pnpm run check:deps` exit 1 with `domain-imports-only-contracts`;
  reverted, and the lint returned to 0 violations.
- **Licence check fails BSL/SSPL:** the CLI test runs the script on a fixture with BUSL-1.1 and
  SSPL-1.0 packages and asserts exit code 1 naming both.
- **TypeScript 5.9.3 fallback:** `pnpm --package=typescript@5.9.3 dlx tsc -p tsconfig.json`
  exited 0.
- **Integration stage:** with no Docker running, it was skipped locally with the warning; with
  `CI=1` it failed as designed. The container test itself ran in CI (above).
- Running Renovate's validator locally was not permitted in this session.

**Earlier in this session (docs review and spike):**

- **Spike README charts:** all 5 Mermaid blocks rendered without errors in Mermaid 11.4.1 in the
  app's browser (a local check page).
- **Spike calls:** 4 discovery probes, 6 auth probes, 90 structured-output trials plus an 18-trial
  re-run, all against the live CommandCode API; raw results kept in the scratch folder, summary in
  the spike note. The key was never printed or written to a file.

- **Link check:** a Node script over all 117 `*.md` files resolved every relative link and heading
  anchor; 0 broken.
- **Edits applied by exact-match replacement**; each pattern had to match exactly once or the file
  was not written.
- **Spec-coverage spot-check:** rows in `capabilities.md` §0 link a spec only where `grep` found the
  topic in it; four rows are marked *spec gap*.
- **Not verified:** the architecture documents other than `security.md` §6 and the PoC docs were
  not re-read in full.

## Verified earlier (2026-11-16)

- **Link check:** every relative link in every `*.md` resolved; 0 broken.
- **Contradiction sweep:** `grep` for "strict T0" / "no repository file reads" leaves only
  tier-scoped statements (MVP, G1), the rejected ADR-0019 record, and historical entries below.
- **npm evidence spot-check (live):** `web-tree-sitter 0.27.2`, `graphile-worker 0.18.0`,
  `zod 4.6.7`, `fastify 5.12.8`, `@octokit/app 16.1.4`, `vitest 5.1.0` all match
  `technical-approach.md` §13.
- **Secret scan:** no key, token, or private-key pattern in the tree.
- **Tree contents:** `git ls-files` is documentation, licence, and config only — no product code.
- **Environment:** `node -v` → `v24.19.0`; `pnpm -v` → `12.4.2`.
- **Not verified:** any model output, any install on a host, and the packages §13 lists as "not yet
  verified live" (Caddy, minisign, cosign, syft, testcontainers, fast-check, Biome, Playwright,
  Radix, Tailwind, kysely-codegen, license-checker, the grammar packages). Nothing here is a "works"
  claim.

## Blocked by

- **M1.0 exit:** none. The CI run is green (PR #5), S-C (1-07) is closed, and S-A (1-06) is done.
- **M1.1 and M1.2:** none. Q-051, Q-052, and DEP-13 were closed by the owner on 2026-11-28.
- **Specs:** none for the MVP. The six MVP-gate specs were approved on 2026-11-28 (MVP rows only).
  Every other spec is approved before the milestone that implements it (Phase 2 onward).
- **Installability is partly proven.** The image and the Compose bundle come up healthy on a clean
  Linux host (WP 1-13), and install dry-run defect D1 (the loopback setup listener) is fixed and
  tested. There is still no setup flow, CLI, or signed release. See [`../analysis/install-readiness-2026-11-15.md`](../analysis/install-readiness-2026-11-15.md).

## Open owner questions

The open list is now Q-001, Q-010, Q-011, Q-017, Q-018, Q-020, and Q-030 (Q-031, Q-049, Q-050, Q-051,
Q-052, and SF-01 were closed by the owner on 2026-11-28);
each has a recorded default and a close condition in
[`../analysis/open-questions.md`](../analysis/open-questions.md).
Everything else is closed by an accepted ADR (see the two closed tables there). None of the open
items blocks Phase 1b.

## G0 — passed 2026-11-16

The checklist and its evidence live in [`quality-gates.md`](quality-gates.md#g0--documentation-and-product-definition--passed-2026-11-16).

## Recent decisions

| ADR | Status | Summary |
| --- | ------ | ------- |
| ADR-0001 | accepted (owner directive) | Self-hosted, MIT, vendor-neutral. |
| ADR-0002 | accepted | The Cloudflare PoC is reference only. |
| ADR-0003 | accepted (Phase 1a) | Docker Compose is the reference deployment. |
| ADR-0004 | accepted (Phase 1a) | PostgreSQL is the source of truth. |
| ADR-0005 | accepted (Phase 1a) | TypeScript-first runtime for v1. |
| ADR-0006 | accepted (Phase 1a) | Queue + stateless workers, not per-run actors. |
| ADR-0007 | accepted (G0) | Token-aware context; PR review context is T0+ per ADR-0025. |
| ADR-0008 | accepted (G0) | Roles and trust boundaries. |
| ADR-0009 | accepted (owner directive) | MIT licence, no CLA. |
| ADR-0010 | accepted (Phase 1a; amended by ADR-0026) | Thin turn runner; no agent harness in v1. |
| ADR-0011 | accepted (G0) | Provider/model discovery; no free-text model; encrypted keys. |
| ADR-0012 | accepted (G0) | PR sessions; `suggest` default resolution, `auto`/`off` opt-in. |
| ADR-0013 | accepted (G0) | Manual-first triggering and dynamic agent routing. |
| ADR-0014 | accepted (G0) | Diff-only PR review; branch review + graph in v1.1. |
| ADR-0015 | accepted (G0) | Session capacity, interface, roles, and visibility. |
| ADR-0016 | accepted (G0) | Reviewer catalog, repo bindings, capabilities, fallback. |
| ADR-0017 | accepted (G0) | Knowledge sources, snapshots, grants, retrieval. |
| ADR-0018 | accepted (G0) | Release tiering; eval harness + hard caps in Phase 1. |
| ADR-0019 | rejected | T1 bounded reads for PR review; T0+ (ADR-0025) is the narrower accepted path. |
| ADR-0020 | accepted (Phase 1a) | Signed release bundle, verify before extract, no pipe-to-shell. |
| ADR-0021 | accepted (G0; TLS gate amended by ADR-0036) | Runtime-configured public origin; domain is a setup step. |
| ADR-0022 | accepted (G0; amended by ADR-0023, ADR-0031) | Helm chart, moved to v1.2 by ADR-0023. |
| ADR-0023 | accepted (G0) | Product direction: the auditable review layer; v1 is the trust loop. |
| ADR-0024 | accepted (G0) | Conversation safety, finding identity, evidence-gated resolution. |
| ADR-0025 | accepted (G0) | v1 pipeline: T0+ context, verifier, code-first chair, model roles. |
| ADR-0026 | accepted (Phase 1a) | v1 stack: HTTP/UI, GitHub client, parsing, crypto, observability, tests, layout. |
| ADR-0027 | accepted (owner, 2026-11-27) | Instruction files: the S11 set from the base SHA, default on; amends Q-032. |
| ADR-0028 | accepted (owner, 2026-11-27) | v1 resolution rights: maintainers override; only the owner dismisses critical. |
| ADR-0029 | accepted (owner, 2026-11-27) | Model capability probes: test auth and structured-output mode before binding. |
| ADR-0030 | accepted (owner, 2026-11-27) | Egress rule for local model servers: a pinned, owner-only exception for the `local` kind. |
| ADR-0031 | accepted (owner, 2026-11-28) | The v1.2 Helm chart runs the Compose roles; cron in `worker`, no scheduler Deployment. |
| ADR-0032 | accepted (owner, 2026-11-28) | Finding severity `critical`/`high`/`medium`/`low`; ranking weights 8/4/2/1. |
| ADR-0033 | accepted (owner, 2026-11-28) | No default noise budget; optional repo cap; fixed 50-comment safety ceiling. |
| ADR-0034 | accepted (owner delegated, 2026-11-28) | Accepted ADR bodies are frozen; a new ADR amends or supersedes; the old one gets a status-line pointer. |
| ADR-0035 | accepted (owner delegated, 2026-11-28; exceptions amended by ADR-0037) | `org_id NOT NULL` on every tenant-owned table, composite foreign keys; the instance org exists before setup. |
| ADR-0036 | accepted (owner, 2026-11-28) | TLS terminated in front: a `front` mode whose readiness proof is a signed webhook delivery plus `insecure_ssl` = `0`; closes DEP-13. |
| ADR-0037 | accepted (owner, 2026-11-28) | Dead worker's queue locks: 30 s heartbeats, a fenced release by the stuck-turn sweep after 2 min; closes Q-052. |

## History

### 2026-11-15 — product direction and capability intake

The owner moved the product to an **agentic reviewer**: per-PR sessions, manual-first triggering,
dynamic agent routing, provider/model discovery, encrypted keys, diff-only PR review, graph-backed
branch review (v1.1), `suggest` resolution. ADR-0010–ADR-0017 and the matching specs were written.
ADR-0023 narrowed v1 to the **trust loop** (install → provider → jury → diff review → verdict/dissent
→ receipt → session → feedback); ADR-0019 was rejected (no arbitrary file reads for PR review).
Owner decisions: no slash commands; labels, Check Run actions, and the UI picker only; capabilities
are first-class tenant objects; trigger and resolve authorization per ADR-0024.

Workstreams at the time: **A (quality spike) removed** by the owner on 2026-11-16; **B (install
readiness)** documented three blockers and no build — see
[`../analysis/install-readiness-2026-11-15.md`](../analysis/install-readiness-2026-11-15.md).

### 2026-11-14/15 — PoC study and knowledge base

Studied `PrakashSewani/jury-forge-poc` at `1cc22b7` (docs, source, migrations, CI) and captured the
live instance read-only through D1. Findings: 77-entry flaw register (F-001–F-077) in
[`../analysis/flaws.md`](../analysis/flaws.md), the keep/reject/rethink ledger, and the PoC section of
the knowledge base. Live evidence recorded in [`../poc/live-instance.md`](../poc/live-instance.md):
the only posted review's 8 findings all check out against the PR code, and the same reviewer that
failed with a provider 401 in the automatic run succeeded in a manual try run with 9 valid findings.
The instance was read-only throughout; no configuration was changed. The knowledge base
(`poc/`, `analysis/`, `product/`, `architecture/`, `delivery/`, `reference/`, `decisions/`),
`README.md`, `AGENTS.md`, the MIT `LICENSE`, the project skills, and the agent chain were created.

**Backlog (not committed to any tier):** B-01–B-08 (shadow mode, per-repo provider allowlist,
local/CLI diff review, large-PR handling, reviewers-as-code, history-seeded conventions, MCP surface,
PR walkthrough) in [`../product/capabilities.md`](../product/capabilities.md) §13, one spec each under
`../product/specs/`.

## How to update this file

- Change the phase table only when a phase actually starts or ends.
- Keep "Landed this session" to what landed in the current session; move older entries to `## History`
  as a short paragraph, not a transcript.
- "Verified" states what was run and observed, never "works".
- "Blocked by" names the exact question or dependency, not a vague concern.
- Exactly one "Next action".
