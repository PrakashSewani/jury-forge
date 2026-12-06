# Open questions

Questions that need an owner decision. Each has a **default assumption** so work can continue, and
a **close condition** so it does not float forever. Do not silently resolve these in code.

> **G0 (2026-11-16):** the owner accepted the default assumptions for Q-028 and Q-032–Q-048; they are
> closed and binding. Phase 1a then decided the technology questions. Closed IDs are kept in the
> tables below so other documents can keep citing them. Only the rows in "Still open" need action.

## Still open

| ID    | Question | Why it matters | Default assumption | Close condition |
| ----- | -------- | -------------- | ------------------ | --------------- |
| Q-001 | What are the final product capabilities the owner will provide? | The architecture and roadmap are provisional until they are known. | The 2026-11-15 agentic set, extended by the 2026-11-16 deep dive: per-PR sessions, manual-first triggers, capability-selectable reviewers, provider/model discovery, encrypted keys, diff-only PR review, branch review + graph in v1.1, `suggest` resolution, Docker. | Owner delivers further capabilities; `docs/product/capabilities.md` is updated and an ADR records the scope. |
| Q-010 | What is the evaluation benchmark? | Without it, "better" is unmeasurable. | A curated set of labelled PRs (bugs, security, tests, docs) plus a live dogfood repo; precision/recall and acceptance. | Benchmark spec + first baseline (Phase 3). |
| Q-011 | Is a hosted demo/cloud offering in scope? | The product is self-hosted; a demo still helps adoption. | A read-only demo instance with a fake forge and a local model; no central service for customer code. | Go-to-market decision. |
| Q-017 | Is a single maintainer + agent chain the delivery model? | Capacity planning and bus factor. | Yes for now; docs-first and automation are the mitigation. | Ongoing. |
| Q-018 | What does "self-hosted" mean for air-gapped environments? | Some buyers cannot reach the public internet. | Core review works with a local model and no telemetry; forge connectivity still requires network or a mirror. | Deployment doc + offline install test. |
| Q-020 | What is the first paid-tier boundary, if any? | MIT core must stay useful. | No paid tier required; optional support/managed hosting can come later without closing the core. | Business decision; not a v1 blocker. |
| Q-030 | Is a single-container evaluation mode in the first release? | The Compose + Postgres + queue install is heavy for the small-team persona. | Documented as a labelled evaluation mode after the Compose path passes G1 (ADR-0003 option 2); not a separate architecture. | Clean-machine install spike with timings. |
| Q-053 | Three provider-catalog defaults chosen while building WP 1-19-1: when is a catalog `stale`, who restores a reviewer after its model returns, and are tiered long-context prices modelled? | The spec says "until it expires" and gives no period; a refresh that returns a partial list would flip reviewers to `configuration_error`; OpenRouter lists a higher price above a prompt size (`pricing.overrides`). | **Stale after 72 hours** (three missed daily refreshes; `CATALOG_STALE_AFTER_MS`). **No automatic restore:** a reviewer set to `configuration_error` stays so until the owner acts (the reviewer page, WP 1-43), and a returned model is reported, never silently re-bound; an empty list is refused so one bad answer cannot flag every reviewer. **Base price only:** `overrides` are ignored, so an estimate for a very long prompt can be low; budgets stay token-based. | The owner amends any of the three, or the first operator report. |
| Q-054 | What are the probe's numeric defaults? | ADR-0029 leaves the p90 latency limit, the cases and runs, and the probe's call timeout open, and Q-031 sized only the output cap. | Chosen while building WP 1-19a-1: a passing mode's **p90 latency is at most 45 s**; a **call is aborted at 60 s**; **three cases twice each** (a defect, a clean change, an injection), so 18 calls over three modes; the auth step has 256 output tokens; the budget is 60,000 tokens and the per-call output cap is 4,000. A model that is slower than 45 s at p90 cannot be bound until the owner raises the limit. | The owner amends any of them, or the first operator report. |
| Q-055 | What are the gateway's numeric defaults? | Q-031 fixed the caps (4,000 output tokens a call, input up to 70 % of the window and at most 100,000, 10 minutes a turn) but not the per-provider limit, the call timeout, or the cap for a model whose context window is unknown. | Chosen while building WP 1-20: **60 requests a minute per provider, a burst of 10, and 4 calls in flight**; a call that waits longer than **60 s** for its turn fails as `queue_timeout` (transient); a single call times out at **120 s**; an **unknown context window allows 32,000 input tokens**. All are code constants, not yet instance settings. | The owner amends any of them, or the first operator report. |
| Q-056 | How aggressive is secret redaction by default? | A rule that is too loose lets a credential reach a provider; one that is too tight blanks code the review needs. | The gitleaks-derived ruleset of WP 1-22, redacting (never blocking) in every prompt and every kept copy, with entropy floors of 3 to 3.6 bits for the shape-based rules. No per-repository allowlist, block mode, or path exclusion yet. | The owner chooses redact versus block per repository (Phase 2), or the first false-positive report. |
| Q-057 | How old may a webhook event be, and what is done with one too large to keep? | T-08 asks for a replay window and the artefact cap is 2 MiB. | An event older than **3 days** (GitHub's redelivery window) is recorded `ignored:stale`; a payload over **2 MiB** is recorded `ignored:payload_too_large` and answered 202, because nothing this product acts on is that large. A payload with no timestamp relies on the unique delivery id. | The owner amends either, or the first dropped event that mattered. |
| Q-058 | Has the forge adapter been run against real GitHub? Spike S-D (review-thread resolve and unresolve, reaction listing limits) is only contract-level. | The adapter's calls follow GitHub's REST and GraphQL references, and the fake API is written from the same references, so a difference in GitHub's real behaviour would not show. | **No.** The contract suite and the fake are the only evidence. A file larger than **256 KiB** is reported, not read, and a response larger than **8 MiB** is `too_large`. The live run needs the owner's App and a test repository. | The owner runs S-D against a test repository (create a review with comments, resolve and reopen a thread, redeliver), or the first real run of the first review. |
| Q-059 | What are the write queue's numbers? | ADR-0024 fixes at most one mutation a second and honouring `Retry-After`; it does not fix the rest. | **No `Retry-After`: hold off 60 s, doubling on each repeat, at most an hour** (GitHub's secondary-limit guidance). **A wait over 15 s is not slept in a worker:** the job is put back for that time, at most 20 times, then fails to the queue's own retry (5 attempts). **Reads are not paced** (they count against the primary limit only). **A slot taken for a write that is then refused as too long a wait is not given back** (the next slot moves a second; harmless). | The first real installation that hits a limit, or the owner. |
| Q-060 | What does ADR-0024 section 1 leave open for the safety core? | The table says write access starts a review and a collaborator may reply; it does not say how write access is read, what an unknown fork status means, or how a member without write access is treated. | **A review request needs the sender's permission from GitHub** (`write`, `maintain`, `admin`); a label or Check Run action alone is not trusted, because GitHub lets a triager label. **A reply needs `OWNER`, `MEMBER`, or `COLLABORATOR`, or to be the pull request's author**, so an organisation member with only read access can reply (ADR-0024's literal table); tighten to a looked-up permission if that is too wide. **An unknown fork status is treated as a fork** (content untrusted). **A comment made through any GitHub App is never a turn**, even by a human (a relay's comment is not a person's). **Hourly user limit is by public login, case-insensitive.** | The first public repository, or the owner. |
| Q-061 | How does the MVP router read what the spec leaves open? | The spec says binding, availability, and budget; it does not say what "available" means for a model, what happens when only default reviewers exist and none can run, or when the session and turn are created. | **A model is available when a probe passed for any endpoint it offers at the current probe and SDK versions** (the binding gate). **Path, language, and label scope on a binding are not evaluated in the MVP** (the diff is not known at admission; v1). **Only default reviewers bound and none can run is a fallback (`no_reviewer_can_run`)**, shown like the others, never a clean review. **The session is created by the first admitted review request**, a repeat request makes another queued turn for the same session (the debounce is the job's, WP 1-27), and **the turn is not enqueued until the Check Run work (WP 1-27)**. **A blocking budget counts the day, week, or month's rollup for its scope**; a per-turn cap is enforced inside the turn. | The first real run, or the owner. |
| Q-062 | How does the MVP read what the Check Run spec leaves open? | The spec fixes the phases and the placeholder rules; it does not say what happens to a completed check on a re-trigger, whether forks get the comment by default, or when the routed turn gets its job. | **A re-trigger on the same commit updates the existing Check Run** (back to `queued`; GitHub accepting that is not yet verified live, Q-058). **Forks get the progress comment by default** (`commentOnForks` true); a repository policy for it is v1. **The fallback comment is posted for every trigger, including the Check Run action** (the user needs the remedy). **The routed turn is not enqueued until the pipeline's steps exist** (WP 1-29 to 1-34): a turn with no steps would end as a clean review of nothing. **A Check Run found by `external_id` is trusted without checking its App** (only the App that made a check can update it, so a foreign copy fails to update rather than being hijacked). | The first real run, or the owner. |
| Q-063 | What are the cron numbers and edges the spec leaves open? | The spec gives intervals and the 20-minute stuck threshold; not the walk's size, the staggering, or what a sweep does when the host is down. | **The reconciler walks at most 200 repositories a tick** (one issues-list call each, six ticks an hour, so about 1,200 reads an hour at the cap against GitHub's 5,000). **A label with no labeler in the host's last 1,000 events starts nothing.** **The catalogue refresh is spread over an hour by a hash of the provider id, at 03:17 UTC**; retention runs at 04:07 UTC. **The stuck threshold is a parameter, default 20 minutes, with no setting yet** (the settings page, WP 1-43, owns it). **A sweep fails the turn first and completes the Check Run second**: if the host is down the turn is failed and the Check Run is left for the next review of that commit. **A turn that is `queued` and never started is not swept** (routed turns wait for the pipeline, WP 1-29). | The first long-lived instance, or the owner. |
| Q-064 | How does the MVP fetch read what ADR-0027 and the config spec leave open? | ADR-0027 fixes the files and "about 8 KB" each; it does not fix the total, how a path-specific file is matched, what an oversize file does, or what the config does in the MVP. | **Total instruction budget 32 KiB; a file over 64 KiB is skipped, not cut.** **A path-specific file applies when its `applyTo` matches any path the pull request changes** (ADR-0027 says per hunk; a per-hunk match is the prompt builder's, WP 1-31, which sees hunks); a file with no `applyTo` applies everywhere; at most 20 are read. **`.jury-forge.yml` is validated and recorded and applies nothing in the MVP** (manual review is the MVP's trigger; the keys are v1). **A diff the host will not give whole, or over the 2 MiB artefact cap, is recorded as `too_large` or `over_cap` and is not a failure** (the planner, WP 1-30, owns large pull requests). **The diff is stored as the host sent it** (redaction runs where the prompt is built). **The `fetch` step is not yet run by a job**: the turn gets its job when the last step exists (WP 1-34), because a turn with a missing step would finish as a clean review of nothing. | The first real review, or the owner. |
| Q-065 | How does the MVP planner read what ADR-0025 section 2 leaves open? | The ADR says "ordered by the repo's main languages, additions before deletion-only hunks, fitted largest-first"; it does not say how the three combine, what a summary costs, or what the fixed prompt reserves. | **The sort is language, then additions before deletion-only files, then largest patch first, then path** (so the repository's language is read first, and within a language the largest patch). **A summary line costs 30 tokens, from 10 % of the budget up to 2,000.** **3,000 tokens are reserved for the system prompt and the pull request's text** until the prompt builder (WP 1-31) measures them. **"Main languages" are the repository's language plus the pull request's own languages by file count**; the host's per-repository language statistics are not fetched. **Patches are read whole or not at all** (reviewing one oversized patch in ranges is not tiered). **A diff over the 2 MiB artefact cap cannot be reviewed in the MVP** (its files are listed unread). **The manifest lives in the plan step's output; the `coverage_manifests` row is written by the publish step (WP 1-34) with the final states**, once provider errors and caps are known. | The first large real pull request, or the owner. |

## Closed by the owner (2026-11-28)

| ID | Question | Decision | Recorded in |
| -- | -------- | -------- | ----------- |
| Q-031 | What are the default per-turn token/tool/wall-clock caps? | Output ≤ 4,000 tokens per model call; input ≤ min(70 % of the bound model's context, 100,000 tokens); ≤ 10 min wall-clock per turn. Instance settings that a repo can only tighten; revisit with benchmark v0. Evidence: the 2026-11-27 spike (680–920 output tokens per juror call; a runaway hit 8,000 after about 100 s). | `architecture/technical-approach.md` §14, `product/capabilities.md` §7 |
| Q-049 | Does a GitHub-native resolve of a `critical` finding by a non-owner clear a `failure` merge gate? | No. It is recorded as a human resolve, but only a verified fix (S2) or an owner dismissal clears the gate (ADR-0028). | ADR-0028 (GitHub-native resolution) |
| Q-050 | How do ADR-0015's session numbers combine with ADR-0024's budgets? | ADR-0024's numbers are hard ceilings that stop with a hand-off; ADR-0015's 20 turns/session is a soft quota that only warns; its 3-consecutive-agent-turns rule stops automatic turns until a human acts. | `product/specs/session-capacity-and-visibility.md` §3 |
| SF-01 | Default comment budget? | No default noise budget; an optional repo cap; a fixed 50-comment safety ceiling (ADR-0033). | ADR-0033, `product/specs/standout-features.md` S3 |
| Q-051 | May a production dependency carry the Python-2.0 licence? | Only by a named exception: `argparse` 2.0.1 (in graphile-worker's tree, used only by js-yaml's CLI) gets a `scope: all` entry in `licence-policy.json` with its reason; Python-2.0 is not added to the allowlist. The entry landed in WP 1-09, when kysely-codegen brought the same package (it was planned for WP 1-10). | `architecture/technical-approach.md` §13, [spike S-A](spikes/2026-11-28-queue-serialization-debounce.md) |
| Q-052 | How is a dead worker's queue lock released? | Worker heartbeats every 30 s in `worker_heartbeats`; the 5-minute stuck-turn sweep fences pools silent for 2 minutes and calls `forceUnlockWorkers`; a fenced worker aborts its jobs and exits. | [ADR-0037](../decisions/ADR-0037-dead-worker-lock-release.md) |

## Closed at G0 (2026-11-16)

The owner accepted these; they are binding.

| ID | Question | Decision | Recorded in |
| -- | -------- | -------- | ----------- |
| Q-028 | Who can trigger/resolve besides the bot? | Write roles (and the PR author on its own threads) trigger; others and bots never start a turn; forks skipped by default. Resolve: owner/admin any, SME in domain, maintainer reopen only, author/auditor read; every action audited. **v1 amended (2026-11-27):** maintainer accepts, dismisses, and reopens, except that only the owner dismisses or resolves a `critical` finding. | ADR-0024 §1, ADR-0012, ADR-0028 |
| Q-032 | Does diff-only allow `AGENTS.md`/`CONTRIBUTING.md` as a capped instruction input? | Yes: those two files only, at the base SHA, ~8 KB each, trust-labelled as instructions context; no other file read. **Amended (2026-11-27):** the S11 set of six instruction-file types, same rules, default on. | ADR-0023, ADR-0027, `product/specs/knowledge-system.md` |
| Q-033 | Is the per-repo provider allowlist (B-02) in v1? | No: the egress/redaction receipt is v1; the per-repo allowlist stays v1.x unless a buyer requires it. | ADR-0023 |
| Q-034 | Primary ICP? | The 20–200 person org with a platform/security function; the solo/homelab persona is served by the labelled evaluation mode. | ADR-0023, `product/vision.md`, `product/personas.md` |
| Q-035 | Are validated suggested fixes MVP or v1? | v1: single-hunk GitHub `suggestion` blocks validated against the reviewed SHA; multi-file fixes v1.x; never MVP. | ADR-0025 (Q-042), `product/capabilities.md` §6 |
| Q-036 | Starter/default jury on install? | A three-reviewer default jury on install (opt-out) plus a one-click "bind starter jury" action on the fallback. | ADR-0023, `product/specs/reviewer-assignment-and-roles.md` §8 |
| Q-037 | Does PR review expand each hunk to its enclosing function (T0+)? | Yes, in v1: ~200 lines per hunk, deterministic, recorded in the coverage manifest; reads only files already in the diff. | ADR-0025 §1 (narrows ADR-0019) |
| Q-038 | Add a non-voting verifier before the chair? | Yes, v1: `confirmed`/`unconfirmed`/`wrong`; it never votes or adds findings. | ADR-0025 §4 |
| Q-039 | Are jury charges (pass/fail checks) v1? | Yes, v1; max 10 per repo by default. | `product/specs/standout-features.md` (S12) |
| Q-040 | Promote large-PR handling (B-04)? | Yes: deterministic fitting + coverage manifest, and it is in the MVP. | ADR-0025 §2 |
| Q-041 | Ingest existing CI SARIF results as juror evidence? | Yes, v1, read-only from the PR's check runs; running analyzers ourselves is v1.x and needs an ADR. | ADR-0025 §3, `product/specs/standout-features.md` (S13) |
| Q-042 | Validated GitHub `suggestion` blocks in v1? | Yes, single-hunk only, with an applied-cleanly check in code. | ADR-0025 (Q-035) |
| Q-043 | Check Run merge-gate policy? | `neutral` by default; opt-in `failure` on unresolved critical findings or a failed charge. | `product/specs/jury-output.md` (Check Run policy) |
| Q-044 | Instance model roles (`reasoning`/`fast`)? | Yes, v1: `reasoning` for jurors/verifier/appeals, `fast` for classification and summaries. | ADR-0025 §5, ADR-0011 |
| Q-045 | Egress preview in v1? | Yes; replay stays v1.x. | `product/specs/standout-features.md` |
| Q-046 | Default retention? | Raw prompts/responses 30 d; findings and receipts 1 y; configurable. | ADR-0025, `architecture/security.md` |
| Q-047 | First forge after GitHub? | GHES, then GitLab self-managed. | `delivery/roadmap.md` v1.x, ADR-0018 |
| Q-048 | v1 hardware floor? | 2 vCPU / 4 GB / 20 GB for ≤20 developers, release-gated. | ADR-0026, `architecture/technical-approach.md` §6 |

## Closed at Phase 1a and earlier (2026-11-14 → 2026-11-16)

These were answered by an accepted ADR or an approved document. Listed so no one re-opens them by
accident.

| ID | Question | Decision | Recorded in |
| -- | -------- | -------- | ----------- |
| Q-002 | Which deployment is the primary target? | Docker Compose is the reference; the all-in-one mode is a labelled evaluation mode; the Helm chart is v1.2 and secondary. | ADR-0003, ADR-0022 as amended |
| Q-003 | Which database is the source of truth? | PostgreSQL only, for queue and artefacts too; a SQLite-backed single-user mode is explicitly not decided. | ADR-0004 |
| Q-004 | Multi-tenancy in v1? | One instance per organisation; the data model is tenant-scoped from day one. | ADR-0008 |
| Q-005 | Roles/teams in v1? | v1 ships owner/maintainer/reader; the full model is owner/admin/maintainer/viewer/auditor, with SME and catalog roles in v1.2. | ADR-0008, ADR-0023 |
| Q-006 | Which forges in v1? | GitHub.com in v1; GHES in v1.1; GitLab after that. | ADR-0018, ADR-0023 |
| Q-007 | Which model providers are first-class? | OpenAI-compatible and Anthropic-compatible HTTP APIs, plus a local server (Ollama/vLLM) behind the same boundary. | ADR-0011, ADR-0026 |
| Q-008 | What is the publish policy? | Non-blocking by default: the Check Run concludes `neutral`; per-repo policy may request changes or set `failure`. | `product/specs/jury-output.md`, Q-043 |
| Q-009 | Code index/RAG in v1 or v1.1? | v1.1, measurement-gated; embeddings deferred. | ADR-0014, ADR-0018 |
| Q-012 | What is the support matrix? | Ubuntu 24.04 LTS; Docker 24+/Compose v2; amd64 + arm64; Postgres 17 bundled, 16 tested; Node 24 LTS. | Owner confirmation 2026-11-15, ADR-0026 |
| Q-013 | What telemetry is collected? | None by default and no phone-home; `TELEMETRY=off`; optional and documented at most. | `architecture/deployment.md`, `architecture/observability.md`, AGENTS.md |
| Q-014 | Data retention default? | Superseded by Q-046: 30 d raw prompts/responses, 1 y findings and receipts. | Q-046, ADR-0025 |
| Q-015 | Licence and contribution model? | MIT, no CLA; `CONTRIBUTING.md` and `SECURITY.md` exist. | ADR-0009, repository root |
| Q-016 | Release cadence and versioning? | SemVer, signed images with SBOM and provenance, changelog with migration notes; no fixed calendar cadence is committed yet. | `architecture/technical-approach.md` §18, `delivery/ways-of-working.md` |
| Q-019 | Which UI stack and design system? | React 19 + Vite 8 + TanStack Router/Query, Radix + Tailwind, served by `app`. | ADR-0026 |
| Q-021 | Which agent harness? | None in v1: a thin turn runner on the `ai` SDK, with the provider gateway behind a port. | ADR-0010 as amended |
| Q-022 | How does a user ask for a review? | Check Run actions and `jury:*` mode/capability labels plus the UI picker; no slash commands. | ADR-0013 |
| Q-023 | Must the user confirm before resolution? | `suggest` is the default; `auto` is opt-in behind the evidence gate; `off` leaves it to humans. | ADR-0012, ADR-0024 |
| Q-024 | Automatic review policy: config-as-code or UI? | Opt-in config-as-code (`.jury-forge.yml` / `.github/jury-forge.yml`, org default later); no per-repo enable/disable UI. | ADR-0013 |
| Q-025 | Which languages get deep symbols? | Eight shipped grammars (TS/JS/TSX, Python, Go, Java, C#, Rust, Ruby, PHP); everything else uses the ±20-line fallback. | `architecture/technical-approach.md` §3.8 |
| Q-026 | Graph store: Postgres adjacency or a graph database? | Postgres adjacency first; a dedicated store only if measured scale demands it. | ADR-0014 |
| Q-027 | Session/message retention? | Included in Q-046: 30 d raw, 1 y findings and receipts, configurable. | Q-046 |
| Q-029 | How do we differ from existing self-hostable reviewers? | The privacy/audit story, jury + durable conversation, and the verifiable receipt; breadth is not the differentiator. | `analysis/competitive-landscape-2026-11-16.md` |

Backlog-specific questions are tracked inside their specs, not as global Q-IDs:
`SH-01…` (shadow mode), `PA-01…` (provider allowlist), `CLI-01…` (local CLI),
`LP-01…` (large PRs), `RC-01…` (reviewers-as-code), `HS-01…` (history-seeded conventions),
`MCP-01…` (MCP surface), `PW-01…` (PR walkthrough).

> **ID convention:** Q-xxx IDs in this table are global. Spec-local questions use a spec prefix
> (`AG-`, `KG-`, `SC-`, `RV-`, `KN-`, `UI-`, `SH-`, `PA-`, `CLI-`, `LP-`, `RC-`, `HS-`, `MCP-`, `PW-`).
> Promote a spec-local question to a global Q-ID when it blocks a cross-cutting decision.

## How to close a question

1. Write the options and trade-offs in an ADR.
2. Get the owner's decision (or record a default with a revisit date).
3. Update the affected docs and `docs/delivery/status.md`.
4. Move the row to a closed table with the ID, the decision, and where it is recorded.

## Questions we should not answer yet

- Exact pricing, if any.
- Exact hosting partner, if any.
- Exact model vendor partnerships.
- A marketplace for reviewers or packs.
- Auto-fix or auto-merge.

These depend on the capability list and the first release's reception. Keeping them out of the
critical path is deliberate.
