// Reads `.jury-forge.yml` (technical-approach §14; WP 1-29). The file comes from the base commit and is
// untrusted text: it is size-capped, parsed with the YAML core schema (no tags, so no code and no custom
// types), limited in aliases, and checked against one schema. A file that cannot be used is the defaults
// plus a note that names the problem without quoting the file: nothing a repository wrote reaches a log,
// a Check Run, or an error beyond key names.

import {
  DEFAULT_REPO_CONFIG,
  KNOWN_CONFIG_KEYS,
  type RepoConfig,
  RepoConfigSchema,
} from '@jury-forge/contracts';
import { parse } from 'yaml';

export const CONFIG_MAX_BYTES = 32 * 1024;
const MAX_WARNINGS = 10;

export interface ConfigResult {
  /** The path the file was read from, or null when there is none. */
  path: string | null;
  /** The settings in force: the file's, or the defaults. */
  config: RepoConfig;
  /** False when a file exists and could not be used (the defaults are in force). */
  valid: boolean;
  /** Keys this version does not know: a warning, not an error. */
  warnings: string[];
  /** What to tell the user when the file could not be used. */
  note: string | null;
}

/** A key name safe to show: letters, digits, and `_ . -`, at most 40 characters. */
const safeKey = (key: string): string => key.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 40);

const unusable = (path: string, reason: string): ConfigResult => ({
  path,
  config: DEFAULT_REPO_CONFIG,
  valid: false,
  warnings: [],
  note: `\`${path}\` was not used: ${reason} The defaults apply.`,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseRepoConfig(
  path: string | null,
  text: string | null,
  /** The file exists but was too big to read at all. */
  tooLarge = false,
): ConfigResult {
  if (path === null || text === null) {
    return { path: null, config: DEFAULT_REPO_CONFIG, valid: true, warnings: [], note: null };
  }
  if (tooLarge || Buffer.byteLength(text) > CONFIG_MAX_BYTES) {
    return unusable(path, `it is larger than ${CONFIG_MAX_BYTES / 1024} KiB.`);
  }
  let value: unknown;
  try {
    // `error`: the library's warnings quote the file (an unresolved tag, say) and go to this process's
    // output; nothing a repository wrote may. Errors still throw, and are answered with a fixed note.
    value = parse(text, { maxAliasCount: 10, uniqueKeys: true, strict: true, logLevel: 'error' });
  } catch {
    return unusable(path, 'it is not valid YAML.');
  }
  // An empty file is a valid file that sets nothing.
  if (value === null || value === undefined) {
    return { path, config: DEFAULT_REPO_CONFIG, valid: true, warnings: [], note: null };
  }
  if (!isObject(value)) return unusable(path, 'it is not a mapping of settings.');

  const warnings: string[] = [];
  for (const key of Object.keys(value)) {
    if (!(KNOWN_CONFIG_KEYS.top as readonly string[]).includes(key)) {
      warnings.push(`Unknown setting \`${safeKey(key)}\` was ignored.`);
    }
  }
  if (isObject(value['review'])) {
    for (const key of Object.keys(value['review'])) {
      if (!(KNOWN_CONFIG_KEYS.review as readonly string[]).includes(key)) {
        warnings.push(`Unknown setting \`review.${safeKey(key)}\` was ignored.`);
      }
    }
  }
  const result = RepoConfigSchema.safeParse(value);
  if (!result.success) {
    const keys = [
      ...new Set(result.error.issues.map((i) => safeKey(i.path.join('.') || '(file)'))),
    ].sort();
    return unusable(path, `these settings are not valid: ${keys.slice(0, 5).join(', ')}.`);
  }
  return {
    path,
    config: result.data,
    valid: true,
    warnings: warnings.slice(0, MAX_WARNINGS),
    note: null,
  };
}
