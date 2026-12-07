// What the sessions screens know without a browser: the API's shapes, the words for states, triggers, and stop reasons
// (never the codes), the progress strip, the timeline's order, the coverage summary, cost and duration, and which verdict is
// the signed-in person's. A finding's own text is shown as text only; nothing here builds markup from it.

export interface SessionListItem {
  id: string;
  repo: string;
  pr_number: number;
  pr_url: string;
  state: string;
  generation: number;
  needs_human_reason: string | null;
  created_at: string;
  activity_at: string;
  latest_turn: {
    id: string;
    status: string;
    stop_reason: string | null;
    trigger: string;
    intent: string | null;
  } | null;
  findings: { total: number; standing: number; critical: number };
}

export interface TurnJson {
  id: string;
  generation: number;
  trigger: string;
  intent: string | null;
  actor_login: string | null;
  status: string;
  stop_reason: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  tokens: number;
  cost_micros: number;
  route: { slug: string; decision: string; reason: string | null }[];
  steps: { step: string; ms: number; tokens: number }[];
  coverage: { path: string; state: string; reason: string | null }[] | null;
}

export interface FindingJson {
  id: string;
  turn_id: string;
  reviewer: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low' | string;
  category: string;
  file: string;
  line: number | null;
  status: string;
  confidence: number | null;
  title: string | null;
  body: string | null;
  evidence: string | null;
  comment_url: string | null;
  created_at: string;
  feedback: {
    id: string;
    verdict: string;
    reason: string | null;
    login: string | null;
    created_at: string;
  }[];
}

export interface MessageJson {
  id: string;
  thread_id: string | null;
  role: 'user' | 'agent' | 'system' | string;
  author: string | null;
  comment_url: string | null;
  body: string | null;
  versions: number;
  created_at: string;
}

export interface SessionDetailJson {
  session: {
    id: string;
    repo: string;
    pr_number: number;
    pr_url: string;
    state: string;
    generation: number;
    head_sha: string | null;
    needs_human_reason: string | null;
    created_at: string;
    last_turn_at: string | null;
  };
  turns: TurnJson[];
  findings: FindingJson[];
  messages: MessageJson[];
}

const STATE_WORDS: Record<string, string> = {
  created: 'Not reviewed yet',
  active: 'Active',
  waiting_for_user: 'Waiting for a person',
  resolved: 'Resolved',
  archived: 'Archived',
};
export const SESSION_STATES = Object.keys(STATE_WORDS);
export const stateWords = (state: string): string => STATE_WORDS[state] ?? 'In progress';

const TRIGGER_WORDS: Record<string, string> = {
  label: 'Review requested with the label',
  check_run: 'Review requested from the Check Run',
  ui: 'Review requested from this page',
  reply: 'A reply was answered',
  push: 'Pull request updated',
  policy: 'Started by a repository rule',
};
/** A dry run from the Reviewer page posts nothing, and says so. */
export const triggerWords = (trigger: string, intent: string | null = null): string =>
  intent === 'try'
    ? 'Dry run from the Reviewer page (nothing was posted)'
    : (TRIGGER_WORDS[trigger] ?? 'Started');

const STOP_WORDS: Record<string, string> = {
  generation_moved:
    'Stopped: a newer commit was pushed, so this review no longer matched the pull request.',
  coalesced: 'Folded into a newer request for the same pull request.',
  stuck: 'Stopped: it ran for too long without finishing.',
  orphaned: 'Stopped: its worker was lost.',
  thread_budget:
    'Stopped: this conversation reached its limit of agent replies; a person should take it from here.',
  session_budget: 'Stopped: this pull request reached its limit of agent turns.',
  user_budget: 'Stopped: this person reached the hourly limit of replies to answer.',
  provider_auth_failed: 'The model provider refused the key.',
  provider_rate_limited: 'The model provider was limiting requests.',
  provider_provider_unavailable: 'The model provider could not be reached.',
  provider_timeout: 'The model did not answer in time.',
  provider_egress_refused: 'This instance’s network rules blocked the provider.',
  provider_finish_length: 'The model ran out of room before it finished.',
  provider_invalid_output: 'The model’s answer could not be used.',
  provider_no_output: 'The model did not return a usable answer.',
  provider_over_input_cap: 'The change is larger than the model can read.',
  prompt_over_cap: 'The change is larger than the model can read.',
  forge_unavailable: 'GitHub could not be reached.',
  forge_access: 'GitHub refused access to the pull request.',
  forge_rejected: 'GitHub did not accept the request.',
  pr_not_found: 'The pull request could not be found.',
  pr_closed: 'The pull request was closed before the review could be posted.',
  head_moved: 'The pull request changed while the review ran, so nothing was posted.',
};
/** The words for why a turn stopped. An unknown reason is a general sentence, never the code. */
export const stopWords = (reason: string | null): string | null =>
  reason === null
    ? null
    : (STOP_WORDS[reason] ??
      'It stopped for a reason this page does not know yet. The audit log has the detail.');

