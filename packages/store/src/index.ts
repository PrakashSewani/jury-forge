// Kysely repositories, SQL migrations, queue adapter (technical-approach §4).
// M1.1: the SQL migrations (WP 1-08), the tenant-scoped store with the artefact and audit
// repositories (WP 1-09), and the graphile-worker `JobQueue` adapter (WP 1-10).
// M1.2: the readiness checks behind `/readyz` (WP 1-13); the stored origin (WP 1-14); the master-key probe (WP 1-15a);
// the setup state and the bootstrap token (WP 1-15b); the GitHub App record and setup intents (WP 1-16a);
// the owner claim and user sessions (WP 1-16b); re-authentication and the origin move (WP 1-16d).
// M1.3: providers and their model catalogs (WP 1-19); capability probes and the binding gate
// (WP 1-19a).
export {
  ARTEFACT_KINDS,
  ARTEFACT_MAX_BYTES,
  ArtefactError,
  type ArtefactKind,
  getArtefact,
  type NewArtefact,
  putArtefact,
  type StoredArtefact,
} from './artefacts.ts';
export { type AuditEvent, appendAudit } from './audit.ts';
export {
  type ActiveSession,
  type ClaimInput,
  claimInstance,
  readOwner,
  revokeSession,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  type SessionUser,
  signIn,
  stampReauth,
  useSession,
} from './auth.ts';
export {
  type CheckRunRow,
  CLAIM_STALE_MS,
  type Claim,
  claimCheckRun,
  readCheckRun,
  recordCheckRunId,
  recordCheckView,
  recordProgressComment,
} from './check-runs.ts';
export {
  type ActiveRepository,
  failStuckTurns,
  hasHandledHead,
  hasRefusal,
  listActiveRepositories,
  type ReportTarget,
  readReportTarget,
  type StuckTurn,
} from './crons.ts';
export { DatabaseUrlError, type ReadFile, resolveDatabaseUrl } from './database-url.ts';
export type { DB } from './db.generated.ts';
export {
  OVERDUE_AFTER_SECONDS,
  POOL_SILENT_AFTER_SECONDS,
  type QueueStatus,
  readQueueStatus,
  readSetupStartedAt,
  type WorkerPoolStatus,
} from './diagnostics.ts';
export {
  type FeedbackInput,
  type FeedbackView,
  FindingNotFoundError,
  listFeedback,
  recordFeedback,
} from './feedback.ts';
export { recordPublishedReview } from './findings.ts';
export {
  type AppSecretKind,
  type CreateGithubApp,
  createGithubApp,
  GITHUB_APP_SETTING_KEY,
  GithubAppError,
  GithubAppExistsError,
  type GithubAppFacts,
  type GithubAppRecord,
  GithubAppStateError,
  readAppSecret,
  readGithubApp,
} from './github-app.ts';
export {
  type FrontProof,
  GITHUB_BASE_URL,
  InstallationBeforeClaimError,
  InstallationError,
  InstallationSelectedError,
  readActiveInstallation,
  readWebhookCheck,
  recordFrontProof,
  recordVerifiedDelivery,
  recordWebhookRequest,
  type SelectedInstallation,
  selectInstallation,
  type VerifiedDelivery,
  WEBHOOK_CHECK_KEY,
  type WebhookCheck,
} from './github-setup.ts';
export {
  type Claimant,
  type ConsumeResult,
  consumeSetupIntent,
  createSetupIntent,
  IntentError,
  type IntentPurpose,
  type IntentRefusal,
  type NewIntent,
  SETUP_INTENT_TTL_MS,
} from './intents.ts';
export { ensureKeyProbe, type KeyProbe, readKeyProbe, type SealedRecord } from './key-probe.ts';
export {
  decideForVersion,
  findSession,
  listVersions,
  MessageStoreError,
  markVersionAnswered,
  type ObservedMessage,
  type ObserveMessage,
  observeMessage,
  threadOfComment,
  type VersionRow,
} from './messages.ts';
export {
  MIGRATIONS_DIR,
  MIGRATIONS_TABLE,
  type MigrateOptions,
  type MigrationDirection,
  migrate,
} from './migrations.ts';
export {
  instanceOrgId,
  ORIGIN_SETTING_KEY,
  OriginConflictError,
  type OriginSetting,
  OriginSettingError,
  type OriginWrite,
  readOriginSetting,
  writeOriginSetting,
} from './origin.ts';
export {
  auditHookUrl,
  type HookUrlAudit,
  moveOrigin,
  type OriginMoveInput,
  OriginMoveLimitError,
  type OriginMoveResult,
  type PendingOriginMove,
  readOriginMoveTimes,
  readPendingOriginMove,
} from './origin-move.ts';
export {
  type CurrentVersions,
  checkBindable,
  type FinishProbe,
  findModel,
  finishProbe,
  type GateReason,
  type GateResult,
  listProbes,
  PROBE_STALE_AFTER_MS,
  type ProbeModel,
  ProbeModelNotFoundError,
  ProbeNotFoundError,
  type ProbeRow,
  ProbeRunningError,
  type ProbeStatus,
  ProbeStoreError,
  readProbe,
  readProbeModel,
  type StartProbe,
  startProbe,
  sweepAbandonedProbes,
} from './probes.ts';
export {
  type CatalogEntry,
  type CreateProvider,
  createProvider,
  deleteProvider,
  EmptyCatalogError,
  listProviderModels,
  listProviders,
  type ModelRow,
  markProviderVerified,
  type PricingSourceStored,
  type ProviderAction,
  ProviderNameTakenError,
  ProviderNotFoundError,
  type ProviderRefusal,
  type ProviderRow,
  type ProviderStatus,
  ProviderStoreError,
  providerKeyContext,
  providerModelCounts,
  type RefreshCatalog,
  type RefreshFailure,
  type RefreshResult,
  type ReviewerRef,
  readProvider,
  readProviderKey,
  recordProviderRefusal,
  recordRefreshFailure,
  refreshCatalog,
  renameProvider,
  rotateProviderKey,
  setProviderStatus,
} from './providers.ts';
export { advanceGeneration, type PushOutcome, type SupersededTurn } from './pushes.ts';
export {
  FencedError,
  GraphileJobQueue,
  type GraphileJobQueueOptions,
  type QueueLogLevel,
  QueueUsageError,
  type ReleaseDeadWorkersOptions,
  type ReleasedPool,
  releaseDeadWorkers,
} from './queue.ts';
export {
  type ComponentState,
  checkReadiness,
  type ReadinessOptions,
  type StoreReadiness,
  shippedMigrations,
} from './readiness.ts';
export { ensureThreadForComment, recordPostedReply, upsertReplyTurn } from './replies.ts';
export {
  BUILT_IN_REVIEWER,
  checkInstructions,
  MAX_REVIEWER_INSTRUCTIONS,
  type ReviewerSaveCode,
  ReviewerSaveError,
  type ReviewerView,
  readBuiltInReviewer,
  saveBuiltInReviewer,
} from './reviewer-settings.ts';
export {
  BindingError,
  type BudgetScopes,
  budgetBlocked,
  lockAndReadTurnByDelivery,
  readRouteCandidates,
  readTurnByDelivery,
  type SetBinding,
  setBinding,
} from './router.ts';
export {
  type BudgetQuery,
  type BudgetStop,
  HOUR_MS,
  readBudgetCounts,
  recordBudgetStop,
  suppressedFingerprints,
} from './safety.ts';
export {
  DETAIL_LIMITS,
  listSessions,
  MAX_SESSION_PAGE,
  readSession,
  type SessionDetail,
  type SessionListItem,
  type SessionListQuery,
} from './sessions-read.ts';
export {
  ARTEFACT_DAYS_KEY,
  artefactRetentionMs,
  DEFAULT_ARTEFACT_DAYS,
  type InstanceSettings,
  MAX_ARTEFACT_DAYS,
  MIN_ARTEFACT_DAYS,
  readSettings,
  SettingsError,
  saveSettings,
} from './settings.ts';
export {
  type Actor,
  InstanceClaimedError,
  type IssueOptions,
  type IssueReason,
  type IssueResult,
  issueBootstrapToken,
  type RequestContext,
  readSetupState,
  readTokenStatus,
  SETUP_STATE_KEY,
  SetupStateError,
  SetupStepOutOfOrderError,
  type TokenStatus,
  type Transition,
  transitionSetupState,
  type VerifyOptions,
  type VerifyResult,
  verifyBootstrapToken,
} from './setup.ts';
export {
  type AuditDeleteReason,
  createStore,
  type InstanceScope,
  type InstanceTable,
  type Store,
  type StoreOptions,
  StoreUsageError,
  TENANT_TABLES,
  type TenantInsert,
  type TenantScope,
  type TenantTable,
  type TenantUpdate,
} from './store.ts';
export {
  listSessionsToSync,
  type SyncResult,
  syncFindingThreads,
  type ThreadState,
} from './thread-sync.ts';
export { createTurnStore } from './turns.ts';
export {
  type AcceptDelivery,
  type AcceptResult,
  acceptDelivery,
  type ClaimedDelivery,
  claimDelivery,
  finishDelivery,
  PAYLOAD_RETENTION_MS,
  type RepositoryFacts,
  readDelivery,
  setInstallationStatus,
  upsertRepositories,
} from './webhooks.ts';
export {
  readWriteGate,
  WriteGateError,
  type WriteGateOptions,
  writeGateFor,
} from './write-gate.ts';
