// The setup checklist the app shows once the owner has claimed the instance (first-run-setup: stages 2 to 5): what
// is done, what is next, and where to do it. Pure, so it is tested without a browser.

export interface InstallationsView {
  selected: { id: number; account: string; account_type: string } | null;
  installations: {
    id: number;
    account: string;
    account_type: string;
    repository_selection: string;
    suspended: boolean;
  }[];
  install_url: string;
}
export interface WebhookView {
  webhook_url: string | null;
  verified: { delivery: string; event: string; at: string } | null;
  requested_at: string | null;
  tls_mode: 'caddy' | 'front';
  front_proof: { ok: boolean; reason: string | null; checked_at: string } | null;
}

export type StepState = 'done' | 'next' | 'waiting' | 'unknown';
export interface Step {
  id: 'installation' | 'webhook' | 'provider' | 'reviewer';
  title: string;
  state: StepState;
  summary: string;
}

export function checklist(input: {
  installations: InstallationsView | null;
  webhook: WebhookView | null;
  providers: { count: number; verified: number } | null;
  /** Whether the built-in reviewer has a model; null when that could not be read. */
  reviewer: { configured: boolean } | null;
}): Step[] {
  const { installations, webhook, providers, reviewer } = input;
  const installed = installations?.selected ?? null;
  const steps: Step[] = [
    {
      id: 'installation',
      title: 'Choose where Jury Forge is installed',
      state: installations === null ? 'unknown' : installed !== null ? 'done' : 'next',
      summary:
        installations === null
          ? 'GitHub could not be asked just now.'
          : installed !== null
            ? `Reviewing pull requests for ${installed.account}.`
            : installations.installations.length === 0
              ? 'Install the GitHub App on your account or organisation first.'
              : 'Pick the account or organisation whose pull requests it may review.',
    },
    {
      id: 'webhook',
      title: 'Check that GitHub can reach this instance',
      state:
        webhook === null
          ? 'unknown'
          : webhook.verified !== null
            ? 'done'
            : installed === null
              ? 'waiting'
              : 'next',
      summary:
        webhook === null
          ? 'The webhook state could not be read just now.'
          : webhook.verified !== null
            ? 'GitHub delivered a test event here.'
            : installed === null
              ? 'Choose an installation first.'
              : 'Ask GitHub to send a test event to this instance.',
    },
    {
      id: 'provider',
      title: 'Add a model provider',
      state: providers === null ? 'unknown' : providers.verified > 0 ? 'done' : 'next',
      summary:
        providers === null
          ? 'The providers could not be read just now.'
          : providers.verified > 0
            ? `${providers.verified} ${providers.verified === 1 ? 'provider is' : 'providers are'} verified.`
            : providers.count > 0
              ? 'A provider is added but none has been checked yet. Verify it.'
              : 'Add a provider and its key. Reviewers use only models a provider lists.',
    },
    {
      id: 'reviewer',
      title: 'Choose the reviewer’s model',
      state:
        reviewer === null
          ? 'unknown'
          : reviewer.configured
            ? 'done'
            : providers === null || providers.verified === 0
              ? 'waiting'
              : 'next',
      summary:
        reviewer === null
          ? 'The reviewer could not be read just now.'
          : reviewer.configured
            ? 'The reviewer has a model. Try it on a pull request to see what it says.'
            : providers === null || providers.verified === 0
              ? 'Add and verify a provider first: the model comes from its catalog.'
              : 'Pick a model from your provider’s catalog, and run its capability check.',
    },
  ];
  return steps;
}

/** The first step that is not done, or null when setup is complete. */
export const nextStep = (steps: readonly Step[]): Step | null =>
  steps.find((s) => s.state === 'next' || s.state === 'unknown') ??
  steps.find((s) => s.state === 'waiting') ??
  null;
