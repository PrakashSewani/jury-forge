#!/usr/bin/env bash
# The exit checks of WP 1-13 and WP 1-14 on a clean Linux host. CI runs it on fresh GitHub runner
# VMs (amd64 and arm64); an operator can run it on a test host.
# 1. `docker compose up` of deploy/ is healthy and its boundaries hold. No origin is set, so every
#    certificate is refused. The master key is in no log, and another key stops `app` with
#    `encryption_key_mismatch` (WP 1-15a); the host CLI's `doctor` passes on the healthy stack and the
#    in-image `doctor` names the key fault (WP 1-17).
# 2. With PUBLIC_URL set and Caddy pointed at Pebble (Let's Encrypt's test ACME server; test-only,
#    never shipped), the configured name gets a valid certificate, every other name is refused,
#    another Host gets 421, and /readyz reports tls_issued. `/` is the sign-in page (WP 1-16b). A
#    forged X-Forwarded-For is not believed, the webhook route refuses before an App exists, and the
#    owner's re-authentication and origin move refuse a request with no session (WP 1-16d).
# 3. With compose.front.yaml (TLS ends in front; ADR-0036), Caddy publishes no port and serves plain
#    HTTP, setup takes the `front` confirmation, /readyz reports tls_front_unverified, and the
#    client address `app` sees is the one behind the trusted edge, not a forged one (WP 1-16c).
# It needs Docker Engine with Compose v2, curl, sudo, free ports 80, 443, 8080, and 15000, and the
# image tagged `jury-forge:local` (`docker build -t jury-forge:local .`). It works on a copy of
# deploy/ in a temporary directory and removes it, volumes included.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
project=jury-forge-smoke
# Pebble by tag and multi-arch digest. Renovate's docker-compose manager does not read this file.
pebble_image=ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef
origin_host=review.jury-forge.test
compose() { docker compose --project-name "$project" --file "$work/deploy/compose.yaml" "$@"; }
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
cleanup() {
  compose down --volumes --remove-orphans > /dev/null 2>&1 || true
  sudo rm -rf "$work"
}
trap cleanup EXIT

mkdir -p "$work/deploy"
cp "$repo/deploy/compose.yaml" "$repo/deploy/compose.front.yaml" "$repo/deploy/Caddyfile" \
  "$repo/deploy/Caddyfile.front" "$repo/deploy/jury-forge" "$repo/deploy/.env.example" "$work/deploy/"
# `jury-forge init` (WP 1-17a) writes .env and the secret files.
sudo "$work/deploy/jury-forge" init
test "$(sudo stat -c '%u %a' "$work/deploy/secrets/database_url")" = '65532 400' ||
  fail 'database_url is not 65532 0400'
test "$(sudo stat -c '%u %a' "$work/deploy/secrets/db_password")" = '70 400' ||
  fail 'db_password is not 70 0400'
test "$(sudo stat -c '%u %a' "$work/deploy/secrets/master_key")" = '65532 400' ||
  fail 'master_key is not 65532 0400'
master_key=$(sudo cat "$work/deploy/secrets/master_key")
sudo "$work/deploy/jury-forge" init 2> /dev/null && fail 'jury-forge init overwrote existing secrets'

echo '== up (first start)'
compose up --detach --wait --wait-timeout 180 --no-build
compose ps --all
compose logs --no-color --no-log-prefix migrate | grep -Eq 'migrate: [1-9][0-9]* migration\(s\) applied' ||
  fail 'the first migrate applied nothing'
test "$(docker inspect "${project}-migrate-1" --format '{{.State.ExitCode}}')" = 0 ||
  fail 'migrate did not exit 0'

# The host CLI's doctor (WP 1-17a) passes on the healthy stack: as root, so it can read the secrets
# (warnings are allowed; a failure is not). The project name is the smoke test's own.
echo '== jury-forge doctor'
sudo env COMPOSE_PROJECT_NAME="$project" "$work/deploy/jury-forge" doctor ||
  fail 'jury-forge doctor failed on a healthy stack'

