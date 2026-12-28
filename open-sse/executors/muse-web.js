// MuseWebExecutor — muse.ai Hatch (muse.ai) session provider
//
// Routes requests through muse.ai's Hatch gateway using only the account
// cookies + a direct Noise_XX WebSocket client (no browser, no Chromium).
// The Hatch agent runs in a cloud VM: chat replies arrive as transcript
// messages, and image/video requests finish as delta.presentation events whose
// attachments are downloaded over the same Noise tunnel.

import { randomUUID } from "node:crypto";
import { normalizeCookieHeaderInput } from "../utils/webCookieAuth.js";
import { BaseExecutor } from "./base.js";
import { SSE_DONE, SSE_HEADERS_NO_BUFFER } from "../utils/sseConstants.js";
import { MuseApiClient } from "./muse-web/api.js";
import { flattenMessages } from "./muse-web/prompt.js";
import {
  parseCookiePairs,
  MuseWebAuthError,
  MuseWebUpstreamError,
  MuseWebQuotaError,
  MuseWebTimeoutError,
} from "./muse-web/session.js";

// ─── Constants ──────────────────────────────────────────────────────────────

const DEFAULT_MODEL_ID = "muse-chat";

const FIRST_TOKEN_TIMEOUT_MS = 45000;
const CHAT_TIMEOUT_MS = 300000;
const IMAGE_TIMEOUT_MS = 240000;
const VIDEO_TIMEOUT_MS = 600000;
const MEDIA_GRACE = { video: 5000, image: 2500 };
const MAX_CHAT_IMAGES = 8;
const QUOTA_HINTS = ["out of credits", "usage limit", "limit reached", "token limit"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatChatCompletion(content, model, finishReason = "stop") {
  return {
    id: `chatcmpl-muw-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function formatStreamChunk(content, model, finishReason = null) {
  return {
    id: `chatcmpl-muw-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
  };
}

function errorResponse(status, error, extraHeaders = {}) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function resolveMuseCookie(credentials) {
  const direct = String(credentials?.apiKey ?? "").trim() || String(credentials?.cookie ?? "").trim();
  const providerSpecificData = credentials?.providerSpecificData;
  const fallback = providerSpecificData && typeof providerSpecificData === "object" && !Array.isArray(providerSpecificData)
    ? String(providerSpecificData.cookie ?? "").trim() : "";
  try {
    return normalizeCookieHeaderInput(direct || fallback);
  } catch (error) {
    throw new MuseWebAuthError(error.message);
  }
}

/** Map a flow error to the HTTP status the fallback layer should see. */
function statusForError(error) {
  if (error instanceof MuseWebAuthError) return 401;
  if (error instanceof MuseWebQuotaError) return 429;
  if (error instanceof MuseWebTimeoutError) return 504;
  if (error instanceof MuseWebUpstreamError) return 502;
  if (error?.name === "AbortError" || /aborted/i.test(error?.message || "")) return 499;
  return 500;
}

function buildMediaPrompt(prompt, kind, size, duration, hasImage) {
  const hints = [];
  if (size) hints.push(`aspect ratio ${size}`);
  if (duration) hints.push(`${duration} seconds long`);
  const verb =
    kind === "image"
      ? "Generate an image"
      : hasImage
        ? "Animate the attached image into a video"
        : "Generate a video";
  const suffix = hints.length ? ` (${hints.join(", ")})` : "";
  return `${verb}${suffix}: ${prompt}`;
}

async function resolveImageRef(ref) {
  const dataUri = String(ref).match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (dataUri) return { b64: dataUri[2], mime: dataUri[1] };
  if (/^https?:/i.test(ref)) {
    const r = await fetch(ref, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
        Accept: "image/*",
      },
    });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    const mime = (r.headers.get("content-type") || "").split(";")[0].trim() || "image/png";
    if (!mime.startsWith("image/")) return null;
    return { b64: buf.toString("base64"), mime };
  }
  return null;
}

/**
 * Turn image refs into Hatch composer items. Small images travel inline as
 * base64; the server decodes them inside the VM runtime.
 */
async function resolveImageItems(images) {
  if (!images?.length) return [];
  const items = [];
  let failed = 0;
  for (const [idx, ref] of images.slice(0, MAX_CHAT_IMAGES).entries()) {
    const img = await resolveImageRef(ref).catch(() => null);
    if (!img) {
      failed++;
      continue;
    }
    const ext = (img.mime.split("/")[1] || "png").replace("jpeg", "jpg");
    items.push({
      type: "file",
      mime_type: img.mime,
      data_base64: img.b64,
      filename: `input_${idx}.${ext}`,
    });
  }
  if (!items.length && failed > 0) {
    throw new MuseWebUpstreamError(`could not download any input image (${failed} failed — check the URLs)`);
  }
  return items;
}