export type Phase = 'queued' | 'in_progress' | 'completed' | 'failed' | 'stopped' | 'cancelled';

/** The progress strip: the same states as the Check Run (a live view of it, not a second status). */
export function phaseOf(status: string): Phase {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'budget_stopped':
      return 'stopped';
    case 'superseded':
      return 'cancelled';
    default:
      return 'in_progress';
  }
}
const PHASE_WORDS: Record<Phase, string> = {
  queued: 'Queued',
  in_progress: 'In progress',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped at a limit',
  cancelled: 'Cancelled: a newer commit',
};
export const phaseWords = (phase: Phase): string => PHASE_WORDS[phase];

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
export const severityRank = (s: string): number => SEVERITY_RANK[s] ?? 4;
export const SEVERITY_WORDS: Record<string, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

/** Standing findings first, most severe first, then by file and line. */
export function sortFindings(findings: readonly FindingJson[]): FindingJson[] {
  const standing = new Set(['open', 'fix_candidate', 'addressed', 'reopened']);
  return [...findings].sort(
    (a, b) =>
      Number(standing.has(b.status)) - Number(standing.has(a.status)) ||
      severityRank(a.severity) - severityRank(b.severity) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

const FINDING_STATUS_WORDS: Record<string, string> = {
  open: 'Open',
  fix_candidate: 'Probably fixed (to check)',
  verified_fixed: 'Verified fixed',
  outdated: 'Outdated',
  addressed: 'Addressed',
  dismissed: 'Dismissed',
  resolved: 'Resolved by a person',
  reopened: 'Reopened',
};
export const findingStatusWords = (status: string): string =>
  FINDING_STATUS_WORDS[status] ?? 'Open';

export const VERDICTS: { value: 'helpful' | 'wrong' | 'fixed' | 'duplicate'; label: string }[] = [
  { value: 'helpful', label: 'Helpful' },
  { value: 'wrong', label: 'Wrong' },
  { value: 'fixed', label: 'Fixed' },
  { value: 'duplicate', label: 'Duplicate' },
];

/** The signed-in person's verdict on a finding, or null. GitHub logins are not case-sensitive. */
export function myVerdict(finding: FindingJson, login: string): string | null {
  return (
    finding.feedback.find((f) => f.login !== null && f.login.toLowerCase() === login.toLowerCase())
      ?.verdict ?? null
  );
}

export type TimelineEvent =
  | { kind: 'turn'; at: string; turn: TurnJson; findings: FindingJson[] }
  | { kind: 'message'; at: string; message: MessageJson };

/** Turns and messages in the order they happened, each turn carrying the findings it raised. */
export function buildTimeline(
  detail: Pick<SessionDetailJson, 'turns' | 'findings' | 'messages'>,
): TimelineEvent[] {
  const events: TimelineEvent[] = [
    ...detail.turns.map(
      (turn): TimelineEvent => ({
        kind: 'turn',
        at: turn.created_at,
        turn,
        findings: sortFindings(detail.findings.filter((f) => f.turn_id === turn.id)),
      }),
    ),
    ...detail.messages.map(
      (message): TimelineEvent => ({ kind: 'message', at: message.created_at, message }),
    ),
  ];
  return events.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === 'turn' ? -1 : 1));
}

export function coverageSummary(coverage: TurnJson['coverage']): {
  reviewed: number;
  notReviewed: { path: string; state: string; reason: string | null }[];
} | null {
  if (coverage === null) return null;
  const reviewed = coverage.filter((f) => f.state === 'reviewed').length;
  return { reviewed, notReviewed: coverage.filter((f) => f.state !== 'reviewed') };
}

export const COVERAGE_WORDS: Record<string, string> = {
  reviewed: 'reviewed',
  summarised: 'only summarised (too large to read whole)',
  skipped: 'not reviewed',
  excluded: 'left out',
};
export const coverageWords = (state: string): string =>
  COVERAGE_WORDS[state] ?? 'not fully reviewed';

export function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return 'unknown';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${seconds % 60} s`;
}

/** Micro-dollars, or "cost not calculated" when none was recorded (tokens alone are not a price). */
export function formatCost(micros: number, tokens: number): string {
  if (micros <= 0) return tokens > 0 ? 'cost not calculated' : 'no cost';
  const dollars = micros / 1_000_000;
  return dollars < 0.01 ? `under $0.01` : `$${dollars.toFixed(2)}`;
}

export const turnDuration = (turn: Pick<TurnJson, 'started_at' | 'finished_at'>): number | null =>
  turn.started_at === null || turn.finished_at === null
    ? null
    : new Date(turn.finished_at).getTime() - new Date(turn.started_at).getTime();
