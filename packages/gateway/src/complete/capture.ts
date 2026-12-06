// The exchanges of one model call, as the turn's record keeps them (technical-approach §3.4: "every
// request and response is stored redacted for the receipt"). A `fetch` wrapper copies each request
// body and response body as text, so the gateway records exactly what crossed the wire. The key is a
// header and is never in a body; headers are never captured. A redaction hook (WP 1-22) is applied
// to the copy before it is kept, and each copy is capped so it fits an artefact.

export interface Exchange {
  /** The request body, redacted. */
  request: string;
  /** The response body, redacted. Empty when the call failed before an answer. */
  response: string;
  /** The HTTP status, or 0 when there was no answer. */
  status: number;
  /** Whether a redaction hook ran over these copies. */
  redacted: boolean;
  /** True when a copy was cut to fit the cap. */
  truncated: boolean;
  latencyMs: number;
}

/** An artefact holds 2 MiB (store); two copies and their markers fit well inside. */
export const MAX_CAPTURED_CHARS = 900_000;

export type Redact = (text: string) => string;

export interface Capture {
  fetch: typeof fetch;
  exchanges: Exchange[];
}

export function captureFetch(
  base: typeof fetch,
  options: { redact?: Redact; now?: () => number } = {},
): Capture {
  const exchanges: Exchange[] = [];
  const now = options.now ?? Date.now;
  const keep = (text: string): { text: string; truncated: boolean } => {
    const redacted = options.redact === undefined ? text : options.redact(text);
    return redacted.length > MAX_CAPTURED_CHARS
      ? { text: `${redacted.slice(0, MAX_CAPTURED_CHARS)}\n[truncated]`, truncated: true }
      : { text: redacted, truncated: false };
  };
  const wrapped = (async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const started = now();
    const body = typeof init?.body === 'string' ? init.body : '';
    let response: Response;
    try {
      response = await base(input, init);
    } catch (error) {
      const sent = keep(body);
      exchanges.push({
        request: sent.text,
        response: '',
        status: 0,
        redacted: options.redact !== undefined,
        truncated: sent.truncated,
        latencyMs: Math.max(0, now() - started),
      });
      throw error;
    }
    const text = await response.clone().text();
    const sent = keep(body);
    const received = keep(text);
    exchanges.push({
      request: sent.text,
      response: received.text,
      status: response.status,
      redacted: options.redact !== undefined,
      truncated: sent.truncated || received.truncated,
      latencyMs: Math.max(0, now() - started),
    });
    return response;
  }) as typeof fetch;
  return { fetch: wrapped, exchanges };
}