/** Ordered assistant messages from a transcript history response. */
function assistantText(events) {
  const order = [];
  const byId = new Map();
  for (const ev of [...(events || [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    if (ev.event_name !== "message.assistant") continue;
    const id = ev.message_id || `seq:${ev.seq}`;
    const content = ev.payload?.content ?? ev.display_text ?? "";
    if (!order.includes(id)) order.push(id);
    byId.set(id, typeof content === "string" ? content : String(ev.display_text || ""));
  }
  return order.map((id) => byId.get(id)).filter(Boolean);
}

function findMediaPresentation(events, kind) {
  const sorted = [...(events || [])].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  for (const ev of sorted) {
    if (ev.event_name !== "delta.presentation") continue;
    const payload = ev.payload || {};
    const matchesKind = payload.kind === kind || (kind === "image" && payload.kind === "images");
    if (!matchesKind) continue;
    const data = payload.data || {};
    const list = kind === "video" ? data.videos : data.images;
    if (!Array.isArray(list)) continue;
    const item = list.find((candidate) => candidate && !candidate.missing && (candidate.variants?.original || candidate.path));
    if (item) return item;
  }
  return null;
}

function sessionStatus(sessions, sessionId) {
  return (sessions || []).find((session) => session.session_id === sessionId)?.status ?? null;
}

function quotaHintIn(text) {
  const lower = String(text || "").toLowerCase();
  return QUOTA_HINTS.find((hint) => lower.includes(hint)) || null;
}

function hasImagePresentation(events) {
  return (events || []).some(
    (ev) => ev.event_name === "delta.presentation" && (ev.payload?.kind === "image" || ev.payload?.kind === "images")
  );
}

/**
 * In regions where Muse's true-motion video tool is blocked it offers a still
 * frame and asks whether to render a simple animated MP4 instead. Treat that
 * offer as a fallback path so video requests still return a playable clip.
 */
function looksLikeVideoFallbackOffer(events, text) {
  if (hasImagePresentation(events)) return true;
  return /animated\s+mp4|true[- ]motion|video generation isn'?t available|no playable clip|last(?:ing)? restriction|country or region|turn this into/i.test(
    text || ""
  );
}

/**
 * Poll /chat/history for a conversation. Emits assistant text increments via
 * onDelta and resolves when the session has completed and the text is stable.
 */
async function pollChatApi({ client, sessionId, signal, onDelta }) {
  const started = Date.now();
  let emitted = "";
  let lastText = "";
  let lastChange = Date.now();
  let gotFirst = false;

  while (true) {
    if (signal?.aborted) throw new Error("Request aborted");
    if (client.closed) throw new MuseWebUpstreamError("muse.ai gateway disconnected");
    const elapsed = Date.now() - started;
    if (elapsed > CHAT_TIMEOUT_MS) throw new MuseWebTimeoutError("assistant reply timed out");
    if (!gotFirst && elapsed > FIRST_TOKEN_TIMEOUT_MS) {
      throw new MuseWebTimeoutError("no first token from assistant");
    }
    await sleep(elapsed < 2000 ? 400 : 800);

    const history = await client.getHistory(sessionId);
    const events = history.chat_events || [];
    const text = assistantText(events).join("\n\n");

    if (text) {
      gotFirst = true;
      if (text !== lastText) {
        lastText = text;
        lastChange = Date.now();
      }
      if (text !== emitted) {
        const delta = text.startsWith(emitted) ? text.slice(emitted.length) : text;
        if (delta) {
          emitted = text;
          onDelta?.(delta);
        }
      }
    }

    const sessions = await client.getSessions().catch(() => null);
    const status = sessions ? sessionStatus(sessions, sessionId) : null;
    if (status === "completed") {
      if (text) {
        if (Date.now() - lastChange < 700) continue;
        const hint = quotaHintIn(text);
        if (hint && !findMediaPresentation(events, "image")) {
          throw new MuseWebQuotaError("muse.ai reports the account is out of quota");
        }
        return emitted;
      }
      if (Date.now() - started > 5000) {
        throw new MuseWebUpstreamError("muse.ai session completed without an assistant reply");
      }
    }
  }
}

/** Poll until a matching delta.presentation carries a downloadable attachment. */
async function waitForMediaApi({ client, sessionId, kind, timeoutMs, signal, log }) {
  const started = Date.now();
  let lastText = "";
  let textDoneAt = null;
  let fallbackAsked = false;
  let baseSeq = 0;

  while (true) {
    if (signal?.aborted) throw new Error("Request aborted");
    if (client.closed) throw new MuseWebUpstreamError("muse.ai gateway disconnected");
    const elapsed = Date.now() - started;
    if (elapsed > timeoutMs) throw new MuseWebTimeoutError(`${kind} generation timed out`);
    await sleep(elapsed < 3000 ? 800 : 1500);

    const history = await client.getHistory(sessionId);
    const events = history.chat_events || [];
    const relevant = fallbackAsked ? events.filter((ev) => (ev.seq ?? 0) > baseSeq) : events;
    const item = findMediaPresentation(relevant, kind);
    if (item) {
      log?.info?.("MUSE-WEB", `${kind} attachment ready`);
      return item;
    }

    const turns = assistantText(relevant);
    const text = turns.join("\n");
    if (text && text !== lastText) {
      lastText = text;
      textDoneAt = Date.now();
    }
    const sessions = await client.getSessions().catch(() => null);
    const status = sessions ? sessionStatus(sessions, sessionId) : null;
    const grace = MEDIA_GRACE[kind] ?? 2500;
    if (status === "completed" && turns.length && textDoneAt !== null && Date.now() - textDoneAt >= grace) {
      const hint = quotaHintIn(text);
      if (hint) throw new MuseWebQuotaError("muse.ai reports the account is out of quota");
      if (kind === "video" && !fallbackAsked && looksLikeVideoFallbackOffer(events, text)) {
        log?.info?.("MUSE-WEB", "true-motion video unavailable in region; requesting animated MP4 fallback");
        const maxSeq = events.reduce((max, ev) => Math.max(max, ev.seq ?? 0), 0);
        await client.sendChat({
          sessionId,
          message: "Yes, please make the animated MP4 now and attach it in the chat as a single video file.",
        });
        fallbackAsked = true;
        baseSeq = maxSeq;
        lastText = "";
        textDoneAt = null;
        continue;
      }
      if (/still generating|working on|one moment/i.test(lastText.slice(-200)) && elapsed < timeoutMs - 1000) {
        // Intermediate acknowledgement followed by completion: keep waiting for the attachment.
        textDoneAt = null;
        continue;
      }
      throw new MuseWebUpstreamError(`muse.ai replied with text only: ${text.slice(0, 200)}`);
    }
  }
}

// ─── Executor ───────────────────────────────────────────────────────────────

export class MuseWebExecutor extends BaseExecutor {
  constructor() {
    super("muse-web", { id: "muse-web", baseUrl: "https://muse.ai" });
  }

  /**
   * testConnection — validates the cookie format without a network call.
   * hatch_sess is the only long-lived identifying cookie (the others rotate via
   * /api/session), so it must be present.
   */
  async testConnection(credentials) {
    try {
      const raw = resolveMuseCookie(credentials);
      if (!raw) return false;
      const pairs = parseCookiePairs(raw);
      return pairs.some((p) => p.name === "hatch_sess" && p.value.length > 0);
    } catch {
      return false;
    }
  }

  /** Open a direct Noise WebSocket to the account's workspace VM. */
  async _connect(credentials, { signal, log } = {}) {
    const rawCookie = resolveMuseCookie(credentials);
    if (!rawCookie) throw new MuseWebAuthError("Missing muse.ai cookies");
    const client = new MuseApiClient({ cookie: rawCookie, signal, log });
    try {
      const session = await client.connect();
      log?.debug?.("MUSE-WEB", `gateway connected (vm=${session.vm_id})`);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async execute({ model, body, stream, credentials, signal, log }) {
    const requestBody = body || {};
    const messages = requestBody.messages || [];
    const modelId = model || DEFAULT_MODEL_ID;

    // The muse.ai Hatch agent only uses its own built-in tools (web search,
    // image generation) and explicitly ignores prompt-level tool contracts —
    // verified live: it answers around them instead of emitting calls. Fail
    // fast with a clean 400 rather than a doomed emulation.
    const requestedTools = requestBody.tools;
    const requestedFunctions = requestBody.functions;
    if (requestedTools != null && (!Array.isArray(requestedTools) || requestedTools.length > 0)) {
      return {
        response: errorResponse(400, "Muse Web does not support OpenAI function tools"),
        url: "https://muse.ai",
        headers: {},
        transformedBody: body,
      };
    }
    if (requestedFunctions != null && (!Array.isArray(requestedFunctions) || requestedFunctions.length > 0)) {
      return {
        response: errorResponse(400, "Muse Web does not support legacy function tools"),
        url: "https://muse.ai",
        headers: {},
        transformedBody: body,
      };
    }

    const { text: flatPrompt, images } = flattenMessages(messages);
    if (!flatPrompt) {
      return {
        response: errorResponse(400, "No user message found"),
        url: "https://muse.ai",
        headers: {},
        transformedBody: body,
      };
    }

    let client = null;
    const onAbort = () => client?.close();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      // Setup runs eagerly so auth/ready failures return a real HTTP status
      // instead of a stream that errors on first read.
      client = await this._connect(credentials, { signal, log });
      const items = await resolveImageItems(images);
      const sessionId = randomUUID();
      await client.sendChat({ sessionId, message: flatPrompt, items });

      if (stream) {
        const encoder = new TextEncoder();
        const streamClient = client;
        client = null; // ownership moves into the stream
        const readable = new ReadableStream(
          {
            async start(controller) {
              try {
                await pollChatApi({
                  client: streamClient,
                  sessionId,
                  signal,
                  onDelta: (delta) => {
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify(formatStreamChunk(delta, modelId))}\n\n`)
                    );
                  },
                });
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(formatStreamChunk("", modelId, "stop"))}\n\n`)
                );
                controller.enqueue(encoder.encode(SSE_DONE));
                controller.close();
              } catch (error) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ error: { message: error.message || "muse-web stream failed" } })}\n\n`
                  )
                );
                controller.enqueue(encoder.encode(SSE_DONE));
                controller.close();
              } finally {
                signal?.removeEventListener("abort", onAbort);
                streamClient.close();
              }
            },
          },
          { highWaterMark: 16384 }
        );
        return {
          response: new Response(readable, { status: 200, headers: { ...SSE_HEADERS_NO_BUFFER } }),
          url: "https://muse.ai",
          headers: {},
          transformedBody: body,
        };
      }

      const responseText = await pollChatApi({ client, sessionId, signal });
      client.close();
      signal?.removeEventListener("abort", onAbort);
      return {
        response: new Response(JSON.stringify(formatChatCompletion(responseText, modelId)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        url: "https://muse.ai",
        headers: {},
        transformedBody: body,
      };
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      client?.close();
      const message = error instanceof Error ? error.message : "Unknown error";
      return {
        response: errorResponse(statusForError(error), message),
        url: "https://muse.ai",
        headers: {},
        transformedBody: body,
      };
    }
  }

  /**
   * Generate image (or video) media. Media always starts a fresh thread.
   * Used by the /v1/images/generations adapter (handlers/imageProviders/muse-web.js)
   * and the executor-driven /v1/videos path (handlers/videoCore.js).
   *
   * @returns {Promise<Array<{ b64: string, mime: string, width?: number, height?: number }>>}
   */
  async generateMedia({ prompt, kind = "image", size, duration, n = 1, images, credentials, signal, log }) {
    if (!prompt) throw new MuseWebUpstreamError("prompt is required for media generation");
    const mediaPrompt = buildMediaPrompt(prompt, kind, size, duration, Boolean(images?.length));
    const timeoutMs = kind === "video" ? VIDEO_TIMEOUT_MS : IMAGE_TIMEOUT_MS;
    const items = await resolveImageItems(images);
    const results = [];
    let client = null;

    try {
      client = await this._connect(credentials, { signal, log });
      for (let i = 0; i < Math.max(1, n); i++) {
        const sessionId = randomUUID();
        log?.info?.("MUSE-WEB", `${kind} session ${sessionId}`);
        await client.sendChat({ sessionId, message: mediaPrompt, items });
        const item = await waitForMediaApi({
          client,
          sessionId,
          kind,
          timeoutMs,
          signal,
          log,
        });
        const media = await client.downloadMedia(item);
        results.push({
          b64: media.b64,
          mime: media.mime || (kind === "video" ? "video/mp4" : "image/png"),
          ...(media.width ? { width: media.width } : {}),
          ...(media.height ? { height: media.height } : {}),
        });
      }
      return results;
    } finally {
      client?.close();
    }
  }
}

export default MuseWebExecutor;
