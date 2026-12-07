# Troubleshooting

> Status: v0, see the [status note](README.md). Start with `./jury-forge doctor` (in `deploy/`): it checks the host and the stack and names what to fix, and its output is explained in the [`doctor` reference](doctor.md).
> What to look at, in order: **`./jury-forge doctor`**, then **`docker compose ps`**, then **`docker compose logs --tail 200 app worker`**.

Logs are JSON lines. They name ids, counts, and error classes; they never contain a secret, a code diff, a prompt, a model's answer, or a provider's response body (tests assert this). So they are safe to share in a support request, but read them first.

## The stack

**A service keeps restarting, or `docker compose up --wait` times out.** `docker compose ps` and `docker compose logs <service>`. The usual causes, from `app` and `worker` logs:

- `encryption_key_mismatch`: `secrets/master_key` is not the key this database was sealed with (a restored database with a new key, or a regenerated key). Put the right key back. Nothing is lost; the services refuse to start rather than guess.
- `cannot reach PostgreSQL`: `postgres` is not healthy yet or its password file changed. `docker compose logs postgres`.
- A migration failed: `docker compose logs migrate`. `app` and `worker` do not start until it succeeds; after fixing the cause run `docker compose run --rm migrate`.
- The secret files are not readable by their container user: `sudo ./jury-forge doctor` names the file and the fix (`chown` to uid 65532 for `database_url` and `master_key`, uid 70 for `db_password`).

**Everything was fine, then `app` and `worker` stopped after the host rebooted.** `docker compose up -d --wait`. The services have `restart: unless-stopped`; if Docker itself was not started at boot, enable it (`systemctl enable docker`).

**The disk is filling.** Raw diffs and model exchanges are kept for the retention period (Settings, 30 days by default) and deleted by a daily job. Lower the retention, or check `docker system df` for old images (`docker image prune`).

## Setup

**The setup page does not load, or `setup domain` says the setup listener did not answer.** It is published on the host's loopback only. `docker compose ps app` (it must be healthy), and open `http://127.0.0.1:8080/setup` *on the host*, or through an SSH tunnel (`ssh -L 8080:127.0.0.1:8080 you@host`). A request that arrives with any other host name is refused (*Use localhost*).

**"The setup token is wrong," or the forms say they are paused.** The token is valid for 24 hours, and five wrong guesses in fifteen minutes pause the forms for fifteen minutes. `./jury-forge setup token` prints a new one (and cancels the old). Once an owner has claimed the instance, setup is closed and the forms refuse (*this instance has an owner*).

