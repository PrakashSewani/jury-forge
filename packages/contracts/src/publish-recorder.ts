// What a published review leaves in the database (WP 1-34): the findings that stood, with the host's id for
// each inline comment, and the coverage manifest. A port, so the pipeline never imports the store. The
// implementation is idempotent for a turn: recording twice leaves one set of rows.

export interface RecordedFinding {
  fingerprint: string;
  anchorHash: string;
  path: string;
  line: number;
  startLine: number | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  /** What the finding said, kept so the agent can answer a reply to it later. */
  title: string;
  body: string;
  evidence: string;
  confidence: number;
  /** The host's id of the inline comment, or null for a finding listed in the review's body. */
  commentId: number | null;
}

export interface RecordedCoverage {
  path: string;
  state: string;
  reason: string | null;
  language: string;
  additions: number;
  deletions: number;
  tokens: number;
}

export interface RecordInput {
  turnId: string;
  sessionId: string;
  reviewerVersionId: string;
  findings: readonly RecordedFinding[];
  manifest: readonly RecordedCoverage[];
}

export interface PublishRecorder {
  record(orgId: string, input: RecordInput): Promise<void>;
}
