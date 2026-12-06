// The server's side of a reply turn (WP 1-36): what the reply step needs to know about its thread, where the
// reply is posted, and what is recorded once it is. The steps are in `pipeline`, which knows no store.

import type { ReplyRecorder } from '@jury-forge/contracts';
import { inputTokenCap } from '@jury-forge/domain';
import type { ReplyContext, ReplyTarget } from '@jury-forge/pipeline';
import {
  decideForVersion,
  listVersions,
  readGithubApp,
  readReportTarget,
  recordPostedReply,
  type Store,
} from '@jury-forge/store';

type Turn = { orgId: string; turnId: string; sessionId: string };

/** The App's slug; defaults to the stored App's. Tests pass one. */
export type SlugSource = () => Promise<string | null>;
const slugOf = (store: Store, source?: SlugSource): Promise<string | null> =>
  source !== undefined ? source() : readGithubApp(store).then((app) => app?.slug ?? null);

/** The thread a turn answers in, or null for a comment outside any thread. */
async function threadOf(store: Store, turn: Turn): Promise<string | null> {
  const row = await store
    .forOrg(turn.orgId)
    .selectFrom('session_turns')
    .select('thread_id')
    .where('id', '=', turn.turnId)
    .executeTakeFirst();
  return row?.thread_id ?? null;
}

/** What the agent said in a finding's own comment, from what publish recorded (older rows had only the quote). */
const findingText = (evidence: unknown): { title: string; body: string; quote: string } => {
  const e = (evidence ?? {}) as { text?: string; title?: string; body?: string };
  return { title: e.title ?? 'A finding', body: e.body ?? '', quote: e.text ?? '' };
};

export function replyContextLoaderFor(store: Store, source?: SlugSource) {
  return async (turn: Turn): Promise<ReplyContext | null> => {
    const scope = store.forOrg(turn.orgId);
    const slug = await slugOf(store, source);
    if (slug === null) return null;
    const threadId = await threadOf(store, turn);

    // The finding the thread is about, and so the reviewer that raised it: it answers its own reply.
    const finding =
      threadId === null
        ? undefined
        : await scope
            .selectFrom('session_findings')
            .select(['file', 'line', 'severity', 'category', 'evidence', 'reviewer_version_id'])
            .where('thread_id', '=', threadId)
            .executeTakeFirst();
    // A comment outside any thread is answered by the reviewer of the session's latest review.
    let versionId = finding?.reviewer_version_id ?? null;
    if (versionId === null) {
      const latest = await scope
        .selectFrom('session_turns')
        .select('config_snapshot')
        .where('session_id', '=', turn.sessionId)
        .where('intent', '=', 'review')
        .where('status', '=', 'completed')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      versionId =
        (latest?.config_snapshot as { reviewers?: { version_id: string | null }[] } | null)
          ?.reviewers?.[0]?.version_id ?? null;
    }
    if (versionId === null) return null;
    const reviewer = await scope
      .selectFrom('reviewer_versions')
      .innerJoin('reviewers', (join) =>
        join
          .onRef('reviewers.id', '=', 'reviewer_versions.reviewer_id')
          .onRef('reviewers.org_id', '=', 'reviewer_versions.org_id'),
      )
      .innerJoin('provider_models', (join) =>
        join
          .onRef('provider_models.id', '=', 'reviewer_versions.provider_model_id')
          .onRef('provider_models.org_id', '=', 'reviewer_versions.org_id'),
      )
      .select([
        'reviewers.slug as slug',
        'reviewer_versions.instructions as instructions',
        'reviewer_versions.provider_model_id as provider_model_id',
        'provider_models.context_window as window',
      ])
      .where('reviewer_versions.id', '=', versionId)
      .executeTakeFirst();
    if (reviewer === undefined || reviewer.provider_model_id === null) return null;

    // The thread, oldest first, each message as its latest version; a person's message is to be answered when
    // its latest version has not been and the rule says so.
    const messages = await (threadId === null
      ? scope.selectFrom('session_messages').where('thread_id', 'is', null)
      : scope.selectFrom('session_messages').where('thread_id', '=', threadId)
    )
      .select(['id', 'role', 'author_login'])
      .where('session_id', '=', turn.sessionId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const thread: ReplyContext['thread'] = [];
    for (const m of messages) {
      const versions = await listVersions(store, turn.orgId, m.id);
      const latest = versions.at(-1);
      if (latest === undefined) continue;
      const role = m.role === 'agent' ? 'agent' : 'user';
      const answer =
        role === 'user' &&
        (await decideForVersion(store, turn.orgId, latest.id, slug)) === 'answer';
      thread.push({
        author: m.author_login ?? 'unknown',
        role,
        version: latest.ordinal,
        body: latest.body,
        answer,
        versionId: latest.id,
      });
    }
    const text = finding === undefined ? null : findingText(finding.evidence);
    return {
      reviewer: {
        slug: reviewer.slug,
        versionId,
        providerModelId: reviewer.provider_model_id,
        inputCapTokens: inputTokenCap(reviewer.window),
        operatorNotes: reviewer.instructions,
      },
      finding:
        finding === undefined || text === null
          ? null
          : {
              path: finding.file,
              line: finding.line ?? 1,
              severity: finding.severity,
              category: finding.category,
              title: text.title,
              body: text.body,
              evidence: text.quote,
            },
      thread,
    };
  };
}

export function replyTargetLoaderFor(store: Store, source?: SlugSource) {
  return async (turn: Turn): Promise<ReplyTarget | null> => {
    const target = await readReportTarget(store, turn.orgId, turn.sessionId);
    const slug = await slugOf(store, source);
    if (target === null || slug === null) return null;
    const threadId = await threadOf(store, turn);
    const root =
      threadId === null
        ? null
        : await store
            .forOrg(turn.orgId)
            .selectFrom('session_findings')
            .select('external_id')
            .where('thread_id', '=', threadId)
            .executeTakeFirst();
    const [owner = '', name = ''] = target.fullName.split('/');
    return {
      repo: { installationId: target.installationExternalId, owner, name },
      prNumber: target.prNumber,
      rootCommentId: root?.external_id == null ? null : Number(root.external_id),
      threadId,
      botLogin: `${slug}[bot]`,
    };
  };
}

export function replyRecorderFor(store: Store): ReplyRecorder {
  return {
    record: (orgId, input) => recordPostedReply(store, orgId, input),
  };
}
