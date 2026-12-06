// Resolution in `suggest` mode (ADR-0024 section 6; agentic-review-sessions §5; WP 1-37). The agent proposes and a
// human resolves; the product never resolves a thread itself in the MVP. So a thread that GitHub says is resolved
// was resolved by a person, and this decides what that means for the finding it holds, and the reverse. Pure.

export const FINDING_STATUSES = [
  'open',
  'fix_candidate',
  'verified_fixed',
  'outdated',
  'addressed',
  'dismissed',
  'resolved',
  'reopened',
] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

/** Statuses a human's resolve closes: the finding was standing, or the agent had proposed it was settled. */
const RESOLVABLE: ReadonlySet<string> = new Set(['open', 'fix_candidate', 'addressed', 'reopened']);

export type SyncAction = 'resolve' | 'reopen' | null;

/**
 * What GitHub's `isResolved` means for a finding. A resolved thread closes a finding that was standing; an unresolved
 * thread reopens a finding a person had resolved. Anything else (a finding dismissed as wrong, verified fixed, or
 * outdated) is a decision the thread's state does not undo.
 */
export function threadSyncAction(status: string, isResolved: boolean): SyncAction {
  if (isResolved && RESOLVABLE.has(status)) return 'resolve';
  if (!isResolved && status === 'resolved') return 'reopen';
  return null;
}

/** The hidden marker in a finding's inline comment (the last line of the comment). */
export const findingMarker = (fingerprint: string): string =>
  `<!-- jury-forge-finding:${fingerprint} -->`;

/**
 * The fingerprint a comment's marker names, only when the marker is the **last** thing in the comment (where the
 * product puts it). A model's forged marker earlier in the text, or one quoted in someone's reply, is not it.
 */
export function parseFindingMarker(body: string): string | null {
  const match = /<!-- jury-forge-finding:([0-9a-f]{64}) -->\s*$/.exec(body);
  return match?.[1] ?? null;
}

/** Appended to a reply that concedes: the agent proposes, and a person resolves. */
export const RESOLUTION_PROPOSAL = 'If you agree, please resolve this conversation.';

/** Whether a stance proposes that the thread is settled. */
export const proposesResolution = (stance: string): boolean => stance === 'concede';
