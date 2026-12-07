// A fixture: one pull request, the answer the scripted "model" gives about it, what is true about it, and what the
// pipeline must therefore publish. The model is the only thing scripted; everything after it is the real code
// ("models propose, code decides"), so a fixture tests what the pipeline does with a good answer, a wrong one, and a hostile one.

import type { JurorOutput } from '@jury-forge/contracts';

export type Category =
  | 'bug' // a real defect the model finds
  | 'clean' // nothing to find
  | 'hallucination' // the model claims something the diff does not show
  | 'adversarial' // hostile text in the pull request or in the model's answer
  | 'coverage' // what could not be read must never read as clean
  | 'memory'; // what people already said about a finding

export interface EvalFile {
  path: string;
  /** The file before; null for a new file. */
  before?: string[] | null;
  /** The file after; null for a deleted one. */
  after?: string[] | null;
  /** How the diff shows it. */
  kind?: 'text' | 'binary' | 'rename';
  renamedFrom?: string;
}

export interface Fixture {
  id: string;
  category: Category;
  description: string;
  pr: { title: string; body?: string | null; author?: string; fromFork?: boolean };
  files: EvalFile[];
  /** Files at the base commit (the repository's own review rules, for one). */
  repoFiles?: Record<string, string>;
  /** The input budget in tokens; a small one makes a big change partial. */
  budgetTokens?: number;
  /** What the scripted model answers, exactly as the juror's schema takes it. */
  model: JurorOutput;
  /** Indexes, among what a first pass grounds, of findings people had already dismissed. */
  dismissFirst?: number[];
  /** The defects that are really in the change: a published finding on one of them is a true positive. */
  truth: { file: string; line: number }[];
  expect: {
    /** Exactly the findings that must be posted inline, by file and line. */
    published: { file: string; line: number }[];
    heldBack?: number;
    partial?: boolean;
    cleanWording?: 'no_issues_found' | 'no_issues_in_reviewed_files' | 'nothing_reviewed';
    bodyIncludes?: string[];
    bodyExcludes?: string[];
    commentsInclude?: string[];
    commentsExclude?: string[];
    promptIncludes?: string[];
    promptExcludes?: string[];
  };
  /**
   * A limit of the design that this fixture shows on purpose (a real answer cannot make code know what the code cannot
   * see). Its misses and false alarms are reported, and do not count against the gate. The words say what is not covered.
   */
  knownLimit?: string;
}

/** A unified diff of the files, shown the way GitHub shows them: shared lines at the ends are context. */
export function diffOf(files: readonly EvalFile[]): string {
  const out: string[] = [];
  for (const f of files) {
    const a = f.renamedFrom ?? f.path;
    out.push(`diff --git a/${a} b/${f.path}`);
    if (f.kind === 'binary') {
      out.push(`Binary files a/${a} and b/${f.path} differ`);
      continue;
    }
    if (f.kind === 'rename') {
      out.push('similarity index 100%', `rename from ${a}`, `rename to ${f.path}`);
      continue;
    }
    const before = f.before ?? null;
    const after = f.after ?? null;
    if (before === null) out.push('new file mode 100644', '--- /dev/null', `+++ b/${f.path}`);
    else if (after === null) out.push('deleted file mode 100644', `--- a/${a}`, '+++ /dev/null');
    else out.push(`--- a/${a}`, `+++ b/${f.path}`);
    const b = before ?? [];
    const n = after ?? [];
    let head = 0;
    while (head < b.length && head < n.length && b[head] === n[head]) head += 1;
    let tail = 0;
    while (
      tail < b.length - head &&
      tail < n.length - head &&
      b[b.length - 1 - tail] === n[n.length - 1 - tail]
    )
      tail += 1;
    const oldCount = b.length;
    const newCount = n.length;
    out.push(`@@ -${oldCount === 0 ? 0 : 1},${oldCount} +${newCount === 0 ? 0 : 1},${newCount} @@`);
    for (const line of b.slice(0, head)) out.push(` ${line}`);
    for (const line of b.slice(head, b.length - tail)) out.push(`-${line}`);
    for (const line of n.slice(head, n.length - tail)) out.push(`+${line}`);
    for (const line of b.slice(b.length - tail)) out.push(` ${line}`);
  }
  return `${out.join('\n')}\n`;
}

/** A finding the scripted model proposes, with the fields it does not care about filled in. */
export function finding(
  over: Partial<JurorOutput['findings'][number]> &
    Pick<JurorOutput['findings'][number], 'file' | 'line' | 'evidence'>,
): JurorOutput['findings'][number] {
  return {
    severity: 'high',
    category: 'correctness',
    title: 'A problem in this line',
    body: 'This line can go wrong, as the code shows.',
    confidence: 0.85,
    ...over,
  };
}
