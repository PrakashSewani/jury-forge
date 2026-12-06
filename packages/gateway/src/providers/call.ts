// One provider call through the egress module, with its failures mapped to the safe taxonomy
// (errors.ts). The URL, the headers, and the body never reach an error message or a log.

import {
  type Egress,
  type EgressInit,
  EgressRefusal,
  type EgressResponse,
  EgressTransportError,
} from '../egress/index.ts';
import { ProviderError } from './errors.ts';

export async function callProvider(
  egress: Egress,
  url: string,
  init: EgressInit,
): Promise<EgressResponse> {
  try {
    return await egress.request(url, init);
  } catch (error) {
    if (error instanceof EgressRefusal) {
      throw new ProviderError(
        'provider_egress_refused',
        `The address was refused (${error.reason}).`,
        {
          detail: error.reason,
        },
      );
    }
    if (error instanceof EgressTransportError) {
      if (error.code === 'timeout') {
        throw new ProviderError('provider_timeout', 'The provider did not answer in time.');
      }
      if (error.code === 'too_large') {
        throw new ProviderError('provider_response_too_large', 'The provider answer is too large.');
      }
      throw new ProviderError('provider_unreachable', 'The provider could not be reached.', {
        detail: error.detail,
      });
    }
    throw error;
  }
}

/** A non-2xx answer as a taxonomy error; `modelsRoute` marks the `/models` call (404 means no catalog). */
export function statusError(status: number, modelsRoute: boolean): ProviderError {
  if (status === 401 || status === 403) {
    return new ProviderError('provider_auth_failed', 'The provider refused the key.', { status });
  }
  if (modelsRoute && (status === 404 || status === 405 || status === 410)) {
    return new ProviderError(
      'provider_no_models_endpoint',
      'This provider does not expose a model catalog. Use a provider that does.',
      { status },
    );
  }
  if (status === 429) {
    return new ProviderError('provider_rate_limited', 'The provider is rate limiting this key.', {
      status,
    });
  }
  if (status >= 500) {
    return new ProviderError('provider_server_error', 'The provider reported an error.', {
      status,
    });
  }
  return new ProviderError('provider_bad_response', `The provider answered with HTTP ${status}.`, {
    status,
  });
}

export function parseJson(response: EgressResponse): unknown {
  try {
    return JSON.parse(response.body.toString('utf8'));
  } catch {
    throw new ProviderError('provider_bad_response', 'The provider answer is not JSON.', {
      status: response.status,
    });
  }
}

export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}
