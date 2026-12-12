import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { waitUntil } from "cloudflare:workers";
import { edgeCached } from "../src/server.ts";

vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: vi.fn() }));
vi.mock("@tanstack/react-start/server-entry", () => ({ default: { fetch: vi.fn() } }));

/** Cache API stand-in keyed on URL, like `caches.default`. */
function memoryCache() {
  const entries = new Map<string, Response>();
  return {
    entries,
    match: vi.fn(async (key: Request) => entries.get(key.url)?.clone()),
    put: vi.fn(async (key: Request, response: Response) => {
      entries.set(key.url, new Response(await response.arrayBuffer(), response));
    }),
    delete: vi.fn(async (key: Request) => entries.delete(key.url)),
  } as unknown as Cache & { entries: Map<string, Response> };
}

const page = (body = "<html>page</html>", headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const visit = (path = "/", accept = "text/html,application/xhtml+xml") =>
  new Request(`https://mediaref.org${path}`, { headers: { accept } });

let pending: Promise<unknown>[] = [];
const settle = () => Promise.all(pending);

beforeEach(() => {
  pending = [];
  vi.mocked(waitUntil).mockImplementation((p) => void pending.push(p));
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

test("renders once, then serves the page from the cache without rendering", async () => {
  const cache = memoryCache();
  const render = vi.fn(async () => page());

  const first = await edgeCached(visit(), render, cache, "v1");
  expect(first.headers.get("x-edge-cache")).toBe("MISS");
  expect(await first.text()).toBe("<html>page</html>");
  await settle();

  const second = await edgeCached(visit(), render, cache, "v1");
  expect(second.headers.get("x-edge-cache")).toBe("HIT");
  expect(await second.text()).toBe("<html>page</html>");
  // The browser must not keep the copy: only the edge caches it.
  expect(second.headers.has("cache-control")).toBe(false);
  expect(render).toHaveBeenCalledOnce();
});

test("serves a stale copy and re-renders it in the background", async () => {
  vi.useFakeTimers();
  const cache = memoryCache();
  const render = vi.fn(async () => page("old"));
  await edgeCached(visit(), render, cache, "v1");
  await settle();

  vi.advanceTimersByTime(61_000);
  render.mockImplementation(async () => page("new"));
  const stale = await edgeCached(visit(), render, cache, "v1");
  expect(stale.headers.get("x-edge-cache")).toBe("STALE");
  expect(await stale.text()).toBe("old");
  await settle();

  const fresh = await edgeCached(visit(), render, cache, "v1");
  expect(fresh.headers.get("x-edge-cache")).toBe("HIT");
  expect(await fresh.text()).toBe("new");
});

test.each([
  ["drops", "a merged media's 301", 301, 0],
  ["drops", "a page that is now gone", 404, 0],
  ["keeps", "a transient 5xx", 503, 1],
  ["keeps", "a rate-limited render", 429, 1],
])("%s the stale copy when revalidation returns %s", async (_, __, status, left) => {
  vi.useFakeTimers();
  const cache = memoryCache();
  await edgeCached(visit("/media/old"), async () => page("old"), cache, "v1");
  await settle();

  vi.advanceTimersByTime(61_000);
  await edgeCached(visit("/media/old"), async () => new Response(null, { status }), cache, "v1");
  await settle();
  expect(cache.entries.size).toBe(left);
});

test("a new deploy never serves HTML cached by the previous one", async () => {
  const cache = memoryCache();
  await edgeCached(visit(), async () => page("v1"), cache, "v1");
  await settle();
  const response = await edgeCached(visit(), async () => page("v2"), cache, "v2");
  expect(await response.text()).toBe("v2");
});

test.each([
  ["a 404", page("missing"), 404],
  ["a route that sets cache-control", page("consent", { "cache-control": "no-store" }), 200],
  ["a response setting a cookie", page("x", { "set-cookie": "a=b" }), 200],
  [
    "a non-HTML response",
    new Response("{}", { headers: { "content-type": "application/json" } }),
    200,
  ],
])("does not cache %s", async (_, response, status) => {
  const cache = memoryCache();
  const sent = new Response(response.body, { status, headers: response.headers });
  await edgeCached(visit(), async () => sent, cache, "v1");
  await settle();
  expect(cache.entries.size).toBe(0);
});

test.each([
  ["a server function call", visit("/_serverFn/x", "application/json")],
  ["an agent asking for Markdown", visit("/docs/overview", "text/markdown, text/html;q=0.5")],
  [
    "a POST",
    new Request("https://mediaref.org/", { method: "POST", headers: { accept: "text/html" } }),
  ],
])("passes %s straight through", async (_, request) => {
  const cache = memoryCache();
  const render = vi.fn(async () => page());
  await edgeCached(request, render, cache, "v1");
  await settle();
  expect(cache.entries.size).toBe(0);
  expect(render).toHaveBeenCalledOnce();
});
