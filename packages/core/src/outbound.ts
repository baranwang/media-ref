import type {
  AssistantMessage,
  JsonObject,
  Message,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { streamSimple as streamOpenAiResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

export type ExternalTargetKind = "platform" | "catalog" | "oauth";

export type ExternalHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface ExternalHttpRequest {
  kind: ExternalTargetKind;
  namespace: string;
  url: string;
  method?: ExternalHttpMethod;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  redirect?: "follow" | "error" | "manual";
}

export interface ExternalHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBytes?: Uint8Array;
  url: string;
}

export type NamespaceRouteConfig =
  | { mode: "direct" }
  | {
      mode: "proxy";
      proxyBaseUrl: string;
      headers?: Record<string, string>;
    }
  // Through the `egressFetcher` binding (Workers VPC `HK` → greencloud-hk gateway's outbound relay).
  | { mode: "egress" };

/** Header the egress relay reads to pick the HTTPS host it re-sends the request to. */
const EGRESS_HOST_HEADER = "x-egress-host";
const MAX_EGRESS_REDIRECTS = 5;

/** Minimal shape of a Workers VPC service binding. */
export interface EgressFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export type OutboundProxyConfig = Partial<Record<string, NamespaceRouteConfig>>;

export interface EmailMessage {
  to: string;
  from?: string;
  subject: string;
  text: string;
  html?: string;
}

export interface CloudflareSendEmailPayload {
  from: string;
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
}

export interface CloudflareSendEmailBinding {
  send(builder: CloudflareSendEmailPayload): Promise<unknown>;
}

/** A magpie routing group: its rules pick the model per session from the system prompt. */
export const DEFAULT_AI_MODEL = "group/auto";

export type ModelFinishReason = "stop" | "tool_calls" | "length" | "error" | "unknown";

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  name?: string;
  toolCalls?: ModelToolCall[];
  /** An assistant turn's own pi message (Responses API), replayed as is so its reasoning carries over. */
  piMessage?: AssistantMessage;
}

export interface ModelToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
}

export interface ModelInvocationRequest {
  model?: string;
  messages: ModelMessage[];
  tools?: ModelToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Keeps one conversation's calls together: sent as session-affinity headers so a routing group
   * stays on one model/replica and its prompt cache.
   */
  sessionId?: string;
  /**
   * Let the model use the Responses `web_search` tool. `allowedDomains` limits it to those sites.
   */
  webSearch?: boolean | { allowedDomains: string[] };
}

