import { afterEach, expect, test, vi } from "vite-plus/test";
import { createAgentOutbound } from "../src/agent-outbound.ts";

const env = { MAGPIE_BASE_URL: "http://magpie:3425/", MAGPIE_GATEWAY_KEY: " test-key " };
const request = {
  kind: "platform",
  namespace: "bilibili",
  url: "https://api.bilibili.com/season?name=a%2Fb&n=2",
} as const;
const warp = { url: "http://warp-proxy:1080", respectNoProxy: false };

function mockFetch(...responses: Response[]) {
  const send = vi.fn<typeof fetch>(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fetch");
    return response;
  });
  vi.stubGlobal("fetch", send);
  return send;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([
  undefined,
  "magpie",
  "ftp://magpie",
  "http://user:secret@magpie",
  "http://magpie:",
  "http://magpie:65536",
  "http://magpie/api",
  "http://magpie?key=secret",
  "http://magpie/#fragment",
  "https://magpie.internal.example.com",
  "http://172.32.0.1",
  "http://8.8.8.8",
  "http://[2606:4700:4700::1111]",
])("rejects invalid or public gateway %s", (MAGPIE_BASE_URL) => {
  expect(() => createAgentOutbound({ ...env, MAGPIE_BASE_URL })).toThrow(/MAGPIE_BASE_URL/);
});

test("requires a nonempty gateway key", () => {
  expect(() => createAgentOutbound({ ...env, MAGPIE_GATEWAY_KEY: " " })).toThrow(
    /MAGPIE_GATEWAY_KEY/,
  );
});

test("defaults to direct requests, ignoring global proxies and Worker routes", async () => {
  const send = mockFetch(new Response("ok"));
  const client = createAgentOutbound({
    ...env,
    HTTPS_PROXY: "http://proxy.invalid",
    OUTBOUND_PROXY_CONFIG: '{"bilibili":{"mode":"egress"}}',
  });
  await expect(client.fetchExternal(request)).resolves.toMatchObject({
    body: "ok",
    url: request.url,
  });
  expect(send).toHaveBeenCalledWith(request.url, expect.objectContaining({ proxy: false }));
  expect(new Headers(send.mock.calls[0]![1]?.headers).has("authorization")).toBe(false);
});

test("routes only listed namespaces over WARP and leaves the request intact", async () => {
  const send = mockFetch(new Response("one"), new Response("two"), new Response("three"));
  const client = createAgentOutbound({ ...env, WARP_NAMESPACES: " bilibili, ,youku, bilibili " });
  await client.fetchExternal({
    ...request,
    method: "POST",
    body: "data",
    headers: { "x-egress-host": "wrong.invalid", "user-agent": "media-ref" },
    timeoutMs: 5000,
  });
  await client.fetchExternal({ ...request, namespace: "youku", url: "https://v.youku.com//x" });
  await client.fetchExternal({ ...request, namespace: "iqiyi", redirect: "manual" });
  expect(send.mock.calls[0]).toMatchObject([
    request.url,
    {
      method: "POST",
      body: "data",
      proxy: warp,
      redirect: "manual",
      signal: expect.any(AbortSignal),
    },
  ]);
  expect(Object.fromEntries(new Headers(send.mock.calls[0]![1]?.headers))).toEqual({
    "user-agent": "media-ref",
  });
  expect(send.mock.calls[1]).toMatchObject(["https://v.youku.com//x", { proxy: warp }]);
  expect(send.mock.calls[2]).toMatchObject([request.url, { proxy: false, redirect: "manual" }]);
});

test("WARP follows redirects through core without forwarding credentials across hosts", async () => {
  const send = mockFetch(
    new Response(null, { status: 302, headers: { location: "/same" } }),
    Response.redirect("https://cdn.example.com/next"),
    Response.redirect(request.url),
    new Response("done"),
  );
  const client = createAgentOutbound({ ...env, WARP_NAMESPACES: request.namespace });
  const headers = { Authorization: "Bearer private", Cookie: "sid=1", "trakt-api-key": "secret" };
  await expect(client.fetchExternal({ ...request, headers })).resolves.toMatchObject({
    body: "done",
    url: request.url,
  });
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    request.url,
    "https://api.bilibili.com/same",
    "https://cdn.example.com/next",
    request.url,
  ]);
  for (const [i, [, init]] of send.mock.calls.entries()) {
    expect(init).toMatchObject({ proxy: warp, redirect: "manual" });
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual(
      i < 2 ? { authorization: "Bearer private", cookie: "sid=1", "trakt-api-key": "secret" } : {},
    );
  }
});

