// A unified diff as one patch for each file (WP 1-30). The diff is untrusted text, so this reads only the
// structure git writes (`diff --git`, the mode and rename lines, the `@@` hunk headers, and the
// `+`/`-` lines inside hunks), never throws, and puts every line of the diff in exactly one patch.

export type FileStatus = 'added' | 'deleted' | 'renamed' | 'modified';

export interface FilePatch {
  /** The path after the change (the new path of a rename). */
  path: string;
  /** The path before a rename; null otherwise. */
  oldPath: string | null;
  status: FileStatus;
  /** The whole patch text for this file, header and hunks, as it appeared in the diff. */
  patch: string;
  additions: number;
  deletions: number;
  /** A binary file: git prints no hunks for it. */
  binary: boolean;
  /** Renamed with no content change: there is nothing in it to review. */
  renameOnly: boolean;
  hunks: number;
}

const HEADER = /^diff --git /;

const unquote = (raw: string): string => {
  let text = raw.replace(/\t.*$/, '').trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    text = text
      .slice(1, -1)
      .replace(/\\(["\\])/g, '$1')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return text;
};
const strip = (p: string, prefix: 'a/' | 'b/') =>
  p.startsWith(prefix) ? p.slice(prefix.length) : p;

/** Splits a diff at its `diff --git` lines. Text before the first one is not part of any file. */
export function splitDiff(diff: string): FilePatch[] {
  const lines = diff.split('\n');
  const segments: string[][] = [];
  for (const line of lines) {
    if (HEADER.test(line)) segments.push([line]);
    else segments.at(-1)?.push(line);
  }
  return segments.map(parseSegment);
}

function parseSegment(segment: string[]): FilePatch {
  const header = segment[0] ?? '';
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let renameFrom: string | null = null;
  let renameTo: string | null = null;
  let status: FileStatus = 'modified';
  let binary = false;
  let additions = 0;
  let deletions = 0;
  let hunks = 0;
  let inHunk = false;

  for (const line of segment.slice(1)) {
    if (line.startsWith('@@')) {
      hunks += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('new file mode')) status = 'added';
      else if (line.startsWith('deleted file mode')) status = 'deleted';
      else if (line.startsWith('rename from ')) renameFrom = unquote(line.slice(12));
      else if (line.startsWith('rename to ')) renameTo = unquote(line.slice(10));
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))
        binary = true;
      else if (line.startsWith('--- ')) oldPath = unquote(line.slice(4));
      else if (line.startsWith('+++ ')) newPath = unquote(line.slice(4));
      continue;
    }
    // Inside a hunk a line is `+`, `-`, a space, or `\ No newline`. A new header ends the segment.
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  if (renameFrom !== null || renameTo !== null) status = 'renamed';

  // The path: the new side, else the old side (a delete), else the header (a mode-only change).
  const fromHeader = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(header);
  const clean = (p: string | null, prefix: 'a/' | 'b/') =>
    p === null || p === '/dev/null' ? null : strip(p, prefix);
  const path =
    renameTo ??
    clean(newPath, 'b/') ??
    clean(oldPath, 'a/') ??
    fromHeader?.[2] ??
    fromHeader?.[1] ??
    '';
  const previous =
    renameFrom ?? (status === 'renamed' ? (clean(oldPath, 'a/') ?? fromHeader?.[1] ?? null) : null);

  return {
    path,
    oldPath: status === 'renamed' ? previous : null,
    status,
    patch: segment.join('\n'),
    additions,
    deletions,
    binary,
    renameOnly: status === 'renamed' && hunks === 0 && !binary,
    hunks,
  };
}
