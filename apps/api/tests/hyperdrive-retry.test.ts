import { createFakeOutboundClient } from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import type { KyselyPlugin } from "kysely";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  HYPERDRIVE_SEVERED_MESSAGE,
  ORIGIN_CONNECTION_LOST_MESSAGE,
  retryOnceOnConnectionLost,
} from "../src/hyperdrive-retry.ts";
import { createApiApp } from "../src/lib.ts";
import {
  createRpcClients,
  expectRpcError,
  issueApiKeyRpc,
  mediaRef,
  signUpUser,
  TEST_BASE_URL,
} from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-hyperdrive-retry-secret-8d1e-4f2a-b7c3-5e9d-0a6f-21bc43de65f0";

const severed = () => new Error(`${HYPERDRIVE_SEVERED_MESSAGE}\nat origin`);

describe("retryOnceOnConnectionLost", () => {
  test("retries once when Hyperdrive severs the connection, then returns", async () => {
    const read = vi.fn().mockRejectedValueOnce(severed()).mockResolvedValueOnce("ok");
    await expect(retryOnceOnConnectionLost(read)).resolves.toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("retries once when the origin connection was lost, then returns", async () => {
    const lost = new Error(ORIGIN_CONNECTION_LOST_MESSAGE);
    const read = vi.fn().mockRejectedValueOnce(lost).mockResolvedValueOnce("ok");
    await expect(retryOnceOnConnectionLost(read)).resolves.toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("does not retry other errors", async () => {
    const other = new Error("Connection terminated unexpectedly");
    const read = vi.fn().mockRejectedValue(other);
    await expect(retryOnceOnConnectionLost(read)).rejects.toBe(other);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("does not retry a message that only contains the phrase", async () => {
    const read = vi.fn().mockRejectedValue(new Error(`wrapped: ${HYPERDRIVE_SEVERED_MESSAGE}`));
    await expect(retryOnceOnConnectionLost(read)).rejects.toThrow("wrapped");
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("rethrows when the retry is severed too", async () => {
    const second = severed();
    const read = vi.fn().mockRejectedValueOnce(severed()).mockRejectedValueOnce(second);
    await expect(retryOnceOnConnectionLost(read)).rejects.toBe(second);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

/** Fails the read pool's queries whose 1-based index (counted from `arm`) is in `failAt`. */
function createSeveringPlugin() {
  let failAt = new Set<number>();
  let seen = 0;
  let error: () => Error = severed;
  const plugin: KyselyPlugin = {
    transformQuery: (args) => args.node,
    transformResult: async (args) => {
      seen += 1;
      if (failAt.has(seen)) {
        throw error();
      }
      return args.result;
    },
  };
  return {
    plugin,
    arm(indices: number[], makeError: () => Error = severed) {
      failAt = new Set(indices);
      seen = 0;
      error = makeError;
    },
    get queries() {
      return seen;
    },
  };
}

describe("public media reads when Hyperdrive severs the origin connection", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function setup() {
    const testDb = await createTestDb();
    handles.push(testDb);
    const severing = createSeveringPlugin();
    const outbound = createFakeOutboundClient();
    const app = createApiApp({
      dbRead: testDb.readDb.withPlugin(severing.plugin),
      dbWrite: testDb.writeDb,
      outbound,
      config: { baseUrl: TEST_BASE_URL, authSecret: TEST_AUTH_SECRET },
    });
    const user = await signUpUser(app, outbound, {
      email: "hyperdrive-retry@example.com",
      password: "StrongPassword123!",
      name: "Reader",
      verify: true,
    });
    const key = await issueApiKeyRpc(app, user.cookie, { name: "Read", canSubmit: false });
    const rpc = createRpcClients(app, { apiKey: key.key });
    return { severing, rpc };
  }

  async function expectBatchMiss(rpc: ReturnType<typeof createRpcClients>) {
    const body = await rpc.media.batchGetMedia({ refs: [mediaRef("tmdb:tv:1")] });
    expect(body.results).toHaveLength(1);
    // Unknown media: a per-item error means both reads ran to the end.
    expect(body.results[0]?.outcome.case).toBe("error");
  }

  test("a severed key lookup is retried and the read completes", async () => {
    const { severing, rpc } = await setup();
    // Query 1 is the API key lookup; it fails once, and the retry is query 2.
    severing.arm([1]);
    const err = await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    // Unknown media: reaching MEDIA_NOT_FOUND means both reads ran to the end.
    expect(err.code).toBe("MEDIA_NOT_FOUND");
  });

  test("a read whose origin connection was lost is retried and completes", async () => {
    const { severing, rpc } = await setup();
    severing.arm([1], () => new Error(ORIGIN_CONNECTION_LOST_MESSAGE));
    const err = await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(err.code).toBe("MEDIA_NOT_FOUND");
  });

  test("a severed media lookup is retried and the read completes", async () => {
    const { severing, rpc } = await setup();
    // Measure how many queries one clean read takes, then fail the first media query.
    severing.arm([]);
    await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    const cleanQueries = severing.queries;
    expect(cleanQueries).toBeGreaterThan(1);

    severing.arm([2]);
    const err = await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(err.code).toBe("MEDIA_NOT_FOUND");
    // The media lookup runs some queries in parallel, so a sibling of the failed query may also
    // finish before the retry; either way the whole lookup ran again.
    expect(severing.queries).toBeGreaterThan(cleanQueries);
  });

  test("other errors are not retried and are still logged", async () => {
    const { severing, rpc } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    severing.arm([1], () => new Error("Connection terminated unexpectedly"));
    const err = await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(err.code).not.toBe("MEDIA_NOT_FOUND");
    expect(severing.queries).toBe(1);
    expect(log).toHaveBeenCalledWith(
      "RPC mediaref.v1.MediaService/GetMedia failed: Connection terminated unexpectedly",
    );
  });

  test("a second severed failure is thrown and logged", async () => {
    const { severing, rpc } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    severing.arm([1, 2]);
    const err = await expectRpcError(rpc.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(err.code).not.toBe("MEDIA_NOT_FOUND");
    expect(severing.queries).toBe(2);
    expect(log).toHaveBeenCalledWith(
      `RPC mediaref.v1.MediaService/GetMedia failed: ${HYPERDRIVE_SEVERED_MESSAGE}`,
    );
  });

  test("a BatchGetMedia key lookup whose origin connection was lost is retried and completes", async () => {
    const { severing, rpc } = await setup();
    severing.arm([1], () => new Error(ORIGIN_CONNECTION_LOST_MESSAGE));
    await expectBatchMiss(rpc);
  });

  test("a severed BatchGetMedia media lookup is retried and completes", async () => {
    const { severing, rpc } = await setup();
    severing.arm([]);
    await expectBatchMiss(rpc);
    const cleanQueries = severing.queries;
    expect(cleanQueries).toBeGreaterThan(1);

    severing.arm([2]);
    await expectBatchMiss(rpc);
    expect(severing.queries).toBeGreaterThan(cleanQueries);
  });

  test("other BatchGetMedia errors are not retried and are still logged", async () => {
    const { severing, rpc } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    severing.arm([1], () => new Error("Connection terminated unexpectedly"));
    await expectRpcError(rpc.media.batchGetMedia({ refs: [mediaRef("tmdb:tv:1")] }));
    expect(severing.queries).toBe(1);
    expect(log).toHaveBeenCalledWith(
      "RPC mediaref.v1.MediaService/BatchGetMedia failed: Connection terminated unexpectedly",
    );
  });

  test("a second BatchGetMedia origin-connection loss is thrown and logged", async () => {
    const { severing, rpc } = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    severing.arm([1, 2], () => new Error(ORIGIN_CONNECTION_LOST_MESSAGE));
    await expectRpcError(rpc.media.batchGetMedia({ refs: [mediaRef("tmdb:tv:1")] }));
    expect(severing.queries).toBe(2);
    expect(log).toHaveBeenCalledWith(
      `RPC mediaref.v1.MediaService/BatchGetMedia failed: ${ORIGIN_CONNECTION_LOST_MESSAGE}`,
    );
  });
});
