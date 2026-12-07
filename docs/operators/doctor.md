# `jury-forge doctor` reference

> Status: v0, see the [status note](README.md). This list is taken from the checks in the code (`deploy/jury-forge` for the host, `apps/server/src/doctor.ts` for the stack), and the tests (`doctor.int.test.ts` for the stack, the host CLI's own tests) seed many of these faults and check what is printed.

```sh
cd deploy
./jury-forge doctor          # sudo ./jury-forge doctor also checks the secret files' contents
```

It prints the **host checks**, then runs the stack's own checks inside the `app` container (`main.js doctor`) and prints them under *inside the stack*. Each line is **`ok`**, **`warn`**, or **`FAIL`** with a name, what it found, and for a warning or a failure **what to do**. It writes nothing,
it never prints a secret, and it exits non-zero if anything failed (warnings do not fail it). Set `COMPOSE_FILE=compose.yaml:compose.front.yaml` for the front variant.

A fresh install, before setup, correctly shows warnings (no origin, no GitHub App, no probe record yet) and no `FAIL`.

## Host checks (`./jury-forge doctor`)

| Check | Result | Meaning, and what to do |
| ----- | ------ | ----------------------- |
| `docker` | FAIL: cannot talk to the Docker daemon | Docker is not installed or your user cannot run it: install Docker Engine 24+, add your user to the `docker` group, or use `sudo`. |
| | FAIL: Engine is older than 24 | Upgrade Docker Engine to 24 or newer. |
| `compose` | FAIL: Compose v2 is not available | Install the Docker Compose v2 plugin. |
| `env` | warn: `.env` is missing | Run `sudo ./jury-forge init`. |
| | ok: `PUBLIC_URL` is not set | Normal: you choose the origin during setup. |
| | ok: `PUBLIC_URL` freezes the origin at … | The origin is fixed by `.env`; moving it means editing `.env` and restarting. |
| | FAIL: `PUBLIC_URL` is not `https://<host>` | Set it to `https://` and a host name: no port, no path, no IP address. Then restart. |
| `secret <name>` | FAIL: missing or empty | Run `sudo ./jury-forge init` (it refuses to overwrite existing files). |
| | FAIL: readable by group or others | `sudo chmod 0400 secrets/<name>`. |
| | warn: owned by the wrong uid | `sudo chown 65532:65532 secrets/database_url secrets/master_key` and `sudo chown 70:70 secrets/db_password`: the container reads it as that user. |
| `secrets` | warn: `./secrets` is not readable by this user | Run `sudo ./jury-forge doctor`. |
| `master key` | warn: not readable by this user | Run `sudo ./jury-forge doctor`. |
| | FAIL: not 32 bytes of base64 on one line | Do not edit the file by hand. A new install is made with `sudo ./jury-forge init`; an existing install needs its original key back. |
| | ok: 32 bytes of base64 | The form is right; whether it opens the stored secrets is checked inside the stack. |
| `stack` | FAIL: `docker compose ps` failed | Run `doctor` from the directory that holds `compose.yaml`. |
| | FAIL: not running: … | `docker compose up -d --wait`, then `docker compose logs <service>`. |
| `setup` | FAIL: the setup listener does not answer | It is published on host loopback only: `docker compose ps app`, `docker compose logs app`. |
| | FAIL: the setup state cannot be read | `docker compose logs app`. |
| | ok: state …; origin … | Where setup is, and the origin's state. |
| `origin` | warn: no origin yet | `./jury-forge setup domain <host>`. |
| | warn: waiting for a certificate | DNS for the origin must point at this host, and ports 80 and 443 must be open. |
| | warn: TLS in front is not proved yet | Finish the webhook test as the owner: GitHub must verify the webhook's certificate. |
| `origin move` | warn: the callback URL on GitHub has not been confirmed | Set the App's callback URL to the one shown, then sign in. |
| `github` | FAIL: `api.github.com` / `github.com` not reachable from this host | Allow outbound HTTPS to both (OAuth sign-in uses `github.com`), or set `HTTPS_PROXY` for the stack. |
| `clock` | warn: this host's clock differs from GitHub's by …s | Enable time sync (`timedatectl set-ntp true`): the App's signed token tolerates about a minute. |
| `in-image checks` | FAIL: `main.js doctor` printed nothing | `docker compose logs app`; run `docker compose exec app /nodejs/bin/node /app/dist/main.js doctor` to see why. |

## Inside the stack (`main.js doctor`)

| Check | Result | Meaning, and what to do |
| ----- | ------ | ----------------------- |
| `config` | FAIL: the message names the variable | Fix the variables it names; secrets are files named by `*_FILE` variables. |
| `trusted proxies` | warn: `TRUSTED_PROXIES` is unset | The client address would be the proxy's, so per-client limits and the audit log's address are wrong. `compose.yaml` sets it for the bundled Caddy; set it to your proxy's address range if you changed the front door. |
| `database` | FAIL: cannot reach PostgreSQL | `docker compose ps postgres`, `docker compose logs postgres`; check `secrets/database_url`. |
| `migrations` | FAIL: a migration in this build is not applied yet | `docker compose run --rm migrate`. `app` and `worker` wait for it; do not start them first. |
| `queue schema` | FAIL: the queue's schema is not installed | `docker compose run --rm migrate` installs it. |
| `master key` | warn: no probe record yet | Start `app` or `worker` once: they write the probe and refuse to start if the key does not open it. |
| | FAIL: the stored probe does not verify, or the key id differs | The key is not the one the database was sealed with (`encryption_key_mismatch`): put the original `secrets/master_key` back. |
| `workers` | FAIL: no worker pool has registered / no heartbeat in the last minutes | `docker compose ps worker`, `docker compose logs worker`. |
| | warn: pools silent for over …s | The stuck-turn sweep fences and releases them within minutes; `docker compose logs worker`. |
| `queue lag` | warn: jobs due long ago and not started | Usually the workers are down or saturated: `docker compose logs worker`. |
| `failed jobs` | warn: jobs ran out of attempts and stay failed | `docker compose logs worker`; a review that failed can be asked for again. |
| `origin` | warn: no origin is set | `jury-forge setup domain <host>` (or set `PUBLIC_URL`). |
| `origin dns` | FAIL: no A or AAAA record | Create a record for the origin that points at this host. |
| | FAIL: resolves to an address that is not public | Point the record at this host's public address. |
| | warn: the resolver did not answer | Check the host's DNS and try again. |
| `tls` | ok: certificate issued by …, valid to … / TLS ends in front, and GitHub verifies it | Good. |
| | warn: waiting for a certificate / TLS in front is not proved yet | As for the host check `origin`. |
| `github app` | warn: no GitHub App yet | Create it in setup. |
| `egress` | FAIL: `github.com` is not reachable from the stack | Allow outbound HTTPS from the `app` container (the `egress` network; `HTTPS_PROXY` if you need one). |
| `github app auth` | FAIL: GitHub refuses the App credentials (HTTP …) | The stored private key or App id is wrong or revoked: generate a new private key on GitHub, or recreate the App. |
| `webhook` | FAIL: GitHub does not verify the webhook's certificate | App settings, Webhook: enable SSL verification. |
| | FAIL: the webhook URL on GitHub is …, not … | Set the App's webhook URL to the one `doctor` prints. |
| | warn: cannot compare the webhook with an origin / could not read it | Set the origin first, or run `doctor` again. |
| `installation` | warn: no installation is selected | Sign in as the owner and choose the installation on **Setup**. |
| | FAIL: GitHub has no installation … | The App was uninstalled: reinstall it and choose the installation again. |
| | FAIL: the installation … is suspended on GitHub | Unsuspend it in the account's or organization's installed Apps settings. |
| `webhook delivery` | warn: no signed delivery has reached the origin yet | As the owner, send a test event from **Setup**, or ask GitHub to redeliver. |
| `providers` | ok: none configured yet | Reviews cannot run until one is added. |
| `setup` | warn: incomplete for … days | Finish setup, or `./jury-forge setup token` for a new token if no owner has claimed. |
| `doctor` | FAIL: a check could not finish | `docker compose logs app`, then run `doctor` again. |

**Not checked:** organization-level blockers on GitHub (IP allow-lists, SAML, OAuth App restrictions) need an organization member's token, so `doctor` cannot see them; if sign-in or installation fails only for an organization, look there.
