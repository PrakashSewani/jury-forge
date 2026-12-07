import { describe, expect, it } from 'vitest';
import { checklist, type InstallationsView, nextStep, type WebhookView } from './setup-model.ts';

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
const states = (input: Parameters<typeof checklist>[0]) => checklist(input).map((s) => s.state);

describe('the setup checklist', () => {
  it('starts with the installation, and holds the webhook until there is one', () => {
    expect(
      states({
        installations: installs(false),
        webhook: hook(false),
        providers: { count: 0, verified: 0 },
      }),
    ).toEqual(['next', 'waiting', 'next']);
    expect(
      nextStep(
        checklist({
          installations: installs(false),
          webhook: hook(false),
          providers: { count: 0, verified: 0 },
        }),
      )?.id,
    ).toBe('installation');
  });
  it('moves down the list as steps are done', () => {
    expect(
      states({
        installations: installs(true),
        webhook: hook(false),
        providers: { count: 0, verified: 0 },
      }),
    ).toEqual(['done', 'next', 'next']);
    expect(
      states({
        installations: installs(true),
        webhook: hook(true),
        providers: { count: 1, verified: 0 },
      }),
    ).toEqual(['done', 'done', 'next']);
    const done = checklist({
      installations: installs(true),
      webhook: hook(true),
      providers: { count: 1, verified: 1 },
    });
    expect(done.map((s) => s.state)).toEqual(['done', 'done', 'done']);
    expect(nextStep(done)).toBeNull();
  });
  it('says so when GitHub or a read failed, instead of calling it done or missing', () => {
    expect(states({ installations: null, webhook: null, providers: null })).toEqual([
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(checklist({ installations: null, webhook: null, providers: null })[0]?.summary).toMatch(
      /could not/,
    );
  });
  it('tells the owner to install the App when GitHub lists nothing', () => {
    expect(
      checklist({ installations: installs(false, []), webhook: null, providers: null })[0]?.summary,
    ).toMatch(/Install the GitHub App/);
  });
  it('asks to verify a provider that is added but unchecked', () => {
    expect(
      checklist({
        installations: installs(true),
        webhook: hook(true),
        providers: { count: 2, verified: 0 },
      })[2]?.summary,
    ).toMatch(/Verify/);
  });
});
