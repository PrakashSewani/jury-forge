// The new-file side of a patch, line by line (WP 1-33). A finding can only be commented on a line the
// diff shows on the right-hand side: an added line or a context line inside a hunk. This reads a file's
// patch into those lines with their line numbers in the new file; it never throws on any text.

export interface NewLine {
  /** The line number in the new file. */
  n: number;
  text: string;
  added: boolean;
}

export interface Hunk {
  lines: NewLine[];
}

const HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function newSideHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let n = 0;
  for (const line of patch.split('\n')) {
    const header = HEADER.exec(line);
    if (header !== null) {
      current = { lines: [] };
      hunks.push(current);
      n = Number(header[1]);
      continue;
    }
    if (current === null) continue;
    // A new file header ends the hunk (a patch is one file, so this is only a duplicated header).
    if (line.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (line.startsWith('+')) {
      current.lines.push({ n, text: line.slice(1), added: true });
      n += 1;
    } else if (line.startsWith(' ') || line === '') {
      // An empty line inside a hunk is a context line whose single space was trimmed.
      current.lines.push({ n, text: line.slice(1), added: false });
      n += 1;
    }
    // `-` lines and `\ No newline at end of file` are not in the new file.
  }
  // A trailing empty "line" from the patch's final newline is not a context line.
  for (const hunk of hunks) {
    const last = hunk.lines.at(-1);
    if (last !== undefined && !last.added && last.text === '') hunk.lines.pop();
  }
  return hunks;
}
