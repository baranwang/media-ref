import { proto } from "@media-ref/client";
import {
  createFakeOutboundClient,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type FakeOutboundHandlers,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { Code } from "@connectrpc/connect";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { INTERNAL_VISITOR_IP_HEADER } from "../src/app.ts";
import {
  createApiApp,
  createWorkersBrowseCache,
  type BrowseKvStore,
  type BrowseL1Cache,
} from "../src/lib.ts";
import { createRpcClients, expectRpcError, TEST_BASE_URL } from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-browse-secret-4d1a-8c2e-77f0-91bb-3e5d6c7a8b9c0d1e2f3a";

function json(url: string, body: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    url,
    body: JSON.stringify(body),
  };
}

/** Fake TMDB: trending returns 95479 (in the library) and 1399 (not), detail/search by id. */
function tmdbStub(req: ExternalHttpRequest): ExternalHttpResponse {
  if (req.url.includes("/trending/")) {
    return json(req.url, {
      results: [
        { id: 95479, media_type: "tv", name: "咒术回战", poster_path: "/jjk.jpg", genre_ids: [16] },
        {
          id: 1399,
          media_type: "tv",
          name: "权力的游戏",
          poster_path: "/got.jpg",
          genre_ids: [18],
        },
      ],
    });
  }
  if (req.url.includes("/search/multi")) {
    return json(req.url, {
      results: [
        { id: 95479, media_type: "tv", name: "咒术回战", poster_path: "/jjk.jpg" },
        { id: 777, media_type: "movie", title: "咒术回战 0", poster_path: "/zero.jpg" },
      ],
    });
  }
  if (req.url.includes("/tv/95479")) {
    return json(req.url, {
      id: 95479,
      name: "咒术回战",
      poster_path: "/jjk.jpg",
      genres: [{ id: 16, name: "动画" }],
    });
  }
  if (req.url.includes("/tv/1399")) {
    return json(req.url, { id: 1399, name: "权力的游戏", poster_path: "/got.jpg", genres: [] });
  }
  return json(req.url, { status_code: 34 }, 404);
}

