// Repository instruction files (ADR-0027, the S11 set; WP 1-29): which files a review reads as
// instructions, from where, how much of them, and how a pull request that edits them is told. Pure.
//
// The rules that matter: the files come from the **base** commit, so a pull request cannot rewrite the
// rules it is reviewed by; each file is capped and a cut is recorded, never silent; they are instructions
// context only, never evidence; and nothing else in the repository is read as an instruction.

/** Each file is read up to this many bytes (ADR-0027: about 8 KB, the Q-032 default). */
export const INSTRUCTION_FILE_CAP_BYTES = 8 * 1024;
/** All instruction files together, so a repository of many files cannot crowd out the diff. */
export const INSTRUCTION_TOTAL_CAP_BYTES = 32 * 1024;
/** Path-specific files read for one review. */
export const MAX_PATH_SPECIFIC_FILES = 20;
/** A file larger than this is not read at all (it is recorded as skipped). */
export const INSTRUCTION_READ_LIMIT_BYTES = 64 * 1024;

/** The fixed files, in the order they are given to the reviewer. */
export const ROOT_INSTRUCTION_PATHS = [
  'AGENTS.md',
  'CONTRIBUTING.md',
  'REVIEW.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md',
] as const;
export const PATH_INSTRUCTIONS_DIR = '.github/instructions';
/** Repository configuration is read from the base commit too, from the first of these that exists. */
export const CONFIG_PATHS = ['.jury-forge.yml', '.github/jury-forge.yml'] as const;

export const isPathSpecificInstruction = (path: string): boolean =>
  path.startsWith(`${PATH_INSTRUCTIONS_DIR}/`) && path.endsWith('.instructions.md');

export const isInstructionPath = (path: string): boolean =>
  (ROOT_INSTRUCTION_PATHS as readonly string[]).includes(path) || isPathSpecificInstruction(path);

export const isConfigPath = (path: string): boolean =>
  (CONFIG_PATHS as readonly string[]).includes(path);

/** Roughly four characters a token, as the gateway estimates. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export type InstructionSkip =
  | 'too_large'
  | 'not_text'
  | 'over_total_budget'
  | 'too_many_files'
  | 'empty';

export interface InstructionInput {
  path: string;
  content: string;
}

export interface InstructionUsed {
  path: string;
  /** The globs a path-specific file applies to; null for a root file (applies everywhere). */
  applyTo: string[] | null;
  /** The text given to the reviewer (the part after any front matter, cut to the cap). */
  content: string;
  bytes: number;
  tokens: number;
  /** The file was longer than the cap and was cut. */
  truncated: boolean;
}

/** `applyTo` globs and the body of a path-specific instruction file's front matter. */
export function parseApplyTo(text: string): { applyTo: string[] | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) return { applyTo: null, body: text };
  const body = text.slice(match[0].length);
  const line = /^applyTo:\s*(.*)$/m.exec(match[1] ?? '');
  if (line === null) return { applyTo: null, body };
  const raw = (line[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
  const globs = raw
    .split(',')
    .map((g) => g.trim())
    .filter((g) => g !== '' && g.length <= 200)
    .slice(0, 20);
  return { applyTo: globs.length === 0 ? null : globs, body };
}

/**
 * Whether a glob matches a path: `**` any number of directories, `*` any run of characters inside one
 * name, `?` one character, and `{a,b}` alternatives. Segment by segment with a table, so a hostile glob
 * costs at most (glob length x path length), never an exponential search.
 */
export function globMatches(glob: string, path: string): boolean {
  if (glob.length > 200 || path.length > 4096) return false;
  return expandBraces(glob).some((g) => matchSegments(g.split('/'), path.split('/')));
}

function expandBraces(glob: string, depth = 0): string[] {
  const open = glob.indexOf('{');
  const close = open === -1 ? -1 : glob.indexOf('}', open);
  if (open === -1 || close === -1 || depth > 3) return [glob];
  const head = glob.slice(0, open);
  const tail = glob.slice(close + 1);
  const options = glob
    .slice(open + 1, close)
    .split(',')
    .slice(0, 8);
  return options.flatMap((o) => expandBraces(`${head}${o}${tail}`, depth + 1)).slice(0, 64);
}

function matchSegments(globs: string[], parts: string[]): boolean {
  // memo[i][j]: do globs[i..] match parts[j..]?
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (parts.length + 1) + j;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === globs.length) result = j === parts.length;
    else if (globs[i] === '**') result = go(i + 1, j) || (j < parts.length && go(i, j + 1));
    else
      result =
        j < parts.length && matchName(globs[i] as string, parts[j] as string) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

/** One path segment against one glob segment (`*` and `?` only). */
function matchName(glob: string, name: string): boolean {
  let g = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (g < glob.length && (glob[g] === '?' || glob[g] === name[n])) {
      g += 1;
      n += 1;
    } else if (g < glob.length && glob[g] === '*') {
      star = g;
      mark = n;
      g += 1;
    } else if (star !== -1) {
      g = star + 1;
      mark += 1;
      n = mark;
    } else return false;
  }
  while (g < glob.length && glob[g] === '*') g += 1;
  return g === glob.length;
}

