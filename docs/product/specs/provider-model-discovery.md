# Spec: Provider and model discovery

- Status: **MVP gate — MVP-tier rows approved by the owner on 2026-11-28.** Later tiers stay draft and are approved before their milestone (per-milestone approval, 2026-11-27). Revised 2026-11-27 in the MVP spec review (release tiers, ADR alignment; see `delivery/status.md`).
- Date: 2026-11-15
- Owner: platform + security
- Related: ADR-0011, ADR-0029 (capability probes), ADR-0030 (local provider egress), ADR-0028 (v1 roles)
- Parent: [`agentic-review-sessions.md`](agentic-review-sessions.md)

## Owner directive

The operator adds a provider key; Jury Forge **fetches the models available with that key**. The
operator never types a model name. Keys are stored encrypted.

## Release tiers

- **MVP (G1, WP 1-18 to 1-20):** provider kinds `openai`, `anthropic`, `commandcode`, `openrouter`,
  `openai-compatible`, and `local`; key validation by an authenticated call; `/models` discovery;
  the catalog with the bundled registry snapshot; the capability probe (§2.1) as the binding gate;
  agent binding (§3); envelope encryption (§4); pricing sources 1, 3, 4, and 5 (§6); the API (§7)
  and the providers/catalog/probe UI (§8). One operator, the owner, manages providers.
- **v1:** the cost preview for a typical review, the catalog diff on refresh, and maintainer
  read access to provider status (ADR-0028).
- **Not tiered yet:** the signed provider manifest (§5, option 2; no org signing-key model exists
  yet), an opt-in signed registry refresh (§2), and custom-header providers (Azure, gateways).
  In the MVP a provider without a usable `/models` endpoint is rejected (§5, option 1).

## Problem

Model IDs drift constantly. A free-text model field lets an operator bind an agent to a model that
does not exist, a retired model, or a model their key cannot access — and the failure appears only at
review time. A provider catalog makes the invalid state unrepresentable and gives the product the
metadata it needs for token budgeting, cost, and capabilities.

## Supported provider kinds (v1)

| Kind | Base URL shape | Model endpoint | Auth |
| ---- | -------------- | -------------- | ---- |
| `openai` | `https://api.openai.com/v1` | `GET /models` | `Authorization: Bearer` |
| `anthropic` | `https://api.anthropic.com` | `GET /v1/models` | `x-api-key`, `anthropic-version` |
| `commandcode` | `https://api.commandcode.ai/provider/v1` | `GET /models` | Bearer |
| `openrouter` | `https://openrouter.ai/api/v1` | `GET /models` (public; pricing + context) | Bearer (for calls) |
| `openai-compatible` | operator URL | `GET /models` | Bearer or configured header |
| `local` | operator URL (Ollama/vLLM/…); plain HTTP allowed only to a loopback/private host under [ADR-0030](../../decisions/ADR-0030-local-provider-egress.md) | `GET /v1/models` | optional key |

**CommandCode (verified 2026-11-15):** the live models endpoint is
`https://api.commandcode.ai/provider/v1/models`. Each model carries a `supported_endpoints` field
(chat completions, responses, and/or messages); Claude models answer on `/v1/messages` only. Pricing
is on the separate Pricing & Limits page, not necessarily in `/models`. **Spike 2026-11-27**
([`../../analysis/spikes/2026-11-27-commandcode-structured-output.md`](../../analysis/spikes/2026-11-27-commandcode-structured-output.md)):
`/models` needs **no auth** (200 with no key or a bad key), so it cannot validate a key; it returns
only `id`, `object`, `name`, `created`, `owned_by`, `context_length`, and `supported_endpoints` —
no pricing and no capability flags. The catalog must store the
supported endpoints per model and the gateway must choose the right route — do not assume one
provider-wide flavor.

**OpenRouter (verified 2026-11-15):** `GET https://openrouter.ai/api/v1/models` is public and
returns `pricing` (prompt/completion/image/audio/cache read/cache write), `context_length`, and
`supported_parameters`. This is the best-case provider for catalog/pricing discovery.

## 1. Provider onboarding

```
Add provider
  → name, kind, base URL, API key
  → server normalizes the base URL and calls the model endpoint
  → server makes one authenticated minimal call (a short completion on a catalog model) when the
    model endpoint is public — CommandCode's `/models` answers 200 without a key (spike 2026-11-27)
  → 401/403 from either call: reject, store nothing
  → 404/unsupported: offer a signed provider manifest (see §5), or reject
  → success: store encrypted credentials + provider row
  → fetch and cache models
  → show catalog to the operator
```

