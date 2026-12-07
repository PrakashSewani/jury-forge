@AGENTS.md

# Working in this repository with Claude Code

`AGENTS.md` above is the contract and is binding. This file is what Claude Code needs on top of it:
where to look, which commands work, and the conventions and traps found while building M1.0 to M1.3.

## Start here

1. Read [`docs/delivery/status.md`](docs/delivery/status.md): the current handoff, the **single next
   action**, what is verified and what is not.
2. The work is a row of [`docs/delivery/implementation-plan.md`](docs/delivery/implementation-plan.md).
   Use the `work-package` skill: it is the working order from orientation to a merged PR.
3. The roles of the chain are subagents in `.claude/agents/` and the procedures are skills in
   `.claude/skills/`. Both are thin wrappers: the single sources are `.pi/agents/` and
   `.agents/skills/`, so edit those, never the wrappers (a test checks they agree).
4. Ask the owner, in one batch with a recommended default, when a spec, an ADR, or the plan leaves a
   choice open. Record any default you choose yourself as an open question.

## Commands

`pnpm` may not be installed on the machine: use `npx --yes pnpm@12.4.2 <cmd>` (the version
`package.json` pins).

| Need | Command |
| ---- | ------- |
| Everything CI runs | `npx --yes pnpm@12.4.2 check` (typecheck, Biome, dependency rules, licences, unit coverage, integration) |
| Typecheck | `npx tsc -p tsconfig.json` |
| Lint and format | `npx biome check --write <path>`; then `npx biome ci . --colors=off` to see what is left |
| Unit tests | `npx vitest run --project unit <path>` |
| Integration tests | `npx vitest run --project integration <file>` (needs Docker; starts PostgreSQL 17) |
| Regenerate DB types | `npx vitest run --project integration -u packages/store/src/db.generated.int.test.ts` |
| A model server with no key | `node scripts/dev-stub.ts` (`pnpm dev:stub`; `STUB_PORT`, `STUB_KEY`): scripted OpenAI and Messages answers, valid for any schema; `startStubProvider` in `@jury-forge/testkit` for tests |
| Web app | `npx --yes pnpm@12.4.2 --filter @jury-forge/web build` (to `apps/web/dist`), then `npx --yes pnpm@12.4.2 e2e` (Playwright + axe against it; first run: `pnpm --filter @jury-forge/web exec playwright install chromium`). `apps/web` has its own `tsconfig.json` (DOM, JSX) and the root `typecheck` runs both. |
| Eval | `npx --yes pnpm@12.4.2 eval` runs the labelled fixtures through the real pipeline steps on a scripted model and prints a scorecard (precision, recall, invariant violations). It is part of `check`, so it blocks a merge. A change to the pipeline's behaviour that moves a number moves a fixture in the same PR; a new kind of failure gets a fixture first. `packages/evals/src/fixtures.ts`. |
| Image | `docker build -t jury-forge:local .`; the unpacked root filesystem must stay under 250,000,000 bytes |

Capture `check`'s exit code with `cmd > log 2>&1; echo $?`: a pipe hides it.

## Layout

`packages/`: `contracts` (zod schemas, ports; imports nothing), `domain` (pure rules, no I/O),
`crypto` (envelope encryption, tokens), `gateway` (egress, provider catalog, the AI SDK and the
capability probe), `store` (Kysely repositories, migrations, the queue adapter), `pipeline` (the turn
runner), `forge` (GitHub adapter, later), `parsing`, `testkit`. `apps/server` has the roles `app`,
`worker`, `migrate`, and `doctor`. `apps/web` is the React SPA the app serves under `/app/` (`apps/server/src/web-static.ts`; the image holds the build in `web/` beside `dist/`). Import boundaries are enforced by `.dependency-cruiser.cjs`.

## Conventions

- TypeScript is strict with `exactOptionalPropertyTypes`: leave a key out instead of setting it to
  `undefined`. Imports end in `.ts`. zod 4. JSON in the API is `snake_case`.
- Tenant tables are reached through `store.forOrg(orgId)`; a mutation and its audit row share a
  transaction; a refusal is audited outside the failing one.
- Errors that reach a client are `SetupProblem` with a stable `code`. No secret, response body, header,
  or provider message goes into a log line, an error, an audit row, or a report; tests assert it.
- Tests: `*.test.ts` unit, `*.int.test.ts` integration, `*.fixture.ts` shared fakes. Use fast-check for
  rules, and break the rule that matters on purpose to see its test fail.
- Docs change in the same PR as the code: the spec's "As built" section, `data-model.md`,
  `security.md`, `status.md`, and the plan.

## Traps

- Biome rewraps what you write. Re-read a file before a text replacement, and do not send its output
  to `/dev/null`: that hides the lint errors CI will fail on.
- Never `git stash`. Keep scratch files in the session scratchpad, not in `/tmp` or the repo.
- Never read or print a setup token, a provider key, or the master key. Test output can contain
  throwaway setup tokens from ephemeral containers; do not paste it.
- `queue.int.test.ts` ("fences a live worker…", ADR-0037) timed out on CI in three of the four PRs #53 to #56. The cause was the test, not the queue:
  the live worker's own heartbeat could land between back-dating it and the sweep, so the worker looked alive and its exit never came. It now retries the
  back-date and sweep and fails with a message instead of hanging (PR #56). If it fails again, read it as a real fault in fencing.
- The SDK's own errors carry request and response bodies. Classify by status and class, never by body.
- The `image (linux/arm64)` job's `doctor` check for `api.github.com` failed on a runner network blip twice (PRs #36 and #43) and
  passed on rerun. Rerun the failed job once and note it; do not "fix" it blindly.
- The web app runs under a strict CSP (no inline script or style, no external origin): do not add a library that injects a `<style>` tag
  (Radix's dialog does; the shell uses the native `<dialog>`), and keep the browser tests free of console errors, which they assert.
- Do not change the agent's own permissions or settings (`.claude/settings*.json`) without the owner
  asking for exactly that.
- Commit and push only when asked. The flow is a branch, a PR into `dev`, every CI job green, then a
  merge commit when the owner has authorised the merge.
