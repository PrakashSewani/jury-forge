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