echo '== hardening'
for service in migrate app worker postgres caddy; do
  container="${project}-${service}-1"
  test "$(docker inspect "$container" --format '{{.HostConfig.ReadonlyRootfs}}')" = true ||
    fail "$service root filesystem is writable"
  test "$(docker inspect "$container" --format '{{json .HostConfig.CapDrop}}')" = '["ALL"]' ||
    fail "$service keeps capabilities"
  docker inspect "$container" --format '{{json .HostConfig.SecurityOpt}}' | grep -q 'no-new-privileges:true' ||
    fail "$service allows new privileges"
done
for service in migrate app worker; do
  test "$(docker inspect "${project}-${service}-1" --format '{{.Config.User}}')" = nonroot ||
    fail "$service does not run as nonroot"
done
test "$(docker inspect "${project}-postgres-1" --format '{{.Config.User}}')" = 70:70 ||
  fail 'postgres does not run as uid 70'

echo '== listeners'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/healthz)" = 200 ||
  fail 'setup listener does not answer on host loopback'
host_ip=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
test -n "$host_ip" || fail 'no non-loopback address to probe'
if curl -s -m 5 -o /dev/null "http://${host_ip}:8080/healthz"; then
  fail "setup listener answers on ${host_ip}"
fi
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/)" = 301 || fail ':80 does not redirect'
# No origin is set, so Caddy's ask is refused and no name gets a certificate.
status=0
curl -sk -m 10 -o /dev/null --resolve review.example.test:443:127.0.0.1 https://review.example.test/ ||
  status=$?
test "$status" = 35 || fail ":443 handshake did not fail as expected (curl exit $status)"
compose logs --no-color --no-log-prefix app | grep '"decision":"not_configured"' | grep -q review.example.test ||
  fail 'the app did not refuse the ask before an origin exists'
# `compose port` prints `:0` for a port that is not published.
published() { compose port "$1" "$2" 2> /dev/null | grep -Eq ':[1-9][0-9]*$'; }
if published postgres 5432; then fail 'postgres is published'; fi
if published app 3000; then fail 'app port 3000 is published'; fi
published app 8080 || fail 'the setup port is not published'

echo '== networks'
pg_image=$(docker inspect "${project}-postgres-1" --format '{{.Config.Image}}')
if docker run --rm --network "${project}_internal" --entrypoint wget "$pg_image" -q -T 5 -O /dev/null \
  https://api.github.com 2> /dev/null; then
  fail 'the internal network has egress'
fi
readyz() {
  docker run --rm --network "${project}_internal" --entrypoint wget "$pg_image" -q -O - \
    http://app:3000/readyz
}
readyz | grep -q '"state":"origin_unset"' || fail "/readyz does not report origin_unset: $(readyz)"
readyz | grep -q '"master_key":"ok"' || fail "/readyz does not report the master key: $(readyz)"

echo '== setup token (WP 1-15b)'
setup_url=http://127.0.0.1:8080/setup/api
token_post() {
  curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
    -d "{\"token\":\"$1\"}" "$setup_url/token"
}
token=$(compose logs --no-color --no-log-prefix app | grep -o '"setup_token":"jfs_[A-Za-z0-9_-]*"' |
  head -n 1 | cut -d '"' -f 4)
test -n "$token" || fail 'the app did not log a setup token at first start'
curl -s "$setup_url/state" | grep -q '"state":"uninitialized"' || fail 'setup is not uninitialized'
test "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: rebind.example.test' "$setup_url/state")" = 421 ||
  fail 'the setup listener answered a non-loopback Host'
test "$(token_post jfs_wrong)" = 401 || fail 'a wrong setup token was not refused'
test "$(token_post "$token")" = 200 || fail 'the logged setup token was refused'
curl -s "$setup_url/state" | grep -q '"state":"bootstrapping"' || fail 'the token did not activate setup'
rotated=$(compose exec -T app /nodejs/bin/node /app/dist/main.js setup token |
  sed -n 's/^setup token: //p')
test -n "$rotated" || fail '`setup token` printed no token'
if compose logs --no-color | grep -qF "$rotated"; then fail 'the rotated token is in a log'; fi
test "$(token_post "$token")" = 401 || fail 'the old token works after rotation'
test "$(token_post "$rotated")" = 200 || fail 'the rotated token was refused'

