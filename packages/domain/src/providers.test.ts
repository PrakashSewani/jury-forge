import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_STALE_AFTER_MS,
  catalogFreshness,
  isProviderKind,
  normalizeBaseUrl,
  PROVIDER_KINDS,
  type ProviderKind,
  type ProviderRejection,
  perTokenToPerMillion,
  presetOf,
  resolveProvider,
} from './providers.ts';

describe('normalizeBaseUrl', () => {
  it.each([
    ['https://api.openai.com/v1', 'https://api.openai.com/v1', 'https://api.openai.com'],
    ['https://api.openai.com/v1/', 'https://api.openai.com/v1', 'https://api.openai.com'],
    ['  HTTPS://API.OpenAI.com/v1//  ', 'https://api.openai.com/v1', 'https://api.openai.com'],
    ['https://api.anthropic.com', 'https://api.anthropic.com', 'https://api.anthropic.com'],
    ['https://api.anthropic.com:443/', 'https://api.anthropic.com', 'https://api.anthropic.com'],
    ['http://localhost:11434', 'http://localhost:11434', 'http://localhost:11434'],
    [
      'http://host.docker.internal:8000/v1',
      'http://host.docker.internal:8000/v1',
      'http://host.docker.internal:8000',
    ],
    [
      'https://gw.example.com:8443/openai',
      'https://gw.example.com:8443/openai',
      'https://gw.example.com:8443',
    ],
  ])('accepts %j', (input, baseUrl, origin) => {
    expect(normalizeBaseUrl(input)).toEqual({ ok: true, baseUrl, origin });
  });

  it.each([
    ['', 'not_a_url'],
    ['api.openai.com/v1', 'not_a_url'],
    ['ftp://api.openai.com', 'not_http'],
    ['file:///etc/passwd', 'not_http'],
    ['https://user:pw@api.openai.com/v1', 'has_credentials'],
    ['https://user@api.openai.com/v1', 'has_credentials'],
    ['https://api.openai.com/v1?key=abc', 'has_query_or_fragment'],
    ['https://api.openai.com/v1?', 'has_query_or_fragment'],
    ['https://api.openai.com/v1#x', 'has_query_or_fragment'],
    ['https://api.openai.com/v1#', 'has_query_or_fragment'],
  ])('refuses %j as %s', (input, reason) => {
    expect(normalizeBaseUrl(input)).toEqual({ ok: false, reason });
  });
});

