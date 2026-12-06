// Request bodies of the setup listener (first-run-setup Stages 1 and 1.5; WP 1-15b). The token
// travels in the body of every setup POST until the owner claim disables it (owner decision
// 2026-11-29), never in a URL. Bodies come as JSON or as an HTML form, so a flag accepts a form's
// strings too. Shape only: the origin is parsed by `domain`, the token checked by the store.

import { z } from 'zod';

const token = z
  .string({ error: 'is required: the setup token' })
  .min(1, { error: 'is required: the setup token' })
  .max(256, { error: 'is too long to be a setup token' });

const flag = z
  .union([z.boolean(), z.enum(['true', 'false', 'on', 'off', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === 'on' || value === '1');

export const SetupTokenRequestSchema = z.object({ token });
export type SetupTokenRequest = z.infer<typeof SetupTokenRequestSchema>;

export const SetupOriginRequestSchema = z.object({
  token,
  /** `https://<host>`. Optional only when `PUBLIC_URL` freezes the origin. */
  origin: z.string().max(512, { error: 'is too long' }).optional(),
  /** "I terminate TLS in front" (ADR-0036): sets the TLS mode to `front`. */
  tls_front: flag.optional().default(false),
});
export type SetupOriginRequest = z.infer<typeof SetupOriginRequestSchema>;

/**
 * The owner's origin move after the App exists (ADR-0039; WP 1-16d). The signed-in session
 * authenticates it (and the form's CSRF token, checked before this), so there is no setup token.
 */
export const OriginMoveRequestSchema = z.object({
  origin: z.string({ error: 'is required' }).min(1, { error: 'is required' }).max(512, {
    error: 'is too long',
  }),
  /** "I terminate TLS in front" (ADR-0036), asked again for the new origin. */
  tls_front: flag.optional().default(false),
});
export type OriginMoveRequest = z.infer<typeof OriginMoveRequestSchema>;

/** Stage 2, manifest flow: optionally an organization to own the App (else the user). */
export const SetupManifestRequestSchema = z.object({
  token,
  owner: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().max(39, { error: 'is too long for a GitHub login' }).optional(),
  ),
});
export type SetupManifestRequest = z.infer<typeof SetupManifestRequestSchema>;

/** Stage 2, manual entry (GHES, no manifest): the App's id and credentials. */
export const SetupAppRequestSchema = z.object({
  token,
  app_id: z.coerce
    .number({ error: 'must be the App id, a number' })
    .int({ error: 'must be the App id, a number' })
    .positive({ error: 'must be the App id, a number' }),
  client_id: z.string().trim().min(1, { error: 'is required' }).max(64, { error: 'is too long' }),
  client_secret: z
    .string()
    .trim()
    .min(1, { error: 'is required' })
    .max(256, { error: 'is too long' }),
  webhook_secret: z
    .string()
    .min(16, { error: 'must be at least 16 characters' })
    .max(256, { error: 'is too long' }),
  // A 4096-bit PEM is about 3.3 KB; the setup listener takes bodies up to 8 KiB.
  private_key: z.string().min(1, { error: 'is required' }).max(6144, { error: 'is too long' }),
});
export type SetupAppRequest = z.infer<typeof SetupAppRequestSchema>;

/** The manifest callback's query: what GitHub sends back. */
export const ManifestCallbackQuerySchema = z.object({
  code: z.string().min(1).max(128),
  state: z.string().min(1).max(128),
});
export type ManifestCallbackQuery = z.infer<typeof ManifestCallbackQuerySchema>;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; problems: string[] };

export function parseSetupRequest<T>(schema: z.ZodType<T>, body: unknown): ParseResult<T> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    problems: result.error.issues.map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')} ${issue.message}` : issue.message,
    ),
  };
}