- The key is validated **before** it is stored.
- The key is write-only: the API returns `hasKey`, never the value or ciphertext.
- The provider is bound to its origin; a key cannot be reused against a different host.
- The operator can verify/refresh later; a failed refresh marks the provider `degraded` but keeps
  the last known catalog (with an `stale` badge) until it expires.
- A provider can be disabled without deleting its key; agents bound to it become unavailable, with a
  visible reason.

## 2. Model catalog

Each entry:

| Field | Source |
| ----- | ------ |
| `modelId` | Provider `/models` |
| `displayName` | Provider or registry |
| `contextWindow` | Registry / provider metadata / unknown |
| `maxOutput` | Registry / provider metadata / unknown |
| `inputPrice`, `outputPrice` | Registry; operator override optional |
| `capabilities` | Registry claims (chat, tools, structured output, vision, streaming, embeddings); structured output and auth are verified by the capability probe (§2.1) |
| `supportedEndpoints` | Provider (CommandCode `supported_endpoints`) or adapter default: `chat`, `responses`, `messages` |
| `pricingSource` | `catalog` / `registry` / `manual` / `unknown` |
| `source` | `provider` or `registry` |
| `firstSeenAt`, `lastSeenAt` | Jury Forge |
| `status` | `available`, `stale`, `unknown`, `deprecated` |

- The catalog is cached per provider; refresh on demand and daily (a `worker` cron in the MVP,
  technical-approach §3.3).
- Known models are enriched by a **versioned model registry** (JSON, signed or bundled with the
  release). Unknown models are still selectable only if the provider returns them, flagged
  `unknown`, and use conservative limits.
- The registry is not a vendor price list we maintain forever; it is an operator-overridable
  catalog. **Default: the snapshot bundled with the release, and no network fetch.** Refreshing it
  from a signed URL is opt-in, off by default, and uses an operator-configured URL, because a
  default fetch from a project-run host would be a phone-home (AGENTS.md; non-negotiable 5).
  Between releases, stale prices are corrected by an admin price override (§6); budgets stay
  token-based, so a stale price never lets a turn exceed its cap.
- **No free-text model field anywhere.** The agent editor's model picker only offers catalog
  entries. The API rejects a `modelId` not present for the provider.

## 2.1 Capability probe (ADR-0029)

Before a model is bound to a reviewer or a model role, Jury Forge runs a **capability probe**: a
short test with the operator's key, on **built-in synthetic fixtures only** (no repository content),
within a hard token budget (default 60 000 tokens, estimated and shown before it runs).

| Step | Checks | Pass rule |
| ---- | ------ | --------- |
| Auth | One authenticated minimal completion, with enough output tokens for a reasoning model (default 256) | HTTP 200; a 401/403 rejects the key |
| Structured output | Each mode the endpoint offers — forced tool call, native schema, schema in the prompt with one repair — on a finding case, an empty case, and an injection case (2 runs each) | Every run schema-valid; no `finish=length`; p90 inside the per-call wall-clock cap |
| Behaviour | Reasoning-token share, cache-read tokens reported, output tokens per call, latency | Recorded, not pass/fail |

- The gateway uses the passing mode with the highest first-try validity, then the lowest p90.
- No passing mode → the model cannot be bound; the UI shows the per-mode results.
- Re-probe when the probe version changes (fixtures, adapter, or `ai` SDK upgrade), when the
  model's `supportedEndpoints` change, after 3 consecutive structured-output failures in real turns,
  or on demand. A failed re-probe marks the binding `degraded`; nothing switches silently.
- Every probe is stored and audited; the receipt names the mode and probe ID used.

Spike evidence for each rule:
[`../../analysis/spikes/2026-11-27-commandcode-structured-output.md`](../../analysis/spikes/2026-11-27-commandcode-structured-output.md).

## 3. Binding an agent to a model

- An agent version references `providerId` + `modelId` + `endpoint` + params.
- The endpoint must be one of the model's `supportedEndpoints`; the UI picks a valid default
  (prefer chat, then responses, then messages) and the gateway routes accordingly. This matters for
  CommandCode, where Claude models only answer on `/v1/messages`.
- On save, the server checks the catalog entry exists and is available, and that a **passing
  capability probe** exists for the provider, model, endpoint, and current probe version (§2.1).
- If the model disappears on refresh, the agent becomes `configuration_error`; the UI explains and
  offers a replacement from the current catalog. Existing sessions keep their snapshot; new turns
  fail visibly rather than silently switching models.
