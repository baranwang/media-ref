import { createFileRoute } from "@tanstack/react-router";

// Douban's image CDN answers 418 unless the request carries a Douban referer, so browsers on
// mediaref.org cannot load posters directly. This proxies doubanio.com images only.

const ALLOWED_HOST = /(^|\.)doubanio\.com$/i;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ONE_DAY = 86_400;
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAY_MS = 250;
const FETCH_TIMEOUT_MS = 10_000;

function isAllowedTarget(target: URL) {
  return target.protocol === "https:" && ALLOWED_HOST.test(target.hostname);
}

// Douban failing (or refusing) one image is not our outage: answer a short-cached 404 so
// Cloudflare Issues does not count it as a 5xx, and log the upstream detail for diagnosis.
function unavailable(target: URL, detail: string) {
  console.warn(`douban image unavailable: ${detail} for ${target.host}${target.pathname}`);
  return new Response("image unavailable", {
    status: 404,
    headers: { "cache-control": "public, max-age=60" },
  });
}

// Responses that break the proxy's safety rules are refused, distinct from upstream failures.
function refused(target: URL, reason: string) {
  console.warn(`douban image refused: ${reason} for ${target.host}${target.pathname}`);
  return new Response(reason, { status: 403 });
}

async function fetchUpstream(target: URL): Promise<Response | Error> {
  for (let attempt = 0; ; attempt++) {
    let result: Response | Error;
    // Time out waiting for headers only: aborting later would break a 200 already streaming out.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("upstream timed out", "TimeoutError")),
      FETCH_TIMEOUT_MS,
    );
    try {
      result = await fetch(target.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          referer: "https://movie.douban.com/",
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
          accept: "image/avif,image/webp,image/*,*/*;q=0.8",
        },
      });
    } catch (error) {
      result = error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
    }
    const transient = result instanceof Error || TRANSIENT_STATUSES.has(result.status);
    if (!transient || attempt >= 1) {
      return result;
    }
    if (result instanceof Response) {
      await result.body?.cancel();
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

export const Route = createFileRoute("/img/douban")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const raw = new URL(request.url).searchParams.get("u");
        let target = URL.parse(raw ?? "");
        if (!target) {
          return new Response("bad image url", { status: 400 });
        }
        if (!isAllowedTarget(target)) {
          return new Response("host not allowed", { status: 400 });
        }
        // Earlier cache entries predate the response checks and security headers.
        const cache = await caches.open("douban-img-v2");
        const cacheKey = new Request(target.toString());
        const hit = await cache.match(cacheKey);
        if (hit) {
          return hit;
        }
        let upstream: Response;
        for (let redirects = 0; ; redirects++) {
          const result = await fetchUpstream(target);
          if (result instanceof Error) {
            return unavailable(target, `fetch failed (${result.name})`);
          }
          upstream = result;
          if (!REDIRECT_STATUSES.has(upstream.status)) {
            break;
          }
          await upstream.body?.cancel();
          const location = upstream.headers.get("location");
          const next: URL | null = location ? URL.parse(location, target) : null;
          if (redirects >= MAX_REDIRECTS) {
            return refused(target, "too many redirects");
          }
          if (!next || !isAllowedTarget(next)) {
            return refused(target, "redirect not allowed");
          }
          target = next;
        }
        const contentType = upstream.headers
          .get("content-type")
          ?.split(";", 1)[0]
          .trim()
          .toLowerCase();
        if (!upstream.ok) {
          await upstream.body?.cancel();
          return unavailable(target, `upstream ${upstream.status}`);
        }
        if (!contentType || !IMAGE_TYPES.has(contentType)) {
          await upstream.body?.cancel();
          return refused(target, `unsupported type ${contentType ?? "(none)"}`);
        }
        if (Number(upstream.headers.get("content-length")) > MAX_IMAGE_BYTES) {
          await upstream.body?.cancel();
          return refused(target, "image too large");
        }
        const response = new Response(upstream.body, {
          headers: {
            "content-type": contentType,
            "cache-control": `public, max-age=${ONE_DAY}, immutable`,
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
          },
        });
        // Imported lazily so `cloudflare:workers` never reaches the browser bundle.
        const { waitUntil } = await import("cloudflare:workers");
        waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      },
    },
  },
});
