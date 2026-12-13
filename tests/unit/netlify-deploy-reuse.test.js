import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRelayFunctionZip } from "../../src/lib/network/netlifyRelay.js";

const models = vi.hoisted(() => ({
  createProxyPool: vi.fn(async (data) => ({ id: "pool-new", ...data })),
  updateProxyPool: vi.fn(async (id, data) => ({ id, ...data })),
  getProxyPools: vi.fn(async () => []),
}));

vi.mock("@/models", () => models);

const { POST } = await import("../../src/app/api/proxy-pools/netlify-deploy/route.js");

const { sha256 } = buildRelayFunctionZip();
const RELAY_URL = "https://my-relay.netlify.app/.netlify/functions/relay";

function setupFetch({ siteExists }) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const u = String(url);
    const method = options.method || "GET";
    calls.push({ url: u, method });
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (u.includes("/sites?name=")) {
      return json(siteExists ? [{ id: "site-1", ssl_url: "https://my-relay.netlify.app" }] : []);
    }
    if (/\/sites$/.test(u) && method === "POST") {
      return json({ id: "site-new", ssl_url: "https://my-relay.netlify.app" }, 201);
    }
    if (/\/sites\/[^/]+\/deploys$/.test(u)) {
      return json({ id: "deploy-1", required: [], required_functions: [sha256] }, 201);
    }
    if (u.includes("/deploys/deploy-1/functions/relay")) {
      return json({});
    }
    if (u.includes("/deploys/deploy-1")) {
      return json({ state: "ready" });
    }
    return json({});
  }));
  return calls;
}

const request = () => new Request("http://localhost/api/proxy-pools/netlify-deploy", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ netlifyToken: "nfp_test", projectName: "my-relay" }),
});

beforeEach(() => {
  models.createProxyPool.mockClear();
  models.updateProxyPool.mockClear();
  models.getProxyPools.mockReset();
  models.getProxyPools.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllGlobals());

describe("POST /api/proxy-pools/netlify-deploy", () => {
  it("reuses an existing site by name and uploads the new relay bundle instead of failing on a taken name", async () => {
    const calls = setupFetch({ siteExists: true });
    models.getProxyPools.mockResolvedValue([{ id: "pool-1", proxyUrl: RELAY_URL }]);

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.redeployed).toBe(true);
    // Reused the site: no new site was POSTed.
    expect(calls.some((c) => /\/sites$/.test(c.url) && c.method === "POST")).toBe(false);
    // The updated function was uploaded to the existing site's deploy.
    expect(calls.some((c) => c.method === "PUT" && c.url.includes("/functions/relay"))).toBe(true);
    // Existing pool updated in place, no duplicate.
    expect(models.updateProxyPool).toHaveBeenCalledWith("pool-1", expect.objectContaining({ type: "netlify" }));
    expect(models.createProxyPool).not.toHaveBeenCalled();
  });

  it("creates the site and pool when the name is new", async () => {
    const calls = setupFetch({ siteExists: false });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.redeployed).toBe(false);
    expect(calls.some((c) => /\/sites$/.test(c.url) && c.method === "POST")).toBe(true);
    expect(models.createProxyPool).toHaveBeenCalledWith(expect.objectContaining({ type: "netlify", proxyUrl: RELAY_URL }));
    expect(models.updateProxyPool).not.toHaveBeenCalled();
  });
});
