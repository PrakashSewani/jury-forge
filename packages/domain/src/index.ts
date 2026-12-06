// Pure decision logic: fingerprint, anchor, chair, risk, budget, policy, JCS. No I/O.
// M1.1: canonical JSON (step input hashes) and the step retry policy (WP 1-11).
// M1.2: the public origin, the TLS modes, and a token bucket (WP 1-14); the setup state machine
// and the bootstrap-token pause (WP 1-15b); the GitHub App surface and manifest (WP 1-16a);
// the origin move's cap, re-auth freshness, and URLs (WP 1-16d).
// M1.3: provider kinds, base URLs, and model prices (WP 1-19); the capability probe's judgement and
// mode choice (WP 1-19a).
export { CanonicalJsonError, canonicalJson } from './canonical-json.ts';
export {
  type CancelReason,
  CHECK_NAME,
  type CheckPhase,
  type CheckRunView,
  checkRunView,
  failureText,
  type ProgressLinks,
  progressComment,
  progressMarker,
  REVIEW_ACTION_DESCRIPTION,
  REVIEW_ACTION_IDENTIFIER,
  REVIEW_ACTION_LABEL,
} from './check-run.ts';
export {
  APP_NAME_MAX,
  type AppManifest,
  type AppSurfaceDiff,
  buildManifest,
  checkFrontHookConfig,
  diffAppSurface,
  type FrontProofResult,
  isGithubLogin,
  MANIFEST_CALLBACK_PATH,
  type ManifestInput,
  manifestPostUrl,
  OAUTH_CALLBACK_PATH,
  oauthAuthorizeUrl,
  REQUIRED_EVENTS,
  REQUIRED_PERMISSIONS,
  surfaceMatches,
  WEBHOOK_PATH,
} from './github-app.ts';
export {
  INPUT_CONTEXT_SHARE,
  inputTokenCap,
  MAX_INPUT_TOKENS_PER_CALL,
  MAX_OUTPUT_TOKENS_PER_CALL,
  outputTokenCap,
  UNKNOWN_CONTEXT_INPUT_CAP,
} from './model-caps.ts';
export {
  hostOf,
  type Origin,
  type OriginRejection,
  type OriginResult,
  parseOrigin,
  TLS_MODES,
  type TlsMode,
} from './origin.ts';
export {
  appSettingsUrl,
  callbackUrl,
  type MoveCapResult,
  ORIGIN_MOVE_LIMIT,
  ORIGIN_MOVE_WINDOW_MS,
  originMoveCap,
  REAUTH_MAX_AGE_MS,
  reauthIsFresh,
  webhookUrl,
} from './origin-move.ts';
export {
  chooseMode,
  judgeMode,
  type ModeJudgement,
  type ModeOutcome,
  type ModeReason,
  PROBE_MODES,
  type ProbeBehaviour,
  type ProbeLimits,
  type ProbeMode,
  type ProbeRun,
  percentile,
  type RunFailure,
  summariseBehaviour,
} from './probe.ts';
export {
  type BaseUrlRejection,
  type BaseUrlResult,
  CATALOG_STALE_AFTER_MS,
  type CatalogFreshness,
  catalogFreshness,
  isProviderKind,
  normalizeBaseUrl,
  PROVIDER_KINDS,
  type ProviderKind,
  type ProviderRejection,
  type ProviderResolution,
  perTokenToPerMillion,
  presetOf,
  resolveProvider,
  WIRE_KINDS,
  type WireKind,
} from './providers.ts';
export {
  decideFailure,
  type FailureDecision,
  type FailureInput,
  type FailureKind,
  StepFailure,
} from './retry-policy.ts';
export {
  type Fallback,
  type ModelUnavailable,
  type RouteCandidate,
  type RouteEntry,
  type RouteResult,
  type RouteSkip,
  routeReviewers,
  type Selection,
  unavailableReason,
} from './router.ts';
export {
  type BudgetCounts,
  type BudgetDecision,
  type BudgetLimit,
  decideBudget,
  decideTrigger,
  handOffMessage,
  isSelf,
  MAX_AGENT_REPLIES_PER_THREAD,
  MAX_REPLY_TURNS_PER_USER_PER_HOUR,
  MAX_TURNS_PER_SESSION_GENERATION,
  type RepoPermission,
  type SelfIdentity,
  type SkipReason,
  type TriggerActor,
  type TriggerDecision,
  type TriggerFacts,
  type TriggerKind,
} from './safety.ts';
export {
  acceptsBootstrapToken,
  BOOTSTRAP_TOKEN_TTL_MS,
  canTransition,
  failureStartsPause,
  isSetupState,
  nextSetupStep,
  PAUSE_FAILURES,
  PAUSE_WINDOW_MS,
  SETUP_STATES,
  type SetupState,
  type SetupStep,
  type TokenEvent,
  type TokenLockout,
  tokenLockout,
} from './setup.ts';
export { createTokenBucket, type TokenBucket, takeToken } from './token-bucket.ts';
export {
  eventTime,
  type IntentKind,
  intentLabel,
  intentOf,
  isStale,
  REVIEW_ACTION,
  REVIEW_LABEL,
  type RepoRef,
  type Sender,
  WEBHOOK_MAX_AGE_MS,
  type WebhookIntent,
} from './webhook.ts';
export {
  MAX_BACKOFF_SECONDS,
  MIN_WRITE_INTERVAL_MS,
  SECONDARY_BACKOFF_BASE_SECONDS,
  writeBackoffSeconds,
} from './write-backoff.ts';
