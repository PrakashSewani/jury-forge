// The provider API's failure codes in words (provider-model-discovery §7). One table feeds both the error taxonomy
// (a request that failed) and the catalog's stored last error (a refresh that failed earlier): the code never shows.

export interface ProviderProblem {
  title: string;
  body: string;
  /** What reads in "The last refresh failed: …". */
  short: string;
  retry: boolean;
}

export const PROVIDER_PROBLEMS: Record<string, ProviderProblem> = {
  invalid_key_format: {
    title: 'That key cannot be used',
    body: 'It has a character a key cannot have. Paste it again, without spaces or line breaks.',
    short: 'the stored key has a character a key cannot have.',
    retry: false,
  },
  provider_auth_failed: {
    title: 'The provider refused the key',
    body: 'Check that the key is current and belongs to this provider, then replace it.',
    short: 'the provider refused the key.',
    retry: false,
  },
  provider_no_models_endpoint: {
    title: 'This server has no model list',
    body: 'It must answer a request for its models. Check the address, including any /v1 at the end.',
    short: 'the server has no model list at that address.',
    retry: false,
  },
  provider_empty_catalog: {
    title: 'The provider lists no models',
    body: 'The key may not have access to any model yet.',
    short: 'the provider listed no models.',
    retry: true,
  },
  provider_check_failed: {
    title: 'The check could not be completed',
    body: 'Try again; if it repeats, check the address and the key.',
    short: 'the check could not be completed.',
    retry: true,
  },
  provider_egress_refused: {
    title: 'This instance’s network rules blocked the provider',
    body: 'Allow the provider’s address in the instance’s network settings, then try again.',
    short: 'this instance’s network rules blocked the provider.',
    retry: false,
  },
  provider_rate_limited: {
    title: 'The provider is limiting requests',
    body: 'Wait a moment, then try again.',
    short: 'the provider is limiting requests.',
    retry: true,
  },
  provider_server_error: {
    title: 'The provider had an error',
    body: 'It is not something you did. Try again in a few minutes.',
    short: 'the provider had an error.',
    retry: true,
  },
  provider_unreachable: {
    title: 'The provider could not be reached',
    body: 'Check the address, and that this instance can reach it, then try again.',
    short: 'the provider could not be reached.',
    retry: true,
  },
  provider_timeout: {
    title: 'The provider did not answer in time',
    body: 'Try again; if it repeats, the server may be overloaded.',
    short: 'the provider did not answer in time.',
    retry: true,
  },
  provider_response_too_large: {
    title: 'The provider’s answer was too large',
    body: 'The address may not be a model server.',
    short: 'the provider’s answer was too large.',
    retry: false,
  },
  provider_bad_response: {
    title: 'The provider’s answer could not be read',
    body: 'The address may not be an API of the kind you chose.',
    short: 'the provider’s answer could not be read.',
    retry: false,
  },
  provider_name_taken: {
    title: 'That name is taken',
    body: 'Another provider already has it. Choose a different name.',
    short: 'the name is taken.',
    retry: false,
  },
  key_required: {
    title: 'This kind of provider needs a key',
    body: 'Paste the API key.',
    short: 'a key is required.',
    retry: false,
  },
  origin_invalid: {
    title: 'That address is not valid',
    body: 'Use an address like https://models.example.com/v1.',
    short: 'the address is not valid.',
    retry: false,
  },
  base_url_required: {
    title: 'This kind of provider needs an address',
    body: 'Enter the server’s address.',
    short: 'an address is required.',
    retry: false,
  },
};

export function providerErrorCopy(code: string): string {
  return (
    PROVIDER_PROBLEMS[code]?.short ??
    'the provider could not be asked. Verify it again, and check its address and key.'
  );
}
