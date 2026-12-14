export default {
  id: "sandbase",
  priority: 120,
  alias: "sandbase",
  aliases: [
    "sandbase-ai",
  ],
  uiAlias: "sandbase",
  display: {
    name: "SandBase",
    icon: "hub",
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
    retry: {
      429: 2,
    },
  },
  // Curated seed only; /v1/models requires a key, so the live catalogue is NOT
  // fetched publicly. Any real id still works via passthroughModels below.
  // Ids keep the upstream vendor prefix (deepseek/..., openai/...) and are
  // resolved by the first-slash split in services/model.js.
  models: [
    { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
    { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek/deepseek-v4.1-flash:free", name: "DeepSeek V4.1 Flash (Free)" },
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
