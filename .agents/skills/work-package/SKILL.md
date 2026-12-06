---
name: work-package
description: Deliver one Jury Forge work package from the implementation plan, from reading the handoff to a merged pull request. Use when the owner says "start the next item", names a WP number, or asks to build the next milestone row; it is the implementer's and verifier's working procedure in one place.
---

# Work package

How a work package (WP) of `docs/delivery/implementation-plan.md` is built here. It follows
`AGENTS.md`; this is the working order that has held up across M1.0 to M1.3.

## 1. Orient, and stop for what is not decided

1. Read `docs/delivery/status.md` (the handoff and the single next action), the plan row and its
   "Done when", and the spec the WP implements. A spec is built only after its rows are approved
   (`docs/product/specs/README.md`); a durable choice needs an accepted ADR.
2. Read the code the WP touches and its nearest tests. Copy the existing pattern (a service, a route, a
   store function, a test fixture) rather than inventing one.
3. List what the docs leave open. **Ask the owner in one batch**, recommended default first: how to
   split the WP into pull requests, any rule the spec leaves out, and any new dependency. Do not guess
   a requirement. Record every default you choose yourself as an open question (`open-questions.md`)
   so the owner can amend it.

## 2. Evidence before design

- Resolve package versions live (`npm view <pkg> version license`); never use a remembered version.
- Read an external API's real behaviour: fetch the public endpoint or its docs, or capture what an SDK
  puts on the wire with a capturing `fetch`. Record the date. A fixture is cut from a real answer.
- Measure before you assume a limit (response sizes, image size against the 250 MB gate).

## 3. Build bottom-up, one layer at a time

Migration (expand-only, with its down migration; regenerate `db.generated.ts` with
`vitest run --project integration -u packages/store/src/db.generated.int.test.ts`) → `domain` (pure
rules, property-tested; "models propose, code decides") → `gateway` / `store` → the service in
`apps/server` → routes → the `worker` job if it runs long. Each layer gets its tests before the next.

- Tenant data goes through `store.forOrg`; every mutation is audited in the same transaction; a refusal
  is audited outside the failing transaction (`recordProviderRefusal` is the pattern).
- Owner actions: `requireOwner`, the exact Origin and CSRF token, and `requireFreshOwner` for
  credential changes. Errors are `SetupProblem` with a stable `code`; JSON is `snake_case`.
- A secret appears in no log line, error, audit row, report, or response. Test that it does not.
- Anything outbound goes through the egress module, one rule per provider.
- TypeScript here is strict with `exactOptionalPropertyTypes`: leave a key out rather than set it to
  `undefined`. Imports end in `.ts`.

## 4. Tests that can fail

- Unit tests beside the code (`*.test.ts`), integration tests against PostgreSQL 17 (`*.int.test.ts`,
  Docker needed), shared fakes in `*.fixture.ts`.
- Cover the failure modes, not only the happy path: refused, duplicate, concurrent, stale, empty, over
  the cap, hostile input, a cancel.
- **Mutation-check the rule that matters**: break it on purpose, see the test fail, restore the file.
  This session's tests caught real bugs this way and by plain failure (a repair that ran when it should
  not, a cancel reported as a connection error).
- A bug fix carries a regression test.

## 5. Docs in the same pull request

The spec's "As built" section, `data-model.md`, `security.md`, `deployment.md`, `operations.md`, and
technical-approach where they changed; `open-questions.md` for defaults you chose; the plan's progress
note; and `status.md` (what landed, what was verified, what was not, and the single next action).

## 6. Verify and report honestly

- `npx --yes pnpm@12.4.2 check` if `pnpm` is not installed. Capture the exit code without a pipe
  (`cmd > log 2>&1; echo $?`): a pipe hides it. Never hide Biome output with `>/dev/null`.
- If a dependency or the Dockerfile changed: `docker build`, measure
  `docker export | wc -c` (limit 250,000,000), and import the new code inside the distroless image.
- Say what was run, what was observed, and what was **not** verified (a real provider, a browser).

## 7. Pull request

Branch `feat/<topic>` from an up-to-date `dev`; commits end with the attribution line; the PR body has
what changed, why, evidence, docs touched, not verified, and open questions. Wait for all CI jobs. A
failed job: read the log first; a test that passed locally and times out on a loaded runner is rerun
once (and noted in `status.md`), anything else is fixed. Merge only when the owner has authorised it,
with a merge commit, then update the tracker from `dev`. Never push to `dev`, never `git stash`, keep
scratch files in the session scratchpad.
