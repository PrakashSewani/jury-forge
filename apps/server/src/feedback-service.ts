// The owner's feedback API on findings (ai-pipeline.md §15; WP 1-38). Owner only, with the session cookie; a verdict
// also needs the exact Origin and the CSRF token. In the single-operator MVP the owner is the only user
// (ADR-0028); a refused attempt by another signed-in session is audited. A verdict is a signal: it never changes a
// finding's status or resolves a thread.

import {
  type FeedbackRequest,
  FeedbackRequestSchema,
  parseSetupRequest,
} from '@jury-forge/contracts';
import {
  type FeedbackView,
  FindingNotFoundError,
  instanceOrgId,
  listFeedback,
  recordFeedback,
  type Store,
} from '@jury-forge/store';
import type { AuthService } from './auth-service.ts';
import { authorizeOwnerAction } from './provider-access.ts';
import { SetupProblem } from './setup-service.ts';

type Form = { body: unknown; origin: string | undefined };
export interface FeedbackContext {
  ip?: string | null;
  requestId?: string | null;
}

export interface FeedbackJson {
  id: string;
  finding_id: string;
  verdict: string;
  reason: string | null;
  source: string;
  login: string | null;
  created_at: string;
}

const view = (f: FeedbackView): FeedbackJson => ({
  id: f.id,
  finding_id: f.findingId,
  verdict: f.verdict,
  reason: f.reason,
  source: f.source,
  login: f.login,
  created_at: f.createdAt.toISOString(),
});

/** A finding id is a UUID; anything else is not a finding, and never reaches the database. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new SetupProblem(404, 'finding_not_found', 'No such finding.');

export class FeedbackService {
  readonly #store: Store;
  readonly #auth: Pick<AuthService, 'requireOwner' | 'requireFreshOwner' | 'session'>;

  constructor(options: {
    store: Store;
    auth: Pick<AuthService, 'requireOwner' | 'requireFreshOwner' | 'session'>;
  }) {
    this.#store = options.store;
    this.#auth = options.auth;
  }

  async record(
    token: string | undefined,
    findingId: string,
    form: Form,
    context: FeedbackContext,
  ): Promise<{ feedback: FeedbackJson; changed: boolean }> {
    const session = await authorizeOwnerAction(this.#auth, this.#store, {
      action: 'finding.feedback',
      level: 'owner',
      token,
      form,
      context,
    });
    if (!UUID.test(findingId)) throw notFound();
    const parsed = parseSetupRequest<FeedbackRequest>(FeedbackRequestSchema, form.body);
    if (!parsed.ok) {
      throw new SetupProblem(
        400,
        'invalid_request',
        `The request is not valid: ${parsed.problems.join('; ')}.`,
        { problems: parsed.problems },
      );
    }
    try {
      const out = await recordFeedback(this.#store, await instanceOrgId(this.#store), {
        findingId,
        userId: session.user.userId,
        verdict: parsed.value.verdict,
        reason: parsed.value.reason ?? null,
        ...context,
      });
      return { feedback: view(out.feedback), changed: out.changed };
    } catch (error) {
      if (error instanceof FindingNotFoundError) throw notFound();
      throw error;
    }
  }

  async list(token: string | undefined, findingId: string): Promise<{ feedback: FeedbackJson[] }> {
    await this.#auth.requireOwner(token);
    if (!UUID.test(findingId)) throw notFound();
    const rows = await listFeedback(this.#store, await instanceOrgId(this.#store), findingId);
    if (rows === null) throw notFound();
    return { feedback: rows.map(view) };
  }
}
