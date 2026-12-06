// Comment versions (ADR-0024 section 3; WP 1-35). A turn answers the exact body it read, identified by the hash
// of that body. An edit after the read is a new version, and the agent answers it again only if its author
// mentions Jury Forge in the edit or the thread is still waiting for an answer. Pure: the store keeps the
// versions and asks this what to do.

import { createHash } from 'node:crypto';

/** The hash a version is identified by: SHA-256 of the body exactly as the host sent it. */
export const bodyHash = (body: string): string =>
  createHash('sha256').update(body, 'utf8').digest('hex');

/**
 * Whether a comment's text names the App: `@slug` or `@slug[bot]`, as a whole word, in any case. A slug that
 * merely starts the same (`@jury-forge-fan`) is another account.
 */
export function mentionsApp(body: string, slug: string): boolean {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_-])@${escaped}(\\[bot\\])?(?![A-Za-z0-9_-])`, 'i').test(body);
}

export interface AnswerFacts {
  /** This version has already been answered by a turn. */
  answered: boolean;
  /** This is the comment's first version (not an edit). */
  first: boolean;
  /** The body names the App. */
  mentionsApp: boolean;
  /** No agent message in the thread comes after this comment. */
  threadWaiting: boolean;
}

export type AnswerDecision = 'answer' | 'already_answered' | 'edit_without_mention';

/**
 * A version is answered at most once. A first version is answered when the trigger rules let it start a turn
 * (that is the safety core's, not this rule's). An edit is answered again only when it mentions the App or the
 * thread is still waiting: fixing a typo in a comment the agent already answered does not start a second turn.
 */
export function decideAnswer(facts: AnswerFacts): AnswerDecision {
  if (facts.answered) return 'already_answered';
  if (facts.first) return 'answer';
  return facts.mentionsApp || facts.threadWaiting ? 'answer' : 'edit_without_mention';
}
