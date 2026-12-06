// What a published review leaves behind (WP 1-34; data-model.md): the findings that stood, the fingerprints
// the repository has seen, and the turn's coverage manifest. Idempotent for a turn: a retried publish records
// the same rows, not a second set. One transaction, with the audit row, so a review is either recorded whole
// or not at all.

import type { RecordInput } from '@jury-forge/contracts';
import { appendAudit } from './audit.ts';
import type { Store } from './store.ts';

export async function recordPublishedReview(
  store: Store,
  orgId: string,
  input: RecordInput,
): Promise<{ findings: number; manifestFiles: number }> {
  return store.transaction(async (tx) => {
    const scope = tx.forOrg(orgId);
    const session = await scope
      .selectFrom('pr_sessions')
      .select(['repository_id'])
      .where('id', '=', input.sessionId)
      .executeTakeFirstOrThrow();

    // The manifest: one row for a turn.
    const manifest = await scope
      .selectFrom('coverage_manifests')
      .select('id')
      .where('turn_id', '=', input.turnId)
      .executeTakeFirst();
    if (manifest === undefined) {
      await scope
        .insertInto('coverage_manifests', {
          turn_id: input.turnId,
          files: JSON.stringify(input.manifest),
        })
        .execute();
    }

    for (const f of input.findings) {
      const existing = await scope
        .selectFrom('session_findings')
        .select(['id', 'external_id'])
        .where('turn_id', '=', input.turnId)
        .where('fingerprint', '=', f.fingerprint)
        .executeTakeFirst();
      if (existing === undefined) {
        await scope
          .insertInto('session_findings', {
            session_id: input.sessionId,
            turn_id: input.turnId,
            reviewer_version_id: input.reviewerVersionId,
            fingerprint: f.fingerprint,
            category: f.category,
            severity: f.severity,
            file: f.path,
            line: f.line,
            start_line: f.startLine,
            anchor_hash: f.anchorHash,
            evidence: JSON.stringify({ text: f.evidence, title: f.title, body: f.body }),
            confidence: f.confidence,
            external_id: f.commentId === null ? null : String(f.commentId),
          })
          .execute();
      } else if (existing.external_id === null && f.commentId !== null) {
        await scope
          .update('session_findings', { external_id: String(f.commentId), updated_at: new Date() })
          .where('id', '=', existing.id)
          .execute();
      }

      // The repository's memory of the fingerprint, for recurrence and for the next review.
      const seen = await scope
        .selectFrom('finding_fingerprints')
        .select('fingerprint')
        .where('repository_id', '=', session.repository_id)
        .where('fingerprint', '=', f.fingerprint)
        .executeTakeFirst();
      if (seen === undefined) {
        await scope
          .insertInto('finding_fingerprints', {
            repository_id: session.repository_id,
            fingerprint: f.fingerprint,
            category: f.category,
            path: f.path,
            anchor_hash: f.anchorHash,
            first_seen_turn_id: input.turnId,
            last_state: 'open',
          })
          .execute();
      } else {
        await scope
          .update('finding_fingerprints', { updated_at: new Date() })
          .where('repository_id', '=', session.repository_id)
          .where('fingerprint', '=', f.fingerprint)
          .execute();
      }
    }

    await scope
      .update('pr_sessions', {
        state: 'active',
        last_turn_at: new Date(),
        needs_human_reason: null,
      })
      .where('id', '=', input.sessionId)
      .execute();
    // Audited once: a retried publish records the same rows and adds no second audit row.
    if (manifest === undefined) {
      await appendAudit(scope, {
        actorType: 'system',
        action: 'review.recorded',
        targetType: 'session_turn',
        targetId: input.turnId,
        turnId: input.turnId,
        after: { findings: input.findings.length, files: input.manifest.length },
      });
    }
    return { findings: input.findings.length, manifestFiles: input.manifest.length };
  });
}
