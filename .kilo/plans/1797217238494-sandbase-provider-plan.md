# Plan: Add SandBase (sandbase.ai) as an API-key provider

## Goal / scope

Add SandBase (`https://www.sandbase.ai`, API `https://api.sandbase.ai/v1`) as an **OpenAI-compatible
API-key provider** so 9Router can route chat through it. Scope for this change is **LLM only**, single
OpenAI Chat-Completions endpoint, **seed models + passthrough**. Keep the diff minimal and reuse the
existing aggregator pattern — no new executor, translator, or UI code.

### Decisions (already agreed with user)
- Scope: **LLM only** (no image/video/data-API/agents).
- Model prefix/alias: **`sandbase`** (client calls `sandbase/<vendor>/<model>`, e.g. `sandbase/deepseek/deepseek-v4-flash`).
- Model list: **curated seed + `passthroughModels: true`** (live `/v1/models` needs a token, so no public `modelsFetcher`).
- Transports: **OpenAI-only** (SandBase translates Anthropic/Gemini upstream itself).

### Non-goals (explicitly out of scope)
- Native transports (`transports[]` for claude / openai-responses / gemini) — later phase.
- Image (`/v1/images/generations`) and image edits (repo has no `/v1/images/edits` route anyway).
- Video (Seedance/MAGI-2) — needs a custom adapter.
- `modelsFetcher` (public, unauthenticated) — SandBase `/v1/models` returns 401 without a key.
- Exact SandBase discounted pricing (`PROVIDER_PRICING` override) — later phase.

## Why this shape works (evidence from the repo)
- Provider registry is single-source: a new `open-sse/providers/registry/<id>.js` is auto-built into
  `PROVIDERS` / `PROVIDER_MODELS` / `PROVIDER_MEDIA` (`open-sse/providers/index.js:34`) and the dashboard
  derives UI + categories from `registry.display`/`registry.category` (`src/shared/constants/providers.js:13`,
  `src/shared/constants/providersDisplay.js:10`). No UI edits needed.
- OpenAI-compatible providers use `DefaultExecutor` — no executor file (`open-sse/AGENTS.md` "How to add").
- `parseModel` splits on the **first** slash (`open-sse/services/model.js:41`), so vendor-prefixed ids work:
  `sandbase/deepseek/deepseek-v4-flash` → provider `sandbase`, model `deepseek/deepseek-v4-flash`.
- Capabilities strip the vendor prefix (`open-sse/providers/capabilities.js:950`), so vision/reasoning/context
  resolve correctly for `deepseek/...`, `anthropic/...`, etc.
- Generic API-key probe already supports `validateUrl` with a Bearer header
  (`src/app/api/providers/[id]/test/testUtils.js:1025`), so the connectivity test works out of the box.
- `passthroughModels` is honored end-to-end (`src/shared/constants/models.js:20`, `isValidModel`).

### Reference implementations to copy from
- `open-sse/providers/registry/agnes.js` — key-required `/v1/models` → curated seed + passthrough + `validateUrl`, no `modelsFetcher`.
- `open-sse/providers/registry/tokenharbor.js` — aggregator display/notice style + `retry: { 429: 2 }`.
- `open-sse/providers/registry/openrouter.js` — **vendor-prefixed** model ids + passthrough (proves `/` ids are fine).
- `tests/unit/agnes-model-seeds.test.js` and `tests/unit/aggregator-providers-batch.test.js` — test patterns.

## Tasks (ordered)

### 1. New file: `open-sse/providers/registry/sandbase.js`
Shape (adapt to repo style; `display`/`notice` copied from `tokenharbor.js`):
```js
export default {
  id: "sandbase",
  priority: 120,
  alias: "sandbase",
  aliases: ["sandbase-ai"],
  uiAlias: "sandbase",
  display: {
    name: "SandBase",
    icon: "hub",              // confirm a valid material icon name used elsewhere
    color: "#0EA5A4",
    textIcon: "SB",
    website: "https://www.sandbase.ai",
    notice: {
      text: "OpenAI-compatible aggregator (Claude, GPT, Gemini, DeepSeek, Qwen, Kimi, GLM, MiniMax, Grok...). 100 free API calls/day, then pay-as-you-go. Model ids keep the vendor prefix (e.g. deepseek/deepseek-v4-flash) and are accepted via passthrough.",
      apiKeyUrl: "https://www.sandbase.ai/console/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.sandbase.ai/v1/chat/completions",
    validateUrl: "https://api.sandbase.ai/v1/models",
    retry: { 429: 2 },
  },
  // Curated seed only; /v1/models requires a key, so the live catalogue is NOT
  // fetched publicly. Any real id still works via passthroughModels below.
  models: [
    { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
    { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "minimax/minimax-m3", name: "MiniMax M3" },
    { id: "x-ai/grok-4.6", name: "Grok 4.6" },
    { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "alibaba/qwen3.8-max", name: "Qwen3.8 Max" },
    { id: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { id: "openai/gpt-4o", name: "GPT-4o" },
  ],
  passthroughModels: true,
};
```
Notes:
- Seed ids above are taken from SandBase docs/homepage and **must be verified** against a live `GET /v1/models`
  with a real key before merge (see Validation). Wrong seeds are harmless (passthrough covers them) but should
  still be accurate.
