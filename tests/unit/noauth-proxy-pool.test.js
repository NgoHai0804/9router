import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  getProxyPoolById: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/models", () => ({
  getProxyPoolById: mocks.getProxyPoolById,
}));
vi.mock("@/lib/network/connectionProxy", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  };
});
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.getProxyPools.mockResolvedValue([]);
  mocks.resolveConnectionProxyConfig.mockResolvedValue({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    proxyPoolId: null,
    vercelRelayUrl: "",
    strictProxy: false,
  });
});

describe("auth no-auth Proxy Pool configuration", () => {
  it("uses the selected Proxy Pool and exposes it for failover", async () => {
    mocks.getSettings.mockResolvedValue({
      providerStrategies: { opencode: { proxyPoolId: "pool-1" } },
    });
    mocks.resolveConnectionProxyConfig.mockResolvedValue({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://pool.example:8080",
      connectionNoProxy: "",
      proxyPoolId: "pool-1",
      vercelRelayUrl: "",
      strictProxy: false,
    });

    const creds = await getProviderCredentials("opencode");

    expect(mocks.resolveConnectionProxyConfig).toHaveBeenCalledWith({ proxyPoolId: "pool-1" });
    expect(creds.providerSpecificData).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://pool.example:8080",
      proxyCandidates: ["http://pool.example:8080"],
    });
  });

  it("ignores retired custom proxy URLs saved in settings", async () => {
    mocks.getSettings.mockResolvedValue({
      providerStrategies: {
        opencode: {
          proxyPoolId: "pool-1",
          proxyUrls: ["http://legacy.invalid:8080"],
          rotateStrategy: "round-robin",
        },
      },
    });
    mocks.getProxyPools.mockResolvedValue([
      { id: "pool-1", type: "http", isActive: true, proxyUrl: "http://pool.example:8080" },
      { id: "pool-2", type: "http", isActive: true, proxyUrl: "http://pool2.example:8080" },
    ]);
    mocks.resolveConnectionProxyConfig.mockImplementation(async ({ proxyPoolId }) => ({
      connectionProxyEnabled: true,
      connectionProxyUrl: proxyPoolId === "pool-2"
        ? "http://pool2.example:8080"
        : "http://pool.example:8080",
      connectionNoProxy: "",
      proxyPoolId,
      vercelRelayUrl: "",
      strictProxy: false,
    }));

    const creds = await getProviderCredentials("opencode");

    expect(creds.providerSpecificData.connectionProxyUrl).toBe("http://pool.example:8080");
    expect(creds.providerSpecificData.proxyCandidates).toEqual([
      "http://pool.example:8080",
      "http://pool2.example:8080",
    ]);
    expect(creds.providerSpecificData.proxyCandidates).not.toContain("http://legacy.invalid:8080");
  });

  it("skips relay pools when rotating pools for opencode", async () => {
    mocks.getSettings.mockResolvedValue({
      providerStrategies: { opencode: { rotateStrategy: "round-robin" } },
    });
    mocks.getProxyPools.mockResolvedValue([
      { id: "relay-1", type: "cloudflare", isActive: true, proxyUrl: "https://relay.example" },
      { id: "http-1", type: "http", isActive: true, proxyUrl: "http://proxy.example:8080" },
    ]);
    const pickedPoolIds = [];
    mocks.resolveConnectionProxyConfig.mockImplementation(async ({ proxyPoolId }) => {
      pickedPoolIds.push(proxyPoolId);
      return {
        connectionProxyEnabled: proxyPoolId === "http-1",
        connectionProxyUrl: proxyPoolId === "http-1" ? "http://proxy.example:8080" : "",
        connectionNoProxy: "",
        proxyPoolId,
        vercelRelayUrl: proxyPoolId === "relay-1" ? "https://relay.example" : "",
        strictProxy: false,
      };
    });

    const creds = await getProviderCredentials("opencode");

    expect(pickedPoolIds).toEqual(["http-1"]);
    expect(creds.providerSpecificData.proxyCandidates).toEqual(["http://proxy.example:8080"]);
    expect(creds.providerSpecificData.vercelRelayUrl).toBe("");
  });

  it("returns no proxy when Proxy Pool is None and no rotation is set", async () => {
    const creds = await getProviderCredentials("opencode");

    expect(mocks.resolveConnectionProxyConfig).toHaveBeenCalledWith({ proxyPoolId: "" });
    expect(creds.providerSpecificData).toMatchObject({
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      proxyCandidates: [],
    });
  });
});
