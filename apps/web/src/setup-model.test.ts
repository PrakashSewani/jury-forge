import { describe, expect, it } from 'vitest';
import { checklist, type InstallationsView, nextStep, type WebhookView } from './setup-model.ts';

type Input = Parameters<typeof checklist>[0];

const acme = {
  id: 1,
  account: 'acme',
  account_type: 'organization',
  repository_selection: 'all',
  suspended: false,
};
const installs = (selected: boolean, list = [acme]): InstallationsView => ({
  selected: selected ? { id: 1, account: 'acme', account_type: 'organization' } : null,
  installations: list,
  install_url: 'https://github.com/apps/x/installations/new',
});
const hook = (verified: boolean): WebhookView => ({
  webhook_url: 'https://r.example.com/api/webhooks/github',
  verified: verified ? { delivery: 'd', event: 'ping', at: '2026-12-07T00:00:00Z' } : null,
  requested_at: null,
  tls_mode: 'caddy',
  front_proof: null,
});
const input = (over: Partial<Input> = {}): Input => ({
  installations: installs(false),
  webhook: hook(false),
  providers: { count: 0, verified: 0 },
  reviewer: { configured: false },
  ...over,
});
const states = (over: Partial<Input> = {}) => checklist(input(over)).map((s) => s.state);

describe('the setup checklist', () => {
  it('starts with the installation, holds the webhook until there is one, and the reviewer until a provider is verified', () => {
    expect(states()).toEqual(['next', 'waiting', 'next', 'waiting']);
    expect(nextStep(checklist(input()))?.id).toBe('installation');
  });

  it('moves down the list as steps are done', () => {
    expect(states({ installations: installs(true) })).toEqual(['done', 'next', 'next', 'waiting']);
    expect(
      states({
        installations: installs(true),
        webhook: hook(true),
        providers: { count: 1, verified: 0 },
      }),
    ).toEqual(['done', 'done', 'next', 'waiting']);
    expect(
      states({
        installations: installs(true),
        webhook: hook(true),
        providers: { count: 1, verified: 1 },
      }),
    ).toEqual(['done', 'done', 'done', 'next']);
    const done = checklist(
      input({
        installations: installs(true),
        webhook: hook(true),
        providers: { count: 1, verified: 1 },
        reviewer: { configured: true },
      }),
    );
    expect(done.map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(nextStep(done)).toBeNull();
  });

  it('says so when GitHub or a read failed, instead of calling it done or missing', () => {
    const unknown = checklist({
      installations: null,
      webhook: null,
      providers: null,
      reviewer: null,
    });
    expect(unknown.map((s) => s.state)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    expect(unknown[0]?.summary).toMatch(/could not/);
    expect(unknown[3]?.summary).toMatch(/could not/);
  });

  it('tells the owner to install the App when GitHub lists nothing', () => {
    expect(checklist(input({ installations: installs(false, []) }))[0]?.summary).toMatch(
      /Install the GitHub App/,
    );
  });

  it('asks to verify a provider that is added but unchecked', () => {
    expect(
      checklist(
        input({
          installations: installs(true),
          webhook: hook(true),
          providers: { count: 2, verified: 0 },
        }),
      )[2]?.summary,
    ).toMatch(/Verify/);
  });

  it('asks for the reviewer’s model once a provider is verified, and says why it waits before then', () => {
    const base = { installations: installs(true), webhook: hook(true) };
    const waiting = checklist(input({ ...base }));
    expect(waiting[3]).toMatchObject({ id: 'reviewer', state: 'waiting' });
    expect(waiting[3]?.summary).toMatch(/provider first/);
    const next = checklist(input({ ...base, providers: { count: 1, verified: 1 } }));
    expect(next[3]).toMatchObject({ state: 'next' });
    expect(nextStep(next)?.id).toBe('reviewer');
    expect(
      checklist(
        input({ ...base, providers: { count: 1, verified: 1 }, reviewer: { configured: true } }),
      )[3]?.state,
    ).toBe('done');
    expect(
      checklist(input({ ...base, providers: { count: 1, verified: 1 }, reviewer: null }))[3],
    ).toMatchObject({ state: 'unknown' });
  });
});
