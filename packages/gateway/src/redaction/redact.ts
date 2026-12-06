// Secret redaction (security.md T-02; WP 1-22): replaces what looks like a credential with a
// placeholder that names the rule, and counts what it replaced, so a review can say what was
// withheld without repeating it. Text only, no I/O. A secret already inside a placeholder is not
// matched again, and the output is stable: redacting redacted text changes nothing.

import { isPlaceholder, REDACTION_RULES, type RedactionRule, shannonEntropy } from './rules.ts';

export interface RedactionResult {
  text: string;
  /** How many secrets each rule replaced, by rule id; only rules that fired are present. */
  counts: Record<string, number>;
  total: number;
}

export function placeholderFor(ruleId: string): string {
  return `[REDACTED:${ruleId}]`;
}

const PLACEHOLDER_TEXT = /\[REDACTED:[a-z0-9-]+\]/g;

export function redactSecrets(
  text: string,
  rules: readonly RedactionRule[] = REDACTION_RULES,
): RedactionResult {
  const counts: Record<string, number> = {};
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string;
      const secret = rule.group === undefined ? match : (args[rule.group] as string | undefined);
      if (secret === undefined || secret === '') return match;
      // Already withheld, a placeholder value, or too ordinary to be a secret: leave it.
      if (secret.includes('[REDACTED:')) return match;
      if (rule.minEntropy !== undefined) {
        if (isPlaceholder(secret) || shannonEntropy(secret) < rule.minEntropy) return match;
      }
      counts[rule.id] = (counts[rule.id] ?? 0) + 1;
      const placeholder = placeholderFor(rule.id);
      if (rule.group === undefined) return placeholder;
      // Keep the rest of the match (the name, the quotes) and replace only the secret.
      const at = match.lastIndexOf(secret);
      return `${match.slice(0, at)}${placeholder}${match.slice(at + secret.length)}`;
    });
  }
  return { text: out, counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

/** Adds one result's counts into another's, for a call that redacts several pieces of text. */
export function mergeCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [rule, count] of Object.entries(from)) into[rule] = (into[rule] ?? 0) + count;
}

export function countPlaceholders(text: string): number {
  return (text.match(PLACEHOLDER_TEXT) ?? []).length;
}