test("WARP preserves manual and error redirects and rejects HTTP downgrades", async () => {
  const redirect = () => Response.redirect("http://other.invalid/");
  const send = mockFetch(redirect(), redirect(), redirect());
  const client = createAgentOutbound({ ...env, WARP_NAMESPACES: request.namespace });
  await expect(client.fetchExternal({ ...request, redirect: "manual" })).resolves.toMatchObject({
    status: 302,
    headers: { location: "http://other.invalid/" },
  });
  await expect(client.fetchExternal({ ...request, redirect: "error" })).rejects.toThrow(/Redirect/);
  await expect(client.fetchExternal(request)).rejects.toThrow(/https/);
  await expect(client.fetchExternal({ ...request, url: "http://other.invalid" })).rejects.toThrow(
    /https/,
  );
  expect(send).toHaveBeenCalledTimes(3);
});

test("a failed proxy request never falls back to a direct connection", async () => {
  const failure = new Error("Proxy unavailable");
  const send = mockFetch().mockRejectedValueOnce(failure);
  const client = createAgentOutbound({ ...env, WARP_NAMESPACES: request.namespace });
  await expect(client.fetchExternal(request)).rejects.toBe(failure);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ proxy: warp });
});

test("direct requests carrying custom API keys cannot automatically follow redirects", async () => {
  const send = mockFetch(new Response("ok"));
  await createAgentOutbound(env).fetchExternal({
    ...request,
    headers: { "Trakt-Api-Key": "secret" },
  });
  expect(send.mock.calls[0]?.[1]).toMatchObject({ proxy: false, redirect: "error" });
});

test.each(["https://host.docker.internal", "http://172.18.0.2:3425", "http://[::1]:3425"])(
  "web tools send the gateway key directly to %s with redirects disabled",
  async (origin) => {
    const send = mockFetch(
      Response.json({ result: { content: [{ type: "text", text: "found" }] } }),
    );
    const client = createAgentOutbound({
      ...env,
      MAGPIE_BASE_URL: origin,
      WARP_NAMESPACES: "magpie",
    });
    await expect(client.callWebTool!("web_fetch", { url: request.url })).resolves.toBe("found");
    expect(send.mock.calls[0]).toMatchObject([
      `${origin}/mcp/magpie/web-search`,
      { proxy: false, redirect: "error", method: "POST" },
    ]);
    expect(new Headers(send.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer test-key",
    );
  },
);

test.each([
  [undefined, "group/auto"],
  [" group/custom ", "group/custom"],
])("model requests use the direct gateway and model setting %s", async (AI_MODEL, model) => {
  const send = mockFetch(
    new Response(
      'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n',
      {
        headers: { "content-type": "text/event-stream" },
      },
    ),
  );
  const client = createAgentOutbound({ ...env, AI_MODEL, WARP_NAMESPACES: "magpie" });
  await client.invokeModel({ messages: [{ role: "user", content: "hi" }] });
  expect(send.mock.calls[0]).toMatchObject([
    "http://magpie:3425/v1/responses",
    { proxy: false, redirect: "error", method: "POST" },
  ]);
  const body = send.mock.calls[0]![1]?.body;
  expect.assert(typeof body === "string");
  expect(JSON.parse(body)).toMatchObject({ model });
  expect(new Headers(send.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer test-key");
});

test("replicas send selected HTTPS requests and redirects via the private HK relay", async () => {
  const send = mockFetch(
    Response.redirect("https://www.bilibili.com/next"),
    new Response("ok"),
    new Response("warp"),
    new Response("direct"),
  );
  const client = createAgentOutbound({
    ...env,
    HK_EGRESS_URL: "http://100.100.10.1:19000/",
    HK_NAMESPACES: "bilibili, youku",
    WARP_NAMESPACES: "douban",
  });
  await client.fetchExternal({ ...request, headers: { "x-hk-service": "magpie" } });
  await client.fetchExternal({ ...request, namespace: "douban" });
  await client.fetchExternal({ ...request, namespace: "iqiyi" });
  expect(send.mock.calls[0]).toMatchObject([
    "http://100.100.10.1:19000/season?name=a%2Fb&n=2",
    { proxy: false, redirect: "manual" },
  ]);
  expect(send.mock.calls[1]).toMatchObject([
    "http://100.100.10.1:19000/next",
    { proxy: false, redirect: "manual" },
  ]);
  for (const [i, host] of ["api.bilibili.com", "www.bilibili.com"].entries()) {
    const headers = new Headers(send.mock.calls[i]![1]?.headers);
    expect(headers.get("x-egress-host")).toBe(host);
    expect(headers.has("x-hk-service")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
  }
  expect(send.mock.calls[2]).toMatchObject([request.url, { proxy: warp }]);
  expect(send.mock.calls[3]).toMatchObject([request.url, { proxy: false }]);
});

test("an HK route needs a private origin and cannot also select WARP", () => {
  const config = { ...env, HK_NAMESPACES: "youku" };
  expect(() => createAgentOutbound(config)).toThrow(/HK_EGRESS_URL/);
  expect(() =>
    createAgentOutbound({ ...config, HK_EGRESS_URL: "https://public.example.org" }),
  ).toThrow(/HK_EGRESS_URL/);
  expect(() =>
    createAgentOutbound({ ...config, HK_EGRESS_URL: "http://relay", WARP_NAMESPACES: "youku" }),
  ).toThrow(/youku/);
});
