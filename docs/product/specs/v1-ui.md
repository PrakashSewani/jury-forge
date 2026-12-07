# Spec: v1 UI scope

- Status: draft for owner review
- Date: 2026-11-15
- Owner: product + frontend
- Related: ADR-0015 (interface), ADR-0023 (direction), [`jury-output.md`](jury-output.md),
  [`review-progress-and-completion.md`](review-progress-and-completion.md)
- Parent: [`agentic-review-sessions.md`](agentic-review-sessions.md)

## Principle

**GitHub is the conversation. The website is the control plane and the deep view.**

V1 does not need to be a full code-review IDE, and it does not need to be a platform console. It
needs to make setup, sessions, the three reviewers, providers, receipts, and audit explainable. The
diff itself can link to GitHub.

## V1 pages (the trust loop)

| Page | What it does | v1 |
| ---- | ------------ | :-: |
| **Setup** | Origin, GitHub App, claim, provider, default jury, first review | ✓ |
| **Overview** | Readiness, active/waiting sessions, recent failures, cost, review receipts | ✓ |
| **Sessions** | Inbox/list with filters (repo, state, author, reviewer, waiting) | ✓ |
| **Session detail** | Timeline, jury panel, receipt, findings, resolve/reopen, link to GitHub, cost | ✓ |
| **Reviewers** | The three built-in reviewers (Security, Correctness, Tests); edit instructions/model; status | ✓ |
| **Repositories** | Bind the three reviewers, path scopes, no-reviewer status; no enable toggle | ✓ |
| **Providers** | Add/verify/refresh, model catalog, key rotation, health | ✓ |
| **Settings** | Caps, retention, verdict policy, workspace name; three roles | ✓ |
| **Audit** | Triggers, turns, model calls, receipts, resolutions, overrides, exports | ✓ |
| **Memory** | Repo suppressions and human-confirmed facts: view, edit, expire, purge (S4) | ✓ |
| **Egress preview** | Exact redacted payload for a repo before the first provider call | ✓ |
| **Scorecard** | Simple per-juror and per-rule table: posted, accepted, wrong, appealed | ✓ |
| **Capabilities** | Capability registry, labels, SME/admin approval | v1.x |
| **Reviewer studio** | Full 8-step create/approve/version flow | v1.x |
| **Knowledge** | Packs/doc links, grants, retrieval preview | v1.x |
| **Analytics** | Advanced scorecards, acceptance, cost trends | v1.2 |

## Session detail (the core screen)

- Header: repo, PR, mode (`pr-review`), state, generation, participants, labels.
- **Progress strip:** the same state as the Check Run (`queued` / `in progress` / `completed` /
  `failed` / `cancelled`), with the elapsed time and the current phase. It is the live view of the
  Check Run, not a second status.
- Timeline:
  - trigger and actor,
  - reviewer selection (ran/skipped/why),
  - tool calls (name, target, duration, result summary),
  - findings (severity, file/line, evidence, reviewer, model, confidence),
  - agent replies and human replies,
  - resolution / override / reopen, with actor and reason.
- **Jury panel:** composition, deliberation (merged duplicates, disagreements), chair rule and
  verdict, per-finding provenance; see [`jury-output.md`](jury-output.md).
- **Receipt panel:** provider, model, tokens, redactions, withheld files, coverage manifest, verifier
  counts, chair rules, suppressions, preset/estimate, signature status; download JSON; link from the
  PR review.
- **Appeals and rechecks:** appeal outcomes and "verified fixed" events in the timeline.
- Actions: reply, ask a follow-up, pause, retrigger, resolve/reopen via the UI (role-gated), link to
  GitHub thread. `suggest` is the default: the agent proposes, the human resolves natively/UI;
  `auto` is opt-in. No slash commands.
- Cost strip: tokens in/out/cache, model, provider, estimated vs actual cost.
- “View on GitHub” deep link.

No inline commenting from the website in v1; the conversation lives in GitHub. The website is a
read/act surface for the session, not a second comment editor. If UI replies are enabled (UI-02),
they post to the **same GitHub thread** through the API and the UI shows the GitHub record; the
website never becomes a separate conversation store.

## Reviewers (v1)

V1 has **three built-in reviewers**: Security, Correctness, Tests. The page is a simple editor, not
the studio:

- name, description, status (active/draft);
- provider + model (catalog only, no free text);
- instructions and rules;
- default budget (tokens);
- version + last edited by;
- “Try on a PR” (no publish).

