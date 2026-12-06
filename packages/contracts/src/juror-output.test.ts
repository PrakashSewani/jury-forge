import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  JurorOutputSchema,
  MAX_FINDINGS_PER_JUROR,
  SEVERITIES,
} from './juror-output.ts';

const finding = (over: Record<string, unknown> = {}) => ({
  file: 'src/orders.ts',
  line: 12,
  severity: 'high',
  category: 'correctness',
  title: 'The tenant filter is dropped',
  body: 'When `tenantId` is undefined the query returns every tenant’s rows.',
  evidence: 'const rows = await db.select().from(orders).where(eq(orders.tenant, tenantId));',
  confidence: 0.8,
  ...over,
});

describe('the juror output schema', () => {
  it('accepts a finding with evidence, a range, and a suggestion, and an empty answer', () => {
    expect(
      JurorOutputSchema.safeParse({
        summary: 'One problem.',
        findings: [
          finding({
            startLine: 10,
            suggestion: { description: 'Require the tenant.', patch: '-a\n+b' },
          }),
        ],
      }).success,
    ).toBe(true);
    expect(JurorOutputSchema.safeParse({ summary: '', findings: [] }).success).toBe(true);
  });

  it('rejects an unknown field, at either level, rather than ignoring it', () => {
    expect(
      JurorOutputSchema.safeParse({ summary: 's', findings: [], approved: true }).success,
    ).toBe(false);
    expect(
      JurorOutputSchema.safeParse({ summary: 's', findings: [finding({ confident: 1 })] }).success,
    ).toBe(false);
    expect(
      JurorOutputSchema.safeParse({
        summary: 's',
        findings: [finding({ suggestion: { description: 'd', patch: 'p', run: 'rm -rf /' } })],
      }).success,
    ).toBe(false);
  });

  it('needs evidence: no evidence, no finding', () => {
    for (const evidence of [undefined, '', null]) {
      const { evidence: _drop, ...rest } = finding();
      expect(
        FindingSchema.safeParse(evidence === undefined ? rest : { ...rest, evidence }).success,
      ).toBe(false);
    }
  });

  it('knows exactly the four severities, never mapping an unknown one', () => {
    expect([...SEVERITIES]).toEqual(['critical', 'high', 'medium', 'low']);
    for (const severity of SEVERITIES)
      expect(FindingSchema.safeParse(finding({ severity })).success).toBe(true);
    for (const severity of ['info', 'warning', 'error', 'CRITICAL', '', 3])
      expect(FindingSchema.safeParse(finding({ severity })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ category: 'vibes' })).success).toBe(false);
  });

  it('caps every size and the number of findings', () => {
    expect(FindingSchema.safeParse(finding({ title: 'x'.repeat(121) })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ body: 'x'.repeat(2001) })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ evidence: 'x'.repeat(2001) })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ file: 'x'.repeat(501) })).success).toBe(false);
    expect(JurorOutputSchema.safeParse({ summary: 'x'.repeat(501), findings: [] }).success).toBe(
      false,
    );
    expect(
      JurorOutputSchema.safeParse({
        summary: 's',
        findings: Array.from({ length: MAX_FINDINGS_PER_JUROR + 1 }, () => finding()),
      }).success,
    ).toBe(false);
    expect(
      JurorOutputSchema.safeParse({
        summary: 's',
        findings: Array.from({ length: MAX_FINDINGS_PER_JUROR }, () => finding()),
      }).success,
    ).toBe(true);
  });

  it('wants whole lines in a sane order, and a confidence between 0 and 1', () => {
    for (const line of [0, -1, 1.5, Number.NaN, 20_000_000])
      expect(FindingSchema.safeParse(finding({ line })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ line: 5, startLine: 6 })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ line: 5, startLine: 5 })).success).toBe(true);
    for (const confidence of [-0.1, 1.1, Number.NaN])
      expect(FindingSchema.safeParse(finding({ confidence })).success).toBe(false);
    expect(FindingSchema.safeParse(finding({ confidence: 0 })).success).toBe(true);
    expect(FindingSchema.safeParse(finding({ confidence: 1 })).success).toBe(true);
  });

  it('never throws, whatever it is handed', () => {
    fc.assert(
      fc.property(
        fc.anything(),
        (value) => typeof JurorOutputSchema.safeParse(value).success === 'boolean',
      ),
      { numRuns: 500 },
    );
  });
});
