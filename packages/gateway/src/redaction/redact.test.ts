import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { countPlaceholders, placeholderFor, redactSecrets } from './redact.ts';
import { isPlaceholder, REDACTION_RULES, shannonEntropy } from './rules.ts';

/**
 * A deterministic token of `length` characters from `alphabet`, built at run time so that this file
 * holds nothing that looks like a real secret to a scanner. The seed makes it reproducible.
 */
function fake(
  length: number,
  alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  seed = 7,
): string {
  let state = seed * 2654435761;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out += alphabet[(state >>> 8) % alphabet.length];
  }
  return out;
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HEX = '0123456789abcdef';
const KEYPEM = (kind: string) =>
  `-----BEGIN ${kind}PRIVATE KEY-----\n${fake(64, B64, 3)}\n${fake(64, B64, 4)}\n-----END ${kind}PRIVATE KEY-----`;

/** [rule id, the text around a secret, the secret]. The secret must be gone and the rule counted once. */
const POSITIVE: [string, (secret: string) => string, string][] = [
  ['private-key', (s) => `key:\n${s}\nnext`, KEYPEM('RSA ')],
  ['private-key', (s) => s, KEYPEM('')],
  ['private-key', (s) => s, KEYPEM('OPENSSH ')],
  ['private-key', (s) => `${s}\n\nafter`, `-----BEGIN EC PRIVATE KEY-----\n${fake(64, B64, 5)}`],
  ['anthropic-api-key', (s) => `ANTHROPIC=${s}`, `sk-ant-${fake(48, B64URL, 11)}`],
  ['openai-api-key', (s) => `key = '${s}'`, `sk-proj-${fake(56, B64URL, 12)}`],
  ['openai-api-key', (s) => s, `sk-${fake(48, undefined, 13)}`],
  ['aws-access-key-id', (s) => `id: ${s}`, `AKIA${fake(16, B32, 14)}`],
  ['aws-access-key-id', (s) => s, `ASIA${fake(16, B32, 15)}`],
  ['aws-secret-access-key', (s) => `aws_secret_access_key = "${s}"`, fake(40, `${B64}`, 16)],
  ['github-token', (s) => `token ${s}`, `ghp_${fake(36, undefined, 17)}`],
  ['github-token', (s) => s, `gho_${fake(36, undefined, 18)}`],
  ['github-token', (s) => s, `ghs_${fake(36, undefined, 19)}`],
  ['github-fine-grained-pat', (s) => s, `github_pat_${fake(82, `${B64URL}`.replace('-', ''), 20)}`],
  ['gitlab-token', (s) => s, `glpat-${fake(20, B64URL, 21)}`],
  ['slack-token', (s) => s, `xoxb-${fake(12, '0123456789', 22)}-${fake(24, undefined, 23)}`],
  [
    'slack-webhook',
    (s) => `post ${s}`,
    `https://hooks.slack.com/services/T${fake(8, B32, 24)}/B${fake(8, B32, 25)}/${fake(24, undefined, 26)}`,
  ],
  ['stripe-key', (s) => s, `sk_live_${fake(28, undefined, 27)}`],
  ['stripe-key', (s) => s, `rk_test_${fake(28, undefined, 28)}`],
  ['google-api-key', (s) => `key=${s}`, `AIza${fake(35, B64URL, 29)}`],
  ['npm-token', (s) => `//registry.npmjs.org/:_authToken=${s}`, `npm_${fake(36, undefined, 30)}`],
  ['sendgrid-key', (s) => s, `SG.${fake(22, B64URL, 31)}.${fake(43, B64URL, 32)}`],
  ['twilio-key', (s) => s, `SK${fake(32, HEX, 33)}`],
  [
    'jwt',
    (s) => `Bearer ${s}`,
    `eyJ${fake(20, B64URL, 34)}.eyJ${fake(30, B64URL, 35)}.${fake(43, B64URL, 36)}`,
  ],
  [
    'azure-storage-key',
    (s) =>
      `DefaultEndpointsProtocol=https;AccountName=a;AccountKey=${s};EndpointSuffix=core.windows.net`,
    fake(86, B64, 37),
  ],
  ['jury-forge-token', (s) => `token: ${s}`, `jfs_${fake(43, B64URL, 38)}`],
];