The full 8-step studio (capabilities, knowledge, tools, availability, approval) is v1.x and lives in
[`reviewer-assignment-and-roles.md`](reviewer-assignment-and-roles.md#22-reviewer-creation-screen).

## Repositories (v1)

- No enable/disable toggle for agentic review; the binding is the enablement.
- Bind the three built-in reviewers with a simple `required`/`default` selection and optional path
  includes/excludes.
- Show “no reviewers bound” with a link to bind and a one-click **Bind default jury** action.
- “Preview jury” for a sample PR (which reviewers would run and why).
- Repo policy/config-as-code view (read-only if the file is present).

## Providers (v1)

- Add provider: kind, base URL, key.
- Verify → fetch `/models` → show catalog.
- Model table: ID, context, max output, endpoint(s), price, capabilities, source, status.
- Refresh/deprecate; affected reviewers.
- Key: set/replace/rotate/delete, never reveal; health/last error.
- Pricing source/date; manual override for custom models (audited).

## Settings (v1)

- Per-turn token/tool/wall-clock caps; session/repo/installation/requester budgets.
- Retention for sessions, messages, raw responses (defaults 30 d raw / 1 y findings and receipts).
- Verdict policy: advisory default; check/request-changes opt-in; Check Run merge-gate policy.
- Model roles: `reasoning` and `fast`; default preset.
- Workspace name, origin, GitHub App status.
- Roles: owner, maintainer, reader.

## Navigation and accessibility

- Sidebar at `lg`, top bar + slide-over below (carry the PoC shell).
- Dark-first with light/system toggle.
- Semantic tokens, 44 px targets, focus rings, reduced motion.
- Every screen: loading, empty, error, data.
- Human error copy from the shared taxonomy; no machine codes.
- Command palette (Cmd/Ctrl+K) for navigation and actions.
- Sticky save bars and unsaved-changes guards.

*As built (WP 1-40, 2026-12-07, the shell):* `apps/web` is a React 19 + Vite 8 SPA with TanStack Router and Query and Tailwind 4, served by the `app` under **`/app/`** from files read once into a map
(`web-static.ts`: a request is answered from the map only, so no path can reach outside the build; a path with an extension that is not in the build is a 404, any other is the app's index page) under a strict CSP
(`default-src 'none'`, scripts, styles, images, fonts, and connections from the app's own origin only; no inline script or style; no external origin, so no avatar images). **Built:** semantic tokens with dark first and a
light and a system choice (kept in this browser; the theme is set by a separate module, not an inline script); the layout (a sidebar at `lg`, a top bar and a slide-over below it, a skip link, landmarks, focus moved to the
page heading after every navigation but the first page of a visit, targets of at least 44 px, reduced motion); the **auth guard** (`GET /api/auth/session`: signed out shows only the sign-in page; the response now also
carries the session's CSRF token, held in memory and sent as `x-csrf-token` on a change); the **error taxonomy** (`errors.ts`: a problem becomes a title, words, and an action; **no machine code is ever shown**, which a
property test asserts, and a server sentence is shown only for a client error that carries no code); the **command palette** (Cmd/Ctrl+K: navigation, switch theme, sign out); and the four states (loading, empty, error,
data) as shared pieces. The modals (palette, slide-over) use the platform's `<dialog>`, because a library dialog injects a style tag the CSP forbids (ADR-0026 names Radix; this is Q-075). The Overview shows who is signed in;
Sessions, Providers, and Settings are routes with an honest empty state until WP 1-41 to 1-43 fill them; Reviewers, Repositories, Audit, Memory, Egress preview, and Scorecard are not routes yet. **Verified by
`pnpm e2e`** (Playwright, against the real static handler and its CSP, with the API answered by the tests): the sign-in page, every route, the palette (open, filter, go, empty, close), the theme (switch and remember), the
skip link, 320 px (no sideways scroll, the menu, 44 px targets), the not-found page, and the failures (a 500 shown in words and without the code or the server's detail, an unreachable server, an unreadable answer, and retry), each
**axe-clean in dark and light** and with **no console error or CSP violation**. The old server-rendered `/setup` pages remain until WP 1-41 moves setup into the app.

*As built (WP 1-41, 2026-12-07, Providers and Setup):* **Providers** (`/app/providers`, `/app/providers/:id`): the list (name, kind, address, whether a key is stored, status, when it was last checked, the catalog's
freshness, model counts, and a plain-HTTP warning for a local server), **add** (kind, name, address where the kind has no fixed host, key; checked in the page by the same rules the server applies, then checked against the provider
straight away), **verify**, **refresh models** (with a plain-words summary and the reviewers a removed model affects), **enable and disable**, **remove** (asks first), the **model table** (ID, context, max output, price with
"cost unknown" and where the price came from, status), and **replace the key**. A key is typed into a password field, sent once, and never put back on the page (a test searches the page's whole text and markup for it). A change that
needs a fresh sign-in says so and offers the round trip to GitHub (`POST /api/auth/reauth`, then to the returned `https://github.com/` URL and nowhere else). Every provider failure code is turned into words
(`provider-errors.ts`); the server's own sentence, which may name a host, is not shown. **Setup** (`/app/setup`, and a short status on the Overview): the checklist of what is done, next, waiting, or unknown (GitHub installation,
webhook, provider) with the controls for the first two: choose an installation, and ask GitHub for a test event. A step whose read failed is "unknown", not done and not missing. A finished sign-in, re-authentication, or claim
lands on `/app/` when the build has the web app (and on `/` otherwise). **Not moved into the app (Q-076):** the steps *before* the claim (the setup token, the public address, creating the GitHub App, the claim itself) stay on
the server-rendered `/setup` pages on the loopback listener, which are also the recovery path and work without JavaScript; the app says so on the Setup page. There is no reviewer step: reviewers are WP 1-43. **Verified by
`pnpm e2e`:** the add form (errors before any request, then a local provider added and checked, with the CSRF token), the key (password field, never shown), the fresh-sign-in path, a failed check in words without the code or detail,
disable, enable and remove (asking first), the model table, key replacement, a missing provider, 320 px (the table scrolls inside itself, and can be reached by keyboard), and the Setup checklist and its steps, each axe-clean.

*As built (WP 1-42, 2026-12-07, Sessions):* **the inbox** (`/app/sessions`): one row for each pull request (repository and number, the session's state in words, the latest review's phase, when it last moved, how many of its findings
still stand and how many are critical, a note when a person is needed, and a link to the pull request on GitHub), newest activity first, **filtered by state and by repository** (the repository name is checked in the page before
the request), a **cursor** for "Show more", and an empty state that says how to start. **The session detail** (`/app/sessions/:id`): the header (repository, number, state, generation, head, last activity, a link to GitHub), then a
**timeline** of the session's reviews and replies in the order they happened. Each review shows what started it and who, a **progress strip** (the same phases as the Check Run: queued, in progress, completed with how long it took,
failed, stopped at a limit, or cancelled because a newer commit was pushed), the reason it stopped **in words** (an unknown reason is a general sentence, never its code), which reviewers ran or were skipped and why, the steps and
how long each took, the **coverage** (how many files were reviewed and which were not, with the reason), the tokens, and the cost (**"cost not calculated"** while no price is recorded; tokens are never turned into a made-up price), and
the findings it raised: standing ones first and most severe first, with the file and line (linking to the comment on GitHub), the reviewer, confidence, status in words, the explanation, and the evidence from the diff. **A finding has four
one-click verdict buttons** (helpful, wrong, fixed, duplicate) that call the feedback API (WP 1-38), show which is yours, and note what others marked. People's and agents' replies appear in the timeline with their latest text and "edited (n versions)".
**Everything a model or a person wrote is shown as text** (a test puts HTML and a script tag in a finding and a reply and checks that nothing renders or runs). **The conversation stays on GitHub**: the page links to each comment and has no
reply box. **Not built (Q-077):** the jury panel and the receipt panel (v1, they need the jury and the receipt), appeals and "verified fixed" events, and the actions reply, pause, retrigger, and resolve or reopen from the page (resolution in the MVP is a person's native
act on GitHub, synced back, WP 1-37). **The API:** `GET /api/v1/sessions` (`state`, `repo`, `limit` 1 to 100, `cursor`) and `GET /api/v1/sessions/:id`, owner only, read-only, never cached; the list is bounded and the detail holds at most
100 turns, 500 findings, and 300 messages. **Verified by `pnpm e2e`:** the inbox (a row's words and link, paging, filters, the empty state, 320 px), the detail (the timeline in order, the progress strip for a completed, a cancelled, and
a failed turn, the unknown stop reason, coverage and cost, text-not-markup, the verdict sent with the CSRF token and shown, light theme, 320 px, a missing session), each axe-clean.

*As built (WP 1-43, 2026-12-07, Reviewer and Settings):* **Reviewer** (`/app/reviewer`): the MVP has **one built-in reviewer, Correctness** (the three-reviewer jury is v1), created the first time its model is saved. The page chooses
its **model from the catalogs of your providers** (one select, a group for each provider; a model that is not in a catalog cannot be named, and a removed model or a disabled provider's model is not offered), takes optional **instructions** (at most 4,000
characters, plain text, added to the prompt after its fixed rules, which they cannot loosen), and **saves a change as a new immutable version** (the old one is kept, so every past review names the version that ran; saving what is already saved changes nothing).
It shows whether the saved model is **ready**: its capability check, per route, in words (not checked yet, running, failed, stale, or passed), with a **"Run the check"** button that sends a few short test prompts to the provider (no repository code) and polls until it
finishes. **"Try on a pull request"** (offered once the reviewer has a model): the owner names a repository and a pull request of an installed repository; the **real pipeline** (fetch, plan, prompt, juror, ground) runs with the real reviewer and the page shows
what it **would** post, as text, and says **nothing was posted**. A dry run is routed exactly as a real request is, so a reviewer that cannot run says why first, in words. It posts no review or comment, records no finding or coverage, makes no Check Run, leaves the session's
"needs a person" note and recorded head alone, and **never closes another turn** (so it cannot fail or swallow a real review or a reply that is waiting); it appears in the session's timeline as "Dry run from the Reviewer page (nothing was posted)".
**Settings** (`/app/settings`): one setting, **how long raw data is kept** (stored diffs and the model's requests and responses; 1 to 365 days, 30 by default, versioned and audited, applied to what is stored from then on); the limits that are fixed by design are stated plainly
(6 agent replies in a conversation, 40 turns for each version of a pull request, 10 replies an hour for one person, one change a second to GitHub, 50 inline comments a review). **Setup** gains the reviewer's step. **The API** (owner only; a change also needs the exact Origin and the CSRF
token): `GET` and `PUT /api/v1/reviewer`, `POST /api/v1/reviewer/try`, `GET /api/v1/reviewer/try/:id`, `GET` and `PUT /api/v1/settings`. **A repository nobody has bound uses the built-in reviewer** once it is set up (the router's default; an explicit binding still replaces it): there is no
per-repository switch in the MVP (manual-first). **Not built (Q-078):** more than one reviewer, per-repository bindings and path scopes in the app, the reviewer's token budget, per-turn caps and the budgets as settings, the verdict policy, model roles, and the workspace name.
**Verified by `pnpm e2e`:** the empty catalog, setting the reviewer up (no free-text model, errors before any request, the CSRF token), a change as a new version, the instruction limit, the readiness and the check, the dry run (the form's checks, the result as text, nothing posted, a reviewer that cannot run said in words, an unknown repository, a failed dry run in general words), settings (checked before asking, saved, nothing changed), the Setup step, 320 px, each axe-clean.

## Deferred beyond v1

- Capability registry, `jury:cap:*` labels, SME/admin/viewer/auditor roles.
- Full reviewer studio: catalog, approval, versioning workflow, knowledge, tools/sandbox.
- Knowledge packs, doc links, retrieval preview.
- Repository graph and branch review UI.
- Advanced analytics/scorecards.
- Full in-app diff viewer with inline commenting.
- Editing a review before publish.
- Slack/email/Teams notifications.
- SSO/OIDC; GitHub OAuth only in v1.
- Multi-forge.
- Agent marketplace.
- Mobile-native app.

## Acceptance criteria

- [ ] A new operator can install, add a provider, accept the default jury, bind it to a repo, and
      trigger a PR review without touching the database.
- [ ] The overview shows readiness, active/waiting sessions, failures, cost, and recent receipts.
- [ ] The session inbox shows active/waiting/failed sessions and links to GitHub.
- [ ] Session detail shows the progress strip, trigger, reviewer selection, tool calls, findings,
      replies, resolution, cost, the jury composition/dissent, and the receipt.
- [ ] The reviewers page edits the three built-ins (model, instructions, budget) with no free-text
      model.
- [ ] Repositories shows the three bindings and a no-reviewers state with **Bind default jury**; no
      enable/disable toggle.
- [ ] Providers shows the model catalog and pricing source; no free-text model.
- [ ] Owner/maintainer can accept, dismiss, or reopen a finding with a reason; only the owner can
      dismiss or resolve a `critical` finding (ADR-0028); every action is audited.
- [ ] All screens are usable at 320 px and pass the accessibility harness.
- [ ] No screen prints a machine error code.

## Open questions

| ID | Question | Default |
| -- | -------- | ------- |
| UI-01 | Do we need a full diff viewer in v1? | No; link to GitHub; add later. |
| UI-02 | Can users reply from the website in v1? | Yes, via GitHub API; same thread. |
| UI-03 | Do we show cost in v1? | Yes, if pricing is known; otherwise token counts. |
| UI-04 | Do we ship a command palette? | Yes, if cheap; not a blocker. |
| UI-05 | Do we build analytics in v1? | No; the session list and receipt are enough. |
