// Every comment on a reviewed pull request is kept as context (ADR-0024 sections 1 and 3; WP 1-35): the first
// body and each edit, as versions, whoever wrote it. Whether a comment starts a turn is the safety core's
// decision (trigger-gate.ts), made separately; a stranger's comment is stored here and never answered.
// A comment on a pull request with no review yet has no session to belong to and is not kept.

import { isSelf, type SelfIdentity, type WebhookIntent } from '@jury-forge/domain';
import {
  ensureThreadForComment,
  findSession,
  type ObservedMessage,
  observeMessage,
  readGithubApp,
  type Store,
} from '@jury-forge/store';

type ReplyIntent = Extract<WebhookIntent, { kind: 'reply' }>;

export interface ObserveDeps {
  store: Store;
  /** The App's identity, to tell its own comments from everyone else's; defaults to the stored App. */
  selfIdentity?: () => Promise<SelfIdentity | null>;
}

export async function observeReply(
  deps: ObserveDeps,
  orgId: string,
  intent: ReplyIntent,
): Promise<
  | (ObservedMessage & {
      sessionId: string;
      generation: number;
      threadId: string | null;
      role: 'user' | 'agent';
    })
  | null
> {
  if (intent.body === null || intent.commentId === null) return null;
  const session = await findSession(deps.store, orgId, {
    installationExternalId: intent.installationId,
    repositoryExternalId: intent.repo.externalId,
    prNumber: intent.prNumber,
  });
  if (session === null) return null;
  const self = deps.selfIdentity
    ? await deps.selfIdentity()
    : await readGithubApp(deps.store).then((app) =>
        app === null ? null : { appId: app.appId, slug: app.slug },
      );
  const ours =
    self !== null &&
    isSelf({
      actor: {
        login: intent.sender.login,
        type: intent.sender.type,
        id: intent.sender.id,
        association: null,
        permission: null,
      },
      self,
      performedViaAppId: intent.performedViaAppId,
    });
  // A reply in one of our findings' threads belongs to that thread, made the first time anyone replies in it.
  const thread = await ensureThreadForComment(
    deps.store,
    orgId,
    session.sessionId,
    intent.inReplyToId ?? intent.commentId,
  );
  const threadId = thread?.threadId ?? null;
  const observed = await observeMessage(deps.store, orgId, {
    sessionId: session.sessionId,
    githubCommentId: intent.commentId,
    authorLogin: intent.sender.login,
    role: ours ? 'agent' : 'user',
    body: intent.body,
    threadId,
  });
  return {
    ...observed,
    sessionId: session.sessionId,
    generation: session.generation,
    threadId,
    role: ours ? 'agent' : 'user',
  };
}
