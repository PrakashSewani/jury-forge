// Request bodies of the provider API (provider-model-discovery §7; WP 1-19-2). Shape only: the kind
// and base URL are judged by `domain`, the key by the provider, the session and CSRF token before
// this. A body may come as JSON or as an HTML form.

import { z } from 'zod';

export const PROVIDER_KIND_VALUES = [
  'openai',
  'anthropic',
  'commandcode',
  'openrouter',
  'openai-compatible',
  'local',
] as const;

export const PROVIDER_NAME_MAX = 64;

/** A name an operator reads in a list: trimmed, one line, no control characters. */
const providerName = z
  .string({ error: 'is required' })
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, { error: 'is required' })
      .max(PROVIDER_NAME_MAX, { error: `is longer than ${PROVIDER_NAME_MAX} characters` })
      .refine((value) => !hasControlCharacter(value), { error: 'has a control character' }),
  );

const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

/** A key as typed. Its characters are checked where it is used (a header-unsafe key is refused). */
const apiKey = z
  .string({ error: 'must be text' })
  .min(1, { error: 'is empty' })
  .max(1024, { error: 'is too long to be a key' });

export const AddProviderRequestSchema = z.object({
  kind: z.enum(PROVIDER_KIND_VALUES, {
    error: `must be one of ${PROVIDER_KIND_VALUES.join(', ')}`,
  }),
  name: providerName,
  /** Left out for a kind that has one fixed host. */
  base_url: z.preprocess(
    emptyToUndefined,
    z.string().max(2048, { error: 'is too long' }).optional(),
  ),
  /** Optional only for a `local` server that takes no key. */
  api_key: z.preprocess(emptyToUndefined, apiKey.optional()),
});
export type AddProviderRequest = z.infer<typeof AddProviderRequestSchema>;

/** One change per request: a rename, a new key, or enabling and disabling. */
export const PatchProviderRequestSchema = z
  .object({
    name: z.preprocess(emptyToUndefined, providerName.optional()),
    api_key: z.preprocess(emptyToUndefined, apiKey.optional()),
    status: z.preprocess(emptyToUndefined, z.enum(['active', 'disabled']).optional()),
  })
  .refine(
    (value) =>
      [value.name, value.api_key, value.status].filter((field) => field !== undefined).length === 1,
    { error: 'change one thing at a time: name, api_key, or status' },
  );
export type PatchProviderRequest = z.infer<typeof PatchProviderRequestSchema>;

const flag = z
  .union([z.boolean(), z.enum(['true', 'false', 'on', 'off', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === 'on' || value === '1');

/**
 * Asking for a probe: without `confirm` the answer is only the estimate, so the owner sees what a
 * probe may cost before it runs (ADR-0029). `endpoint` is optional: the default is the model's
 * first route among those that can be probed.
 */
export const ProbeRequestSchema = z.object({
  confirm: flag.optional().default(false),
  endpoint: z.preprocess(emptyToUndefined, z.enum(['chat', 'responses', 'messages']).optional()),
});
export type ProbeRequest = z.infer<typeof ProbeRequestSchema>;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
