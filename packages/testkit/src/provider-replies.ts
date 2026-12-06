// Provider answers as the two wire formats send them, for the contract tests of `complete()`.
// These are written from the providers' API references (Chat Completions with its usual extra fields:
// `system_fingerprint`, `service_tier`, cached-token details, OpenRouter's `provider` and `cost`;
// the Anthropic Messages API with `cache_creation_input_tokens` and `service_tier`), not recorded from
// a live account: no key was used to make them. A live smoke test per provider kind is the nightly job
// of technical-approach §18, never a contributor gate.

export interface Reply {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

const chatEnvelope = (
  message: Record<string, unknown>,
  finish: string,
  extra: Record<string, unknown> = {},
) => ({
  id: 'chatcmpl-9x2',
  object: 'chat.completion',
  created: 1796550000,
  model: 'test-model',
  system_fingerprint: 'fp_44709d6fcb',
  service_tier: 'default',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', refusal: null, ...message },
      logprobs: null,
      finish_reason: finish,
    },
  ],
  usage: {
    prompt_tokens: 812,
    completion_tokens: 96,
    total_tokens: 908,
    prompt_tokens_details: { cached_tokens: 128, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 32,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  },
  ...extra,
});

export const chat = {
  /** A forced tool call: the answer is the call's arguments. */
  tool: (value: unknown): Reply => ({
    status: 200,
    body: chatEnvelope(
      {
        content: null,
        tool_calls: [
          {
            id: 'call_a1',
            type: 'function',
            function: { name: 'json', arguments: JSON.stringify(value) },
          },
        ],
      },
      'tool_calls',
    ),
  }),
  /** The model answered in prose, not by calling the tool it was told to call. */
  toolProse: (): Reply => ({
    status: 200,
    body: chatEnvelope({ content: 'I would say the diff looks fine.' }, 'stop'),
  }),
  /** A JSON answer in the message content (the schema and prompt modes). */
  content: (text: string, finish = 'stop'): Reply => ({
    status: 200,
    body: chatEnvelope({ content: text }, finish),
  }),
  openrouter: (text: string): Reply => ({
    status: 200,
    body: chatEnvelope({ content: text }, 'stop', {
      provider: 'Example',
      usage: { prompt_tokens: 812, completion_tokens: 96, total_tokens: 908, cost: 0.00042 },
    }),
  }),
  unauthorized: (): Reply => ({
    status: 401,
    body: {
      error: {
        message: 'Incorrect API key provided.',
        type: 'invalid_request_error',
        param: null,
        code: 'invalid_api_key',
      },
    },
  }),
  rateLimited: (retryAfter = '17'): Reply => ({
    status: 429,
    headers: { 'retry-after': retryAfter },
    body: {
      error: {
        message: 'Rate limit reached.',
        type: 'tokens',
        param: null,
        code: 'rate_limit_exceeded',
      },
    },
  }),
  unavailable: (): Reply => ({
    status: 503,
    body: { error: { message: 'The engine is currently overloaded.', type: 'server_error' } },
  }),
  badRequest: (): Reply => ({
    status: 400,
    body: {
      error: {
        message: 'Unsupported parameter.',
        type: 'invalid_request_error',
        param: 'response_format',
        code: null,
      },
    },
  }),
};

const messageEnvelope = (content: unknown[], stop: string) => ({
  id: 'msg_01Xy',
  type: 'message',
  role: 'assistant',
  model: 'test-model',
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: {
    input_tokens: 700,
    output_tokens: 88,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 256,
    service_tier: 'standard',
  },
});

export const messages = {
  tool: (value: unknown): Reply => ({
    status: 200,
    body: messageEnvelope(
      [{ type: 'tool_use', id: 'toolu_01', name: 'json', input: value }],
      'tool_use',
    ),
  }),
  toolProse: (): Reply => ({
    status: 200,
    body: messageEnvelope([{ type: 'text', text: 'Looks fine to me.' }], 'end_turn'),
  }),
  text: (text: string, stop = 'end_turn'): Reply => ({
    status: 200,
    body: messageEnvelope([{ type: 'text', text }], stop),
  }),
  unauthorized: (): Reply => ({
    status: 401,
    body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
  }),
  rateLimited: (retryAfter = '17'): Reply => ({
    status: 429,
    headers: { 'retry-after': retryAfter },
    body: { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } },
  }),
  overloaded: (): Reply => ({
    status: 529,
    body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  }),
  badRequest: (): Reply => ({
    status: 400,
    body: { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } },
  }),
};