const utf8 = new TextEncoder();

/** The first `cap` bytes of a text, on a character boundary. */
function cutToBytes(text: string, cap: number): { text: string; cut: boolean } {
  const bytes = utf8.encode(text);
  if (bytes.byteLength <= cap) return { text, cut: false };
  // Decoding a cut that lands inside a character yields a replacement character: drop it.
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, cap));
  return { text: decoded.replace(/\uFFFD+$/, ''), cut: true };
}

export interface InstructionSelection {
  used: InstructionUsed[];
  skipped: { path: string; reason: InstructionSkip }[];
}

/**
 * The instruction files this review uses. Root files apply to every review; a path-specific file applies
 * when its `applyTo` matches a changed path (one with no `applyTo` applies to all). Each is cut to the per-file cap
 * and the set to the total cap, in a fixed order, so the same repository gives the same instructions.
 */
export function selectInstructions(
  files: readonly InstructionInput[],
  changedPaths: readonly string[],
): InstructionSelection {
  const used: InstructionUsed[] = [];
  const skipped: InstructionSelection['skipped'] = [];
  const rootOrder = (p: string) => (ROOT_INSTRUCTION_PATHS as readonly string[]).indexOf(p);
  const ordered = files
    .filter((f) => isInstructionPath(f.path))
    .sort((a, b) => {
      const ra = rootOrder(a.path);
      const rb = rootOrder(b.path);
      if (ra !== -1 || rb !== -1) return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
      return a.path.localeCompare(b.path);
    });
  let total = 0;
  let pathSpecific = 0;
  for (const file of ordered) {
    const specific = isPathSpecificInstruction(file.path);
    const parsed = specific ? parseApplyTo(file.content) : { applyTo: null, body: file.content };
    if (specific) {
      const applies =
        parsed.applyTo === null ||
        changedPaths.some((p) => parsed.applyTo?.some((g) => globMatches(g, p)));
      // A path-specific file that matches nothing in this pull request is not an instruction for it.
      if (!applies) continue;
      if (pathSpecific >= MAX_PATH_SPECIFIC_FILES) {
        skipped.push({ path: file.path, reason: 'too_many_files' });
        continue;
      }
    }
    if (parsed.body.trim() === '') {
      skipped.push({ path: file.path, reason: 'empty' });
      continue;
    }
    const cut = cutToBytes(parsed.body, INSTRUCTION_FILE_CAP_BYTES);
    const bytes = utf8.encode(cut.text).byteLength;
    if (total + bytes > INSTRUCTION_TOTAL_CAP_BYTES) {
      skipped.push({ path: file.path, reason: 'over_total_budget' });
      continue;
    }
    total += bytes;
    if (specific) pathSpecific += 1;
    used.push({
      path: file.path,
      applyTo: parsed.applyTo,
      content: cut.text,
      bytes,
      tokens: estimateTokens(cut.text),
      truncated: cut.cut,
    });
  }
  return { used, skipped };
}

export const RULES_CHANGED_NOTE = 'Review rules changed in this PR; they take effect after merge.';

/** The instruction and configuration files this pull request changes, and the note to show for them. */
export function rulesChangedByPr(changedPaths: readonly string[]): {
  paths: string[];
  note: string | null;
} {
  const paths = changedPaths.filter((p) => isInstructionPath(p) || isConfigPath(p)).sort();
  return { paths, note: paths.length === 0 ? null : RULES_CHANGED_NOTE };
}
