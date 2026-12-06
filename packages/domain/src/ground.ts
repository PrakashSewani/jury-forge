// Grounding: code checks each proposed finding against the commit (ai-pipeline.md §2 `ground`, §8; WP 1-33).
// A juror proposes; this decides what stands. It does not judge whether a claim is right (that is the
// verifier, v1); it checks only what code can: that the finding is about code the review was shown, at a
// line the diff shows, with evidence that really occurs there, in words the model could not have invented
// into a pull request's text. What fails is dropped with a reason, and nothing is posted on a model's word.

import { type Hunk, newSideHunks } from './diff-lines.ts';
import { anchorHash, fingerprint, normaliseLine, normalisePath } from './fingerprint.ts';

export type GroundDrop =
  | 'file_not_reviewed'
  | 'line_not_in_diff'
  | 'evidence_too_short'
  | 'evidence_not_found'
  | 'forbidden_content';

/** The shortest evidence that can anchor a finding: shorter text (a brace, an `i`) occurs everywhere. */
export const MIN_EVIDENCE_CHARS = 6;
/** Lines of context taken each side of the anchored lines for the anchor hash (ADR-0024 section 4). */
export const ANCHOR_CONTEXT_LINES = 2;
/** A replacement suggestion is at most this many lines. */
export const MAX_SUGGESTION_LINES = 60;

/** What a juror proposed (the part grounding reads). */
export interface Proposed {
  index: number;
  file: string;
  line: number;
  startLine?: number | undefined;
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  suggestion?: { description: string; patch: string } | undefined;
}

export interface Grounded {
  index: number;
  fingerprint: string;
  anchorHash: string;
  path: string;
  line: number;
  startLine: number | null;
  severity: Proposed['severity'];
  category: string;
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  suggestion: { description: string; patch: string } | null;
  /** The line the model named, when the evidence was found elsewhere and the finding was moved. */
  relocatedFrom: number | null;
  /** The model's range crossed a hunk or left the diff and was cut to one line. */
  rangeTrimmed: boolean;
  /** A suggestion was dropped (it did not apply cleanly, or it was not a usable block); the finding stands. */
  suggestionDropped: boolean;
}

export type GroundResult = { ok: true; finding: Grounded } | { ok: false; reason: GroundDrop };

/** A file's patch, ready to ground against. */
export interface GroundFile {
  hunks: Hunk[];
}
export const groundFileOf = (patch: string): GroundFile => ({ hunks: newSideHunks(patch) });

const FORBIDDEN = [
  /https?:\/\//i,
  /(^|[\s(])www\./i,
  /javascript:/i,
  /!\[[^\]]*\]\(/,
  /\[[^\]]+\]\([^)]*\)/,
  /<\s*\/?\s*(?:script|iframe|img|a|style|svg|object|embed|link|meta|form|input|button|video|audio|source|base)\b/i,
];

/** Links, images, and HTML are not allowed in what a reviewer writes (the system prompt says so; this enforces it). */
export function hasForbiddenContent(text: string): boolean {
  return FORBIDDEN.some((re) => re.test(text));
}

interface Occurrence {
  hunk: Hunk;
  first: number;
  last: number;
}

/** Where the (normalised) evidence occurs in one hunk's new-side lines: the first and last line index of each. */
function occurrences(hunk: Hunk, evidence: string): Occurrence[] {
  const texts = hunk.lines.map((l) => normaliseLine(l.text));
  const joined = texts.join(' ');
  // The start offset of each line in `joined`.
  const starts: number[] = [];
  let at = 0;
  for (const text of texts) {
    starts.push(at);
    at += text.length + 1;
  }
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const found: Occurrence[] = [];
  for (
    let from = joined.indexOf(evidence);
    from !== -1;
    from = joined.indexOf(evidence, from + 1)
  ) {
    found.push({ hunk, first: lineAt(from), last: lineAt(from + evidence.length - 1) });
    if (found.length >= 50) break;
  }
  return found;
}

