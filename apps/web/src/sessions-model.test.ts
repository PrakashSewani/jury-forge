import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildTimeline,
  coverageSummary,
  type FindingJson,
  formatCost,
  formatDuration,
  type MessageJson,
  myVerdict,
  phaseOf,
  phaseWords,
  SESSION_STATES,
  sortFindings,
  stateWords,
  stopWords,
  type TurnJson,
  triggerWords,
  turnDuration,
} from './sessions-model.ts';

const finding = (over: Partial<FindingJson> = {}): FindingJson => ({
  id: 'f',
  turn_id: 't1',
  reviewer: 'Correctness',
  severity: 'high',
  category: 'correctness',
  file: 'a.ts',
  line: 1,
  status: 'open',
  confidence: 0.8,
  title: 'T',
  body: 'B',
  evidence: 'x',
  comment_url: null,
  created_at: '2026-12-07T10:00:00Z',
  feedback: [],
  ...over,
});
const turn = (over: Partial<TurnJson> = {}): TurnJson => ({
  id: 't1',
  generation: 0,
  trigger: 'label',
  intent: 'review',
  actor_login: 'writer',
  status: 'completed',
  stop_reason: null,
  created_at: '2026-12-07T10:00:00Z',
  started_at: null,
  finished_at: null,
  tokens: 0,
  cost_micros: 0,
  route: [],
  steps: [],
  coverage: null,
  ...over,
});
const message = (over: Partial<MessageJson> = {}): MessageJson => ({
  id: 'm',
  thread_id: null,
  role: 'user',
  author: 'maintainer',
  comment_url: null,
  body: 'hi',
  versions: 1,
  created_at: '2026-12-07T10:05:00Z',
  ...over,
});

describe('words', () => {
  it('names every session state and trigger, and falls back without a code', () => {
    for (const state of SESSION_STATES) expect(stateWords(state)).not.toContain('_');
    expect(stateWords('something_new')).toBe('In progress');
    for (const t of ['label', 'check_run', 'ui', 'reply', 'push', 'policy'])
      expect(triggerWords(t)).not.toContain('_');
    expect(triggerWords('new_trigger')).toBe('Started');
    // A dry run says it posted nothing, whatever started it.
    expect(triggerWords('ui', 'try')).toMatch(/nothing was posted/);
    expect(triggerWords('ui', 'review')).toBe('Review requested from this page');
  });
  it('says why a turn stopped, and never shows an unknown code', () => {
    expect(stopWords(null)).toBeNull();
    expect(stopWords('generation_moved')).toMatch(/newer commit/);
    expect(stopWords('thread_budget')).toMatch(/person should take it/);
    expect(stopWords('provider_auth_failed')).toMatch(/refused the key/);
  });
  it('PROPERTY: no stop reason ever reaches the words as a code', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{2,8}(_[a-z0-9]{2,8}){1,3}$/), (code) => {
        const words = stopWords(code);
        // Known reasons have their own sentence; an unknown one never echoes the code.
        expect(words).not.toBeNull();
        if (words?.includes(code)) throw new Error(`the code ${code} reached the words`);
      }),
    );
  });
  it('maps a turn’s status onto the Check Run’s phases', () => {
    expect(
      ['queued', 'running', 'completed', 'failed', 'budget_stopped', 'superseded', 'x'].map(
        phaseOf,
      ),
    ).toEqual([
      'queued',
      'in_progress',
      'completed',
      'failed',
      'stopped',
      'cancelled',
      'in_progress',
    ]);
    expect(phaseWords('cancelled')).toMatch(/newer commit/);
  });
});

describe('findings', () => {
  it('puts standing findings first, then by severity, file, and line', () => {
    const sorted = sortFindings([
      finding({ id: 'dismissed', status: 'dismissed', severity: 'critical' }),
      finding({ id: 'low', severity: 'low' }),
      finding({ id: 'b2', file: 'b.ts', line: 2 }),
      finding({ id: 'b1', file: 'b.ts', line: 1 }),
      finding({ id: 'crit', severity: 'critical', file: 'z.ts' }),
      finding({ id: 'a', file: 'a.ts' }),
    ]);
    expect(sorted.map((f) => f.id)).toEqual(['crit', 'a', 'b1', 'b2', 'low', 'dismissed']);
  });
  it('finds the signed-in person’s verdict, ignoring the case of a login', () => {
    const f = finding({
      feedback: [
        { id: '1', verdict: 'wrong', reason: null, login: 'Maintainer', created_at: 'x' },
        { id: '2', verdict: 'fixed', reason: null, login: null, created_at: 'x' },
      ],
    });
    expect(myVerdict(f, 'maintainer')).toBe('wrong');
    expect(myVerdict(f, 'someone-else')).toBeNull();
    expect(myVerdict(finding(), 'maintainer')).toBeNull();
  });
});

describe('the timeline', () => {
  it('orders turns and messages as they happened, each turn with the findings it raised', () => {
    const events = buildTimeline({
      turns: [turn({ id: 't2', created_at: '2026-12-07T10:10:00Z' }), turn({ id: 't1' })],
      findings: [finding({ id: 'a', turn_id: 't1' }), finding({ id: 'b', turn_id: 't2' })],
      messages: [message({ id: 'm2', created_at: '2026-12-07T10:20:00Z' }), message()],
    });
    expect(events.map((e) => (e.kind === 'turn' ? e.turn.id : e.message.id))).toEqual([
      't1',
      'm',
      't2',
      'm2',
    ]);
    expect(events[0]?.kind === 'turn' && events[0].findings.map((f) => f.id)).toEqual(['a']);
  });
  it('is empty for a session with nothing in it', () => {
    expect(buildTimeline({ turns: [], findings: [], messages: [] })).toEqual([]);
  });
  it('puts a turn before a message made at the same moment', () => {
    const events = buildTimeline({
      turns: [turn()],
      findings: [],
      messages: [message({ created_at: '2026-12-07T10:00:00Z' })],
    });
    expect(events.map((e) => e.kind)).toEqual(['turn', 'message']);
  });
});

describe('coverage, duration, and cost', () => {
  it('says what was reviewed and lists what was not, and is null when there is no manifest', () => {
    expect(coverageSummary(null)).toBeNull();
    expect(
      coverageSummary([
        { path: 'a', state: 'reviewed', reason: null },
        { path: 'b', state: 'skipped', reason: 'generated' },
      ]),
    ).toEqual({
      reviewed: 1,
      notReviewed: [{ path: 'b', state: 'skipped', reason: 'generated' }],
    });
  });
  it('shows durations in words', () => {
    expect(formatDuration(null)).toBe('unknown');
    expect(formatDuration(-1)).toBe('unknown');
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(4200)).toBe('4 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(
      turnDuration(
        turn({ started_at: '2026-12-07T10:00:00Z', finished_at: '2026-12-07T10:00:04Z' }),
      ),
    ).toBe(4000);
    expect(turnDuration(turn())).toBeNull();
  });
  it('never turns tokens into a made-up price', () => {
    expect(formatCost(0, 0)).toBe('no cost');
    expect(formatCost(0, 900)).toBe('cost not calculated');
    expect(formatCost(1500, 900)).toBe('under $0.01');
    expect(formatCost(2_340_000, 900)).toBe('$2.34');
  });
});