describe("BrowseService", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function setup(fetchExternal: FakeOutboundHandlers["fetchExternal"] = tmdbStub) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "咒术回战",
        original_title: "呪術廻戦",
        year: 2020,
        seasons: JSON.stringify([{ season: 1, episodeCount: 24, airYear: 2020 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const variant = await testDb.writeDb
      .insertInto("variants")
      .values({ media_id: media.id, platform: "bilibili", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values([
        {
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:95479",
        },
        {
          status: "confirmed",
          media_id: media.id,
          namespace: "bilibili",
          native_id: "ss38221",
          variant_id: variant.id,
        },
      ])
      .execute();
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound: createFakeOutboundClient({ fetchExternal }),
      config: { baseUrl: TEST_BASE_URL, authSecret: TEST_AUTH_SECRET },
    });
    const rpc = createRpcClients((req) => app.fetchInternal(req), {
      headers: { [INTERNAL_VISITOR_IP_HEADER]: "203.0.113.1" },
    });
    return { testDb, app, rpc, mediaId: media.id };
  }

  test("ListTrending marks titles already in MediaRef with their platforms", async () => {
    const { rpc, mediaId } = await setup();
    const res = await rpc.browse.listTrending({ namespace: "tmdb", type: proto.BrowseType.TV });
    expect(res.items.map((c) => [c.key, c.mediaId, c.platforms])).toEqual([
      ["tmdb:tv:95479", mediaId, ["bilibili"]],
      ["tmdb:tv:1399", undefined, []],
    ]);
    expect(res.items[0]!.posterUrl).toBe("https://image.tmdb.org/t/p/w500/jjk.jpg");
  });

  test("ListTrending rejects an unknown site and needs a key on the public entry", async () => {
    const { app, rpc } = await setup();
    const bad = await expectRpcError(rpc.browse.listTrending({ namespace: "imdb" }));
    expect(bad.code).toBe("INVALID_QUERY");
    const publicErr = await expectRpcError(
      createRpcClients(app).browse.listTrending({ namespace: "tmdb" }),
    );
    expect(publicErr.code).toBe("API_KEY_REQUIRED");
  });

  test("GetCatalogDetail returns 404 for titles the catalog does not know", async () => {
    const { rpc, mediaId } = await setup();
    const found = await rpc.browse.getCatalogDetail({ key: "tmdb:tv:95479" });
    expect(found.detail?.card?.mediaId).toBe(mediaId);
    const missing = await expectRpcError(rpc.browse.getCatalogDetail({ key: "tmdb:tv:42" }));
    expect(missing.code).toBe("CATALOG_ENTRY_NOT_FOUND");
  });

  // #422: TMDB rate limiting must not turn a real catalog entry into a 404.
  test("GetCatalogDetail answers a temporary catalog failure as 503 with Retry-After, not 404", async () => {
    const { rpc, mediaId } = await setup((req) =>
      req.url.includes("/tv/1399") || req.url.includes("/tv/95479")
        ? {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "12" },
            url: req.url,
            body: "{}",
          }
        : tmdbStub(req),
    );
    const err = await expectRpcError(rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" }));
    expect(err.code).toBe("CATALOG_UPSTREAM_UNAVAILABLE");
    expect(err.connectError.code).toBe(Code.Unavailable);
    expect(err.retryAfterSeconds).toBe(12);
    // A library card still answers, only without the catalog poster.
    const res = await rpc.browse.search({ query: "https://www.bilibili.com/bangumi/play/ss38221" });
    expect(res.items.map((c) => [c.key, c.mediaId, c.posterUrl])).toEqual([
      ["tmdb:tv:95479", mediaId, undefined],
    ]);
  });

  test("Search by platform URL finds the library title", async () => {
    const { rpc, mediaId } = await setup();
    const res = await rpc.browse.search({ query: "https://www.bilibili.com/bangumi/play/ss38221" });
    expect(res.matchedAsLink).toBe(true);
    expect(res.items.map((c) => [c.key, c.mediaId])).toEqual([["tmdb:tv:95479", mediaId]]);
  });

  test("Search by title merges library hits with TMDB results without duplicates", async () => {
    const { rpc, mediaId } = await setup();
    const res = await rpc.browse.search({ query: "咒术" });
    expect(res.matchedAsLink).toBe(false);
    expect(res.items.map((c) => [c.key, c.mediaId ?? null])).toEqual([
      ["tmdb:tv:95479", mediaId],
      ["tmdb:movie:777", null],
    ]);
  });

  test("Search keeps library order when the second card returns first", async () => {
    let releaseFirst!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { rpc, testDb, mediaId } = await setup(async (req) => {
      if (req.url.includes("/tv/95479")) await secondStarted;
      if (req.url.includes("/tv/1399")) releaseFirst();
      return tmdbStub(req);
    });
    const older = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        title: "咒术前传",
        baseline: "tmdb",
        updated_at: new Date("2000-01-01"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: older.id,
        status: "confirmed",
        namespace: "tmdb",
        native_id: "tv:1399",
        is_external_id: true,
      })
      .execute();

    const res = await rpc.browse.search({ query: "咒术", limit: 2 });
    expect(res.items.map((card) => card.mediaId)).toEqual([mediaId, older.id]);
  });

  test("Search ranks the exact title first, then titles starting with the query", async () => {
    const { rpc, testDb, mediaId } = await setup();
    const newer = new Date(Date.now() + 60_000);
    const [contains, prefix] = await testDb.writeDb
      .insertInto("media")
      .values([
        { type: "movie", baseline: "tmdb", title: "剧场版 咒术回战", updated_at: newer },
        { type: "movie", baseline: "tmdb", title: "咒术回战 0", updated_at: newer },
      ])
      .returning("id")
      .execute();

    const res = await rpc.browse.search({ query: "咒术回战", limit: 3 });
    expect(res.items.map((card) => card.mediaId)).toEqual([mediaId, prefix!.id, contains!.id]);
  });

  test("Search answers without artwork when the catalog site is slow", async () => {
    const { rpc, mediaId } = await setup(async (req) => {
      if (req.url.includes("/tv/95479")) await new Promise((r) => setTimeout(r, 1500));
      return tmdbStub(req);
    });

    const startedAt = Date.now();
    const res = await rpc.browse.search({ query: "咒术" });
    expect(Date.now() - startedAt).toBeLessThan(1200);
    expect(res.items[0]?.mediaId).toBe(mediaId);
    expect(res.items[0]?.posterUrl).toBeUndefined();
  });

  test("Search accepts 200 characters and rejects longer queries", async () => {
    const { rpc } = await setup();
    const query = "🍿".repeat(200);
    await rpc.browse.search({ query });
    expect(await expectRpcError(rpc.browse.search({ query: `${query}x` }))).toMatchObject({
      status: 400,
      code: "INVALID_QUERY",
    });
  });

  test("ListDemands returns open platform demands, most wanted first, with cards", async () => {
    const { testDb, rpc, mediaId } = await setup();
    await testDb.writeDb
      .insertInto("demands")
      .values([
        { media_id: mediaId, season: 2, namespace_group: "platform", demand_count: 3 },
        { external_key: "tmdb:tv:1399", namespace_group: "platform", demand_count: 9 },
        { external_key: "tmdb:tv:1399", namespace_group: "catalog", demand_count: 50 },
      ])
      .execute();
    const res = await rpc.browse.listDemands({});
    expect(res.demands.map((d) => [d.card?.key, d.demandCount, d.season ?? null])).toEqual([
      ["tmdb:tv:1399", 9, null],
      ["tmdb:tv:95479", 3, 2],
    ]);
    expect(res.demands[1]!.card?.mediaId).toBe(mediaId);
  });

  test("listExplorationActivity shows running and finished jobs in plain words, never the caller", async () => {
    const { testDb, rpc, mediaId } = await setup();
    const now = Date.now();
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
    await testDb.writeDb
      .insertInto("user")
      .values({ id: "agent", name: "Agent", email: "agent@example.invalid", emailVerified: true })
      .execute();
    const cr = await testDb.writeDb
      .insertInto("change_requests")
      .values({
        submitter_user_id: "agent",
        submitter_type: "agent",
        media_id: mediaId,
        target_external_key: "tmdb:tv:95479",
        namespace: "bilibili",
        raw_native_id: "ss38221",
        native_id: "ss38221",
        status: "approved",
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const job = (minutesAgo: number, outcomes: unknown[]) => ({
      job_type: "exploration",
      status: "completed" as const,
      payload: JSON.stringify({ demandId: "d", mediaId, season: 1 }),
      result: JSON.stringify({ mediaId, platformOutcomes: outcomes }),
      leased_at: at(minutesAgo + 1),
      completed_at: at(minutesAgo),
    });
    await testDb.writeDb
      .insertInto("background_jobs")
      .values([
        job(5, [
          { namespace: "bilibili", status: "submitted", changeRequestId: cr.id },
          { namespace: "iqiyi", status: "not_found", reason: "Only user uploads, no series." },
          { namespace: "youku", status: "transient_error", reason: "AI Gateway (x) error: 502" },
        ]),
        job(30, [{ namespace: "tencent", status: "not_found", reason: "no_discovery_candidates" }]),
        job(40, [{ namespace: "mgtv", status: "already_confirmed" }]),
        {
          job_type: "exploration",
          status: "leased" as const,
          payload: JSON.stringify({ mediaId, season: 2, targetNamespaces: ["bilibili", "mgtv"] }),
          leased_at: at(1),
          lease_expires_at: at(-10),
        },
      ])
      .execute();

    const res = await rpc.browse.listExplorationActivity({ limit: 1 });
    expect(res.running.map((r) => [r.season, r.platforms.map((p) => p.status)])).toEqual([
      [2, ["searching", "searching"]],
    ]);
    expect(res.recent).toHaveLength(1);
    expect(res.recent[0]!.card?.mediaId).toBe(mediaId);
    expect(res.recent[0]!.platforms.map((p) => [p.namespace, p.status, p.reason ?? null])).toEqual([
      ["bilibili", "approved", null],
      ["iqiyi", "not_found", "Only user uploads, no series."],
      ["youku", "retry", "暂时出了问题，稍后再找"],
    ]);
    expect(res.last24h).toMatchObject({ explored: 3, found: 2, approved: 1, inReview: 0 });
    expect(JSON.stringify(res)).not.toContain('"d"');

    const next = await rpc.browse.listExplorationActivity({ before: res.nextBefore! });
    expect(next.running).toEqual([]);
    expect(next.last24h).toBeUndefined();
    expect(next.recent[0]!.platforms[0]).toMatchObject({
      namespace: "tencent",
      reason: "各个来源都没有这部作品",
    });

    const notFound = await rpc.browse.listExplorationActivity({
      filter: proto.ExplorationFilter.NOT_FOUND,
    });
    expect(notFound.recent.map((r) => r.platforms[0]!.namespace)).toEqual(["tencent"]);
  });

  test("listExplorationActivity answers without artwork when the catalog site is slow", async () => {
    const slowDetail = async (req: ExternalHttpRequest) => {
      if (req.url.includes("/tv/95479")) await new Promise((r) => setTimeout(r, 1500));
      return tmdbStub(req);
    };
    const { testDb, rpc, mediaId } = await setup(slowDetail);
    await testDb.writeDb
      .insertInto("background_jobs")
      .values({
        job_type: "exploration",
        status: "completed",
        payload: JSON.stringify({ mediaId }),
        result: JSON.stringify({
          mediaId,
          platformOutcomes: [{ namespace: "iqiyi", status: "not_found" }],
        }),
        completed_at: new Date(),
      })
      .execute();

    const startedAt = Date.now();
    const res = await rpc.browse.listExplorationActivity({});
    expect(Date.now() - startedAt).toBeLessThan(1200);
    expect(res.recent[0]!.card?.mediaId).toBe(mediaId);
    expect(res.recent[0]!.card?.title).toBe("咒术回战");
    expect(res.recent[0]!.card?.posterUrl).toBeUndefined();
  });

  test("listExplorationActivity turns rejected outcomes whose platform is now confirmed into covered with live CR link", async () => {
    const { testDb, rpc } = await setup();
    const t0 = new Date("2026-11-27T08:00:00.000Z");
    const media = await testDb.writeDb
      .insertInto("media")
      .values({ type: "movie", baseline: "tmdb", title: "复仇者联盟", year: 2012 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "movie:24428",
      })
      .execute();

    const vIqiyi = await testDb.writeDb
      .insertInto("variants")
      .values({ media_id: media.id, platform: "iqiyi", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assocIqiyi = await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        media_id: media.id,
        namespace: "iqiyi",
        native_id: "200001001",
        variant_id: vIqiyi.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const submitterId = (
      await testDb.writeDb
        .insertInto("user")
        .values({
          id: "activity-u1",
          name: "Submitter",
          email: "activity-u1@example.com",
          emailVerified: true,
          role: "user",
          createdAt: t0,
          updatedAt: t0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const liveIqiyiCr = await testDb.writeDb
      .insertInto("change_requests")
      .values({
        submitter_user_id: submitterId,
        target_external_key: `tmdb:movie:24428`,
        media_id: media.id,
        namespace: "iqiyi",
        raw_native_id: "200001001",
        native_id: "200001001",
        status: "approved",
        applied_association_id: assocIqiyi.id,
        segments: JSON.stringify([]),
        reviewed_at: new Date(t0.getTime() - 10_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const rejectedIqiyiCr = await testDb.writeDb
      .insertInto("change_requests")
      .values({
        submitter_user_id: submitterId,
        target_external_key: media.id,
        media_id: media.id,
        namespace: "iqiyi",
        raw_native_id: "200001001",
        native_id: "200001001",
        status: "rejected",
        conflict_reason: "both_passed_evidence_gate",
        decision_reason: "无法自动通过：both_passed_evidence_gate",
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const approvedTencentCr = await testDb.writeDb
      .insertInto("change_requests")
      .values({
        submitter_user_id: submitterId,
        target_external_key: media.id,
        media_id: media.id,
        namespace: "tencent",
        raw_native_id: "mzc00200live00",
        native_id: "mzc00200live00",
        status: "approved",
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const genuinelyRejectedBiliCr = await testDb.writeDb
      .insertInto("change_requests")
      .values({
        submitter_user_id: submitterId,
        target_external_key: media.id,
        media_id: media.id,
        namespace: "bilibili",
        raw_native_id: "ss99999",
        native_id: "ss99999",
        status: "rejected",
        conflict_reason: "title_mismatch",
        decision_reason: "Private decision text from the authenticated change request",
        evidence: JSON.stringify({
          reviewAgent: {
            verdict: "reject",
            opinion: "Private reviewer note",
            reasons: [{ reason: "Non-public evidence detail" }],
          },
        }),
        segments: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await testDb.writeDb
      .insertInto("background_jobs")
      .values({
        job_type: "exploration",
        status: "completed",
        payload: JSON.stringify({ demandId: "d1", mediaId: media.id }),
        result: JSON.stringify({
          mediaId: media.id,
          platformOutcomes: [
            { namespace: "iqiyi", status: "submitted", changeRequestId: rejectedIqiyiCr.id },
            { namespace: "youku", status: "already_confirmed", reason: "already_confirmed" },
            { namespace: "tencent", status: "submitted", changeRequestId: approvedTencentCr.id },
            {
              namespace: "bilibili",
              status: "submitted",
              changeRequestId: genuinelyRejectedBiliCr.id,
            },
            { namespace: "mgtv", status: "not_found", reason: "no_matching_candidate" },
          ],
        }),
        leased_at: t0,
        completed_at: new Date(t0.getTime() + 1000),
      })
      .execute();

    const res = await rpc.browse.listExplorationActivity({ limit: 5 });
    const platforms = res.recent[0]!.platforms;
    expect(
      platforms.map((p: (typeof platforms)[number]) => ({
        namespace: p.namespace,
        status: p.status,
        reason: p.reason ?? null,
        changeRequestId: p.changeRequestId ?? null,
        liveChangeRequestId: p.liveChangeRequestId ?? null,
      })),
    ).toEqual([
      {
        namespace: "iqiyi",
        status: "covered",
        reason: "此前提交时库里已有收录，当前已在库中生效",
        changeRequestId: rejectedIqiyiCr.id,
        liveChangeRequestId: liveIqiyiCr.id,
      },
      {
        namespace: "youku",
        status: "covered",
        reason: "此前已在库中收录",
        changeRequestId: null,
        liveChangeRequestId: null,
      },
      {
        namespace: "tencent",
        status: "approved",
        reason: null,
        changeRequestId: approvedTencentCr.id,
        liveChangeRequestId: null,
      },
      {
        namespace: "bilibili",
        status: "rejected",
        reason: "平台片名和资料站对不上",
        changeRequestId: genuinelyRejectedBiliCr.id,
        liveChangeRequestId: null,
      },
      {
        namespace: "mgtv",
        status: "not_found",
        reason: "找到的合集都不是这部作品",
        changeRequestId: null,
        liveChangeRequestId: null,
      },
    ]);
  });
});

interface FakeClock {
  now: () => number;
  advanceMs: (ms: number) => void;
  advanceSeconds: (seconds: number) => void;
}

function createFakeClock(initialMs = Date.UTC(2026, 10, 28, 12, 0, 0)): FakeClock {
  let current = initialMs;
  return {
    now: () => current,
    advanceMs: (ms) => {
      current += ms;
    },
    advanceSeconds: (seconds) => {
      current += seconds * 1000;
    },
  };
}

interface MemoryL1Entry {
  body: string;
  contentType: string;
  expiresAt: number;
}

interface MemoryL1Cache extends BrowseL1Cache {
  matchCount: number;
  putCount: number;
  lastTtlSeconds: Map<string, number>;
}

function createMemoryL1Cache(clock: FakeClock): MemoryL1Cache {
  const entries = new Map<string, MemoryL1Entry>();
  const lastTtlSeconds = new Map<string, number>();
  const cache: MemoryL1Cache = {
    matchCount: 0,
    putCount: 0,
    lastTtlSeconds,
    async match(request: Request) {
      cache.matchCount += 1;
      const entry = entries.get(request.url);
      if (!entry) return undefined;
      if (clock.now() >= entry.expiresAt) {
        entries.delete(request.url);
        return undefined;
      }
      return new Response(entry.body, { headers: { "content-type": entry.contentType } });
    },
    async put(request: Request, response: Response) {
      cache.putCount += 1;
      const cc = response.headers.get("cache-control") ?? "";
      const match = cc.match(/max-age=(\d+)/i);
      const maxAge = match ? Number(match[1]) : 0;
      lastTtlSeconds.set(request.url, maxAge);
      const body = await response.text();
      entries.set(request.url, {
        body,
        contentType: response.headers.get("content-type") ?? "application/json",
        expiresAt: clock.now() + maxAge * 1000,
      });
    },
  };
  return cache;
}

interface MemoryKvStore extends BrowseKvStore {
  values: Map<string, string>;
  getCount: number;
  putCount: number;
  putOptions: Array<unknown>;
  deleteCount: number;
  /** Last-known-good detail copies (`detail-stale:*`), tallied apart from the counters above. */
  stale: { getCount: number; putCount: number; putOptions: Array<unknown> };
  delete(key: string): Promise<void>;
}

function createMemoryKvStore(): MemoryKvStore {
  const values = new Map<string, string>();
  const isStale = (key: string) => key.startsWith("detail-stale:");
  const store: MemoryKvStore = {
    values,
    getCount: 0,
    putCount: 0,
    putOptions: [],
    deleteCount: 0,
    stale: { getCount: 0, putCount: 0, putOptions: [] },
    async get(key: string) {
      if (isStale(key)) store.stale.getCount += 1;
      else store.getCount += 1;
      return values.get(key) ?? null;
    },
    async put(key: string, value: string, ...extraArgs: unknown[]) {
      const counters = isStale(key) ? store.stale : store;
      counters.putCount += 1;
      counters.putOptions.push(extraArgs[0]);
      values.set(key, value);
    },
    async delete(key: string) {
      store.deleteCount += 1;
      values.delete(key);
    },
  };
  return store;
}

describe("BrowseService layered trending cache (L1 + KV SWR)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function seedLibraryDb() {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "咒术回战",
        original_title: "呪術廻戦",
        year: 2020,
        seasons: JSON.stringify([{ season: 1, episodeCount: 24, airYear: 2020 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const variant = await testDb.writeDb
      .insertInto("variants")
      .values({ media_id: media.id, platform: "bilibili", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values([
        {
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:95479",
        },
        {
          status: "confirmed",
          media_id: media.id,
          namespace: "bilibili",
          native_id: "ss38221",
          variant_id: variant.id,
        },
      ])
      .execute();
    return { testDb, mediaId: media.id };
  }

  function createColoClient(input: {
    testDb: TestDbHandle;
    fetchExternal: FakeOutboundHandlers["fetchExternal"];
    l1?: BrowseL1Cache;
    kv?: BrowseKvStore;
    clock: FakeClock;
  }) {
    const backgroundTasks: Promise<unknown>[] = [];
    const backgroundErrors: unknown[] = [];
    const browseCache = createWorkersBrowseCache({
      l1: input.l1,
      kv: input.kv,
      now: input.clock.now,
    });
    const app = createApiApp({
      dbRead: input.testDb.readDb,
      dbWrite: input.testDb.writeDb,
      outbound: createFakeOutboundClient({ fetchExternal: input.fetchExternal }),
      browseCache,
      onBackgroundTask: (promise) => {
        backgroundTasks.push(promise);
      },
      onBackgroundTaskError: (error) => {
        backgroundErrors.push(error);
      },
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        catalog: { traktClientId: "test-trakt-client-id" },
      },
    });
    const rpc = createRpcClients((req) => app.fetchInternal(req), {
      headers: { [INTERNAL_VISITOR_IP_HEADER]: "203.0.113.1" },
    });
    return {
      rpc,
      backgroundTasks,
      backgroundErrors,
      async drainBackground() {
        while (backgroundTasks.length > 0) {
          const batch = backgroundTasks.splice(0, backgroundTasks.length);
          await Promise.all(batch);
        }
      },
    };
  }

  function traktAndTmdbStub(
    traktShows: Array<{ title: string; year: number; tmdb: number }>,
    counters: { trakt: number; tmdb: number },
  ): FakeOutboundHandlers["fetchExternal"] {
    return (req: ExternalHttpRequest) => {
      if (req.namespace === "trakt") {
        counters.trakt += 1;
        expect(req.headers?.["trakt-api-key"]).toBe("test-trakt-client-id");
        return json(
          req.url,
          traktShows.map((show) => ({
            watchers: 10,
            show: { title: show.title, year: show.year, ids: { tmdb: show.tmdb } },
          })),
        );
      }
      counters.tmdb += 1;
      return tmdbStub(req);
    };
  }

  test("shares a fresh trending shelf across colos via KV, backfills L1 with remaining TTL, and computes library state live", async () => {
    const { testDb, mediaId } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1A = createMemoryL1Cache(clock);
    const l1B = createMemoryL1Cache(clock);
    const l1C = createMemoryL1Cache(clock);

    const countersA = { trakt: 0, tmdb: 0 };
    const countersB = { trakt: 0, tmdb: 0 };
    const countersC = { trakt: 0, tmdb: 0 };
    const shows = [
      { title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 },
      { title: "Game of Thrones", year: 2011, tmdb: 1399 },
    ];

    const coloA = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub(shows, countersA),
      l1: l1A,
      kv,
      clock,
    });
    const coloB = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub(shows, countersB),
      l1: l1B,
      kv,
      clock,
    });
    const coloC = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub(shows, countersC),
      l1: l1C,
      kv,
      clock,
    });

    // Colo A cold-starts: fetches Trakt + TMDB, writes KV without physical expiration.
    const first = await coloA.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(first.items.map((c) => [c.key, c.title, c.mediaId ?? null, c.platforms])).toEqual([
      ["tmdb:tv:95479", "咒术回战", mediaId, ["bilibili"]],
      ["tmdb:tv:1399", "权力的游戏", null, []],
    ]);
    expect(countersA.trakt).toBe(1);
    expect(kv.putCount).toBe(1);
    expect(kv.putOptions).toEqual([undefined]);

    // Repeat on Colo A hits L1: zero extra KV reads, zero upstream calls.
    const kvReadsAfterColdStart = kv.getCount;
    const secondA = await coloA.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(secondA.items.map((c) => c.key)).toEqual(["tmdb:tv:95479", "tmdb:tv:1399"]);
    expect(kv.getCount).toBe(kvReadsAfterColdStart);
    expect(countersA.trakt).toBe(1);

    // Add a new confirmed platform in DB; cache hit must compute library platforms live.
    const iqiyiVariant = await testDb.writeDb
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "iqiyi", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        media_id: mediaId,
        namespace: "iqiyi",
        native_id: "a_19rrk123",
        variant_id: iqiyiVariant.id,
      })
      .execute();

    // Advance 20 minutes; Colo B misses its own L1, reads fresh KV, makes zero upstream calls,
    // sees the newly added DB platform, and backfills L1 for remaining 40 minutes (2400s).
    clock.advanceSeconds(20 * 60);
    const firstB = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(firstB.items[0]?.platforms.slice().sort()).toEqual(["bilibili", "iqiyi"]);
    expect(countersB.trakt).toBe(0);
    expect(countersB.tmdb).toBe(0);
    expect(kv.getCount).toBe(kvReadsAfterColdStart + 1);

    // At +39m59s from Colo B backfill (total 59m59s), Colo B still hits L1 (0 new KV reads).
    clock.advanceSeconds(40 * 60 - 1);
    const kvReadsBeforeBHit = kv.getCount;
    await coloB.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    expect(kv.getCount).toBe(kvReadsBeforeBHit);
    expect(countersB.trakt).toBe(0);

    // Colo C reads when only 1s of freshness remains: backfills L1 with minimum 60s TTL.
    await coloC.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    expect(countersC.trakt).toBe(0);
    const kvReadsAfterCBackfill = kv.getCount;

    // 59s later (past freshUntil, still within Colo C's 60s minimum L1 TTL), Colo C hits L1.
    clock.advanceSeconds(59);
    await coloC.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    expect(kv.getCount).toBe(kvReadsAfterCBackfill);
    expect(countersC.trakt).toBe(0);
  });

  test("serves stale shelf immediately at now === freshUntil, cools down L1 for 300s, and updates both layers on background refresh", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1A = createMemoryL1Cache(clock);
    const l1B = createMemoryL1Cache(clock);
    const l1C = createMemoryL1Cache(clock);

    const oldShows = [{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }];
    const newShows = [{ title: "Game of Thrones", year: 2011, tmdb: 1399 }];

    const countersA = { trakt: 0, tmdb: 0 };
    const coloA = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub(oldShows, countersA),
      l1: l1A,
      kv,
      clock,
    });

    // Seed KV at t = 0 (freshUntil = t + 3600s).
    const seeded = await coloA.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(seeded.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);

    // Advance to exact boundary now === freshUntil (soft-expired).
    clock.advanceSeconds(3600);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let traktCallsB = 0;
    const coloB = createColoClient({
      testDb,
      fetchExternal: async (req) => {
        if (req.namespace === "trakt") {
          traktCallsB += 1;
          await refreshGate;
          return json(
            req.url,
            newShows.map((show) => ({
              watchers: 20,
              show: { title: show.title, year: show.year, ids: { tmdb: show.tmdb } },
            })),
          );
        }
        return tmdbStub(req);
      },
      l1: l1B,
      kv,
      clock,
    });

    // RPC returns stale shelf immediately while upstream Promise stays pending.
    const staleRes = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(staleRes.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(coloB.backgroundTasks).toHaveLength(1);

    // Second sequential request within 300s cooldown hits L1 and does not re-trigger upstream.
    const kvReadsDuringCooldown = kv.getCount;
    clock.advanceSeconds(299);
    const cooldownRes = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(cooldownRes.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(kv.getCount).toBe(kvReadsDuringCooldown);
    expect(traktCallsB).toBe(1);

    // Advance 10s so refresh completion timestamp is clearly distinct, then release upstream.
    clock.advanceSeconds(10);
    releaseRefresh();
    await coloB.drainBackground();
    expect(coloB.backgroundErrors).toEqual([]);
    expect(kv.putCount).toBe(2);
    expect(kv.putOptions).toEqual([undefined, undefined]);

    // Subsequent request on Colo B immediately sees the refreshed shelf from L1.
    const kvReadsAfterRefresh = kv.getCount;
    const refreshedB = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(refreshedB.items.map((c) => c.key)).toEqual(["tmdb:tv:1399"]);
    expect(kv.getCount).toBe(kvReadsAfterRefresh);
    expect(traktCallsB).toBe(1);

    // Colo C sees the refreshed shelf from KV as still fresh 3599s after refresh completion.
    clock.advanceSeconds(3599);
    let traktCallsC = 0;
    const coloC = createColoClient({
      testDb,
      fetchExternal: (req) => {
        if (req.namespace === "trakt") traktCallsC += 1;
        return tmdbStub(req);
      },
      l1: l1C,
      kv,
      clock,
    });
    const freshC = await coloC.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(freshC.items.map((c) => c.key)).toEqual(["tmdb:tv:1399"]);
    expect(traktCallsC).toBe(0);
    expect(coloC.backgroundTasks).toHaveLength(0);
  });

  test("completes stale L1 cooldown write before starting background refresh so stale data cannot overwrite fresh data", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1A = createMemoryL1Cache(clock);
    const events: string[] = [];

    const coloA = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub([{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }], {
        trakt: 0,
        tmdb: 0,
      }),
      l1: l1A,
      kv,
      clock,
    });
    await coloA.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    clock.advanceSeconds(3600);

    const backingL1B = createMemoryL1Cache(clock);
    const instrumentedL1B: BrowseL1Cache = {
      match: (req) => backingL1B.match(req),
      async put(req, res) {
        const isTrending = req.url.includes("trending%3Atrakt%3Aall");
        if (isTrending) events.push("l1:put:start");
        await Promise.resolve();
        await backingL1B.put(req, res);
        if (isTrending) events.push("l1:put:end");
      },
    };

    const coloB = createColoClient({
      testDb,
      fetchExternal: (req) => {
        if (req.namespace === "trakt") {
          events.push("origin:trakt");
          return json(req.url, [
            { watchers: 30, show: { title: "Game of Thrones", year: 2011, ids: { tmdb: 1399 } } },
          ]);
        }
        return tmdbStub(req);
      },
      l1: instrumentedL1B,
      kv,
      clock,
    });

    await coloB.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    await coloB.drainBackground();

    // First L1 put (300s stale cooldown) must finish before origin refresh starts.
    expect(events.slice(0, 3)).toEqual(["l1:put:start", "l1:put:end", "origin:trakt"]);
    const after = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(after.items.map((c) => c.key)).toEqual(["tmdb:tv:1399"]);
  });

  test("stale-if-error preserves KV and L1 when background refresh gets 429, empty array, or thrown network error, then recovers after 300s cooldown", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1A = createMemoryL1Cache(clock);
    const l1B = createMemoryL1Cache(clock);

    const coloA = createColoClient({
      testDb,
      fetchExternal: traktAndTmdbStub([{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }], {
        trakt: 0,
        tmdb: 0,
      }),
      l1: l1A,
      kv,
      clock,
    });
    await coloA.rpc.browse.listTrending({ namespace: "trakt", type: proto.BrowseType.UNSPECIFIED });
    const rawBefore = kv.values.get("trending:trakt:all");
    expect(rawBefore).toBeDefined();

    // Expire freshness; first refresh receives HTTP 429.
    clock.advanceSeconds(3600);
    let mode: "429" | "empty" | "throw" | "ok" = "429";
    let traktCallsB = 0;
    const coloB = createColoClient({
      testDb,
      fetchExternal: (req) => {
        if (req.namespace === "trakt") {
          traktCallsB += 1;
          if (mode === "429") return json(req.url, { error: "rate_limited" }, 429);
          if (mode === "empty") return json(req.url, []);
          if (mode === "throw") throw new Error("network reset during SWR refresh");
          return json(req.url, [
            { watchers: 50, show: { title: "Game of Thrones", year: 2011, ids: { tmdb: 1399 } } },
          ]);
        }
        return tmdbStub(req);
      },
      l1: l1B,
      kv,
      clock,
    });

    const on429 = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(on429.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    await coloB.drainBackground();
    expect(kv.putCount).toBe(1);
    expect(kv.values.get("trending:trakt:all")).toBe(rawBefore);
    expect(traktCallsB).toBe(1);

    // Still inside 300s cooldown: L1 serves stale shelf (never replaced with []), no upstream call.
    const duringCooldown = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(duringCooldown.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(traktCallsB).toBe(1);

    // Advance past 300s cooldown; next refresh receives HTTP 200 with [].
    clock.advanceSeconds(300);
    mode = "empty";
    const onEmpty = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(onEmpty.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    await coloB.drainBackground();
    expect(kv.putCount).toBe(1);
    expect(kv.values.get("trending:trakt:all")).toBe(rawBefore);
    expect(traktCallsB).toBe(2);

    // L1 still serves stale shelf after empty refresh.
    const afterEmpty = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(afterEmpty.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(traktCallsB).toBe(2);

    // Advance past 300s cooldown; next refresh throws a network error from upstream.
    clock.advanceSeconds(300);
    mode = "throw";
    const onThrow = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(onThrow.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    await coloB.drainBackground();
    expect(coloB.backgroundErrors).toEqual([]);
    expect(kv.putCount).toBe(1);
    expect(kv.values.get("trending:trakt:all")).toBe(rawBefore);
    expect(traktCallsB).toBe(3);

    // L1 still serves stale shelf after thrown network error.
    const afterThrow = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(afterThrow.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(traktCallsB).toBe(3);

    // Advance past 300s cooldown again; upstream recovers with new shelf.
    clock.advanceSeconds(300);
    mode = "ok";
    const triggeringRecovery = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(triggeringRecovery.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    await coloB.drainBackground();
    expect(kv.putCount).toBe(2);

    const recovered = await coloB.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(recovered.items.map((c) => c.key)).toEqual(["tmdb:tv:1399"]);
  });

  test("safeLoad rejects malformed card arrays and thrown loader errors without overwriting valid stale KV or L1", async () => {
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1 = createMemoryL1Cache(clock);
    const cache = createWorkersBrowseCache({ l1, kv, now: clock.now });
    if (!cache) {
      throw new Error("expected workers browse cache");
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const validCard = {
        key: "tmdb:tv:95479",
        namespace: "trakt" as const,
        type: "tv" as const,
        isAnime: true,
        title: "咒术回战",
        originalTitle: "呪術廻戦",
        year: 2020,
        posterUrl: null,
      };
      const background: Promise<unknown>[] = [];
      const schedule = (work: () => Promise<unknown>) => {
        background.push(work());
      };

      // Seed valid shelf into L1 + KV.
      const seeded = await cache.getOrLoadTrending!(
        "trending:trakt:all",
        async () => [validCard],
        schedule,
      );
      expect(seeded).toEqual([validCard]);
      expect(kv.putCount).toBe(1);
      const rawBefore = kv.values.get("trending:trakt:all");

      // Advance past freshness; malformed card returned during SWR must not overwrite KV or L1.
      clock.advanceSeconds(3600);
      const staleOnInvalid = await cache.getOrLoadTrending!(
        "trending:trakt:all",
        async () => [{ key: "bad-card" } as never],
        schedule,
      );
      expect(staleOnInvalid).toEqual([validCard]);
      await Promise.all(background.splice(0));
      expect(kv.putCount).toBe(1);
      expect(kv.values.get("trending:trakt:all")).toBe(rawBefore);

      // L1 still holds the valid stale card during 300s cooldown.
      const cachedDuringCooldown = await cache.getOrLoadTrending!(
        "trending:trakt:all",
        async () => {
          throw new Error("should not call loader during cooldown");
        },
        schedule,
      );
      expect(cachedDuringCooldown).toEqual([validCard]);

      // Advance past 300s cooldown; direct loader rejection during SWR preserves KV and L1.
      clock.advanceSeconds(300);
      const staleOnThrow = await cache.getOrLoadTrending!(
        "trending:trakt:all",
        async () => {
          throw new Error("upstream socket hang up");
        },
        schedule,
      );
      expect(staleOnThrow).toEqual([validCard]);
      await Promise.all(background.splice(0));
      expect(kv.putCount).toBe(1);
      expect(kv.values.get("trending:trakt:all")).toBe(rawBefore);

      // Cold start receiving invalid cards writes nothing to KV and returns [].
      const coldInvalid = await cache.getOrLoadTrending!(
        "trending:douban:movie",
        async () => [{ key: "", namespace: "douban" } as never],
        schedule,
      );
      expect(coldInvalid).toEqual([]);
      expect(kv.values.has("trending:douban:movie")).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("cold start on 429 writes only a 60s L1 negative cache with zero KV writes and retries after 60s", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1 = createMemoryL1Cache(clock);

    let fail = true;
    let traktCalls = 0;
    const colo = createColoClient({
      testDb,
      fetchExternal: (req) => {
        if (req.namespace === "trakt") {
          traktCalls += 1;
          if (fail) return json(req.url, { error: "rate_limited" }, 429);
          return json(req.url, [
            { watchers: 10, show: { title: "Jujutsu Kaisen", year: 2020, ids: { tmdb: 95479 } } },
          ]);
        }
        return tmdbStub(req);
      },
      l1,
      kv,
      clock,
    });

    // Cold start fails with 429 -> empty list, 0 KV writes.
    const first = await colo.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(first.items).toEqual([]);
    expect(traktCalls).toBe(1);
    expect(kv.putCount).toBe(0);

    // Repeat at +59s hits L1 negative cache -> 0 KV reads, 0 KV writes, 0 new upstream calls.
    const kvReadsAfterFirst = kv.getCount;
    clock.advanceSeconds(59);
    const second = await colo.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(second.items).toEqual([]);
    expect(traktCalls).toBe(1);
    expect(kv.getCount).toBe(kvReadsAfterFirst);
    expect(kv.putCount).toBe(0);

    // At +60s negative cache expires -> retries upstream, succeeds, populates KV + L1.
    clock.advanceSeconds(1);
    fail = false;
    const third = await colo.rpc.browse.listTrending({
      namespace: "trakt",
      type: proto.BrowseType.UNSPECIFIED,
    });
    expect(third.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
    expect(traktCalls).toBe(2);
    expect(kv.putCount).toBe(1);
    expect(kv.putOptions).toEqual([undefined]);
  });

  test("keeps fresh detail and search on L1; detail adds only a last-known-good KV copy", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const l1 = createMemoryL1Cache(clock);

    let detailCalls = 0;
    let searchCalls = 0;
    const colo = createColoClient({
      testDb,
      fetchExternal: (req) => {
        if (req.url.includes("/tv/1399")) detailCalls += 1;
        if (req.url.includes("/search/multi")) searchCalls += 1;
        return tmdbStub(req);
      },
      l1,
      kv,
      clock,
    });

    const d1 = await colo.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    const d2 = await colo.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    expect(d1.detail?.card?.title).toBe("权力的游戏");
    expect(d2.detail?.card?.title).toBe("权力的游戏");
    expect(detailCalls).toBe(1);

    const s1 = await colo.rpc.browse.search({ query: "咒术" });
    const s2 = await colo.rpc.browse.search({ query: "咒术" });
    expect(s1.items.map((c) => c.key)).toContain("tmdb:movie:777");
    expect(s2.items.map((c) => c.key)).toContain("tmdb:movie:777");
    expect(searchCalls).toBe(1);

    expect(kv.getCount).toBe(0);
    expect(kv.putCount).toBe(0);
    // Detail reads (the page and the library card's artwork) leave a last-known-good copy with a
    // hard KV expiry; search results do not.
    expect(kv.stale.putOptions).toEqual([
      { expirationTtl: 7 * 24 * 3600 },
      { expirationTtl: 7 * 24 * 3600 },
    ]);
    expect([...kv.values.keys()].sort()).toEqual([
      "detail-stale:tmdb:tv:1399",
      "detail-stale:tmdb:tv:95479",
    ]);
  });

  // #425: a title seen before keeps answering while TMDB rate-limits or times out.
  test("GetCatalogDetail serves the last-known-good copy on 429 or timeout, in any colo, and 503 for a cold key", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    let mode: "ok" | "429" | "timeout" = "ok";
    let detailCalls = 0;
    const fetchExternal: FakeOutboundHandlers["fetchExternal"] = (req) => {
      if (req.url.includes("/tv/")) {
        detailCalls += 1;
        if (mode === "timeout") throw new Error("The operation was aborted due to timeout");
        if (mode === "429") {
          return {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "30" },
            url: req.url,
            body: "{}",
          };
        }
      }
      return tmdbStub(req);
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const l1A = createMemoryL1Cache(clock);
      const coloA = createColoClient({ testDb, fetchExternal, l1: l1A, kv, clock });
      const fresh = await coloA.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
      expect(fresh.detail?.card?.title).toBe("权力的游戏");
      expect(kv.stale.putCount).toBe(1);

      // Fresh entry expired (6h); TMDB is rate-limiting with a long Retry-After: no retry, stale copy.
      clock.advanceSeconds(6 * 3600 + 1);
      mode = "429";
      detailCalls = 0;
      const staleA = await coloA.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
      expect(staleA.detail?.card?.title).toBe("权力的游戏");
      expect(detailCalls).toBe(1);

      // Another colo has nothing in L1 but reads the stale copy from KV, on a timeout too.
      mode = "timeout";
      const coloB = createColoClient({
        testDb,
        fetchExternal,
        l1: createMemoryL1Cache(clock),
        kv,
        clock,
      });
      const staleB = await coloB.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
      expect(staleB.detail?.card?.title).toBe("权力的游戏");
      expect(warnSpy).toHaveBeenCalledWith("catalog_browse", {
        event: "served_stale_detail",
        source: "stale",
        namespace: "tmdb",
      });

      // A key never seen before still answers 503, not 404, and caches no miss.
      const cold = await expectRpcError(
        coloB.rpc.browse.getCatalogDetail({ key: "tmdb:tv:95479" }),
      );
      expect(cold.code).toBe("CATALOG_UPSTREAM_UNAVAILABLE");
      expect(cold.connectError.code).toBe(Code.Unavailable);
      mode = "ok";
      const recovered = await coloB.rpc.browse.getCatalogDetail({ key: "tmdb:tv:95479" });
      expect(recovered.detail?.card?.title).toBe("咒术回战");

      // Past the 7-day stale lifetime the copy is gone and a failure is a 503 again.
      clock.advanceSeconds(7 * 24 * 3600);
      kv.values.delete("detail-stale:tmdb:tv:1399"); // KV honours expirationTtl itself.
      mode = "429";
      const expired = await expectRpcError(
        coloA.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" }),
      );
      expect(expired.code).toBe("CATALOG_UPSTREAM_UNAVAILABLE");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a last-known-good copy is written to KV at most once a day across colos", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const kv = createMemoryKvStore();
    const colo = () =>
      createColoClient({
        testDb,
        fetchExternal: tmdbStub,
        l1: createMemoryL1Cache(clock),
        kv,
        clock,
      });
    await colo().rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    const coloB = colo();
    await coloB.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    expect(kv.stale.putCount).toBe(1);
    // A fresh-entry refresh 6h later in the same colo: its L1 stale copy is recent, no KV traffic.
    clock.advanceSeconds(6 * 3600 + 1);
    const staleReads = kv.stale.getCount;
    await coloB.rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    expect(kv.stale.getCount).toBe(staleReads);
    expect(kv.stale.putCount).toBe(1);
    // A day later the copy is rewritten.
    clock.advanceSeconds(24 * 3600);
    await colo().rpc.browse.getCatalogDetail({ key: "tmdb:tv:1399" });
    expect(kv.stale.putCount).toBe(2);
  });

  test("degrades smoothly when L1 throws, KV throws, or KV holds a corrupt envelope without deleting the KV key", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // 1. L1 throws on both match and put -> falls back to KV, still writes KV and serves fresh KV.
      const kv = createMemoryKvStore();
      const brokenL1: BrowseL1Cache = {
        async match() {
          throw new Error("L1 match exploded");
        },
        async put() {
          throw new Error("L1 put exploded");
        },
      };
      const counters = { trakt: 0, tmdb: 0 };
      const coloBrokenL1 = createColoClient({
        testDb,
        fetchExternal: traktAndTmdbStub(
          [{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }],
          counters,
        ),
        l1: brokenL1,
        kv,
        clock,
      });
      const r1 = await coloBrokenL1.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(r1.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      expect(kv.putCount).toBe(1);

      const r2 = await coloBrokenL1.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(r2.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      expect(counters.trakt).toBe(1);

      // 2. KV read throws -> degrades to upstream without RPC error or KV delete.
      const l1ForBrokenKv = createMemoryL1Cache(clock);
      let brokenKvDeletes = 0;
      const brokenKv: BrowseKvStore & { delete(k: string): Promise<void> } = {
        async get() {
          throw new Error("KV read timeout");
        },
        async put() {
          throw new Error("KV write timeout");
        },
        async delete() {
          brokenKvDeletes += 1;
        },
      };
      const coloBrokenKv = createColoClient({
        testDb,
        fetchExternal: traktAndTmdbStub([{ title: "Game of Thrones", year: 2011, tmdb: 1399 }], {
          trakt: 0,
          tmdb: 0,
        }),
        l1: l1ForBrokenKv,
        kv: brokenKv,
        clock,
      });
      const r3 = await coloBrokenKv.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(r3.items.map((c) => c.key)).toEqual(["tmdb:tv:1399"]);
      expect(brokenKvDeletes).toBe(0);

      // 3. Corrupt KV envelopes (malformed JSON & empty items / invalid schema):
      //    treated as miss without throwing and without deleting the existing KV key.
      for (const corruptRaw of [
        "{not-json",
        JSON.stringify({ v: 1, fetchedAt: 0, freshUntil: Number.POSITIVE_INFINITY, items: [] }),
        JSON.stringify({ v: 99, fetchedAt: 1, freshUntil: 2, items: [{ key: "bad" }] }),
      ]) {
        const corruptKv = createMemoryKvStore();
        corruptKv.values.set("trending:trakt:all", corruptRaw);
        const coloCorrupt = createColoClient({
          testDb,
          fetchExternal: (req) => {
            if (req.namespace === "trakt") return json(req.url, { error: "429" }, 429);
            return tmdbStub(req);
          },
          l1: createMemoryL1Cache(clock),
          kv: corruptKv,
          clock,
        });
        const emptyRes = await coloCorrupt.rpc.browse.listTrending({
          namespace: "trakt",
          type: proto.BrowseType.UNSPECIFIED,
        });
        expect(emptyRes.items).toEqual([]);
        expect(corruptKv.deleteCount).toBe(0);
        expect(corruptKv.putCount).toBe(0);
        expect(corruptKv.values.get("trending:trakt:all")).toBe(corruptRaw);
      }

      // 4. Missing L1 with KV provided still enables KV sharing (does not disable KV).
      const kvOnly = createMemoryKvStore();
      const kvOnlyCounters = { trakt: 0, tmdb: 0 };
      const coloKvOnly = createColoClient({
        testDb,
        fetchExternal: traktAndTmdbStub(
          [{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }],
          kvOnlyCounters,
        ),
        l1: undefined,
        kv: kvOnly,
        clock,
      });
      const kvFirst = await coloKvOnly.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      const kvSecond = await coloKvOnly.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(kvFirst.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      expect(kvSecond.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      expect(kvOnlyCounters.trakt).toBe(1);
      expect(kvOnly.putCount).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("isolates KV write 429 from L1 writes and response, and logs KV 429 distinctly from upstream 429", async () => {
    const { testDb } = await seedLibraryDb();
    const clock = createFakeClock();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // Case A: KV write throws 429 -> L1 is still written, shelf is still returned, log tags source="kv".
      const l1A = createMemoryL1Cache(clock);
      const rateLimitedKv: BrowseKvStore = {
        async get() {
          return null;
        },
        async put() {
          throw new Error("KV PUT failed: 429 Too Many Requests");
        },
      };
      const countersA = { trakt: 0, tmdb: 0 };
      const coloA = createColoClient({
        testDb,
        fetchExternal: traktAndTmdbStub(
          [{ title: "Jujutsu Kaisen", year: 2020, tmdb: 95479 }],
          countersA,
        ),
        l1: l1A,
        kv: rateLimitedKv,
        clock,
      });

      const first = await coloA.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(first.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      // L1 write was not blocked by KV 429 -> second request hits L1 with 0 new upstream calls.
      const second = await coloA.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(second.items.map((c) => c.key)).toEqual(["tmdb:tv:95479"]);
      expect(countersA.trakt).toBe(1);

      // Case B: Upstream Trakt returns HTTP 429 -> log tags source="upstream", namespace="trakt", status=429.
      const coloB = createColoClient({
        testDb,
        fetchExternal: (req) => {
          if (req.namespace === "trakt") return json(req.url, { error: "rate_limited" }, 429);
          return tmdbStub(req);
        },
        l1: createMemoryL1Cache(clock),
        kv: createMemoryKvStore(),
        clock,
      });
      const failed = await coloB.rpc.browse.listTrending({
        namespace: "trakt",
        type: proto.BrowseType.UNSPECIFIED,
      });
      expect(failed.items).toEqual([]);

      const warnPayloads = warnSpy.mock.calls.map((args) => args[1]).filter(Boolean);
      expect(warnPayloads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: "kv",
            event: "kv_write_rate_limited",
            status: 429,
            key: "trending:trakt:all",
          }),
          expect.objectContaining({
            source: "upstream",
            event: "upstream_http_error",
            namespace: "trakt",
            status: 429,
          }),
        ]),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