describe('resolveProvider', () => {
  it('fills in the base URL of the named hosted kinds', () => {
    expect(resolveProvider('openai', undefined)).toEqual({
      ok: true,
      kind: 'openai',
      wire: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      origin: 'https://api.openai.com',
    });
    expect(resolveProvider('anthropic', '')).toMatchObject({
      kind: 'anthropic',
      wire: 'anthropic_compatible',
    });
    expect(resolveProvider('commandcode', '  ')).toMatchObject({
      kind: 'commandcode',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
    });
    expect(resolveProvider('openrouter', undefined)).toMatchObject({
      kind: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
  });

  it('keeps a path of the named kind at its own origin', () => {
    expect(resolveProvider('openai', 'https://api.openai.com/v1/')).toMatchObject({
      ok: true,
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  it.each<[ProviderKind, string]>([
    ['openai', 'https://gw.example.com/v1'],
    ['openai', 'https://api.openai.com.evil.example/v1'],
    ['commandcode', 'https://api.openai.com/v1'],
    ['openrouter', 'https://openrouter.ai:8443/api/v1'],
  ])('refuses %s at another origin: %s', (kind, url) => {
    expect(resolveProvider(kind, url)).toEqual({ ok: false, reason: 'origin_mismatch' });
  });

  it('takes any HTTPS origin for an Anthropic-compatible API', () => {
    expect(resolveProvider('anthropic', 'https://claude-gw.example.com/anthropic')).toEqual({
      ok: true,
      kind: 'anthropic',
      wire: 'anthropic_compatible',
      baseUrl: 'https://claude-gw.example.com/anthropic',
      origin: 'https://claude-gw.example.com',
    });
  });

  it('needs a base URL for the kinds with no fixed host', () => {
    expect(resolveProvider('openai-compatible', undefined)).toEqual({
      ok: false,
      reason: 'base_url_required',
    });
    expect(resolveProvider('local', ' ')).toEqual({ ok: false, reason: 'base_url_required' });
  });

  it.each<[ProviderKind, string, ProviderRejection]>([
    ['openai-compatible', 'http://gw.example.com/v1', 'not_https'],
    ['anthropic', 'http://claude-gw.example.com', 'not_https'],
    ['openai-compatible', 'https://u:p@gw.example.com/v1', 'has_credentials'],
    ['local', 'ftp://ollama:11434', 'not_http'],
    ['local', 'http://ollama:11434?x=1', 'has_query_or_fragment'],
  ])('refuses %s %s', (kind, url, reason) => {
    expect(resolveProvider(kind, url)).toEqual({ ok: false, reason });
  });

  it('leaves plain HTTP for a local server to the egress rule', () => {
    expect(resolveProvider('local', 'http://192.168.1.20:11434/v1/')).toEqual({
      ok: true,
      kind: 'local',
      wire: 'local',
      baseUrl: 'http://192.168.1.20:11434/v1',
      origin: 'http://192.168.1.20:11434',
    });
  });

  it('recognises a named host entered as openai-compatible', () => {
    expect(resolveProvider('openai-compatible', 'https://openrouter.ai/api/v1')).toMatchObject({
      kind: 'openrouter',
      wire: 'openai_compatible',
    });
    expect(resolveProvider('openai-compatible', 'https://gw.example.com/v1')).toMatchObject({
      kind: 'openai-compatible',
    });
  });

  it('is idempotent through the stored form', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROVIDER_KINDS),
        fc.webUrl({ validSchemes: ['https', 'http'] }),
        (kind, url) => {
          const first = resolveProvider(kind, url);
          if (!first.ok) return;
          const second = resolveProvider(first.kind, first.baseUrl);
          expect(second.ok).toBe(true);
          if (second.ok) {
            expect(second.baseUrl).toBe(first.baseUrl);
            expect(second.wire).toBe(first.wire);
          }
        },
      ),
    );
  });
});

describe('presetOf', () => {
  it.each([
    ['openai_compatible', 'https://api.openai.com', 'openai'],
    ['openai_compatible', 'https://api.commandcode.ai', 'commandcode'],
    ['openai_compatible', 'https://openrouter.ai', 'openrouter'],
    ['openai_compatible', 'https://gw.example.com', 'openai-compatible'],
    ['openai_compatible', 'https://api.openai.com:8443', 'openai-compatible'],
    ['anthropic_compatible', 'https://api.anthropic.com', 'anthropic'],
    ['anthropic_compatible', 'https://gw.example.com', 'anthropic'],
    ['local', 'http://localhost:11434', 'local'],
  ] as const)('%s at %s is %s', (wire, origin, kind) => {
    expect(presetOf(wire, origin)).toBe(kind);
  });
});

describe('isProviderKind', () => {
  it('knows the six kinds and nothing else', () => {
    for (const kind of PROVIDER_KINDS) expect(isProviderKind(kind)).toBe(true);
    for (const other of ['openai_compatible', 'OpenAI', '', 7, null, undefined]) {
      expect(isProviderKind(other)).toBe(false);
    }
  });
});

describe('perTokenToPerMillion', () => {
  it.each([
    ['0.00000006', '0.06'],
    ['0.00000036', '0.36'],
    ['0.000003', '3'],
    ['0.0000030', '3'],
    ['0.000015', '15'],
    ['0.0000000030', '0.003'],
    ['0.000001', '1'],
    ['1', '1000000'],
    ['0', '0'],
    ['0.0', '0'],
    ['00.5', '500000'],
    ['0.000000000001', '0.000001'],
  ])('%s per token is %s per 1M', (input, output) => {
    expect(perTokenToPerMillion(input)).toBe(output);
  });

  it.each([
    '-1',
    '-0.5',
    '',
    'abc',
    '1e-7',
    '0.0000000000000001',
    '1.2.3',
    ' 1',
    null,
    undefined,
    3,
    {},
  ])('gives null for %j', (input) => {
    expect(perTokenToPerMillion(input)).toBeNull();
  });

  it('equals exact decimal arithmetic', () => {
    // price = digits * 10^-scale per token, so per 1M it is digits * 10^(6 - scale).
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 15 }),
        (digits, scale) => {
          const raw = digits.toString().padStart(scale + 1, '0');
          const text = scale === 0 ? raw : `${raw.slice(0, -scale)}.${raw.slice(-scale)}`;
          const result = perTokenToPerMillion(text);
          const exponent = 6 - scale;
          if (exponent >= -9) {
            const expected =
              exponent >= 0
                ? (digits * 10n ** BigInt(exponent)).toString()
                : (() => {
                    const text2 = digits.toString().padStart(-exponent + 1, '0');
                    const whole = text2.slice(0, text2.length + exponent);
                    const fraction = text2.slice(text2.length + exponent).replace(/0+$/, '');
                    return fraction === '' ? whole : `${whole}.${fraction}`;
                  })();
            expect(result).toBe(expected);
          } else {
            expect(result).toBeNull();
          }
        },
      ),
    );
  });
});

describe('catalogFreshness', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  it('is never before a first fetch', () => {
    expect(catalogFreshness(null, now)).toBe('never');
  });
  it('is fresh up to three missed daily refreshes, then stale', () => {
    expect(catalogFreshness(new Date(now.getTime() - 1000), now)).toBe('fresh');
    expect(catalogFreshness(new Date(now.getTime() - CATALOG_STALE_AFTER_MS), now)).toBe('fresh');
    expect(catalogFreshness(new Date(now.getTime() - CATALOG_STALE_AFTER_MS - 1), now)).toBe(
      'stale',
    );
  });
});
