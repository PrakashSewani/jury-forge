// The prompt files (technical-approach §16; WP 1-31): built-in prompts are versioned Markdown files with
// front matter (`id`, `version`, `role`, `schema`) in `packages/pipeline/prompts/`. They are read once
// when the module loads, so a build that left them out fails at start, not at the first review, and each
// file's hash is recorded with every prompt built from it. Operator edits to a built-in reviewer are a new
// reviewer version in the database; the file is the factory default.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

export interface PromptFile {
  id: string;
  version: number;
  role: string;
  schema: string;
  /** The text after the front matter. */
  body: string;
  /** Hex SHA-256 of the whole file, front matter included. */
  sha256: string;
}

const DIR = new URL('../../prompts/', import.meta.url);

export function parsePromptFile(name: string, text: string): PromptFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(text);
  if (match === null) throw new Error(`Prompt file ${name} has no front matter.`);
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? '').split('\n')) {
    const field = /^([a-z_]+):\s*(.+?)\s*$/.exec(line);
    if (field !== null) fields.set(field[1] as string, field[2] as string);
  }
  const need = (key: string): string => {
    const value = fields.get(key);
    if (value === undefined) throw new Error(`Prompt file ${name} has no \`${key}\`.`);
    return value;
  };
  const version = Number(need('version'));
  if (!Number.isInteger(version) || version < 1)
    throw new Error(`Prompt file ${name} has a bad version.`);
  const id = need('id');
  if (`${id}.md` !== name) throw new Error(`Prompt file ${name} declares the id ${id}.`);
  return {
    id,
    version,
    role: need('role'),
    schema: need('schema'),
    body: (match[2] ?? '').trim(),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}

function loadAll(): ReadonlyMap<string, PromptFile> {
  const files = new Map<string, PromptFile>();
  for (const name of readdirSync(DIR)
    .filter((n) => n.endsWith('.md'))
    .sort()) {
    const file = parsePromptFile(name, readFileSync(new URL(name, DIR), 'utf8'));
    files.set(file.id, file);
  }
  return files;
}

export const PROMPT_FILES: ReadonlyMap<string, PromptFile> = loadAll();

export function promptFile(id: string): PromptFile {
  const file = PROMPT_FILES.get(id);
  if (file === undefined) throw new Error(`No prompt file named ${id}.`);
  return file;
}
