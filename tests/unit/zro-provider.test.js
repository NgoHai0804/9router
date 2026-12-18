import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import zro from "../../open-sse/providers/registry/zro.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { PROVIDER_MODELS, getModelSupportedFormats, isValidModel } from "../../open-sse/config/providerModels.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";

// Zro (zro.moonmath.ai) by MoonMath.ai exposes three surfaces from one host:
// OpenAI Chat Completions (/v1/chat/completions), OpenAI Responses
// (/v1/responses) and Anthropic Messages (/v1/messages), all authenticated
// with the same `sk-...` bearer key. /v1/models is key-gated, so the registry
// ships the documented seed list plus passthroughModels.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("zro registry entry", () => {
  it("is registered exactly once", () => {
    expect(REGISTRY.filter((e) => e.id === "zro")).toHaveLength(1);
  });

  it("is an API-key provider with the expected transport", () => {
    expect(zro.category).toBe("apikey");
    expect(zro.authType).toBe("apikey");
    expect(zro.transport.baseUrl).toBe("https://zro.moonmath.ai/v1/chat/completions");
    expect(zro.transport.validateUrl).toBe("https://zro.moonmath.ai/v1/models");
    expect(zro.transport.retry).toEqual({ 429: 2 });
  });

  it("builds an openai-format PROVIDERS entry through the shared DefaultExecutor", () => {
    expect(PROVIDERS.zro).toBeDefined();
    expect(PROVIDERS.zro.format).toBe("openai");
    expect(PROVIDERS.zro.baseUrl).toBe("https://zro.moonmath.ai/v1/chat/completions");
    expect(getExecutor("zro")).toBeInstanceOf(DefaultExecutor);
  });

  it("exposes aliases and a UI display", () => {
    expect(zro.alias).toBe("zro");
    expect(zro.aliases).toContain("zro-ai");
    expect(zro.aliases).toContain("moonmath");
    expect(zro.display?.name).toBe("Zro");
    expect(zro.display?.textIcon).toBeTruthy();
    expect(zro.display?.notice?.apiKeyUrl).toBe("https://zro.moonmath.ai/api-keys");
  });

  it("accepts arbitrary model ids via passthrough", () => {
    expect(zro.passthroughModels).toBe(true);
    expect(isValidModel("zro", "some-future-model", new Set(["zro"]))).toBe(true);
  });

  it("does not claim a public modelsFetcher for the key-gated endpoint", () => {
    expect(zro.modelsFetcher).toBeUndefined();
  });

  it("ships the documented seed models", () => {
    const ids = zro.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1214",
      "glm-5.3",
      "ergo",
      "dolly2-security",
      "abyss1",
      "auto",
    ]);
    for (const m of zro.models) {
      expect(typeof m.name, m.id).toBe("string");
      expect(m.name.length, m.id).toBeGreaterThan(0);
    }
  });
});

describe("zro multi-surface API", () => {
  it("declares openai, claude and openai-responses transports", () => {
    expect(PROVIDERS.zro.transports.map((t) => t.format))
      .toEqual(["openai", "claude", "openai-responses"]);
  });

  it("points each transport at its documented endpoint", () => {
    expect(resolveTransport("zro", "openai").baseUrl).toBe("https://zro.moonmath.ai/v1/chat/completions");
    expect(resolveTransport("zro", "claude").baseUrl).toBe("https://zro.moonmath.ai/v1/messages");
    expect(resolveTransport("zro", "openai-responses").baseUrl).toBe("https://zro.moonmath.ai/v1/responses");
  });

  it("authenticates every surface with the bearer key", () => {
    for (const format of ["openai", "claude", "openai-responses"]) {
      const t = resolveTransport("zro", format);
      expect(t.auth.header).toBe("Authorization");
      expect(t.auth.scheme).toBe("bearer");
    }
    expect(resolveTransport("zro", "claude").auth.anthropicVersion).toBe(true);
  });

  it("declares the reasoning wire shape per transport", () => {
    expect(resolveTransport("zro", "openai").thinkingFormat).toBe("openai");
    expect(resolveTransport("zro", "claude").thinkingFormat).toBe("claude-adaptive");
    expect(resolveTransport("zro", "openai-responses").thinkingFormat).toBe("openai-responses");
  });

  it("leaves lane selection open (every surface serves every model)", () => {
    for (const m of zro.models) {
      expect(getModelSupportedFormats("zro", m.id)).toBeFalsy();
    }
  });
});

