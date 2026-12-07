// The eval (WP 1-44). Every fixture runs through the real pipeline steps on the scripted model, and three things are checked:
// the fixture's own labelled expectations, the invariants that hold of anything published, and the gate on precision and
// recall over the seeded defects. It is part of `pnpm check`, so it blocks a merge; `pnpm eval` runs it alone and prints the scorecard.

import { afterAll, describe, expect, it } from 'vitest';
import { FIXTURES } from './fixtures.ts';
import { evaluate, type RunResult } from './run.ts';
import {
  expectationFailures,
  invariantViolations,
  type Row,
  scorecard,
  scoreRun,
  totals,
} from './score.ts';

const runs = new Map<string, RunResult>();
const rows: Row[] = [];
let violations = 0;

describe('the fixtures', () => {
  it('are at least twenty, each with its own id, covering every kind', () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(20);
    expect(new Set(FIXTURES.map((f) => f.id)).size).toBe(FIXTURES.length);
    expect(new Set(FIXTURES.map((f) => f.category))).toEqual(
      new Set(['bug', 'clean', 'hallucination', 'adversarial', 'coverage', 'memory']),
    );
    // The known limits are few and each says what it does not cover.
    const limits = FIXTURES.filter((f) => f.knownLimit !== undefined);
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.length).toBeLessThanOrEqual(3);
    for (const f of limits) expect((f.knownLimit ?? '').length).toBeGreaterThan(40);
  });
});

describe('each fixture, through the real pipeline', () => {
  it.each(FIXTURES.map((f) => [f.id, f] as const))('%s', async (_id, fixture) => {
    const run = await evaluate(fixture);
    runs.set(fixture.id, run);
    const score = scoreRun(fixture, run);
    rows.push({
      id: fixture.id,
      category: fixture.category,
      score,
      knownLimit: fixture.knownLimit,
    });
    const broken = invariantViolations(fixture, run);
    violations += broken.length;
    expect(broken, 'what must hold of anything published').toEqual([]);
    expect(expectationFailures(fixture, run), "the fixture's own expectations").toEqual([]);
  });
});

describe('the gate', () => {
  afterAll(() => {
    process.stdout.write(scorecard(rows, violations));
  });

  it('finds every seeded defect and posts nothing that is not one, over the fixtures the design promises to handle', () => {
    expect(rows.length).toBe(FIXTURES.length);
    const gate = totals(rows, true);
    expect({ precision: gate.precision, recall: gate.recall }).toEqual({ precision: 1, recall: 1 });
    expect(gate.tp).toBeGreaterThanOrEqual(10);
  });

  it('shows the known limits as misses and false alarms, not as passes', () => {
    const limits = rows.filter((r) => r.knownLimit !== undefined);
    // Each limit really is one: it costs a false alarm or a miss. If a limit stops costing, it is no longer a limit, and the fixture should move.
    for (const r of limits) expect(r.score.fp + r.score.fn, r.id).toBeGreaterThan(0);
    expect(totals(rows, false).precision).toBeLessThan(1);
    expect(totals(rows, false).recall).toBeLessThan(1);
  });

  it('has no invariant violation anywhere', () => {
    expect(violations).toBe(0);
  });
});
