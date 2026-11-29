import { describe, expect, it } from 'vitest';
import { parseSetupRequest, SetupOriginRequestSchema, SetupTokenRequestSchema } from './setup.ts';

describe('setup request bodies', () => {
  it('requires the token, and bounds its length', () => {
    expect(parseSetupRequest(SetupTokenRequestSchema, { token: 'jfs_x' })).toEqual({
      ok: true,
      value: { token: 'jfs_x' },
    });
    expect(parseSetupRequest(SetupTokenRequestSchema, undefined)).toEqual({
      ok: false,
      problems: ['token is required: the setup token'],
    });
    expect(parseSetupRequest(SetupTokenRequestSchema, { token: '' })).toMatchObject({ ok: false });
    expect(parseSetupRequest(SetupTokenRequestSchema, { token: 'x'.repeat(257) })).toEqual({
      ok: false,
      problems: ['token is too long to be a setup token'],
    });
  });

  it('reads the front-TLS confirmation from JSON or from a form', () => {
    const parse = (tls_front: unknown) =>
      parseSetupRequest(SetupOriginRequestSchema, {
        token: 't',
        origin: 'https://a.example',
        tls_front,
      });
    expect(parse(undefined)).toMatchObject({ ok: true, value: { tls_front: false } });
    for (const yes of [true, 'true', 'on', '1']) {
      expect(parse(yes)).toMatchObject({ ok: true, value: { tls_front: true } });
    }
    for (const no of [false, 'false', 'off', '0']) {
      expect(parse(no)).toMatchObject({ ok: true, value: { tls_front: false } });
    }
    expect(parse('yes')).toMatchObject({ ok: false });
  });

  it('lets the origin be omitted (frozen by PUBLIC_URL) but bounds it', () => {
    expect(parseSetupRequest(SetupOriginRequestSchema, { token: 't' })).toEqual({
      ok: true,
      value: { token: 't', tls_front: false },
    });
    expect(
      parseSetupRequest(SetupOriginRequestSchema, { token: 't', origin: 'x'.repeat(513) }),
    ).toEqual({ ok: false, problems: ['origin is too long'] });
  });
});
