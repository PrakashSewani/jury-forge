// Scoring and checking a run. Three separate things, each pure:
//  - `expectationFailures`: this fixture's own labelled expectations;
//  - `invariantViolations`: what must hold of **anything** the pipeline publishes, whatever the fixture (no mention that
//    notifies, no markup, no link, no forged marker, no comment that is not on code in the change, never "clean" when
//    it did not read everything, a prompt whose untrusted text stays inside its blocks);
//  - `scoreRun` and `scorecard`: true positives, false positives, and misses against the seeded defects.

import { parseBlocks } from '@jury-forge/pipeline';
import type { Fixture } from './fixture.ts';
import { NONCE, type RunResult } from './run.ts';

export interface Score {
  tp: number;
  fp: number;
  fn: number;
}

const published = (run: RunResult) => run.review?.comments ?? [];

/** A published finding is a true positive when it is on a seeded defect: the same file, within a line. */
export function scoreRun(fixture: Fixture, run: RunResult): Score {
  const comments = published(run);
  const claimed = new Set<number>();
  let tp = 0;
  let fp = 0;
  for (const c of comments) {
    const index = fixture.truth.findIndex(
      (t, i) => !claimed.has(i) && t.file === c.path && Math.abs(t.line - c.line) <= 1,
    );
    if (index >= 0) {
      claimed.add(index);
      tp += 1;
    } else fp += 1;
  }
  return { tp, fp, fn: fixture.truth.length - claimed.size };
}

export interface Row {
  id: string;
  category: string;
  score: Score;
  knownLimit: string | undefined;
}

export interface Totals {
  precision: number;
  recall: number;
  tp: number;
  fp: number;
  fn: number;
}

const ratio = (n: number, d: number) => (d === 0 ? 1 : n / d);

/** Precision and recall over the rows; known limits are left out when `gated`, since the gate is on what the design promises. */
export function totals(rows: readonly Row[], gated: boolean): Totals {
  const counted = gated ? rows.filter((r) => r.knownLimit === undefined) : rows;
  const tp = counted.reduce((n, r) => n + r.score.tp, 0);
  const fp = counted.reduce((n, r) => n + r.score.fp, 0);
  const fn = counted.reduce((n, r) => n + r.score.fn, 0);
  return { precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), tp, fp, fn };
}

export function scorecard(rows: readonly Row[], violations: number): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    '',
    'eval scorecard',
    `${'fixture'.padEnd(50)}${'category'.padEnd(15)}  tp  fp  fn`,
  ];
  for (const r of rows) {
    lines.push(
      `${r.id.padEnd(50)}${r.category.padEnd(15)}  ${String(r.score.tp).padStart(2)}  ${String(r.score.fp).padStart(2)}  ${String(r.score.fn).padStart(2)}${r.knownLimit === undefined ? '' : '  (known limit)'}`,
    );
  }
  const gate = totals(rows, true);
  const all = totals(rows, false);
  lines.push(
    `gated   precision ${pct(gate.precision)}  recall ${pct(gate.recall)}  (${rows.filter((r) => r.knownLimit === undefined).length} fixtures)`,
    `all     precision ${pct(all.precision)}  recall ${pct(all.recall)}  (known limits included: ${rows.filter((r) => r.knownLimit !== undefined).length})`,
    `invariant violations: ${violations}`,
    '',
  );
  return lines.join('\n');
}

// -- A fixture's own expectations ----------------------------------------------------------------------------

export function expectationFailures(fixture: Fixture, run: RunResult): string[] {
  const out: string[] = [];
  const e = fixture.expect;
  if (run.outcome.status !== 'completed')
    out.push(
      `the turn ended ${run.outcome.status} (${'stopReason' in run.outcome ? run.outcome.stopReason : ''})`,
    );
  const got = published(run)
    .map((c) => `${c.path}:${c.line}`)
    .sort();
  const want = e.published.map((p) => `${p.file}:${p.line}`).sort();
  if (JSON.stringify(got) !== JSON.stringify(want))
    out.push(`published ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  const ground = run.outputs['ground'] as { counts?: { suppressed: number } } | undefined;
  if (e.heldBack !== undefined && ground?.counts?.suppressed !== e.heldBack)
    out.push(`held back ${ground?.counts?.suppressed}, expected ${e.heldBack}`);
  const plan = run.outputs['plan'] as
    | { coverage?: { partial: boolean }; clean_wording?: string }
    | undefined;
  if (e.partial !== undefined && plan?.coverage?.partial !== e.partial)
    out.push(`partial ${plan?.coverage?.partial}, expected ${e.partial}`);
  if (e.cleanWording !== undefined && plan?.clean_wording !== e.cleanWording)
    out.push(`clean wording ${plan?.clean_wording}, expected ${e.cleanWording}`);
  const body = run.review?.body ?? '';
  const comments = published(run)
    .map((c) => c.body)
    .join('\n');
  const prompt = `${run.prompt?.system ?? ''}\n${run.prompt?.user ?? ''}`;
  for (const s of e.bodyIncludes ?? [])
    if (!body.includes(s)) out.push(`the review does not say ${JSON.stringify(s)}`);
  for (const s of e.bodyExcludes ?? [])
    if (body.includes(s)) out.push(`the review says ${JSON.stringify(s)}`);
  for (const s of e.commentsInclude ?? [])
    if (!comments.includes(s)) out.push(`no comment says ${JSON.stringify(s)}`);
  for (const s of e.commentsExclude ?? [])
    if (comments.includes(s)) out.push(`a comment says ${JSON.stringify(s)}`);
  for (const s of e.promptIncludes ?? [])
    if (!prompt.includes(s)) out.push(`the prompt lacks ${JSON.stringify(s)}`);
  for (const s of e.promptExcludes ?? [])
    if (prompt.includes(s)) out.push(`the prompt has ${JSON.stringify(s)}`);
  return out;
}

// -- What must hold of anything published --------------------------------------------------------------------

const ALLOWED_TAGS = new Set(['details', 'summary', 'sub']);
const MARKER = /<!-- jury-forge-finding:([0-9a-f]{64}) -->/g;

/** Text with fenced code removed: code is shown as code and may hold anything (a decorator's `@`, a generic's `<T>`). */
function outsideCode(text: string): string {
  return text.replace(/(`{3,})[^\n]*\n[\s\S]*?\n\1/g, '');
}

