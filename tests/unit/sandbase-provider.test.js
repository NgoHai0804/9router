import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { PROVIDER_MODELS, isValidModel } from "../../open-sse/config/providerModels.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import sandbase from "../../open-sse/providers/registry/sandbase.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";

// SandBase (sandbase.ai) is an OpenAI-compatible aggregator. Its /v1/models
// endpoint is key-gated, so the registry ships a curated seed plus
// passthroughModels instead of a public modelsFetcher. Model ids keep the
// upstream vendor prefix (e.g. deepseek/deepseek-v4-flash).

describe("sandbase registry entry", () => {
  it("is registered exactly once", () => {
    expect(REGISTRY.filter((e) => e.id === "sandbase")).toHaveLength(1);
  });

  it("is an API-key provider with the expected transport", () => {
    expect(sandbase.category).toBe("apikey");
    expect(sandbase.authType).toBe("apikey");
    expect(sandbase.transport.baseUrl).toBe("https://api.sandbase.ai/v1/chat/completions");
    expect(sandbase.transport.validateUrl).toBe("https://api.sandbase.ai/v1/models");
  });

  it("builds an openai-format PROVIDERS entry through the shared DefaultExecutor", () => {
    expect(PROVIDERS.sandbase).toBeDefined();
    expect(PROVIDERS.sandbase.format).toBe("openai");
    expect(PROVIDERS.sandbase.baseUrl).toBe("https://api.sandbase.ai/v1/chat/completions");
    expect(getExecutor("sandbase")).toBeInstanceOf(DefaultExecutor);
  });

  it("exposes aliases and a UI display", () => {
    expect(sandbase.alias).toBe("sandbase");
    expect(sandbase.aliases).toContain("sandbase-ai");
    expect(sandbase.display?.name).toBe("SandBase");
    expect(sandbase.display?.textIcon).toBeTruthy();
  });

  it("accepts arbitrary model ids via passthrough", () => {
    expect(sandbase.passthroughModels).toBe(true);
    expect(isValidModel("sandbase", "whatever/vendor-model", new Set(["sandbase"]))).toBe(true);
  });

  it("does not claim a public modelsFetcher for the key-gated endpoint", () => {
    expect(sandbase.modelsFetcher).toBeUndefined();
  });

  it("keeps a curated seed of unique, named models", () => {
    const ids = sandbase.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of sandbase.models) {
      expect(typeof m.name, m.id).toBe("string");
      expect(m.name.length, m.id).toBeGreaterThan(0);
    }
  });
});

describe("sandbase model resolution", () => {
  it("resolves the sandbase alias to itself", () => {
    expect(resolveProviderAlias("sandbase")).toBe("sandbase");
  });

  it("splits on the first slash so vendor-prefixed ids survive", () => {
    expect(parseModel("sandbase/deepseek/deepseek-v4-flash")).toEqual({
      provider: "sandbase",
      model: "deepseek/deepseek-v4-flash",
      isAlias: false,
      providerAlias: "sandbase",
    });
  });

  it("publishes a model key for the dashboard", () => {
    expect(PROVIDER_MODELS.sandbase).toBeDefined();
    expect(PROVIDER_MODELS.sandbase.map((m) => m.id)).toContain("deepseek/deepseek-v4-flash");
  });
});
