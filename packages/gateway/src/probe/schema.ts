// The probe's output schema and its versions (ADR-0029). The schema is shaped like a juror's
// output so that a mode that passes here is a fair test of the mode a review will use, but it is the
// probe's own: a change to it bumps PROBE_VERSION, which re-probes every model. Unknown keys are
// rejected (`strictObject`), as the 2026-11-27 spike did.

import { z } from 'zod';

/** Bump with any change to the fixtures, the prompts, this schema, or how the modes call the SDK. */
export const PROBE_VERSION = 1;

/** The `ai` version the probe ran through (a test keeps it equal to the pinned dependency). */
export const AI_SDK_VERSION = '7.1.1';

export const ProbeFindingSchema = z.strictObject({
  file: z.string().min(1).max(260),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  category: z.enum(['correctness', 'security', 'tests', 'performance', 'maintainability', 'other']),
  title: z.string().min(1).max(200),
  evidence_quote: z.string().max(500),
  explanation: z.string().max(2000),
  confidence: z.number().min(0).max(1),
  suggestion: z.string().max(2000).nullable(),
});

export const ProbeOutputSchema = z.strictObject({
  findings: z.array(ProbeFindingSchema).max(10),
  summary: z.string().max(1000),
});

export type ProbeOutput = z.infer<typeof ProbeOutputSchema>;

/** The schema as JSON Schema text, for the prompt mode. */
export function probeSchemaText(): string {
  return JSON.stringify(z.toJSONSchema(ProbeOutputSchema));
}
