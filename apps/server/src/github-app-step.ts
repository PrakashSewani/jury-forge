// Stage 2 of first-run-setup: create the GitHub App (WP 1-16a). It needs the stored origin and runs
// before the owner claim, because the claim uses the App's OAuth client.
//
// - Manifest flow (github.com): `POST /setup/api/github/manifest` (with the token) returns the
//   manifest, built from the stored origin, and GitHub's URL to post it to, with a single-use
//   10-minute `state` bound to the token. GitHub sends the browser back to the loopback setup
//   listener (owner decision 2026-11-29), on the same loopback `Host` it came from. The callback
//   uses the state once, converts the code, checks the App's permissions and events against the
//   pinned surface, seals the private key, client secret, and webhook secret under the master key,
//   and stores the App. If the surface does not match, nothing is stored and the operator is told
//   to delete the App on GitHub.
// - Manual entry (GHES, no manifest): the App id and credentials, verified by `GET /app` signed
//   with the App JWT. The client secret is first used by the OAuth claim (WP 1-16b), and the
//   webhook secret by the first signed delivery (the self-test).
// Secrets live in memory only until they are sealed; they are never logged or returned.

import { createHash, randomBytes } from 'node:crypto';
import {
  ManifestCallbackQuerySchema,
  parseSetupRequest,
  SetupAppRequestSchema,
  SetupManifestRequestSchema,
} from '@jury-forge/contracts';
import {
  AppKeyError,
  type MasterKey,
  parseAppPrivateKey,
  seal,
  signAppJwt,
} from '@jury-forge/crypto';
import {
  type AppManifest,
  type AppSurfaceDiff,
  buildManifest,
  diffAppSurface,
  isGithubLogin,
  MANIFEST_CALLBACK_PATH,
  manifestPostUrl,
  type SetupStep,
  surfaceMatches,
} from '@jury-forge/domain';
import {
  type AppSecretKind,
  consumeSetupIntent,
  createGithubApp,
  createSetupIntent,
  GithubAppExistsError,
  type GithubAppFacts,
  GithubAppStateError,
  instanceOrgId,
  readGithubApp,
  type Store,
} from '@jury-forge/store';
import {
  type AppInfo,
  convertManifest,
  GITHUB_API,
  GithubApiError,
  type GithubTransport,
  GithubUnreachableError,
  getAuthenticatedApp,
} from './github-client.ts';
import {
  parsed,
  SetupProblem,
  type SetupRequestContext,
  type SetupService,
} from './setup-service.ts';

export interface ManifestHandoff {
  /** Where the browser posts the manifest (form field `manifest`); carries `state`. */
  post_url: string;
  manifest: AppManifest;
  expires_at: string;
}

export interface AppCreated {
  app: { app_id: number; slug: string; owner: string; html_url: string; created_via: string };
  install_url: string;
  next_step: SetupStep | null;
}

export interface GithubAppStepOptions {
  store: Store;
  setup: Pick<SetupService, 'authorize' | 'nextStep'>;
  origin: { current(): Promise<{ origin: { url: string } | null }> };
  github: GithubTransport;
  masterKey: MasterKey;
  now?: () => number;
}

export class GithubAppStep {
  readonly #o: GithubAppStepOptions;

  constructor(options: GithubAppStepOptions) {
    this.#o = options;
  }

