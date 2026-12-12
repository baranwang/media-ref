import { env, waitUntil } from "cloudflare:workers";
import handler from "@tanstack/react-start/server-entry";
import { answerRateLimitedAs429 } from "./lib/upstream-rate-limit.server";

// Server rendering never reads the visitor's cookies (the session is checked in the browser), so a
// page's HTML is the same for everyone and is served from the data center the visitor reached,
// without the trip to the API's region. The browser still refetches data older than the query
// staleTime after hydration, so a stale copy only delays fresh data, never hides it.

/** Cached HTML younger than this is served as is; older is served once more while it re-renders. */
const FRESH_MS = 60_000;
/** How long a copy stays usable as the stale answer for a page nobody visited for a while. */
const KEEP_SECONDS = 86_400;
const CACHED_AT = "x-edge-cached-at";
const STATUS = "x-edge-cache";

type Render = (request: Request) => Promise<Response>;

/** Rendered pages the route did not opt out of caching (oauth consent sends `no-store`). */
function isCacheable(response: Response): boolean {
  return (
    response.status === 200 &&
    (response.headers.get("content-type") ?? "").startsWith("text/html") &&
    !response.headers.has("cache-control") &&
    !response.headers.has("set-cookie")
  );
}

function wantsHtml(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  // Agents asking for Markdown are redirected to the `.md` of a docs page by start.ts.
  return request.method === "GET" && accept.includes("text/html") && !accept.includes("markdown");
}

async function store(cache: Cache, key: Request, response: Response): Promise<void> {
  const copy = new Response(response.body, response);
  copy.headers.set("cache-control", `public, max-age=${KEEP_SECONDS}`);
  copy.headers.set(CACHED_AT, String(Date.now()));
  try {
    await cache.put(key, copy);
  } catch (error) {
    console.warn("edge_cache_put_failed", key.url, error);
  }
}

async function renderAndStore(cache: Cache, key: Request, request: Request, render: Render) {
  const response = await render(request);
  if (isCacheable(response)) {
    await store(cache, key, response);
    return;
  }
  await response.body?.cancel();
  // The page moved (merged media's 301), is gone (404) or opted out: drop the copy. A 5xx or a
  // rate-limited render (429) is transient, so the stale copy stays the better answer.
  if (response.status < 500 && response.status !== 429) await cache.delete(key);
}

export async function edgeCached(
  request: Request,
  render: Render,
  cache: Cache,
  version: string,
): Promise<Response> {
  if (!wantsHtml(request)) return render(request);
  const url = new URL(request.url);
  // Keyed on the deployed version: HTML from an older deploy names asset files that are gone.
  const key = new Request(
    `https://edge-html.mediaref.internal/${version}/${url.host}${url.pathname}${url.search}`,
  );

  const hit = await cache.match(key);
  if (hit) {
    const fresh = Date.now() - Number(hit.headers.get(CACHED_AT)) < FRESH_MS;
    // shortcut: concurrent stale hits each re-render once; add a cooldown write if traffic makes that costly.
    if (!fresh) waitUntil(renderAndStore(cache, key, request, render));
    const response = new Response(hit.body, hit);
    response.headers.delete("cache-control");
    response.headers.delete(CACHED_AT);
    response.headers.set(STATUS, fresh ? "HIT" : "STALE");
    return response;
  }

  const response = await render(request);
  if (!isCacheable(response)) return response;
  waitUntil(store(cache, key, response.clone()));
  const miss = new Response(response.body, response);
  miss.headers.set(STATUS, "MISS");
  return miss;
}

export default {
  fetch(request: Request): Promise<Response> {
    const render: Render = (r) => answerRateLimitedAs429(async () => handler.fetch(r));
    // Dev serves edited code at once, so nothing is cached there.
    if (import.meta.env.DEV) return render(request);
    // The DOM lib types `caches` without the Workers-only `default` cache.
    const cache = (caches as unknown as { default: Cache }).default;
    return edgeCached(request, render, cache, env.CF_VERSION_METADATA.id);
  },
};
