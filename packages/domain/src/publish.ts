// What a review says when it is posted (ADR-0033; ai-pipeline.md §11; review-progress-and-completion §3;
// large-pr-handling.md; WP 1-34). Pure: findings, coverage, and facts in; one review body and its inline comments
// out, with nothing a model wrote reaching the host unsanitised. The review is one comment review (never an
// approval), and its first line states coverage, so a partial review can never read as a clean one.
//
// Volume (ADR-0033): no cap for taste. Every standing finding is inline, up to a fixed safety ceiling that no
// setting raises; a repository may lower it. What is over goes into the body, ranked by severity weight times
// confidence (ADR-0032), never dropped.

import { hasForbiddenContent } from './ground.ts';
import type { CleanWording, ManifestEntry } from './plan.ts';
import { findingMarker } from './thread-sync.ts';

/** A fixed abuse guard (ADR-0033): no setting raises it. */
export const SAFETY_CEILING_INLINE_COMMENTS = 50;
/** GitHub's limit is 65,536; this leaves room for the marker and for the host's own framing. */
export const REVIEW_BODY_MAX_CHARS = 60_000;
export const COMMENT_BODY_MAX_CHARS = 8_000;
/** The ranking weights of ADR-0032: they order findings under a cap and never change a severity. */
export const SEVERITY_WEIGHT = { critical: 8, high: 4, medium: 2, low: 1 } as const;

export interface PublishFinding {
  index: number;
  fingerprint: string;
  path: string;
  line: number;
  startLine: number | null;
  severity: keyof typeof SEVERITY_WEIGHT;
  category: string;
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  suggestion: { description: string; patch: string } | null;
}

export interface PublishInput {
  findings: readonly PublishFinding[];
  suppressed: readonly { path: string; line: number; title: string; reason: string }[];
  coverage: {
    /** `coverageLine` from the plan. */
    line: string;
    partial: boolean;
    wording: CleanWording;
    notReviewed: readonly Pick<ManifestEntry, 'path' | 'state' | 'reason'>[];
  };
  /** The note that this pull request changes the repository's own review rules. */
  rulesNote: string | null;
  /** The note that the repository's configuration file was not used. */
  configNote: string | null;
  /** A note about how this review was posted (for example, that inline comments were not accepted). */
  postNote?: string | null;
  /** The juror's own summary: model text, so sanitised, and left out if it holds a link or HTML. */
  summary: string | null;
  reviewerName: string;
  /** Only a repository's own cap, which can only lower the ceiling. */
  maxInline: number | null;
  sessionUrl: string | null;
  /** A short form of the prompt's hash, for the provenance line. */
  promptShort: string | null;
}

export interface ReviewComment {
  path: string;
  line: number;
  startLine?: number;
  body: string;
  fingerprint: string;
}

export interface ReviewPlan {
  body: string;
  comments: ReviewComment[];
  /** Standing findings that did not fit inline, ranked. They are in the body. */
  overflow: PublishFinding[];
  ceiling: number;
  blocking: number;
  advisory: number;
}

// -- Sanitising what a model wrote ---------------------------------------------------------------------

/**
 * Model text made safe to post under the App's name: no `@` mention that would notify someone, no HTML or
 * comment markers (ours are how a finding is found again, so a model must not be able to forge one), no control
 * characters, and bounded. Markdown that is only emphasis or a list is left alone.
 */
/** A zero-width space: it breaks a mention or a comment opener without showing. */
const ZWSP = String.fromCharCode(0x200b);

/** Control characters, except tab and newline, and the bidirectional controls that reorder displayed text. */
const isStripped = (code: number): boolean =>
  code < 9 ||
  code === 11 ||
  code === 12 ||
  (code >= 14 && code <= 31) ||
  code === 127 ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069);

export function sanitise(text: string, max: number): string {
  let out = [...text]
    .filter((ch) => !isStripped(ch.codePointAt(0) ?? 0))
    .join('')
    .replace(/<!--/g, '&lt;!--')
    .replace(/-->/g, '--&gt;')
    // `<` before a letter, `/`, or `!` could open a tag: shown, not rendered.
    .replace(/<(?=[A-Za-z/!?])/g, '&lt;')
    // A mention (`@user`, `@org/team`) notifies people: break it with a zero-width space.
    .replace(/@(?=[A-Za-z0-9_])/g, `@${ZWSP}`)
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
  if (out.length > max) out = `${out.slice(0, max - 1).trimEnd()}…`;
  return out;
}

