# Install, upgrade, back up

> Status: v0, see the [status note](README.md). The commands below are the ones in `deploy/`; the Compose smoke test runs them in CI on every pull request.

## Install

From a checkout of the repository, on the host:

```sh
cd deploy
sudo ./jury-forge init       # creates .env and the secret files in ./secrets
docker compose up -d --wait  # builds the image from this checkout the first time (a few minutes), then starts everything
./jury-forge doctor          # checks the host and the stack; run it with sudo to also check the secret files
```

`init` needs root once, because each secret file must be owned by the user that reads it inside its container. It refuses to overwrite an existing secret and prints only fingerprints. It creates:

| File | Holds | Read by |
| ---- | ----- | ------- |
| `secrets/db_password` | the database password | the `postgres` container (uid 70) |
| `secrets/database_url` | the database address, with that password | `app`, `worker`, `migrate` (uid 65532) |
| `secrets/master_key` | the key that seals every stored credential (32 random bytes, base64) | `app`, `worker` only |

All three are mode `0400`. **Back up `secrets/master_key` somewhere that is not the database's backup.** Without it the stored credentials (the GitHub App's private key, your provider keys) cannot be opened, and
`app` and `worker` will refuse to start with a different key (`encryption_key_mismatch`).

The stack is five services: `caddy` (the front door, ports 80 and 443), `postgres`, `migrate` (runs once and exits), `app` (the web app, the API, and the setup listener), and `worker` (the queue: reviews, replies, the
daily retention job). They start in that dependency order, and `docker compose up --wait` returns when they are healthy.

**Ports.** 80 and 443 must be free on the host. Port 8080 is published on the host's loopback address only (`127.0.0.1:8080`): it is where setup runs, and it is never exposed to the network.

### Settings in `.env`

`init` writes `.env` from `deploy/.env.example`. A normal install changes nothing in it.

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `LOG_LEVEL` | `info` | `debug` and `trace` are noisier and warn at start. |
| `PUBLIC_URL` | unset | Set it to `https://<host>` only to **freeze** the origin for a pre-provisioned install (`sudo ./jury-forge init --freeze-origin <host>` sets it). Left unset, you choose the origin during setup and can move it later. `https://` only: no port, no path, no IP address. |
| `FRONT_TRUSTED_PROXIES` | the `edge` subnet | Only with the [front variant](#tls-in-front-of-jury-forge): the addresses allowed to tell Caddy the client's address. |

### TLS in front of Jury Forge

By default Caddy gets its own certificate (Let's Encrypt) for your name. If a tunnel or a load balancer holds the certificate instead, start the `front` variant:

```sh
docker compose -f compose.yaml -f compose.front.yaml up -d --wait
```

Caddy then serves plain HTTP on port 80 and publishes no host port; run your tunnel agent on the `edge` network pointed at `http://caddy:80`, sending your name as the `Host` header, and tick "I terminate TLS in front" when
you set the origin in setup. Set `COMPOSE_FILE=compose.yaml:compose.front.yaml` in your shell so `./jury-forge doctor` and the commands below use both files. For a load balancer on another host, set `FRONT_TRUSTED_PROXIES` in `.env`.

### Check it

```sh
./jury-forge doctor
```

On a fresh install, expect **warnings about the origin and the GitHub App, and no failures**: you have not set them yet. Every other result, and what to do about it, is in the [`doctor` reference](doctor.md).

Then continue with the [first run](first-run.md).

## Upgrade

There is no `jury-forge upgrade` command yet. The images are built from the checkout, and the `migrate` service runs the new migrations before `app` and `worker` start, so an upgrade is:

```sh
cd <your checkout>
git fetch && git checkout <the tag or commit you are upgrading to>
cd deploy
# 1. Back up first (below): the database, and confirm you still hold secrets/master_key.
docker compose build
docker compose up -d --wait   # migrate runs first; app and worker start after it succeeds
./jury-forge doctor
```

Notes:

- **Read the release notes first.** A migration is added in a release's notes; migrations in this project are expand-only (they add; they do not remove) so that the previous version still works against the new schema.
- **While it runs,** webhook deliveries that arrive wait in the database and are handled afterwards.
- **Rolling back the code** (check out the previous version, `docker compose build`, `up -d`) is safe while only additive migrations have run. **Rolling back data** means restoring the backup you took.
- If `migrate` fails, `app` and `worker` do not start, and `doctor` says `a migration in this build is not applied yet`. Fix the cause (the message names it) and run `docker compose run --rm migrate`.
- Do not start `app` or `worker` by hand before `migrate` has succeeded.

## Back up and restore

**What to back up:**

1. **The database.** One logical dump holds everything durable: the reviews and conversations, the queue, the audit log, the stored (sealed) credentials, and the stored diffs and model exchanges.
2. **`secrets/master_key`**, kept apart from the database dump. Anyone with the dump and the key can read your stored credentials; anyone with the dump alone cannot.
3. `secrets/` and `.env`, encrypted, and kept apart from the dump. (`caddy-data` holds your certificate; it is reissued on its own, within Let's Encrypt's rate limits, so it is optional.)

**Dump the database** (manual; the password is read inside the container from its secret file and is never on a command line):

```sh
cd deploy
docker compose exec -T postgres sh -c \
  'PGPASSWORD=$(cat /run/secrets/db_password) pg_dump -h 127.0.0.1 -U jury_forge -Fc jury_forge' \
  > "jury-forge-$(date +%F).dump"
```

A daily dump kept for 30 days is a reasonable default; that means you can lose up to a day of reviews and conversations. **(Not yet confirmed on a real run: this exact command has not been exercised by a restore drill.
Do a restore into a scratch host before you rely on it.)**

**Restore** into a stack you have just installed with the **same `secrets/master_key`** (restore that file before `docker compose up`):

```sh
docker compose up -d postgres --wait
docker compose exec -T postgres sh -c \
  'PGPASSWORD=$(cat /run/secrets/db_password) pg_restore -h 127.0.0.1 -U jury_forge -d jury_forge --clean --if-exists --no-owner' \
  < jury-forge-YYYY-MM-DD.dump
docker compose up -d --wait   # migrate brings the schema up to this version
./jury-forge doctor
```

If the key does not match the one the dump was made with, `app` and `worker` stop at start with `encryption_key_mismatch` and nothing is lost: put the right key back.

## Stop and remove

```sh
docker compose down       # stops everything; keeps the postgres-data, caddy-data, and caddy-config volumes
docker compose down -v    # also deletes them: every review, every conversation, every certificate
```

`down -v` is not undoable. Take a dump first if you might want the data.
