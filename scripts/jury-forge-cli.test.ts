// WP 1-17a: the host CLI, `deploy/jury-forge`, run for real under bash with `docker`, `curl`, `id`,
// and `chown` replaced by stubs on PATH. The stubs let the tests run without Docker, root, or
// network, on Linux and macOS, and let them seed each fault `doctor` has to catch (first-run-setup
// acceptance criterion 2).
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const deploy = fileURLToPath(new URL('../deploy/', import.meta.url));
const TOKEN = 'jfs_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AAAA';

const STUBS: Record<string, string> = {
  docker: `#!/bin/sh
echo "docker $*" >> "$FAKE_LOG"
case "$*" in
  "version --format {{.Server.Version}}")
    [ -n "\${FAKE_DOCKER_VERSION-26.1.0}" ] || exit 1
    echo "\${FAKE_DOCKER_VERSION-26.1.0}" ;;
  "compose version --short")
    [ -n "\${FAKE_COMPOSE_VERSION-2.29.0}" ] || exit 1
    echo "\${FAKE_COMPOSE_VERSION-2.29.0}" ;;
  "compose ps --status running --services")
    for s in \${FAKE_RUNNING-postgres app worker caddy}; do echo "$s"; done ;;
  "compose exec -T app /nodejs/bin/node /app/dist/main.js doctor")
    [ -z "\${FAKE_DOCTOR_FAIL-}" ] || exit "$FAKE_DOCTOR_FAIL"
    printf '%s' "\${FAKE_DOCTOR_OUT-  ok    database         PostgreSQL answers
}"
    exit "\${FAKE_DOCTOR_STATUS-0}" ;;
  compose\\ exec*)
    echo "setup token: jfs_rotated" ;;
esac
`,
  curl: `#!/bin/sh
echo "curl $*" >> "$FAKE_LOG"
for last; do :; done
case "$last" in
  */healthz)
    [ -z "\${FAKE_SETUP_DOWN-}" ] || exit 7 ;;
  */setup/api/state)
    printf '%s' "\${FAKE_STATE-{\\"state\\":\\"bootstrapping\\",\\"origin_readiness\\":{\\"state\\":\\"tls_issued\\"}}}" ;;
  */setup/api/origin)
    cat > "$FAKE_BODY"
    printf '%s\\n%s' "\${FAKE_ORIGIN_RESPONSE-{\\"origin_readiness\\":{\\"state\\":\\"tls_pending\\"},\\"next_step\\":\\"github_app\\"}}" "\${FAKE_ORIGIN_STATUS-200}" ;;
  https://api.github.com)
    [ -z "\${FAKE_GITHUB_DOWN-}" ] || exit 6
    printf 'HTTP/2 200\\r\\nDate: %s\\r\\n\\r\\n' "$FAKE_GITHUB_DATE" ;;
  https://github.com)
    [ -z "\${FAKE_GITHUB_DOWN-}" ] || exit 6 ;;
esac
`,
  id: `#!/bin/sh
echo "\${FAKE_UID-0}"
`,
  chown: `#!/bin/sh
echo "$*" >> "$FAKE_CHOWN_LOG"
`,
};