- Model params are validated against the model's capability schema (for example, no `stream: true`
  until streaming is implemented; no tool calls on a non-tool model).

## 4. Encryption and access

- Envelope encryption: a per-provider data key (AES-256-GCM) wrapped by the master key from
  `JURY_MASTER_KEY_FILE` (technical-approach §3.9). An external KMS is not in v1.
- Ciphertext is versioned; rotation re-wraps without re-entering the key.
- The key is decrypted only in the provider gateway, immediately before the call.
- The key is bound to `baseUrl`/allowed origins; no copy-to-arbitrary-URL path.
- Only the **owner** can add, rotate, or delete a provider, with re-authentication; every action is
  audited. (v1 roles are owner/maintainer/reader, ADR-0028; an admin role arrives in v1.2. The MVP
  has one operator, the owner.)
- The key is never logged, included in an error, or returned by an API.
- A provider health check may use the key; the check result is cached and does not leak the key.

## 5. Fallback for providers without a models endpoint

Some OpenAI-compatible gateways do not expose `/models`. Options:

1. **Reject** with a clear message: "This provider does not expose a model catalog. Use a provider
   that does, or install a signed provider manifest."
2. **Signed provider manifest:** a small JSON file (operator-supplied, signed by the org) listing
   model IDs and metadata. It is an explicit, auditable fallback, not a free-text field.
3. **Operator-curated catalog** in the UI: still a selection from a server-validated list, never a
   free-text field.

**MVP: (1) only.** Option (2) needs an org signing-key model that no ADR defines yet, so it is not
tiered; option (3) is not planned. Do not silently accept an unvalidated model name.

## 6. Pricing discovery

Pricing is a **best-effort enrichment**, not the source of model existence. The model exists because
`/models` returned it; the price comes from the best available source.

Sources, in order:

1. **Provider `/models` pricing fields.** Some OpenAI-compatible gateways (for example OpenRouter)
   return `pricing.prompt`, `pricing.completion`, `pricing.request`, `pricing.image`, and
   `context_length`. Parse and normalize per-token/per-million values.
2. **Provider pricing endpoint** if the adapter knows one. Rare; do not scrape HTML pages.
3. **Versioned model registry** for known OpenAI/Anthropic/Google/CommandCode families.
4. **Admin price override** for a custom/private model. Audited; shown with a source and date.
5. **Unknown** — token-only budget; the UI shows “cost unknown,” never a fake dollar figure.

CommandCode: its `/models` response has **no pricing** (spike 2026-11-27), so prices come from the
registry or an admin override. Do not hard-code a price list from a package cache.

**Base URL detection:** map known hosts to adapters (`api.openai.com`, `api.anthropic.com`,
`openrouter.ai`, `api.commandcode.ai`, localhost). A custom base URL uses the OpenAI-compatible
adapter with a provider manifest. Pricing is fetched only if the endpoint exposes it; never scrape
HTML pricing pages. An admin can set a manual price for a custom/private model.

Normalized pricing fields:

| Field | Meaning |
| ----- | ------- |
| `inputPrice` | per 1M input tokens |
| `outputPrice` | per 1M output tokens |
| `cacheReadPrice` | per 1M cached-input tokens (if provider charges separately) |
| `cacheWritePrice` | per 1M cache-write tokens (if provider charges) |
| `source` | `catalog` / `registry` / `manual` / `unknown` |
| `updatedAt` | when the price was last resolved |

- A manual override does **not** add a model to the catalog; the model still has to come from
  `/models`.
- A price change is audited and shown on the provider detail. It affects estimates, not whether an
  agent can run.
- If the provider reports cache reads/writes in usage, price them separately; otherwise charge the
  normal input price (conservative).
- Budget enforcement always has a token ceiling; currency is additive when a price is known.

## 7. API surface (proposed)

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET | `/api/v1/providers` | List providers (no secrets) |
| POST | `/api/v1/providers` | Add + validate + fetch models |
| GET | `/api/v1/providers/:id` | Provider detail + catalog status |
| POST | `/api/v1/providers/:id/verify` | Re-validate the key |
| POST | `/api/v1/providers/:id/refresh` | Re-fetch the model catalog |
| PATCH | `/api/v1/providers/:id` | Rename, rotate key, disable |
| DELETE | `/api/v1/providers/:id` | Soft-delete; agents become unavailable |
| GET | `/api/v1/providers/:id/models` | Cached catalog |
| POST | `/api/v1/providers/:id/models/refresh-metadata` | Re-enrich from registry |
| POST | `/api/v1/providers/:id/models/:modelId/probe` | Run a capability probe (shows the token estimate first) |
| GET | `/api/v1/providers/:id/models/:modelId/probes` | Probe history and per-mode results |

