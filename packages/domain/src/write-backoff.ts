// How long the write queue holds off an installation after GitHub limits it (ADR-0024 section 7;
// WP 1-25). Pure rule: the clock and the storage are the caller's.
//
// GitHub's guidance for secondary rate limits: when a `Retry-After` is sent, wait that long; when it
// is not, wait at least a minute, and wait longer each time the limit is hit again. A primary limit
// arrives with a reset time, which the adapter turns into the same `retryAfterSeconds`.

/** Without a `Retry-After`, the first hold-off: a minute. */
export const SECONDARY_BACKOFF_BASE_SECONDS = 60;
/** No hold-off is longer than this: an hour is the longest a person would wait for a review. */
export const MAX_BACKOFF_SECONDS = 3600;
/** At most one mutation a second for each installation (ADR-0024 section 7). */
export const MIN_WRITE_INTERVAL_MS = 1000;

/**
 * Seconds to hold off writes after a limit.
 * @param retryAfterSeconds what GitHub said, or null when it did not say
 * @param consecutiveLimits limits in a row including this one (at least 1)
 */
export function writeBackoffSeconds(
  retryAfterSeconds: number | null,
  consecutiveLimits: number,
): number {
  if (!Number.isInteger(consecutiveLimits) || consecutiveLimits < 1) {
    throw new RangeError('consecutiveLimits must be an integer of at least 1.');
  }
  if (retryAfterSeconds !== null) {
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds < 0) {
      throw new RangeError('retryAfterSeconds must be a non-negative number or null.');
    }
    // GitHub's word is the floor: a repeat does not shorten it, and a second hit lengthens it.
    const told = Math.max(1, Math.ceil(retryAfterSeconds));
    return Math.min(MAX_BACKOFF_SECONDS, told * 2 ** Math.min(consecutiveLimits - 1, 6));
  }
  return Math.min(
    MAX_BACKOFF_SECONDS,
    SECONDARY_BACKOFF_BASE_SECONDS * 2 ** Math.min(consecutiveLimits - 1, 6),
  );
}
