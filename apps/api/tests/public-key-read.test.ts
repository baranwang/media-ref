import { proto } from "@media-ref/client";
import { createFakeOutboundClient, listDemands } from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createApiApp } from "../src/lib.ts";
import {
  createRpcClients,
  expectRpcError,
  mediaRef,
  stoppedClock,
  TEST_BASE_URL,
} from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-public-key-read-secret-3c1d-7e2a-9b44-0f6e-5a8d-77ce12ab90ef";
const PUBLIC_KEY = "mref_pub_test_0123456789abcdef";

describe("shared public API key (mobile app)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function setup(bgTasks: Promise<unknown>[] = []) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const app = createApiApp({
      onBackgroundTask: (task) => {
        bgTasks.push(task);
      },
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound: createFakeOutboundClient(),
      // Stopped clock: both requests of a client land in the same read-limit window.
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        readIpLimit: 1,
        publicApiKey: PUBLIC_KEY,
        now: stoppedClock(),
      },
    });
    return Object.assign(app, { testDb });
  }

  const client = (app: Awaited<ReturnType<typeof setup>>, ip: string, key = PUBLIC_KEY) =>
    createRpcClients(app, { headers: { "x-api-key": key, "cf-connecting-ip": ip } });

  test("reads need no stored key and are rate-limited by client IP", async () => {
    const app = await setup();

    const phoneA = client(app, "203.0.113.7");
    // Unknown media: the key passes, so the read reaches the lookup.
    const notFound = await expectRpcError(phoneA.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(notFound.code).toBe("MEDIA_NOT_FOUND");

    // readIpLimit is 1 per period: the same phone is now limited...
    const limited = await expectRpcError(phoneA.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(limited.code).toBe("RATE_LIMITED");

    // ...while another phone sharing the same key is not.
    const phoneB = client(app, "198.51.100.9");
    const other = await expectRpcError(phoneB.media.getMedia({ ref: mediaRef("tmdb:tv:1") }));
    expect(other.code).toBe("MEDIA_NOT_FOUND");
  });

  test("any other unknown key is still rejected", async () => {
    const app = await setup();
    const err = await expectRpcError(
      client(app, "203.0.113.7", "mref_pub_wrong").media.getMedia({ ref: mediaRef("tmdb:tv:1") }),
    );
    expect(err.code).toBe("INVALID_API_KEY");
  });

  test("reads with the public key do not record demand", async () => {
    const bgTasks: Promise<unknown>[] = [];
    const app = await setup(bgTasks);
    const media = await app.testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "咒术回战",
        year: 2020,
        seasons: JSON.stringify([{ season: 1, episodeCount: 24, airYear: 2020 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await app.testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "tv:95479",
      })
      .execute();

    // Season 1 has no platform association: a key holder would create a demand here.
    await client(app, "203.0.113.7").media.getMedia({
      ref: mediaRef({ tmdb: { type: "tv", id: 95479 } }),
      season: 1,
      namespaceGroup: proto.NamespaceGroup.PLATFORM,
    });
    await Promise.all(bgTasks);

    expect(await listDemands(app.testDb.readDb, { mediaId: media.id })).toEqual([]);
  });

  test("the public key cannot write", async () => {
    const app = await setup();
    const err = await expectRpcError(
      client(app, "203.0.113.7").association.reportInvalidation({ associationId: "x" }),
    );
    expect(err.code).toBe("INVALID_API_KEY");
  });

  test("without a configured public key, an empty key header is not a free pass", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound: createFakeOutboundClient(),
      config: { baseUrl: TEST_BASE_URL, authSecret: TEST_AUTH_SECRET, publicApiKey: "  " },
    });
    const err = await expectRpcError(
      createRpcClients(app).media.getMedia({ ref: mediaRef("tmdb:tv:1") }),
    );
    expect(err.code).toBe("API_KEY_REQUIRED");
  });
});
