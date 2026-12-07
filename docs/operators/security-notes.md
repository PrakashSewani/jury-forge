# Security notes for operators

> Status: v0, see the [status note](README.md). The full model, with every control and its test, is [`docs/architecture/security.md`](../architecture/security.md). To report a vulnerability: [`SECURITY.md`](../../SECURITY.md) (private reporting; not a public issue).

## What leaves your perimeter

Jury Forge sends data to exactly two kinds of place, both of which you chose:

1. **GitHub** (`api.github.com` and `github.com`): it reads the pull request, its diff, and a few repository files at the base commit (the review rules, `AGENTS.md`, and the like), and it posts reviews, replies, and the Check Run.
2. **Your model provider:** the prompt for a review contains the pull request's title and description, the repository's review rules, and **the changed lines of the files it reviews**. That is your code, sent to that provider, under your agreement with it. A secret that matches a known pattern in a diff
   (cloud keys, tokens, private keys) is withheld from the request and from the copy that is kept; this is a safeguard, not a guarantee, so **do not point Jury Forge at a provider you would not send the code to**.

**Nothing else.** There is no telemetry, no update check, no analytics, and no central service run by the project; the web app loads no font, script, or image from another origin (a content-security policy forbids it). Run a **local model server** to keep code on your network entirely.

## What is stored, and how

| What | Where | Protection |
| ---- | ----- | ---------- |
| The GitHub App's private key, client secret, and webhook secret; your provider keys | the database, in a secrets table | **Sealed** with a key per secret, itself sealed by `secrets/master_key`. A provider key is also bound to that provider's address, so it cannot be used against another host. A key is never shown again after you enter it. |
| `secrets/master_key`, `database_url`, `db_password` | files on the host, mode `0400`, each owned by its container's user | Never environment values, never logged, never in an image. |
| Pull request diffs and the model's requests and responses | the database | Kept for the **retention** period (30 days by default; Settings) and then deleted by a daily job. Findings and the audit log are kept. |
| Findings, conversations, verdicts, the audit log | the database | The audit log is append-only: only the retention job and an organization purge can delete rows from it, and each says so. |

The database dump holds all of it, sealed credentials included: protect backups as you protect the database, and keep `secrets/master_key` apart from them.

## Who can do what

- **One owner.** The GitHub account that claims the instance is the only one that can sign in to the web app or change anything (providers, the reviewer, settings, the GitHub steps). Every change needs the right `Origin` and a per-session token, and adding a provider, replacing or removing a key, and moving the origin also need a **fresh GitHub sign-in** from the last few minutes. A refused attempt is audited.
- **Who can ask for a review:** a person with write access to the repository (the label). **Who the reviewer answers:** the author of the pull request and the repository's members, owners, and collaborators; never a bot and never itself.
- **The setup page** is reachable only from the host's loopback address, and its token is short-lived, hashed, rate-limited, and never on a command line or in a log.
- **Webhooks** are accepted only with a valid signature over the exact bytes GitHub sent, and only on your origin's host name.

## Untrusted input

A pull request's title, description, diff, comments, and repository files are written by people you may not know, and a model reads them. Jury Forge treats all of it as **data, never instructions**: it is placed in marked blocks with a fresh random boundary, the reviewer's rules come from the system message
and cannot be overridden from a block, a finding is posted **only if the code it quotes is really in the change**, and everything a model writes is cleaned before it is posted (mentions are broken so nobody is notified, links, images, and HTML are refused, and a forged hidden marker is neutralised).
**What this cannot do:** a model that is steered into saying nothing leaves a real problem unraised, and a finding about real code can be wrong. Treat a review as a second reader, never as the gate. These two limits are in the project's eval, scored and shown, not hidden.

## Outbound connections

The `app` and `worker` containers sit on an `egress` network; `postgres` and `migrate` do not. Calls to GitHub and to each provider go through one egress module that allows only the exact host (HTTPS), refuses private and loopback addresses for hosted providers, re-checks the address when it connects (so a name cannot be pointed at your network
after it was checked), and caps response size and time. If your host needs an outbound proxy, set `HTTPS_PROXY`.

### Local model servers

A **local** provider (Ollama, vLLM, LM Studio) is the one place a private address is allowed, and only because **you** add it, with a re-confirmation by GitHub sign-in. Jury Forge pins the addresses the name resolved to when you added it, refuses to follow a redirect somewhere else, and warns on the provider's page when the server is reached over
**plain HTTP** (the code and prompts then cross your network unencrypted). The model calls are made by the `worker` container: a server on the Docker host must be reachable from there. **(Not yet confirmed on a real run.)**

## What to protect, and what to do if it is lost

| Item | If it is lost | If it leaks |
| ---- | ------------- | ----------- |
| `secrets/master_key` | The stored credentials cannot be opened: recreate the GitHub App and re-add your providers' keys on a new install. | Anyone who also has a database dump can open your stored credentials: revoke the App's private key and the provider keys, and make a new install. |
| The GitHub App's private key | Generate a new one on GitHub. | Generate a new one on GitHub; revoke the old. |
| A provider key | Replace it on **Providers**. | Revoke it with the provider, then replace it. |
| The setup token | Run `./jury-forge setup token`. | Run it again (it cancels the old); once the instance is claimed it is useless anyway. |

## Keeping it up to date

Dependencies are pinned and tracked; the base images are pinned by digest; the licences of every dependency are checked in CI against an allow-list. **Signed release images are not published yet**: you build from a checkout, so verify the tag or commit you build. Read the release notes before an upgrade, and take a [backup](install.md#back-up-and-restore) first.
