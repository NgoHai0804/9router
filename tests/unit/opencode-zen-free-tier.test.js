import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchMock,
}));

import { OpenCodeZenExecutor } from "../../open-sse/executors/opencode-zen.js";
import { OPENCODE_SESSION_RE } from "../../open-sse/executors/opencode-zen.js";
import { isOpencodeFreeTierModel } from "../../open-sse/providers/models/helpers.js";

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("data: ok\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }));
});

describe("isOpencodeFreeTierModel", () => {
  it("detects -free suffixed ids", () => {
    for (const m of [
      "mimo-v2.6-flash-free",
      "muse-spark-1.3-contributor-free",
      "big-pickle-free",
      "deepseek-v4-flash-free",
      "jev-1.13-free",
    ]) {
      expect(isOpencodeFreeTierModel(m)).toBe(true);
    }
  });

  it("ignores paid models", () => {
    for (const m of ["big-pickle", "muse-spark-1.3", "gpt-5.5", "claude-opus-5", "kimi-k3"]) {
      expect(isOpencodeFreeTierModel(m)).toBe(false);
    }
  });

  it("strips thinking suffixes and provider prefixes before matching", () => {
    expect(isOpencodeFreeTierModel("mimo-v2.6-flash-free(xhigh)")).toBe(true);
    expect(isOpencodeFreeTierModel("muse-spark-1.3-contributor-free(1m)")).toBe(true);
    expect(isOpencodeFreeTierModel("ocfree/mimo-v2.6-flash-free")).toBe(true);
    expect(isOpencodeFreeTierModel("big-pickle(max)")).toBe(false);
    expect(isOpencodeFreeTierModel("")).toBe(false);
    expect(isOpencodeFreeTierModel(null)).toBe(false);
  });
});

describe("OpenCodeZenExecutor free-tier delegation", () => {
  const execute = (model, body, overrides = {}) => new OpenCodeZenExecutor().execute({
    model,
    body,
    stream: true,
    credentials: { apiKey: "oc_sk_test_key", connectionId: "conn_test", ...overrides },
  });

  it("runs free chat models on the OpenCode Free lane with the v2 fingerprint", async () => {
    const result = await execute("deepseek-v4.1-flash-free", {
      messages: [{ role: "user", content: "hi" }],
    });

    expect(result.url).toBe("https://opencode.ai/inference/v1/chat/completions");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://opencode.ai/inference/v1/chat/completions");
    expect(init.headers["Authorization"]).toBe("Bearer public");
    expect(init.headers["User-Agent"]).toBe("opencode/latest/2.0.26/cli");
    expect(init.headers["x-opencode-client"]).toBe("cli");
    expect(init.headers["x-opencode-session"]).toMatch(OPENCODE_SESSION_RE);
    expect(init.headers["x-opencode-session-id"]).toBe(init.headers["x-opencode-session"]);
    expect(init.headers["x-session-affinity"]).toBe(init.headers["x-opencode-session"]);
    expect(init.headers["x-session-id"]).toBe(init.headers["x-opencode-session"]);
    expect("x-opencode-request" in init.headers).toBe(false);
    // Free-lane requests must use the impersonating TLS transport.
    expect(typeof init.directFetch).toBe("function");
    expect(init.directFetch.proxyCapable).toBe(true);

    const sent = JSON.parse(init.body);
    expect(sent.stream).toBe(true);
    expect(sent.tools.map((tool) => tool.function?.name)).toEqual(["edit", "glob", "grep", "read", "shell"]);
    expect(sent.messages[0].role).toBe("system");
    expect(sent.messages[0].content).toContain("<env>");
  });

  it("routes free Responses models to /responses with flat fingerprint tools", async () => {
    const result = await execute("muse-spark-1.3-contributor-free", {
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    });

    expect(result.url).toBe("https://opencode.ai/inference/v1/responses");
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.tools.map((tool) => tool.name)).toEqual(["edit", "glob", "grep", "read", "shell"]);
    expect(sent.instructions).toContain("<env>");
    expect(sent.tool_choice).toBe("auto");
  });

  it("keeps paid models on the keyed Zen lane without the free fingerprint", async () => {
    const result = await execute("big-pickle", {
      messages: [{ role: "user", content: "hi" }],
    });

    expect(result.url).toBe("https://opencode.ai/zen/v1/chat/completions");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://opencode.ai/zen/v1/chat/completions");
    expect(init.headers["Authorization"]).toBe("Bearer oc_sk_test_key");
    expect(init.headers["x-opencode-session"]).toMatch(OPENCODE_SESSION_RE);
    expect("x-opencode-request" in init.headers).toBe(false);
    expect(init.directFetch).toBeUndefined();
    expect(JSON.parse(init.body).tools).toBeUndefined();
  });
});
