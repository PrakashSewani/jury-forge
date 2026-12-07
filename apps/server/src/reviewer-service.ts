// The owner's API for the built-in reviewer and the instance's settings (WP 1-43; v1-ui "Reviewers" and "Settings").
// Owner only, with the session cookie; a change also needs the exact Origin and the CSRF token, and a refused attempt by
// another signed-in session is audited. The reviewer's model is chosen from a provider's catalog by its id: a model that is
// not in a catalog cannot be named, so there is no free text to get wrong. Every change is audited by the store.

import { parseSetupRequest } from '@jury-forge/contracts';
import {
  type InstanceSettings,
  instanceOrgId,
  listProviderModels,
  listProviders,
  MAX_ARTEFACT_DAYS,
  MAX_REVIEWER_INSTRUCTIONS,
  MIN_ARTEFACT_DAYS,
  ReviewerSaveError,
  type ReviewerView,
  readBuiltInReviewer,
  readSettings,
  SettingsError,
  type Store,
  saveBuiltInReviewer,
  saveSettings,
} from '@jury-forge/store';
import { z } from 'zod';
import type { AuthService } from './auth-service.ts';
import { authorizeOwnerAction } from './provider-access.ts';
import { SetupProblem } from './setup-service.ts';
import { readTry, startTry, type TryDeps } from './try-review.ts';

type Form = { body: unknown; origin: string | undefined };
export interface OwnerContext {
  ip?: string | null;
  requestId?: string | null;
}
type Auth = Pick<AuthService, 'requireOwner' | 'requireFreshOwner' | 'session'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ReviewerRequest = z.object({
  provider_model_id: z.string({ error: 'is required' }).regex(UUID, { error: 'is not a model id' }),
  instructions: z.preprocess(
    (v) => (v === '' ? null : v),
    z
      .string({ error: 'must be text' })
      .max(MAX_REVIEWER_INSTRUCTIONS + 2000, { error: 'is too long' })
      .nullable()
      .optional(),
  ),
});
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const TryRequest = z.object({
  repo: z
    .string({ error: 'is required' })
    .trim()
    .regex(REPO, { error: 'must look like owner/name' }),
  pr: z.preprocess(
    (v) => (typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : v),
    z
      .number({ error: 'must be a pull request number' })
      .int({ error: 'must be a pull request number' })
      .min(1, { error: 'must be a pull request number' }),
  ),
});
const SettingsRequest = z.object({
  artefact_days: z.preprocess(
    (v) => (typeof v === 'string' && /^\d{1,4}$/.test(v) ? Number(v) : v),
    z
      .number({ error: 'must be a whole number of days' })
      .int({ error: 'must be a whole number of days' }),
  ),
});

const invalid = (problems: string[]) =>
  new SetupProblem(400, 'invalid_request', `The request is not valid: ${problems.join('; ')}.`, {
    problems,
  });

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

function reviewerJson(r: ReviewerView | null) {
  if (r === null) return null;
  return {
    id: r.reviewerId,
    slug: r.slug,
    name: r.name,
    status: r.status,
    versions: r.versions,
    version:
      r.version === null
        ? null
        : {
            number: r.version.number,
            instructions: r.version.instructions,
            created_at: iso(r.version.createdAt),
            created_by: r.version.createdBy,
            model:
              r.version.model === null
                ? null
                : {
                    provider_model_id: r.version.model.providerModelId,
                    provider_id: r.version.model.providerId,
                    provider_name: r.version.model.providerName,
                    model_id: r.version.model.modelId,
                    display_name: r.version.model.displayName,
                    context_window: r.version.model.contextWindow,
                    status: r.version.model.status,
                  },
          },
  };
}

const settingsJson = (s: InstanceSettings) => ({
  artefact_days: s.artefactDays,
  version: s.version,
  updated_at: iso(s.updatedAt),
  updated_by: s.updatedBy,
  limits: { min_artefact_days: MIN_ARTEFACT_DAYS, max_artefact_days: MAX_ARTEFACT_DAYS },
});

const REVIEWER_FAILURES: Record<string, [number, string]> = {
  model_not_found: [404, 'model_not_found'],
  model_deprecated: [409, 'model_deprecated'],
  provider_disabled: [409, 'provider_disabled'],
  instructions_too_long: [422, 'instructions_too_long'],
  instructions_invalid: [422, 'instructions_invalid'],
};

export class ReviewerService {
  readonly #store: Store;
  readonly #auth: Auth;

  readonly #try: Omit<TryDeps, 'store'> | undefined;

  constructor(options: { store: Store; auth: Auth; tryReview?: Omit<TryDeps, 'store'> }) {
    this.#store = options.store;
    this.#auth = options.auth;
    this.#try = options.tryReview;
  }