echo '== GitHub App step (WP 1-16a)'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/setup)" = 200 ||
  fail 'the setup page does not answer'
# No origin yet, so the manifest step is out of order (and GitHub is never called).
curl -s -H 'content-type: application/json' -d "{\"token\":\"$rotated\"}" \
  "$setup_url/github/manifest" | grep -q '"code":"setup_step_out_of_order"' ||
  fail 'the manifest step ran before the origin was set'
# No App yet, so the claim is out of order too (WP 1-16b).
curl -s -H 'content-type: application/json' -d "{\"token\":\"$rotated\"}" \
  "$setup_url/claim" | grep -q '"code":"setup_step_out_of_order"' ||
  fail 'the claim started before the App existed'

echo '== worker stop'
compose stop worker
test "$(docker inspect "${project}-worker-1" --format '{{.State.ExitCode}}')" = 0 ||
  fail 'worker did not exit 0 on SIGTERM'
test "$(compose exec -T postgres psql -U jury_forge -d jury_forge -Atc 'select count(*) from worker_heartbeats')" = 0 ||
  fail 'worker left its heartbeat'

echo '== down and up (volume kept)'
compose down
compose up --detach --wait --wait-timeout 180 --no-build
compose logs --no-color --no-log-prefix migrate | grep -q 'migrate: 0 migration(s) applied' ||
  fail 'the second migrate applied migrations again'

echo '== master key (WP 1-15a)'
if compose logs --no-color | grep -qF "$master_key"; then fail 'the master key is in a log'; fi
compose stop app worker
sudo cp "$work/deploy/secrets/master_key" "$work/deploy/master_key.kept"
sudo chmod 0600 "$work/deploy/secrets/master_key"
head -c 32 /dev/urandom | base64 | sudo tee "$work/deploy/secrets/master_key" > /dev/null
sudo chmod 0400 "$work/deploy/secrets/master_key"
status=0
output=$(compose run --rm --no-deps -T app 2>&1) || status=$?
test "$status" = 1 || fail "app started with another master key (exit $status)"
echo "$output" | grep -q '"code":"encryption_key_mismatch"' ||
  fail "app did not report encryption_key_mismatch: $output"
# The in-image doctor (WP 1-17b) names the same fault, with its remedy, and exits 1.
status=0
output=$(compose run --rm --no-deps -T app doctor 2>&1) || status=$?
test "$status" = 1 || fail "doctor did not fail with another master key (exit $status)"
echo "$output" | grep -q 'FAIL  master key .*encryption_key_mismatch' ||
  fail "doctor did not report encryption_key_mismatch: $output"
echo "$output" | grep -q 'fix: restore the matching secrets/master_key' ||
  fail "doctor gave no remedy for the key: $output"
sudo cp "$work/deploy/master_key.kept" "$work/deploy/secrets/master_key"
sudo chown 65532:65532 "$work/deploy/secrets/master_key"
sudo chmod 0400 "$work/deploy/secrets/master_key"
sudo rm -f "$work/deploy/master_key.kept"
compose up --detach --wait --wait-timeout 180 --no-build
readyz | grep -q '"master_key":"ok"' || fail "the restored key is not ready: $(readyz)"

echo '== origin and TLS (WP 1-14, Pebble)'
compose down
{
  echo 'services:'
  echo '  pebble:'
  echo "    image: $pebble_image"
  echo '    command: ["-config", "/test/config/pebble-config.json"]'
  echo '    environment:'
  echo '      PEBBLE_VA_ALWAYS_VALID: "1" # no DNS for the test name; validation is not under test'
  echo '      PEBBLE_WFE_NONCEREJECT: "0" # no random bad-nonce rejections'
  echo '    networks: [edge, internal]'
  echo '    ports: ["127.0.0.1:15000:15000"]'
  echo '  caddy:'
  echo '    volumes:'
  echo '      - ./Caddyfile.pebble:/etc/caddy/Caddyfile:ro'
  echo '      - ./pebble.minica.pem:/pebble/minica.pem:ro'
  echo '  app:'
  echo '    environment:'
  echo '      NODE_EXTRA_CA_CERTS: /pebble/root.pem # the TLS probe trusts this run'"'"'s Pebble root'
  echo '    volumes:'
  echo '      - ./pebble-root.pem:/pebble/root.pem:ro'
} > "$work/deploy/compose.pebble.yaml"
with_pebble() { compose --file "$work/deploy/compose.pebble.yaml" "$@"; }
with_pebble up --detach pebble
for _ in $(seq 1 30); do
  curl -sfk https://127.0.0.1:15000/roots/0 -o "$work/deploy/pebble-root.pem" && break
  sleep 1
