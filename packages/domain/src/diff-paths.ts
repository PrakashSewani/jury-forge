// The paths a unified diff changes (WP 1-29). A pull request's diff is untrusted text: this reads only
// the file header lines and never throws, whatever the text is.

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

/** Every path the diff adds, removes, modifies, or renames (both sides of a rename), sorted and unique. */
export function changedPathsOfDiff(diff: string): string[] {
  const paths = new Set<string>();
  const add = (value: string, prefix?: 'a/' | 'b/') => {
    const text = unquote(value);
    if (text === '/dev/null' || text === '') return;
    paths.add(prefix !== undefined && text.startsWith(prefix) ? text.slice(prefix.length) : text);
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) add(line.slice(4), 'b/');
    else if (line.startsWith('--- ')) add(line.slice(4), 'a/');
    else if (line.startsWith('rename from ')) add(line.slice(12));
    else if (line.startsWith('rename to ')) add(line.slice(10));
  }
  return [...paths].sort();
}
