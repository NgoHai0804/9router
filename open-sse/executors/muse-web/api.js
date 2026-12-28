// Direct muse.ai Hatch gateway client (no browser).
//
// The web client talks to the account's cloud VM over a Noise_XX WebSocket
// (wss://hatch.metaaivm.com/v1/noise), authenticated with the hatch_sess
// cookie via /api/session + /api/hatch/token. Inside the encrypted channel it
// sends HTTP-like requests to the VM using protobuf-framed ServiceFrames:
// /chat/stream sends a prompt, /chat/history exposes assistant messages and
// delta.presentation attachments, and /media/raw/... streams the media bytes.
//
// Everything here is the wire protocol the web app speaks; cookie validation
// and error mapping stay in session.js / muse-web.js.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  MuseWebAuthError,
  MuseWebUpstreamError,
  parseCookiePairs,
  MUSE_USER_AGENT,
} from "./session.js";

const SITE = "https://muse.ai";
const GATEWAY_WS = "wss://hatch.metaaivm.com/v1/noise";
const APP_ID = "hatch-web";
const APP_VERSION = "2";
const MAX_NOISE_FRAME = 65489;
const MAX_FRAME_CHUNKS = 256;
const CONNECT_ATTEMPTS = 4;
const HANDSHAKE_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 120000;

// ─── Protobuf wire helpers (only the small subset this protocol uses) ───────

function encodeVarint(value) {
  let x = BigInt(value);
  const out = [];
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x) b |= 0x80;
    out.push(b);
  } while (x);
  return Buffer.from(out);
}

const pbTag = (field, wire) => encodeVarint((BigInt(field) << 3n) | BigInt(wire));
const pbVarint = (field, value) => Buffer.concat([pbTag(field, 0), encodeVarint(value)]);
const pbBytes = (field, bytes) => {
  const b = Buffer.from(bytes);
  return Buffer.concat([pbTag(field, 2), encodeVarint(b.length), b]);
};
const pbString = (field, text) => pbBytes(field, Buffer.from(String(text), "utf8"));
const pbHeader = (key, value) => Buffer.concat([pbString(1, key), pbString(2, value)]);

function readVarint(buf, pos) {
  let value = 0n;
  let shift = 0n;
  let b;
  do {
    b = buf[pos++];
    value |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return [value, pos];
}

function parseFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      let value;
      [value, pos] = readVarint(buf, pos);
      out.push({ field, wire, val: value });
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      len = Number(len);
      const bytes = buf.subarray(pos, pos + len);
      pos += len;
      out.push({ field, wire, bytes });
    } else if (wire === 5) {
      out.push({ field, wire, val: buf.readUInt32LE(pos) });
      pos += 4;
    } else if (wire === 1) {
      out.push({ field, wire, val: buf.readBigUInt64LE(pos) });
      pos += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

const fieldValue = (fields, field) => fields.find((f) => f.field === field)?.val;
const fieldBytes = (fields, field) => fields.find((f) => f.field === field)?.bytes;

// ─── Noise_XX_25519_AESGCM_SHA256 ───────────────────────────────────────────

const hmacSha256 = (key, data) => createHmac("sha256", key).update(data).digest();
const sha256 = (data) => createHash("sha256").update(data).digest();

function hkdf2(chainingKey, ikm) {
  const temp = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(temp, Buffer.from([1]));
  const out2 = hmacSha256(temp, Buffer.concat([out1, Buffer.from([2])]));
  return [out1, out2];
}

function noiseNonce(n) {
  const b = Buffer.alloc(12);
  const big = BigInt(n);
  b.writeUInt32BE(Number((big >> 32n) & 0xffffffffn), 4);
  b.writeUInt32BE(Number(big & 0xffffffffn), 8);
  return b;
}

class CipherState {
  constructor() {
    this.key = null;
    this.nonce = 0n;
  }

  initializeKey(key) {
    this.key = Buffer.from(key);
    this.nonce = 0n;
  }

  encrypt(ad, plaintext) {
    if (!this.key) return Buffer.from(plaintext);
    const cipher = createCipheriv("aes-256-gcm", this.key, noiseNonce(this.nonce++));
    cipher.setAAD(Buffer.from(ad));
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  decrypt(ad, ciphertext) {
    if (!this.key) return Buffer.from(ciphertext);
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const data = ciphertext.subarray(0, ciphertext.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", this.key, noiseNonce(this.nonce++));
    decipher.setAAD(Buffer.from(ad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  }
}

function generateX25519() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return { pub: der.subarray(der.length - 32), priv: privateKey };
}

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function x25519Shared(priv, rawPub) {
  const publicKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(rawPub)]),
    format: "der",
    type: "spki",
  });
  return diffieHellman({ privateKey: priv, publicKey });
}

