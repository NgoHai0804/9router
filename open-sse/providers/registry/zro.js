// Zro (zro.moonmath.ai) by MoonMath.ai — pay-as-you-go inference for open-weight
// models. One `sk-...` key works across three API surfaces from the same host:
//   POST https://zro.moonmath.ai/v1/chat/completions  (OpenAI Chat Completions)
//   POST https://zro.moonmath.ai/v1/responses         (OpenAI Responses)
//   POST https://zro.moonmath.ai/v1/messages          (Anthropic Messages)
//   GET  https://zro.moonmath.ai/v1/models            (key-scoped catalogue)
// Every model streams, supports tools, reasoning effort and automatic prompt
// caching (optional x-zro-cache-ttl header), and accepts both bare ids and the
// `zro/` alias. Model ids are bare so 9Router's `zro/<model>` prefix maps 1:1.
// Docs: https://zro.moonmath.ai/docs and https://zro.moonmath.ai/docs/api

export default {
  id: "zro",
  priority: 120,
  alias: "zro",
  aliases: ["zro-ai", "moonmath"],
  uiAlias: "zro",
  display: {
    name: "Zro",
    icon: "flare",
    // The mark is a black/white geometric zero on a near-black tile.
    color: "#111111",
    textIcon: "ZR",
    website: "https://zro.moonmath.ai",
    notice: {
      text: "Zro by MoonMath.ai: pay-as-you-go access to DeepSeek, GLM, Ergo and uncensored variants over the OpenAI Chat Completions, Responses and Anthropic Messages APIs. One sk-... key covers every surface; streaming, tool calling, reasoning effort (none/low/high/max), automatic prompt caching and the zro/ model alias are supported. Free daily allowance requests may be logged; paid plans include zero request retention.",
      apiKeyUrl: "https://zro.moonmath.ai/api-keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://zro.moonmath.ai/v1/chat/completions",
    validateUrl: "https://zro.moonmath.ai/v1/models",
    retry: {
      429: 2,
    },
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  // Multi-endpoint: match the client's sourceFormat so no lossy translation runs.
  // No per-model supportedFormats: Zro documents all three surfaces for every
  // model on the same host (and accepts the zro/ alias on every endpoint).
  transports: [
    { format: "openai", baseUrl: "https://zro.moonmath.ai/v1/chat/completions", auth: { combined: true, header: "Authorization", scheme: "bearer" }, thinkingFormat: "openai" },
    // Messages clients (Claude Code) authenticate with the same bearer token.
    // Zro accepts `thinking` and `output_config.effort`, matching claude-adaptive.
    { format: "claude", baseUrl: "https://zro.moonmath.ai/v1/messages", auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true }, thinkingFormat: "claude-adaptive" },
    { format: "openai-responses", baseUrl: "https://zro.moonmath.ai/v1/responses", auth: { combined: true, header: "Authorization", scheme: "bearer" }, thinkingFormat: "openai-responses" },
  ],
  // Seed list from https://zro.moonmath.ai/docs/models (1M context on every
  // model). The catalogue rotates and /v1/models is key-gated, so this is the
  // offline fallback; passthroughModels covers any other id.
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "ergo", name: "Ergo" },
    { id: "dolly2-security", name: "Dolly 2 Security" },
    { id: "abyss1", name: "Abyss 1" },
    { id: "auto", name: "Auto" },
  ],
  passthroughModels: true,
};
