import { describe, expect, it } from 'vitest';
import {
  AddProviderRequestSchema,
  PatchProviderRequestSchema,
  PROVIDER_NAME_MAX,
} from './providers.ts';
import { parseSetupRequest } from './setup.ts';

const add = (body: unknown) => parseSetupRequest(AddProviderRequestSchema, body);
const patch = (body: unknown) => parseSetupRequest(PatchProviderRequestSchema, body);

describe('AddProviderRequestSchema', () => {
  it('trims the name and takes a form that sends empty strings for what it left out', () => {
    const parsed = add({ kind: 'openai', name: '  main  ', base_url: '', api_key: 'k', csrf: 'x' });
    expect(parsed).toEqual({ ok: true, value: { kind: 'openai', name: 'main', api_key: 'k' } });
  });

  it.each([
    [{ name: 'a', api_key: 'k' }, 'kind'],
    [{ kind: 'azure', name: 'a' }, 'kind'],
    [{ kind: 'local', name: '' }, 'name'],
    [{ kind: 'local', name: '   ' }, 'name'],
    [{ kind: 'local', name: 'a\nb' }, 'name'],
    [{ kind: 'local', name: 'a\u0000b' }, 'name'],
    [{ kind: 'local', name: 'x'.repeat(PROVIDER_NAME_MAX + 1) }, 'name'],
    [{ kind: 'local', name: 'a', api_key: 'k'.repeat(1025) }, 'api_key'],
    [{ kind: 'local', name: 'a', api_key: 7 }, 'api_key'],
    [{ kind: 'local', name: 'a', base_url: 'h'.repeat(2049) }, 'base_url'],
  ])('refuses %j at %s', (body, field) => {
    const parsed = add(body);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems.join(' ')).toContain(field);
  });

  it('never echoes the key in a problem', () => {
    const parsed = add({ kind: 'local', name: 'a', api_key: `sk-secret-${'k'.repeat(1100)}` });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problems.join(' ')).not.toContain('sk-secret');
  });

  it('takes a name of exactly the longest length', () => {
    expect(add({ kind: 'local', name: 'x'.repeat(PROVIDER_NAME_MAX) }).ok).toBe(true);
  });
});

describe('PatchProviderRequestSchema', () => {
  it.each([
    [{ name: 'new' }],
    [{ api_key: 'k' }],
    [{ status: 'disabled' }],
    [{ status: 'active' }],
    [{ name: '', api_key: '', status: 'disabled' }],
  ])('takes one change: %j', (body) => {
    expect(patch(body).ok).toBe(true);
  });

  it.each([
    [{}],
    [{ name: 'a', status: 'disabled' }],
    [{ name: 'a', api_key: 'k' }],
    [{ status: 'degraded' }],
    [{ name: 'a\nb' }],
  ])('refuses %j', (body) => {
    expect(patch(body).ok).toBe(false);
  });
});
