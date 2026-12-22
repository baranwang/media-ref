import { expect, test } from "vite-plus/test";
import {
  answerUpstreamStatus,
  noteApiResponse,
  noteCatalogUnavailable,
} from "../src/lib/upstream-status.server.ts";

const apiResponse = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers });
const failedRender = () => new Response("<html>error</html>", { status: 500 });

test("a render that failed after a rate-limited API read is answered as 429", async () => {
  const response = await answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(200));
    noteApiResponse(apiResponse(429, { "retry-after": "30" }));
    return failedRender();
  });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("30");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("<html>error</html>");
});

test("uses the longest Retry-After, and 60 seconds when the API sent none", async () => {
  const longest = await answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(429, { "retry-after": "12" }));
    noteApiResponse(apiResponse(429, { "retry-after": "45" }));
    return failedRender();
  });
  expect(longest.headers.get("retry-after")).toBe("45");

  const missing = await answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(429));
    return failedRender();
  });
  expect(missing.headers.get("retry-after")).toBe("60");
});

test("keeps a 5xx with no rate-limited API read, and a page that rendered despite one", async () => {
  const failed = await answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(503));
    return failedRender();
  });
  expect(failed.status).toBe(500);

  const rendered = await answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(429));
    return new Response("<html>page</html>", { status: 200 });
  });
  expect(rendered.status).toBe(200);
  expect(rendered.headers.has("retry-after")).toBe(false);
});

test("a render that failed because the catalog is unavailable is answered as 503", async () => {
  const response = await answerUpstreamStatus(async () => {
    noteCatalogUnavailable(new Headers({ "retry-after": "7" }));
    return failedRender();
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("7");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("<html>error</html>");

  const timedOut = await answerUpstreamStatus(async () => {
    noteCatalogUnavailable(new Headers());
    return failedRender();
  });
  expect(timedOut.headers.get("retry-after")).toBe("60");
});

test("a rate limit in one request does not leak into a concurrent one", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const limited = answerUpstreamStatus(async () => {
    noteApiResponse(apiResponse(429));
    await gate;
    return failedRender();
  });
  const other = answerUpstreamStatus(async () => {
    await Promise.resolve();
    return failedRender();
  });
  release();
  expect((await limited).status).toBe(429);
  expect((await other).status).toBe(500);
});

test("an API response outside any request scope is ignored", () => {
  expect(() => noteApiResponse(apiResponse(429))).not.toThrow();
});
