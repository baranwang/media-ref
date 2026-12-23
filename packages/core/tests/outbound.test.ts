import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createFakeOutboundClient, createLiveOutboundClient } from "../src/index.ts";

function inputToUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

describe("OutboundClient live HTTP routing", () => {
  test("sends direct request to target URL when namespace has no proxy config", async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({ url: inputToUrl(input), init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const outbound = createLiveOutboundClient({ fetchImpl });
    const response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "bilibili",
      url: "https://api.bilibili.com/pgc/view/web/season?season_id=34430",
      headers: { accept: "application/json" },
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://api.bilibili.com/pgc/view/web/season?season_id=34430");
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("application/json");
    expect(response.body).toBe('{"ok":true}');
  });

  test("forwards redirect mode and supports oauth target kind", async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({ url: inputToUrl(input), init });
      return new Response("", {
        status: 302,
        headers: { location: "https://example.invalid/redirect" },
      });
    };

    const outbound = createLiveOutboundClient({ fetchImpl });
    const response = await outbound.fetchExternal({
      kind: "oauth",
      namespace: "github",
      url: "https://github.com/login/oauth/access_token",
      method: "POST",
      redirect: "manual",
      body: "grant_type=authorization_code&code=abc",
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.init?.redirect).toBe("manual");
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe("https://example.invalid/redirect");
  });

  test("routes configured namespace through proxyBaseUrl and attaches proxy headers without changing caller", async () => {
    const captured: { url: string; headers: Headers }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({
        url: inputToUrl(input),
        headers: new Headers(init?.headers),
      });
      return new Response("proxied-body", { status: 200 });
    };

    const outbound = createLiveOutboundClient({
      fetchImpl,
      proxyConfig: {
        iqiyi: {
          mode: "proxy",
          proxyBaseUrl: "https://proxy.mediaref.internal/fetch",
          headers: { "x-proxy-token": "secret-token" },
        },
        tmdb: { mode: "direct" },
      },
    });

    const proxiedRes = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url: "https://www.iqiyi.com/a_19rrhl4335.html",
      headers: { "user-agent": "media-ref-bot" },
    });

    const directRes = await outbound.fetchExternal({
      kind: "catalog",
      namespace: "tmdb",
      url: "https://api.themoviedb.org/3/tv/95479",
    });

    expect(proxiedRes.body).toBe("proxied-body");
    expect(directRes.body).toBe("proxied-body");
    expect(captured).toHaveLength(2);
    expect(captured[0]?.url).toBe(
      "https://proxy.mediaref.internal/fetch?url=https%3A%2F%2Fwww.iqiyi.com%2Fa_19rrhl4335.html",
    );
    expect(captured[0]?.headers.get("x-proxy-token")).toBe("secret-token");
    expect(captured[0]?.headers.get("user-agent")).toBe("media-ref-bot");
    expect(captured[1]?.url).toBe("https://api.themoviedb.org/3/tv/95479");
  });

  test("routes egress namespace through the HK binding with the target host in x-egress-host, following redirects", async () => {
    const sent: { url: string; host: string | null; ua: string | null; method?: string }[] = [];
    const egressFetcher = {
      async fetch(input: string, init?: RequestInit) {
        const headers = new Headers(init?.headers);
        sent.push({
          url: input,
          host: headers.get("x-egress-host"),
          ua: headers.get("user-agent"),
          method: init?.method,
        });
        if (sent.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://www.bilibili.com/bangumi/play/ss34430?from=api" },
          });
        }
        return new Response("season-body", { status: 200 });
      },
    };
    const fetchImpl: typeof fetch = async () => {
      throw new Error("direct fetch must not be used for egress namespaces");
    };

    const outbound = createLiveOutboundClient({
      fetchImpl,
      egressFetcher,
      proxyConfig: { bilibili: { mode: "egress" } },
    });
    const res = await outbound.fetchExternal({
      kind: "platform",
      namespace: "bilibili",
      url: "https://api.bilibili.com/pgc/view/web/season?season_id=34430",
      headers: { "user-agent": "media-ref-bot" },
    });

    expect(res.body).toBe("season-body");
    expect(res.url).toBe("https://www.bilibili.com/bangumi/play/ss34430?from=api");
    expect(sent).toEqual([
      {
        url: "http://egress/pgc/view/web/season?season_id=34430",
        host: "api.bilibili.com",
        ua: "media-ref-bot",
        method: "GET",
      },
      {
        url: "http://egress/bangumi/play/ss34430?from=api",
        host: "www.bilibili.com",
        ua: "media-ref-bot",
        method: "GET",
      },
    ]);
  });

  test("egress keeps credentials on same-host redirects and drops them for all hops after a host change", async () => {
    const redirects = ["/same-host", "https://other.invalid/next", "https://start.invalid/last"];
    const sent: (string | null)[][] = [];
    const outbound = createLiveOutboundClient({
      proxyConfig: { bilibili: { mode: "egress" } },
      egressFetcher: {
        async fetch(_input, init) {
          const headers = new Headers(init?.headers);
          sent.push([headers.get("authorization"), headers.get("cookie")]);
          const location = redirects.shift();
          return location
            ? new Response(null, { status: 302, headers: { location } })
            : new Response();
        },
      },
    });
    await outbound.fetchExternal({
      kind: "platform",
      namespace: "bilibili",
      url: "https://start.invalid/",
      headers: { Authorization: "test-token", Cookie: "session=test" },
    });

    expect(sent).toEqual([
      ["test-token", "session=test"],
      ["test-token", "session=test"],
      [null, null],
      [null, null],
    ]);
  });

  test("egress namespace without an HK binding fails loudly instead of going direct", async () => {
    const outbound = createLiveOutboundClient({
      fetchImpl: async () => new Response("direct"),
      proxyConfig: { bilibili: { mode: "egress" } },
    });
    await expect(
      outbound.fetchExternal({
        kind: "platform",
        namespace: "bilibili",
        url: "https://api.bilibili.com/x",
      }),
    ).rejects.toThrow(/HK binding/);
  });

  test("sends email via Cloudflare Email Service binding when emailBinding is configured", async () => {
    const sentPayloads: unknown[] = [];
    const emailBinding = {
      async send(builder: {
        from: string;
        to: string | string[];
        subject: string;
        text?: string;
        html?: string;
      }) {
        sentPayloads.push(builder);
        return { messageId: "msg_123" };
      },
    };

    const outbound = createLiveOutboundClient({
      emailBinding,
      defaultEmailFrom: "noreply@mediaref.org",
    });

    await outbound.sendEmail({
      to: "dev@example.com",
      subject: "Verify your email",
      text: "Open https://api.mediaref.org/api/auth/verify-email?token=abc",
      html: '<a href="https://api.mediaref.org/api/auth/verify-email?token=abc">Verify</a>',
    });

    expect(sentPayloads).toEqual([
      {
        from: "noreply@mediaref.org",
        to: "dev@example.com",
        subject: "Verify your email",
        text: "Open https://api.mediaref.org/api/auth/verify-email?token=abc",
        html: '<a href="https://api.mediaref.org/api/auth/verify-email?token=abc">Verify</a>',
      },
    ]);
  });

  test("rejects emailBinding delivery when neither message.from nor defaultEmailFrom is provided", async () => {
    const emailBinding = {
      async send() {
        return { messageId: "msg_123" };
      },
    };

    const outbound = createLiveOutboundClient({ emailBinding });

    await expect(
      outbound.sendEmail({
        to: "dev@example.com",
        subject: "Verify your email",
        text: "Hello",
      }),
    ).rejects.toThrow(/sender/i);
  });

  test("with magpie configured, model calls and web tools go through the HK binding to magpie", async () => {
    const sent: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetcher = {
      async fetch(input: string, init?: RequestInit) {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push({ url: input, headers, body });
        if (input.endsWith("/mcp/magpie/web-search")) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "found it" }], isError: false },
          });
        }
        return responsesStream(replies.shift()!);
      },
    };
    // A Responses API stream: each output item added then done, then the usage.
    const responsesStream = (items: Array<Record<string, unknown>>) => {
      const events = [
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        ...items.flatMap((item, i) => [
          { type: "response.output_item.added", output_index: i, item: { ...item, content: [] } },
          { type: "response.output_item.done", output_index: i, item },
        ]),
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            usage: {
              input_tokens: 30,
              input_tokens_details: { cached_tokens: 20 },
              output_tokens: 2,
              total_tokens: 32,
            },
          },
        },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const replies: Array<Array<Record<string, unknown>>> = [
      [
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" },
        // Without encrypted_content an item cannot be replayed under `store: false`.
        { type: "reasoning", id: "rs_2", summary: [] },
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "get_collection",
          arguments: '{"id":"ss1"}',
        },
      ],
      [
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        },
      ],
      [
        {
          type: "message",
          id: "msg_2",
          role: "assistant",
          content: [{ type: "output_text", text: "found on v.qq.com" }],
        },
      ],
    ];
    const outbound = createLiveOutboundClient({
      magpie: { fetcher, apiKey: "test-key" },
      aiModel: "group/auto",
    });

    const first = await outbound.invokeModel({
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "get_collection", description: "d", parameters: { type: "object" } }],
      webSearch: true,
      sessionId: "task-1",
    });
    expect(first).toMatchObject({
      toolCalls: [{ name: "get_collection", arguments: { id: "ss1" } }],
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 20 },
    });
    expect(sent[0]!.url).toBe("http://magpie/v1/responses");
    expect(sent[0]!.headers.get("x-hk-service")).toBe("magpie");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer test-key");
    expect(sent[0]!.headers.get("session-id")).toBe("task-1");
    expect(sent[0]!.body).toMatchObject({
      model: "group/auto",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: [{ type: "function", name: "get_collection" }, { type: "web_search" }],
    });
    // No effort is sent: the route keeps its own default.
    expect(sent[0]!.body.reasoning).toBeUndefined();

    expect(first.piMessage!.content.filter((b) => b.type === "thinking")).toHaveLength(2);
    const call = first.toolCalls[0]!;
    await outbound.invokeModel({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [call], piMessage: first.piMessage! },
        { role: "tool", toolCallId: call.id, name: call.name, content: "{}" },
      ],
      sessionId: "task-1",
    });
    // The turn goes back as pi got it: the sealed reasoning item, not the unreplayable one.
    const input = sent[1]!.body.input as Array<Record<string, unknown>>;
    expect(input.filter((i) => i.type === "reasoning")).toEqual([
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" },
    ]);
    expect(input.find((i) => i.type === "function_call")).toMatchObject({ call_id: "call_1" });
    expect(sent[1]!.body.tools).toBeUndefined();

    // web_search is its own model call with the built-in tool.
    expect(
      await outbound.callWebTool!("web_search", {
        query: "咒术回战 腾讯视频",
        allowed_domains: ["v.qq.com"],
      }),
    ).toBe("found on v.qq.com");
    expect(sent[2]!.url).toBe("http://magpie/v1/responses");
    expect(sent[2]!.body.tools).toEqual([
      { type: "web_search", filters: { allowed_domains: ["v.qq.com"] } },
    ]);
    await expect(outbound.callWebTool!("web_search", { query: " " })).rejects.toThrow(/query/);

    expect(await outbound.callWebTool!("web_fetch", { url: "https://v.qq.com/x" })).toBe(
      "found it",
    );
    expect(sent[3]!.headers.get("x-hk-service")).toBe("magpie");
    expect(sent[3]!.body).toMatchObject({
      method: "tools/call",
      params: { name: "web_fetch", arguments: { url: "https://v.qq.com/x" } },
    });
  });

  test("a magpie error surfaces as a thrown error, not an empty answer", async () => {
    const outbound = createLiveOutboundClient({
      magpie: {
        fetcher: { fetch: async () => new Response('{"error":"rate limited"}', { status: 429 }) },
        apiKey: "magpie-key",
      },
    });
    await expect(
      outbound.invokeModel({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/magpie \(group\/auto\) error/);
  });

  test("a refused model account is logged as an error, without the upstream text (#546)", async () => {
    const logged = async (status: number, error: Record<string, unknown>) => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const outbound = createLiveOutboundClient({
          magpie: {
            fetcher: { fetch: async () => Response.json({ error }, { status }) },
            apiKey: "magpie-key",
          },
        });
        await expect(
          outbound.invokeModel({ messages: [{ role: "user", content: "hi" }] }),
        ).rejects.toThrow(`API error (${status})`);
        return spy.mock.calls.map(([line]) => JSON.parse(String(line)));
      } finally {
        spy.mockRestore();
      }
    };

    const keyLimit = {
      message: "OpenRouter: Key limit exceeded (total limit). Manage it using https://key.example",
      code: 403,
      metadata: { limit_source: "openrouter_key_limit" },
    };
    for (const status of [401, 402, 403]) {
      expect(await logged(status, keyLimit)).toEqual([
        { event: "model_access_refused", status, model: "group/auto" },
      ]);
    }
    // A passing refusal, a bad request, and a prompt that moderation flagged.
    expect(await logged(429, { message: "rate limited" })).toEqual([]);
    expect(await logged(400, { message: "bad request" })).toEqual([]);
    expect(
      await logged(403, {
        message: "Your input was flagged",
        metadata: { reasons: ["violence"], flagged_input: "hi" },
      }),
    ).toEqual([]);
  });

  describe("magpie Responses streams with non-JSON SSE events", () => {
    const replyEvents = (text: string) => {
      const item = {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text }],
      };
      return [
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
          },
        },
      ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    /** A stream whose frames arrive in small pieces, so events and CRLFs split across chunks. */
    const sseResponse = (body: string) => {
      const bytes = new TextEncoder().encode(body);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 7) {
              controller.enqueue(bytes.slice(i, i + 7));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const clientFor = (bodies: string[]) => {
      let calls = 0;
      const outbound = createLiveOutboundClient({
        magpie: {
          fetcher: {
            fetch: async () => {
              const body = bodies[calls] ?? bodies.at(-1)!;
              calls += 1;
              return sseResponse(body);
            },
          },
          apiKey: "magpie-key",
        },
      });
      return { outbound, calls: () => calls };
    };
    const ask = (outbound: ReturnType<typeof createLiveOutboundClient>) =>
      outbound.invokeModel({ messages: [{ role: "user", content: "hi" }] });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test("events without content are dropped and the stream reads to the end", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const [created, ...rest] = replyEvents("done");
      const body = [
        ": keep-alive\n\n",
        created,
        "event: response.in_progress\n\n",
        "data:\n\n",
        "data: \r\n\r\n",
        "data: : keepalive\n\n",
        "event: ping\r\ndata:\r\n\r\n",
        ...rest,
      ].join("");
      const { outbound, calls } = clientFor([body]);
      await expect(ask(outbound)).resolves.toMatchObject({ text: "done", finishReason: "stop" });
      expect(calls()).toBe(1);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });

    test("a truncated JSON frame is logged by shape and the call is retried once", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const [created] = replyEvents("lost");
      const truncated = `${created}event: response.output_item.added\ndata: {"type":"response.out\n\n`;
      const { outbound, calls } = clientFor([truncated, replyEvents("second try").join("")]);
      await expect(ask(outbound)).resolves.toMatchObject({ text: "second try" });
      expect(calls()).toBe(2);
      const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(logged).toEqual([
        {
          event: "magpie_sse_malformed_frame",
          shape: "truncated_json",
          length: '{"type":"response.out'.length,
          eventName: "response.output_item.added",
        },
        { event: "magpie_sse_malformed_retry", model: "group/auto" },
      ]);
    });

    test("a second malformed stream still fails the call", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { outbound, calls } = clientFor(["data: <html>bad gateway</html>\n\n"]);
      await expect(ask(outbound)).rejects.toThrow(/malformed server-sent event JSON/);
      expect(calls()).toBe(2);
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).shape)).toEqual([
        "html",
        undefined,
        "html",
      ]);
    });
  });

  test("intercepts external HTTP, email, and model calls and records them without hitting the network", async () => {
    const fake = createFakeOutboundClient({
      fetchExternal: async (request) => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ namespace: request.namespace, matched: true }),
        url: request.url,
      }),
      invokeModel: async (request) => ({
        content: `reply:${request.messages[0]?.content ?? ""}`,
        toolCalls: [],
        model: request.model ?? "test-model",
      }),
    });

    const httpRes = await fake.fetchExternal({
      kind: "catalog",
      namespace: "tmdb",
      url: "https://api.themoviedb.org/3/tv/95479",
    });
    expect(httpRes.status).toBe(200);
    expect(JSON.parse(httpRes.body)).toEqual({ namespace: "tmdb", matched: true });
    expect(fake.httpRequests).toHaveLength(1);
    expect(fake.httpRequests[0]?.namespace).toBe("tmdb");

    await fake.sendEmail({
      to: "dev@example.com",
      subject: "Verify your email",
      text: "Click the link to verify.",
    });
    expect(fake.sentEmails).toEqual([
      {
        to: "dev@example.com",
        subject: "Verify your email",
        text: "Click the link to verify.",
      },
    ]);

    const modelRes = await fake.invokeModel({
      model: "group/auto",
      messages: [{ role: "user", content: "find jujutsu kaisen" }],
    });
    expect(modelRes).toEqual({
      content: "reply:find jujutsu kaisen",
      toolCalls: [],
      model: "group/auto",
    });
    expect(fake.modelRequests).toHaveLength(1);

    fake.reset();
    expect(fake.httpRequests).toHaveLength(0);
    expect(fake.sentEmails).toHaveLength(0);
    expect(fake.modelRequests).toHaveLength(0);
  });

  test("rejects unstubbed HTTP and model calls and propagates simulated errors", async () => {
    const unstubbed = createFakeOutboundClient();

    await expect(
      unstubbed.fetchExternal({
        kind: "platform",
        namespace: "tencent",
        url: "https://v.qq.com/x/cover/mzc00200test.html",
      }),
    ).rejects.toThrow(/tencent/);

    await expect(
      unstubbed.invokeModel({
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toThrow(/model/i);

    const failing = createFakeOutboundClient({
      fetchExternal: async () => {
        throw new Error("Simulated upstream timeout");
      },
    });

    await expect(
      failing.fetchExternal({
        kind: "platform",
        namespace: "youku",
        url: "https://v.youku.com/v_show/id_test.html",
      }),
    ).rejects.toThrow("Simulated upstream timeout");
  });

  test("an abort reason of ours reaches each fetch naming the call; other reasons pass unchanged (#532)", async () => {
    const signals: AbortSignal[] = [];
    const hang = (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signals.push(signal);
        const fail = () => reject(signal.reason as Error);
        if (signal.aborted) {
          fail();
        } else {
          signal.addEventListener("abort", fail);
        }
      });
    const live = createLiveOutboundClient({
      fetchImpl: hang,
      magpie: { fetcher: { fetch: hang }, apiKey: "magpie-key" },
    });
    const request = {
      kind: "catalog",
      namespace: "tmdb",
      url: "https://api.themoviedb.org/3/tv/1",
    } as const;

    const session = new AbortController();
    const calls = [
      live.fetchExternal({ ...request, signal: session.signal, timeoutMs: 5_000 }),
      live.callWebTool!("web_fetch", { url: "https://example.com" }, session.signal),
      live.invokeModel({ messages: [{ role: "user", content: "x" }], signal: session.signal }),
    ];
    const settled = Promise.allSettled(calls);
    await vi.waitFor(() => expect(signals).toHaveLength(3));
    const reason = new Error("session_over");
    session.abort(reason);
    // The caller of a raced call still gets the session's own reason.
    await expect(calls[2]).rejects.toBe(reason);
    await settled;
    // The two magpie fetches get it once their hold ends (#535).
    await vi.waitFor(() => expect(signals.every((s) => s.aborted)).toBe(true), { timeout: 3_000 });
    const reasons = signals.map((s) => s.reason as Error);
    expect(reasons.map((r) => r.message).sort()).toEqual([
      "session_over (fetch tmdb)",
      "session_over (magpie /mcp/magpie/web-search)",
      "session_over (magpie /v1/responses)",
    ]);
    expect(reasons.every((r) => r.cause === reason)).toBe(true);

    // Aborted before the call.
    await expect(live.fetchExternal({ ...request, signal: session.signal })).rejects.toThrow(
      "session_over (fetch tmdb)",
    );

    await expect(live.fetchExternal({ ...request, timeoutMs: 10 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    const plain = new AbortController();
    const cancelled = live.fetchExternal({ ...request, signal: plain.signal });
    plain.abort();
    await expect(cancelled).rejects.toBe(plain.signal.reason);
  });

  test("keeps an abort from an HK fetch until it is connected, while its caller gets it at once (#535)", async () => {
    // Not `vi.waitFor`: it would advance the fake clock.
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const sent: Array<{ signal: AbortSignal; respond: (response: Response) => void }> = [];
      const hk = {
        fetch: (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const signal = init!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason as Error));
            sent.push({ signal, respond: resolve });
          }),
      };
      const live = createLiveOutboundClient({
        egressFetcher: hk,
        proxyConfig: { youku: { mode: "egress" } },
        magpie: { fetcher: hk, apiKey: "magpie-key" },
      });
      const start = async (kind: "egress" | "magpie") => {
        const caller = new AbortController();
        const count = sent.length;
        const call =
          kind === "egress"
            ? live.fetchExternal({
                kind: "platform",
                namespace: "youku",
                url: "https://www.youku.com/x",
                signal: caller.signal,
              })
            : live.callWebTool!("web_fetch", { url: "https://example.com" }, caller.signal);
        call.catch(() => {});
        await settle();
        expect(sent).toHaveLength(count + 1);
        return { caller, call, fetch: sent[count]! };
      };

      for (const kind of ["egress", "magpie"] as const) {
        // Not connected yet: the caller is done, the fetch is aborted when the hold ends.
        const early = await start(kind);
        vi.advanceTimersByTime(100);
        early.caller.abort(new Error("session_over"));
        await expect(early.call).rejects.toThrow("session_over");
        vi.advanceTimersByTime(899);
        expect(early.fetch.signal.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(early.fetch.signal.aborted).toBe(true);

        // The response arrives during the hold: its body is ended right then.
        const answered = await start(kind);
        answered.caller.abort(new Error("session_over"));
        await expect(answered.call).rejects.toThrow("session_over");
        answered.fetch.respond(new Response("late"));
        await settle();
        expect(answered.fetch.signal.aborted).toBe(true);

        // Past the hold: aborted at once.
        const late = await start(kind);
        vi.advanceTimersByTime(1_000);
        late.caller.abort(new Error("session_over"));
        expect(late.fetch.signal.aborted).toBe(true);
        await expect(late.call).rejects.toThrow("session_over");
      }

      // Connected and streaming the body: aborted at once.
      const streaming = await start("magpie");
      streaming.fetch.respond(new Response(new ReadableStream()));
      await settle();
      streaming.caller.abort(new Error("session_over"));
      expect(streaming.fetch.signal.aborted).toBe(true);

      // Aborted before the call: nothing is sent.
      const count = sent.length;
      await expect(
        live.callWebTool!("web_fetch", {}, AbortSignal.abort(new Error("session_over"))),
      ).rejects.toThrow("session_over");
      expect(sent).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  test("propagates AbortSignal and enforces hard timeoutMs on fetchExternal and invokeModel", async () => {
    let observedFetchSignal: AbortSignal | undefined;
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        observedFetchSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    const hangingMagpie = {
      fetch: (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };

    const live = createLiveOutboundClient({
      fetchImpl: hangingFetch,
      magpie: { fetcher: hangingMagpie, apiKey: "magpie-key" },
    });

    const httpController = new AbortController();
    const httpPromise = live.fetchExternal({
      kind: "platform",
      namespace: "bilibili",
      url: "https://api.bilibili.com/pgc/view/web/season?season_id=34430",
      signal: httpController.signal,
      timeoutMs: 5_000,
    });
    httpController.abort(new Error("caller_cancelled"));
    await expect(httpPromise).rejects.toThrow("caller_cancelled");
    expect(observedFetchSignal?.aborted).toBe(true);

    const start = Date.now();
    await expect(
      live.invokeModel({
        messages: [{ role: "user", content: "hang forever" }],
        timeoutMs: 40,
      }),
    ).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(500);
  });
});
