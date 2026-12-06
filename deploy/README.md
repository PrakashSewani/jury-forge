# Jury Forge — Compose bundle

The self-hosted stack: `caddy`, `migrate` (one-shot), `app`, `worker`, and `postgres`
([`docs/architecture/deployment.md`](../docs/architecture/deployment.md) §3).

**Status: M1.2, through WP 1-17b.** Setup runs on the loopback listener from the setup token to
the origin, the GitHub App, and the owner claim; the owner then picks the installation and runs the
webhook self-test at `https://<origin>/`. Providers and reviews arrive with M1.3 and later. Until an
origin is set, `:443` issues no certificate.

## Requirements

- Linux with Docker Engine 24+ and Compose v2 (Ubuntu 24.04 LTS, amd64 or arm64; DEP-05).
- Ports 80 and 443 free. Port 8080 is used on host loopback only.
- Root once, to create the secret files.
- Not supported yet: rootless Docker or user-namespace remapping, which shift the secret files'
  owners.

## Start

From a checkout of the repository:

```sh
cd deploy
sudo ./jury-forge init      # .env, and the secrets: database_url and master_key (uid 65532), db_password (uid 70); 0400
docker compose up -d --wait # builds jury-forge:local from the checkout the first time
./jury-forge doctor         # sudo ./jury-forge doctor also checks the secret files
```

`jury-forge init --freeze-origin <host>` also freezes the origin (`PUBLIC_URL`) for a pre-provisioned
install. Then reach setup on host loopback (an SSH tunnel works), or from the host:

```sh
./jury-forge setup token                  # prints a new setup token (before the owner claim)
./jury-forge setup domain review.example.com   # prompts for the token; add --front if TLS ends in front
```

The token is read from the terminal (or from stdin when piped) and sent in a request body, never as
an argument. `doctor` checks what the host can see (Docker and Compose versions, `.env`, the secret
files' owners, modes, and the master key's form, the stack, the setup listener and origin state,
GitHub reachability, the clock, and disk). It then runs `main.js doctor` inside the `app` container
for what only the stack can see: the environment, the database, migrations, the queue and its
workers, the master key probe, the origin and its DNS, and GitHub as the stack reaches it (App auth,
the webhook's certificate check, the installation). Run it from this directory; set `COMPOSE_FILE`
for the `front` variant.

Back up `secrets/master_key` apart from the database: the stored secrets cannot be opened without
it, and `app` and `worker` refuse to start with another key (`encryption_key_mismatch`).

The images are built from the checkout until the release pipeline publishes signed images
(WP 4-05). `jury-forge init` refuses to overwrite secrets and prints fingerprints only. It replaces
`init-secrets.sh`.

## TLS in front (tunnel or load balancer)

When a tunnel edge or your own load balancer holds the certificate (ADR-0036;
[`deployment.md`](../docs/architecture/deployment.md) §4 C and C1), add the `front` variant:

```sh
docker compose -f compose.yaml -f compose.front.yaml up -d --wait
```

Caddy then serves plain HTTP on `:80` and publishes no host port. Run your tunnel agent on the
`edge` network, pointed at `http://caddy:80` with the origin as its `Host` header, and tick "I
terminate TLS in front" in setup. `ready` waits for a signed webhook delivery and for the App's
webhook to verify SSL instead of for a certificate. For a load balancer on another host, set
`FRONT_TRUSTED_PROXIES` in `.env`.

## Check it

`scripts/compose-smoke-test.sh` from the repository root runs the whole exit check on a copy of
this directory and removes it afterwards, volumes included. It needs `jury-forge:local`, curl, and
sudo, and ports 80, 443, and 8080 free. CI runs it on every pull request.

## Stop and remove

```sh
docker compose down       # keeps the postgres-data, caddy-data, and caddy-config volumes
docker compose down -v    # also deletes them: every review and every certificate
```