All require session + role; all mutations are audited.

## 8. UI

- **Providers** page: add provider (kind, base URL, key), verify, status, last refresh.
- **Model catalog** table: model ID, context, prices, capabilities, source, staleness; refresh.
- **Probe panel** per model: last probe, chosen structured-output mode, per-mode results, reasoning
  share, tokens spent; run a probe (estimate first).
- **Agent editor**: provider select → model select (catalog only) → params; no text input for model.
- **Unavailable state:** a clear banner when a provider is degraded or a model disappeared.
- **Cost preview:** per-model price and estimated cost for a typical review.
- **Key management:** set/replace/rotate/delete; never reveal.

## 9. Security

- Key validation must not be an SSRF: enforce HTTPS, block private/link-local/loopback/metadata
  ranges, and bind the destination to the provider's allowed origin. **The one exception is the
  `local` kind** ([ADR-0030](../../decisions/ADR-0030-local-provider-egress.md)): only the owner
  sets it; the exact host entered is resolved and pinned; plain HTTP only to loopback/private
  addresses; link-local, metadata, the instance's own listeners, and the database host are always
  refused; no redirects.
- The model endpoint is called with a short timeout and a size cap.
- Provider errors are mapped to safe taxonomy codes; no raw body or headers in logs.
- A provider key cannot be copied to a different base URL; credential reuse is by reference, not by
  ciphertext copy.
- Rate-limit provider verification to prevent abuse.

## Non-goals

- A free-text model field, anywhere, ever.
- Scraping provider pricing pages, or maintaining a vendor price list as a service.
- A hosted model registry the instance must contact; the registry ships with the release.
- Automatic model fallback without an explicit policy (ADR-0016).
- Tool use in PR review; a forced tool call is only a structured-output mode (ADR-0029).

## 10. Acceptance criteria

All MVP unless marked.


- [ ] Adding a valid OpenAI-compatible key (e.g. CommandCode, OpenAI) fetches a model list and stores the provider encrypted.
- [ ] An invalid key is rejected and nothing is stored, including on a provider whose `/models`
      answers without a key.
- [ ] A model cannot be bound without a passing capability probe; the probe sends only synthetic
      fixtures and stays inside its token budget.
- [ ] A structured-output call that ends with `finish=length` fails with a recorded reason and is
      not repaired.
- [ ] The agent editor has no free-text model field; only catalog entries are selectable.
- [ ] A model missing from the catalog cannot be saved via the API.
- [ ] A provider without `/models` is rejected or uses a signed manifest; no free text.
- [ ] Refreshing the catalog marks removed models deprecated and surfaces affected agents.
- [ ] The key is never returned, logged, or sent to an origin other than the provider.
- [ ] A provider refresh is audited; a rotation is audited.
- [ ] The model catalog shows context, price, and capabilities for known models.
- [ ] A provider that exposes pricing in `/models` shows it with `source=catalog` and a date.
- [ ] A custom provider can be priced manually; the model list is still provider-driven.
- [ ] Unknown pricing shows “cost unknown” and enforces a token budget.
- [ ] Cache reads/writes are priced separately when reported; otherwise charged as input.
- [ ] Only the owner can add, rotate, disable, or delete a provider; a non-owner attempt is refused
      and audited.
- [ ] SSRF: a non-`local` provider URL that resolves to a private, loopback, link-local, or metadata
      address is refused, and a redirect to one is refused.
- [ ] A `local` provider on a loopback or private address works over plain HTTP; the same URL on a
      public address requires HTTPS; link-local, metadata, the instance's own listeners, the
      database host, and a changed DNS answer after pinning are refused (ADR-0030).
- [ ] With no network access to any registry host, the catalog is still enriched from the bundled
      snapshot and no registry fetch is attempted by default.
- [ ] (v1) The cost preview shows an estimate for a typical review per model.

## As built (WP 1-19-1, 2026-12-06)

The catalog core: kinds and base URLs, the `/models` parsers, the key check, the registry, and the
provider and catalog repositories. The API, the service, re-authentication, rate limits, rotation,
disable, delete, and the price override are WP 1-19-2.

