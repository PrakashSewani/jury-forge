// Finding identity (ADR-0024 section 4; WP 1-33). Code assigns it, never the model:
//
//   fingerprint = sha256(repository, category, normalised path, anchor hash)
//   anchor hash = sha256(whitespace-normalised text of the anchored lines, plus two lines of context each side)
//
// The line number is not in it, so a finding survives lines moving; whitespace is not in it, so it
// survives reformatting. A change to the anchored code, the category, the file, or the repository is a
// different finding.

import { createHash } from 'node:crypto';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A line with every run of whitespace collapsed to one space and the ends trimmed. */
export const normaliseLine = (line: string): string => line.replace(/\s+/g, ' ').trim();

/** The path as one spelling: no `./`, no doubled or trailing slash, composed Unicode. */
export function normalisePath(path: string): string {
  return path
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

/** The hash of the anchored lines' text: each line normalised, blank lines dropped, joined by newlines. */
export function anchorHash(lines: readonly string[]): string {
  return sha256(
    lines
      .map(normaliseLine)
      .filter((line) => line !== '')
      .join('\n'),
  );
}

export function fingerprint(input: {
  repositoryId: string;
  category: string;
  path: string;
  anchorHash: string;
}): string {
  // JSON encodes the four parts unambiguously (a quote or a control character in one is escaped), so two
  // different tuples can never give one string, whatever the parts contain.
  return sha256(
    JSON.stringify([
      input.repositoryId,
      input.category,
      normalisePath(input.path),
      input.anchorHash,
    ]),
  );
}