describe.each(POSITIVE.map((p, i) => ({ id: p[0], wrap: p[1], secret: p[2], n: i })))(
  '$id (case $n)',
  ({ id, wrap, secret }) => {
    it('removes the secret, names the rule, and counts it once', () => {
      const result = redactSecrets(`before ${wrap(secret)} after`);
      expect(result.text).not.toContain(secret);
      expect(result.text).toContain(placeholderFor(id));
      expect(result.counts[id]).toBe(1);
      expect(result.total).toBe(1);
      expect(result.text.startsWith('before ')).toBe(true);
      expect(result.text.endsWith(' after') || result.text.includes('after')).toBe(true);
    });
  },
);

describe('secrets that need their context', () => {
  it('keeps the user and the host of a URL, and withholds only the password', () => {
    const password = fake(20, undefined, 41);
    const result = redactSecrets(`DATABASE_URL=postgres://app:${password}@db.internal:5432/orders`);
    expect(result.text).toBe(
      `DATABASE_URL=postgres://app:${placeholderFor('url-credentials')}@db.internal:5432/orders`,
    );
    expect(result.counts).toEqual({ 'url-credentials': 1 });
  });

  it('keeps the name and the quotes of an assignment', () => {
    const secret = fake(32, undefined, 42);
    const result = redactSecrets(`const apiKey = "${secret}";`);
    expect(result.text).toBe(`const apiKey = "${placeholderFor('generic-secret')}";`);
    for (const line of [
      `PASSWORD: ${fake(24, undefined, 43)}`,
      `client_secret=${fake(30, undefined, 44)}`,
      `"auth_key": "${fake(28, undefined, 45)}"`,
    ]) {
      const out = redactSecrets(line);
      expect(out.counts['generic-secret'], line).toBe(1);
    }
  });

  it('withholds a bearer credential and keeps the header', () => {
    const token = fake(40, B64URL, 46);
    const result = redactSecrets(`Authorization: Bearer ${token}`);
    expect(result.text).toBe(`Authorization: Bearer ${placeholderFor('authorization-header')}`);
  });

  it('counts each secret, across rules and repeats', () => {
    const a = `ghp_${fake(36, undefined, 47)}`;
    const b = `AKIA${fake(16, B32, 48)}`;
    const result = redactSecrets(`${a}\n${a}\n${b}`);
    expect(result.counts).toEqual({ 'github-token': 2, 'aws-access-key-id': 1 });
    expect(result.total).toBe(3);
    expect(countPlaceholders(result.text)).toBe(3);
  });
});

describe('what is not a secret', () => {
  const benign = [
    'password = "changeme"',
    'secret: "your_api_key_here"',
    "token = 'xxxxxxxxxxxxxxxxxxxxxxxx'",
    'const apiKey = process.env.API_KEY_FOR_THE_SERVICE;',
    'api_key = config.services.payments.apiKey',
    'password = os.environ["DB_PASSWORD_FILE_PATH"]',
    'client_secret: ${CLIENT_SECRET_VALUE_HERE}',
    'token: <your-token-goes-here-1234>',
    'function getToken(): string { return token; }',
    'const tokenizer = new Tokenizer(options);',
    `commit ${fake(40, HEX, 51)}`,
    'id 3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    `integrity sha512-${fake(86, B64, 52)}==`,
    'password: "aaaaaaaaaaaaaaaaaaaaaaaa"',
    'const secretSauceRecipeIdentifier = recipes.secretSauce;',
    '// TODO: rotate the api key before release',
    'AKIAIOSFODNN7EXAMPLE_is_documented_as_fake'.replace('AKIA', 'AKI_'),
  ];
  it.each(benign)('leaves %j alone', (line) => {
    const result = redactSecrets(line);
    expect(result.text).toBe(line);
    expect(result.total).toBe(0);
  });

  it('leaves ordinary text and code alone (property)', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z ]{0,80}$/), (text) => {
        expect(redactSecrets(text)).toMatchObject({ text, total: 0 });
      }),
    );
  });
});