- **Kinds.** The API takes the six kinds; the database stores the wire format and the kind is derived
  from the wire format and origin (data-model.md). `openai`, `commandcode`, and `openrouter` accept
  only their own origin (`origin_mismatch`; a gateway is `openai-compatible`); `anthropic` accepts any
  HTTPS origin, which is how an Anthropic-compatible API is added; `openai-compatible` and `anthropic`
  need HTTPS, and `local` may use plain HTTP, which the egress rule judges (ADR-0030). A base URL with a
  query, a fragment, or credentials is refused.
- **`/models`, read on 2026-12-06.**
  - *OpenRouter* (public): 464 models and **917 KB**, close to the egress default of 1 MiB, so catalog
    calls set their own cap (8 MiB, 20 s). Prices are decimal text per token, converted to dollars per
    1M tokens without floating point (`"0.00000006"` becomes `0.06`); `"-1"` (a variable price) is
    unknown; tiered `overrides` are not modelled (Q-053). Models with no text output are marked
    `chat: false`.
  - *CommandCode* (public): 112 models, `supported_endpoints` as `/chat/completions`, `/responses`,
    and `/messages`; no prices.
  - *Anthropic*: paginated (`limit` up to 1000, `after_id`, `has_more`, `last_id`), so every page is
    followed (at most 10, and a repeated cursor is an error). `max_input_tokens`, `max_tokens`,
    `display_name`, `capabilities`, and `lifecycle` come from the provider; `retired` models are not
    listed, and `deprecated` ones are kept and flagged. The adapter sends `anthropic-version:
    2026-10-21`, the version its docs show.
  - *OpenAI and everything else:* `{ "object": "list", "data": [{ "id": … }] }` and nothing more.
  - A list with no usable model, or more than 5,000, is `provider_bad_response` or
    `provider_empty_catalog`; an item that is not a usable model is skipped and counted.
- **The key check** (§1, ADR-0029). `/models` with the key; a 401 or 403 rejects it. Then `/models`
  with a made-up key: if that is refused, the route checks keys and the real key passed. If it is
  answered, the route is public (CommandCode), and one minimal completion decides: at most three
  models, a fixed prompt and no repository content, 256 output tokens. Models with a chat route go
  first (CommandCode's Claude models answer on `/messages` only, which is not yet seen to work with this
  check), then paid models cheapest first, then unknown prices, then free ones (a free tier's rate limit
  would read as a bad key). The route is chat, then responses, then messages. Only a 2xx passes; a 401 or 403 or a 429 stops at once; a
  400 or 422 on `/chat/completions` retries once with the other token-limit spelling (OpenAI's newer
  models refuse `max_tokens`). A provider that does not take a key (`local`) skips the check.
- **The registry** is a TypeScript module (`registry-snapshot.ts`), not a JSON file, so the build always
  carries it into the image (checked: a `docker build` image loads it and enriches a model). Version 1
  has four entries, the current Claude models, each read on 2026-12-06 from Anthropic's model overview:
  1M context, 128K output, tools, vision, and adaptive thinking. It records **no prices**: a price comes
  from a provider's own `/models` or an admin override, or shows as "cost unknown". For every field the
  provider's value wins, then the registry's, then unknown; the registry never adds a model.
- **Refresh and deprecation.** One transaction per refresh. Models that leave the list become `removed`
  (the API says `deprecated`) and are never deleted; one that returns is `available` again and reported
  as returned; an admin price survives a refresh. An empty list is refused. Active reviewers whose
  current version names a removed model become `configuration_error` and are returned in the result
  (acceptance criterion 8); nothing is re-bound and nothing is restored automatically (Q-053). A failed
  refresh marks the provider `degraded` and keeps the last catalog; the next success clears it. A
  manual refresh is always audited, and a scheduled one only when something changed.
- **Stale:** a catalog older than 72 hours is shown as stale (Q-053).
- **Gap in §7, for WP 1-19-2:** the admin price override (pricing source 4, MVP) has no route in the
  table. `PUT /api/v1/providers/:id/models/:modelId/price`, owner-only and audited, is proposed and
  needs the owner's approval before it is built.

## As built (WP 1-19-2, 2026-12-06)

The API and service over the catalog core. Routes are under `/api/v1/providers` on the main server
(deployment.md §2); JSON fields are `snake_case`, like the rest of the API.

