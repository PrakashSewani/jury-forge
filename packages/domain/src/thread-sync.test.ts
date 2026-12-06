import { describe, expect, it } from 'vitest';
import {
  FINDING_STATUSES,
  findingMarker,
  parseFindingMarker,
  proposesResolution,
  threadSyncAction,
} from './thread-sync.ts';

const FP = 'a'.repeat(64);

describe('threadSyncAction', () => {
  it('a thread a person resolved closes a finding that was standing or proposed settled, and nothing else', () => {
    for (const status of ['open', 'fix_candidate', 'addressed', 'reopened'])
      expect(threadSyncAction(status, true)).toBe('resolve');
    for (const status of ['resolved', 'dismissed', 'verified_fixed', 'outdated'])
      expect(threadSyncAction(status, true)).toBeNull();
  });
  it('a thread that is open again reopens a finding a person had resolved, and undoes no other decision', () => {
    expect(threadSyncAction('resolved', false)).toBe('reopen');
    for (const status of [
      'open',
      'fix_candidate',
      'addressed',
      'reopened',
      'dismissed',
      'verified_fixed',
      'outdated',
    ])
      expect(threadSyncAction(status, false)).toBeNull();
  });
  it('is total over every status', () => {
    for (const status of FINDING_STATUSES)
      for (const resolved of [true, false])
        expect([null, 'resolve', 'reopen']).toContain(threadSyncAction(status, resolved));
    expect(threadSyncAction('something-new', true)).toBeNull();
  });
});

describe('the finding marker', () => {
  it('is read only when it is the last thing in the comment', () => {
    expect(parseFindingMarker(`**High: T**\n\nbody\n\n${findingMarker(FP)}`)).toBe(FP);
    expect(parseFindingMarker(`${findingMarker(FP)}\n`)).toBe(FP);
    expect(parseFindingMarker(`${findingMarker(FP)}\nand then more text`)).toBeNull();
    expect(parseFindingMarker('no marker')).toBeNull();
    expect(parseFindingMarker('<!-- jury-forge-finding:short -->')).toBeNull();
    expect(parseFindingMarker(`<!-- jury-forge-finding:${'G'.repeat(64)} -->`)).toBeNull();
  });
  it('is the one a comment is built with', () => {
    expect(findingMarker(FP)).toBe(`<!-- jury-forge-finding:${FP} -->`);
  });
});

describe('proposing a resolution', () => {
  it('only a reply that concedes proposes one', () => {
    expect(proposesResolution('concede')).toBe(true);
    for (const stance of ['maintain', 'clarify', 'unsure', ''])
      expect(proposesResolution(stance)).toBe(false);
  });
});
