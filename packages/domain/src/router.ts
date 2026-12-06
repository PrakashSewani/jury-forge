// The router (agentic-review-sessions §6; ADR-0013, ADR-0016; WP 1-26a): which reviewers run for a
// review, and why each one ran or did not. Pure: the caller reads the facts. The MVP subset is binding,
// availability, and budget; path, language, and label scope and capability selection are v1.
//
// The rule that matters: nothing runnable means a fallback, never a clean review. A required reviewer
// that cannot run blocks the review, even when a default one could run, so a repository that was set up
// to be checked by a reviewer is never quietly checked by less.

export type Selection = 'required' | 'default';

/** Why a reviewer's model cannot run, as read from the catalogue and the capability probe. */
export type ModelUnavailable =
  | 'no_model'
  | 'model_unavailable'
  | 'provider_unavailable'
  | 'probe_missing';

export interface RouteCandidate {
  reviewerId: string;
  slug: string;
  name: string;
  selection: Selection;
  /** The binding is enabled (a binding is the enablement, ADR-0013). */
  bindingEnabled: boolean;
  reviewerStatus: 'active' | 'configuration_error' | 'archived';
  /** The version that would run, or null when the reviewer has no active version. */
  versionId: string | null;
  model: { ok: true } | { ok: false; reason: ModelUnavailable };
  /** A blocking budget for this repository, installation, or requester is used up. */
  budgetBlocked: boolean;
}

export type RouteSkip =
  | 'binding_disabled'
  | 'reviewer_archived'
  | 'reviewer_misconfigured'
  | 'no_active_version'
  | ModelUnavailable
  | 'budget_exhausted'
  /** A required reviewer cannot run, so no review runs. */
  | 'blocked_by_required';

export interface RouteEntry {
  reviewerId: string;
  slug: string;
  name: string;
  selection: Selection;
  decision: 'run' | 'skip';
  /** Why it was skipped; null when it runs. */
  reason: RouteSkip | null;
  versionId: string | null;
}

export type Fallback =
  /** No enabled binding: the repository has no reviewer. */
  | 'no_bindings'
  /** A required reviewer cannot run. */
  | 'required_unavailable'
  /** Bindings exist and none can run. */
  | 'none_runnable';

export type RouteResult =
  | { outcome: 'run'; entries: RouteEntry[] }
  | { outcome: 'fallback'; fallback: Fallback; entries: RouteEntry[] };

/** The first reason this candidate cannot run, or null when it can. */
export function unavailableReason(c: RouteCandidate): RouteSkip | null {
  if (!c.bindingEnabled) return 'binding_disabled';
  if (c.reviewerStatus === 'archived') return 'reviewer_archived';
  if (c.reviewerStatus === 'configuration_error') return 'reviewer_misconfigured';
  if (c.versionId === null) return 'no_active_version';
  if (!c.model.ok) return c.model.reason;
  if (c.budgetBlocked) return 'budget_exhausted';
  return null;
}

export function routeReviewers(candidates: readonly RouteCandidate[]): RouteResult {
  const ordered = [...candidates].sort(
    (a, b) =>
      (a.selection === b.selection ? 0 : a.selection === 'required' ? -1 : 1) ||
      a.slug.localeCompare(b.slug),
  );
  const entry = (c: RouteCandidate, reason: RouteSkip | null): RouteEntry => ({
    reviewerId: c.reviewerId,
    slug: c.slug,
    name: c.name,
    selection: c.selection,
    decision: reason === null ? 'run' : 'skip',
    reason,
    versionId: reason === null ? c.versionId : null,
  });
  const entries = ordered.map((c) => entry(c, unavailableReason(c)));
  const bound = ordered.filter((c) => c.bindingEnabled);
  if (bound.length === 0) return { outcome: 'fallback', fallback: 'no_bindings', entries };

  const requiredBlocked = entries.some(
    (e, i) =>
      e.selection === 'required' && e.decision === 'skip' && ordered[i]?.bindingEnabled === true,
  );
  if (requiredBlocked) {
    // Nothing runs: the ones that could have say why they did not.
    return {
      outcome: 'fallback',
      fallback: 'required_unavailable',
      entries: entries.map((e) =>
        e.decision === 'run'
          ? { ...e, decision: 'skip', reason: 'blocked_by_required', versionId: null }
          : e,
      ),
    };
  }
  if (!entries.some((e) => e.decision === 'run')) {
    return { outcome: 'fallback', fallback: 'none_runnable', entries };
  }
  return { outcome: 'run', entries };
}