export interface ModelInvocationResponse {
  content: string | null;
  text?: string | null;
  toolCalls: ModelToolCall[];
  model: string;
  provider?: string;
  finishReason?: ModelFinishReason;
  usage?: {
    /** Uncached input tokens. */
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  /** pi's message for this turn (Responses API only): put it on the transcript's assistant turn. */
  piMessage?: AssistantMessage;
}

/** `web_search` (a model call with built-in search) and `web_fetch` (magpie's search MCP). */
export type WebToolName = "web_search" | "web_fetch";

export interface OutboundClient {
  fetchExternal(request: ExternalHttpRequest): Promise<ExternalHttpResponse>;
  sendEmail(message: EmailMessage): Promise<void>;
  invokeModel(request: ModelInvocationRequest): Promise<ModelInvocationResponse>;
  /** Runs a web tool through magpie; absent when magpie is not configured. */
  callWebTool?(
    name: WebToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string>;
}

/** magpie on the HK machine, reached through the `HK` binding (`x-hk-service: magpie`). */
export interface MagpieConfig {
  fetcher: EgressFetcher;
  apiKey: string;
}

export interface LiveOutboundClientOptions {
  fetchImpl?: typeof fetch;
  proxyConfig?: OutboundProxyConfig;
  egressFetcher?: EgressFetcher;
  sendEmail?: (message: EmailMessage) => Promise<void>;
  emailBinding?: CloudflareSendEmailBinding;
  defaultEmailFrom?: string;
  invokeModel?: (request: ModelInvocationRequest) => Promise<ModelInvocationResponse>;
  aiModel?: string;
  /** When set, model calls and web tools go to magpie. */
  magpie?: MagpieConfig;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

/**
 * Send through the egress relay: the binding routes by its service config, so the URL host is a
 * placeholder and the real host travels in `x-egress-host`. Redirects are followed here, because a
 * `Location` points at the real host and must go back through the relay too.
 */
async function fetchViaEgress(
  egress: EgressFetcher,
  request: ExternalHttpRequest,
  signal: AbortSignal | undefined,
): Promise<{ response: Response; url: string }> {
  let target = new URL(request.url);
  let method = request.method ?? "GET";
  let body = request.body;
  const headers = new Headers(request.headers);
  for (let hop = 0; ; hop += 1) {
    if (target.protocol !== "https:") {
      throw new Error(`Egress relay only forwards https URLs, got ${target.protocol}`);
    }
    headers.set(EGRESS_HOST_HEADER, target.hostname);
    const response = await fetchViaHk(
      egress,
      `http://egress${target.pathname}${target.search}`,
      { method, headers, body, redirect: "manual" },
      signal,
    );
    const location = response.headers.get("location");
    const follow = request.redirect === undefined || request.redirect === "follow";
    if (!follow || !location || response.status < 300 || response.status >= 400) {
      if (
        request.redirect === "error" &&
        location &&
        response.status >= 300 &&
        response.status < 400
      ) {
        throw new Error(`Redirect from ${target} with redirect: "error"`);
      }
      return { response, url: target.toString() };
    }
    if (hop >= MAX_EGRESS_REDIRECTS) {
      throw new Error(`Too many redirects through egress relay (${request.url})`);
    }
    await response.body?.cancel();
    const nextTarget = new URL(location, target);
    if (nextTarget.host !== target.host) {
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("trakt-api-key");
      headers.delete("x-api-key");
      headers.delete("proxy-authorization");
    }
    target = nextTarget;
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && method === "POST")
    ) {
      method = "GET";
      body = undefined;
    }
  }
}

function resolveExternalRequest(
  request: ExternalHttpRequest,
  proxyConfig?: OutboundProxyConfig,
): { url: string; headers?: Record<string, string> } {
  const route = proxyConfig?.[request.namespace];
  if (!route || route.mode === "direct" || route.mode === "egress") {
    return {
      url: request.url,
      headers: request.headers,
    };
  }

  const target = new URL(route.proxyBaseUrl);
  target.searchParams.set("url", request.url);

  const mergedHeaders =
    request.headers || route.headers
      ? {
          ...request.headers,
          ...route.headers,
        }
      : undefined;

  return {
    url: target.toString(),
    headers: mergedHeaders,
  };
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * pi's message without the reasoning items it cannot replay: with `store: false` only an item
 * carrying its `encrypted_content` resolves upstream; any other is a 400.
 */
function replayable(message: AssistantMessage): AssistantMessage {
  return {
    ...message,
    content: message.content.filter(
      (block) => block.type !== "thinking" || hasEncryptedReasoning(block.thinkingSignature),
    ),
  };
}

function hasEncryptedReasoning(signature: string | undefined): boolean {
  try {
    return Boolean(
      signature && (JSON.parse(signature) as { encrypted_content?: unknown }).encrypted_content,
    );
  } catch {
    return false;
  }
}

/** Our model-agnostic transcript as a pi context. */
function toPiContext(request: ModelInvocationRequest, model: Model<"openai-responses">) {
  const now = Date.now();
  const system: string[] = [];
  const messages: Message[] = [];
  for (const msg of request.messages) {
    if (msg.role === "system") {
      system.push(msg.content);
    } else if (msg.role === "user") {
      messages.push({ role: "user", content: msg.content, timestamp: now });
    } else if (msg.role === "assistant" && msg.piMessage?.api === model.api) {
      messages.push(replayable(msg.piMessage));
    } else if (msg.role === "assistant") {
      const content: AssistantMessage["content"] = msg.content
        ? [{ type: "text", text: msg.content }]
        : [];
      for (const tc of msg.toolCalls ?? []) {
        content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
      }
      messages.push({
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: msg.toolCalls?.length ? "toolUse" : "stop",
        timestamp: now,
      });
    } else {
      messages.push({
        role: "toolResult",
        toolCallId: msg.toolCallId ?? "",
        toolName: msg.name ?? "",
        content: [{ type: "text", text: msg.content }],
        isError: false,
        timestamp: now,
      });
    }
  }
  return normalizeContext({
    ...(system.length > 0 ? { systemPrompt: system.join("\n\n") } : {}),
    messages,
    ...(request.tools?.length ? { tools: request.tools } : {}),
  });
}

const FINISH_REASONS: Partial<Record<AssistantMessage["stopReason"], ModelFinishReason>> = {
  stop: "stop",
  toolUse: "tool_calls",
  length: "length",
};

/** Adds built-in web search to the Responses request body. */
function withWebSearch(
  payload: Record<string, unknown>,
  webSearch: ModelInvocationRequest["webSearch"],
): Record<string, unknown> {
  // Reasoning items come back encrypted so the next turn can replay them (`store` is false).
  const body = { ...payload, include: ["reasoning.encrypted_content"] };
  if (!webSearch) {
    return body;
  }
  const domains = typeof webSearch === "object" ? webSearch.allowedDomains : [];
  const tool = {
    type: "web_search",
    ...(domains.length > 0 ? { filters: { allowed_domains: domains } } : {}),
  };
  return { ...body, tools: [...((payload.tools as unknown[] | undefined) ?? []), tool] };
}

/** One streamed Responses API call through pi, mapped back to our response shape. */
async function invokeResponses(
  model: Model<"openai-responses">,
  request: ModelInvocationRequest,
  streamOptions: SimpleStreamOptions,
  provider: string,
  signal: AbortSignal | undefined,
  /** Names the transport in errors. */
  label: string,
): Promise<ModelInvocationResponse> {
  const message = await streamOpenAiResponses(model, toPiContext(request, model), {
    ...streamOptions,
    onPayload: (payload: unknown) =>
      withWebSearch(payload as Record<string, unknown>, request.webSearch),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(signal ? { signal } : {}),
  }).result();

  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(
      `${label} (${model.id}) ${message.stopReason}: ${message.errorMessage ?? "no details"}`,
    );
  }
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
  const toolCalls = message.content.flatMap((block) =>
    block.type === "toolCall"
      ? [{ id: block.id, name: block.name, arguments: block.arguments ?? {} }]
      : [],
  );
  return {
    content: text || null,
    text: text || null,
    toolCalls,
    model: message.responseModel ?? model.id,
    provider,
    finishReason: FINISH_REASONS[message.stopReason] ?? "unknown",
    usage: {
      inputTokens: message.usage.input,
      outputTokens: message.usage.output,
      cacheReadTokens: message.usage.cacheRead,
      cacheWriteTokens: message.usage.cacheWrite,
    },
    piMessage: message,
  };
}

/**
 * A magpie model or group over the Responses API. `reasoning` stays false: pi then sends no
 * effort and the route keeps its own default (true without an effort would send `effort: none`).
 */
function magpieModel(id: string, request: ModelInvocationRequest): Model<"openai-responses"> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider: "openai-compatible",
    baseUrl: `${MAGPIE_ORIGIN}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: request.maxTokens ?? 1024,
    compat: { sessionAffinityFormat: "openai" },
  };
}

/** The HK binding routes by service, so the host is a placeholder; Caddy picks magpie by header. */
const MAGPIE_ORIGIN = "http://magpie";

function magpieFetch(magpie: MagpieConfig): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set("x-hk-service", "magpie");
    headers.set("authorization", `Bearer ${magpie.apiKey}`);
    const url = new URL(request.url);
    const response = await fetchViaHk(
      magpie.fetcher,
      `${MAGPIE_ORIGIN}${url.pathname}${url.search}`,
      {
        method: request.method,
        headers,
        ...(request.method !== "GET" && request.method !== "HEAD"
          ? { body: await request.text() }
          : {}),
      },
      transportSignal(init?.signal ?? request.signal, `magpie ${url.pathname}`),
    );
    const isResponsesStream =
      url.pathname.endsWith("/responses") &&
      (response.headers.get("content-type") ?? "").includes("text/event-stream");
    if (!isResponsesStream || !response.body) {
      return response;
    }
    return new Response(response.body.pipeThrough(contentlessSseEventFilter()), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/** What a non-JSON SSE `data` looks like, without any of its content. */
function malformedSseShape(data: string): "truncated_json" | "html" | "other" {
  const start = data.trimStart();
  if (start.startsWith("{") || start.startsWith("[")) {
    return "truncated_json";
  }
  return start.startsWith("<") ? "html" : "other";
}

/**
 * Drops the SSE events of a Responses stream that carry no content: no `data:` field, empty
 * `data`, or `data` that is itself a `:` keepalive. The openai SDK hands each of them to
 * `JSON.parse` and fails the whole call ("malformed server-sent event JSON"), though none can be a
 * Responses event. Any other non-JSON `data` is logged by shape only and passed on, so the SDK
 * still fails on it. Kept events go out as the raw text they came in.
 */
function contentlessSseEventFilter(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  // The raw lines (with their terminators) of the event being read.
  let eventText = "";
  let eventName: string | null = null;
  let hasData = false;
  const data: string[] = [];

  const reset = () => {
    eventText = "";
    eventName = null;
    hasData = false;
    data.length = 0;
  };

  /** The event's raw text to send on, or "" to drop it. */
  const finishEvent = (): string => {
    const text = eventText;
    const joined = data.join("\n");
    const named = eventName !== null && eventName !== "";
    if (!named && !hasData) {
      // Only comments, `id:` or `retry:`: the SDK skips these itself.
      return text;
    }
    if (!hasData || joined.trim() === "" || joined.trimStart().startsWith(":")) {
      return "";
    }
    if (joined !== "[DONE]") {
      try {
        JSON.parse(joined);
      } catch {
        console.warn(
          JSON.stringify({
            event: "magpie_sse_malformed_frame",
            shape: malformedSseShape(joined),
            length: joined.length,
            eventName,
          }),
        );
      }
    }
    return text;
  };

  const readLine = (line: string, terminator: string): string => {
    if (line === "") {
      if (eventText === "") {
        // A blank line with no event before it passes through as is.
        return terminator;
      }
      const kept = finishEvent();
      reset();
      return kept === "" ? "" : kept + terminator;
    }
    eventText += line + terminator;
    if (line.startsWith(":")) {
      return "";
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      hasData = true;
      data.push(value);
    }
    return "";
  };

  /** Reads every complete line in the buffer; a trailing `\r` waits for a possible `\n`. */
  const drain = (final: boolean): string => {
    let out = "";
    const lineEnd = /\r\n|\r|\n/g;
    let start = 0;
    for (let match = lineEnd.exec(buffer); match; match = lineEnd.exec(buffer)) {
      if (!final && match[0] === "\r" && match.index === buffer.length - 1) {
        break;
      }
      out += readLine(buffer.slice(start, match.index), match[0]);
      start = match.index + match[0].length;
    }
    buffer = buffer.slice(start);
    return out;
  };

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const out = drain(false);
      if (out) {
        controller.enqueue(encoder.encode(out));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      let out = drain(true);
      // An unterminated last line, then an event the stream ended without a blank line after.
      if (buffer !== "") {
        out += readLine(buffer, "");
        buffer = "";
      }
      if (eventText !== "") {
        out += finishEvent();
        reset();
      }
      if (out) {
        controller.enqueue(encoder.encode(out));
      }
    },
  });
}

/** The openai SDK's error when an SSE event's `data` is not JSON, as pi passes it on. */
const MALFORMED_SSE_ERROR = "malformed server-sent event JSON";

/** pi's error for an HTTP status that refuses the caller: bad key, no credit, key limit reached. */
const ACCESS_REFUSED_ERROR = / API error \((401|402|403)\)/;

/**
 * Logs a call refused because of the account behind it. Its callers treat every model failure as a
 * passing outage and try again later, so without this line a used-up key stops all agents while
 * every job looks fine (#546). Only the status and model are logged: the upstream text names the
 * key. OpenRouter's moderation also answers 403, but that is about one prompt.
 */
function logAccessRefused(error: unknown, modelId: string): void {
  const message = error instanceof Error ? error.message : "";
  const status = ACCESS_REFUSED_ERROR.exec(message)?.[1];
  if (status && !message.includes("flagged_input")) {
    console.error(
      JSON.stringify({ event: "model_access_refused", status: Number(status), model: modelId }),
    );
  }
}

/**
 * One Responses API call to magpie; the model id is a magpie model or group. A stream the SDK
 * could not parse is retried once: a cut-off or garbled stream looks like a passing upstream fault.
 */
async function invokeViaMagpie(
  magpie: MagpieConfig,
  request: ModelInvocationRequest,
  options: LiveOutboundClientOptions,
  signal: AbortSignal | undefined,
): Promise<ModelInvocationResponse> {
  const modelId = (request.model ?? options.aiModel ?? DEFAULT_AI_MODEL).trim();
  const attempt = () =>
    invokeResponses(
      magpieModel(modelId, request),
      request,
      { fetch: magpieFetch(magpie), apiKey: magpie.apiKey },
      "magpie",
      signal,
      "magpie",
    ).catch((error: unknown) => {
      logAccessRefused(error, modelId);
      throw error;
    });
  try {
    return await attempt();
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof Error) ||
      !error.message.includes(MALFORMED_SSE_ERROR)
    ) {
      throw error;
    }
    console.warn(JSON.stringify({ event: "magpie_sse_malformed_retry", model: modelId }));
    return attempt();
  }
}

/**
 * `web_search` as one model call with the Responses `web_search` tool, not magpie's search MCP:
 * the MCP runs its own model call whose tokens never come back, so they were missing from our totals.
 */
async function searchViaMagpie(
  magpie: MagpieConfig,
  args: Record<string, unknown>,
  options: LiveOutboundClientOptions,
  signal: AbortSignal | undefined,
): Promise<string> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    throw new Error("web_search needs a query");
  }
  const count = Number.isInteger(args.count) ? Math.min(Math.max(args.count as number, 1), 20) : 6;
  const domains = Array.isArray(args.allowed_domains)
    ? args.allowed_domains.filter((d): d is string => typeof d === "string" && d.trim() !== "")
    : [];
  const model = await invokeViaMagpie(
    magpie,
    {
      messages: [
        {
          role: "system",
          content: `Search the web for the user's query. Report up to ${count} results: what each page says that bears on the query, with its URL. Report only what the pages say; when nothing relevant is found, say so.`,
        },
        { role: "user", content: query },
      ],
      webSearch: { allowedDomains: domains },
      maxTokens: 2048,
    },
    options,
    signal,
  );
  return model.text ?? model.content ?? "";
}