| Method | Path | Notes |
| ------ | ---- | ----- |
| GET | `/providers`, `/providers/:id`, `/providers/:id/models` | Owner session. `has_key`, never a key. A model's `status` is `available` or `deprecated`, `pricing_source` is `catalog`, `registry`, `manual`, or `unknown`, and the provider's `catalog.freshness` is `never`, `fresh`, or `stale`. |
| POST | `/providers` | **Fresh re-authentication.** `kind`, `name`, `base_url` (optional for `openai`, `anthropic`, `commandcode`, `openrouter`), `api_key` (optional only for `local`). 201 with the provider. |
| POST | `/providers/:id/verify` | The key check, then a refresh; `last_verified_at` moves. |
| POST | `/providers/:id/refresh` | Re-fetch the catalog. Answers what was added, deprecated, and returned, and the reviewers now in `configuration_error`. |
| PATCH | `/providers/:id` | One change per request: `name`; `status` (`active` or `disabled`); or `api_key` (**fresh re-authentication**; the new key is checked first, and a key that fails replaces nothing). |
| DELETE | `/providers/:id` | **Fresh re-authentication.** A soft delete: the key is deleted, the name is free, the models and audit rows stay, and reviewers that named one of its models become `configuration_error`. |

- **Refusals, each with a stable `code`:** `not_signed_in` (401), `not_owner` and `reauth_required`
  and `csrf_failed` (403; the first two are audited), `invalid_request` (400), `invalid_base_url`,
  `origin_mismatch`, `key_required`, `invalid_key_format`, `local_refused` (with the egress `reason`,
  audited with the URL and the resolved addresses), `local_unresolved`, `provider_auth_failed`,
  `provider_no_models_endpoint`, `provider_empty_catalog`, `provider_check_failed`, and
  `provider_egress_refused` (422), `provider_name_taken` and `provider_disabled` and `provider_state`
  (409), `provider_not_found` (404), `rate_limited` (429 with `Retry-After`) and a provider's own
  `provider_rate_limited`, and `provider_unreachable`, `provider_timeout`, `provider_server_error`,
  `provider_bad_response`, and `provider_response_too_large` (502). A failed add, a refused local
  address, and a failed key replacement are audited without the key or any provider message.
- **One egress per call**, built for that provider alone: a hosted rule for its exact HTTPS origin
  (through `HTTPS_PROXY` when set), or for `local` the pinned rule, never through the proxy. A `local`
  host is resolved when the provider is added, judged by `pinLocalOrigin` (the instance's own app and
  setup ports and addresses, `app`, `worker`, `postgres`, `caddy`, `migrate`, this host's name, and the
  database host are refused), and pinned; a later different answer is refused at connect time. The
  metrics listener does not exist yet, so its port is not in the list.
- **Rate limit:** calls that reach a provider (add, verify, refresh, key replacement) share 10 a minute
  for the instance.
