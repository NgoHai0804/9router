import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PROVIDERS } from "../../open-sse/config/providers.js";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  testProxyUrl: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json(body, init = {}) {
      return new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  },
}));

vi.mock("@/models", () => ({ getProviderNodeById: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

vi.mock("@/lib/network/proxyTest", () => ({
  testProxyUrl: mocks.testProxyUrl,
}));

const originalFetch = global.fetch;
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

const makeResponse = (status) => new Response(JSON.stringify({ data: [] }), {
  status,
  headers: { "Content-Type": "application/json" },
});

describe("TokenRouter provider connection test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
    mocks.resolveConnectionProxyConfig.mockResolvedValue({});
    mocks.testProxyUrl.mockResolvedValue({ ok: true });
    mocks.updateProviderConnection.mockResolvedValue(undefined);
    mocks.getProviderConnectionById.mockResolvedValue({
      id: "tokenrouter-connection",
      provider: "tokenrouter",
      authType: "apikey",
      apiKey: "tr-key",
      providerSpecificData: {},
    });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("probes the registry validateUrl with a Bearer key instead of failing as unsupported", async () => {
    global.fetch.mockResolvedValue(makeResponse(200));

    const result = await testSingleConnection("tokenrouter-connection");

    expect(result.error).not.toBe("Provider test not supported");
    expect(result.valid).toBe(true);
    expect(global.fetch).toHaveBeenCalledWith(
      PROVIDERS.tokenrouter.validateUrl,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tr-key" }),
      }),
    );
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "tokenrouter-connection",
      expect.objectContaining({ testStatus: "active", lastError: null }),
    );
  });

  it("marks the connection errored when the gateway rejects the key", async () => {
    global.fetch.mockResolvedValue(makeResponse(401));

    const result = await testSingleConnection("tokenrouter-connection");

    expect(result.valid).toBe(false);
    expect(result.error).toBe("Invalid API key");
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "tokenrouter-connection",
      expect.objectContaining({ testStatus: "error", lastError: "Invalid API key" }),
    );
  });
});