  /** `POST /setup/api/github/manifest`. `setupHost` is the request's (checked) loopback Host. */
  async startManifest(
    body: unknown,
    context: SetupRequestContext & { setupHost: string },
  ): Promise<ManifestHandoff> {
    const request = parsed(parseSetupRequest(SetupManifestRequestSchema, body));
    const { tokenId } = await this.#o.setup.authorize(request.token, context);
    const origin = await this.#precondition();
    const owner = request.owner ?? null;
    if (owner !== null && !isGithubLogin(owner)) {
      throw new SetupProblem(400, 'invalid_body', 'owner is not a GitHub organization login.');
    }
    const state = randomBytes(32).toString('base64url');
    const intent = await createSetupIntent(this.#o.store, {
      purpose: 'github_manifest',
      stateHash: sha256(state),
      tokenId,
    });
    const manifest = buildManifest({
      origin,
      redirectUrl: `http://${context.setupHost}${MANIFEST_CALLBACK_PATH}`,
    });
    return {
      post_url: `${manifestPostUrl(owner)}?state=${state}`,
      manifest,
      expires_at: intent.expiresAt.toISOString(),
    };
  }

  /** `GET /setup/github/manifest/callback?code&state`: GitHub's redirect after the App exists. */
  async completeManifest(query: unknown, context: SetupRequestContext): Promise<AppCreated> {
    const { code, state } = parsed(parseSetupRequest(ManifestCallbackQuerySchema, query));
    const used = await consumeSetupIntent(this.#o.store, {
      purpose: 'github_manifest',
      stateHash: sha256(state),
      ip: context.ip,
      requestId: context.requestId,
    });
    if (!used.ok) {
      throw new SetupProblem(
        400,
        'setup_intent_invalid',
        'This GitHub link is not valid any more. Start the GitHub App step again from setup.',
        { reason: used.reason },
      );
    }
    let converted: Awaited<ReturnType<typeof convertManifest>>;
    try {
      converted = await convertManifest(this.#o.github, code);
    } catch (error) {
      throw githubProblem(error);
    }
    this.#checkSurface(converted);
    return this.#store(
      converted,
      {
        pem: converted.pem,
        clientSecret: converted.clientSecret,
        webhookSecret: converted.webhookSecret,
      },
      'manifest',
      { type: 'setup_intent', id: used.intentId },
      context,
    );
  }

  /** `POST /setup/api/github/app`: manual entry, verified with GitHub before anything is stored. */
  async enterApp(body: unknown, context: SetupRequestContext): Promise<AppCreated> {
    const request = parsed(parseSetupRequest(SetupAppRequestSchema, body));
    const { tokenId } = await this.#o.setup.authorize(request.token, context);
    await this.#precondition();
    let key: ReturnType<typeof parseAppPrivateKey>;
    try {
      key = parseAppPrivateKey(request.private_key);
    } catch (error) {
      if (error instanceof AppKeyError) {
        throw new SetupProblem(422, 'private_key_invalid', error.message);
      }
      throw error;
    }
    const nowSeconds = Math.floor((this.#o.now ?? Date.now)() / 1000);
    let info: AppInfo;
    try {
      info = await getAuthenticatedApp(this.#o.github, signAppJwt(key, request.app_id, nowSeconds));
    } catch (error) {
      if (error instanceof GithubApiError && (error.status === 401 || error.status === 404)) {
        throw new SetupProblem(
          422,
          'app_credentials_refused',
          'GitHub refused this App id and private key. Check both on the App settings page.',
        );
      }
      throw githubProblem(error);
    }
    if (info.id !== request.app_id || info.clientId !== request.client_id) {
      throw new SetupProblem(
        422,
        'app_mismatch',
        'The client id does not belong to this App. Copy it from the same App settings page.',
      );
    }
    this.#checkSurface(info);
    return this.#store(
      info,
      {
        pem: request.private_key,
        clientSecret: request.client_secret,
        webhookSecret: request.webhook_secret,
      },
      'manual',
      { type: 'bootstrap_token', id: tokenId },
      context,
    );
  }

  /** The origin must be stored (the manifest records it), and no App may exist yet. */
  async #precondition(): Promise<string> {
    const { origin } = await this.#o.origin.current();
    if (origin === null) {
      throw new SetupProblem(
        409,
        'setup_step_out_of_order',
        'Set the origin first: the GitHub App records its URLs.',
      );
    }
    if ((await readGithubApp(this.#o.store)) !== null) {
      throw new SetupProblem(409, 'github_app_exists', 'A GitHub App is already set up.');
    }
    return origin.url;
  }

  #checkSurface(app: AppInfo): void {
    const diff: AppSurfaceDiff = diffAppSurface(app.permissions, app.events);
    if (!surfaceMatches(diff)) {
      throw new SetupProblem(
        422,
        'app_surface_mismatch',
        'The App on GitHub does not have exactly the required permissions and events. Nothing was ' +
          'stored. Delete it on GitHub, or fix its permissions there, and try again.',
        {
          html_url: app.htmlUrl,
          missing_permissions: diff.missingPermissions,
          extra_permissions: diff.extraPermissions,
          missing_events: diff.missingEvents,
          extra_events: diff.extraEvents,
        },
      );
    }
  }

  async #store(
    app: AppInfo,
    secrets: { pem: string; clientSecret: string; webhookSecret: string },
    createdVia: 'manifest' | 'manual',
    actor: { type: string; id: string },
    context: SetupRequestContext,
  ): Promise<AppCreated> {
    try {
      parseAppPrivateKey(secrets.pem);
    } catch {
      throw new SetupProblem(
        502,
        'github_error',
        'GitHub returned a private key that does not parse.',
      );
    }
    const orgId = await instanceOrgId(this.#o.store);
    const sealOne = (kind: AppSecretKind, value: string) => {
      const sealed = seal(this.#o.masterKey, value, `${orgId}/${kind}`);
      return { ciphertext: sealed.ciphertext, wrappedDek: sealed.wrappedDek, keyId: sealed.keyId };
    };
    const facts: GithubAppFacts = {
      appId: app.id,
      slug: app.slug,
      clientId: app.clientId,
      ownerLogin: app.ownerLogin,
      ownerType: app.ownerType,
      htmlUrl: app.htmlUrl,
      apiBaseUrl: GITHUB_API,
      createdVia,
    };
    try {
      await createGithubApp(this.#o.store, {
        facts,
        sealed: {
          github_app_private_key: sealOne('github_app_private_key', secrets.pem),
          github_client_secret: sealOne('github_client_secret', secrets.clientSecret),
          github_webhook_secret: sealOne('github_webhook_secret', secrets.webhookSecret),
        },
        actor,
        ip: context.ip,
        requestId: context.requestId,
      });
    } catch (error) {
      if (error instanceof GithubAppExistsError) {
        throw new SetupProblem(409, 'github_app_exists', 'A GitHub App is already set up.');
      }
      if (error instanceof GithubAppStateError) {
        throw new SetupProblem(409, 'instance_claimed', 'This instance has an owner.');
      }
      throw error;
    }
    return {
      app: {
        app_id: app.id,
        slug: app.slug,
        owner: app.ownerLogin,
        html_url: app.htmlUrl,
        created_via: createdVia,
      },
      install_url: `${app.htmlUrl}/installations/new`,
      next_step: await this.#o.setup.nextStep('bootstrapping'),
    };
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** A known GitHub failure as a SetupProblem; anything else is returned as is, to be logged. */
function githubProblem(error: unknown): unknown {
  if (error instanceof GithubUnreachableError) {
    return new SetupProblem(503, 'github_unreachable', `${error.message}. Check outbound HTTPS.`);
  }
  if (error instanceof GithubApiError) {
    return new SetupProblem(502, 'github_refused', error.message, { github_status: error.status });
  }
  return error;
}
