// What a posted reply leaves in the database (WP 1-36): the agent's own message in the thread, and each version it
// answered marked as answered by the turn. A port, so the pipeline never imports the store. Idempotent for a turn.

export interface RecordReplyInput {
  turnId: string;
  sessionId: string;
  threadId: string | null;
  /** The versions this reply answers (message_versions ids). */
  versionIds: readonly string[];
  /** The host's id of the comment the reply was posted as. */
  commentId: number;
  authorLogin: string;
  body: string;
}

export interface ReplyRecorder {
  record(orgId: string, input: RecordReplyInput): Promise<void>;
}