let work: string;
let stubs: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'jury-forge-cli-'));
  stubs = join(work, 'stubs');
  mkdirSync(stubs);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }
  // The script runs from its own directory, as it does in a release bundle.
  mkdirSync(join(work, 'deploy'));
  copyFileSync(join(deploy, 'jury-forge'), join(work, 'deploy', 'jury-forge'));
  chmodSync(join(work, 'deploy', 'jury-forge'), 0o755);
  copyFileSync(join(deploy, '.env.example'), join(work, 'deploy', '.env.example'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const dir = () => join(work, 'deploy');
const read = (name: string) => readFileSync(join(dir(), name), 'utf8');
const logOf = (name: string) =>
  existsSync(join(work, name)) ? readFileSync(join(work, name), 'utf8') : '';

interface Run {
  status: number;
  out: string;
  err: string;
}

function cli(args: string[], env: Record<string, string> = {}, input?: string): Run {
  const result = spawnSync('bash', [join(dir(), 'jury-forge'), ...args], {
    cwd: dir(),
    encoding: 'utf8',
    ...(input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input }),
    env: {
      PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
      HOME: work,
      FAKE_LOG: join(work, 'calls.log'),
      FAKE_CHOWN_LOG: join(work, 'chown.log'),
      FAKE_BODY: join(work, 'body.json'),
      FAKE_GITHUB_DATE: new Date().toUTCString(),
      ...env,
    },
  });
  return { status: result.status ?? -1, out: result.stdout, err: result.stderr };
}

const init = (...extra: string[]) => cli(['init', ...extra]);

describe('jury-forge init', () => {
  it('writes .env and the three secret files with the right modes, owners, and no values printed', () => {
    const run = cli(['init'], { SUDO_UID: '1000', SUDO_GID: '1000' });
    expect(run.status).toBe(0);
    expect(read('.env')).toContain('LOG_LEVEL=info');
    for (const name of ['db_password', 'database_url', 'master_key']) {
      expect(statSync(join(dir(), 'secrets', name)).mode & 0o777).toBe(0o400);
    }
    expect(statSync(join(dir(), 'secrets')).mode & 0o777).toBe(0o700);

    const password = read('secrets/db_password');
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    expect(read('secrets/database_url')).toBe(
      `postgres://jury_forge:${password}@postgres:5432/jury_forge`,
    );
    const key = read('secrets/master_key');
    expect(key).toMatch(/^[A-Za-z0-9+/]{43}=\n$/);
    expect(Buffer.from(key.trim(), 'base64')).toHaveLength(32);

    // The owners the containers read the files as, and `.env` for the person who ran sudo.
    const chowns = logOf('chown.log');
    expect(chowns).toContain('1000:1000 .env');
    expect(chowns).toContain('70:70 secrets/db_password');
    expect(chowns).toContain('65532:65532 secrets/database_url secrets/master_key');

    // Fingerprints and the key id only.
    expect(run.out).toMatch(/wrote secrets\/db_password \(sha256 [0-9a-f]{16}…\)/);
    expect(run.out).toMatch(/master key id k1-[0-9a-f]{16}/);
    expect(run.out + run.err).not.toContain(password);
    expect(run.out + run.err).not.toContain(key.trim());
  });

  it('refuses to overwrite secrets, and keeps an existing .env', () => {
    writeFileSync(join(dir(), '.env'), 'LOG_LEVEL=debug\n');
    expect(init().status).toBe(0);
    expect(read('.env')).toBe('LOG_LEVEL=debug\n');
    const before = read('secrets/master_key');
    const second = init();
    expect(second.status).toBe(1);
    expect(second.err).toContain('refusing to overwrite');
    expect(read('secrets/master_key')).toBe(before);
  });

  it('refuses to run without root, and writes nothing', () => {
    const run = cli(['init'], { FAKE_UID: '1000' });
    expect(run.status).toBe(1);
    expect(run.err).toContain('run as root');
    expect(existsSync(join(dir(), 'secrets'))).toBe(false);
    expect(existsSync(join(dir(), '.env'))).toBe(false);
  });

  it('--freeze-origin sets PUBLIC_URL, replacing the commented example', () => {
    // Upper case is written in the canonical lower case the app stores.
    expect(init('--freeze-origin', 'https://Review.Example.COM').status).toBe(0);
    const env = read('.env');
    expect(env.match(/^PUBLIC_URL=/gm)).toHaveLength(1);
    expect(env).toContain('PUBLIC_URL=https://review.example.com');
    expect(env).not.toContain('# PUBLIC_URL');
    expect(env).toContain('LOG_LEVEL=info');
  });

  it.each([
    'https://1.2.3.4',
    '10.0.0.5',
    'review.example.com:8443',
    'https://review.example.com/path',
    'http://review.example.com',
    'localhost',
    'bad_host.example.com',
    '',
  ])('--freeze-origin refuses %j and writes nothing', (value) => {
    const run = init('--freeze-origin', value);
    expect(run.status).toBe(1);
    expect(run.err).toContain('--freeze-origin takes https://<host>');
    expect(existsSync(join(dir(), 'secrets'))).toBe(false);
  });
});

describe('jury-forge setup token', () => {
  it('runs the image’s rotation inside the app container', () => {
    const run = cli(['setup', 'token']);
    expect(run.status).toBe(0);
    expect(run.out).toContain('setup token: jfs_rotated');
    expect(logOf('calls.log')).toContain(
      'docker compose exec -T app /nodejs/bin/node /app/dist/main.js setup token',
    );
  });
});

describe('jury-forge setup domain', () => {
  it('sends the token and origin in the request body, never in an argument', () => {
    const run = cli(['setup', 'domain', 'review.example.com'], {}, `${TOKEN}\n`);
    expect(run.status).toBe(0);
    expect(run.out).toContain('origin saved: https://review.example.com');
    expect(run.out).toContain('origin state: tls_pending; next step: github_app');
    expect(JSON.parse(readFileSync(join(work, 'body.json'), 'utf8'))).toEqual({
      token: TOKEN,
      origin: 'https://review.example.com',
      tls_front: false,
    });
    const calls = logOf('calls.log');
    expect(calls).toContain('/setup/api/origin');
    expect(calls).not.toContain(TOKEN);
    expect(run.out + run.err).not.toContain(TOKEN);
  });

  it('--front confirms that TLS ends in front, and https:// is accepted', () => {
    const run = cli(['setup', 'domain', 'https://review.example.com', '--front'], {}, `${TOKEN}\n`);
    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(join(work, 'body.json'), 'utf8'))).toMatchObject({
      origin: 'https://review.example.com',
      tls_front: true,
    });
  });

  it('shows the refusal’s code and detail, and exits non-zero', () => {
    const run = cli(
      ['setup', 'domain', 'review.example.com'],
      {
        FAKE_ORIGIN_STATUS: '422',
        FAKE_ORIGIN_RESPONSE:
          '{"type":"about:blank","status":422,"code":"dns_unresolved","detail":"Create an A record."}',
      },
      `${TOKEN}\n`,
    );
    expect(run.status).toBe(1);
    expect(run.err).toContain('refused (HTTP 422, dns_unresolved): Create an A record.');
  });

  it('refuses a malformed token or host before calling the API', () => {
    const noToken = cli(['setup', 'domain', 'review.example.com'], {}, 'not-a-token\n');
    expect(noToken.status).toBe(1);
    expect(noToken.err).toContain('not a setup token');
    const noHost = cli(['setup', 'domain', 'https://1.2.3.4'], {}, `${TOKEN}\n`);
    expect(noHost.status).toBe(1);
    expect(noHost.err).toContain('no port, no path, not an IP address');
    expect(logOf('calls.log')).not.toContain('/setup/api/origin');
  });

  it('says so when the setup listener does not answer', () => {
    writeFileSync(join(stubs, 'curl'), '#!/bin/sh\ncat > /dev/null\nexit 7\n');
    const run = cli(['setup', 'domain', 'review.example.com'], {}, `${TOKEN}\n`);
    expect(run.status).toBe(1);
    expect(run.err).toContain('did not answer; run: jury-forge doctor');
  });
});

