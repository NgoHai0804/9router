import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

const disabled = vi.hoisted(() => ({ getDisabledModels: vi.fn(async () => ({})) }));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => disabled);

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { GET: getExposed } = await import("../../src/app/api/models/exposed/route.js");

const TOKENROUTER_MODEL = "anthropic/claude-haiku-4.5";

function withTokenrouterConnection() {
  db.getProviderConnections.mockResolvedValue([{
    id: "conn-1",
    provider: "tokenrouter",
    isActive: true,
    providerSpecificData: {},
  }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  disabled.getDisabledModels.mockResolvedValue({});
  // Fail every live catalog fetch so resolvers fall back to the static registry,
  // keeping these assertions deterministic and offline.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
});

afterEach(() => vi.unstubAllGlobals());

describe("/v1/models provider exposure", () => {
  it("does not expose models of hidden no-auth providers", async () => {
    withTokenrouterConnection();
    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);
    // mimo-free is a hidden, dead free channel: it has no dashboard entry, so a
    // model there could never be disabled and must not be exposed.
    expect(ids.some((id) => id.startsWith("mmf/"))).toBe(false);
  });

  it("still exposes visible no-auth free providers", async () => {
    withTokenrouterConnection();
    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);
    expect(ids.some((id) => id.startsWith("oc/"))).toBe(true);
  });

  it("honours the disable blacklist by default", async () => {
    withTokenrouterConnection();
    disabled.getDisabledModels.mockResolvedValue({ tokenrouter: [TOKENROUTER_MODEL] });
    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id === `tokenrouter/${TOKENROUTER_MODEL}`)).toBe(false);
  });

  it("can include disabled ids so the dashboard can render and restore them", async () => {
    withTokenrouterConnection();
    disabled.getDisabledModels.mockResolvedValue({ tokenrouter: [TOKENROUTER_MODEL] });
    const models = await buildModelsList(["llm"], { includeDisabled: true });
    expect(models.some((m) => m.id === `tokenrouter/${TOKENROUTER_MODEL}`)).toBe(true);
  });
});

describe("GET /api/models/exposed", () => {
  const call = (provider) =>
    getExposed(new Request(`http://localhost/api/models/exposed${provider ? `?provider=${provider}` : ""}`));

  it("returns this provider's bare exposed ids, including disabled ones", async () => {
    withTokenrouterConnection();
    disabled.getDisabledModels.mockResolvedValue({ tokenrouter: [TOKENROUTER_MODEL] });

    const response = await call("tokenrouter");
    expect(response.status).toBe(200);
    const { ids } = await response.json();

    expect(ids).toContain(TOKENROUTER_MODEL);
    // Per-provider build: no other provider's ids leak in.
    expect(ids.every((id) => !id.startsWith("oc/"))).toBe(true);
  });

  it("resolves a visible no-auth free provider so its models stay togglable", async () => {
    withTokenrouterConnection();
    const response = await call("opencode");
    const { ids } = await response.json();
    expect(ids.length).toBeGreaterThan(0);
  });

  it("rejects a missing provider", async () => {
    expect((await call("")).status).toBe(400);
  });
});
