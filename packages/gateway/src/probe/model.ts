// The language model the probe talks to: the AI SDK's own adapter for the endpoint, over the
// egress-backed `fetch`. This is the path a review will use (ADR-0026 §3.4), which is the point of
// probing through it (ADR-0029): the probe records the SDK version it ran with.
//
// Each endpoint has one adapter: `chat` is OpenAI-compatible Chat Completions, `messages` is the
// Anthropic Messages API. `responses` has no adapter yet, so a model that answers only there cannot
// be probed or bound.

import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { type Adapter, apiRoot } from '../providers/adapter.ts';
import type { Endpoint } from '../providers/types.ts';

export const PROBED_ENDPOINTS: readonly Endpoint[] = ['chat', 'messages'];

export interface ProbeModelInput {
  adapter: Adapter;
  endpoint: Endpoint;
  modelId: string;
  /** The provider key; null for a `local` server that takes none. */
  key: string | null;
  fetch: typeof fetch;
  /** The OpenAI-compatible adapter sends a JSON Schema only when it is told the server takes one. */
  nativeSchema: boolean;
}

export function probeModel(input: ProbeModelInput): LanguageModel {
  const baseURL = apiRoot(input.adapter);
  if (input.endpoint === 'messages') {
    // Always an explicit key: with none, the SDK reads ANTHROPIC_API_KEY from this process's
    // environment, which is not the operator's provider key and must never be sent anywhere.
    return createAnthropic({ baseURL, apiKey: input.key ?? 'not-needed', fetch: input.fetch })(
      input.modelId,
    );
  }
  if (input.endpoint === 'chat') {
    return createOpenAICompatible({
      name: 'jury-forge',
      baseURL,
      ...(input.key === null ? {} : { apiKey: input.key }),
      supportsStructuredOutputs: input.nativeSchema,
      fetch: input.fetch,
    })(input.modelId);
  }
  throw new Error(`The ${input.endpoint} endpoint has no adapter yet.`);
}
