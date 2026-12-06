// The registry snapshot that ships with this release (registry.ts). It is TypeScript, not a JSON
// asset, so the build carries it into `dist` with everything else (a loose JSON file can be left
// out of `pnpm deploy`). Add an entry only after reading its source; never from memory, and never
// a price from a package cache (provider-model-discovery §6). Bump `version` with every change.
//
// Version 1, read 2026-12-06 from Anthropic's model overview
// (https://platform.claude.com/docs/en/about-claude/models/overview): the four current Claude
// models each list a 1M-token context window, 128K tokens of output, and adaptive thinking, and the page
// says all of them take image input and use tools. No
// price is recorded: a price comes from a provider's own `/models` or an admin override, and an
// unknown one shows as "cost unknown".

import { parseRegistry, type Registry } from './registry.ts';

const SOURCE = 'https://platform.claude.com/docs/en/about-claude/models/overview';
const VERIFIED_AT = '2026-12-06';

function claude(id: string, displayName: string) {
  return {
    id,
    displayName,
    contextWindow: 1_000_000,
    maxOutput: 128_000,
    capabilities: { chat: true, tools: true, vision: true, reasoning: true },
    source: SOURCE,
    verifiedAt: VERIFIED_AT,
  };
}

export const REGISTRY_SNAPSHOT: Registry = parseRegistry({
  version: 1,
  entries: [
    claude('claude-fable-5-2', 'Claude Fable 5.2'),
    claude('claude-opus-5-5', 'Claude Opus 5.5'),
    claude('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
    claude('claude-haiku-5-5', 'Claude Haiku 5.5'),
  ],
});