done
grep -q 'BEGIN CERTIFICATE' "$work/deploy/pebble-root.pem" || fail 'no Pebble root'
docker cp "${project}-pebble-1:/test/certs/pebble.minica.pem" "$work/deploy/pebble.minica.pem"
chmod 0644 "$work/deploy/pebble-root.pem" "$work/deploy/pebble.minica.pem"
# The shipped Caddyfile with Pebble as the CA, added to its global block.
awk '{ print } $0 == "{" && !done { print "\tacme_ca https://pebble:14000/dir"; print "\tacme_ca_root /pebble/minica.pem"; done = 1 }' \
  "$work/deploy/Caddyfile" > "$work/deploy/Caddyfile.pebble"
grep -q 'acme_ca https://pebble' "$work/deploy/Caddyfile.pebble" || fail 'Caddyfile.pebble not built'
printf 'PUBLIC_URL=https://%s\n' "$origin_host" >> "$work/deploy/.env"
with_pebble up --detach --wait --wait-timeout 180 --no-build
compose logs --no-color --no-log-prefix app | grep -q '"msg":"PUBLIC_URL freezes the origin"' ||
  fail 'the app did not read PUBLIC_URL'

# tls <name> [curl args...]: an HTTPS request for <name> to this host's :443, trusting only Pebble.
tls() {
  local name=$1
  shift
  curl -s -m 30 --cacert "$work/deploy/pebble-root.pem" --resolve "$name:443:127.0.0.1" "$@" \
    "https://$name/"
}
issued=false
for _ in $(seq 1 30); do
  if tls "$origin_host" -o /dev/null; then
    issued=true
    break
  fi
  sleep 2
done
$issued || fail "no valid certificate for $origin_host"
if command -v openssl > /dev/null; then
  openssl s_client -connect 127.0.0.1:443 -servername "$origin_host" < /dev/null 2> /dev/null |
    openssl x509 -noout -subject -issuer -ext subjectAltName
fi
# Pinned: the origin's Host reaches the app: `/` is the sign-in page (WP 1-16b), and the session
# route says "not signed in" through Caddy.
test "$(tls "$origin_host" -o /dev/null -w '%{http_code}')" = 200 || fail 'the origin Host is not served'
code=$(curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
  -o /dev/null -w '%{http_code}' "https://$origin_host/api/auth/session")
test "$code" = 401 || fail "/api/auth/session is not 401 through Caddy ($code)"
test "$(tls "$origin_host" -o /dev/null -w '%{http_code}' -H 'Host: evil.jury-forge.test')" = 421 ||
  fail 'another Host is not 421'
# The client address (WP 1-16c): Caddy believes no X-Forwarded-For from the internet, and app
# believes only Caddy. So a forged value never becomes the logged address.
curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
  -H 'X-Forwarded-For: 6.6.6.6' -o /dev/null "https://$origin_host/api/auth/session?forged=1"
seen=$(compose logs --no-color --no-log-prefix app | grep '"path":"/api/auth/session"' | tail -n 1)
echo "$seen" | grep -q '"remoteAddress":"' || fail "no client address logged: $seen"
if echo "$seen" | grep -Eq '"remoteAddress":"(6\.6\.6\.6|172\.28\.0\.[0-9]+)"'; then
  fail "the logged client address is forged or Caddy's: $seen"
fi
# The webhook receiver answers through Caddy and refuses before an App exists (WP 1-16c).
code=$(curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
  -H 'content-type: application/json' -d '{}' -o "$work/webhook.json" -w '%{http_code}' \
  "https://$origin_host/api/webhooks/github")
test "$code" = 503 && grep -q '"code":"github_app_unset"' "$work/webhook.json" ||
  fail "the webhook route did not refuse before the App ($code: $(cat "$work/webhook.json"))"