export function groundFinding(
  proposed: Proposed,
  files: ReadonlyMap<string, GroundFile>,
  repositoryId: string,
): GroundResult {
  const drop = (reason: GroundDrop): GroundResult => ({ ok: false, reason });
  if (hasForbiddenContent(proposed.title) || hasForbiddenContent(proposed.body)) {
    return drop('forbidden_content');
  }
  const path = normalisePath(proposed.file);
  const file = files.get(path) ?? files.get(proposed.file);
  if (file === undefined) return drop('file_not_reviewed');
  const evidence = normaliseLine(proposed.evidence);
  if (evidence.length < MIN_EVIDENCE_CHARS) return drop('evidence_too_short');

  const inDiff = file.hunks.some((h) => h.lines.some((l) => l.n === proposed.line));
  const all = file.hunks.flatMap((h) => occurrences(h, evidence));
  if (all.length === 0) return drop(inDiff ? 'evidence_not_found' : 'line_not_in_diff');

  // Prefer an occurrence that covers the line the model named; else the one nearest to it.
  const span = (o: Occurrence) => ({
    from: o.hunk.lines[o.first]?.n ?? 0,
    to: o.hunk.lines[o.last]?.n ?? 0,
  });
  const covers = all.filter((o) => span(o).from <= proposed.line && proposed.line <= span(o).to);
  const distance = (o: Occurrence) =>
    Math.min(Math.abs(span(o).from - proposed.line), Math.abs(span(o).to - proposed.line));
  const chosen =
    covers[0] ??
    [...all].sort((a, b) => distance(a) - distance(b) || span(a).from - span(b).from)[0];
  if (chosen === undefined) return drop('evidence_not_found');

  const { from, to } = span(chosen);
  const relocated = !(from <= proposed.line && proposed.line <= to);
  // The comment goes on the last line of the evidence, in one hunk; a range is kept only when it fits.
  const line = relocated ? to : proposed.line;
  let startLine: number | null = null;
  let rangeTrimmed = false;
  if (proposed.startLine !== undefined && !relocated) {
    const inHunk =
      chosen.hunk.lines.some((l) => l.n === proposed.startLine) && proposed.startLine < line;
    if (inHunk) startLine = proposed.startLine;
    else rangeTrimmed = true;
  } else if (relocated && from < to) {
    startLine = from;
  }

  // The anchor: the lines the finding is about, with two lines of context each side, in their hunk.
  const lines = chosen.hunk.lines;
  const firstIndex = lines.findIndex((l) => l.n === (startLine ?? line));
  const lastIndex = lines.findIndex((l) => l.n === line);
  const lo = Math.max(0, firstIndex - ANCHOR_CONTEXT_LINES);
  const hi = Math.min(lines.length - 1, lastIndex + ANCHOR_CONTEXT_LINES);
  const anchored = lines.slice(lo, hi + 1).map((l) => l.text);
  const anchor = anchorHash(anchored);

  let suggestion = proposed.suggestion ?? null;
  let suggestionDropped = false;
  if (suggestion !== null && !suggestionApplies(suggestion.patch, file)) {
    suggestion = null;
    suggestionDropped = true;
  }
  if (suggestion !== null && hasForbiddenContent(suggestion.description)) {
    suggestion = null;
    suggestionDropped = true;
  }

  return {
    ok: true,
    finding: {
      index: proposed.index,
      fingerprint: fingerprint({
        repositoryId,
        category: proposed.category,
        path,
        anchorHash: anchor,
      }),
      anchorHash: anchor,
      path,
      line,
      startLine,
      severity: proposed.severity,
      category: proposed.category,
      title: proposed.title,
      body: proposed.body,
      evidence: proposed.evidence,
      confidence: proposed.confidence,
      suggestion,
      relocatedFrom: relocated ? proposed.line : null,
      rangeTrimmed,
      suggestionDropped,
    },
  };
}

/**
 * Whether a suggested fix is usable: a replacement block (no hunk header) of a sane size with no code fence
 * to break out of GitHub's suggestion block, or a unified diff whose removed and context lines match the
 * new file's lines the diff shows (a dry run, in memory). One that cannot be checked is not used.
 */
export function suggestionApplies(patch: string, file: GroundFile): boolean {
  if (patch.trim() === '' || patch.includes('```')) return false;
  const lines = patch.split('\n');
  if (!lines.some((l) => l.startsWith('@@'))) {
    return lines.length <= MAX_SUGGESTION_LINES && lines.every((l) => l.length <= 500);
  }
  // A unified diff: each hunk's old side must equal the new file's lines at its stated start.
  const known = new Map(
    file.hunks.flatMap((h) => h.lines.map((l) => [l.n, normaliseLine(l.text)] as const)),
  );
  let at: number | null = null;
  let checked = 0;
  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (header !== null) {
      at = Number(header[1]);
      continue;
    }
    if (at === null) continue;
    if (line.startsWith('+') || line.startsWith('\\')) continue;
    if (line.startsWith('-') || line.startsWith(' ')) {
      if (known.get(at) !== normaliseLine(line.slice(1))) return false;
      checked += 1;
      at += 1;
    }
  }
  return checked > 0;
}

// -- Several findings --------------------------------------------------------------------------------

const RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/**
 * One finding for each fingerprint: the most severe, then the most confident, then the earliest. The others
 * are listed as merged into it. (Overlapping ranges of one category are the chair's, in v1.)
 */
export function mergeByFingerprint(findings: readonly Grounded[]): {
  kept: Grounded[];
  merged: { kept: number; dropped: number }[];
} {
  const order = [...findings].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] || b.confidence - a.confidence || a.index - b.index,
  );
  const byFingerprint = new Map<string, Grounded>();
  const merged: { kept: number; dropped: number }[] = [];
  for (const finding of order) {
    const first = byFingerprint.get(finding.fingerprint);
    if (first === undefined) byFingerprint.set(finding.fingerprint, finding);
    else merged.push({ kept: first.index, dropped: finding.index });
  }
  return {
    kept: [...byFingerprint.values()].sort((a, b) => a.index - b.index),
    merged: merged.sort((a, b) => a.dropped - b.dropped),
  };
}
