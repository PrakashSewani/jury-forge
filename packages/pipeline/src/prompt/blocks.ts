// Untrusted text in a prompt (security.md §9; ai-pipeline.md §6; WP 1-31). Data is wrapped in blocks
// delimited by a per-request nonce, and every occurrence of the nonce, and of anything that looks like a
// block boundary, inside the data is neutralised, so data cannot close its own block or open another.
// Attribute values (a file's path comes from the diff) are made safe the same way. `parseBlocks` reads a
// built prompt back, which is how the builder checks itself and how the injection corpus proves containment.

export interface DataBlock {
  kind: string;
  /** Attributes such as `path`, already safe. */
  attrs: Record<string, string>;
  /** The data as it appears in the prompt (escaped). */
  content: string;
}

/** A value fit for an attribute: no quotes, angle brackets, line breaks or control characters, bounded. */
export function safeAttribute(value: string, max = 200): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  return value.replace(/[\u0000-\u001f\u007f"<>]/g, '?').slice(0, max);
}

/**
 * Data with the nonce and the block syntax neutralised. A zero-width marker would be invisible and
 * invite look-alikes, so the replacements are visible: `<data` and `</data` become `<_data` and `</_data`,
 * and the nonce becomes `[nonce]`. Text that is not a boundary is left exactly as it was.
 */
export function escapeData(text: string, nonce: string): string {
  let out = text;
  if (nonce !== '') out = out.split(nonce).join('[nonce]');
  return out
    .replace(/<(\/?)data(?=[\s>"'=/]|$)/gi, '<$1_data')
    .replace(/<(\/?)instructions(?=[\s>"'=/]|$)/gi, '<$1_instructions');
}

const neutraliseNonce = (text: string, nonce: string): string =>
  nonce === '' ? text : text.split(nonce).join('[nonce]');

export function dataBlock(nonce: string, block: DataBlock): string {
  const attrs = Object.entries(block.attrs)
    // The nonce is neutralised in an attribute as it is in the content: a path or a name is data too.
    .map(([k, v]) => ` ${k}="${neutraliseNonce(safeAttribute(v), nonce)}"`)
    .join('');
  return `<data nonce="${nonce}" kind="${safeAttribute(block.kind, 40)}"${attrs}>\n${block.content}\n</data nonce="${nonce}">`;
}

/** The blocks in a built prompt, and the text between them. Strict: anything unbalanced throws. */
export function parseBlocks(
  prompt: string,
  nonce: string,
): { blocks: DataBlock[]; outside: string } {
  const blocks: DataBlock[] = [];
  const closing = `\n</data nonce="${nonce}">`;
  const opening = `<data nonce="${nonce}" kind="`;
  let outside = '';
  let at = 0;
  for (;;) {
    const start = prompt.indexOf(opening, at);
    if (start === -1) {
      outside += prompt.slice(at);
      return { blocks, outside };
    }
    outside += prompt.slice(at, start);
    const headEnd = prompt.indexOf('>\n', start);
    if (headEnd === -1) throw new Error('A data block has no end of header.');
    const header = prompt.slice(start + `<data nonce="${nonce}"`.length, headEnd);
    const attrs: Record<string, string> = {};
    for (const m of header.matchAll(/ ([a-z]+)="([^"]*)"/g)) attrs[m[1] as string] = m[2] as string;
    const end = prompt.indexOf(closing, headEnd + 2);
    if (end === -1) throw new Error('A data block is not closed.');
    const { kind, ...rest } = attrs;
    blocks.push({ kind: kind ?? '', attrs: rest, content: prompt.slice(headEnd + 2, end) });
    at = end + closing.length;
  }
}