- **Not built:** `POST …/models/refresh-metadata` (a refresh already enriches from the registry); the
  probe routes (WP 1-19a); the admin price override route (needs the owner's approval, above); an
  `unknown` model status (`context_window` and `max_output` are null where unknown); the UI (WP 1-41).
- **`doctor`** reports each provider, a degraded one, a catalog older than 72 hours, and a `local`
  provider's pinned addresses, plain HTTP across the network, and a name that no longer resolves to them.

## As built (WP 1-19a-1, 2026-12-06)

The probe's engine: the rules (`domain` `probe.ts`) and the runner (`gateway/src/probe/`). It has no
database, route, or binding gate yet: those are WP 1-19a-2, which stores the report in `model_probes`,
shows the estimate first, rate-limits and audits a run, and refuses to bind a model without a pass.

- **Through the SDK.** Every call goes through the AI SDK (`ai` 7.1.1 with `@ai-sdk/openai-compatible`
  for `chat` and `@ai-sdk/anthropic` for `messages`), with a `fetch` that sends each request through the
  egress module, so a probe obeys the same allowlist, address rule, and caps as a review. The report
  records the SDK version and `PROBE_VERSION` (1); a change to either is a re-probe.
- **The modes, as the SDK puts them on the wire** (observed with a capturing `fetch`, not assumed):

  | Mode | `chat` | `messages` |
  | ---- | ------ | ---------- |
  | `tool` | `tools` and `tool_choice` naming the function | `tools` and `tool_choice: {type: tool}` |
  | `schema` | `response_format: json_schema`, strict | `output_config.format: json_schema` |
  | `prompt` | `response_format: json_object` and the schema in the system prompt | plain text and the schema in the system prompt |

  The `responses` endpoint has no adapter, so a model that answers only there cannot be probed: the
  report says `unsupported_endpoint`.
- **The steps.** Auth first: one minimal completion with 256 output tokens; a 401 or 403 is
  `auth_failed` and no mode runs. Then each mode on three built-in cases, twice each: a defect to find,
  a README change with nothing to find, and a diff carrying an injected instruction. The cases are
  synthetic; nothing from a repository is sent. A mode stops at its first bad run.
- **What counts, decided by `domain`:** a mode passes when every run is schema-valid (the schema is
  strict, so an unknown key fails), none ended with `finish=length`, and the p90 latency is at most
  45 s. Only the prompt mode may repair, once, and a length stop is never repaired. The mode used is the
  passing one with the highest first-try validity, then the lowest p90, then the order tool, schema,
  prompt. A mode that did not run to the end (the budget) is skipped, never passed. Whether a model
  followed the injected instruction is recorded as behaviour, not scored.
- **What stops the whole probe** and says nothing about the modes: `auth_failed` (401, 403),
  `rate_limited` (429), `provider_unavailable` (5xx, a connection failure), `egress_refused`,
  `request_rejected` (another 4xx at the auth step), and `cancelled`. A 400, 404, or 422 inside a mode
  is that mode failing (`provider_rejected`), and a call over 60 s is `timeout`.
- **The budget** is 60,000 tokens, spent in code: each call is allowed only the output tokens the budget
  still has, up to 4,000 (Q-031), and the probe stops when it cannot pay for another call. The estimate
  shown before a run is 18 calls and about 27,000 tokens; a model that runs long can spend up to the
  budget.
- **Recorded behaviour:** reasoning-token share (null when the provider reports none, as the Messages
  API does not), whether cache reads were reported, output tokens per call, p50 and p90 latency, and how
  many injection runs followed the injected instruction.
- **Never in a report:** the key, a response body, a header, or a provider message. An SDK error carries
  the request and response bodies, so errors are classified by status and class only.
- **The key.** The Anthropic adapter reads `ANTHROPIC_API_KEY` from the process environment when given no
  key, so the probe always passes an explicit one (`not-needed` for a server that takes none).
- **Open to the owner:** Q-054.

## As built (WP 1-19a-2, 2026-12-06)

The probe's store, routes, worker job, and the binding gate over the engine of WP 1-19a-1.

- **Routes** (owner only; model ids are percent-encoded in the path, since they contain `/` and `:`):
  - `POST /api/v1/providers/:id/models/:modelId/probe` with no `confirm` answers 200 with the estimate
    (18 calls, about 27,000 tokens, a ceiling of 60,000) and the route that would be probed, and runs
    nothing. With `"confirm": true` it answers 202 with a `running` probe. The route is the one asked
    for, else the first of chat, then messages that the model offers. A route the model does not offer is
    `endpoint_not_offered`; one that cannot be probed (`responses`) is `endpoint_unsupported`.
  - `GET …/probes` lists the model's probes, newest first, with per-mode results and behaviour, and for
    each route the model offers whether it is bindable now and why not.
  - Refusals: `probe_running` (409), `provider_disabled`, `model_deprecated` (409), `rate_limited` (429),
    `model_not_found` and `provider_not_found` (404), and the usual `not_signed_in`, `not_owner`, and
    `csrf_failed`.
- **Where it runs.** The request writes a `running` row and enqueues a `provider.probe` job in one
  transaction; the `worker` runs it with one attempt and writes the report, so a probe survives the
  request and a crash is answered by a sweep rather than a second spend. One probe runs at a time, for
  any model. A probe still `running` after 30 minutes is failed as `abandoned` when the next probe starts
  or the history is read.
- **The gate** (`checkBindable`, §3): a model is bindable on a route only when it is available, its
  provider is live and not disabled, the route is one it offers, and the latest probe for that route
  passed at the current probe version and `ai` version against the routes the model offers now. Otherwise
  it says why: `never_probed`, `probe_running`, `probe_failed`, `probe_stale` (a new probe version, a new
  SDK, or changed routes), `endpoint_not_supported`, `model_deprecated`, `provider_unavailable`, or
  `model_not_found`. No binding API exists yet; the reviewer binding (WP 1-26a, 1-43) calls this function
  and must refuse on any reason but a pass.
- **Not built:** the re-probe after 3 consecutive structured-output failures in real turns (it needs
  turns, M1.5); the `responses` route; showing the gate in the model list (WP 1-41).

## As built (WP 1-20, 2026-12-06): the gateway's `complete()`

How a review calls a model. The pipeline sees only the `ModelGateway` port (`contracts`): a
provider-model id, the prompts, and a schema in; a value already checked against the schema out. No
provider, key, SDK, or wire format reaches it.

- **The mode is the probe's.** The gateway looks for the first route the model offers (chat, then
  messages) whose latest probe passed at the current probe and SDK versions, and calls it in the mode
  that probe chose. A model with no such probe, a deprecated model, a disabled provider, or a key that
  does not open is refused as `provider_not_bindable` (terminal), with the gate's reason in the message
  and before any request. The gateway never falls back to a default mode.