- `icon`: pick an existing material icon already used in other registry entries (grep `icon:` in `open-sse/providers/registry/*.js`); do not invent a name.
- Do **not** add `modelsFetcher`, `transports`, `oauth`, `serviceKinds`, or `features.usage`.
- Optional: `hasFree: true` (badge) since there are 100 free calls/day — decide during review; default omit to keep minimal.

### 2. Register the entry in `open-sse/providers/registry/index.js`
This file has **no generator script in the repo** (comment says auto-generated; `scripts/` does not produce it),
so append manually:
- After `import p161 from "./chatgpt.js";` (line 157) add: `import p162 from "./sandbase.js";`
- At the end of the default array, after `p161,` (line 312) add: `p162,`
- Use `p162` (next free index) to avoid collisions with existing/skipped numbers.

### 3. Test: `tests/unit/sandbase-provider.test.js`
Model on `tests/unit/agnes-model-seeds.test.js` + `tests/unit/aggregator-providers-batch.test.js`:
- Registry entry exists, `category === "apikey"`, `transport.baseUrl === "https://api.sandbase.ai/v1/chat/completions"`,
  `PROVIDERS["sandbase"].format === "openai"`.
- `getExecutor("sandbase")` is a `DefaultExecutor`.
- `passthroughModels === true`; `modelsFetcher` is `undefined`.
- Every seed model has a non-empty `name`; ids are unique.
- Alias resolution: `resolveProviderAlias("sandbase") === "sandbase"`; `parseModel("sandbase/deepseek/deepseek-v4-flash")`
  → `{ provider: "sandbase", model: "deepseek/deepseek-v4-flash" }` (guards the vendor-prefix claim).
- Optional: `isValidModel("sandbase", "whatever/model") === true` (passthrough).

### 4. Refresh regression baselines (intentional)
Adding a provider changes the committed snapshots; regenerate:
- `node tests/__baseline__/snapshot-providers.mjs` (rewrites `providers-baseline.json`)
- `node tests/__baseline__/verify-alias.mjs --snapshot` (rewrites `alias-baseline.json`; `modelKeys` changes)
- Inspect the diffs: only `+ sandbase` provider and `+ sandbase` model key should appear. Do not re-snapshot
  if unrelated providers also changed.

### 5. (Optional, recommended) Dashboard "refresh models via connection"
Add one line to `PROVIDER_MODELS_CONFIG` in `src/app/api/providers/[id]/models/route.js` (near `openrouter`, line 317):
```js
sandbase: createOpenAIModelsConfig("https://api.sandbase.ai/v1/models"),
```
This route sends the connection's `apiKey` as `Authorization: Bearer`, so the key-protected `/v1/models` works
per connection. Skip if you want the absolute minimum diff (seed + passthrough is enough to function).

### 6. (Optional) Docs
- `README.md` → add SandBase to the "API Key Providers" table row.
- `CHANGELOG.md` → Conventional Commit style entry `feat(providers): add SandBase aggregator`.
- Logo `public/providers/sandbase.png` is optional — `ProviderIcon` falls back to `textIcon` when the file is missing.

## Validation plan
1. Connectivity: add a SandBase key in Dashboard → Providers → SandBase; the test button hits `validateUrl`
   with Bearer (expect 200 valid, 401 invalid).
2. `GET /v1/models` through 9Router lists the seed ids; an unlisted but valid id also resolves (passthrough).
3. End-to-end: `POST http://localhost:20128/v1/chat/completions` with
   `{"model":"sandbase/deepseek/deepseek-v4-flash","messages":[{"role":"user","content":"hi"}]}` returns a valid stream.
4. Tests: from `tests/`, `npx vitest run` (or `npx vitest run unit/sandbase-provider.test.js`); then `npx eslint .`.
5. Regression: `node tests/__baseline__/verify-no-regression.mjs` shows no unexpected delta beyond the new provider.
6. (If a key is available) probe `GET https://api.sandbase.ai/v1/models` and reconcile the seed list against the
   live catalogue before finalizing.

## Risks / edge cases
- **Vendor-prefixed ids**: model picker shows `deepseek/deepseek-v4-flash`; clients must call `sandbase/deepseek/...`.
  Covered by `parseModel` first-slash split.
- **Seed drift**: SandBase's catalogue rotates; passthrough + (optional) per-connection refresh mitigate this.
- **Error codes**: 402 (org spending limit), 403 (key limit) are surfaced as-is; multi-account/combo fallback still applies.
- **No generator for `registry/index.js`**: manual append required; keep `p162` numbering to avoid duplicate keys.
- **Pricing**: dashboard cost is an estimate from canonical `MODEL_PRICING`, not SandBase's exact discounted rates.

## Security notes
- API key is stored only in `providerConnections`; never logged. `validateUrl` uses the existing generic Bearer
  probe. Base host is fixed (`api.sandbase.ai`) → no new SSRF surface. No secrets added to env or README.

## Suggested commit split
1. `feat(providers): add SandBase aggregator` — registry file + `registry/index.js` + unit test + baseline refresh.
2. `feat(providers): refresh SandBase models per connection` — optional `PROVIDER_MODELS_CONFIG` line.
3. `docs: list SandBase provider` — optional README/CHANGELOG.

## Open items (resolved unless noted)
- Alias/prefix `sandbase` — decided.
- `category` = `apikey` — decided (aggregator with small free allowance).
- `hasFree: true` badge and final seed list — confirm against a live key during implementation.