describe('jury-forge doctor', () => {
  /** A host `doctor` is happy with: init has run, the stack is up, GitHub answers. */
  function healthy() {
    expect(init().status).toBe(0);
  }

  it('passes on a healthy host', () => {
    healthy();
    const run = cli(['doctor']);
    expect(run.out).toMatch(/no failures, \d+ warning\(s\)/);
    expect(run.status).toBe(0);
    expect(run.out).toContain('ok    docker           Engine 26.1.0');
    expect(run.out).toContain('ok    compose          v2.29.0');
    expect(run.out).toContain('ok    master key');
    expect(run.out).toContain('state bootstrapping; origin tls_issued');
    expect(run.out).toContain('--- inside the stack (main.js doctor) ---');
    expect(run.out).toContain('ok    database         PostgreSQL answers');
    expect(logOf('calls.log')).toContain(
      'docker compose exec -T app /nodejs/bin/node /app/dist/main.js doctor',
    );
  });

  it('prints the in-image findings and counts their failures and warnings', () => {
    healthy();
    const run = cli(['doctor'], {
      FAKE_DOCTOR_STATUS: '1',
      FAKE_DOCTOR_OUT:
        '  FAIL  master key       encryption_key_mismatch: this file is k1-aaaa, the database was set up with k1-bbbb\n        fix: restore the matching secrets/master_key\n  warn  queue lag        2 job(s) late\n        fix: look\n',
    });
    expect(run.status).toBe(1);
    expect(run.out).toContain('FAIL  master key       encryption_key_mismatch');
    expect(run.out).toContain('fix: restore the matching secrets/master_key');
    // One failure from the image; the warnings are the image's plus the host's owner-uid warnings.
    expect(run.out).toMatch(/\n1 failure\(s\), [1-9]\d* warning\(s\)/);
  });

  it('fails when the in-image doctor prints nothing, or exits non-zero without a FAIL line', () => {
    healthy();
    const silent = cli(['doctor'], { FAKE_DOCTOR_OUT: '', FAKE_DOCTOR_STATUS: '1' });
    expect(silent.status).toBe(1);
    expect(silent.out).toMatch(/FAIL {2}in-image checks .*printed nothing \(exit 1\)/);

    const crashed = cli(['doctor'], { FAKE_DOCTOR_STATUS: '3' });
    expect(crashed.status).toBe(1);
    expect(crashed.out).toMatch(/FAIL {2}in-image checks .*exited 3 without a FAIL line/);
  });

  it('does not run the in-image checks when the stack is down', () => {
    healthy();
    const run = cli(['doctor'], { FAKE_RUNNING: 'postgres' });
    expect(run.status).toBe(1);
    expect(logOf('calls.log')).not.toContain('main.js doctor');
  });

  const seeded: [string, () => void, Record<string, string>, RegExp, RegExp][] = [
    [
      'Docker is not running',
      healthy,
      { FAKE_DOCKER_VERSION: '' },
      /FAIL {2}docker/,
      /install Docker Engine 24\+/,
    ],
    [
      'Docker is too old',
      healthy,
      { FAKE_DOCKER_VERSION: '23.0.6' },
      /FAIL {2}docker .*older than 24/,
      /upgrade Docker Engine/,
    ],
    [
      'Compose is v1',
      healthy,
      { FAKE_COMPOSE_VERSION: '1.29.2' },
      /FAIL {2}compose/,
      /Compose v2 plugin/,
    ],
    [
      'the master key is group-readable',
      () => {
        healthy();
        chmodSync(join(dir(), 'secrets', 'master_key'), 0o440);
      },
      {},
      /FAIL {2}secret master_key .*readable by group or others/,
      /chmod 0400 secrets\/master_key/,
    ],
    [
      'the master key is a sample value (all zero bytes)',
      () => {
        healthy();
        const path = join(dir(), 'secrets', 'master_key');
        chmodSync(path, 0o600);
        writeFileSync(path, `${Buffer.alloc(32).toString('base64')}\n`);
        chmodSync(path, 0o400);
      },
      {},
      /FAIL {2}master key .*looks like a sample/,
      /fix: replace it with/,
    ],
    [
      'the master key is not 32 bytes',
      () => {
        healthy();
        const path = join(dir(), 'secrets', 'master_key');
        chmodSync(path, 0o600);
        writeFileSync(path, 'c2hvcnQ=\n');
        chmodSync(path, 0o400);
      },
      {},
      /FAIL {2}master key .*not 32 bytes of base64/,
      /fix: do not edit it by hand/,
    ],
    [
      'a secret file is missing',
      () => {
        healthy();
        chmodSync(join(dir(), 'secrets', 'db_password'), 0o600);
        rmSync(join(dir(), 'secrets', 'db_password'));
      },
      {},
      /FAIL {2}secret db_password .*missing or empty/,
      /sudo \.\/jury-forge init/,
    ],
    [
      'there are no secrets at all',
      () => {},
      {},
      /FAIL {2}secrets .*does not exist/,
      /sudo \.\/jury-forge init/,
    ],
    [
      'PUBLIC_URL is not HTTPS',
      () => {
        healthy();
        writeFileSync(join(dir(), '.env'), 'PUBLIC_URL=http://review.example.com\n');
      },
      {},
      /FAIL {2}env .*PUBLIC_URL=http:\/\/review\.example\.com is not https/,
      /HTTPS, a name, no port, no path, no IP address/,
    ],
    [
      'PUBLIC_URL has a port',
      () => {
        healthy();
        writeFileSync(join(dir(), '.env'), 'PUBLIC_URL=https://review.example.com:8443\n');
      },
      {},
      /FAIL {2}env/,
      /no port/,
    ],
    [
      'a container is down',
      healthy,
      { FAKE_RUNNING: 'postgres app caddy' },
      /FAIL {2}stack .*not running: worker/,
      /docker compose up -d --wait/,
    ],
    [
      'the setup listener is down',
      healthy,
      { FAKE_SETUP_DOWN: '1' },
      /FAIL {2}setup .*does not answer/,
      /published on host loopback only/,
    ],
    [
      'GitHub is unreachable',
      healthy,
      { FAKE_GITHUB_DOWN: '1' },
      /FAIL {2}github .*not reachable/,
      /allow outbound HTTPS/,
    ],
  ];

  it.each(seeded)(
    'exits non-zero and names the remedy when %s',
    (_name, setup, env, failure, fix) => {
      setup();
      const run = cli(['doctor'], env);
      expect(run.status).toBe(1);
      expect(run.out).toMatch(failure);
      expect(run.out).toMatch(fix);
      expect(run.out).toMatch(/\d+ failure\(s\)/);
      // A failure never prints a secret or a stack trace.
      expect(run.out + run.err).not.toMatch(/at .*:\d+:\d+/);
      const secretsDir = join(dir(), 'secrets');
      if (existsSync(secretsDir) && existsSync(join(secretsDir, 'db_password'))) {
        chmodSync(join(secretsDir, 'db_password'), 0o600);
        expect(run.out).not.toContain(readFileSync(join(secretsDir, 'db_password'), 'utf8'));
      }
    },
  );

  it('warns, without failing, about a certificate that is pending and a clock that is off', () => {
    healthy();
    const run = cli(['doctor'], {
      FAKE_STATE:
        '{"state":"claimed","origin_readiness":{"state":"tls_pending","reason":"no_certificate"}}',
      FAKE_GITHUB_DATE: new Date(Date.now() + 5 * 60_000).toUTCString(),
    });
    expect(run.status).toBe(0);
    expect(run.out).toMatch(/warn {2}origin .*waiting for a certificate \(no_certificate\)/);
    expect(run.out).toMatch(/warn {2}clock .*differs from GitHub's by \d+s/);
  });

  it('warns about an origin move whose callback URL no sign-in has confirmed', () => {
    healthy();
    const run = cli(['doctor'], {
      FAKE_STATE:
        '{"state":"claimed","origin_readiness":{"state":"tls_issued"},"origin_move":{"origin":"https://b.example.org","callback_url":"https://b.example.org/api/auth/github/callback","moved_at":"2026-12-06T00:00:00.000Z"}}',
    });
    expect(run.status).toBe(0);
    expect(run.out).toMatch(/warn {2}origin move/);
    expect(run.out).toContain('https://b.example.org/api/auth/github/callback');
  });

  it('says what it could not check as this user, instead of failing', () => {
    healthy();
    chmodSync(join(dir(), 'secrets'), 0o000);
    try {
      const run = cli(['doctor']);
      expect(run.status).toBe(0);
      expect(run.out).toMatch(/warn {2}secrets .*not readable by this user/);
      expect(run.out).toContain('sudo ./jury-forge doctor');
    } finally {
      chmodSync(join(dir(), 'secrets'), 0o700);
    }
  });
});

describe('usage', () => {
  it.each([[[]], [['nope']], [['setup']], [['setup', 'nope']], [['doctor', 'extra']]])(
    'exits 2 with usage for %j',
    (args) => {
      const run = cli(args);
      expect(run.status).toBe(2);
      expect(run.err).toContain('usage: jury-forge');
    },
  );
});
