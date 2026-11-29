# ADR-0039: Moving the origin after the App exists: the webhook URL by API, the callback by hand

- Status: accepted (owner, 2026-11-29)
- Date: 2026-11-29
- Owners: architecture + security
- Amends: ADR-0021 (the "Changing the origin is a first-class flow" bullet: "update the GitHub
  App's hook, callback, and redirect URLs via `PATCH /app`"; and the follow-up "Confirm the exact
  GitHub `PATCH /app` fields");
  [`../product/specs/first-run-setup.md`](../product/specs/first-run-setup.md) Stage 1.5 step 6,
  the "Origin changed" recovery row, acceptance criterion 18, and SU-07 (MVP rows)
- Supersedes: —
- Revisit trigger: GitHub adds a REST endpoint that updates an App's callback URLs, or GHES support
  (v1.1) behaves differently.

## Context

ADR-0021 decides that an owner can move the origin after the GitHub App exists, and that the App's
hook, callback, and redirect URLs are then updated "via `PATCH /app` (the App updates its own
settings with a JWT)". Its follow-ups asked to confirm the exact fields.

They do not exist. GitHub's REST reference for Apps lists, under `/app`, only `GET /app`, the
installation endpoints, and the suspension endpoints; there is no `PATCH /app`. The only App setting
that can be changed by API is the webhook configuration, `PATCH /app/hook/config` (`url`,
`content_type`, `secret`, `insecure_ssl`; App JWT). Nothing in the reference changes the OAuth
callback URL, the setup URL, or the homepage (read 2026-11-29 for WP 1-16c).

After a move, the webhook URL and the OAuth callback must both point at the new origin: deliveries
go to the webhook URL, and sign-in sends GitHub `redirect_uri = {ORIGIN}/api/auth/github/callback`,
which GitHub refuses unless it matches a registered callback URL.

## Options

1. **API for the webhook, a guided manual step for the callback.** The server updates the webhook
   URL with `PATCH /app/hook/config`. Setup then shows the exact callback URL to paste into the
   App's settings on GitHub, with a link to that page. Signing in on the new origin proves the
   callback; the webhook self-test proves the webhook. **Chosen** (owner, 2026-11-29).
2. **Recreate the App** with the manifest flow on every move. Every URL is right by construction,
   but the operator must reinstall the App everywhere, and the installation ids, and so the
   sessions and review history keyed on them, change.
3. **The origin is fixed for v1** once the App exists; moving it means a new install. Simplest, but
   it drops a flow ADR-0021 and the approved spec promise.

## Decision

Option 1. ADR-0021's flow stands except for how the App's URLs move:

1. Owner only, with re-authentication; the new origin is validated as in setup (Stage 1.5), its TLS
   mode is asked again (ADR-0036 §5), and the move is audited `origin.changed`. At most 3 moves an
   hour (ADR-0021).
2. The server calls `PATCH /app/hook/config` with the new webhook URL (`{ORIGIN}/api/webhooks/github`)
   and never sends `insecure_ssl` = 1. The call is audited (`github_app.hook_url_changed`, old and
   new URL, never the secret).
3. Setup shows the new callback URL (`{ORIGIN}/api/auth/github/callback`) and a link to the App's
   settings page on GitHub, and asks the owner to replace the old callback URL there. The server
   cannot check it directly.
4. Every session ends (the `__Host-` cookies are host-bound anyway). The next sign-in on the new
   origin works only once GitHub has the new callback URL; until then GitHub shows its own
   `redirect_uri` error on its page and does not come back to the instance, so the server cannot
   see the failure. The callback URL to paste is therefore shown in the move's confirmation and
   also in the loopback setup state, where the owner can read it without a session.
5. `ready` also waits for a webhook self-test on the new origin, and in `front` mode for the
   ADR-0036 proof on it (both are keyed to the origin, WP 1-16c).
6. If the webhook update fails, the stored origin is not changed (no half move).

## Consequences

- An origin move needs one manual edit on GitHub. The UI makes it a copy-and-paste with a link, and
  sign-in on the new origin confirms it.
- No new GitHub permission and no new egress: the hook config call uses the App JWT on
  `api.github.com`, which the instance already reaches.
- `first-run-setup` Stage 1.5 step 6, the "Origin changed" recovery row, acceptance criterion 18,
  and SU-07 read "the webhook URL via `PATCH /app/hook/config`, the callback by the owner's paste,
  confirmed by sign-in" instead of `PATCH /app`.
- WP 1-16d builds it (owner, 2026-11-29: WP 1-16c is split, and the origin move is the second PR).

## Security and operations

- The hook config call sends only the URL; it never changes the secret or turns off certificate
  verification. GitHub's answer is not logged in full.
- A wrong pasted callback cannot redirect sign-in elsewhere: the server builds `redirect_uri` from
  the stored origin, and GitHub refuses any URI that is not registered.
- Between the move and the paste, nobody can sign in. That is the safe failure; recovery is
  `create-admin --recover` (WP 1-17) only if the owner also lost GitHub access.
- The audit has the move, the hook update, the session revocations, and the first sign-in on the
  new origin.

## Evidence

- GitHub REST docs, "REST API endpoints for GitHub Apps" (`/app` endpoints: `GET /app`,
  `GET /app/installation-requests`, `GET /app/installations`, `GET`/`DELETE
  /app/installations/{installation_id}`, `POST .../access_tokens`, `PUT`/`DELETE .../suspended`)
  and "REST API endpoints for GitHub App webhooks" (`GET`/`PATCH /app/hook/config`, deliveries and
  redelivery), read 2026-11-29.
- ADR-0021, decision ("Changing the origin is a first-class flow") and follow-ups.
- `first-run-setup` Stage 1.5 step 6 and acceptance criterion 18.

## Follow-ups

- WP 1-16d: the move, the hook update, the paste step, and the tests (a failed hook update stores
  nothing; the callback URL is shown in the confirmation and the setup state).
- WP 1-41: the paste step in the setup UI.