  /** Starts a dry run of the reviewer on a pull request (nothing is posted). */
  async tryStart(token: string | undefined, form: Form, context: OwnerContext) {
    const session = await authorizeOwnerAction(this.#auth, this.#store, {
      action: 'reviewer.try',
      level: 'owner',
      token,
      form,
      context,
    });
    const parsed = parseSetupRequest(TryRequest, form.body);
    if (!parsed.ok) throw invalid(parsed.problems);
    if (this.#try === undefined)
      throw new SetupProblem(503, 'github_app_unset', 'This instance has no GitHub App yet.');
    const started = await startTry(
      { store: this.#store, ...this.#try },
      await instanceOrgId(this.#store),
      {
        repo: parsed.value.repo,
        prNumber: parsed.value.pr,
        actor: { login: session.user.login, githubId: session.user.githubId },
      },
    );
    switch (started.outcome) {
      case 'started':
        return { turn_id: started.turnId, session_id: started.sessionId };
      case 'no_app':
        throw new SetupProblem(503, 'github_app_unset', 'This instance has no GitHub App yet.');
      case 'repository_unknown':
        throw new SetupProblem(
          404,
          'repository_not_found',
          'Jury Forge is not installed on that repository.',
        );
      case 'pull_not_found':
        throw new SetupProblem(
          404,
          'pull_request_not_found',
          'There is no such pull request in that repository.',
        );
      case 'not_ready':
        throw new SetupProblem(409, 'reviewer_not_ready', 'The reviewer cannot run yet.', {
          fallback: started.fallback,
          reviewers: started.entries.map((e) => ({
            slug: e.slug,
            decision: e.decision,
            reason: e.reason ?? null,
          })),
        });
    }
  }

  /** What a dry run found so far, from its own steps. */
  async tryRead(token: string | undefined, turnId: string) {
    await this.#auth.requireOwner(token);
    if (!UUID.test(turnId)) throw new SetupProblem(404, 'try_not_found', 'No such dry run.');
    const found = await readTry(this.#store, await instanceOrgId(this.#store), turnId);
    if (found === null) throw new SetupProblem(404, 'try_not_found', 'No such dry run.');
    return {
      turn_id: found.turnId,
      session_id: found.sessionId,
      status: found.status,
      stop_reason: found.stopReason,
      repo: found.repo,
      pr_number: found.prNumber,
      head_sha: found.headSha,
      created_at: found.createdAt.toISOString(),
      finished_at: found.finishedAt?.toISOString() ?? null,
      tokens: found.tokens,
      summary: found.summary,
      coverage_line: found.coverageLine,
      clean_wording: found.cleanWording,
      findings: found.findings,
      suppressed: found.suppressed,
      counts: found.counts,
    };
  }

  /** The reviewer, and the catalog it may choose from: every available model of every provider that is not disabled. */
  async read(token: string | undefined) {
    await this.#auth.requireOwner(token);
    const orgId = await instanceOrgId(this.#store);
    const providers = (await listProviders(this.#store)).filter((p) => p.status !== 'disabled');
    const models: {
      provider_model_id: string;
      provider_id: string;
      provider_name: string;
      model_id: string;
      display_name: string | null;
      context_window: number | null;
      max_output: number | null;
    }[] = [];
    for (const provider of providers) {
      for (const m of await listProviderModels(this.#store, provider.id)) {
        if (m.status !== 'available') continue;
        models.push({
          provider_model_id: m.id,
          provider_id: provider.id,
          provider_name: provider.name,
          model_id: m.modelId,
          display_name: m.displayName,
          context_window: m.contextWindow,
          max_output: m.maxOutput,
        });
      }
    }
    return {
      reviewer: reviewerJson(await readBuiltInReviewer(this.#store, orgId)),
      models: models.slice(0, 2000),
      limits: { max_instructions: MAX_REVIEWER_INSTRUCTIONS },
    };
  }

  async save(token: string | undefined, form: Form, context: OwnerContext) {
    const session = await authorizeOwnerAction(this.#auth, this.#store, {
      action: 'reviewer.update',
      level: 'owner',
      token,
      form,
      context,
    });
    const parsed = parseSetupRequest(ReviewerRequest, form.body);
    if (!parsed.ok) throw invalid(parsed.problems);
    try {
      const out = await saveBuiltInReviewer(this.#store, {
        providerModelId: parsed.value.provider_model_id,
        instructions: parsed.value.instructions ?? null,
        actorUserId: session.user.userId,
        ...context,
      });
      return { changed: out.changed, reviewer: reviewerJson(out.reviewer) };
    } catch (error) {
      if (error instanceof ReviewerSaveError) {
        const [status, code] = REVIEWER_FAILURES[error.code] ?? [422, 'invalid_request'];
        throw new SetupProblem(status, code, error.message);
      }
      throw error;
    }
  }

  async settings(token: string | undefined) {
    await this.#auth.requireOwner(token);
    return settingsJson(await readSettings(this.#store));
  }

  async saveSettings(token: string | undefined, form: Form, context: OwnerContext) {
    const session = await authorizeOwnerAction(this.#auth, this.#store, {
      action: 'settings.update',
      level: 'owner',
      token,
      form,
      context,
    });
    const parsed = parseSetupRequest(SettingsRequest, form.body);
    if (!parsed.ok) throw invalid(parsed.problems);
    try {
      const out = await saveSettings(this.#store, {
        artefactDays: parsed.value.artefact_days,
        actorUserId: session.user.userId,
        ...context,
      });
      return { changed: out.changed, settings: settingsJson(out.settings) };
    } catch (error) {
      if (error instanceof SettingsError)
        throw new SetupProblem(422, 'settings_out_of_range', error.message);
      throw error;
    }
  }
}