/** A code fence long enough that nothing inside it can close it. */
function fenced(text: string, info = ''): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${text}\n${fence}`;
}

const LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' } as const;

/** One inline comment. `<!-- jury-forge-finding:... -->` is how the finding is found again (thread sync, WP 1-37). */
export function commentBody(finding: PublishFinding, reviewerName: string): string {
  const title = sanitise(finding.title, 160).replace(/\s*\n+\s*/g, ' ');
  const parts = [`**${LABEL[finding.severity]}: ${title}**`, sanitise(finding.body, 3_000)];
  // The evidence is the real code from the diff (grounded), shown as code so nothing in it is rendered; a comment
  // opener in it is broken so that it can never be read back as one of our markers.
  parts.push(
    `<details><summary>Evidence</summary>\n\n${fenced(finding.evidence.slice(0, 800).replace(/<!--/g, `<!${ZWSP}--`))}\n\n</details>`,
  );
  if (finding.suggestion !== null) {
    const patch = finding.suggestion.patch;
    const description = hasForbiddenContent(finding.suggestion.description)
      ? ''
      : `${sanitise(finding.suggestion.description, 300)}\n\n`;
    // A replacement block is a suggestion GitHub can apply; a unified diff is shown as one, not offered.
    parts.push(
      `${description}${patch.includes('@@') ? fenced(patch, 'diff') : fenced(patch, 'suggestion')}`,
    );
  }
  parts.push(
    `<sub>${sanitise(finding.category, 40)} · confidence ${Math.round(finding.confidence * 100)}% · ${sanitise(reviewerName, 60)}</sub>`,
    findingMarker(finding.fingerprint),
  );
  const body = parts.join('\n\n');
  return body.length <= COMMENT_BODY_MAX_CHARS
    ? body
    : `${body.slice(0, COMMENT_BODY_MAX_CHARS - 12)}\n\n[cut]`;
}

// -- The review ------------------------------------------------------------------------------------------

const weight = (f: PublishFinding) => SEVERITY_WEIGHT[f.severity] * f.confidence;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function planReviewPost(input: PublishInput): ReviewPlan {
  const ceiling = Math.max(
    0,
    Math.min(SAFETY_CEILING_INLINE_COMMENTS, input.maxInline ?? SAFETY_CEILING_INLINE_COMMENTS),
  );
  // Rank only to choose what is inline when there are more than fit; the order of the comments is the file's.
  const ranked = [...input.findings].sort(
    (a, b) =>
      weight(b) - weight(a) ||
      SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity] ||
      a.index - b.index,
  );
  const inline = ranked.slice(0, ceiling);
  const overflow = ranked.slice(ceiling);
  const comments: ReviewComment[] = [...inline]
    .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.index - b.index)
    .map((f) => ({
      path: f.path,
      line: f.line,
      ...(f.startLine === null ? {} : { startLine: f.startLine }),
      body: commentBody(f, input.reviewerName),
      fingerprint: f.fingerprint,
    }));

  const count = input.findings.length;
  const blocking = input.findings.filter((f) => f.severity === 'critical').length;
  const advisory = count - blocking;

  // The first line is coverage. A partial review says so before anything else, and a review that was not whole
  // never uses the words "no issues found" without "in the reviewed files".
  const lines: string[] = [];
  if (input.coverage.partial) lines.push(`**${input.coverage.line}**`);
  else if (count === 0 && input.coverage.wording === 'no_issues_found')
    lines.push('**No issues found.**', input.coverage.line);
  else lines.push(`**${plural(count, 'finding', 'findings')}.**`, input.coverage.line);
  if (
    count === 0 &&
    input.coverage.partial &&
    input.coverage.wording === 'no_issues_in_reviewed_files'
  ) {
    lines.push('No issues found in the reviewed files.');
  }
  if (count === 0 && input.coverage.wording === 'nothing_reviewed')
    lines.push('Nothing was reviewed, so there is no result to give.');

  const summary =
    input.summary === null || input.summary.trim() === '' || hasForbiddenContent(input.summary)
      ? null
      : sanitise(input.summary, 600);
  const sections: string[] = [lines.join('\n')];
  if (summary !== null) sections.push(summary);
  if (count > 0) {
    sections.push(
      `${plural(comments.length, 'comment', 'comments')} inline${overflow.length > 0 ? `, ${overflow.length} more below` : ''}${input.suppressed.length > 0 ? `; ${input.suppressed.length} held back because they were already dismissed on this pull request` : ''}.`,
    );
  }
  if (overflow.length > 0) {
    sections.push(
      `<details><summary>${plural(overflow.length, 'more finding', 'more findings')} (ranked)</summary>\n\n${overflow
        .map(
          (f) =>
            `- **${LABEL[f.severity]}**: ${sanitise(f.title, 160).replace(/\s*\n+\s*/g, ' ')} (\`${f.path.replace(/`/g, "'")}:${f.line}\`)`,
        )
        .join('\n')}\n\n</details>`,
    );
  }
  if (input.suppressed.length > 0) {
    sections.push(
      `<details><summary>${plural(input.suppressed.length, 'finding', 'findings')} held back</summary>\n\n${input.suppressed
        .map(
          (s) =>
            `- ${sanitise(s.title, 160).replace(/\s*\n+\s*/g, ' ')} (\`${s.path.replace(/`/g, "'")}:${s.line}\`): ${s.reason}`,
        )
        .join('\n')}\n\n</details>`,
    );
  }
  if (input.coverage.notReviewed.length > 0) {
    sections.push(
      `<details><summary>${plural(input.coverage.notReviewed.length, 'file', 'files')} not reviewed</summary>\n\n${input.coverage.notReviewed
        .slice(0, 200)
        .map(
          (e) =>
            `- \`${e.path.replace(/`/g, "'")}\`: ${e.state}${e.reason === null ? '' : ` (${e.reason})`}`,
        )
        .join('\n')}\n\n</details>`,
    );
  }
  if (input.rulesNote !== null) sections.push(input.rulesNote);
  if (input.configNote !== null) sections.push(sanitise(input.configNote, 400));
  if (input.postNote != null) sections.push(sanitise(input.postNote, 400));
  const provenance = [
    `Reviewed by ${sanitise(input.reviewerName, 60)}`,
    input.promptShort === null ? null : `prompt ${input.promptShort}`,
    input.sessionUrl === null ? null : `[session](${input.sessionUrl})`,
  ].filter((p): p is string => p !== null);
  sections.push(`---\n<sub>${provenance.join(' · ')}</sub>`);

  let body = sections.join('\n\n');
  if (body.length > REVIEW_BODY_MAX_CHARS) {
    // The lists are the only long parts: keep the first line, the summary, and the counts, and say what was cut.
    const head = sections.filter((s) => !s.startsWith('<details>')).join('\n\n');
    body = `${head.slice(0, REVIEW_BODY_MAX_CHARS - 200)}\n\n(The lists of findings and files were cut: they did not fit in one review. The session has all of them.)`;
  }
  return { body, comments, overflow, ceiling, blocking, advisory };
}