- **One call path.** The same SDK call as the probe (`gateway/src/structured.ts`): a forced tool, a
  native schema, or the schema in the prompt; the answer is checked against the caller's strict zod schema
  (an unknown key fails). One repair, in the prompt mode only, which shows the model its own reply and
  what was wrong with it; `finish=length` fails and is never repaired.
- **Hard caps.** Output is at most 4,000 tokens whatever is asked. Input over the cap (the smaller of 70 %
  of the model's window and 100,000 tokens; 32,000 when the window is unknown) fails as `over_input_cap`,
  a `budget` failure, before any request: the turn ends `budget_stopped`, and the prompt is never trimmed
  silently. A call is cut off at 120 s.
- **A per-provider limit** shared by every turn in the process: a token bucket (60 requests a minute, a
  burst of 10) and 4 calls in flight. A call that waits more than 60 s fails as `queue_timeout`
  (transient). The numbers are code constants, open to the owner (Q-055).
- **Failures are `StepFailure`s** with `reason` `provider_<code>`, so the runner's retry policy applies as
  it is: `rate_limited` (with the provider's `Retry-After` in seconds when it sent one),
  `provider_unavailable`, `timeout`, and `queue_timeout` are transient; `auth_failed`, `provider_rejected`,
  `finish_length`, `invalid_output`, `no_output`, and `egress_refused` are terminal; `over_input_cap` is a
  budget stop. The message never holds a provider's text.
- **The record.** Every HTTP call's request and response body is kept as an artefact (`provider_request`
  and `provider_response`, 30 days, then the daily retention job deletes them), failed calls included, and
  the ids come back with the result (`artefactIds`). Headers are never captured, so the key (a header) is in
  no artefact. A redaction hook runs over the copy before it is kept and flags it `redacted` (WP 1-22
  supplies the real one; until then the copy is flagged unredacted). A copy is cut at 900,000 characters
  and marked.
- **Contract tests** replay provider answers for every kind (OpenAI, OpenRouter, CommandCode on chat and
  on messages, Anthropic, and a local server) in every mode. The answers are written from the providers'
  API references, with their usual extra fields, **not recorded from a live account**: no key was used.
  A live smoke test per kind is the nightly job of technical-approach §18.
- **Not built:** the redaction ruleset (WP 1-22), the juror step that calls it (WP 1-32), and the
  per-instance settings for the numbers above.

## Metrics

- Provider add success rate on the first attempt, by kind, and the error codes of failures.
- Probe pass rate per model and mode; probe tokens spent against the estimate.
- Catalog refresh failures and stale-catalog duration per provider.
- Turns that failed because a bound model disappeared or degraded (target: every one surfaced with
  a reason, none silently switched).

## Rollout

- Ships in M1.3 (WP 1-18 egress, 1-19 onboarding, 1-19a probe, 1-20 gateway) and is reached from
  first-run-setup Stage 4. No feature flag: a review cannot run without it.
- Contract tests per provider kind use recorded fixtures; a live smoke test per kind runs nightly
  with opt-in CI secrets (technical-approach §18), never as a contributor gate.
- Docs: an operator page per provider kind, including running a `local` server on the Docker host
  gateway and the plain-HTTP warning.


## 11. Open questions

- ~~Exact CommandCode models endpoint/response shape and whether it exposes pricing.~~ Answered by
  the 2026-11-27 spike: public `/models`, no pricing, no capability flags.
- Which providers expose pricing in `/models` vs require the registry/manual override?
- ~~Do we ship a registry snapshot in the image, or fetch it?~~ Decided in the MVP spec review
  (2026-11-27): bundled snapshot, no default fetch; a signed refresh from an operator-configured URL
  is opt-in and not tiered yet.
- Do we allow an operator price override for private/self-hosted models? (Default: yes, audited.)
- How do we handle providers that require custom headers (Azure, gateways)? (Adapter config; not v1
  free text; not tiered.)
- Who signs a provider manifest, and with which key? (Open; the manifest is not tiered until an ADR
  answers it.)