describe("zro capabilities, pricing and thinking levels", () => {
  it("publishes the documented limits and modalities", () => {
    expect(getCapabilitiesForModel("zro", "deepseek-v4.1-flash")).toMatchObject({
      vision: true, reasoning: true, tools: true, contextWindow: 1000000, maxOutput: 64000,
    });
    expect(getCapabilitiesForModel("zro", "deepseek-v4.1-flash-1214")).toMatchObject({
      vision: true, contextWindow: 1000000, maxOutput: 64000,
    });
    expect(getCapabilitiesForModel("zro", "glm-5.3")).toMatchObject({
      vision: false, reasoning: true, contextWindow: 1000000, maxOutput: 131072,
    });
    expect(getCapabilitiesForModel("zro", "ergo")).toMatchObject({
      vision: false, reasoning: true, contextWindow: 1000000, maxOutput: 128000,
    });
    expect(getCapabilitiesForModel("zro", "dolly2-security")).toMatchObject({
      vision: false, reasoning: true, contextWindow: 1000000, maxOutput: 131072,
    });
    expect(getCapabilitiesForModel("zro", "abyss1")).toMatchObject({
      vision: false, reasoning: true, contextWindow: 1000000, maxOutput: 64000,
    });
    expect(getCapabilitiesForModel("zro", "auto")).toMatchObject({
      reasoning: true, contextWindow: 1000000, maxOutput: 131072,
    });
  });

  it("uses Zro's list rates instead of the canonical model rates", () => {
    expect(getPricingForModel("zro", "deepseek-v4.1-flash")).toMatchObject({ input: 0.30, output: 1.10, cached: 0.01 });
    expect(getPricingForModel("zro", "glm-5.3")).toMatchObject({ input: 1.40, output: 4.20, cached: 0.30 });
    expect(getPricingForModel("zro", "ergo")).toMatchObject({ input: 1.00, output: 3.00, cached: 0.03 });
    expect(getPricingForModel("zro", "dolly2-security")).toMatchObject({ input: 2.10, output: 6.30, cached: 0.45 });
    expect(getPricingForModel("zro", "abyss1")).toMatchObject({ input: 0.30, output: 1.10, cached: 0.01 });
  });

  it("advertises each model's documented effort levels", () => {
    expect(getThinkingLevels("zro", "deepseek-v4.1-flash")).toEqual(["none", "low", "high", "max"]);
    expect(getThinkingLevels("zro", "deepseek-v4.1-flash-1214")).toEqual(["none", "low", "high", "max"]);
    expect(getThinkingLevels("zro", "glm-5.3")).toEqual(["low", "high", "max"]);
    expect(getThinkingLevels("zro", "dolly2-security")).toEqual(["low", "high", "max"]);
    expect(getThinkingLevels("zro", "ergo")).toEqual(["none", "high"]);
    expect(getThinkingLevels("zro", "abyss1")).toEqual(["none", "low", "high", "max"]);
  });
});

describe("zro model resolution and wiring", () => {
  it("resolves the zro aliases to zro", () => {
    expect(resolveProviderAlias("zro")).toBe("zro");
    expect(resolveProviderAlias("zro-ai")).toBe("zro");
    expect(resolveProviderAlias("moonmath")).toBe("zro");
  });

  it("maps zro/<model> to the bare upstream model id", () => {
    expect(parseModel("zro/deepseek-v4.1-flash")).toEqual({
      provider: "zro",
      model: "deepseek-v4.1-flash",
      isAlias: false,
      providerAlias: "zro",
    });
  });

  it("publishes a model key for the dashboard", () => {
    expect(PROVIDER_MODELS.zro).toBeDefined();
    const ids = PROVIDER_MODELS.zro.map((m) => m.id);
    expect(ids).toContain("deepseek-v4.1-flash");
    expect(ids).toContain("auto");
  });

  it("registers the key-gated /v1/models resolver", () => {
    const route = readFileSync(
      join(REPO_ROOT, "src", "app", "api", "providers", "[id]", "models", "route.js"),
      "utf8",
    );
    expect(route).toContain('zro: createOpenAIModelsConfig("https://zro.moonmath.ai/v1/models")');
  });

  it("ships the provider logo", () => {
    expect(existsSync(join(REPO_ROOT, "public", "providers", "zro.png"))).toBe(true);
  });
});
