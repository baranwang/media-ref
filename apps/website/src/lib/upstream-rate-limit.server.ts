import { AsyncLocalStorage } from "node:async_hooks";

// The API limits public reads per visitor IP, also through the service binding (the website
// forwards the visitor's IP). A visitor past that limit, often a crawler walking many pages, gets
// a ResourceExhausted error from the API. The framework turns an error it did not catch in a
// loader or server function into HTTP 500, which tells the visitor nothing and raises a server
// error alert. This scope remembers that an API read of this request was rate limited, so the 5xx
// can be answered as the 429 it is, with the API's Retry-After.

/** Retry-After when the API's 429 carries none; the API's own default. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

interface RequestScope {
  retryAfterSeconds?: number;
}

const scope = new AsyncLocalStorage<RequestScope>();

/** Records an API response for the current request: a 429 marks the request as rate limited. */
export function noteApiResponse(response: Response): void {
  if (response.status !== 429) return;
  const state = scope.getStore();
  if (!state) return;
  const header = Number(response.headers.get("retry-after"));
  const seconds =
    Number.isFinite(header) && header > 0 ? Math.ceil(header) : DEFAULT_RETRY_AFTER_SECONDS;
  state.retryAfterSeconds = Math.max(state.retryAfterSeconds ?? 0, seconds);
}

/**
 * Runs one request's render. When it failed with a 5xx after an API read of the request was rate
 * limited, the response is sent as 429 with Retry-After instead; its body is kept.
 */
export async function answerRateLimitedAs429(render: () => Promise<Response>): Promise<Response> {
  const state: RequestScope = {};
  const response = await scope.run(state, render);
  if (response.status < 500 || state.retryAfterSeconds === undefined) return response;
  const headers = new Headers(response.headers);
  headers.set("retry-after", String(state.retryAfterSeconds));
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: 429, statusText: "Too Many Requests", headers });
}