/** A magpie search MCP tool call (stateless JSON-RPC `tools/call`). */
async function callMagpieWebTool(
  magpie: MagpieConfig,
  name: WebToolName,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const response = await magpieFetch(magpie)(`${MAGPIE_ORIGIN}/mcp/magpie/web-search`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    ...(signal ? { signal } : {}),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`magpie ${name} HTTP ${response.status}: ${raw.slice(0, 200)}`);
  }
  // A streamable-HTTP server may answer as SSE; the JSON-RPC reply is then the last data line.
  const body = raw.trimStart().startsWith("{")
    ? raw
    : (raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .pop()
        ?.slice(5) ?? "");
  const parsed = JSON.parse(body) as {
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (parsed.error) {
    throw new Error(`magpie ${name}: ${parsed.error.message ?? "error"}`);
  }
  const text = (parsed.result?.content ?? [])
    .flatMap((c) => (c.type === "text" && c.text ? [c.text] : []))
    .join("\n");
  if (parsed.result?.isError) {
    throw new Error(`magpie ${name}: ${text.slice(0, 200)}`);
  }
  return text;
}

export function combineAbortSignals(
  signal?: AbortSignal,
  timeoutMs?: number,
): AbortSignal | undefined {
  const timeoutSignal =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? AbortSignal.timeout(Math.ceil(timeoutMs))
      : undefined;
  if (signal && timeoutSignal) {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal ?? timeoutSignal;
}

/**
 * The signal one platform `fetch` gets: aborts with `signal`, but a reason of our own (a plain
 * `Error`, such as the session budget's) is replaced by one naming the call. The runtime sometimes
 * reports an abort reason as an uncaught exception though every promise of ours is handled (#532;
 * `fetchViaHk` avoids the known case).
 * All calls of a session shared one reason, so the report could not tell which call it came from: a
 * named reason is this fetch's, a bare one was rejected by our own code. A timeout's or a plain
 * abort's `DOMException` passes unchanged.
 */
function transportSignal(signal: AbortSignal, call: string): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    const reason: unknown = signal.reason;
    controller.abort(
      reason instanceof Error && reason.name === "Error"
        ? new Error(`${reason.message} (${call})`, { cause: reason })
        : reason,
    );
  };
  if (signal.aborted) {
    abort();
  } else {
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

/**
 * How long an abort is kept from a fetch over the HK binding that has no response yet. In
 * production every such fetch aborted within 158 ms of its start was reported, none aborted at
 * 191 ms or later: about one round trip to HK. The rest is margin.
 */
const HK_ABORT_HOLD_MS = 1_000;

/**
 * A fetch over the HK binding. The runtime reports the abort reason of such a fetch as an uncaught
 * exception, and the whole invocation as failed, when the abort comes before the tunnel is
 * connected, though the fetch's own promise is handled (#532, #535). So the caller gets the abort at
 * once, but the platform fetch only when its response arrives or `HK_ABORT_HOLD_MS` after it began.
 */
async function fetchViaHk(
  fetcher: EgressFetcher,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (!signal) {
    return fetcher.fetch(url, init);
  }
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const startedAt = performance.now();
  let connected = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener(
    "abort",
    () => {
      const holdMs = connected ? 0 : HK_ABORT_HOLD_MS - (performance.now() - startedAt);
      if (holdMs > 0) {
        hold = setTimeout(abort, holdMs);
      } else {
        abort();
      }
    },
    { once: true },
  );
  const response = fetcher.fetch(url, { ...init, signal: controller.signal }).then(
    (value) => {
      connected = true;
      clearTimeout(hold);
      if (signal.aborted) {
        abort(); // Nobody reads this response: end its body.
      }
      return value;
    },
    (error: unknown) => {
      clearTimeout(hold);
      throw error;
    },
  );
  return raceWithAbortSignal(response, signal);
}

export function raceWithAbortSignal<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  reasonMessage = "Operation aborted",
): Promise<T> {
  if (!signal) {
    return work;
  }
  if (signal.aborted) {
    const err = signal.reason instanceof Error ? signal.reason : new Error(reasonMessage);
    work.catch(() => {});
    return Promise.reject(err);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error(reasonMessage);
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createLiveOutboundClient(options: LiveOutboundClientOptions = {}): OutboundClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return {
    async fetchExternal(request) {
      const signal = combineAbortSignals(
        request.signal && transportSignal(request.signal, `fetch ${request.namespace}`),
        request.timeoutMs,
      );
      let resolved: { url: string; headers?: Record<string, string> };
      let response: Response;
      if (options.proxyConfig?.[request.namespace]?.mode === "egress") {
        if (!options.egressFetcher) {
          throw new Error(
            `Namespace "${request.namespace}" routes via egress but no HK binding is configured`,
          );
        }
        const sent = await fetchViaEgress(options.egressFetcher, request, signal);
        response = sent.response;
        resolved = { url: sent.url };
      } else {
        resolved = resolveExternalRequest(request, options.proxyConfig);
        response = await fetchImpl(resolved.url, {
          method: request.method ?? "GET",
          headers: resolved.headers,
          body: request.body,
          ...(request.redirect !== undefined ? { redirect: request.redirect } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      }

      const headers = headersToRecord(response.headers);
      const contentType = headers["content-type"] ?? "";
      const isBinaryResponse =
        contentType.includes("gzip") ||
        contentType.includes("octet-stream") ||
        resolved.url.endsWith(".gz");

      if (isBinaryResponse) {
        const buffer = new Uint8Array(await response.arrayBuffer());
        const hasGzipMagic = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
        return {
          status: response.status,
          headers,
          body: hasGzipMagic ? "" : new TextDecoder().decode(buffer),
          bodyBytes: buffer,
          url: response.url || resolved.url,
        };
      }

      return {
        status: response.status,
        headers,
        body: await response.text(),
        url: response.url || resolved.url,
      };
    },

    async sendEmail(message) {
      if (options.sendEmail) {
        await options.sendEmail(message);
        return;
      }

      if (options.emailBinding) {
        const from = message.from ?? options.defaultEmailFrom;
        if (!from) {
          throw new Error("Outbound email sender address is not configured");
        }
        await options.emailBinding.send({
          from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html !== undefined ? { html: message.html } : {}),
        });
        return;
      }

      throw new Error("Outbound email transport is not configured");
    },

    async invokeModel(request) {
      const signal = combineAbortSignals(request.signal, request.timeoutMs);
      if (options.invokeModel) {
        return raceWithAbortSignal(
          options.invokeModel(signal ? { ...request, signal } : request),
          signal,
          "Model invocation aborted",
        );
      }
      if (options.magpie) {
        return raceWithAbortSignal(
          invokeViaMagpie(options.magpie, request, options, signal),
          signal,
          "Model invocation aborted",
        );
      }
      throw new Error("Outbound model transport is not configured");
    },

    ...(options.magpie
      ? {
          callWebTool: (name: WebToolName, args: Record<string, unknown>, signal?: AbortSignal) =>
            name === "web_search"
              ? searchViaMagpie(options.magpie!, args, options, signal)
              : callMagpieWebTool(options.magpie!, name, args, signal),
        }
      : {}),
  };
}

export interface FakeOutboundHandlers {
  fetchExternal?: (
    request: ExternalHttpRequest,
  ) => ExternalHttpResponse | Promise<ExternalHttpResponse>;
  sendEmail?: (message: EmailMessage) => void | Promise<void>;
  invokeModel?: (
    request: ModelInvocationRequest,
  ) => ModelInvocationResponse | Promise<ModelInvocationResponse>;
  callWebTool?: (name: WebToolName, args: Record<string, unknown>) => string | Promise<string>;
}

export interface FakeOutboundClient extends OutboundClient {
  readonly httpRequests: ExternalHttpRequest[];
  readonly sentEmails: EmailMessage[];
  readonly modelRequests: ModelInvocationRequest[];
  reset(): void;
}

export function createFakeOutboundClient(handlers: FakeOutboundHandlers = {}): FakeOutboundClient {
  const httpRequests: ExternalHttpRequest[] = [];
  const sentEmails: EmailMessage[] = [];
  const modelRequests: ModelInvocationRequest[] = [];

  return {
    httpRequests,
    sentEmails,
    modelRequests,

    reset() {
      httpRequests.length = 0;
      sentEmails.length = 0;
      modelRequests.length = 0;
    },

    async fetchExternal(request) {
      httpRequests.push(request);
      if (!handlers.fetchExternal) {
        throw new Error(
          `Unexpected outbound HTTP request for namespace "${request.namespace}" (${request.url})`,
        );
      }
      return handlers.fetchExternal(request);
    },

    async sendEmail(message) {
      sentEmails.push(message);
      if (handlers.sendEmail) {
        await handlers.sendEmail(message);
      }
    },

    async invokeModel(request) {
      modelRequests.push(request);
      if (!handlers.invokeModel) {
        throw new Error("Unexpected outbound model invocation without a stubbed handler");
      }
      return handlers.invokeModel(request);
    },

    ...(handlers.callWebTool
      ? {
          callWebTool: async (name: WebToolName, args: Record<string, unknown>) =>
            handlers.callWebTool!(name, args),
        }
      : {}),
  };
}

export function parseOutboundProxyConfig(raw: string | undefined): OutboundProxyConfig {
  if (!raw || raw.trim() === "") {
    return {};
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("OUTBOUND_PROXY_CONFIG must be a JSON object");
  }
  return parsed as OutboundProxyConfig;
}
