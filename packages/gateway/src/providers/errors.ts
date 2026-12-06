// The safe error taxonomy for provider calls (provider-model-discovery §9: "provider errors are
// mapped to safe taxonomy codes; no raw body or headers in logs"). The message is ours: it never
// includes a response body, a header, or the key.

export type ProviderErrorCode =
  | 'invalid_key_format'
  | 'provider_auth_failed'
  | 'provider_no_models_endpoint'
  | 'provider_rate_limited'
  | 'provider_server_error'
  | 'provider_unreachable'
  | 'provider_timeout'
  | 'provider_response_too_large'
  | 'provider_bad_response'
  | 'provider_empty_catalog'
  | 'provider_check_failed'
  | 'provider_egress_refused';

export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly code: ProviderErrorCode;
  /** The HTTP status that led here, when there was one. */
  readonly status: number | null;
  /** The egress refusal reason or the system error code, when that is the cause. Never a body. */
  readonly detail: string | null;
  constructor(
    code: ProviderErrorCode,
    message: string,
    options: { status?: number | null; detail?: string | null } = {},
  ) {
    super(message);
    this.code = code;
    this.status = options.status ?? null;
    this.detail = options.detail ?? null;
  }
}
