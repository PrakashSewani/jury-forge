// What a juror returns (ai-pipeline.md §6, "Output contract"; ADR-0032; WP 1-32). One strict zod schema:
// an unknown field is rejected, never silently accepted (technical-approach §3.4); every size is capped;
// the severity is the fixed four-level scale; and a finding carries the exact code that supports it, because
// no evidence means no inline comment. Code checks the rest later (the grounding step: the file and line
// exist at the commit, the evidence matches). The model proposes; code decides.

import { z } from 'zod';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const FINDING_CATEGORIES = [
  'security',
  'correctness',
  'performance',
  'testing',
  'docs',
  'style',
  'design',
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** A juror proposes at most this many findings; the chair and the comment ceiling trim further (ADR-0033). */
export const MAX_FINDINGS_PER_JUROR = 30;

export const FindingSchema = z
  .strictObject({
    file: z.string().min(1).max(500),
    /** The line in the new file; the last line of a range. */
    line: z.number().int().min(1).max(10_000_000),
    /** The first line of a range, when the finding spans several. */
    startLine: z.number().int().min(1).max(10_000_000).optional(),
    severity: z.enum(SEVERITIES),
    category: z.enum(FINDING_CATEGORIES),
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(2_000),
    /** The exact code that supports the claim. Required: no evidence, no finding. */
    evidence: z.string().min(1).max(2_000),
    confidence: z.number().min(0).max(1),
    suggestion: z
      .strictObject({
        description: z.string().min(1).max(500),
        patch: z.string().min(1).max(4_000),
      })
      .optional(),
  })
  .refine((f) => f.startLine === undefined || f.startLine <= f.line, {
    message: 'startLine is after line',
    path: ['startLine'],
  });

export const JurorOutputSchema = z.strictObject({
  summary: z.string().max(500),
  findings: z.array(FindingSchema).max(MAX_FINDINGS_PER_JUROR),
});

export type Finding = z.infer<typeof FindingSchema>;
export type JurorOutput = z.infer<typeof JurorOutputSchema>;