**The certificate is not issued** (`doctor`: `tls: waiting for a certificate`). DNS for your name must point at the host, ports 80 and 443 must be open from the internet, and nothing else may hold them. `docker compose logs caddy` shows Let's Encrypt's answer. If a tunnel or load balancer holds the certificate, use the [front variant](install.md#tls-in-front-of-jury-forge).

**Creating the GitHub App fails, or GitHub rejects the page.** The origin must be set first, and it must be `https://` with a host name: Jury Forge does not accept an IP address, a port, or a path. The page that continues to GitHub works once and for a short time; start it again.

**Signing in with GitHub fails with a callback mismatch.** The App's *Callback URL* on GitHub must be `https://<your name>/api/auth/github/callback`. After you move the origin, `doctor` shows `origin move: … set the App's callback URL to …`; set it, then sign in.

**Adding a provider says *Confirm it is you*.** Adding a provider, replacing its key, and removing it need a GitHub sign-in from the last few minutes. Use the button on that message, then try again.

**A provider is added but "could not be checked."** The message says why in words: *the provider refused the key*; *this server has no model list* (check the address, including a trailing `/v1`); *this instance's network rules blocked the provider*; *the provider could not be reached*. For a **local** model server on the Docker host, see [local model servers](security-notes.md#local-model-servers).

## GitHub does not deliver

**The Setup checklist's "Send a test event" never turns done, or labelling a pull request does nothing.** In order:

1. `doctor`: `webhook` should say *GitHub delivers to https://…/api/webhooks/github and verifies its certificate*. If it names a different URL, set the App's webhook URL to the one it prints. If it says SSL verification is off, turn it on (App settings, Webhook).
2. On GitHub, App settings, **Advanced**, **Recent deliveries**: each delivery shows the response. `202` is good. `401` means the webhook secret on GitHub is not the one stored (recreate the App, or re-enter the secret); `421` means the request arrived with a host name that is not your origin (a proxy or tunnel is rewriting `Host`).
3. `doctor`: `webhook delivery` says whether a signed delivery has ever arrived.
4. A delivery for a repository the App is not installed on, or an installation you did not choose on the Setup page, is ignored. Choose the installation on **Setup**.

## A review does not start, or fails

**I added the label and nothing happened.** Check, in order: the label is spelled exactly `jury:pr-review`; the person who added it has write access to the repository; the App is installed on that repository; the webhook is delivering (above); a **Check Run named *Jury Forge*** appears on the pull request soon after (if it does, a review was
accepted and the rest of this section applies; if it does not, the request never arrived or was refused: open **Sessions** and look for the pull request). A review also stops early if the pull request was closed.

**The Check Run says *configuration needed*.** No reviewer could run. The message says where to look. Open **Reviewer**: it needs a model, and the model must say **Ready** (run its capability check). A provider that is disabled, or a model its provider no longer lists, also stops it.

**The Check Run says *review failed*.** It says why in words, with what to do (it is *neutral*, never red, because an outage is not a finding about your code):

| It says | What to do |
| ------- | ---------- |
| The model provider refused the key | Replace the key on **Providers**. |
| The model provider is limiting requests | Wait a few minutes and ask again. |
| The model provider could not be reached | Check the provider's status and this instance's outbound access (`doctor`: `egress`). |
| The model did not answer in time | Ask again; if it repeats, use a faster model. |
| The model ran out of room before it finished | Ask on a smaller change, or use a model with a larger output limit. |
| The change is larger than this model can read | Split the pull request, or use a model with a larger context window. |
| The model's answer could not be used / did not return a usable answer | Ask again; if it repeats, try another model. |
| This instance's network rules blocked the provider | Allow the provider's address (see [security notes](security-notes.md#outbound-connections)). |
| GitHub could not be reached / refused access | Check the App's installation and permissions (`doctor`: `github app auth`, `installation`). |
| The pull request was closed before the review ran | Reopen it and ask again. |

**It says *reviewing* for a long time.** A review of a large change can take minutes. A turn that runs for **20 minutes** without finishing is failed by a sweep that runs every five minutes, and its Check Run says so. If `doctor` shows `workers: no worker pool heartbeat`, the `worker` container is down: `docker compose ps worker`, `docker compose logs worker`.

**The review says *Partial coverage*.** The change was larger than what the model can read at once. It reviewed what fit and lists what it did not. Use a model with a larger context window for such changes.

**A review was posted for an old commit.** It should not be: a review that is running when a push arrives is stopped, and nothing is posted about a commit that is no longer the pull request's. If you see one, that is a bug: report it ([SECURITY.md](../../SECURITY.md) for anything security related).

## Replies

**Jury Forge did not answer my reply.** It answers only a reply **in one of its finding threads**, or a comment that **mentions the App**, from the pull request's author or a member, owner, or collaborator, and after about 30 seconds. It does not answer bots, itself, or anyone else, and it stops at its
limits (6 replies in a thread; the last message in the thread is then a single hand-off note). An *edit* of a comment is answered again only if it mentions the App.

## The web app

**The app says I am signed out, or "Only the owner can do this."** Only the GitHub account that claimed the instance can use the app. Sign in with that account.

**A page says it cannot reach Jury Forge.** The browser could not reach the instance (a network problem, or the stack is down). Try again, and `docker compose ps`.

## Looking at what happened

- **The session**: **Sessions**, then the pull request: every review, why one stopped, what was read, and each finding.
- **The audit log** (who changed what, and each refusal) is in the database; there is no page for it yet:
  `docker compose exec postgres sh -c 'PGPASSWORD=$(cat /run/secrets/db_password) psql -h 127.0.0.1 -U jury_forge jury_forge -c "select at, actor_type, action, target_type from audit_events order by at desc limit 50"'`
- **The queue**: `doctor` reports workers, overdue jobs, and jobs that ran out of attempts.

If you are stuck, `docker compose logs app worker` and the output of `./jury-forge doctor` are what to share.