# The owner's re-authentication and origin move (WP 1-16d) refuse a request with no session: a
# foreign or missing Origin is a CSRF refusal (403), the right Origin without a session is 401.
for path in api/auth/reauth api/setup/origin/move; do
  code=$(curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
    -d 'origin=https://moved.jury-forge.test' -o /dev/null -w '%{http_code}' "https://$origin_host/$path")
  test "$code" = 403 || fail "POST /$path without an Origin is not 403 ($code)"
  code=$(curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
    -H "Origin: https://$origin_host" -d 'origin=https://moved.jury-forge.test' \
    -o /dev/null -w '%{http_code}' "https://$origin_host/$path")
  test "$code" = 401 || fail "POST /$path without a session is not 401 ($code)"
done
curl -s "$setup_url/state" | grep -q '"origin_move":null' || fail 'the setup state has no origin_move: null'
for path in readyz healthz metrics "api/internal/tls/allow?domain=$origin_host"; do
  code=$(curl -s -m 10 --cacert "$work/deploy/pebble-root.pem" --resolve "$origin_host:443:127.0.0.1" \
    -o /dev/null -w '%{http_code}' "https://$origin_host/$path")
  test "$code" = 404 || fail "/$path is reachable from outside ($code)"
done
status=0
tls other.jury-forge.test -o /dev/null || status=$?
test "$status" = 35 || fail "a certificate was served for another name (curl exit $status)"
compose logs --no-color --no-log-prefix app | grep '"decision":"other_name"' | grep -q other.jury-forge.test ||
  fail 'the app did not refuse the ask for another name'
reported=false
for _ in $(seq 1 30); do
  if readyz | grep -q '"state":"tls_issued"'; then
    reported=true
    break
  fi
  sleep 2
done
$reported || fail "/readyz does not report tls_issued: $(readyz)"
readyz
echo

echo '== TLS in front (WP 1-16c, ADR-0036)'
# Down with the Pebble file too: Pebble is on `edge` and `internal`, so a down without it leaves
# those networks in use (found in CI).
with_pebble down --remove-orphans
with_front() { compose --file "$work/deploy/compose.front.yaml" "$@"; }
with_front up --detach --wait --wait-timeout 180 --no-build
for port in 80 443; do
  if with_front port caddy "$port" 2> /dev/null | grep -Eq ':[1-9][0-9]*$'; then
    fail "caddy publishes $port in the front variant"
  fi
done
# PUBLIC_URL still freezes the origin, so the step takes only the confirmation.
code=$(curl -s -o "$work/origin.json" -w '%{http_code}' -H 'content-type: application/json' \
  -d "{\"token\":\"$rotated\",\"tls_front\":true}" "$setup_url/origin")
test "$code" = 200 || fail "setup refused the front confirmation ($code: $(cat "$work/origin.json"))"
readyz | grep -q '"state":"tls_front_unverified"' || fail "/readyz is not tls_front_unverified: $(readyz)"
readyz | grep -q '"reason":"no_verified_delivery"' || fail "/readyz gives no reason: $(readyz)"
# edge <path> [wget args...]: plain HTTP to Caddy from the edge network, as a tunnel agent would.
edge() {
  local path=$1
  shift
  docker run --rm --network "${project}_edge" --entrypoint wget "$pg_image" -S -q -O /dev/null \
    --header "Host: $origin_host" "$@" "http://caddy/$path" 2>&1 || true
}
edge 'api/auth/session' --header 'X-Forwarded-For: 6.6.6.6, 203.0.113.7' | grep -q ' 401 ' ||
  fail 'the origin is not served over plain HTTP behind the front'
seen=$(with_front logs --no-color --no-log-prefix app | grep '"path":"/api/auth/session"' | tail -n 1)
echo "$seen" | grep -q '"remoteAddress":"203.0.113.7"' ||
  fail "app did not get the visitor behind the trusted edge: $seen"
edge readyz | grep -q ' 404 ' || fail '/readyz is reachable through the front'
readyz
echo

echo 'OK: the bundle is healthy, its boundaries hold, only the origin gets a certificate, and the front variant serves without one'