class NoiseHandshake {
  constructor() {
    this.h = Buffer.alloc(32);
    Buffer.from("Noise_XX_25519_AESGCM_SHA256", "utf8").copy(this.h);
    this.ck = Buffer.from(this.h);
    this.cipher = new CipherState();
    this.mixHash(Buffer.alloc(0));
  }

  mixHash(data) {
    this.h = sha256(Buffer.concat([this.h, Buffer.from(data)]));
  }

  mixKey(ikm) {
    const [ck, key] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cipher = new CipherState();
    this.cipher.initializeKey(key);
  }

  encryptAndHash(plaintext) {
    const ct = this.cipher.encrypt(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext) {
    const pt = this.cipher.decrypt(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  writeMessage1(payload) {
    this.ephemeral = generateX25519();
    this.mixHash(this.ephemeral.pub);
    return Buffer.concat([this.ephemeral.pub, this.encryptAndHash(payload)]);
  }

  readMessage2(message) {
    if (message.length < 96) throw new Error(`noise message 2 too short (${message.length} < 96)`);
    this.remoteEphemeral = message.subarray(0, 32);
    this.mixHash(this.remoteEphemeral);
    this.mixKey(x25519Shared(this.ephemeral.priv, this.remoteEphemeral));
    const remoteStatic = this.decryptAndHash(message.subarray(32, 80));
    this.mixKey(x25519Shared(this.ephemeral.priv, remoteStatic));
    return this.decryptAndHash(message.subarray(80));
  }

  writeMessage3(payload) {
    const staticKey = generateX25519();
    const encryptedStatic = this.encryptAndHash(staticKey.pub);
    this.mixKey(x25519Shared(staticKey.priv, this.remoteEphemeral));
    return Buffer.concat([encryptedStatic, this.encryptAndHash(payload)]);
  }

  split() {
    const [sendKey, recvKey] = hkdf2(this.ck, Buffer.alloc(0));
    const send = new CipherState();
    const recv = new CipherState();
    send.initializeKey(sendKey);
    recv.initializeKey(recvKey);
    return { send, recv };
  }
}

// ─── Gateway client ─────────────────────────────────────────────────────────

const USER_AGENT = MUSE_USER_AGENT;

function siteHeaders(jar) {
  const cookie = Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return {
    Cookie: cookie,
    "User-Agent": USER_AGENT,
    Origin: SITE,
    Referer: `${SITE}/`,
    Accept: "application/json",
    "Accept-Language": "en-US,en;q=0.9",
    "sec-ch-ua": '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Linux"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  };
}

function applySetCookies(res, jar) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const first = line.split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) jar[name] = value;
  }
}

async function getWebSocketCtor() {
  if (globalThis.WebSocket) return globalThis.WebSocket;
  try {
    const mod = await import(/* webpackIgnore: true */ "ws");
    return mod.WebSocket ?? mod.default;
  } catch {
    throw new MuseWebUpstreamError("WebSocket client unavailable in this Node runtime");
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class MuseApiClient {
  constructor({ cookie, signal, log } = {}) {
    this.jar = {};
    for (const { name, value } of parseCookiePairs(cookie || "")) this.jar[name] = value;
    this.signal = signal;
    this.log = log;
    this.ws = null;
    this.sendCipher = null;
    this.recvCipher = null;
    this.nextStreamId = 1n;
    this.handlers = new Map();
    this.frameAssembly = new Map();
    this.nodeId = randomUUID();
    this.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    this.closed = false;
  }

  async _fetchJson(url, init = {}) {
    if (this.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let res;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch(url, { ...init, signal: this.signal });
        break;
      } catch (error) {
        lastError = error;
        if (this.signal?.aborted) throw error;
        if (attempt === 0) await sleep(400);
      }
    }
    if (!res) {
      const cause = lastError?.cause;
      const detail = cause?.code || cause?.message ? ` (${cause.code || cause.message})` : "";
      throw new MuseWebUpstreamError(`muse.ai ${url} unreachable: ${lastError?.message || "fetch failed"}${detail}`);
    }
    applySetCookies(res, this.jar);
    return res;
  }

  async connect() {
    const sessionRes = await this._fetchJson(`${SITE}/api/session`, { headers: siteHeaders(this.jar) });
    if (sessionRes.status === 401 || sessionRes.status === 403) {
      throw new MuseWebAuthError(`muse.ai session rejected (HTTP ${sessionRes.status}); cookies are no longer valid`);
    }
    if (!sessionRes.ok) {
      throw new MuseWebUpstreamError(`muse.ai session endpoint returned HTTP ${sessionRes.status}`);
    }
    const session = await sessionRes.json();
    if (!session.vm_id || !session.endpoint_url) {
      throw new MuseWebUpstreamError("muse.ai session did not assign a workspace VM");
    }

    await this._wakeVm(session);

    const tokenRes = await this._fetchJson(`${SITE}/api/hatch/token`, {
      method: "POST",
      headers: { ...siteHeaders(this.jar), "Content-Type": "application/json" },
      body: JSON.stringify({
        vmAddress: session.endpoint_url,
        vmName: session.vm_name || session.vm_id,
        force_refresh: true,
      }),
    });
    if (tokenRes.status === 401 || tokenRes.status === 403) {
      throw new MuseWebAuthError(`muse.ai gateway token rejected (HTTP ${tokenRes.status}); cookies are no longer valid`);
    }
    if (!tokenRes.ok) {
      throw new MuseWebUpstreamError(`muse.ai gateway token returned HTTP ${tokenRes.status}`);
    }
    const token = await tokenRes.json();
    if (!token.token) throw new MuseWebUpstreamError("muse.ai gateway token response was empty");

    await this._connectSocket(session, token);
    await this._registerNode();
    return session;
  }

  async _wakeVm(session) {
    await this._fetchJson(`${SITE}/api/hatch/vm/wake`, {
      method: "POST",
      headers: { ...siteHeaders(this.jar), "Content-Type": "application/json" },
      body: JSON.stringify({
        vm_id: session.vm_id,
        retry_count: 0,
        connect_attempt_id: randomUUID(),
        wake_trigger: "mount",
        open_id: randomUUID(),
        away_ms: 0,
      }),
    }).catch(() => null);
  }

  async _connectSocket(session, token) {
    const WebSocketCtor = await getWebSocketCtor();
    let lastError = null;
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
      if (this.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const url = new URL(GATEWAY_WS);
        url.searchParams.set("vm_id", session.vm_id);
        url.searchParams.set("auth_token", token.token);
        if (token.notary_token) url.searchParams.set("notary_token", token.notary_token);
        url.searchParams.set("app_id", APP_ID);
        url.searchParams.set("app_version", APP_VERSION);
        url.searchParams.set("request_id", randomUUID());

        const ws = new WebSocketCtor(url.href);
        ws.binaryType = "arraybuffer";
        await this._openSocket(ws);
        this.ws = ws;
        await this._handshake(ws);
        this._attachSocket(ws);
        return;
      } catch (error) {
        lastError = error;
        if (this.ws) {
          try {
            this.ws.close();
          } catch {
            /* ignore */
          }
          this.ws = null;
        }
        if (this.signal?.aborted) throw error;
        if (attempt < CONNECT_ATTEMPTS - 1) {
          await this._wakeVm(session);
          await sleep(2000);
        }
      }
    }
    throw new MuseWebUpstreamError(`muse.ai gateway connection failed: ${lastError?.message || lastError}`);
  }

  _openSocket(ws) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new DOMException("Aborted", "AbortError"));
      };
      const cleanup = () => {
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        this.signal?.removeEventListener("abort", onAbort);
      };
      ws.onopen = () => {
        cleanup();
        resolve();
      };
      ws.onerror = () => {
        cleanup();
        reject(new Error("websocket connection error"));
      };
      ws.onclose = () => {
        cleanup();
        reject(new Error("websocket closed before open"));
      };
      this.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async _handshake(ws) {
    const inbox = [];
    let wake = null;
    const waitMessage = () =>
      new Promise((resolve, reject) => {
        if (inbox.length) return resolve(inbox.shift());
        const timer = setTimeout(() => {
          wake = null;
          reject(new Error("noise handshake timeout"));
        }, HANDSHAKE_TIMEOUT_MS);
        wake = (buf) => {
          clearTimeout(timer);
          resolve(buf);
        };
      });
    ws.onmessage = (event) => {
      const buf = Buffer.from(event.data);
      if (wake) {
        const fn = wake;
        wake = null;
        fn(buf);
      } else {
        inbox.push(buf);
      }
    };
    ws.onclose = () => {
      const err = new Error("muse.ai gateway closed during handshake");
      if (wake) wake(err);
      else inbox.push(err);
    };

    const handshake = new NoiseHandshake();
    const clientNonce = randomBytes(32);
    ws.send(handshake.writeMessage1(pbBytes(1, clientNonce)));
    const message2 = await waitMessage();
    if (message2 instanceof Error) throw message2;
    handshake.readMessage2(message2);
    ws.send(handshake.writeMessage3(Buffer.alloc(0)));
    const ciphers = handshake.split();
    this.sendCipher = ciphers.send;
    this.recvCipher = ciphers.recv;
  }

  _attachSocket(ws) {
    ws.onmessage = (event) => this._onWire(Buffer.from(event.data));
    ws.onclose = () => {
      this.closed = true;
      for (const [, handler] of this.handlers) handler(null);
      this.handlers.clear();
    };
  }

  _onWire(raw) {
    let plaintext;
    try {
      plaintext = this.recvCipher.decrypt(Buffer.alloc(0), raw);
    } catch {
      return;
    }
    let fields;
    try {
      fields = parseFields(plaintext);
    } catch {
      return;
    }
    const chunkId = (fieldValue(fields, 1) ?? 0n).toString();
    const index = Number(fieldValue(fields, 2) ?? 0n);
    const total = Number(fieldValue(fields, 3) ?? 1n);
    const payload = fieldBytes(fields, 4) ?? Buffer.alloc(0);
    let entry = this.frameAssembly.get(chunkId);
    if (!entry) {
      entry = { total, parts: new Array(total), received: 0 };
      this.frameAssembly.set(chunkId, entry);
    }
    entry.parts[index] = payload;
    entry.received++;
    if (entry.received < entry.total) return;
    this.frameAssembly.delete(chunkId);
    const envelope = Buffer.concat(entry.parts);
    let envFields;
    try {
      envFields = parseFields(envelope);
    } catch {
      return;
    }
    const serviceFrame = fieldBytes(envFields, 1);
    if (!serviceFrame) return;
    let frameFields;
    try {
      frameFields = parseFields(serviceFrame);
    } catch {
      return;
    }
    const streamId = (fieldValue(frameFields, 1) ?? 0n).toString();
    this.handlers.get(streamId)?.(frameFields);
  }

  _sendFrame(service, serviceFrame) {
    const serviceRequest = Buffer.concat([pbVarint(1, service), pbBytes(2, serviceFrame)]);
    const chunkId = randomBytes(8).readBigUInt64LE(0) & ((1n << 63n) - 1n) || 1n;
    const total = Math.max(1, Math.ceil(serviceRequest.length / MAX_NOISE_FRAME));
    if (total > MAX_FRAME_CHUNKS) {
      throw new MuseWebUpstreamError(`muse.ai request too large (${serviceRequest.length} bytes)`);
    }
    for (let i = 0; i < total; i++) {
      const part = serviceRequest.subarray(i * MAX_NOISE_FRAME, Math.min((i + 1) * MAX_NOISE_FRAME, serviceRequest.length));
      const frame = Buffer.concat([
        pbVarint(1, chunkId),
        pbVarint(2, i),
        pbVarint(3, total),
        pbBytes(4, part),
      ]);
      this.ws.send(this.sendCipher.encrypt(Buffer.alloc(0), frame));
    }
  }

  httpRequest(method, path, body, { extraHeaders = {}, onResponse, onChunk } = {}) {
    if (!this.ws || this.closed) {
      throw new MuseWebUpstreamError("muse.ai gateway is not connected");
    }
    const streamId = this.nextStreamId++;
    const bodyBytes = body === undefined
      ? Buffer.alloc(0)
      : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
    const headers = [];
    if (bodyBytes.length) headers.push(pbHeader("Content-Type", "application/json"));
    for (const [key, value] of Object.entries(extraHeaders)) headers.push(pbHeader(key, value));
    headers.push(
      pbHeader("x-app-id", APP_ID),
      pbHeader("Accept-Language", "en-US"),
      pbHeader("x-request-id", randomUUID())
    );
    const appRequest = Buffer.concat([
      pbString(1, method),
      pbString(2, path),
      ...headers.map((h) => pbBytes(3, h)),
      pbBytes(4, bodyBytes),
      pbVarint(5, 1),
    ]);
    const serviceFrame = Buffer.concat([pbVarint(1, streamId), pbBytes(2, appRequest)]);

    const result = {
      streamId: streamId.toString(),
      status: null,
      headers: {},
      chunks: [],
      done: false,
    };
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handlers.delete(result.streamId);
        reject(new MuseWebUpstreamError(`muse.ai request timed out: ${method} ${path.split("?")[0]}`));
      }, REQUEST_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        this.handlers.delete(result.streamId);
        resolve(result);
      };
      const fail = (error) => {
        clearTimeout(timer);
        this.handlers.delete(result.streamId);
        reject(error);
      };
      this.handlers.set(result.streamId, (frameFields) => {
        if (!frameFields) {
          fail(new MuseWebUpstreamError("muse.ai gateway disconnected"));
          return;
        }
        const response = frameFields.find((f) => f.field === 3);
        const chunk = frameFields.find((f) => f.field === 4);
        const reset = frameFields.find((f) => f.field === 5);
        if (response) {
          const fields = parseFields(response.bytes);
          result.status = Number(fieldValue(fields, 1) ?? 0);
          result.headers = {};
          for (const headerField of fields.filter((f) => f.field === 2)) {
            const hf = parseFields(headerField.bytes);
            const key = fieldBytes(hf, 1)?.toString("utf8")?.toLowerCase();
            const value = fieldBytes(hf, 2)?.toString("utf8") ?? "";
            if (key) result.headers[key] = value;
          }
          onResponse?.(result.status, result.headers);
          const initialBody = fieldBytes(fields, 3);
          if (initialBody?.length) {
            result.chunks.push(Buffer.from(initialBody));
            onChunk?.(Buffer.from(initialBody));
          }
          if (fieldValue(fields, 4)) {
            result.done = true;
            finish();
          }
        } else if (chunk) {
          const fields = parseFields(chunk.bytes);
          const data = fieldBytes(fields, 1);
          if (data?.length) {
            result.chunks.push(Buffer.from(data));
            onChunk?.(Buffer.from(data));
          }
          if (fieldValue(fields, 2)) {
            result.done = true;
            finish();
          }
        } else if (reset) {
          const fields = parseFields(reset.bytes);
          const code = fieldValue(fields, 1) ?? 0n;
          const reason = fieldBytes(fields, 2)?.toString("utf8") || "stream reset";
          fail(new MuseWebUpstreamError(`muse.ai stream reset (${code}): ${reason}`));
        }
      });
    });
    this._sendFrame(0, serviceFrame);
    return { result, promise };
  }

  async requestJson(method, path, body, options) {
    const { promise } = this.httpRequest(method, path, body, options);
    const result = await promise;
    const text = Buffer.concat(result.chunks).toString("utf8");
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    if (result.status >= 400) {
      const message = typeof data === "object" ? data?.error?.message || JSON.stringify(data) : String(text);
      throw new MuseWebUpstreamError(`muse.ai ${method} ${path.split("?")[0]} returned HTTP ${result.status}: ${message.slice(0, 200)}`);
    }
    return { status: result.status, headers: result.headers, data, text };
  }

  async requestBytes(path) {
    const { promise } = this.httpRequest("GET", path);
    const result = await promise;
    const buf = Buffer.concat(result.chunks);
    if (result.status >= 400) {
      throw new MuseWebUpstreamError(`muse.ai media download returned HTTP ${result.status}`);
    }
    return { status: result.status, headers: result.headers, data: buf };
  }

  async _registerNode() {
    await this.requestJson("POST", "/api/nodes/register", {
      node_id: this.nodeId,
      display_name: "Chrome (Linux)",
      platform: "linux",
      commands_v2: { ping: { description: "Connection liveness check" } },
    }).catch((error) => {
      this.log?.debug?.("MUSE-WEB", `node registration skipped: ${error.message}`);
    });
  }

  async sendChat({ sessionId, message, items }) {
    const composer = items?.length
      ? { items: [...items, ...(message ? [{ type: "text", text: message }] : [])] }
      : message
        ? { message }
        : {};
    return this.requestJson("POST", "/chat/stream", {
      ...composer,
      node_id: this.nodeId,
      capabilities: [
        "hotel_results",
        "chat_cancel",
        "delta_stream",
        "custom_reactions",
        "custom_reactions_facebook_thumbs_up_v1",
      ],
      session_id: sessionId,
      timezone: this.timezone,
      metadata: {
        thread_is_dictation_used: false,
        client_send_timing: { tap_to_send_ms: 1, held_for_connection_ms: 0 },
      },
    });
  }

  async getHistory(sessionId, { limit = 40 } = {}) {
    const res = await this.requestJson(
      "GET",
      `/chat/history?limit=${limit}&transcript_mode=messages&session_id=${encodeURIComponent(sessionId)}&max_bytes=4194304`
    );
    return res.data?.result || {};
  }

  async getSessions() {
    const res = await this.requestJson("GET", "/api/session/list?include_peer_sidechats=true");
    return res.data?.result?.sessions || [];
  }

  async downloadMedia(item) {
    const originalUrl = item?.variants?.original;
    let path = null;
    if (originalUrl) {
      try {
        path = new URL(originalUrl).pathname;
      } catch {
        path = originalUrl.startsWith("/") ? originalUrl : null;
      }
    }
    if (!path && item?.path) {
      const rel = String(item.path).replace(/^sandbox:\/\//, "");
      path = `/media/raw/${rel}`;
    }
    if (!path) throw new MuseWebUpstreamError("muse.ai media item has no downloadable path");
    const { headers, data } = await this.requestBytes(path);
    return {
      b64: data.toString("base64"),
      mime: headers["content-type"]?.split(";")[0].trim() || item.mime || "application/octet-stream",
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const [, handler] of this.handlers) handler(null);
    this.handlers.clear();
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
