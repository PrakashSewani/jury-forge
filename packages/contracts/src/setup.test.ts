import { describe, expect, it } from 'vitest';
import {
  ManifestCallbackQuerySchema,
  parseSetupRequest,
  SetupAppRequestSchema,
  SetupManifestRequestSchema,
  SetupOriginRequestSchema,
  SetupTokenRequestSchema,
} from './setup.ts';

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

  it('reads the manifest request, with an optional organization', () => {
    expect(parseSetupRequest(SetupManifestRequestSchema, { token: 't', owner: '' })).toEqual({
      ok: true,
      value: { token: 't' },
    });
    expect(parseSetupRequest(SetupManifestRequestSchema, { token: 't', owner: 'acme' })).toEqual({
      ok: true,
      value: { token: 't', owner: 'acme' },
    });
    expect(
      parseSetupRequest(SetupManifestRequestSchema, { token: 't', owner: 'x'.repeat(40) }),
    ).toMatchObject({ ok: false });
  });

  it('reads a manual App entry, and the id from a form string', () => {
    const body = {
      token: 't',
      app_id: '4242',
      client_id: ' Iv1.abc ',
      client_secret: 'secret',
      webhook_secret: 'w'.repeat(16),
      private_key: 'PEM',
    };
    expect(parseSetupRequest(SetupAppRequestSchema, body)).toEqual({
      ok: true,
      value: { ...body, app_id: 4242, client_id: 'Iv1.abc' },
    });
    expect(parseSetupRequest(SetupAppRequestSchema, { ...body, app_id: 'x' })).toMatchObject({
      ok: false,
      problems: ['app_id must be the App id, a number'],
    });
    expect(
      parseSetupRequest(SetupAppRequestSchema, { ...body, webhook_secret: 'short' }),
    ).toMatchObject({ ok: false, problems: ['webhook_secret must be at least 16 characters'] });
  });

  it('bounds the manifest callback query', () => {
    expect(parseSetupRequest(ManifestCallbackQuerySchema, { code: 'c', state: 's' })).toMatchObject(
      { ok: true },
    );
    expect(parseSetupRequest(ManifestCallbackQuerySchema, { code: 'c' })).toMatchObject({
      ok: false,
    });
  });
});