describe('a mixed corpus', () => {
  const secrets = {
    github: `ghp_${fake(36, undefined, 61)}`,
    aws: `AKIA${fake(16, B32, 62)}`,
    stripe: `sk_live_${fake(26, undefined, 63)}`,
    pem: KEYPEM('RSA '),
    dbpass: fake(18, undefined, 64),
    generic: fake(36, undefined, 65),
  };
  const corpus = [
    'diff --git a/deploy/.env b/deploy/.env',
    '+++ b/deploy/.env',
    `+GITHUB_TOKEN=${secrets.github}`,
    `+AWS_ACCESS_KEY_ID=${secrets.aws}`,
    '+AWS_REGION=eu-west-1',
    `+STRIPE_KEY=${secrets.stripe}`,
    `+DATABASE_URL=postgres://svc:${secrets.dbpass}@db.example.org/prod`,
    `+  "clientSecret": "${secrets.generic}",`,
    `+${secrets.pem}`,
    `+const commit = "${fake(40, HEX, 66)}";`,
    '+if (token === undefined) throw new Error("no token");',
  ].join('\n');

  it('removes every secret and leaves the code that carries no secret', () => {
    const result = redactSecrets(corpus);
    for (const secret of Object.values(secrets)) {
      for (const line of secret.split('\n')) expect(result.text).not.toContain(line);
    }
    expect(result.counts).toMatchObject({
      'github-token': 1,
      'aws-access-key-id': 1,
      'stripe-key': 1,
      'url-credentials': 1,
      'generic-secret': 1,
      'private-key': 1,
    });
    expect(result.text).toContain('+AWS_REGION=eu-west-1');
    expect(result.text).toContain('if (token === undefined) throw new Error("no token");');
    expect(result.text).toContain('postgres://svc:');
    expect(result.text).toContain('@db.example.org/prod');
  });

  it('is stable: redacting redacted text changes nothing', () => {
    const once = redactSecrets(corpus);
    const twice = redactSecrets(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.total).toBe(0);
  });

  it('never leaves a secret behind, wherever it sits (property)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z ,.\n]{0,40}$/),
        fc.stringMatching(/^[a-z ,.\n]{0,40}$/),
        (before, after) => {
          const token = `ghp_${fake(36, undefined, 71)}`;
          const result = redactSecrets(`${before}${token}${after}`);
          expect(result.text).not.toContain(token);
          expect(result.counts['github-token']).toBe(1);
        },
      ),
    );
  });
});

describe('the ruleset itself', () => {
  it('has a unique id and a global pattern for every rule, each with a positive test above', () => {
    const ids = REDACTION_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of REDACTION_RULES) expect(rule.pattern.flags).toContain('g');
    const tested = new Set(POSITIVE.map((p) => p[0]));
    for (const id of ids) {
      if (id === 'url-credentials' || id === 'authorization-header' || id === 'generic-secret')
        continue; // covered by name above
      expect(tested.has(id), `no positive test for ${id}`).toBe(true);
    }
  });

  it('measures entropy and knows a placeholder', () => {
    expect(shannonEntropy('')).toBe(0);
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy('abcd')).toBe(2);
    expect(shannonEntropy(fake(40, undefined, 81))).toBeGreaterThan(4);
    for (const value of [
      'changeme',
      'xxxxxxxxxxxx',
      'your_key_here_please',
      'process.env.FOO',
      'a.b.c',
      '${X}',
      '<token>',
    ]) {
      expect(isPlaceholder(value), value).toBe(true);
    }
    expect(isPlaceholder(fake(32, undefined, 82))).toBe(false);
  });
});
