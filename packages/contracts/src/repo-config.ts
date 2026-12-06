// The repository's own configuration: `.jury-forge.yml`, read from the base commit only
// (technical-approach §14; agentic-review-sessions §3). One zod schema for the file's shape. Every key
// has a default, so an absent or invalid file is the defaults; a key this version does not know is a
// warning, not an error, which keeps the file forward compatible. The MVP validates and records the file
// and applies none of its policy (manual review is the MVP's trigger); the v1 keys are here so a file
// written for v1 is valid today.

import { z } from 'zod';

const globs = z.array(z.string().min(1).max(200)).max(50).default([]);

export const RepoConfigSchema = z.object({
  version: z.literal(1).default(1),
  review: z
    .object({
      /** Automatic review events; empty (the default) is manual only. */
      on: z
        .array(z.enum(['opened', 'ready_for_review', 'synchronize']))
        .max(3)
        .default([]),
      drafts: z.boolean().default(false),
      preset: z.enum(['quick', 'standard', 'deep']).default('standard'),
      paths: z.object({ include: globs, exclude: globs }).default({ include: [], exclude: [] }),
      authors: z
        .object({ exclude: z.array(z.string().min(1).max(100)).max(50).default([]) })
        .default({ exclude: [] }),
      /** Can only lower the safety ceiling (ADR-0033). */
      max_inline_comments: z.number().int().min(1).max(50).optional(),
    })
    .default({
      on: [],
      drafts: false,
      preset: 'standard',
      paths: { include: [], exclude: [] },
      authors: { exclude: [] },
    }),
  /** Natural-language pass/fail checks (v1, S12). */
  charges: z.array(z.string().min(1).max(300)).max(10).default([]),
  gate: z.enum(['neutral', 'critical', 'charges']).default('neutral'),
  resolution: z.enum(['suggest', 'auto', 'off']).default('suggest'),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

/** The configuration when there is no file, or it is not valid. */
export const DEFAULT_REPO_CONFIG: RepoConfig = RepoConfigSchema.parse({});

/** The keys of the file this version understands, for the unknown-key warning. */
export const KNOWN_CONFIG_KEYS = {
  top: ['version', 'review', 'charges', 'gate', 'resolution'],
  review: ['on', 'drafts', 'preset', 'paths', 'authors', 'max_inline_comments'],
} as const;
