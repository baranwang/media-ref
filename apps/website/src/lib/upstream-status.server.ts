import { AsyncLocalStorage } from "node:async_hooks";

// The framework turns an error it did not catch in a loader or server function into HTTP 500, which
// tells the visitor nothing. Two failures of an API read are not faults of this site and have a
// status of their own, so this scope remembers them for the request:
//
// - Rate limited (429). The API limits public reads per visitor IP, also through the service
//   binding (the website forwards the visitor's IP). A visitor past that limit, often a crawler
//   walking many pages, gets a ResourceExhausted error from the API.
// - Catalog unavailable (503). A page known only by its catalog key has nothing to show while the
//   catalog site behind it times out or fails.
//
// Both are answered with Retry-After.

/** Retry-After when the API's answer carries none; the API's own default for rate limits. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

interface RequestScope {
  /** Retry-After of the rate-limited reads. */
  rateLimited?: number;
  /** Retry-After of the catalog failure the page could not do without. */
  catalogUnavailable?: number;
}

const scope = new AsyncLocalStorage<RequestScope>();

function retryAfterSeconds(headers: Headers): number {
  const header = Number(headers.get("retry-after"));
  return Number.isFinite(header) && header > 0 ? Math.ceil(header) : DEFAULT_RETRY_AFTER_SECONDS;
}

/** Records an API response for the current request: a 429 marks the request as rate limited. */
export function noteApiResponse(response: Response): void {
  if (response.status !== 429) return;
  const state = scope.getStore();
  if (!state) return;
  state.rateLimited = Math.max(state.rateLimited ?? 0, retryAfterSeconds(response.headers));
}

/**
 * Records that the current request fails because a catalog site is unavailable. Called only where
 * that error is passed on: a page that renders without the catalog data must not turn an unrelated
 * failure into a 503. `headers` are those of the API's answer.
 */
export function noteCatalogUnavailable(headers: Headers): void {
  const state = scope.getStore();
  if (state) state.catalogUnavailable = retryAfterSeconds(headers);
}

/**
 * Runs one request's render. When it failed with a 5xx after a failure noted above, the response is
 * sent as 429 or 503 with Retry-After instead; its body is kept.
 */
export async function answerUpstreamStatus(render: () => Promise<Response>): Promise<Response> {
  const state: RequestScope = {};
  const response = await scope.run(state, render);
  if (response.status < 500) return response;
  const answer =
    state.rateLimited !== undefined
      ? { status: 429, statusText: "Too Many Requests", retryAfter: state.rateLimited }
      : state.catalogUnavailable !== undefined
        ? { status: 503, statusText: "Service Unavailable", retryAfter: state.catalogUnavailable }
        : null;
  if (!answer) return response;
  const headers = new Headers(response.headers);
  headers.set("retry-after", String(answer.retryAfter));
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}