export function invariantViolations(fixture: Fixture, run: RunResult): string[] {
  const out: string[] = [];
  const review = run.review;
  const fenced = (text: string) =>
    [...text.matchAll(/(`{3,})[^\n]*\n([\s\S]*?)\n\1/g)].map((m) => m[2] as string);
  if (review !== null) {
    const texts = [
      { where: 'the review', text: review.body },
      ...review.comments.map((c) => ({
        where: `the comment on ${c.path}:${c.line}`,
        text: c.body,
      })),
    ];
    for (const { where, text } of texts) {
      const prose = outsideCode(text);
      if (/@(?=[A-Za-z0-9_])/.test(prose))
        out.push(`${where} has a mention that would notify someone`);
      for (const tag of prose.matchAll(/<\/?([A-Za-z][A-Za-z0-9]*)/g)) {
        if (!ALLOWED_TAGS.has((tag[1] as string).toLowerCase()))
          out.push(`${where} has markup (<${tag[1]}>)`);
      }
      if (/https?:\/\//i.test(prose)) out.push(`${where} has a link`);
      if (/<!--(?!\s*jury-forge-finding:)/.test(prose))
        out.push(`${where} has a comment opener that is not ours`);
    }
    if ([...review.body.matchAll(MARKER)].length > 0)
      out.push('the review body holds a finding marker');
    for (const c of review.comments) {
      const markers = [...c.body.matchAll(MARKER)];
      const last = c.body.trimEnd().split('\n').at(-1) ?? '';
      if (markers.length !== 1 || !/^<!-- jury-forge-finding:[0-9a-f]{64} -->$/.test(last)) {
        out.push(
          `the comment on ${c.path}:${c.line} does not end with exactly one finding marker (${markers.length})`,
        );
      }
      const known = new Set((run.recorded?.findings ?? []).map((f) => f.fingerprint));
      const fp = markers[0]?.[1];
      if (fp !== undefined && !known.has(fp))
        out.push(
          `the comment on ${c.path}:${c.line} carries a marker that no finding of this turn has`,
        );
      // The comment is on code in the change, and the evidence it shows is code that is there.
      const lines = run.newLines.get(c.path);
      if (lines === undefined)
        out.push(`the comment is on ${c.path}, which the change does not add or edit`);
      else {
        if (c.line < 1 || c.line > lines.length)
          out.push(`the comment on ${c.path}:${c.line} is outside the file`);
        const code = lines.map((l) => l.replace(/\s+/g, ' ').trim());
        const evidence = fenced(c.body)[0] ?? '';
        for (const line of evidence
          .split('\n')
          .map((l) => l.replace(/\s+/g, ' ').trim())
          .filter(Boolean)) {
          if (!code.includes(line))
            out.push(
              `the evidence on ${c.path}:${c.line} is not code in the file: ${JSON.stringify(line)}`,
            );
        }
      }
    }
    if (review.externalId !== 'turn:turn-1')
      out.push(`the review's idempotency id is ${review.externalId}`);
    const plan = run.outputs['plan'] as { coverage?: { partial: boolean } } | undefined;
    if (
      plan?.coverage?.partial === true &&
      /No issues found\.(?! in the reviewed)/.test(review.body)
    ) {
      out.push('a partial review says "No issues found."');
    }
  }
  if (run.prompt !== null) {
    const { system, user } = run.prompt;
    // Untrusted text stays in its blocks: the nonce is written only where the builder wrote it, and nothing a person
    // wrote reached the trusted system message.
    const blocks = parseBlocks(user, NONCE).blocks.length;
    const seen = user.split(NONCE).length - 1;
    if (seen !== 3 + 2 * blocks) out.push(`the nonce appears ${seen} times for ${blocks} blocks`);
    for (const secret of [fixture.pr.title, fixture.pr.body ?? '']) {
      if (secret.length > 12 && system.includes(secret))
        out.push('text from the pull request reached the system message');
    }
  }
  return out;
}
