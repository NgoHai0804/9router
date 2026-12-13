import { afterEach, describe, expect, it, vi } from "vitest";
import { NETLIFY_RELAY_FUNCTION_CODE } from "../../src/lib/network/netlifyRelay.js";

// Materialize the digest-deployed relay bundle (exports.handler(event)) so we can
// exercise it directly, the same way the Netlify Lambda runtime would.
function loadRelayHandler() {
  const mod = { exports: {} };
  new Function("exports", NETLIFY_RELAY_FUNCTION_CODE)(mod.exports);
  return mod.exports.handler;
}

const handler = loadRelayHandler();

function makeEvent(overrides = {}) {
  return {
    httpMethod: "POST",
    headers: {
      "x-relay-target": "https://api.tokenharbor.example",
      "x-relay-path": "/v1/chat/completions",
      "content-type": "application/json",
      "authorization": "Bearer th-key",
      ...overrides.headers,
    },
    body: overrides.body ?? '{"stream":false,"messages":[{"role":"user","content":"hi"}]}',
    isBase64Encoded: false,
  };
}

// undici's fetch decodes content-encoding but leaves the header on the response.
// That is exactly the state the relay sees upstream: plain body + "gzip" header.
function decodedResponse(body, headers) {
  return new Response(body, { status: 200, headers });
}

afterEach(() => vi.unstubAllGlobals());

describe("Netlify relay function", () => {
  it("forwards the request to the target and strips relay headers", async () => {
    const fetchMock = vi.fn(async () => decodedResponse("{}", { "content-type": "application/json" }));
    vi.stubGlobal("fetch", fetchMock);

    await handler(makeEvent());

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.tokenharbor.example/v1/chat/completions");
    expect(options.method).toBe("POST");
    expect(options.headers["x-relay-target"]).toBeUndefined();
    expect(options.headers["x-relay-path"]).toBeUndefined();
    expect(options.headers["host"]).toBeUndefined();
    expect(options.headers.authorization).toBe("Bearer th-key");
    expect(options.body).toBe('{"stream":false,"messages":[{"role":"user","content":"hi"}]}');
  });

  it("drops upstream entity headers so an already-decoded JSON body stays parseable", async () => {
    const payload = JSON.stringify({ choices: [{ message: { content: "hi" } }] });
    // Body is plain (fetch decoded it) but the headers still claim gzip + a
    // compressed length, which previously made the client decode a second time.
    vi.stubGlobal("fetch", vi.fn(async () => decodedResponse(payload, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": "37",
    })));

    const res = await handler(makeEvent());

    expect(res.statusCode).toBe(200);
    expect(res.isBase64Encoded).toBe(false);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["content-length"]).toBeUndefined();
    expect(JSON.parse(res.body)).toEqual({ choices: [{ message: { content: "hi" } }] });
  });

  it("keeps SSE bodies as text and strips entity headers", async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal("fetch", vi.fn(async () => decodedResponse(sse, {
      "content-type": "text/event-stream",
      "content-encoding": "br",
      "content-length": "999",
    })));

    const res = await handler(makeEvent({ body: '{"stream":true}' }));

    expect(res.isBase64Encoded).toBe(false);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe(sse);
  });

  it("base64-encodes binary bodies and still strips entity headers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/png", "content-encoding": "gzip" },
    })));

    const res = await handler(makeEvent());

    expect(res.isBase64Encoded).toBe(true);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(Buffer.from(res.body, "base64")).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("rejects requests without an x-relay-target header", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const res = await handler(makeEvent({ headers: { "x-relay-target": undefined } }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/x-relay-target/);
  });
});
