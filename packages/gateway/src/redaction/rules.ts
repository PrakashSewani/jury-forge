// The secret ruleset (security.md T-02; WP 1-22). Patterns are derived from gitleaks' default
// ruleset (MIT, https://github.com/gitleaks/gitleaks), trimmed to what a pull request realistically
// carries, plus this product's own token shapes. A rule names the capture `group` that is the secret
// (the rest of the match, such as `password=`, stays so the line still reads); `minEntropy` demands a
// Shannon entropy in bits per character, which keeps `password = "changeme"` and placeholders out.
// Prefix-shaped tokens carry no word boundary: a secret glued to other letters (`xghp_…`, or followed by
// more) must still go, and the prefix is specific enough that a boundary only creates leaks.
// Order matters: a more specific rule runs first, so an Anthropic key is not reported as a generic one.

export interface RedactionRule {
  /** Stable id, used in the placeholder and in the counts. */
  id: string;
  description: string;
  /** Global. Compiled once; matched against the whole text. */
  pattern: RegExp;
  /** The capture group that is the secret; the whole match when absent. */
  group?: number;
  /** The minimum entropy (bits per character) of the secret, for rules that match a shape, not a prefix. */
  minEntropy?: number;
}

const tok = (n: number) => `[A-Za-z0-9]{${n}}`;

export const REDACTION_RULES: readonly RedactionRule[] = [
  {
    id: 'private-key',
    description: 'A PEM private key block (RSA, EC, DSA, OpenSSH, PGP), whole or cut off',
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,8000}?(?:-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|(?=\n\s*\n)|$)/g,
  },
  {
    id: 'anthropic-api-key',
    description: 'An Anthropic API key',
    pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g,
  },
  {
    id: 'openai-api-key',
    description: 'An OpenAI API key',
    pattern: /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g,
    minEntropy: 3.2,
  },
  {
    id: 'aws-access-key-id',
    description: 'An AWS access key id',
    pattern: /(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}/g,
  },
  {
    id: 'aws-secret-access-key',
    description: 'An AWS secret access key assigned next to its name',
    pattern: /aws.{0,24}?(?:secret|sk).{0,24}?['"`:= ]+([A-Za-z0-9/+=]{40})\b/gi,
    group: 1,
    minEntropy: 4,
  },
  {
    id: 'github-token',
    description: 'A GitHub personal, OAuth, user, server, or refresh token',
    pattern: new RegExp(`gh[pousr]_${tok(36)}`, 'g'),
  },
  {
    id: 'github-fine-grained-pat',
    description: 'A GitHub fine-grained personal access token',
    pattern: /github_pat_[A-Za-z0-9_]{60,100}/g,
  },
  {
    id: 'gitlab-token',
    description: 'A GitLab personal access token',
    pattern: /glpat-[A-Za-z0-9_-]{20}/g,
  },
  {
    id: 'slack-token',
    description: 'A Slack bot, user, app, or refresh token',
    pattern: /xox[abeoprs]-[A-Za-z0-9-]{10,72}/g,
  },
  {
    id: 'slack-webhook',
    description: 'A Slack incoming webhook URL',
    pattern: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]{20,}/g,
  },
  {
    id: 'stripe-key',
    description: 'A Stripe secret or restricted key',
    pattern: /[sr]k_(?:live|test)_[A-Za-z0-9]{20,99}/g,
  },
  {
    id: 'google-api-key',
    description: 'A Google API key',
    pattern: /AIza[0-9A-Za-z_-]{35}/g,
  },
  {
    id: 'npm-token',
    description: 'An npm access token',
    pattern: new RegExp(`npm_${tok(36)}`, 'g'),
  },
  {
    id: 'sendgrid-key',
    description: 'A SendGrid API key',
    pattern: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g,
  },
  {
    id: 'twilio-key',
    description: 'A Twilio API key',
    pattern: /SK[0-9a-f]{32}/g,
  },
  {
    id: 'jwt',
    description: 'A JSON Web Token',
    pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    id: 'azure-storage-key',
    description: 'An Azure storage account key in a connection string',
    pattern: /AccountKey=([A-Za-z0-9+/=]{60,})/g,
    group: 1,
  },
  {
    id: 'jury-forge-token',
    description: 'A Jury Forge setup token',
    pattern: /jfs_[A-Za-z0-9_-]{20,}/g,
  },
  {
    id: 'url-credentials',
    description: 'A password in a URL (`scheme://user:password@host`)',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"]+:([^\s@/'"]{3,})@/gi,
    group: 1,
  },
  {
    id: 'authorization-header',
    description: 'A bearer or basic credential in an Authorization header',
    pattern:
      /\bauthorization['"]?\s*[:=]\s*['"]?(?:bearer|basic|token)\s+([A-Za-z0-9._~+/=-]{16,})/gi,
    group: 1,
    minEntropy: 3,
  },
  {
    id: 'generic-secret',
    description: 'A high-entropy value assigned to a name that says it is a secret',
    pattern:
      /\b[\w.-]{0,30}(?:secret|token|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth[_-]?key)[\w.-]{0,20}['"]?\s*[:=]+>?\s*['"`]?([A-Za-z0-9_\-+/=.]{16,})['"`]?/gi,
    group: 1,
    minEntropy: 3.6,
  },
];

/** Values that look like a secret to the pattern and are not one: examples, placeholders, hashes of nothing. */
const PLACEHOLDER =
  /^(?:x+|\*+|\.{3,}|(.)\1+|your[_-]?.*|example.*|changeme.*|placeholder.*|dummy.*|test(?:ing)?[_-]?.*|<.*>|\$\{.*\}|\{\{.*\}\}|%\(.*\)s)$/i;

/** A reference to a value, not a value: `process.env.KEY`, `config.apiKey`, `os.environ`. */
const REFERENCE =
  /^(?:process\.env|os\.environ|env|config|settings|self|this|ctx|options|params|args)\b|^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

export function isPlaceholder(value: string): boolean {
  return (
    PLACEHOLDER.test(value) || REFERENCE.test(value) || /^[a-z]+(?:[_-][a-z]+){2,}$/.test(value)
  );
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}
