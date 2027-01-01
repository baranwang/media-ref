import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  acquireAdvisoryLock,
  ADVISORY_LOCK_CLASSES,
  createExplorationAgentExecutor,
  convergeDuplicateMedia,
  createDefaultAdapterRegistry,
  createTmdbGateway,
  createFakeOutboundClient,
  ensureExplorationAgentUser,
  EVIDENCE_CHECK_JOB_TYPE,
  EXPLORATION_AGENT_USER_ID,
  EXPLORATION_JOB_TYPE,
  listDemands,
  mergeMedia,
  type ExplorationAgentConfig,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type FakeOutboundHandlers,
  type JobQueueMessage,
  type ModelInvocationRequest,
  type ModelInvocationResponse,
  type ModelToolCall,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { DOUBAN_API } from "@media-ref/core";

// A test key, and no pacing delays against the fake Douban.
DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// Catalog-group exploration (ADR 0002 step 4): the TMDB external ID is written directly when the
// IMDb chain holds; a missing Douban association goes through a change request.

const T0 = new Date("2026-11-24T01:00:00.000Z");

function json(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    url,
  };
}

function callTool(name: string, args: ModelToolCall["arguments"]): ModelInvocationResponse {
  return { content: null, toolCalls: [{ id: name, name, arguments: args }], model: "test-model" };
}

function tryTmdbId(nativeId: string) {
  return (request: ModelInvocationRequest) =>
    request.messages.some((message) => message.role === "tool")
      ? callTool("mark_not_found", { reason: "unverified" })
      : callTool("submit_tmdb_id", { nativeId, rationale: "I verified the official translation." });
}

function createScheduledController(at: Date): ScheduledController {
  return { scheduledTime: at.getTime(), cron: "* * * * *", noRetry() {} };
}

function createQueueBatch(bodies: JobQueueMessage[]): MessageBatch<JobQueueMessage> {
  const messages: Message<JobQueueMessage>[] = bodies.map((body, i) => ({
    id: `msg-${i}-${body.jobId}`,
    timestamp: T0,
    body,
    attempts: 1,
    ack() {},
    retry() {},
  }));
  return {
    queue: "media-ref-jobs",
    messages,
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

/** Fight Club as TMDB, IMDb and Douban know it. */
function httpStub(
  request: ExternalHttpRequest,
  tmdbExternalIds?: Record<string, string>,
): ExternalHttpResponse {
  const url = new URL(request.url);
  if (request.namespace === "tmdb" && url.pathname.endsWith("/find/tt0137523")) {
    return json(request.url, { movie_results: [{ id: 550 }], tv_results: [] });
  }
  if (request.namespace === "tmdb" && url.pathname.endsWith("/movie/550")) {
    return json(request.url, {
      id: 550,
      title: "搏击俱乐部",
      original_title: "Fight Club",
      release_date: "1999-10-15",
      external_ids: { imdb_id: "tt0137523", ...tmdbExternalIds },
    });
  }
  if (url.hostname === "api.imdbapi.dev" && url.pathname === "/titles/tt0137523") {
    return json(request.url, {
      primaryTitle: "Fight Club",
      originalTitle: "Fight Club",
      type: "movie",
      startYear: 1999,
    });
  }
  if (url.pathname === "/api/v2/search/subjects" && url.searchParams.get("q") === "tt0137523") {
    return json(request.url, {
      subjects: { items: [{ target_type: "movie", target_id: "1292000" }] },
    });
  }
  if (url.pathname.endsWith("/subject/1292000/desc")) {
    return json(request.url, { html: "<td>IMDb</td><td>tt0137523</td>" });
  }
  if (url.hostname === "frodo.douban.com" && url.pathname.endsWith("/subject/1292000")) {
    return json(request.url, {
      title: "搏击俱乐部",
      original_title: "Fight Club",
      year: "1999",
      is_tv: false,
      subtype: "movie",
    });
  }
  throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
}

describe("catalog-group exploration", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  async function setup(media: {
    baseline: "tmdb" | "douban" | "bangumi";
    externalIds: Array<[string, string]>;
    doubanAssociation?: string;
    bangumiAssociation?: string;
    type?: "movie" | "tv";
    title?: string;
    originalTitle?: string | null;
    year?: number | null;
    seasons?: Array<{ season: number; episodeCount: number; airYear?: number | null }>;
    /** TMDB `/find` knows nothing about the IMDb ID. */
    tmdbFindEmpty?: boolean;
    /** TMDB `/search` returns no hits cleanly instead of throwing on stubbed requests. */
    tmdbSearchEmpty?: boolean;
    extraHttpStub?: (
      request: ExternalHttpRequest,
    ) => ExternalHttpResponse | Promise<ExternalHttpResponse> | null;
    invokeModel?: FakeOutboundHandlers["invokeModel"];
    explorationAgent?: ExplorationAgentConfig;
    tmdbExternalIds?: Record<string, string>;
    /** The catalog demand's season (default: the whole media). */
    season?: number;
  }) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const row = await testDb.writeDb
      .insertInto("media")
      .values({
        type: media.type ?? "movie",
        baseline: media.baseline,
        title: media.title ?? "搏击俱乐部",
        original_title: media.originalTitle === undefined ? "Fight Club" : media.originalTitle,
        year: media.year === undefined ? 1999 : media.year,
        seasons: JSON.stringify(media.seasons ?? []),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const [namespace, nativeId] of media.externalIds) {
      await testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: row.id,
          namespace: namespace as "tmdb",
          native_id: nativeId,
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
    }
    if (media.doubanAssociation) {
      await testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: row.id,
          namespace: "douban",
          native_id: media.doubanAssociation,
          status: "confirmed",
        })
        .execute();
    }
    if (media.bangumiAssociation) {
      await testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: row.id,
          namespace: "bangumi",
          native_id: media.bangumiAssociation,
          status: "confirmed",
        })
        .execute();
    }
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: row.id,
        season: media.season ?? null,
        namespace_group: "catalog",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal: (request) => {
        const extra = media.extraHttpStub?.(request);
        if (extra) {
          return extra;
        }
        if (media.tmdbFindEmpty && request.namespace === "tmdb" && request.url.includes("/find/")) {
          return json(request.url, { movie_results: [], tv_results: [] });
        }
        if (
          (media.tmdbFindEmpty || media.tmdbSearchEmpty) &&
          request.namespace === "tmdb" &&
          request.url.includes("/search/")
        ) {
          return json(request.url, { results: [] });
        }
        return httpStub(request, media.tmdbExternalIds);
      },
      ...(media.invokeModel ? { invokeModel: media.invokeModel } : {}),
    });
    const emitted: JobQueueMessage[] = [];
    let now = T0;
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
        ...(media.explorationAgent ? { explorationAgent: media.explorationAgent } : {}),
      },
      now: () => now,
    });
    const runJobs = async (at = T0) => {
      now = at;
      await worker.scheduled(createScheduledController(now));
      const batch = [...emitted];
      emitted.length = 0;
      await worker.queue(createQueueBatch(batch));
      return batch.map((m) => m.jobType);
    };
    return { testDb, mediaId: row.id, outbound, runJobs };
  }

  async function waitForAdvisoryLock(testDb: TestDbHandle) {
    const sessions = testDb.readDb.withTables<{
      pg_stat_activity: { datname: string; wait_event: string | null };
    }>();
    await expect
      .poll(() =>
        sessions
          .selectFrom("pg_stat_activity")
          .select("wait_event")
          .where("datname", "=", testDb.dbName)
          .where("wait_event", "=", "advisory")
          .executeTakeFirst(),
      )
      .toBeDefined();
  }

  async function platformOutcomes(testDb: TestDbHandle) {
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .executeTakeFirstOrThrow();
    return job.result?.platformOutcomes;
  }

  async function addMovieIdHolder(
    testDb: TestDbHandle,
    title: string,
    namespace: "tmdb" | "tvdb",
    nativeId: string,
  ) {
    const holder = await testDb.writeDb
      .insertInto("media")
      .values({ type: "movie", baseline: namespace, title, year: 1999, seasons: "[]" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: holder.id,
        namespace,
        native_id: nativeId,
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();
    return holder;
  }

  const externalIds = (testDb: TestDbHandle, mediaId: string) =>
    testDb.readDb
      .selectFrom("associations")
      .select(["namespace", "native_id", "source"])
      .where("media_id", "=", mediaId)
      .where("is_external_id", "=", true)
      .orderBy("namespace")
      .execute();

  test("a redirect to a media without TMDB does not report a Douban key as a TMDB result", async () => {
    const { testDb, mediaId, outbound } = await setup({
      baseline: "douban",
      externalIds: [],
      doubanAssociation: "1292000",
    });
    const db = testDb.writeDb;
    const snapshot = {
      type: "movie" as const,
      title: "搏击俱乐部",
      originalTitle: "Fight Club",
      year: 1999,
      seasons: [],
    };
    const target = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: snapshot.title,
        original_title: snapshot.originalTitle,
        year: 1999,
        seasons: "[]",
        created_at: new Date(0),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: target.id,
        namespace: "douban",
        native_id: "1292000",
        status: "confirmed",
      })
      .execute();
    const { platformOutcomes } = await createExplorationAgentExecutor()({
      db,
      outbound,
      adapterRegistry: createDefaultAdapterRegistry(),
      tmdbGateway: createTmdbGateway(outbound),
      jobId: crypto.randomUUID(),
      jobLeaseGeneration: 1,
      demandId: crypto.randomUUID(),
      demandLeaseGeneration: 1,
      media: { id: mediaId, type: "movie", baseline: "douban", snapshot, externalIds: [] },
      season: null,
      namespaceGroup: "catalog",
      targetNamespaces: ["tmdb"],
      now: T0,
    });
    expect(platformOutcomes).toMatchObject([
      { namespace: "tmdb", status: "transient_error", reason: "merged_target_missing_tmdb" },
    ]);
    expect(await externalIds(testDb, target.id)).toEqual([]);
  });

  test("a Douban-only media gets its TMDB ID from the IMDb chain, and the demand is fulfilled", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      externalIds: [["imdb", "tt0137523"]],
      doubanAssociation: "1292000",
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);

    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "imdb", native_id: "tt0137523", source: "sync" },
      { namespace: "tmdb", native_id: "movie:550", source: "agent" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("the TMDB write takes the media's merge lock before its namespace locks, as approval does (#251)", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      externalIds: [["imdb", "tt0137523"]],
      doubanAssociation: "1292000",
    });

    // An approval of a TMDB association on this media: the merge lock, then the namespace lock.
    const { job } = await testDb.writeDb.transaction().execute(async (trx) => {
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, mediaId);
      const job = runJobs();
      await waitForAdvisoryLock(testDb);
      // Had the write already taken this, the two would wait on each other: 40P01.
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE, `${mediaId}:tmdb`);
      return { job };
    });
    expect(await job).toEqual([EXPLORATION_JOB_TYPE]);

    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "imdb", native_id: "tt0137523", source: "sync" },
      { namespace: "tmdb", native_id: "movie:550", source: "agent" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test.each([
    { title: "搏击俱乐部", originalTitle: "Fight Club" },
    { title: "鬥陣俱樂部", originalTitle: null },
  ])(
    "a TMDB ID held by a compatible duplicate media auto-merges into it and fulfills the demand ($title)",
    async ({ title, originalTitle }) => {
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        title,
        originalTitle,
        externalIds: [["imdb", "tt0137523"]],
        doubanAssociation: "1292000",
      });
      const other = await addMovieIdHolder(testDb, "Fight Club", "tmdb", "movie:550");

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);

      const mergedRow = await testDb.readDb
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", mediaId)
        .executeTakeFirstOrThrow();
      expect(mergedRow.merged_into_media_id).toBe(other.id);

      expect(await externalIds(testDb, other.id)).toEqual([
        { namespace: "imdb", native_id: "tt0137523", source: "sync" },
        { namespace: "tmdb", native_id: "movie:550", source: "sync" },
      ]);
      const conflictAlerts = await testDb.readDb
        .selectFrom("review_alerts")
        .selectAll()
        .where("alert_type", "=", "agent_external_id_conflict")
        .where("status", "=", "open")
        .execute();
      expect(conflictAlerts).toHaveLength(0);
      expect((await listDemands(testDb.readDb, { mediaId: other.id }))[0]?.status).toBe(
        "fulfilled",
      );
    },
  );

  test.each([
    ["tvdb", "movie:123"],
    ["trakt", "movie:123"],
  ] as const)(
    "a conflicting %s ID does not lend the IMDb-verified title to its owner",
    async (namespace, nativeId) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        externalIds: [["imdb", "tt0137523"]],
        doubanAssociation: "1292000",
        tmdbExternalIds: { [`${namespace}_id`]: "123" },
      });
      const db = testDb.writeDb;
      const other = await db
        .insertInto("media")
        .values({
          type: "movie",
          title: "An unrelated film",
          year: 1999,
          baseline: "douban",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("associations")
        .values({
          media_id: other.id,
          namespace,
          native_id: nativeId,
          is_external_id: true,
          status: "confirmed",
        })
        .execute();

      expect(await runJobs()).toContain(EXPLORATION_JOB_TYPE);
      expect(
        (
          await convergeDuplicateMedia(db, {
            outbound,
            now: new Date(T0.getTime() + 7 * 86_400_000),
          })
        ).mergedCount,
      ).toBe(0);
      expect(
        await db
          .selectFrom("media")
          .select("id")
          .where("merged_into_media_id", "is", null)
          .execute(),
      ).toHaveLength(2);
      expect(await externalIds(testDb, mediaId)).toEqual([
        { namespace: "imdb", native_id: "tt0137523", source: "sync" },
        { namespace: "tmdb", native_id: "movie:550", source: "agent" },
      ]);
      expect(await externalIds(testDb, other.id)).toMatchObject([
        { namespace, native_id: nativeId },
      ]);
      expect(
        await db
          .selectFrom("review_alerts")
          .select("details")
          .where("media_id", "=", mediaId)
          .execute(),
      ).toMatchObject([
        {
          details: {
            namespace,
            nativeId,
            otherMediaId: other.id,
            autoMergeBlockedReason: "title_mismatch",
          },
        },
      ]);
    },
  );

  test.each([
    { basis: "imdb", id: "tt0137523", matchedBy: { imdb: "tt0137523" } },
    { basis: "title", id: "", matchedBy: { identityChain: "搏击俱乐部" } },
    { basis: "tvdb", id: "movie:42", matchedBy: { tvdb: "42" } },
    { basis: "trakt", id: "movie:42", matchedBy: { trakt: "movie:42" } },
  ])(
    "an exploration conflict matched by $basis is rechecked after the holder is corrected",
    async ({ basis, id, matchedBy }) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        externalIds: id ? [[basis, id]] : [],
        doubanAssociation: "1292000",
        tmdbExternalIds: { tvdb_id: "42", trakt_id: "42" },
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/find/42")) return json(request.url, { movie_results: [{ id: 550 }] });
          if (path.endsWith("/search/movie"))
            return json(request.url, { results: [{ id: 550, title: "Fight Club" }] });
          return null;
        },
      });
      const db = testDb.writeDb;
      const holder = await addMovieIdHolder(testDb, "The Matrix", "tmdb", "movie:550");
      await runJobs();
      const alerts = () =>
        db.selectFrom("review_alerts").selectAll().where("media_id", "=", mediaId).execute();
      expect(await alerts()).toMatchObject([
        {
          status: "open",
          details: {
            namespace: "tmdb",
            nativeId: "movie:550",
            otherMediaId: holder.id,
            matchedBy,
            autoMergeBlockedReason: "title_mismatch",
          },
        },
      ]);
      const recheck = (hours: number) =>
        convergeDuplicateMedia(db, { outbound, now: new Date(T0.getTime() + hours * 3_600_000) });
      expect(await recheck(1)).toMatchObject({ inspectedPairs: 1, mergedCount: 0 });
      expect(await alerts()).toMatchObject([
        {
          status: "open",
          details: {
            matchedBy,
            autoMergeAttempts: 2,
            lastAutoMergeBlockedReason: "title_mismatch",
          },
        },
      ]);
      await db
        .updateTable("media")
        .set({ title: "Fight Club" })
        .where("id", "=", holder.id)
        .execute();
      const result = await recheck(7);
      expect(result.mergedPairs).toEqual([
        expect.objectContaining({ sourceMediaId: mediaId, targetMediaId: holder.id }),
      ]);
      expect(await alerts()).toMatchObject([{ status: "resolved", details: { matchedBy } }]);
    },
  );

  test("a TMDB ID held by an incompatible media is not written or repeatedly reported", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      externalIds: [["imdb", "tt0137523"]],
      doubanAssociation: "1292000",
    });
    const other = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "tmdb",
        title: "Incompatible Film",
        year: 2024,
        seasons: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values([
        {
          media_id: other.id,
          namespace: "tmdb",
          native_id: "movie:550",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        },
        {
          media_id: other.id,
          namespace: "imdb",
          native_id: "tt9999999",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        },
      ])
      .execute();

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    const [demand] = await listDemands(testDb.readDb, { mediaId });
    expect(demand?.status).toBe("not_found");
    expect(await runJobs(new Date(demand!.nextEligibleAt))).toEqual([EXPLORATION_JOB_TYPE]);

    expect((await externalIds(testDb, mediaId)).map((r) => r.namespace)).toEqual(["imdb"]);
    const alerts = await testDb.readDb.selectFrom("review_alerts").selectAll().execute();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      status: "resolved",
      alert_type: "agent_external_id_conflict",
      media_id: mediaId,
      details: { lastAutoMergeBlockedReason: "conflicting_external_id:imdb" },
    });
    expect(alerts[0]?.details).toMatchObject({ namespace: "tmdb", otherMediaId: other.id });
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).not.toBe("fulfilled");
  });

  test.each([
    {
      lookup: "imdb",
      id: "tt0137523",
      other: "tvdb",
      otherId: "42",
      detailIds: { imdb_id: "tt0137523", tvdb_id: 43 },
    },
    {
      lookup: "tvdb",
      id: "42",
      other: "trakt",
      otherId: "movie:12",
      detailIds: { tvdb_id: 42, trakt_id: 13 },
    },
  ])(
    "a reciprocal $lookup ID cannot override a conflicting $other ID in any stage",
    async ({ lookup, id, other, otherId, detailIds }) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [
          [lookup, id],
          [other, otherId],
        ],
        tmdbFindEmpty: true,
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith(`/find/${id}`))
            return json(request.url, { movie_results: [{ id: 550 }] });
          const movie = {
            id: 550,
            title: "搏击俱乐部",
            original_title: "Fight Club",
            release_date: "1999-10-15",
          };
          if (path.endsWith("/search/movie")) return json(request.url, { results: [movie] });
          if (path.endsWith("/movie/550"))
            return json(request.url, { ...movie, external_ids: detailIds });
          return null;
        },
        invokeModel: tryTmdbId("movie:550"),
      });

      await runJobs();
      expect((await externalIds(testDb, mediaId)).map((row) => row.native_id).sort()).toEqual(
        [id, otherId].sort(),
      );
      expect(outbound.modelRequests).toHaveLength(2);
      expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
    },
  );

  test.each([
    {
      ns: "imdb",
      id: "tt0137523",
      detailIds: { imdb_id: "tt0137523" },
      secondType: "movie_results",
    },
    { ns: "tvdb", id: "42", detailIds: { tvdb_id: 42 }, secondType: "movie_results" },
    { ns: "imdb", id: "tt0137523", detailIds: { imdb_id: "tt0137523" }, secondType: "tv_results" },
    { ns: "tvdb", id: "42", detailIds: { tvdb_id: 42 }, secondType: "tv_episode_results" },
  ])(
    "an ambiguous $ns /find with another hit in $secondType is insufficient after search or model submission",
    async ({ ns, id, detailIds, secondType }) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [[ns, id]],
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith(`/find/${id}`))
            return json(request.url, {
              movie_results: [{ id: 550 }],
              [secondType]:
                secondType === "movie_results" ? [{ id: 550 }, { id: 551 }] : [{ id: 551 }],
            });
          const movie = { id: 550, title: "Another Movie" };
          if (path.endsWith("/search/movie")) return json(request.url, { results: [movie] });
          if (path.endsWith("/movie/550"))
            return json(request.url, { ...movie, external_ids: detailIds });
          if (path.endsWith("/movie/551"))
            return json(request.url, { id: 551, title: "Third Movie", external_ids: detailIds });
          return null;
        },
        invokeModel: tryTmdbId("movie:550"),
      });

      await runJobs();
      expect((await externalIds(testDb, mediaId)).map((row) => row.native_id)).toEqual([id]);
      expect(outbound.modelRequests).toHaveLength(2);
      expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
    },
  );

  test("a confirmed source reporting a conflicting IMDb ID cannot supply identity evidence", async () => {
    const { testDb, mediaId, outbound, runJobs } = await setup({
      baseline: "douban",
      doubanAssociation: "1292000",
      externalIds: [["imdb", "tt0137523"]],
      extraHttpStub(request) {
        return new URL(request.url).pathname.endsWith("/subject/1292000")
          ? json(request.url, { title: "搏击俱乐部", imdb_id: "tt1234567" })
          : null;
      },
    });
    await runJobs();
    expect((await externalIds(testDb, mediaId)).map((row) => row.native_id)).toEqual(["tt0137523"]);
    expect(outbound.httpRequests.some((request) => request.namespace === "tmdb")).toBe(false);
  });

  test("an independent TVDB link resolves a shared IMDb ID across different official titles", async () => {
    const { testDb, mediaId, outbound, runJobs } = await setup({
      baseline: "douban",
      doubanAssociation: "1292000",
      externalIds: [
        ["imdb", "tt0137523"],
        ["tvdb", "movie:42"],
      ],
      extraHttpStub(request) {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/find/tt0137523"))
          return json(request.url, { movie_results: [{ id: 550 }, { id: 551 }] });
        if (path.endsWith("/find/42")) return json(request.url, { movie_results: [{ id: 550 }] });
        if (path.endsWith("/movie/550"))
          return json(request.url, {
            id: 550,
            title: "另一译名",
            external_ids: { tvdb_id: 42, imdb_id: "tt0137523" },
          });
        return null;
      },
    });
    await runJobs();
    expect((await externalIds(testDb, mediaId)).map((row) => row.native_id)).toEqual([
      "tt0137523",
      "movie:550",
      "movie:42",
    ]);
    expect(outbound.modelRequests).toHaveLength(0);
  });

  test("a new conflicting IMDb ID between lookup and submission prevents the entire write", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      doubanAssociation: "1292000",
      externalIds: [],
      tmdbSearchEmpty: true,
      async invokeModel() {
        await testDb.writeDb
          .insertInto("associations")
          .values({
            media_id: mediaId,
            namespace: "imdb",
            native_id: "tt1234567",
            status: "confirmed",
            is_external_id: true,
            source: "sync",
          })
          .execute();
        return callTool("submit_tmdb_id", { nativeId: "movie:550" });
      },
    });
    await runJobs();
    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "imdb", native_id: "tt1234567", source: "sync" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test.each(["tmdb", "tvdb"] as const)(
    "an owned %s ID with a conflicting Trakt ID vetoes the write",
    async (namespace) => {
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        externalIds: [["imdb", "tt0137523"]],
        doubanAssociation: "1292000",
        tmdbExternalIds: { tvdb_id: "42", trakt_id: "12" },
      });
      const other = await addMovieIdHolder(
        testDb,
        "Fight Club",
        namespace,
        namespace === "tmdb" ? "movie:550" : "movie:42",
      );
      await testDb.writeDb
        .insertInto("demands")
        .values({
          media_id: other.id,
          namespace_group: "catalog",
          status: "not_found",
          next_eligible_at: new Date("2027-01-01"),
        })
        .execute();
      const { job } = await testDb.writeDb.transaction().execute(async (trx) => {
        await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, other.id);
        const job = runJobs();
        await waitForAdvisoryLock(testDb);
        await trx
          .insertInto("associations")
          .values({
            media_id: other.id,
            namespace: "trakt",
            native_id: "movie:13",
            status: "confirmed",
            is_external_id: true,
            source: "sync",
          })
          .execute();
        return { job };
      });
      expect(await job).toEqual([EXPLORATION_JOB_TYPE]);
      const firstAlert = await testDb.readDb
        .selectFrom("review_alerts")
        .select("details")
        .executeTakeFirstOrThrow();
      expect(firstAlert.details).toMatchObject({
        autoMergeBlockedReason: "conflicting_external_id:trakt",
      });
      const [demand] = await listDemands(testDb.readDb, { mediaId });
      expect(demand?.status).toBe("not_found");
      expect(await runJobs(new Date(demand!.nextEligibleAt))).toEqual([EXPLORATION_JOB_TYPE]);

      expect((await externalIds(testDb, mediaId)).map((r) => r.namespace)).toEqual(["imdb"]);
      const alerts = await testDb.readDb.selectFrom("review_alerts").selectAll().execute();
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        status: "resolved",
        alert_type: "agent_external_id_conflict",
        media_id: mediaId,
        details: { lastAutoMergeBlockedReason: "conflicting_catalog_evidence" },
      });
      expect(alerts[0]?.details).toMatchObject({ namespace, otherMediaId: other.id });
      expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).not.toBe("fulfilled");
    },
  );

  test.each([
    ["tmdb", "movie:550"],
    ["tvdb", "movie:77550"],
  ] as const)(
    "TMDB search keeps fetched titles off an unrelated %s holder",
    async (namespace, nativeId) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        externalIds: [],
        doubanAssociation: "1292000",
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/search/movie")) {
            return json(request.url, { results: [{ id: 550, title: "Fight Club" }] });
          }
          if (path.endsWith("/movie/550")) {
            return json(request.url, {
              title: "搏击俱乐部",
              original_title: "Fight Club",
              release_date: "1999-10-15",
              external_ids: { tvdb_id: 77550 },
            });
          }
          return null;
        },
      });
      const holder = await addMovieIdHolder(testDb, "The Matrix", namespace, nativeId);
      // Only the lookup for Fight Club is due in this round.
      await testDb.writeDb
        .insertInto("demands")
        .values({
          media_id: holder.id,
          namespace_group: "catalog",
          status: "not_found",
          next_eligible_at: new Date(T0.getTime() + 86_400_000),
        })
        .execute();

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(outbound.modelRequests).toHaveLength(0);
      expect(
        await testDb.readDb
          .selectFrom("media")
          .select("id")
          .where("merged_into_media_id", "is not", null)
          .execute(),
      ).toEqual([]);
      expect((await externalIds(testDb, mediaId)).map((id) => id.native_id)).toEqual(
        namespace === "tmdb" ? [] : ["movie:550"],
      );
      expect(await externalIds(testDb, holder.id)).toEqual([
        { namespace, native_id: nativeId, source: "sync" },
      ]);
      expect(await testDb.readDb.selectFrom("review_alerts").selectAll().execute()).toMatchObject([
        {
          alert_type: "agent_external_id_conflict",
          media_id: mediaId,
          status: "open",
          details: {
            namespace,
            nativeId,
            otherMediaId: holder.id,
            matchedBy: { identityChain: "搏击俱乐部" },
            autoMergeBlockedReason: "title_mismatch",
          },
        },
      ]);
    },
  );

  test("a compatible TVDB holder merges into the media that just claimed the verified TMDB ID", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      doubanAssociation: "1292000",
      externalIds: [["imdb", "tt0137523"]],
      tmdbExternalIds: { tvdb_id: "42" },
    });
    const holder = await addMovieIdHolder(testDb, "Fight Club", "tvdb", "movie:42");
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: holder.id,
        namespace_group: "catalog",
        status: "not_found",
        next_eligible_at: new Date("2027-01-01"),
      })
      .execute();
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(
      await testDb.readDb
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", holder.id)
        .executeTakeFirst(),
    ).toEqual({ merged_into_media_id: mediaId });
    expect((await externalIds(testDb, mediaId)).map((row) => row.native_id)).toEqual([
      "tt0137523",
      "movie:550",
      "movie:42",
    ]);
    expect(await testDb.readDb.selectFrom("review_alerts").select("id").execute()).toEqual([]);
  });

  test.each(["removed", "flagged", "holder flagged"])(
    "exploration discards stale evidence during lookup (%s)",
    async (change) => {
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        externalIds: [["tvdb", "movie:42"]],
        doubanAssociation: "1292000",
        tmdbExternalIds: { tvdb_id: "42" },
        extraHttpStub(request) {
          if (!new URL(request.url).pathname.endsWith("/find/42")) return null;
          const db = testDb.writeDb;
          const mutation =
            change === "removed"
              ? db.deleteFrom("associations").where("namespace", "=", "tvdb")
              : db
                  .updateTable("associations")
                  .set({ needs_review: true })
                  .where("namespace", "=", change === "holder flagged" ? "tmdb" : "tvdb");
          return mutation.execute().then(() => json(request.url, { movie_results: [{ id: 550 }] }));
        },
      });
      const holder = await addMovieIdHolder(testDb, "搏击俱乐部", "tmdb", "movie:550");
      await runJobs();
      const active = await testDb.readDb
        .selectFrom("media")
        .select("id")
        .where("merged_into_media_id", "is", null)
        .execute();
      expect(active).toHaveLength(2);
      expect(await externalIds(testDb, holder.id)).toMatchObject([
        { namespace: "tmdb", native_id: "movie:550" },
      ]);
      expect((await externalIds(testDb, mediaId)).map(({ namespace }) => namespace)).toEqual(
        change === "removed" ? [] : ["tvdb"],
      );
    },
  );

  test.each([false, true])(
    "TVDB lookup keeps a concurrent TMDB claim (flagged %s)",
    async (flagged) => {
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        externalIds: [["tvdb", "77550"]],
        doubanAssociation: "1292000",
        extraHttpStub(request) {
          const url = new URL(request.url);
          if (
            url.pathname.endsWith("/find/77550") &&
            url.searchParams.get("external_source") === "tvdb_id"
          ) {
            return testDb.writeDb
              .insertInto("associations")
              .values({
                media_id: mediaId,
                namespace: "tmdb",
                native_id: "movie:123",
                is_external_id: true,
                status: "confirmed",
                needs_review: flagged,
                locked: true,
                source: "sync",
              })
              .execute()
              .then(() => json(request.url, { movie_results: [{ id: 550 }] }));
          }
          if (url.pathname.endsWith("/movie/550")) {
            return json(request.url, {
              title: "Fight Club",
              external_ids: { tvdb_id: 77550, trakt_id: 550 },
            });
          }
          return null;
        },
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect((await externalIds(testDb, mediaId)).map((id) => id.native_id)).toEqual([
        "movie:123",
        "77550",
      ]);
      expect(await platformOutcomes(testDb)).toMatchObject([
        flagged
          ? { namespace: "tmdb", status: "not_found", reason: "external_id_conflict" }
          : { namespace: "tmdb", status: "submitted", nativeId: "movie:123" },
      ]);
    },
  );

  test.each([false, true])(
    "TMDB lookup follows a redirect (target ID flagged %s)",
    async (flagged) => {
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [],
        tmdbSearchEmpty: true,
        tmdbExternalIds: { tvdb_id: "42" },
        async invokeModel() {
          await mergeMedia(testDb.writeDb, {
            sourceMediaId: mediaId,
            targetMediaId: target.id,
            actorUserId: null,
            now: T0,
          });
          if (flagged) {
            await testDb.writeDb
              .updateTable("associations")
              .set({ needs_review: true })
              .where("media_id", "=", target.id)
              .where("namespace", "=", "tmdb")
              .execute();
          }
          return callTool("submit_tmdb_id", { nativeId: "movie:550" });
        },
      });
      const target = await addMovieIdHolder(testDb, "Fight Club", "tmdb", "movie:123");
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(await externalIds(testDb, target.id)).toEqual([
        { namespace: "tmdb", native_id: "movie:123", source: "sync" },
      ]);
      expect(await platformOutcomes(testDb)).toMatchObject([
        flagged
          ? { namespace: "tmdb", status: "not_found", reason: "external_id_conflict" }
          : { namespace: "tmdb", status: "submitted", nativeId: "movie:123" },
      ]);
    },
  );

  test("an agent match uses the fetched original title and stops exploration on the redirected media", async () => {
    const { testDb, mediaId, outbound, runJobs } = await setup({
      baseline: "douban",
      externalIds: [["trakt", "movie:42"]],
      tmdbExternalIds: { trakt_id: "42" },
      originalTitle: null,
      tmdbSearchEmpty: true,
      invokeModel: (): ModelInvocationResponse => ({
        content: null,
        model: "test-model",
        toolCalls: [
          { id: "submit", name: "submit_tmdb_id", arguments: { nativeId: "movie:550" } },
          { id: "second", name: "submit_tmdb_id", arguments: { nativeId: "movie:999" } },
          {
            id: "late",
            name: "mark_not_found",
            arguments: { reason: "second conclusion in the same turn" },
          },
        ],
      }),
    });
    const holder = await addMovieIdHolder(testDb, "Fight Club", "tmdb", "movie:550");

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(outbound.modelRequests).toHaveLength(1);
    expect(outbound.httpRequests.some((r) => r.url.includes("/movie/999"))).toBe(false);
    const source = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(source.merged_into_media_id).toBe(holder.id);
    expect(await platformOutcomes(testDb)).toMatchObject([
      { namespace: "tmdb", nativeId: "movie:550", status: "submitted", directWrite: true },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId: holder.id }))[0]).toMatchObject({
      status: "open",
      nextEligibleAt: T0.toISOString(),
    });
  });

  test("a TMDB media without a Douban association gets a Douban change request found via IMDb", async () => {
    const { testDb, mediaId, outbound, runJobs } = await setup({
      baseline: "tmdb",
      externalIds: [
        ["tmdb", "movie:550"],
        ["imdb", "tt0137523"],
      ],
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(outbound.modelRequests).toHaveLength(0);

    const crs = await testDb.readDb
      .selectFrom("change_requests")
      .select(["namespace", "native_id", "status", "submitter_type"])
      .execute();
    expect(crs).toEqual([
      {
        namespace: "douban",
        native_id: "1292000",
        status: "pending_evidence",
        submitter_type: "agent",
      },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("awaiting_review");

    // The evidence check approves it and the catalog demand is fulfilled.
    expect(await runJobs()).toEqual([EVIDENCE_CHECK_JOB_TYPE]);
    const approved = await testDb.readDb
      .selectFrom("change_requests")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(approved.status).toBe("approved");
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("a later season's Douban subject is found via its first episode's IMDb ID", async () => {
    // Live: Douban files 权力的游戏 S2 under S2E1's IMDb ID; the series ID finds 「第一季」.
    const subjects: Record<string, { id: string; title: string; year: string }> = {
      tt0944947: { id: "3016187", title: "权力的游戏 第一季", year: "2011" },
      tt1971833: { id: "6558062", title: "权力的游戏 第二季", year: "2012" },
    };
    const { testDb, outbound, runJobs } = await setup({
      baseline: "tmdb",
      type: "tv",
      title: "权力的游戏",
      originalTitle: "Game of Thrones",
      year: 2011,
      seasons: [
        { season: 1, episodeCount: 10, airYear: 2011 },
        { season: 2, episodeCount: 10, airYear: 2012 },
        { season: 3, episodeCount: 10, airYear: 2013 },
      ],
      externalIds: [
        ["tmdb", "tv:1399"],
        ["imdb", "tt0944947"],
      ],
      season: 2,
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/tv/1399/season/2/episode/1/external_ids")) {
          return json(request.url, { imdb_id: "tt1971833" });
        }
        const imdb = url.searchParams.get("q");
        if (url.pathname === "/api/v2/search/subjects" && imdb) {
          const subject = subjects[imdb];
          return json(request.url, {
            subjects: { items: subject ? [{ target_type: "tv", target_id: subject.id }] : [] },
          });
        }
        if (url.pathname.endsWith("/desc")) {
          const key = Object.keys(subjects).find((k) =>
            url.pathname.endsWith(`/subject/${subjects[k]?.id}/desc`),
          );
          return json(request.url, { html: `<td>IMDb</td><td>${key}</td>` });
        }
        const subjectId = url.pathname.match(/\/subject\/(\d+)$/)?.[1];
        const subject = Object.values(subjects).find((s) => s.id === subjectId);
        if (url.hostname === "frodo.douban.com" && subject) {
          return json(request.url, {
            title: subject.title,
            original_title: "Game of Thrones",
            year: subject.year,
            is_tv: true,
            subtype: "tv",
            episodes_count: 10,
          });
        }
        return null;
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    const crs = await testDb.readDb
      .selectFrom("change_requests")
      .select(["namespace", "native_id", "status"])
      .execute();
    expect(crs).toEqual([
      { namespace: "douban", native_id: "6558062", status: "pending_evidence" },
    ]);
    // The series ID (season 1's subject) is not asked once the season's own subject is found.
    expect(
      outbound.httpRequests
        .filter((r) => r.url.includes("/api/v2/search/subjects"))
        .map((r) => new URL(r.url).searchParams.get("q")),
    ).toEqual(["tt1971833"]);
  });

  test("catalog coverage needs the TMDB ID: a Douban association alone does not fulfill the demand", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      externalIds: [],
      doubanAssociation: "1292000",
      tmdbSearchEmpty: true,
    });

    // When TMDB genuinely has no match, the demand stays unmet and backs off.
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    const demand = (await listDemands(testDb.readDb, { mediaId }))[0]!;
    expect(demand.status).toBe("not_found");
  });

  test("Bangumi-only TV anime without IMDb ID (FX战士久留美) gets its TMDB ID via title, originalTitle, and year chain", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "FX战士久留美",
      originalTitle: "FX戦士くるみちゃん",
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499999",
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499999")) {
          return json(request.url, {
            id: 499999,
            type: 2,
            name: "FX戦士くるみちゃん",
            name_cn: "FX战士久留美",
            date: "2026-10-01",
            eps: 12,
            infobox: [{ key: "英文名", value: "FX Fighter Kurumi-chan" }],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, {
            results: [
              {
                id: 311842,
                name: "FX战士久留美",
                original_name: "FX戦士くるみちゃん",
                first_air_date: "2026-10-01",
              },
            ],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/311842")) {
          return json(request.url, {
            id: 311842,
            name: "FX战士久留美",
            original_name: "FX戦士くるみちゃん",
            first_air_date: "2026-10-01",
            seasons: [{ season_number: 1, episode_count: 12, air_date: "2026-10-01" }],
            translations: {
              translations: [{ data: { name: "FX戰士久留美" } }],
            },
            alternative_titles: {
              results: [{ title: "FX Fighter Kurumi-chan" }],
            },
            external_ids: { tvdb_id: 777311 },
          });
        }
        return null;
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:311842", source: "agent" },
      { namespace: "tvdb", native_id: "777311", source: "agent" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("multi-season TV show falls back to yearless TMDB search when baseline year is for a later season", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "我推的孩子",
      originalTitle: "【推しの子】",
      year: 2024,
      seasons: [{ season: 1, episodeCount: 11, airYear: 2024 }],
      externalIds: [],
      bangumiAssociation: "386809",
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/386809")) {
          return json(request.url, {
            id: 386809,
            type: 2,
            name: "【推しの子】",
            name_cn: "我推的孩子",
            date: "2024-07-03",
            eps: 13,
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          // Only hits when searched without `first_air_date_year=2024` (TMDB first aired 2023).
          const airYear = url.searchParams.get("first_air_date_year");
          return json(request.url, {
            results:
              airYear === null
                ? [
                    {
                      id: 203737,
                      name: "我推的孩子",
                      original_name: "【推しの子】",
                      first_air_date: "2023-04-12",
                    },
                  ]
                : [],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/203737")) {
          return json(request.url, {
            id: 203737,
            name: "我推的孩子",
            original_name: "【推しの子】",
            first_air_date: "2023-04-12",
            seasons: [
              { season_number: 1, episode_count: 11, air_date: "2023-04-12" },
              { season_number: 2, episode_count: 13, air_date: "2024-07-03" },
            ],
            external_ids: {},
          });
        }
        return null;
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:203737", source: "agent" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("uncorroborated single-title TMDB search hit is not written without distinguishing identity signals", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "movie",
      title: "风声",
      originalTitle: null,
      year: 2009,
      externalIds: [],
      bangumiAssociation: "12345",
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/12345")) {
          return json(request.url, { id: 12345, type: 2, name: "风声", date: "2009-09-29" });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/movie")) {
          return json(request.url, {
            results: [
              { id: 90001, title: "风声", original_title: "风声", release_date: "2009-09-29" },
            ],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/movie/90001")) {
          return json(request.url, {
            id: 90001,
            title: "风声",
            original_title: "风声",
            release_date: "2009-09-29",
            external_ids: {},
          });
        }
        return null;
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test("single shared title with trailing qualifier does not count as two independent signals", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "movie",
      title: "Example (2026)",
      originalTitle: null,
      year: 2026,
      externalIds: [],
      bangumiAssociation: "12346",
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/12346")) {
          return json(request.url, {
            id: 12346,
            type: 2,
            name: "Example (2026)",
            date: "2026-03-01",
            infobox: [{ key: "别名", value: "Example" }],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/movie")) {
          return json(request.url, {
            results: [
              {
                id: 90002,
                title: "Example (2026)",
                original_title: "Example (2026)",
                release_date: "2026-03-01",
              },
            ],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/movie/90002")) {
          return json(request.url, {
            id: 90002,
            title: "Example (2026)",
            original_title: "Example (2026)",
            release_date: "2026-03-01",
            external_ids: {},
          });
        }
        return null;
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test.each([
    { alias: "Example TV", expectedId: null, expireAt: null },
    { alias: "另一个名字", expectedId: "movie:90003", expireAt: null },
    { alias: "另一个名字", expectedId: null, expireAt: "search" },
    { alias: "另一个名字", expectedId: null, expireAt: "detail" },
  ])(
    "TMDB verifies an alias search for $alias within the task deadline (expire at $expireAt)",
    async ({ alias, expectedId, expireAt }) => {
      let clockMs = 0;
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [],
        title: "Example (TV)",
        originalTitle: null,
        explorationAgent: { maxDurationMs: 1000, clockMs: () => clockMs },
        extraHttpStub(request) {
          const url = new URL(request.url);
          if (url.pathname.endsWith("/subject/1292000")) {
            return json(request.url, { title: "Example (TV)", aka: ["Example TV", alias] });
          }
          if (url.pathname.endsWith("/search/movie")) {
            expect(request.signal).toBeDefined();
            if (expireAt === "search") clockMs = 1001;
            const hit = { id: 90003, title: "Example (TV)" };
            return json(request.url, {
              results:
                url.searchParams.get("query") === (expectedId ? alias : hit.title) ? [hit] : [],
            });
          }
          if (url.pathname.endsWith("/movie/90003")) {
            expect(request.signal).toBeDefined();
            if (expireAt === "detail") clockMs = 1001;
            return json(request.url, {
              id: 90003,
              title: "Example (TV)",
              original_title: alias,
              release_date: "1999-03-01",
              external_ids: {},
            });
          }
          return null;
        },
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      if (expireAt)
        expect(await platformOutcomes(testDb)).toMatchObject([
          {
            namespace: "tmdb",
            status: "transient_error",
            reason: "exploration_time_budget_exceeded",
          },
        ]);
      const ids = (await externalIds(testDb, mediaId)).map((row) => row.native_id);
      expect(ids).toEqual(expectedId ? [expectedId] : []);
      expect(outbound.modelRequests).toHaveLength(expectedId || expireAt ? 0 : 1);
    },
  );

  test.each([
    { sourceYear: 2024, tmdbYear: 2025 },
    { sourceYear: 2025, tmdbYear: 2024 },
    { sourceYear: 2025, tmdbYear: 2025 },
  ])(
    "one shared title and 12 episodes require the same season year ($sourceYear and $tmdbYear)",
    async ({ sourceYear, tmdbYear }) => {
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "bangumi",
        bangumiAssociation: "12345",
        type: "tv",
        title: "Example",
        originalTitle: null,
        year: 2024,
        seasons: [{ season: 1, airYear: sourceYear, episodeCount: 12 }],
        externalIds: [],
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/subjects/12345"))
            return json(request.url, { id: 12345, type: 2, name: "Example" });
          const show = { id: 42, name: "Example", first_air_date: "2024-05-01" };
          if (path.endsWith("/search/tv")) return json(request.url, { results: [show] });
          if (path.endsWith("/tv/42"))
            return json(request.url, {
              ...show,
              external_ids: {},
              seasons: [
                {
                  season_number: 1,
                  air_date: "2024-05-01",
                  episode_count: tmdbYear === 2024 ? 12 : 24,
                },
                {
                  season_number: 2,
                  air_date: "2025-05-01",
                  episode_count: tmdbYear === 2025 ? 12 : 24,
                },
              ],
            });
          return null;
        },
        invokeModel: tryTmdbId("tv:42"),
      });

      await runJobs();
      const sameSeason = sourceYear === tmdbYear;
      expect((await externalIds(testDb, mediaId)).map((r) => r.native_id)).toEqual(
        sameSeason ? ["tv:42"] : [],
      );
      expect(outbound.modelRequests).toHaveLength(sameSeason ? 0 : 2);
    },
  );

  test.each([
    { count: 2, totalPages: 1 },
    { count: 6, totalPages: 1 },
    { count: 1, totalPages: 2 },
  ])(
    "a title match among $count search hits on $totalPages pages must be unambiguous before writing",
    async ({ count, totalPages }) => {
      const hits = Array.from({ length: count }, (_, index) => ({
        id: 550 + index,
        title: index === 0 || index === count - 1 ? "搏击俱乐部" : `Other ${index}`,
        original_title: index === 0 || index === count - 1 ? "Fight Club" : null,
        release_date: "1999-10-15",
      }));
      const { testDb, mediaId, outbound, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [],
        extraHttpStub(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/search/movie"))
            return json(request.url, { results: hits, total_pages: totalPages });
          const hit = hits.find((entry) => path.endsWith(`/movie/${entry.id}`));
          return hit ? json(request.url, { ...hit, external_ids: {} }) : null;
        },
        invokeModel: tryTmdbId("movie:550"),
      });

      await runJobs();
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(outbound.modelRequests).toHaveLength(2);
      expect(
        outbound.httpRequests.filter((r) => /\/movie\/\d+$/.test(new URL(r.url).pathname)),
      ).toHaveLength(count);
    },
  );

  test("catalog lookup and submission reject a zero-padded TMDB ID even when TMDB serves it", async () => {
    const replies: unknown[] = [];
    const { testDb, mediaId, outbound, runJobs } = await setup({
      baseline: "douban",
      doubanAssociation: "1292000",
      externalIds: [],
      tmdbSearchEmpty: true,
      extraHttpStub(request) {
        return new URL(request.url).pathname.endsWith("/movie/0550")
          ? json(request.url, {
              id: 550,
              title: "搏击俱乐部",
              original_title: "Fight Club",
              external_ids: {},
            })
          : null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") replies.push(JSON.parse(last.content));
        if (!replies.length)
          return callTool("get_catalog_entry", { source: "tmdb", id: "movie:0550" });
        if (replies.length === 1) return callTool("submit_tmdb_id", { nativeId: "movie:0550" });
        return callTool("mark_not_found", { reason: "invalid ID" });
      },
    });

    await runJobs();
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(replies).toMatchObject([{ error: "BAD_ID" }, { error: "BAD_TMDB_ID" }]);
    expect(outbound.httpRequests.some((r) => r.url.includes("/movie/0550"))).toBe(false);
  });

  function concludeCatalogMiss(request: ModelInvocationRequest): ModelInvocationResponse {
    const tmdb = request.sessionId?.endsWith(":tmdb");
    return {
      content: null,
      model: "test-model",
      usage: { inputTokens: 3, outputTokens: 2 },
      toolCalls: [
        {
          id: "done",
          name: "mark_not_found",
          arguments: tmdb
            ? { reason: "no TMDB match" }
            : { namespace: "douban", reason: "no Douban match" },
        },
      ],
    };
  }

  test.each([
    { maxSteps: 1, maxTaskTokens: 5, calls: 1, reason: "max_steps_exhausted" },
    { maxSteps: 1, maxTaskTokens: 10, calls: 1, reason: "max_steps_exhausted" },
    { maxSteps: 2, maxTaskTokens: 5, calls: 1, reason: "token_budget_exhausted" },
    { maxSteps: 2, maxTaskTokens: 10, calls: 2, reason: "no Douban match" },
  ])(
    "TMDB and Douban share $maxSteps steps and $maxTaskTokens tokens in one job",
    async ({ maxSteps, maxTaskTokens, calls, reason }) => {
      const { testDb, outbound, runJobs } = await setup({
        baseline: "douban",
        externalIds: [],
        tmdbSearchEmpty: true,
        explorationAgent: { maxSteps, maxTaskTokens },
        invokeModel: concludeCatalogMiss,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(outbound.modelRequests).toHaveLength(calls);
      expect(await platformOutcomes(testDb)).toMatchObject([
        { namespace: "tmdb", status: "not_found", reason: "no TMDB match" },
        { namespace: "douban", status: "not_found", reason },
      ]);
      const day = await testDb.readDb
        .selectFrom("exploration_daily_budget")
        .select("tokens_used")
        .executeTakeFirstOrThrow();
      expect(Number(day.tokens_used)).toBe(5 * calls);
    },
  );

  test.each([
    {
      lookupMs: 0,
      modelMs: 90_000,
      timeouts: [67_500, 22_500],
      douban: { status: "not_found", reason: "no Douban match" },
    },
    {
      lookupMs: 100_000,
      modelMs: 50_000,
      timeouts: [27_500],
      douban: { status: "transient_error", reason: "exploration_time_budget_exceeded" },
    },
  ])(
    "TMDB and Douban share the job deadline after $lookupMs ms of lookup and $modelMs ms of model time",
    async ({ lookupMs, modelMs, timeouts, douban }) => {
      let clockMs = 0;
      const { testDb, outbound, runJobs } = await setup({
        baseline: "douban",
        externalIds: [],
        explorationAgent: { maxDurationMs: 150_000, clockMs: () => clockMs },
        extraHttpStub(request) {
          if (request.namespace !== "tmdb" || !request.url.includes("/search/")) return null;
          clockMs = lookupMs;
          return json(request.url, { results: [] });
        },
        invokeModel(request) {
          if (request.sessionId?.endsWith(":tmdb")) clockMs += modelMs;
          return concludeCatalogMiss(request);
        },
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(outbound.modelRequests.map((r) => r.timeoutMs)).toEqual(timeouts);
      expect(await platformOutcomes(testDb)).toMatchObject([
        {
          namespace: "tmdb",
          status: "transient_error",
          reason: "exploration_time_budget_exceeded",
        },
        { namespace: "douban", ...douban },
      ]);
    },
  );

  test("TMDB fallback session keeps search tools available even when explorationAgent maxDurationMs exceeds 6 minutes", async () => {
    let seenToolNames: string[] = [];
    let searchTimeoutMs: number | undefined;
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499997",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499997")) {
          return json(request.url, { id: 499997, type: 2, name: "冷门译名", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        return null;
      },
      invokeModel(request: ModelInvocationRequest): ModelInvocationResponse {
        if (seenToolNames.length === 0) {
          seenToolNames = (request.tools ?? []).map((t) => t.name);
          searchTimeoutMs = request.timeoutMs;
        }
        return {
          content: null,
          toolCalls: [{ id: "c1", name: "mark_not_found", arguments: { reason: "not on tmdb" } }],
          model: "test-model",
        };
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(searchTimeoutMs).toBe(67_500);
    expect(seenToolNames).toEqual(
      expect.arrayContaining([
        "search_catalog",
        "get_catalog_entry",
        "submit_tmdb_id",
        "mark_not_found",
      ]),
    );
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test("a TMDB fallback turn without a tool call is nudged to conclude, not re-run later (#653)", async () => {
    const requests: ModelInvocationRequest[] = [];
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499995",
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499995")) {
          return json(request.url, { id: 499995, type: 2, name: "冷门译名", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        return null;
      },
      invokeModel(request: ModelInvocationRequest): ModelInvocationResponse {
        requests.push(request);
        return requests.length === 1
          ? { content: "No TMDB entry seems to match.", toolCalls: [], model: "test-model" }
          : callTool("mark_not_found", { reason: "not on tmdb" });
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.tools?.map((t) => t.name).sort()).toEqual([
      "mark_not_found",
      "submit_tmdb_id",
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test("TMDB fallback bounds submission-time lookup by session deadline and skips write after expiration", async () => {
    let fakeClockMs = T0.getTime();
    const t0Start = Date.now();
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499996",
      explorationAgent: { maxDurationMs: 120, clockMs: () => fakeClockMs },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499996")) {
          return json(request.url, { id: 499996, type: 2, name: "冷门译名", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/311842")) {
          return new Promise<ExternalHttpResponse>((resolve) => {
            setTimeout(() => {
              fakeClockMs += 5000;
              resolve(
                json(request.url, {
                  id: 311842,
                  name: "冷门译名",
                  original_name: "FX戦士くるみちゃん",
                  first_air_date: "2026-10-01",
                  seasons: [{ season_number: 1, episode_count: 12, air_date: "2026-10-01" }],
                  external_ids: {},
                }),
              );
            }, 2500);
          });
        }
        return null;
      },
      invokeModel(): ModelInvocationResponse {
        return {
          content: null,
          toolCalls: [{ id: "c1", name: "submit_tmdb_id", arguments: { nativeId: "tv:311842" } }],
          model: "test-model",
        };
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(Date.now() - t0Start).toBeLessThan(1500);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("open");
  });

  test("TMDB fallback skips write if session deadline passes while uncached lookup completes", async () => {
    let fakeClockMs = T0.getTime();
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499995",
      explorationAgent: { maxDurationMs: 1000, clockMs: () => fakeClockMs },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499995")) {
          return json(request.url, { id: 499995, type: 2, name: "冷门译名", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/311842")) {
          fakeClockMs += 2000;
          return json(request.url, {
            id: 311842,
            name: "冷门译名",
            original_name: "FX戦士くるみちゃん",
            first_air_date: "2026-10-01",
            seasons: [{ season_number: 1, episode_count: 12, air_date: "2026-10-01" }],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(): ModelInvocationResponse {
        return {
          content: null,
          toolCalls: [{ id: "c1", name: "submit_tmdb_id", arguments: { nativeId: "tv:311842" } }],
          model: "test-model",
        };
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("open");
  });

  test.each([
    { effect: "every ID", holderTitle: null },
    { effect: "a duplicate merge", holderTitle: "Fight Club" },
    { effect: "a conflict alert", holderTitle: "The Matrix" },
  ])(
    "TMDB fallback rolls back $effect when the deadline passes while waiting on a database lock",
    async ({ holderTitle }) => {
      let clockMs = T0.getTime();
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "douban",
        doubanAssociation: "1292000",
        externalIds: [],
        tmdbSearchEmpty: true,
        explorationAgent: { maxDurationMs: 10_000, clockMs: () => clockMs },
        extraHttpStub(request) {
          if (new URL(request.url).pathname.endsWith("/movie/550")) {
            return json(request.url, {
              id: 550,
              title: "搏击俱乐部",
              original_title: "Fight Club",
              release_date: "1999-10-15",
              external_ids: { tvdb_id: 123 },
            });
          }
          return null;
        },
        invokeModel: () => ({
          content: null,
          toolCalls: [{ id: "c1", name: "submit_tmdb_id", arguments: { nativeId: "movie:550" } }],
          model: "test-model",
        }),
      });

      const holder = holderTitle
        ? await addMovieIdHolder(testDb, holderTitle, "tmdb", "movie:550")
        : null;
      const { job } = await testDb.readDb.transaction().execute(async (trx) => {
        if (holder) {
          await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, holder.id);
        } else {
          await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE, `${mediaId}:tvdb`);
        }
        const job = runJobs();
        await waitForAdvisoryLock(testDb);
        clockMs += 10_000;
        return { job };
      });

      expect(await job).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(
        await testDb.readDb
          .selectFrom("media")
          .select("id")
          .where("merged_into_media_id", "is not", null)
          .execute(),
      ).toEqual([]);
      expect(await testDb.readDb.selectFrom("review_alerts").select("id").execute()).toEqual([]);
      expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("open");
    },
  );

  test.each(["translation", "trakt"])(
    "the model finds an official title using fetched %s evidence",
    async (proof) => {
      let step = 0;
      const toolReplies: unknown[] = [];
      const { testDb, mediaId, runJobs } = await setup({
        baseline: "bangumi",
        type: "tv",
        title: "冷门译名",
        originalTitle: null,
        year: 2026,
        seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
        externalIds: proof === "trakt" ? [["trakt", "show:42"]] : [],
        bangumiAssociation: "499998",
        extraHttpStub(request) {
          const url = new URL(request.url);
          if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499998")) {
            return json(request.url, {
              id: 499998,
              type: 2,
              name: "冷门译名",
              eps: 12,
              infobox: [{ key: "动画制作", value: "Example Studio" }],
            });
          }
          if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
            const q = url.searchParams.get("query");
            return json(request.url, {
              results:
                q === "FX戦士くるみちゃん"
                  ? [
                      {
                        id: 311842,
                        name: "FX战士久留美",
                        original_name: "FX戦士くるみちゃん",
                        first_air_date: "2026-10-01",
                      },
                    ]
                  : [],
            });
          }
          if (url.pathname.endsWith("/tv/999") || url.pathname.endsWith("/tv/998")) {
            const sameStudio = url.pathname.endsWith("/tv/998");
            return json(request.url, {
              id: sameStudio ? 998 : 999,
              name: "无关剧集",
              first_air_date: "2026-01-01",
              seasons: [
                { season_number: 1, episode_count: sameStudio ? 24 : 12, air_date: "2026-01-01" },
              ],
              production_companies: sameStudio ? [{ name: "Example Studio" }] : [],
              external_ids: {},
            });
          }
          if (url.pathname.endsWith("/tv/311842")) {
            return json(request.url, {
              id: 311842,
              name: "FX战士久留美",
              original_name: "FX戦士くるみちゃん",
              translations: {
                translations: proof === "translation" ? [{ data: { name: "冷门译名" } }] : [],
              },
              first_air_date: "2026-10-01",
              seasons: [{ season_number: 1, episode_count: 12, air_date: "2026-10-01" }],
              external_ids: proof === "trakt" ? { trakt_id: 42 } : {},
            });
          }
          return null;
        },
        invokeModel(request) {
          const last = request.messages.at(-1);
          if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
          step += 1;
          if (step <= 2)
            return callTool("submit_tmdb_id", {
              nativeId: step === 1 ? "tv:999" : "tv:998",
              rationale: "This is the official title.",
            });
          if (step === 3)
            return callTool("search_catalog", {
              source: "tmdb",
              query: "FX戦士くるみちゃん",
              type: "tv",
              year: 2026,
            });
          if (step === 4) return callTool("get_catalog_entry", { source: "tmdb", id: "tv:311842" });
          return callTool("submit_tmdb_id", { nativeId: "tv:311842" });
        },
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies.slice(0, 2)).toMatchObject([
        { ok: false, error: "IDENTITY_CHECK_FAILED" },
        { ok: false, error: "IDENTITY_CHECK_FAILED" },
      ]);
      expect(await externalIds(testDb, mediaId)).toEqual([
        { namespace: "tmdb", native_id: "tv:311842", source: "agent" },
        ...(proof === "trakt"
          ? [{ namespace: "trakt", native_id: "show:42", source: "sync" }]
          : []),
      ]);
      expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
    },
  );

  test("TMDB fallback submits a per-season entry's series when TMDB lists its episodes in parts (#225)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    let systemPrompt = "";
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名 第二季",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499994",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499994")) {
          return json(request.url, { id: 499994, type: 2, name: "冷门译名 第二季", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (url.pathname.endsWith("/tv/311842")) {
          // 12 episodes listed as 上/下 parts, one left whole.
          return json(request.url, {
            id: 311842,
            name: "冷门译名",
            first_air_date: "2025-10-01",
            seasons: [
              { season_number: 1, episode_count: 12, air_date: "2025-10-01" },
              { season_number: 2, episode_count: 23, air_date: "2026-10-01" },
            ],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        if (step === 0) systemPrompt = String(request.messages[0]?.content);
        step += 1;
        return callTool("submit_tmdb_id", { nativeId: "tv:311842", season: step === 1 ? 1 : 2 });
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(systemPrompt).toContain("integer multiple");
    expect(systemPrompt).toMatch(
      /lookups that do not depend on each other's results in the same turn/,
    );
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:311842", source: "agent" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("a per-season entry merges into the series' holder whose own seasons predate its TMDB ID (#262)", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门剧 第二季",
      originalTitle: null,
      year: 2007,
      seasons: [{ season: 1, episodeCount: 11, airYear: 2007 }],
      externalIds: [],
      bangumiAssociation: "499990",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499990")) {
          return json(request.url, { id: 499990, type: 2, name: "冷门剧 第二季", eps: 11 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (url.pathname.endsWith("/tv/311850")) {
          return json(request.url, {
            id: 311850,
            name: "冷门剧",
            first_air_date: "2005-04-01",
            seasons: [
              { season_number: 1, episode_count: 9, air_date: "2005-04-01" },
              { season_number: 2, episode_count: 11, air_date: "2007-01-05" },
            ],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel: () => callTool("submit_tmdb_id", { nativeId: "tv:311850", season: 2 }),
    });
    // Built from the Douban entry of season 1; its TMDB ID came later, its seasons stayed Douban's.
    const parent = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "冷门剧",
        year: 2005,
        seasons: JSON.stringify([{ season: 1, episodeCount: 9, airYear: 2005 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: "tv:311850",
        status: "confirmed",
        is_external_id: true,
        source: "agent",
      })
      .execute();
    const entry = await testDb.writeDb
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "bangumi")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("segments")
      .values({
        association_id: entry.id,
        season: 1,
        episode_start: 1,
        episode_end: 11,
        target_episode_start: 1,
        baseline: "bangumi",
      })
      .execute();

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    const rows = await testDb.readDb
      .selectFrom("media")
      .select(["id", "merged_into_media_id", "seasons"])
      .where("id", "in", [mediaId, parent.id])
      .execute();
    expect(rows.find((r) => r.id === mediaId)?.merged_into_media_id).toBe(parent.id);
    expect(rows.find((r) => r.id === parent.id)?.seasons).toEqual([
      { season: 1, episodeCount: 9, airYear: 2005 },
      { season: 2, episodeCount: 11, airYear: 2007 },
    ]);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select(["segments.season", "segments.episode_start", "segments.episode_end"])
      .where("associations.namespace", "=", "bangumi")
      .where("associations.native_id", "=", "499990")
      .execute();
    expect(segments).toEqual([{ season: 2, episode_start: 1, episode_end: 11 }]);
  });

  // #394: Douban/Bangumi list 0 episodes for a season that has just started. Its title names S3;
  // S2 and S3 both aired in 2026, so only the title tells them apart.
  async function setupUnknownCount(options: { parent: boolean }) {
    const toolReplies: unknown[] = [];
    let systemPrompt = "";
    const ctx = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门合成 第3季",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 0, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499980",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499980")) {
          // The same studio is the identity evidence: an unknown count is none (#394).
          return json(request.url, {
            id: 499980,
            type: 2,
            name: "冷门合成 第3季",
            eps: 0,
            infobox: [{ key: "动画制作", value: "Example Studio" }],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (url.pathname.endsWith("/tv/311860")) {
          return json(request.url, {
            id: 311860,
            name: "冷门合成",
            original_name: "冷门合成",
            first_air_date: "2025-03-01",
            seasons: [
              { season_number: 1, episode_count: 300, air_date: "2025-03-01" },
              { season_number: 2, episode_count: 320, air_date: "2026-01-05" },
              { season_number: 3, episode_count: 351, air_date: "2026-11-09" },
            ],
            production_companies: [{ name: "Example Studio" }],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        if (!systemPrompt) systemPrompt = String(request.messages[0]?.content);
        return toolReplies.length === 0
          ? callTool("submit_tmdb_id", { nativeId: "tv:311860", season: 3 })
          : callTool("mark_not_found", { reason: "not placeable" });
      },
    });
    if (options.parent) {
      const parent = await ctx.testDb.writeDb
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "tmdb",
          title: "冷门合成",
          year: 2025,
          seasons: JSON.stringify([
            { season: 1, episodeCount: 300, airYear: 2025 },
            { season: 2, episodeCount: 320, airYear: 2026 },
            { season: 3, episodeCount: 351, airYear: 2026 },
          ]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await ctx.testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "tmdb",
          native_id: "tv:311860",
          status: "confirmed",
          is_external_id: true,
          source: "agent",
        })
        .execute();
      const entry = await ctx.testDb.writeDb
        .selectFrom("associations")
        .select("id")
        .where("media_id", "=", ctx.mediaId)
        .where("namespace", "=", "bangumi")
        .executeTakeFirstOrThrow();
      await ctx.testDb.writeDb
        .insertInto("segments")
        .values({
          association_id: entry.id,
          season: 1,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: "bangumi",
        })
        .execute();
      return { ...ctx, toolReplies, parentId: parent.id, prompt: () => systemPrompt };
    }
    return { ...ctx, toolReplies, parentId: null, prompt: () => systemPrompt };
  }

  test("an entry of unknown episode count is placed on its parent's season its title names (#394)", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId, prompt } = await setupUnknownCount({
      parent: true,
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(prompt()).toContain("An episode count of 0 means");
    expect(toolReplies[0]).not.toMatchObject({ error: "SEASON_NOT_PLACEABLE" });
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select(["segments.season", "segments.episode_start", "segments.baseline"])
      .where("associations.namespace", "=", "bangumi")
      .where("associations.native_id", "=", "499980")
      .execute();
    expect(segments).toEqual([{ season: 3, episode_start: 1, baseline: "tmdb" }]);
  });

  test("an entry of unknown episode count is not placed on a series no media holds (#394)", async () => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupUnknownCount({ parent: false });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  // #463: the exploration gate places a Douban entry by its premiere (ADR 0009), as the merge does.
  // 「笑有新生2026」 (39121871, 0 集, from 2026-11-07) is tv:306845's S2 「2026」, whose E1 aired that
  // day; 「创造营2020」 (34456006, 10 期, from 2020-05-02) is tv:102964's S3 「创造营2020」, 19 parts
  // 「第1期（上）」… from that day. Neither count, year nor title places them by the older rules.
  interface PremiereGateCase {
    /** The parent's own Douban entry on a season, for `parent` (#551). */
    holds?: { doubanId: string; title: string; season: number; episodes: number; pubdate: string };
    doubanId: string;
    title: string;
    year: number;
    episodes: number;
    pubdate: string[];
    cast: string[];
    /** TMDB's cast, when it differs from Douban's. */
    tmdbCast?: string[];
    tvId: number;
    seriesName: string;
    /** Douban's original title, TMDB's original name and the parent's title, when set. */
    originalTitle?: string;
    seriesOriginalName?: string;
    parentTitle?: string;
    /** TMDB's seasons: number, name, air date, and each episode's name and air date. */
    seasons: Array<{ season: number; name: string; episodes: Array<[string, string | null]> }>;
    submitSeason: number;
    /** TMDB's searches run over several pages: what they return may hide a rival. */
    searchCutShort?: boolean;
  }
  const XIAOYOU: PremiereGateCase = {
    doubanId: "39121871",
    title: "笑有新生2026",
    year: 2026,
    episodes: 0,
    pubdate: ["2026-11-07(中国大陆)"],
    cast: ["叶童", "沈腾", "贾冰"],
    tvId: 306845,
    seriesName: "笑有新生",
    seasons: [
      {
        season: 1,
        name: "第 1 季",
        episodes: Array.from({ length: 10 }, (_, i): [string, string | null] => [
          `第${i + 1}期`,
          new Date(Date.UTC(2025, 10, 29 + 7 * i)).toISOString().slice(0, 10),
        ]),
      },
      {
        season: 2,
        name: "2026",
        episodes: [
          ["第1期：于洋放飞自我模仿猩猩", "2026-11-07"],
          ["第2期", "2026-11-14"],
          ["第3期", "2026-11-21"],
        ],
      },
    ],
    submitSeason: 2,
  };
  const CHUANG_PARTS = Array.from({ length: 9 }, (_, i) => i + 1).flatMap(
    (n): Array<[string, string | null]> => [
      [`第${n}期（上）`, new Date(Date.UTC(2020, 4, 2 + 7 * (n - 1))).toISOString().slice(0, 10)],
      [`第${n}期（下）`, new Date(Date.UTC(2020, 4, 3 + 7 * (n - 1))).toISOString().slice(0, 10)],
    ],
  );
  const CHUANG: PremiereGateCase = {
    doubanId: "34456006",
    title: "创造营2020",
    year: 2020,
    episodes: 10,
    pubdate: ["2020-05-02(中国大陆)"],
    cast: ["黄子韬", "鹿晗", "毛不易"],
    tvId: 102964,
    seriesName: "创造营2019",
    seasons: [
      {
        season: 1,
        name: "创造营2019",
        episodes: Array.from({ length: 12 }, (_, i): [string, string | null] => [
          `第${i + 1}期`,
          new Date(Date.UTC(2019, 3, 6 + 7 * i)).toISOString().slice(0, 10),
        ]),
      },
      {
        season: 3,
        name: "创造营2020",
        episodes: [...CHUANG_PARTS, ["第10期：硬糖少女303成团之夜", "2020-07-04"]],
      },
    ],
    submitSeason: 3,
  };

  async function setupPremiereGate(c: PremiereGateCase, options: { parent: boolean }) {
    const toolReplies: unknown[] = [];
    let systemPrompt = "";
    const ctx = await setup({
      baseline: "douban",
      type: "tv",
      title: c.title,
      originalTitle: c.originalTitle ?? null,
      year: c.year,
      seasons: [{ season: 1, episodeCount: c.episodes, airYear: c.year }],
      externalIds: [],
      doubanAssociation: c.doubanId,
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.endsWith(`/subject/${c.doubanId}`))
          return json(request.url, {
            title: c.title,
            ...(c.originalTitle ? { original_title: c.originalTitle } : {}),
            year: String(c.year),
            is_tv: true,
            subtype: "tv",
            episodes_count: c.episodes,
            pubdate: c.pubdate,
            actors: c.cast.map((name) => ({ name })),
          });
        if (
          c.holds &&
          url.hostname === "frodo.douban.com" &&
          url.pathname.endsWith(`/subject/${c.holds.doubanId}`)
        )
          return json(request.url, {
            title: c.holds.title,
            year: String(c.year),
            is_tv: true,
            subtype: "tv",
            episodes_count: c.holds.episodes,
            pubdate: [c.holds.pubdate],
          });
        if (request.namespace !== "tmdb") return null;
        if (url.pathname.endsWith("/search/tv"))
          return json(request.url, {
            results: [],
            ...(c.searchCutShort ? { total_pages: 3 } : {}),
          });
        const episodeIds = new RegExp(`/tv/${c.tvId}/season/\\d+/episode/\\d+/external_ids$`);
        if (episodeIds.test(url.pathname)) return json(request.url, { imdb_id: null });
        const season = new RegExp(`/tv/${c.tvId}/season/(\\d+)$`).exec(url.pathname);
        if (season) {
          const listed = c.seasons.find((s) => s.season === Number(season[1]));
          return json(request.url, {
            episodes: (listed?.episodes ?? []).map(([name, airDate], i) => ({
              episode_number: i + 1,
              name,
              air_date: airDate,
            })),
          });
        }
        if (url.pathname.endsWith(`/tv/${c.tvId}`))
          return json(request.url, {
            id: c.tvId,
            name: c.seriesName,
            original_name: c.seriesOriginalName ?? c.seriesName,
            first_air_date: c.seasons[0]!.episodes[0]![1],
            seasons: c.seasons.map((s) => ({
              season_number: s.season,
              name: s.name,
              episode_count: s.episodes.length,
              air_date: s.episodes[0]![1],
            })),
            credits: { cast: (c.tmdbCast ?? c.cast).map((name) => ({ name })) },
            external_ids: {},
          });
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        if (!systemPrompt) systemPrompt = String(request.messages[0]?.content);
        return toolReplies.length === 0
          ? callTool("submit_tmdb_id", { nativeId: `tv:${c.tvId}`, season: c.submitSeason })
          : callTool("mark_not_found", { reason: "not placeable" });
      },
    });
    if (!options.parent) return { ...ctx, toolReplies, parentId: null, prompt: () => systemPrompt };
    const parent = await ctx.testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: c.parentTitle ?? c.seriesName,
        ...(c.seriesOriginalName ? { original_title: c.seriesOriginalName } : {}),
        year: Number(c.seasons[0]!.episodes[0]![1]!.slice(0, 4)),
        seasons: JSON.stringify(
          c.seasons.map((s) => ({
            season: s.season,
            episodeCount: s.episodes.length,
            airYear: Number(s.episodes[0]![1]!.slice(0, 4)),
          })),
        ),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: `tv:${c.tvId}`,
        status: "confirmed",
        is_external_id: true,
        source: "agent",
      })
      .execute();
    const entry = await ctx.testDb.writeDb
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", ctx.mediaId)
      .where("namespace", "=", "douban")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("segments")
      .values({
        association_id: entry.id,
        season: 1,
        episode_start: 1,
        episode_end: c.episodes > 0 ? c.episodes : null,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    if (c.holds) {
      const held = await ctx.testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "douban",
          native_id: c.holds.doubanId,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await ctx.testDb.writeDb
        .insertInto("segments")
        .values({
          association_id: held.id,
          season: c.holds.season,
          episode_start: 1,
          episode_end: c.holds.episodes,
          target_episode_start: 1,
          baseline: "tmdb",
        })
        .execute();
    }
    return { ...ctx, toolReplies, parentId: parent.id, prompt: () => systemPrompt };
  }

  test.each([
    ["笑有新生2026", XIAOYOU],
    ["创造营2020", CHUANG],
  ])(
    "%s passes the season gate by its premiere on the parent's series (#463)",
    async (_title, c) => {
      const { testDb, mediaId, runJobs, toolReplies, parentId, prompt } = await setupPremiereGate(
        c,
        { parent: true },
      );
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(prompt()).toContain("premiere date");
      // The submission concluded the session: no refusal came back to the model.
      expect(toolReplies).toEqual([]);
      const row = await testDb.readDb
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", mediaId)
        .executeTakeFirstOrThrow();
      expect(row.merged_into_media_id).toBe(parentId);
      const segments = await testDb.readDb
        .selectFrom("segments")
        .innerJoin("associations", "associations.id", "segments.association_id")
        .select(["segments.season", "segments.episode_start", "segments.baseline"])
        .where("associations.namespace", "=", "douban")
        .where("associations.native_id", "=", c.doubanId)
        .execute();
      expect(segments).toEqual([{ season: c.submitSeason, episode_start: 1, baseline: "tmdb" }]);
    },
  );

  test("a premiere places nothing on a series no media holds (#463)", async () => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(XIAOYOU, {
      parent: false,
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a premiere on another season than the submitted one, or on none, is no placement (#463)", async () => {
    // Submitted as S1: the premiere is S2's E1.
    const other = await setupPremiereGate({ ...XIAOYOU, submitSeason: 1 }, { parent: true });
    expect(await other.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(other.toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    // A premiere no episode 1 aired on, with no count or name to go by either.
    const none = await setupPremiereGate(
      { ...XIAOYOU, pubdate: ["2026-11-14(中国大陆)"] },
      { parent: true },
    );
    expect(await none.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(none.toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
  });

  test("a premiere on the day the parent's season began is identity evidence (#472)", async () => {
    // 「笑有新生2026」 (0 集): TMDB lists none of Douban's cast, the title is not the series' own,
    // and no count can match. The parent's confirmed link and the premiere on S2's E1 are enough.
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(
      { ...XIAOYOU, tmdbCast: ["另一位演员", "又一位演员"] },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
  });

  test("a premiere that day is no identity evidence for another title (#472)", async () => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(
      { ...XIAOYOU, title: "另一档喜剧综艺2026", tmdbCast: ["另一位演员", "又一位演员"] },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "title_mismatch",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a preview days before the season began places it, but is no identity evidence (#472, #475)", async () => {
    // Douban dates it 2026-11-03, four days before S2's E1, and counts 5 期 with the preview: the
    // gate places it on S2's 4 episodes, the whole season, but only a premiere on E1's day stands
    // in for identity.
    const [s1, s2] = XIAOYOU.seasons;
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(
      {
        ...XIAOYOU,
        episodes: 5,
        pubdate: ["2026-11-03(中国大陆)"],
        tmdbCast: ["另一位演员", "又一位演员"],
        seasons: [s1!, { ...s2!, episodes: [...s2!.episodes, ["第4期", "2026-11-28"]] }],
      },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "insufficient_identity_evidence",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a preview on an entry of unknown count places nothing: its positions aren't TMDB's (#475)", async () => {
    // 0 集: no whole-season mapping can be checked, and one to one would map S2's E1 to the preview.
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(
      { ...XIAOYOU, pubdate: ["2026-11-03(中国大陆)"], tmdbCast: ["另一位演员", "又一位演员"] },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  // #474: 「切尔诺贝利·禁区-无人原样而归 第二季」 (Douban 26979223, 2017, 8 集) is tv:64542's S2
  // (2017, 8), whose parent 「切尔诺贝利·禁区-无人原样而归」 holds it confirmed. TMDB calls the series
  // 「切尔诺贝利：禁区」, without Douban's subtitle; both originals are 「Чернобыль. Зона отчуждения」.
  async function setupChernobyl(tmdb: { name: string; originalName: string; s2Year?: number }) {
    const toolReplies: unknown[] = [];
    const ctx = await setup({
      baseline: "douban",
      type: "tv",
      title: "切尔诺贝利·禁区-无人原样而归 第二季",
      originalTitle: "чернобыль зона отчуждения 2 сезон",
      year: 2017,
      seasons: [{ season: 1, episodeCount: 8, airYear: 2017 }],
      externalIds: [],
      doubanAssociation: "26979223",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.endsWith("/subject/26979223"))
          return json(request.url, {
            title: "切尔诺贝利·禁区-无人原样而归 第二季",
            original_title: "чернобыль зона отчуждения 2 сезон",
            year: "2017",
            is_tv: true,
            subtype: "tv",
            episodes_count: 8,
            actors: [{ name: "康斯坦丁·达维多夫" }, { name: "谢尔盖·罗曼诺维奇" }],
          });
        if (request.namespace !== "tmdb") return null;
        if (url.pathname.endsWith("/search/tv")) return json(request.url, { results: [] });
        if (url.pathname.endsWith("/tv/64542"))
          return json(request.url, {
            id: 64542,
            name: tmdb.name,
            original_name: tmdb.originalName,
            first_air_date: "2014-10-20",
            seasons: [
              { season_number: 1, name: "第 1 季", episode_count: 8, air_date: "2014-10-20" },
              {
                season_number: 2,
                name: "第 2 季",
                episode_count: 8,
                air_date: `${tmdb.s2Year ?? 2017}-04-24`,
              },
            ],
            credits: { cast: [{ name: "Konstantin Davydov" }, { name: "Sergey Romanovich" }] },
            external_ids: {},
          });
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") {
          toolReplies.push(JSON.parse(last.content));
          return callTool("mark_not_found", { reason: "rejected" });
        }
        return callTool("submit_tmdb_id", { nativeId: "tv:64542", season: 2 });
      },
    });
    const parent = await ctx.testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "切尔诺贝利·禁区-无人原样而归",
        original_title: "Чернобыль. Зона отчуждения",
        year: 2014,
        seasons: JSON.stringify([
          { season: 1, episodeCount: 8, airYear: 2014 },
          { season: 2, episodeCount: 8, airYear: tmdb.s2Year ?? 2017 },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: "tv:64542",
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();
    const mergedInto = async () =>
      (
        await ctx.testDb.readDb
          .selectFrom("media")
          .select("merged_into_media_id")
          .where("id", "=", ctx.mediaId)
          .executeTakeFirstOrThrow()
      ).merged_into_media_id;
    return { ...ctx, parentId: parent.id, toolReplies, mergedInto };
  }

  test("a season whose title adds a subtitle to TMDB's joins its parent's series (#474)", async () => {
    const { runJobs, toolReplies, parentId, mergedInto } = await setupChernobyl({
      name: "切尔诺贝利：禁区",
      originalName: "Чернобыль. Зона отчуждения",
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
  });

  test("the same original title without the season marker is a near title too (#474)", async () => {
    // TMDB's Chinese title shares nothing with Douban's: the originals alone tell them one show.
    const { runJobs, toolReplies, parentId, mergedInto } = await setupChernobyl({
      name: "禁区",
      originalName: "Чернобыль. Зона отчуждения",
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
  });

  test("another title, or a near one whose season is of another year, is still refused (#474)", async () => {
    const other = await setupChernobyl({ name: "无人生还", originalName: "Никто не вернётся" });
    expect(await other.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(other.toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "title_mismatch",
    });
    expect(await other.mergedInto()).toBeNull();
    // S2 of 2019: the season doesn't place, so the near title proves nothing.
    const era = await setupChernobyl({
      name: "切尔诺贝利：禁区",
      originalName: "Чернобыль. Зона отчуждения",
      s2Year: 2019,
    });
    expect(await era.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(era.toolReplies[0]).toMatchObject({ ok: false });
    expect(await era.mergedInto()).toBeNull();
  });

  // #482: 「来吧！营业中2：星之沙龙」 (Douban 36083360, 2023, 17 集) is tv:196493's S2 (2023, 17), whose
  // parent 「来吧！营业中」 holds it confirmed: the season number comes before the subtitle.
  const COME_ON_OPEN = {
    id: 196_493,
    name: "来吧！营业中",
    originalName: "來吧！營業中",
    seasons: [
      [1, 20, 2022],
      [2, 17, 2023],
    ] satisfies SeriesSeason[],
  };
  const comeOnOpen2 = {
    title: "来吧！营业中2：星之沙龙",
    originalTitle: "來吧！營業中2：星之沙龍",
    douban: "36083360",
    entry: { year: 2023, episodes: 17 },
    series: COME_ON_OPEN,
    submit: { nativeId: "tv:196493", season: 2 },
  };

  test("a season numbered before its subtitle joins its parent's series (#482): 来吧！营业中2：星之沙龙", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId, mergedInto } =
      await setupNumberedSeason({ ...comeOnOpen2, parent: true });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test.each<[string, Parameters<typeof setupNumberedSeason>[0]]>([
    ["no media holds the series", { ...comeOnOpen2, parent: false }],
    [
      // Illustrative: a near-named show whose titles differ once the season number is gone.
      "titles and originals differ without the season number",
      {
        ...comeOnOpen2,
        series: { ...COME_ON_OPEN, name: "来吧！开张中", originalName: "來吧！開張中" },
        parent: true,
      },
    ],
    [
      // Illustrative: the number before the subtitle is not the season submitted.
      "the number before the subtitle names another season",
      {
        ...comeOnOpen2,
        title: "来吧！营业中3：星之沙龙",
        originalTitle: "來吧！營業中3：星之沙龍",
        parent: true,
      },
    ],
  ])("a season numbered before its subtitle is still refused when %s (#482)", async (_, sample) => {
    const { testDb, mediaId, runJobs, toolReplies, mergedInto } = await setupNumberedSeason(sample);
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "title_mismatch",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #527: TMDB names the season as Douban titles its entry; the series' title is only 「奇妙萌可」.
  // Episode dates are illustrative; the entry has no full premiere date, so its count places it.
  const dated = (count: number, year: number) =>
    Array.from({ length: count }, (_, i): [string, string | null] => [
      `第${i + 1}集`,
      new Date(Date.UTC(year, 2, 1 + i)).toISOString().slice(0, 10),
    ]);
  const TEENIEPING: PremiereGateCase = {
    doubanId: "38931172",
    title: "奇妙萌可之奇迹公主",
    year: 2026,
    episodes: 26,
    pubdate: ["2026(中国大陆)"],
    cast: [],
    tvId: 136915,
    seriesName: "奇妙萌可",
    seriesOriginalName: "캐치! 티니핑",
    seasons: [
      { season: 1, name: "第 1 季", episodes: dated(52, 2020) },
      { season: 6, name: "奇妙萌可魔法守护者", episodes: dated(26, 2025) },
      { season: 7, name: "奇妙萌可之奇迹公主", episodes: dated(26, 2026) },
    ],
    submitSeason: 7,
  };
  const STAR_ACADEMY: PremiereGateCase = {
    ...TEENIEPING,
    doubanId: "34841442",
    title: "星学院3之潘朵拉秘境",
    year: 2017,
    pubdate: ["2017(中国大陆)"],
    tvId: 127946,
    seriesName: "星学院",
    seriesOriginalName: "星学院",
    seasons: [
      { season: 1, name: "魔法礼服", episodes: dated(26, 2015) },
      { season: 2, name: "月灵手环", episodes: dated(26, 2016) },
      { season: 3, name: "潘朵拉秘境", episodes: dated(26, 2017) },
      { season: 4, name: "明日传说", episodes: dated(26, 2018) },
    ],
    submitSeason: 3,
  };
  const mergedMedia = async (testDb: Awaited<ReturnType<typeof setup>>["testDb"], id: string) =>
    (
      await testDb.readDb
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).merged_into_media_id;

  test.each<[PremiereGateCase]>([[TEENIEPING], [STAR_ACADEMY]])(
    "an entry titled as TMDB names its season joins the parent's series (#527): $title",
    async (sample) => {
      const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(sample, {
        parent: true,
      });
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies).toEqual([]);
      expect(await mergedMedia(testDb, mediaId)).toBe(parentId);
    },
  );

  // Illustrative variations of the two entries.
  const renameSeason = (c: PremiereGateCase, season: number, name: string): PremiereGateCase => ({
    ...c,
    seasons: c.seasons.map((s) => (s.season === season ? { ...s, name } : s)),
  });
  test.each<[string, PremiereGateCase, boolean]>([
    ["no media holds the series", TEENIEPING, false],
    ["TMDB names the season by its number", renameSeason(TEENIEPING, 7, "第 7 季"), true],
    ["the title has another subtitle", { ...TEENIEPING, title: "奇妙萌可之魔法笑园" }, true],
    ["the title numbers another season", { ...STAR_ACADEMY, title: "星学院5之潘朵拉秘境" }, true],
    [
      "two seasons have the name",
      renameSeason({ ...STAR_ACADEMY, title: "星学院之潘朵拉秘境" }, 4, "潘朵拉秘境"),
      true,
    ],
  ])("a season's TMDB name is no title match when %s (#527)", async (_, sample, parent) => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(sample, { parent });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "title_mismatch",
    });
    expect(await mergedMedia(testDb, mediaId)).toBeNull();
  });

  // #482: 「玉琳成长日记3」 (Douban 2907218, 50 集 from 2006-03-05, original 「반올림3」) is tv:52723's
  // S3 「玉琳成长日记」 (51 episodes, E1 2006-03-05; original 「성장드라마 반올림#」), whose parent
  // 「玉琳成长日记1」 holds it confirmed. The title ends in the bare season number; TMDB counts one
  // episode more (#291). Episode dates past each season's first are illustrative weekly ones.
  const weekly = (count: number, from: [number, number, number]) =>
    Array.from({ length: count }, (_, i): [string, string | null] => [
      `第${i + 1}集`,
      new Date(Date.UTC(from[0], from[1] - 1, from[2] + 7 * i)).toISOString().slice(0, 10),
    ]);
  const SHARP3: PremiereGateCase = {
    doubanId: "2907218",
    title: "玉琳成长日记3",
    originalTitle: "반올림3",
    year: 2006,
    episodes: 50,
    pubdate: ["2006-03-05(韩国)"],
    cast: ["高雅拉", "朴泰仁"],
    tvId: 52723,
    seriesName: "玉琳成长日记",
    seriesOriginalName: "성장드라마 반올림#",
    parentTitle: "玉琳成长日记1",
    seasons: [
      { season: 1, name: "第 1 季", episodes: weekly(64, [2003, 11, 29]) },
      { season: 2, name: "第 2 季", episodes: weekly(50, [2005, 3, 6]) },
      { season: 3, name: "第 3 季", episodes: weekly(51, [2006, 3, 5]) },
    ],
    submitSeason: 3,
  };

  test("a season titled with a bare trailing number joins its parent's series (#482): 玉琳成长日记3", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(SHARP3, {
      parent: true,
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
  });

  test.each<[string, PremiereGateCase, object]>([
    [
      // Illustrative: TMDB's S3 counts far more episodes than the entry's 50.
      "the placed season counts other episodes",
      {
        ...SHARP3,
        seasons: [
          ...SHARP3.seasons.slice(0, 2),
          { season: 3, name: "第 3 季", episodes: weekly(80, [2006, 3, 5]) },
        ],
      },
      { ok: false },
    ],
    [
      // Illustrative: TMDB's S3 aired a year later than the entry.
      "the placed season is of another year",
      {
        ...SHARP3,
        seasons: [
          ...SHARP3.seasons.slice(0, 2),
          { season: 3, name: "第 3 季", episodes: weekly(51, [2007, 3, 4]) },
        ],
      },
      { ok: false },
    ],
    [
      // Illustrative: a near-named show whose titles differ once the season number is gone.
      "titles and originals differ without the season number",
      {
        ...SHARP3,
        seriesName: "玉琳日记",
        seriesOriginalName: "반짝반짝",
        parentTitle: "玉琳日记",
      },
      { ok: false, error: "IDENTITY_CHECK_FAILED", reason: "title_mismatch" },
    ],
  ])(
    "a season titled with a bare trailing number is still refused when %s (#482)",
    async (_, c, reply) => {
      const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(c, {
        parent: true,
      });
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies[0]).toMatchObject(reply);
      const row = await testDb.readDb
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", mediaId)
        .executeTakeFirstOrThrow();
      expect(row.merged_into_media_id).toBeNull();
    },
  );

  // #497: 「海底小纵队 第三季」 (Douban 26952865, The Octonauts Season 3, 2014, 20 集) is tv:37472's
  // S3 (20 episodes from 2013-09-04, aired on into 2014), whose parent 「海底小纵队」 holds it
  // confirmed. Douban dates it by its Chinese run, a year after TMDB's first episode. The Douban
  // premiere date and the episode dates past each season's first are illustrative.
  const OCTONAUTS3: PremiereGateCase = {
    doubanId: "26952865",
    title: "海底小纵队 第三季",
    originalTitle: "The Octonauts Season 3",
    year: 2014,
    episodes: 20,
    pubdate: ["2014-07-01(中国大陆)"],
    cast: ["西蒙·格林诺", "保罗·帕纳赫", "杰米·奥德"],
    tvId: 37472,
    seriesName: "海底小纵队",
    seriesOriginalName: "Octonauts",
    seasons: [
      { season: 1, name: "第 1 季", episodes: weekly(50, [2010, 10, 4]) },
      { season: 2, name: "第 2 季", episodes: weekly(22, [2012, 11, 19]) },
      { season: 3, name: "第 3 季", episodes: weekly(20, [2013, 9, 4]) },
      { season: 4, name: "第 4 季", episodes: weekly(24, [2015, 9, 23]) },
    ],
    submitSeason: 3,
  };

  test("a named season a year off its TMDB season at the same count joins its parent's series (#497): 海底小纵队 第三季", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(
      OCTONAUTS3,
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select(["segments.season", "segments.episode_start", "segments.episode_end"])
      .where("associations.namespace", "=", "douban")
      .where("associations.native_id", "=", OCTONAUTS3.doubanId)
      .where("associations.media_id", "=", parentId!)
      .execute();
    expect(segments).toEqual([{ season: 3, episode_start: 1, episode_end: 20 }]);
  });

  // #517: 「字母积木 第二季」 (Douban 35307480, Alphablocks Season 2, 2012, 26 集) is tv:32037's S2
  // (2011, 26), though S3 (2012, 26) alone shares its year and count; the parent 「字母积木 第三季」
  // holds the series confirmed. The episode dates and the Douban premiere date are illustrative.
  const ALPHABLOCKS2: PremiereGateCase = {
    doubanId: "35307480",
    title: "字母积木 第二季",
    originalTitle: "Alphablocks Season 2",
    year: 2012,
    episodes: 26,
    pubdate: ["2012-09-01(中国大陆)"],
    cast: ["Teresa Gallagher", "Joe Sugg", "Clive Wood"],
    tvId: 32037,
    seriesName: "字母积木",
    seriesOriginalName: "Alphablocks",
    parentTitle: "字母积木 第三季",
    seasons: [
      { season: 1, name: "第 1 季", episodes: weekly(26, [2010, 1, 18]) },
      { season: 2, name: "第 2 季", episodes: weekly(26, [2011, 1, 10]) },
      { season: 3, name: "第 3 季", episodes: weekly(26, [2012, 3, 5]) },
    ],
    submitSeason: 2,
  };

  test("a season both titles name joins its parent's series there, not on the season of its year and count (#517): 字母积木 第二季", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(
      ALPHABLOCKS2,
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select(["segments.season", "segments.episode_start", "segments.episode_end"])
      .where("associations.namespace", "=", "douban")
      .where("associations.native_id", "=", ALPHABLOCKS2.doubanId)
      .where("associations.media_id", "=", parentId!)
      .execute();
    expect(segments).toEqual([{ season: 2, episode_start: 1, episode_end: 26 }]);
  });

  test("a season only its title names is not placed on the season of its year and count (#517)", async () => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(
      { ...ALPHABLOCKS2, originalTitle: "Alphablocks", submitSeason: 3 },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false });
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBeNull();
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test.each<[string, PremiereGateCase, { parent: boolean }]>([
    ["no media holds the series", OCTONAUTS3, { parent: false }],
    [
      // Illustrative: TMDB's S3 aired two years before the entry.
      "the named season is two years off",
      {
        ...OCTONAUTS3,
        seasons: [
          ...OCTONAUTS3.seasons.slice(0, 2),
          { season: 3, name: "第 3 季", episodes: weekly(20, [2012, 12, 3]) },
          OCTONAUTS3.seasons[3]!,
        ],
      },
      { parent: true },
    ],
    [
      // Illustrative: TMDB's S3 counts other episodes than the entry's 20.
      "the named season counts other episodes",
      {
        ...OCTONAUTS3,
        seasons: [
          ...OCTONAUTS3.seasons.slice(0, 2),
          { season: 3, name: "第 3 季", episodes: weekly(26, [2013, 9, 4]) },
          OCTONAUTS3.seasons[3]!,
        ],
      },
      { parent: true },
    ],
    [
      // Illustrative: S4 aired in the entry's year, so the year no longer points to S3 alone, and
      // only the title names the season (both titles naming it outweigh the year, #517).
      "a neighbouring season aired in the entry's year",
      {
        ...OCTONAUTS3,
        originalTitle: "The Octonauts",
        seasons: [
          ...OCTONAUTS3.seasons.slice(0, 3),
          { season: 4, name: "第 4 季", episodes: weekly(24, [2014, 9, 22]) },
        ],
      },
      { parent: true },
    ],
    [
      // Illustrative: the title names no season, only a bare number.
      "the title names no season explicitly",
      { ...OCTONAUTS3, title: "海底小纵队3", originalTitle: "The Octonauts 3" },
      { parent: true },
    ],
  ])("a named season a year off is still refused when %s (#497)", async (_, c, options) => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(c, options);
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false });
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBeNull();
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  // #596: 「亚森·罗宾 第四季」 (37246676, Lupin Season 4, 8 集) is Part 4, which TMDB lists as
  // tv:96677's S3 「Part 4」: its S1 holds Part 1 and 2, and it has no season 4. Refused as
  // premiere_title_season_conflict when submitted as season 3.
  const LUPIN4: PremiereGateCase = {
    doubanId: "37246676",
    title: "亚森·罗宾 第四季",
    originalTitle: "Lupin Season 4",
    year: 2026,
    episodes: 8,
    pubdate: ["2026-10-23(法国)"],
    cast: ["奥玛·希"],
    tmdbCast: ["Omar Sy"],
    tvId: 96677,
    seriesName: "Lupin",
    seasons: [
      { season: 1, name: "第 1 季", episodes: weekly(10, [2021, 1, 8]) },
      { season: 2, name: "Part 3", episodes: weekly(7, [2023, 10, 5]) },
      { season: 3, name: "Part 4", episodes: weekly(8, [2026, 10, 23]) },
    ],
    submitSeason: 3,
    // A search for 「Lupin」 runs over many pages.
    searchCutShort: true,
  };
  const lupinSeasons = (part4: Partial<PremiereGateCase["seasons"][number]>) => [
    ...LUPIN4.seasons.slice(0, 2),
    { ...LUPIN4.seasons[2]!, ...part4 },
  ];

  test.each<[string, PremiereGateCase]>([
    ["premiering with it", LUPIN4],
    ["with only a year on Douban", { ...LUPIN4, pubdate: ["2026"] }],
    ["named 「第 4 部分」", { ...LUPIN4, seasons: lupinSeasons({ name: "第 4 部分" }) }],
  ])("亚森·罗宾 第四季 joins its parent on TMDB's S3 「Part 4」, %s (#596)", async (_title, c) => {
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(c, {
      parent: true,
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select([
        "segments.season",
        "segments.episode_start",
        "segments.episode_end",
        "segments.baseline",
        "segments.needs_review",
      ])
      .where("associations.native_id", "=", c.doubanId)
      .execute();
    expect(segments).toEqual([
      { season: 3, episode_start: 1, episode_end: 8, baseline: "tmdb", needs_review: false },
    ]);
  });

  test.each<[string, PremiereGateCase, { parent: boolean }]>([
    [
      "is named for another part",
      { ...LUPIN4, seasons: lupinSeasons({ name: "Part 5" }) },
      { parent: true },
    ],
    [
      "has a longer name",
      { ...LUPIN4, seasons: lupinSeasons({ name: "Part 4: Finale" }) },
      { parent: true },
    ],
    [
      "has a generic name",
      { ...LUPIN4, seasons: lupinSeasons({ name: "第 3 季" }) },
      { parent: true },
    ],
    [
      "counts other episodes",
      { ...LUPIN4, seasons: lupinSeasons({ episodes: weekly(10, [2026, 10, 23]) }) },
      { parent: true },
    ],
    [
      "aired in another year",
      {
        ...LUPIN4,
        pubdate: ["2026"],
        seasons: lupinSeasons({ episodes: weekly(8, [2025, 10, 23]) }),
      },
      { parent: true },
    ],
    [
      "stands beside a season 4",
      {
        ...LUPIN4,
        seasons: [
          ...LUPIN4.seasons,
          { season: 4, name: "Part 5", episodes: weekly(8, [2026, 12, 23]) },
        ],
      },
      { parent: true },
    ],
    ["is on a series no media holds", LUPIN4, { parent: false }],
  ])("亚森·罗宾 第四季 is still refused when TMDB's S3 %s (#596)", async (_, c, options) => {
    const { testDb, mediaId, runJobs, toolReplies } = await setupPremiereGate(c, options);
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBeNull();
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a title naming another season than the premiere's is refused (#463)", async () => {
    // The premiere is S2's E1, the title says 第三季.
    const { runJobs, toolReplies } = await setupPremiereGate(
      { ...XIAOYOU, title: "笑有新生 第三季" },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "SEASON_NOT_PLACEABLE",
      reason: "premiere_title_season_conflict",
    });
  });

  // #551: 「护镖人 第七季」 (38931506, 84 集) is tv:327703's S7 (84), all seasons of 2026; Douban
  // dates it 2026-09-15, S8's (72) first day. Its count, not that date, is evidence of the series.
  const ESCORT_S7: PremiereGateCase = {
    doubanId: "38931506",
    title: "护镖人之无敌镖人，开局护送灭世帝女第七季",
    year: 2026,
    episodes: 84,
    pubdate: ["2026-09-15(中国大陆)"],
    cast: ["某演员"],
    tvId: 327703,
    seriesName: "护镖人",
    seriesOriginalName: "护镖人之无敌镖人，开局护送灭世帝女！",
    seasons: (
      [
        [1, 94, "2026-05-24"],
        [7, 84, "2026-08-25"],
        [8, 72, "2026-09-15"],
      ] as const
    ).map(([season, count, date]) => ({
      season,
      name: `第 ${season} 季`,
      episodes: Array.from({ length: count }, (_, i): [string, string] => [`第 ${i + 1} 集`, date]),
    })),
    submitSeason: 7,
  };
  test("the season its title names at its exact count wins over the premiere's (#551)", async () => {
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(ESCORT_S7, {
      parent: true,
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);
    const segments = await testDb.readDb
      .selectFrom("segments")
      .innerJoin("associations", "associations.id", "segments.association_id")
      .select(["segments.season", "segments.episode_start", "segments.baseline"])
      .where("associations.native_id", "=", ESCORT_S7.doubanId)
      .execute();
    expect(segments).toEqual([{ season: 7, episode_start: 1, baseline: "tmdb" }]);

    // Submitted as the premiere's own season, it is no placement.
    const other = await setupPremiereGate({ ...ESCORT_S7, submitSeason: 8 }, { parent: true });
    expect(await other.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(other.toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
  });

  // #551: 「持械入宋：第四季」 (38903414) is dated 2026-09-10, tv:336651's S3's first day, both
  // seasons of 100 episodes. The parent's entry there is 「第三季」, so its title says S4.
  const ARMED_S4: PremiereGateCase = {
    doubanId: "38903414",
    title: "持械入宋：第四季",
    year: 2026,
    episodes: 100,
    pubdate: ["2026-09-10(中国大陆)"],
    cast: ["某演员"],
    tvId: 336651,
    seriesName: "持械入宋",
    seasons: (
      [
        [2, "2026-08-22"],
        [3, "2026-09-10"],
        [4, "2026-09-16"],
      ] as const
    ).map(([season, date]) => ({
      season,
      name: `第 ${season} 季`,
      episodes: Array.from({ length: 100 }, (_, i): [string, string] => [`第 ${i + 1} 集`, date]),
    })),
    submitSeason: 4,
  };
  test("the season named at one count wins only beside the entry the date is of (#551)", async () => {
    const holds = {
      doubanId: "38650437",
      title: "持械入宋：第三季",
      season: 3,
      episodes: 100,
      pubdate: "2026-09-01(中国大陆)",
    };
    const { testDb, mediaId, runJobs, toolReplies, parentId } = await setupPremiereGate(
      { ...ARMED_S4, holds },
      { parent: true },
    );
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(parentId);

    const alone = await setupPremiereGate(ARMED_S4, { parent: true });
    expect(await alone.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(alone.toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
  });

  // #435: TMDB names two same-year, same-count seasons 「第 5 季 夏篇」 and 「第 5 季 秋冬篇」
  // (tv:202396 「晚酌的流派」); Douban writes the second 「晚酌的流派5：秋・冬篇」. Only the season
  // number and subtitle together tell the two apart.
  async function setupNumberedSeasonName(title: string) {
    const toolReplies: unknown[] = [];
    const ctx = await setup({
      baseline: "bangumi",
      type: "tv",
      title,
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499970",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499970")) {
          return json(request.url, {
            id: 499970,
            type: 2,
            name: title,
            eps: 10,
            infobox: [{ key: "动画制作", value: "Example Studio" }],
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        if (url.pathname.endsWith("/tv/202396")) {
          return json(request.url, {
            id: 202396,
            name: "晚酌的流派",
            original_name: "晩酌の流儀",
            first_air_date: "2022-07-01",
            seasons: [
              { season_number: 1, name: "第 1 季", episode_count: 8, air_date: "2022-07-01" },
              { season_number: 4, name: "第 4 季 夏篇", episode_count: 20, air_date: "2025-07-04" },
              {
                season_number: 5,
                name: "第 4 季 秋冬篇",
                episode_count: 20,
                air_date: "2025-10-03",
              },
              { season_number: 6, name: "第 5 季 夏篇", episode_count: 10, air_date: "2026-07-03" },
              {
                season_number: 7,
                name: "第 5 季 秋冬篇",
                episode_count: 10,
                air_date: "2026-10-03",
              },
            ],
            production_companies: [{ name: "Example Studio" }],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        return toolReplies.length === 0
          ? callTool("submit_tmdb_id", { nativeId: "tv:202396", season: 7 })
          : callTool("mark_not_found", { reason: "not placeable" });
      },
    });
    const parent = await ctx.testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "晚酌的流派",
        year: 2022,
        seasons: JSON.stringify([
          { season: 1, episodeCount: 8, airYear: 2022 },
          { season: 4, episodeCount: 20, airYear: 2025 },
          { season: 5, episodeCount: 20, airYear: 2025 },
          { season: 6, episodeCount: 10, airYear: 2026 },
          { season: 7, episodeCount: 10, airYear: 2026 },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: "tv:202396",
        status: "confirmed",
        is_external_id: true,
        source: "agent",
      })
      .execute();
    return { ...ctx, toolReplies, parentId: parent.id };
  }

  test("a submitted season TMDB names by the entry's season number and subtitle is placeable (#435)", async () => {
    const { runJobs, toolReplies } = await setupNumberedSeasonName("晚酌的流派5：秋・冬篇");
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).not.toMatchObject({ error: "SEASON_NOT_PLACEABLE" });
  });

  test("the subtitle alone names no season to submit (#435)", async () => {
    const { runJobs, toolReplies } = await setupNumberedSeasonName("晚酌的流派：秋・冬篇");
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
  });

  // #241: 牧神记 年番2 (Bangumi here, 52 episodes, 2025) is TMDB tv:236534 S1 E53–104 of a season
  // numbered on across years (115 episodes from 2024). 年番1 is already on the parent at E1–52.
  async function setupAnnual(
    invokeModel: FakeOutboundHandlers["invokeModel"],
    options: {
      title?: string;
      year?: number;
      year1Open?: boolean;
      /** 年番1's own episode count on its Bangumi association. */
      year1Count?: number;
      rival?: boolean;
      /** No media holds tv:236534 yet. */
      unclaimed?: boolean;
    } = {},
  ) {
    const title = options.title ?? "牧神记 年番2";
    const year = options.year ?? 2025;
    const ctx = await setup({
      baseline: "bangumi",
      type: "tv",
      title,
      originalTitle: null,
      year,
      seasons: [{ season: 1, episodeCount: 52, airYear: year }],
      externalIds: [],
      bangumiAssociation: "499991",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499991")) {
          return json(request.url, { id: 499991, type: 2, name: title, eps: 52 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        // A rival series with the same title, numbered on across the same years.
        const series = options.rival
          ? /\/tv\/(23653[45])(\/season\/1)?$/
          : /\/tv\/(236534)(\/season\/1)?$/;
        const hit = series.exec(url.pathname);
        if (hit?.[2]) {
          return json(request.url, {
            episodes: Array.from({ length: 115 }, (_, i) => ({
              episode_number: i + 1,
              name: `第${i + 1}话`,
              air_date: i < 52 ? "2024-12-01" : i < 104 ? "2025-10-19" : "2026-10-18",
            })),
          });
        }
        if (hit) {
          return json(request.url, {
            id: Number(hit[1]),
            name: "牧神记",
            original_name: "牧神记",
            first_air_date: "2024-10-27",
            seasons: [{ season_number: 1, episode_count: 115, air_date: "2024-10-27" }],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel,
    });
    const db = ctx.testDb.writeDb;
    const parent = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "牧神记",
        original_title: "牧神记",
        year: 2024,
        seasons: JSON.stringify([{ season: 1, episodeCount: 115, airYear: 2024 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (!options.unclaimed) {
      await db
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "tmdb",
          native_id: "tv:236534",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
    }
    const year1 = await db
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "bangumi",
        native_id: "499990",
        status: "confirmed",
        episode_count: options.year1Count ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: year1.id,
        season: 1,
        episode_start: 1,
        episode_end: options.year1Open ? null : 52,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();
    const orphanAssociation = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", ctx.mediaId)
      .where("namespace", "=", "bangumi")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: orphanAssociation.id,
        season: 1,
        episode_start: 1,
        episode_end: 52,
        target_episode_start: 1,
        baseline: "bangumi",
      })
      .execute();
    const mergedInto = async () =>
      (
        await ctx.testDb.readDb
          .selectFrom("media")
          .select("merged_into_media_id")
          .where("id", "=", ctx.mediaId)
          .executeTakeFirstOrThrow()
      ).merged_into_media_id;
    const segments = () =>
      ctx.testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
        .where("association_id", "=", orphanAssociation.id)
        .execute();
    const year1Segments = () =>
      ctx.testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end"])
        .where("association_id", "=", year1.id)
        .execute();
    return { ...ctx, parentId: parent.id, mergedInto, segments, year1Segments };
  }

  test("TMDB fallback places a 年番 on its parent's one season from the episode it starts at (#241)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    let systemPrompt = "";
    const ctx = await setupAnnual((request) => {
      const last = request.messages.at(-1);
      if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
      if (step === 0) systemPrompt = String(request.messages[0]?.content);
      step += 1;
      // First a range whose first episode aired in 2024, then the right one.
      return callTool("submit_tmdb_id", {
        nativeId: "tv:236534",
        season: 1,
        episodeStart: step === 1 ? 20 : 53,
      });
    });

    expect(await ctx.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(systemPrompt).toContain("episodeStart");
    expect(toolReplies[0]).toMatchObject({ ok: false, error: "EPISODE_RANGE_NOT_PLACEABLE" });
    expect(await ctx.mergedInto()).toBe(ctx.parentId);
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 53, episode_end: 104, baseline: "tmdb", needs_review: false },
    ]);
  });

  test("a 年番 merge blocked by 年番1's open end keeps the verified range on its alert (#241)", async () => {
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 }),
      { year1Open: true },
    );
    await ctx.runJobs();
    // 年番1 still claims S1 E1.. on the parent: E53–104 would overlap it, so nothing merges yet.
    expect(await ctx.mergedInto()).toBeNull();
    const alert = await ctx.testDb.readDb
      .selectFrom("review_alerts")
      .select("details")
      .where("media_id", "=", ctx.mediaId)
      .where("alert_type", "=", "agent_external_id_conflict")
      .executeTakeFirstOrThrow();
    expect(alert.details).toMatchObject({
      namespace: "tmdb",
      nativeId: "tv:236534",
      otherMediaId: ctx.parentId,
      autoMergeBlockedReason: "conflicting_catalog_association:bangumi",
      catalogEntryPlacement: { mediaId: ctx.mediaId, season: 1, firstEpisode: 53 },
    });
  });

  test("年番1's open end stops at its own episode count so the next 年番 merges after it (#249)", async () => {
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 }),
      { year1Open: true, year1Count: 52 },
    );
    await ctx.runJobs();
    expect(await ctx.mergedInto()).toBe(ctx.parentId);
    expect(await ctx.year1Segments()).toEqual([{ season: 1, episode_start: 1, episode_end: 52 }]);
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 53, episode_end: 104, baseline: "tmdb", needs_review: false },
    ]);
  });

  test("年番1's own episodes still reaching the placed 年番 keep the merge blocked (#249)", async () => {
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 }),
      { year1Open: true, year1Count: 60 },
    );
    await ctx.runJobs();
    expect(await ctx.mergedInto()).toBeNull();
    expect(await ctx.year1Segments()).toEqual([{ season: 1, episode_start: 1, episode_end: null }]);
  });

  test("once 年番1 is bounded, the convergence retry merges the blocked 年番3 with its saved range (#241)", async () => {
    // 年番3 (2026) of a show TMDB starts in 2024: only its range's first episode shares its year.
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 105 }),
      { title: "牧神记 年番3", year: 2026, year1Open: true },
    );
    await ctx.runJobs();
    expect(await ctx.mergedInto()).toBeNull();

    // The data fix bounds 年番1 to its own 52 episodes; the sweep then retries the saved alert.
    await ctx.testDb.writeDb
      .updateTable("segments")
      .set({ episode_end: 52 })
      .where("episode_end", "is", null)
      .where("association_id", "in", (eb) =>
        eb
          .selectFrom("associations")
          .select("id")
          .where("media_id", "=", ctx.parentId)
          .where("namespace", "=", "bangumi"),
      )
      .execute();
    const converged = await convergeDuplicateMedia(ctx.testDb.writeDb, {
      outbound: ctx.outbound,
      now: new Date(T0.getTime() + 7 * 86_400_000),
    });
    expect(converged.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: ctx.mediaId, targetMediaId: ctx.parentId }),
    ]);
    expect(await ctx.mergedInto()).toBe(ctx.parentId);
    // TMDB lists 115 episodes so far: placed on E105–156, flagged until the season catches up.
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 105, episode_end: 156, baseline: "tmdb", needs_review: true },
    ]);
  });

  test("a 年番 that takes an unclaimed series ID is placed on its verified range in TMDB coordinates (#241)", async () => {
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 105 }),
      { title: "牧神记 年番3", year: 2026, unclaimed: true },
    );
    const db = ctx.testDb.writeDb;
    await ensureExplorationAgentUser(db);
    const pending = await db
      .insertInto("change_requests")
      .values({
        status: "needs_review",
        submitter_user_id: EXPLORATION_AGENT_USER_ID,
        media_id: ctx.mediaId,
        target_external_key: "bangumi:499991",
        namespace: "bilibili",
        raw_native_id: "ss45969",
        native_id: "ss45969",
        segments: JSON.stringify([
          {
            season: 1,
            episodeStart: 1,
            episodeEnd: 52,
            targetEpisodeStart: 105,
            baseline: "bangumi",
            nonLinear: false,
            needsReview: false,
          },
        ]),
        evidence: JSON.stringify({ gate: { conflicts: [] } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await ctx.runJobs();
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:236534", source: "agent" },
    ]);
    expect(await ctx.mergedInto()).toBeNull();
    // TMDB lists 115 episodes so far: placed on E105–156, flagged until the season catches up.
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 105, episode_end: 156, baseline: "tmdb", needs_review: true },
    ]);
    // The series' season structure, so a TMDB refresh finds no changed season to flag.
    const media = await ctx.testDb.readDb
      .selectFrom("media")
      .select(["baseline", "seasons"])
      .where("id", "=", ctx.mediaId)
      .executeTakeFirstOrThrow();
    expect(media).toMatchObject({
      baseline: "tmdb",
      seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
    });
    const request = await ctx.testDb.readDb
      .selectFrom("change_requests")
      .select(["status", "segments"])
      .where("id", "=", pending.id)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      status: "pending_evidence",
      segments: [{ season: 1, episodeStart: 105, episodeEnd: 156, baseline: "tmdb" }],
    });
  });

  test("a 年番 with a locked association keeps its coordinates when it takes an unclaimed series ID", async () => {
    const ctx = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 105 }),
      { title: "牧神记 年番3", year: 2026, unclaimed: true },
    );
    // No automatic path moves a locked association (ADR 0004 §3).
    await ctx.testDb.writeDb
      .updateTable("associations")
      .set({ locked: true })
      .where("media_id", "=", ctx.mediaId)
      .where("namespace", "=", "bangumi")
      .execute();

    await ctx.runJobs();
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:236534", source: "agent" },
    ]);
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 1, episode_end: 52, baseline: "bangumi", needs_review: false },
    ]);
    expect(
      await ctx.testDb.readDb
        .selectFrom("media")
        .select(["baseline", "seasons"])
        .where("id", "=", ctx.mediaId)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ baseline: "bangumi", seasons: [{ season: 1, episodeCount: 52 }] });
  });

  test("a rival series that could hold the 年番 as well makes the range submission ambiguous (#241)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    const ctx = await setupAnnual(
      (request) => {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        step += 1;
        if (step === 1) return callTool("get_catalog_entry", { source: "tmdb", id: "tv:236535" });
        if (step === 2)
          return callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 });
        return callTool("mark_not_found", { reason: "two candidate series" });
      },
      { rival: true },
    );
    await ctx.runJobs();
    // The rival's title lacks 年番2 and it started in 2024, as the submitted series did: it is
    // judged with the same range evidence, not ruled out by its title or year.
    expect(toolReplies[1]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await ctx.mergedInto()).toBeNull();
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toEqual([]);
  });

  test("a 年番 whose range starts in another year, or another work's title, stays separate (#241)", async () => {
    // 2026's 年番3 named as starting at E53, which aired in 2025.
    const wrongYear = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 }),
      { title: "牧神记 年番3", year: 2026 },
    );
    await wrongYear.runJobs();
    expect(await wrongYear.mergedInto()).toBeNull();

    // A spin-off with its own title: the range fits, the identity does not.
    const spinOff = await setupAnnual(
      () => callTool("submit_tmdb_id", { nativeId: "tv:236534", season: 1, episodeStart: 53 }),
      { title: "牧神记之延康变法" },
    );
    await spinOff.runJobs();
    expect(await spinOff.mergedInto()).toBeNull();
    expect(await externalIds(spinOff.testDb, spinOff.mediaId)).toEqual([]);
  });

  test("a rival series the same season placement reaches makes a per-season submission ambiguous (#225)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    const series = (id: number, parts: number) => ({
      id,
      name: "冷门译名",
      first_air_date: "2025-10-01",
      seasons: [
        { season_number: 1, episode_count: 12, air_date: "2025-10-01" },
        { season_number: 2, episode_count: parts, air_date: "2026-10-01" },
      ],
      external_ids: {},
    });
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名 第二季",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499993",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499993")) {
          return json(request.url, { id: 499993, type: 2, name: "冷门译名 第二季", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        // Two TMDB series with the same title; both list the 12 episodes as parts in 2026's S2.
        if (url.pathname.endsWith("/tv/311842")) return json(request.url, series(311842, 23));
        if (url.pathname.endsWith("/tv/311843")) return json(request.url, series(311843, 24));
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        step += 1;
        if (step === 1) return callTool("get_catalog_entry", { source: "tmdb", id: "tv:311843" });
        if (step === 2) return callTool("submit_tmdb_id", { nativeId: "tv:311842", season: 2 });
        return callTool("mark_not_found", { reason: "two candidate series" });
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[1]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test("a same-year season with fewer episodes is no identity evidence for a per-season submission (#225)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名 第二季",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499992",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499992")) {
          return json(request.url, { id: 499992, type: 2, name: "冷门译名 第二季", eps: 12 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        // One matching title and an empty 2026 season: the season places, but proves nothing.
        if (url.pathname.endsWith("/tv/311842")) {
          return json(request.url, {
            id: 311842,
            name: "冷门译名",
            first_air_date: "2025-10-01",
            seasons: [
              { season_number: 1, episode_count: 12, air_date: "2025-10-01" },
              { season_number: 2, episode_count: 0, air_date: "2026-10-01" },
            ],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        step += 1;
        if (step === 1) return callTool("submit_tmdb_id", { nativeId: "tv:311842", season: 2 });
        return callTool("mark_not_found", { reason: "unverified" });
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "insufficient_identity_evidence",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a same-year season of the same small count is no identity evidence for a per-season submission (#225)", async () => {
    const toolReplies: unknown[] = [];
    let step = 0;
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "bangumi",
      type: "tv",
      title: "冷门译名 第二季",
      originalTitle: null,
      year: 2026,
      seasons: [{ season: 1, episodeCount: 3, airYear: 2026 }],
      externalIds: [],
      bangumiAssociation: "499991",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "bangumi" && url.pathname.endsWith("/subjects/499991")) {
          return json(request.url, { id: 499991, type: 2, name: "冷门译名 第二季", eps: 3 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, { results: [] });
        }
        // One matching title and a 3-episode 2026 season: the count matches, but is too small to prove anything.
        if (url.pathname.endsWith("/tv/311842")) {
          return json(request.url, {
            id: 311842,
            name: "冷门译名",
            first_air_date: "2025-10-01",
            seasons: [
              { season_number: 1, episode_count: 12, air_date: "2025-10-01" },
              { season_number: 2, episode_count: 3, air_date: "2026-10-01" },
            ],
            external_ids: {},
          });
        }
        return null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") toolReplies.push(JSON.parse(last.content));
        step += 1;
        if (step === 1) return callTool("submit_tmdb_id", { nativeId: "tv:311842", season: 2 });
        return callTool("mark_not_found", { reason: "unverified" });
      },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "insufficient_identity_evidence",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  // #271: 老友记 第三季 (Douban 3286531, 1996, 25 集) is Friends (tv:1668) S3. A search for 「老友记」
  // or 「Friends」 has hundreds of results, so it is always cut short.
  const FRIENDS_SEASONS: Array<[number, number, number]> = [
    [1, 24, 1994],
    [2, 24, 1995],
    [3, 25, 1996],
    [4, 24, 1997],
    [5, 24, 1998],
    [6, 25, 1999],
    [7, 24, 2000],
    [8, 24, 2001],
    [9, 24, 2002],
    [10, 18, 2003],
  ];
  async function setupFriendsSeason(options: {
    /** The entry's own season: 老友记 第三季 aired 1996 with 25 episodes. */
    entry?: { year: number; episodes: number };
    /** A media already holds tv:1668, confirmed. */
    parent?: boolean;
    /** TMDB reports more results than the search returned. */
    truncated?: boolean;
    /** Unrelated hits listed before Friends, past the up-front detail fetches. */
    fillers?: number;
    /** Another series also titled 老友记 / Friends, listed last, with a 1996 season of 25 episodes. */
    remake?: boolean;
    /**
     * Another series sharing only the title 老友记, listed last, whose 1996 S3 lists the 25
     * episodes as 50 parts.
     */
    splitRival?: boolean;
  }) {
    const entry = options.entry ?? { year: 1996, episodes: 25 };
    const toolReplies: unknown[] = [];
    const series = (
      id: number,
      seasons: Array<[number, number, number]>,
      first: string,
      originalName = "Friends",
    ) => ({
      id,
      name: "老友记",
      original_name: originalName,
      first_air_date: first,
      seasons: seasons.map(([season, count, year]) => ({
        season_number: season,
        episode_count: count,
        air_date: `${year}-09-22`,
      })),
      external_ids: {},
    });
    const fillers = Array.from({ length: options.fillers ?? 0 }, (_, i) => ({
      id: 900_000 + i,
      name: `老友记之外 ${i}`,
      original_name: `Not Friends ${i}`,
      first_air_date: "2015-01-01",
      seasons: [{ season_number: 1, episode_count: 10, air_date: "2015-01-01" }],
      external_ids: {},
    }));
    const friends = series(1668, FRIENDS_SEASONS, "1994-09-22");
    const remake = series(311_871, [[1, 25, 1996]], "1996-01-05");
    const splitRival = series(
      311_872,
      [
        [1, 20, 1994],
        [2, 20, 1995],
        [3, 50, 1996],
      ],
      "1994-03-01",
      "Amici",
    );
    const hits = [
      ...fillers,
      friends,
      ...(options.remake ? [remake] : []),
      ...(options.splitRival ? [splitRival] : []),
    ];
    const ctx = await setup({
      baseline: "douban",
      type: "tv",
      title: "老友记 第三季",
      originalTitle: "Friends Season 3",
      year: entry.year,
      seasons: [{ season: 1, episodeCount: entry.episodes, airYear: entry.year }],
      externalIds: [],
      doubanAssociation: "3286531",
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.endsWith("/subject/3286531")) {
          return json(request.url, {
            title: "老友记 第三季",
            original_title: "Friends Season 3",
            year: String(entry.year),
            episodes_count: entry.episodes,
            is_tv: true,
            subtype: "tv",
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, {
            results: hits.map(({ id, name, original_name, first_air_date }) => ({
              id,
              name,
              original_name,
              first_air_date,
            })),
            total_pages: options.truncated ? 12 : 1,
            total_results: options.truncated ? 231 : hits.length,
          });
        }
        const hit = hits.find((h) => url.pathname.endsWith(`/tv/${h.id}`));
        return hit ? json(request.url, hit) : null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") {
          toolReplies.push(JSON.parse(last.content));
          return callTool("mark_not_found", { reason: "rejected" });
        }
        return callTool("submit_tmdb_id", { nativeId: "tv:1668", season: 3 });
      },
    });
    let parentId: string | null = null;
    if (options.parent) {
      const parent = await ctx.testDb.writeDb
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "tmdb",
          title: "老友记",
          original_title: "Friends",
          year: 1994,
          seasons: JSON.stringify(
            FRIENDS_SEASONS.map(([season, episodeCount, airYear]) => ({
              season,
              episodeCount,
              airYear,
            })),
          ),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await ctx.testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "tmdb",
          native_id: "tv:1668",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
      parentId = parent.id;
    }
    const mergedInto = async () =>
      (
        await ctx.testDb.readDb
          .selectFrom("media")
          .select("merged_into_media_id")
          .where("id", "=", ctx.mediaId)
          .executeTakeFirstOrThrow()
      ).merged_into_media_id;
    return { ...ctx, parentId, toolReplies, mergedInto };
  }

  test("a cut-short search does not block a season placed on its parent's confirmed TMDB series (#271)", async () => {
    const { mediaId, outbound, parentId, mergedInto, runJobs } = await setupFriendsSeason({
      parent: true,
      truncated: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(outbound.modelRequests).toHaveLength(0);
    expect(await mergedInto()).toBe(parentId);
    expect(mediaId).not.toBe(parentId);
  });

  test("a cut-short search still blocks a title match no parent confirms (#271)", async () => {
    const { testDb, mediaId, toolReplies, runJobs } = await setupFriendsSeason({
      truncated: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "incomplete_tmdb_search",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a cut-short search still blocks a season whose title names another placed season (#271)", async () => {
    // 1997 with 24 episodes places on S4, not the S3 the title names.
    const { testDb, mediaId, mergedInto, runJobs } = await setupFriendsSeason({
      parent: true,
      truncated: true,
      entry: { year: 1997, episodes: 24 },
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("hits past the up-front detail fetches are inspected before a title match is submitted (#271)", async () => {
    const { testDb, mediaId, toolReplies, runJobs } = await setupFriendsSeason({ fillers: 6 });

    // The agent's submission of the seventh hit is accepted, not refused as an incomplete search.
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await externalIds(testDb, mediaId)).toEqual([
      { namespace: "tmdb", native_id: "tv:1668", source: "agent" },
    ]);
  });

  test("a same-title series with the same season, found past the up-front fetches, stays ambiguous (#271)", async () => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupFriendsSeason({
      parent: true,
      truncated: true,
      fillers: 6,
      remake: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a returned series whose same season holds the entry in parts stays ambiguous under the parent waiver (#271)", async () => {
    // One shared title and no shared credits: only its split S3 makes it a rival, as it does for
    // a submission that names the season.
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupFriendsSeason({
      parent: true,
      truncated: true,
      splitRival: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #326: a later season Douban titles with a bare trailing number or 「3rd season」. TMDB lists the
  // series under its plain title; the season of that number has the entry's year and count.
  type SeriesSeason = [season: number, episodes: number | null, year: number | null];
  const SHINYA_SEASONS: SeriesSeason[] = [
    [1, 10, 2009],
    [2, 10, 2011],
    [3, 10, 2014],
  ];
  const FURUHATA_SEASONS: SeriesSeason[] = [
    [1, 12, 1994],
    [2, 10, 1996],
    [3, 11, 1999],
  ];
  interface NumberedSeries {
    id: number;
    name: string;
    originalName: string;
    seasons: SeriesSeason[];
    /** TMDB alternative titles. */
    aliases?: string[];
    externalIds?: { imdb_id?: string; tvdb_id?: number };
    /** Episode names and air dates by season, which `/tv/{id}/season/{n}` lists. */
    episodes?: Record<number, Array<[name: string, airDate: string]>>;
    /** Cast names, which the details' credits list. */
    cast?: string[];
  }
  async function setupNumberedSeason(options: {
    title: string;
    originalTitle: string;
    douban: string;
    entry: { year: number; episodes: number };
    series: NumberedSeries;
    /** Other TMDB series the search returns, such as a remake from another country. */
    others?: NumberedSeries[];
    submit: { nativeId: string; season?: number };
    /** A media already holds the series' TMDB ID, confirmed, in TMDB's baseline. */
    parent?: boolean;
    /** The parent's title, when it isn't TMDB's name (「海豹六队 第一季」). */
    parentTitle?: string;
    /** A film the agent inspects before it submits. */
    inspectedMovie?: { id: number; title: string; originalTitle: string };
    /** The entry's own IMDb ID, which TMDB's `/find` doesn't know. */
    imdb?: string;
  }) {
    const toolReplies: unknown[] = [];
    const tmdbSeries = (s: NonNullable<typeof options.others>[number]) => ({
      id: s.id,
      name: s.name,
      original_name: s.originalName,
      first_air_date: `${s.seasons[0]![2]}-04-01`,
      seasons: s.seasons.map(([season, count, year]) => ({
        season_number: season,
        episode_count: count,
        air_date: year == null ? null : `${year}-04-01`,
      })),
      external_ids: s.externalIds ?? {},
      alternative_titles: { results: (s.aliases ?? []).map((title) => ({ title })) },
      credits: { cast: (s.cast ?? []).map((name) => ({ name })) },
    });
    const allSeries = [options.series, ...(options.others ?? [])];
    const hits = allSeries.map(tmdbSeries);
    const ctx = await setup({
      baseline: "douban",
      type: "tv",
      title: options.title,
      originalTitle: options.originalTitle,
      year: options.entry.year,
      seasons: [{ season: 1, episodeCount: options.entry.episodes, airYear: options.entry.year }],
      externalIds: options.imdb ? [["imdb", options.imdb]] : [],
      tmdbFindEmpty: options.imdb !== undefined,
      doubanAssociation: options.douban,
      explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.endsWith(`/${options.douban}`)) {
          return json(request.url, {
            title: options.title,
            original_title: options.originalTitle,
            year: String(options.entry.year),
            episodes_count: options.entry.episodes,
            is_tv: true,
            subtype: "tv",
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/search/tv")) {
          return json(request.url, {
            results: hits.map(({ id, name, original_name, first_air_date }) => ({
              id,
              name,
              original_name,
              first_air_date,
            })),
            total_pages: 1,
            total_results: hits.length,
          });
        }
        const seasonPath = /\/tv\/(\d+)\/season\/(\d+)$/.exec(url.pathname);
        if (request.namespace === "tmdb" && seasonPath) {
          const series = allSeries.find((x) => x.id === Number(seasonPath[1]));
          const episodes = series?.episodes?.[Number(seasonPath[2])];
          return episodes
            ? json(request.url, {
                episodes: episodes.map(([name, airDate], i) => ({
                  episode_number: i + 1,
                  name,
                  air_date: airDate,
                })),
              })
            : json(request.url, { status_message: "not found" }, 404);
        }
        const movie = options.inspectedMovie;
        if (movie && url.pathname.endsWith(`/movie/${movie.id}`)) {
          return json(request.url, {
            id: movie.id,
            title: movie.title,
            original_title: movie.originalTitle,
            release_date: "2020-04-01",
            external_ids: {},
          });
        }
        const hit = hits.find((h) => url.pathname.endsWith(`/tv/${h.id}`));
        return hit ? json(request.url, hit) : null;
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        const movie = options.inspectedMovie;
        const replies = request.messages.filter((m) => m.role === "tool").length;
        if (movie && replies === 0) {
          return callTool("get_catalog_entry", { source: "tmdb", id: `movie:${movie.id}` });
        }
        if (movie && replies === 1) {
          expect(String(last!.content)).toContain(movie.originalTitle);
          return callTool("submit_tmdb_id", options.submit);
        }
        if (last?.role === "tool") {
          toolReplies.push(JSON.parse(last.content));
          return callTool("mark_not_found", { reason: "rejected" });
        }
        return callTool("submit_tmdb_id", options.submit);
      },
    });
    let parentId: string | null = null;
    if (options.parent) {
      const parent = await ctx.testDb.writeDb
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "tmdb",
          title: options.parentTitle ?? options.series.name,
          original_title: options.series.originalName,
          year: options.series.seasons[0]![2],
          seasons: JSON.stringify(
            options.series.seasons.map(([season, episodeCount, airYear]) => ({
              season,
              episodeCount,
              airYear,
            })),
          ),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await ctx.testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "tmdb",
          native_id: `tv:${options.series.id}`,
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
      parentId = parent.id;
    }
    const mergedInto = async () =>
      (
        await ctx.testDb.readDb
          .selectFrom("media")
          .select("merged_into_media_id")
          .where("id", "=", ctx.mediaId)
          .executeTakeFirstOrThrow()
      ).merged_into_media_id;
    return { ...ctx, parentId, toolReplies, mergedInto };
  }
  const SHINYA = { id: 47008, name: "深夜食堂", originalName: "深夜食堂", seasons: SHINYA_SEASONS };
  // A same-name series from another country, another year and count (illustrative).
  const SHINYA_REMAKE = {
    id: 311_880,
    name: "深夜食堂",
    originalName: "심야식당",
    seasons: [[1, 20, 2015]] satisfies SeriesSeason[],
  };
  const shinya3 = {
    title: "深夜食堂3",
    originalTitle: "深夜食堂 3",
    douban: "25958786",
    entry: { year: 2014, episodes: 10 },
    series: SHINYA,
    others: [SHINYA_REMAKE],
    submit: { nativeId: "tv:47008", season: 3 },
  };

  test.each([
    ["深夜食堂3", shinya3],
    [
      "古畑任三郎 3rd season",
      {
        title: "绅士刑警3",
        originalTitle: "古畑任三郎 3rd season",
        douban: "1440974",
        entry: { year: 1999, episodes: 11 },
        series: {
          id: 9573,
          name: "古畑任三郎",
          originalName: "古畑任三郎",
          seasons: FURUHATA_SEASONS,
        },
        submit: { nativeId: "tv:9573", season: 3 },
      },
    ],
  ])(
    "a title ending in the season's number matches the series whose season it is (#326): %s",
    async (_, sample) => {
      const { testDb, mediaId, toolReplies, runJobs } = await setupNumberedSeason(sample);

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies).toEqual([]);
      expect(await externalIds(testDb, mediaId)).toEqual([
        { namespace: "tmdb", native_id: sample.submit.nativeId, source: "agent" },
      ]);
    },
  );

  test("a numbered season merges into the parent holding its series' TMDB ID (#326)", async () => {
    const { parentId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...shinya3,
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
  });

  test("a trailing number the series' season of that number doesn't confirm is still a title (#326)", async () => {
    // 2015 with 10 episodes: tv:47008's S3 aired in 2014.
    const otherYear = await setupNumberedSeason({
      ...shinya3,
      entry: { year: 2015, episodes: 10 },
      submit: { nativeId: "tv:47008" },
    });
    // The same-name remake has no season 3.
    const remake = await setupNumberedSeason({
      ...shinya3,
      entry: { year: 2015, episodes: 20 },
      submit: { nativeId: "tv:311880" },
    });
    // A work whose title only ends in a digit: the series of its plain title lists no season 2.
    const standalone = await setupNumberedSeason({
      title: "某炉香2",
      originalTitle: "某炉香2",
      douban: "36000001",
      entry: { year: 2024, episodes: 12 },
      series: { id: 311_881, name: "某炉香", originalName: "某炉香", seasons: [[1, 12, 2024]] },
      submit: { nativeId: "tv:311881" },
    });

    for (const { testDb, mediaId, toolReplies, runJobs } of [otherYear, remake, standalone]) {
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies[0]).toMatchObject({
        ok: false,
        error: "IDENTITY_CHECK_FAILED",
        reason: "title_mismatch",
      });
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    }
  });

  // #393: Douban's per-season entries of the UK Shameless (tv:1906) and of the US one (tv:34307)
  // share both titles, 无耻之徒 / Shameless. The search is not cut short; the entry's year and count
  // land on the season its title names of only one of them, the series another media holds.
  // S6, S9 and S11 of each are as TMDB lists them; the other seasons are illustrative.
  const SHAMELESS_UK = {
    id: 1906,
    name: "无耻之徒",
    originalName: "Shameless",
    seasons: [
      [1, 7, 2004],
      [2, 10, 2005],
      [3, 9, 2006],
      [4, 15, 2007],
      [5, 16, 2008],
      [6, 16, 2009],
      [7, 16, 2010],
      [8, 22, 2011],
      [9, 11, 2012],
      [10, 9, 2012],
      [11, 14, 2013],
    ] satisfies SeriesSeason[],
  };
  const SHAMELESS_US = {
    id: 34307,
    name: "无耻之徒",
    originalName: "Shameless",
    seasons: [
      [1, 12, 2011],
      [2, 12, 2012],
      [3, 12, 2013],
      [4, 12, 2014],
      [5, 12, 2015],
      [6, 12, 2016],
      [7, 12, 2016],
      [8, 12, 2017],
      [9, 14, 2018],
      [10, 12, 2019],
      [11, 12, 2020],
    ] satisfies SeriesSeason[],
  };
  const shamelessUk = (
    title: string,
    season: number,
    douban: string,
    entry: { year: number; episodes: number },
  ) => ({
    title,
    originalTitle: `Shameless Season ${season}`,
    douban,
    entry,
    series: SHAMELESS_UK,
    others: [SHAMELESS_US],
    submit: { nativeId: "tv:1906", season },
  });
  const SHAMELESS_UK_SAMPLES = [
    shamelessUk("无耻之徒 第六季", 6, "7162166", { year: 2009, episodes: 16 }),
    shamelessUk("无耻之徒 第九季", 9, "10537097", { year: 2012, episodes: 11 }),
    shamelessUk("无耻之徒 第十一季", 11, "22942964", { year: 2013, episodes: 14 }),
  ];

  test.each(SHAMELESS_UK_SAMPLES.map((sample) => [sample.title, sample] as const))(
    "a same-title show that can't hold the season doesn't block the parent's confirmed series (#393): %s",
    async (_, sample) => {
      const { testDb, mediaId, parentId, mergedInto, runJobs } = await setupNumberedSeason({
        ...sample,
        parent: true,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    },
  );

  test("the US show's season merges into the parent holding tv:34307 the same way (#393)", async () => {
    // 无耻之徒(美版) 第九季: 2018 with 14 episodes is US S9; UK tv:1906 lists no regular 2018
    // season. Its specials (illustrative) aired in 2018, so it passes the whole-show year check.
    const { parentId, mergedInto, runJobs } = await setupNumberedSeason({
      title: "无耻之徒(美版) 第九季",
      originalTitle: "Shameless Season 9",
      douban: "27080867",
      entry: { year: 2018, episodes: 14 },
      series: SHAMELESS_US,
      others: [
        {
          ...SHAMELESS_UK,
          seasons: [...SHAMELESS_UK.seasons, [0, 4, 2018]] satisfies SeriesSeason[],
        },
      ],
      submit: { nativeId: "tv:34307", season: 9 },
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await mergedInto()).toBe(parentId);
  });

  test("without a parent holding the series, a same-title show still makes it ambiguous (#393)", async () => {
    // US S2 aired in 2012 too, so the US show passes the title and year check.
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason(
      SHAMELESS_UK_SAMPLES[1]!,
    );

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show whose season also has the entry's year and count stays ambiguous (#393)", async () => {
    // Illustrative: a show of the same titles whose S6 also aired in 2009 with 16 episodes.
    const twin = {
      ...SHAMELESS_US,
      seasons: SHAMELESS_US.seasons.map(([season, episodes, year]): SeriesSeason =>
        season === 6 ? [6, 16, 2009] : [season, episodes, year],
      ),
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...SHAMELESS_UK_SAMPLES[0]!,
      others: [twin],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show whose season of the entry's count lists no air date stays ambiguous (#393)", async () => {
    // Illustrative: TMDB lists the twin's S9 with 11 episodes but no date, so it can't be ruled out.
    const twin = {
      ...SHAMELESS_US,
      seasons: SHAMELESS_US.seasons.map(([season, episodes, year]): SeriesSeason =>
        season === 9 ? [9, 11, null] : [season, episodes, year],
      ),
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...SHAMELESS_UK_SAMPLES[1]!,
      others: [twin],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show whose season of the entry's year lists no episode count stays ambiguous (#393)", async () => {
    // Illustrative: TMDB lists the twin's S9 as 2012 with no episode count, so it can't be ruled out.
    const twin = {
      ...SHAMELESS_US,
      seasons: SHAMELESS_US.seasons.map(([season, episodes, year]): SeriesSeason =>
        season === 9 ? [9, null, 2012] : [season, episodes, year],
      ),
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...SHAMELESS_UK_SAMPLES[1]!,
      others: [twin],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show without the named season, airing in the entry's year, stays ambiguous (#393)", async () => {
    // Illustrative: a show of the same titles whose last season, 2012, has aired 3 episodes so far.
    const airing = {
      ...SHAMELESS_US,
      seasons: [
        [1, 12, 2009],
        [2, 3, 2012],
      ] satisfies SeriesSeason[],
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...SHAMELESS_UK_SAMPLES[1]!,
      others: [airing],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show with two seasons of the entry's year and count stays ambiguous (#393)", async () => {
    // Illustrative: the placement can't pick between them, but either could be the entry.
    const twin = {
      ...SHAMELESS_US,
      seasons: SHAMELESS_US.seasons.map(([season, episodes, year]): SeriesSeason =>
        season === 2 || season === 3 ? [season, 11, 2012] : [season, episodes, year],
      ),
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...SHAMELESS_UK_SAMPLES[1]!,
      others: [twin],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #414: 超级宝贝JOJO 第二季 (Douban 35376469: 2021, 26 集) is tv:106142 S2 (2021, 52 episodes, the
  // entry's split in two), which the parent holds confirmed. tv:287759 《宝宝巴士之宝贝赳赳》 is the
  // same cartoon re-listed under its new name: its S2 aired in 2020, its S3 in 2021, 52 each. S1 of
  // both and S3's count of tv:106142 are illustrative.
  const JOJO = {
    id: 106_142,
    name: "超级宝贝JOJO",
    originalName: "Super JoJo",
    seasons: [
      [1, 104, 2020],
      [2, 52, 2021],
      [3, 52, 2021],
    ] satisfies SeriesSeason[],
  };
  const JOJO_RELISTED = {
    id: 287_759,
    name: "宝宝巴士之宝贝赳赳",
    originalName: "宝宝巴士之宝贝赳赳",
    aliases: ["超级宝贝JoJo", "Super JoJo"],
    seasons: [
      [1, 52, 2019],
      [2, 52, 2020],
      [3, 52, 2021],
    ] satisfies SeriesSeason[],
  };
  const jojo2 = {
    title: "超级宝贝JOJO 第二季",
    originalTitle: "Super JoJo Season 2",
    douban: "35376469",
    entry: { year: 2021, episodes: 26 },
    series: JOJO,
    others: [JOJO_RELISTED],
    submit: { nativeId: "tv:106142", season: 2 },
  };

  test("a re-listing whose named season aired the year before doesn't block the parent's series (#414)", async () => {
    const { testDb, mediaId, parentId, mergedInto, runJobs } = await setupNumberedSeason({
      ...jojo2,
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await mergedInto()).toBe(parentId);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test("a same-title show whose named season holds the entry too stays ambiguous (#414)", async () => {
    // Illustrative: a re-listing whose S2 also aired in 2021 with 52 episodes.
    const twin = {
      ...JOJO_RELISTED,
      seasons: [
        [1, 52, 2020],
        [2, 52, 2021],
      ] satisfies SeriesSeason[],
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...jojo2,
      others: [twin],
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("without a parent holding the series, the re-listing still makes it ambiguous (#414)", async () => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason(jojo2);

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #434: Douban lists 0 集 for a season just started, so only the season its title names places it,
  // on a series another media holds confirmed (#394). That placement is then the identity evidence:
  // the entry's guests and the series' cast don't overlap. Earlier seasons' counts are illustrative.
  const WORLD = {
    id: 337_644,
    name: "我合成了全世界",
    originalName: "我合成了全世界",
    seasons: [
      [1, 300, 2025],
      [2, 320, 2026],
      [3, 351, 2026],
    ] satisfies SeriesSeason[],
  };
  const world3 = {
    title: "我合成了全世界第3季",
    originalTitle: "我合成了全世界第3季",
    douban: "39034329",
    entry: { year: 2026, episodes: 0 },
    series: WORLD,
    submit: { nativeId: "tv:337644", season: 3 },
  };
  const singForYou3 = {
    title: "有你的恋歌 第三季",
    originalTitle: "有你的恋歌 第三季",
    douban: "38931734",
    entry: { year: 2026, episodes: 0 },
    series: {
      id: 281_511,
      name: "有你的恋歌",
      originalName: "有你的恋歌",
      seasons: [
        [1, 16, 2024],
        [2, 16, 2025],
        [3, 18, 2026],
      ] satisfies SeriesSeason[],
    },
    submit: { nativeId: "tv:281511", season: 3 },
  };

  test.each([
    ["我合成了全世界第3季", world3],
    ["有你的恋歌 第三季", singForYou3],
  ])(
    "an entry of unknown count on its title's season of the parent's series passes the identity check (#434): %s",
    async (_, sample) => {
      const { testDb, mediaId, parentId, toolReplies, mergedInto, runJobs } =
        await setupNumberedSeason({ ...sample, parent: true });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies).toEqual([]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    },
  );

  test("an entry of unknown count without the parent, its season or its year is not submitted (#434)", async () => {
    // 全球死考…第三季 (Douban 2026-09, 主角「夜林」) is another work than tv:342276 (主角「叶林」, S3
    // 2026-11-26), which no media holds: its title's season alone is no evidence.
    const sameTitle = await setupNumberedSeason({
      title: "全球死考：刚下刑场你让我去考试第三季",
      originalTitle: "全球死考：刚下刑场你让我去考试第三季",
      douban: "37000434",
      entry: { year: 2026, episodes: 0 },
      series: {
        id: 342_276,
        name: "全球死考：刚下刑场你让我去考试",
        originalName: "全球死考：刚下刑场你让我去考试",
        seasons: [
          [1, 280, 2025],
          [2, 300, 2026],
          [3, 311, 2026],
        ],
      },
      submit: { nativeId: "tv:342276", season: 3 },
    });
    // A title naming no season: S2 and S3 of 2026 can't be told apart.
    const unnamed = await setupNumberedSeason({
      ...world3,
      title: "我合成了全世界",
      originalTitle: "我合成了全世界",
      parent: true,
    });
    // TMDB's S3 aired in 2026, the entry in 2027.
    const otherYear = await setupNumberedSeason({
      ...world3,
      entry: { year: 2027, episodes: 0 },
      parent: true,
    });

    for (const { testDb, mediaId, toolReplies, mergedInto, runJobs } of [
      sameTitle,
      unnamed,
      otherYear,
    ]) {
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies[0]).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(await mergedInto()).toBeNull();
    }
  });

  test("a same-title series another media holds, with the same season named, stays ambiguous (#434)", async () => {
    // Illustrative: a second 「我合成了全世界」 in the library whose S3 also aired in 2026.
    const twin = {
      id: 337_645,
      name: "我合成了全世界",
      originalName: "我合成了全世界",
      seasons: [
        [1, 100, 2025],
        [2, 100, 2026],
        [3, 100, 2026],
      ] satisfies SeriesSeason[],
    };
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...world3,
      others: [twin],
      parent: true,
    });
    const holder = await testDb.writeDb
      .insertInto("media")
      .values({ type: "tv", baseline: "tmdb", title: twin.name, year: 2025, seasons: "[]" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: holder.id,
        namespace: "tmdb",
        native_id: `tv:${twin.id}`,
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("an entry of unknown count submitted without its season is no placement evidence (#434)", async () => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...world3,
      submit: { nativeId: "tv:337644" },
      parent: true,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "insufficient_identity_evidence",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #576: Douban lists a renewed season with the year it expects and 0 集, while TMDB lists that
  // season without a date: 8 placeholder episodes for 沙丘：预言, none for 证言.
  const DUNE = {
    id: 90_228,
    name: "沙丘：预言",
    originalName: "Dune: Prophecy",
    aliases: ["Dune: The Sisterhood"],
    externalIds: { imdb_id: "tt10466872", tvdb_id: 367_118 },
    seasons: [
      [1, 6, 2024],
      [2, 8, null],
    ] satisfies SeriesSeason[],
  };
  const dune2 = {
    title: "沙丘：预言 第二季",
    originalTitle: "Dune: Prophecy Season 2",
    douban: "37125096",
    entry: { year: 2027, episodes: 0 },
    series: DUNE,
    submit: { nativeId: "tv:90228", season: 2 },
    parent: true,
  };
  const testaments2 = {
    title: "证言 第二季",
    originalTitle: "The Testaments Season 2",
    douban: "38422738",
    entry: { year: 2028, episodes: 0 },
    series: {
      id: 287_527,
      name: "证言",
      originalName: "The Testaments",
      externalIds: { imdb_id: "tt10970762", tvdb_id: 460_241 },
      seasons: [
        [1, 10, 2026],
        [2, 0, null],
      ] satisfies SeriesSeason[],
    },
    submit: { nativeId: "tv:287527", season: 2 },
    parent: true,
  };
  type NumberedSeason = Parameters<typeof setupNumberedSeason>[0];

  /** The parent as production holds it: its own Douban entry on S1, its IDs, and the orphan's 1–. */
  async function setupUndatedSeason(
    sample: NumberedSeason,
    parentEntry: { douban: string; episodes: number; baseline: "tmdb" | "douban" },
  ) {
    const ctx = await setupNumberedSeason(sample);
    const db = ctx.testDb.writeDb;
    const parentId = ctx.parentId!;
    await db
      .updateTable("media")
      .set({ baseline: parentEntry.baseline })
      .where("id", "=", parentId)
      .execute();
    const ids = sample.series.externalIds ?? {};
    await db
      .insertInto("associations")
      .values(
        (
          [
            ["imdb", ids.imdb_id],
            ["tvdb", ids.tvdb_id],
          ] as const
        ).flatMap(([namespace, id]) =>
          id === undefined
            ? []
            : [
                {
                  media_id: parentId,
                  namespace,
                  native_id: String(id),
                  status: "confirmed" as const,
                  is_external_id: true,
                  source: "sync" as const,
                },
              ],
        ),
      )
      .execute();
    const own = await db
      .insertInto("associations")
      .values({
        media_id: parentId,
        namespace: "douban",
        native_id: parentEntry.douban,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const orphan = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", ctx.mediaId)
      .where("namespace", "=", "douban")
      .executeTakeFirstOrThrow();
    const segment = { season: 1, episode_start: 1, target_episode_start: 1 };
    await db
      .insertInto("segments")
      .values([
        {
          ...segment,
          association_id: own.id,
          episode_end: parentEntry.episodes,
          baseline: parentEntry.baseline,
        },
        { ...segment, association_id: orphan.id, episode_end: null, baseline: "douban" },
      ])
      .execute();
    const doubanSegments = () =>
      ctx.testDb.readDb
        .selectFrom("segments")
        .innerJoin("associations", "associations.id", "segments.association_id")
        .select(["native_id", "season", "episode_start", "episode_end", "segments.needs_review"])
        .where("media_id", "=", parentId)
        .where("namespace", "=", "douban")
        .orderBy("season")
        .execute();
    return { ...ctx, parentId, doubanSegments };
  }

  const undatedSamples: Array<
    [string, NumberedSeason, { douban: string; episodes: number; baseline: "tmdb" | "douban" }]
  > = [
    ["沙丘：预言 第二季", dune2, { douban: "34428979", episodes: 6, baseline: "tmdb" }],
    ["证言 第二季", testaments2, { douban: "34815019", episodes: 10, baseline: "douban" }],
  ];

  test.each(undatedSamples)(
    "an unreleased season joins its parent on the season TMDB doesn't date yet (#576): %s",
    async (_, sample, parentEntry) => {
      const { testDb, mediaId, parentId, outbound, toolReplies, mergedInto, runJobs, ...ctx } =
        await setupUndatedSeason(sample, parentEntry);

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies).toEqual([]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(await ctx.doubanSegments()).toEqual([
        {
          native_id: parentEntry.douban,
          season: 1,
          episode_start: 1,
          episode_end: parentEntry.episodes,
          needs_review: false,
        },
        expect.objectContaining({ native_id: sample.douban, season: 2, episode_start: 1 }),
      ]);
      const prompt = String(outbound.modelRequests[0]?.messages[0]?.content);
      expect(prompt).toContain("do not call `mark_not_found` because TMDB can't confirm the year");
    },
  );

  test("an unreleased season whose merge was blocked merges on the convergence retry (#576)", async () => {
    const { testDb, mediaId, parentId, outbound, mergedInto, runJobs } = await setupUndatedSeason(
      // Matched by its TMDB ID: the retry then needs no `/find`.
      { ...testaments2, series: { ...testaments2.series, externalIds: { tvdb_id: 460_241 } } },
      undatedSamples[1]![2],
    );
    const lock = (locked: boolean) =>
      testDb.writeDb
        .updateTable("associations")
        .set({ locked })
        .where("media_id", "=", parentId)
        .where("namespace", "=", "douban")
        .execute();
    await lock(true);
    await runJobs();
    expect(await mergedInto()).toBeNull();
    await lock(false);

    const converged = await convergeDuplicateMedia(testDb.writeDb, {
      outbound,
      now: new Date(T0.getTime() + 7 * 86_400_000),
    });
    expect(converged.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: mediaId, targetMediaId: parentId }),
    ]);
  });

  const withSeasons = (seasons: SeriesSeason[]) => ({ ...dune2, series: { ...DUNE, seasons } });
  // Illustrative variations of 沙丘：预言 第二季 (2027, 0 集).
  test.each<[string, NumberedSeason, string]>([
    ["no media holds the series", { ...dune2, parent: false }, "SEASON_NOT_PLACEABLE"],
    [
      "TMDB dates that season in another year",
      withSeasons([
        [1, 6, 2024],
        [2, 8, 2029],
      ]),
      "SEASON_NOT_PLACEABLE",
    ],
    [
      "an earlier season aired after the entry's year",
      withSeasons([
        [1, 6, 2029],
        [2, 8, null],
      ]),
      "SEASON_NOT_PLACEABLE",
    ],
    [
      "it is not the series' last season",
      withSeasons([
        [1, 6, 2024],
        [2, 8, null],
        [3, 8, null],
      ]),
      "SEASON_NOT_PLACEABLE",
    ],
    [
      "the entry's year is over",
      {
        ...dune2,
        entry: { year: 2025, episodes: 0 },
        series: {
          ...DUNE,
          seasons: [
            [1, 6, 2022],
            [2, 8, null],
          ],
        },
      },
      "year_mismatch",
    ],
    [
      "the title ends in a bare number",
      { ...dune2, title: "沙丘：预言2", originalTitle: "Dune: Prophecy" },
      "year_mismatch",
    ],
    [
      "the title names a part of the season",
      { ...dune2, title: "沙丘：预言 第二季 Part 2", originalTitle: "Dune: Prophecy" },
      "year_mismatch",
    ],
    [
      "only one title matches and no cast does",
      { ...dune2, originalTitle: "Another Prophecy Season 2" },
      "year_mismatch",
    ],
    [
      "no title matches",
      { ...dune2, title: "另一部剧 第二季", originalTitle: "Another Show Season 2" },
      "title_mismatch",
    ],
    [
      "a same-title show years apart doesn't list the season yet",
      { ...dune2, others: [{ ...DUNE, id: 90_229, externalIds: {}, seasons: [[1, 10, 2019]] }] },
      "ambiguous_tmdb_find",
    ],
    [
      "a show sharing one title lists that season undated too",
      {
        ...dune2,
        others: [
          {
            id: 90_229,
            name: "沙丘：预言",
            originalName: "Another Prophecy",
            seasons: [
              [1, 10, 2019],
              [2, 0, null],
            ],
          },
        ],
      },
      "ambiguous_tmdb_find",
    ],
  ])("an unreleased season is still refused when %s (#576)", async (_, sample, refusal) => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason(sample);
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject(
      refusal === "SEASON_NOT_PLACEABLE"
        ? { ok: false, error: refusal }
        : { ok: false, error: "IDENTITY_CHECK_FAILED", reason: refusal },
    );
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  test("a same-title show whose season of that number aired long ago is no rival (#576)", async () => {
    const { parentId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...dune2,
      others: [
        {
          ...DUNE,
          id: 90_229,
          externalIds: {},
          seasons: [
            [1, 10, 2000],
            [2, 10, 2001],
          ],
        },
      ],
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
  });

  test("a same-title show with another IMDb ID than the entry's is no rival (#576)", async () => {
    // TMDB lists no IMDb ID for the parent, and finds nothing by the entry's.
    const series = { ...DUNE, externalIds: {} };
    const rival = (externalIds: { imdb_id?: string }) => ({
      ...dune2,
      series,
      imdb: "tt30000001",
      others: [{ ...DUNE, id: 90_229, externalIds, seasons: [[1, 10, 2019]] as SeriesSeason[] }],
    });
    const other = await setupNumberedSeason(rival({ imdb_id: "tt30000002" }));
    expect(await other.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(other.toolReplies).toEqual([]);
    expect(await other.mergedInto()).toBe(other.parentId);

    // Without an ID of its own it could still be the entry's show.
    const unknown = await setupNumberedSeason(rival({}));
    expect(await unknown.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(unknown.toolReplies[0]).toMatchObject({ reason: "ambiguous_tmdb_find" });
    expect(await unknown.mergedInto()).toBeNull();
  });

  test("a same-title film the agent inspected first is no rival (#576)", async () => {
    const { parentId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...dune2,
      inspectedMovie: { id: 90_230, title: DUNE.name, originalTitle: DUNE.originalName },
    });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
  });

  // #414: 卧底厨神 (Douban 38482054, 언더커버 셰프: 2026, 10 集) is tv:323204, which a same-title media
  // holds confirmed with tvdb:478177. tv:328951 is named 「重复」, its only alias 卧底厨神, its S1 the
  // same 10 episodes on the same dates, with no IDs or cast of its own. Episode names are illustrative:
  // names that are only a number (「第1集」) wouldn't tell two shows apart.
  const UNDERCOVER_EPISODES: Array<[string, string]> = [
    "2026-05-21",
    "2026-05-28",
    "2026-06-04",
    "2026-06-11",
    "2026-06-18",
    "2026-06-25",
    "2026-07-02",
    "2026-07-09",
    "2026-07-16",
    "2026-07-23",
  ].map((date, i) => [`卧底第${i + 1}夜`, date]);
  const UNDERCOVER = {
    id: 323_204,
    name: "卧底厨神",
    originalName: "언더커버 셰프",
    seasons: [[1, 10, 2026]] satisfies SeriesSeason[],
    externalIds: { tvdb_id: 478_177 },
    episodes: { 1: UNDERCOVER_EPISODES },
  };
  const UNDERCOVER_DUPLICATE = {
    id: 328_951,
    name: "重复",
    originalName: "重复",
    aliases: ["卧底厨神"],
    seasons: [[1, 10, 2026]] satisfies SeriesSeason[],
    episodes: { 1: UNDERCOVER_EPISODES },
  };
  const undercover = {
    title: "卧底厨神",
    originalTitle: "언더커버 셰프",
    douban: "38482054",
    entry: { year: 2026, episodes: 10 },
    series: UNDERCOVER,
    others: [UNDERCOVER_DUPLICATE],
    submit: { nativeId: "tv:323204" },
  };

  test.each([
    ["an entry named 「重复」", UNDERCOVER_DUPLICATE],
    ["an entry named 「Duplicate」", { ...UNDERCOVER_DUPLICATE, name: "Duplicate", episodes: {} }],
    [
      "a same-title entry listing the same episodes",
      { ...UNDERCOVER_DUPLICATE, name: "卧底厨神", originalName: "언더커버 셰프", aliases: [] },
    ],
  ])(
    "another TMDB entry of the work a same-title media holds is no rival (#414): %s",
    async (_, duplicate) => {
      const { testDb, mediaId, parentId, mergedInto, runJobs } = await setupNumberedSeason({
        ...undercover,
        others: [duplicate],
        parent: true,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    },
  );

  test.each([
    ["no media holds the series", undercover, false],
    [
      "the placeholder entry lists a TVDB ID of its own",
      {
        ...undercover,
        others: [{ ...UNDERCOVER_DUPLICATE, externalIds: { tvdb_id: 999_001 } }],
      },
      true,
    ],
    [
      "a same-title show lists other episodes",
      {
        ...undercover,
        others: [
          {
            ...UNDERCOVER_DUPLICATE,
            name: "卧底厨神",
            originalName: "Undercover Chef",
            episodes: {
              1: UNDERCOVER_EPISODES.map(([, date], i): [string, string] => [
                `Episode ${i + 1}`,
                date,
              ]),
            },
          },
        ],
      },
      true,
    ],
    [
      "the episodes both list are named only by their number",
      {
        ...undercover,
        series: {
          ...UNDERCOVER,
          episodes: {
            1: UNDERCOVER_EPISODES.map(([, date], i): [string, string] => [`第${i + 1}集`, date]),
          },
        },
        others: [
          {
            ...UNDERCOVER_DUPLICATE,
            name: "卧底厨神",
            originalName: "언더커버 셰프",
            episodes: {
              1: UNDERCOVER_EPISODES.map(([, date], i): [string, string] => [`第${i + 1}集`, date]),
            },
          },
        ],
      },
      true,
    ],
    [
      "the episodes both list are named only by a full-width number",
      {
        ...undercover,
        series: {
          ...UNDERCOVER,
          episodes: {
            1: UNDERCOVER_EPISODES.map(([, date], i): [string, string] => [
              `第${String(i + 1).replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)))}集`,
              date,
            ]),
          },
        },
        others: [
          {
            ...UNDERCOVER_DUPLICATE,
            name: "卧底厨神",
            originalName: "언더커버 셰프",
            episodes: {
              1: UNDERCOVER_EPISODES.map(([, date], i): [string, string] => [
                `Episode ${String(i + 1).replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)))}`,
                date,
              ]),
            },
          },
        ],
      },
      true,
    ],
    [
      "a same-title show lists no episodes",
      {
        ...undercover,
        others: [
          {
            ...UNDERCOVER_DUPLICATE,
            name: "卧底厨神",
            originalName: "언더커버 셰프",
            episodes: {},
          },
        ],
      },
      true,
    ],
  ])("a same-title TMDB entry stays a rival when %s (#414)", async (_, sample, parent) => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...sample,
      parent,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #446: the parent's series holds each entry on the season its title names by year and count,
  // while a same-title show either lacks that season or lists it in the entry's year with a count
  // far from the entry's, long over. Seasons are as TMDB lists them unless marked illustrative.
  const WHY_WOMEN_KILL = {
    id: 87_428,
    name: "致命女人",
    originalName: "Why Women Kill",
    seasons: [
      [1, 10, 2019],
      [2, 10, 2021],
    ] satisfies SeriesSeason[],
  };
  // tv:263017: a 2022 Chinese revenge drama of the same name, only S1 of 24 episodes. Its English
  // alias is illustrative: it makes the show a title match by two titles, as it was.
  const WHY_WOMEN_KILL_CN = {
    id: 263_017,
    name: "致命女人",
    originalName: "致命女人",
    aliases: ["Why Women Kill"],
    seasons: [[1, 24, 2022]] satisfies SeriesSeason[],
  };
  const whyWomenKill2 = {
    title: "致命女人 第二季",
    originalTitle: "Why Women Kill Season 2",
    douban: "34859070",
    entry: { year: 2021, episodes: 10 },
    series: WHY_WOMEN_KILL,
    others: [WHY_WOMEN_KILL_CN],
    submit: { nativeId: "tv:87428", season: 2 },
  };
  // Hunan TV's tv:67559 (S1 2013, 12 集; later seasons illustrative) beside MBC's original
  // tv:57616 「爸爸！我们去哪儿？」, S1 2013 with 55 episodes and S2 2014 with 49. The entry's English
  // title and the rival's aliases are illustrative, a title match by two titles.
  const DAD_WHERE = {
    id: 67_559,
    name: "爸爸去哪儿",
    originalName: "爸爸去哪儿",
    seasons: [
      [1, 12, 2013],
      [2, 12, 2014],
      [3, 12, 2015],
    ] satisfies SeriesSeason[],
  };
  const DAD_WHERE_MBC = {
    id: 57_616,
    name: "爸爸！我们去哪儿？",
    originalName: "아빠! 어디가?",
    aliases: ["爸爸去哪儿", "Dad! Where Are We Going?"],
    seasons: [
      [1, 55, 2013],
      [2, 49, 2014],
    ] satisfies SeriesSeason[],
  };
  const dadWhere1 = {
    title: "爸爸去哪儿 第一季",
    originalTitle: "Dad! Where Are We Going? Season 1",
    douban: "25742294",
    entry: { year: 2013, episodes: 12 },
    series: DAD_WHERE,
    others: [DAD_WHERE_MBC],
    submit: { nativeId: "tv:67559", season: 1 },
  };
  // tv:138385 S1 2021 / 6, S2 2023 / 4 beside tv:329857 「My Beautiful Man Season 2」, a
  // fragmentary re-listing of S2 with one episode (its name, date and Chinese alias illustrative).
  const BEAUTIFUL = {
    id: 138_385,
    name: "美丽的他",
    originalName: "美しい彼",
    seasons: [
      [1, 6, 2021],
      [2, 4, 2023],
    ] satisfies SeriesSeason[],
  };
  const BEAUTIFUL_S2 = {
    id: 329_857,
    name: "My Beautiful Man Season 2",
    originalName: "美しい彼 シーズン2",
    aliases: ["美丽的他"],
    seasons: [[2, 1, 2023]] satisfies SeriesSeason[],
    episodes: { 2: [["第1集", "2023-02-07"]] } as Record<number, Array<[string, string]>>,
  };
  const beautiful2 = {
    title: "美丽的他 第二季",
    originalTitle: "美しい彼 シーズン2",
    douban: "36216964",
    entry: { year: 2023, episodes: 4 },
    series: BEAUTIFUL,
    others: [BEAUTIFUL_S2],
    submit: { nativeId: "tv:138385", season: 2 },
  };

  test.each([
    ["致命女人 第二季", whyWomenKill2],
    ["爸爸去哪儿 第一季", dadWhere1],
    ["美丽的他 第二季", beautiful2],
  ])(
    "a same-title show lacking the named season, or whose season of it is over and far off in count, doesn't block the parent's series (#446): %s",
    async (_, sample) => {
      const { testDb, mediaId, parentId, mergedInto, runJobs } = await setupNumberedSeason({
        ...sample,
        parent: true,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    },
  );

  // #483: 「海豹六队 第二季」 (Douban 26982787, 2018, 10 集, 「Six Season 2」) is tv:66871 S2 (2018, 10),
  // whose parent 「海豹六队 第一季」 holds it confirmed. The Bengali 「Six」 tv:84847 has only S1, of
  // 2018 and 10 episodes too.
  const SIX = {
    id: 66_871,
    name: "海豹六队",
    originalName: "SIX",
    seasons: [
      [1, 8, 2017],
      [2, 10, 2018],
    ] satisfies SeriesSeason[],
  };
  const SIX_HOICHOI = {
    id: 84_847,
    name: "Six",
    originalName: "Six",
    seasons: [[1, 10, 2018]] satisfies SeriesSeason[],
  };
  const six2 = {
    title: "海豹六队 第二季",
    originalTitle: "Six Season 2",
    douban: "26982787",
    entry: { year: 2018, episodes: 10 },
    series: SIX,
    others: [SIX_HOICHOI],
    submit: { nativeId: "tv:66871", season: 2 },
    parentTitle: "海豹六队 第一季",
  };

  test("a same-title show lacking the named season doesn't block it for another season of the entry's year and count (#483): 海豹六队 第二季", async () => {
    const { testDb, mediaId, parentId, mergedInto, runJobs, toolReplies } =
      await setupNumberedSeason({ ...six2, parent: true });
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies).toEqual([]);
    expect(await mergedInto()).toBe(parentId);
    expect(await externalIds(testDb, mediaId)).toEqual([]);
  });

  test.each<[string, Parameters<typeof setupNumberedSeason>[0]]>([
    ["no media holds the series", { ...six2, parent: false }],
    [
      // Illustrative: the rival lists S2 of the entry's year and count too.
      "the show has the named season of the entry's year and count",
      {
        ...six2,
        others: [
          {
            ...SIX_HOICHOI,
            seasons: [
              [1, 10, 2018],
              [2, 10, 2018],
            ] satisfies SeriesSeason[],
          },
        ],
        parent: true,
      },
    ],
    [
      // Illustrative: the show lacking S2 shares both of the submission's titles (as 老友记's
      // same-name remake does, #271).
      "the show lacking the named season shares as many titles",
      {
        ...six2,
        others: [{ ...SIX_HOICHOI, name: "海豹六队", originalName: "SIX" }],
        parent: true,
      },
    ],
  ])(
    "a same-title show of the entry's year and count stays a rival when %s (#483)",
    async (_, sample) => {
      const { testDb, mediaId, toolReplies, mergedInto, runJobs } =
        await setupNumberedSeason(sample);
      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies[0]).toMatchObject({
        ok: false,
        error: "IDENTITY_CHECK_FAILED",
        reason: "ambiguous_tmdb_find",
      });
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(await mergedInto()).toBeNull();
    },
  );

  test.each<[string, Parameters<typeof setupNumberedSeason>[0], boolean]>([
    ["no media holds the series", whyWomenKill2, false],
    ["no media holds the series", dadWhere1, false],
    ["no media holds the series", beautiful2, false],
    [
      // Illustrative: the rival lists a season without its year.
      "the show lacking the named season lists a season's year unknown",
      {
        ...whyWomenKill2,
        others: [
          {
            ...WHY_WOMEN_KILL_CN,
            seasons: [
              [1, 24, 2022],
              [2, 8, null],
            ] satisfies SeriesSeason[],
          },
        ],
      },
      true,
    ],
    [
      // Illustrative: the rival lists a season without its count.
      "the show lacking the named season lists a season's count unknown",
      {
        ...whyWomenKill2,
        others: [
          {
            ...WHY_WOMEN_KILL_CN,
            seasons: [
              [1, 24, 2022],
              [2, null, 2023],
            ] satisfies SeriesSeason[],
          },
        ],
      },
      true,
    ],
    [
      // Illustrative: the rival's season of the entry's year aired its one episode two weeks ago.
      "the show's named season of the entry's year may still be airing",
      {
        ...beautiful2,
        entry: { year: 2026, episodes: 4 },
        series: {
          ...BEAUTIFUL,
          seasons: [
            [1, 6, 2021],
            [2, 4, 2026],
          ] satisfies SeriesSeason[],
        },
        others: [
          {
            ...BEAUTIFUL_S2,
            seasons: [[2, 1, 2026]] satisfies SeriesSeason[],
            episodes: { 2: [["第1集", "2026-11-10"]] } as Record<number, Array<[string, string]>>,
          },
        ],
      },
      true,
    ],
    [
      "TMDB lists no episodes of the show's named season to date its end",
      { ...beautiful2, others: [{ ...BEAUTIFUL_S2, episodes: {} }] },
      true,
    ],
    [
      // Illustrative: S1 of 24 episodes could be the entry's 12 split in two parts.
      "the show's named season of the entry's year counts the entry's episodes in parts",
      {
        ...dadWhere1,
        others: [
          {
            ...DAD_WHERE_MBC,
            seasons: [
              [1, 24, 2013],
              [2, 49, 2014],
            ] satisfies SeriesSeason[],
          },
        ],
      },
      true,
    ],
    [
      // Illustrative: the rival's S1 of this year has aired 4 episodes of late, and TMDB lists a
      // planned S2 for next year, which shows nothing about S1 being over.
      "the show's later season of the named season is only planned",
      {
        ...dadWhere1,
        entry: { year: 2026, episodes: 20 },
        series: { ...DAD_WHERE, seasons: [[1, 20, 2026]] satisfies SeriesSeason[] },
        others: [
          {
            ...DAD_WHERE_MBC,
            seasons: [
              [1, 4, 2026],
              [2, 12, 2027],
            ] satisfies SeriesSeason[],
            episodes: {
              1: [
                ["第1集", "2026-10-27"],
                ["第2集", "2026-11-03"],
                ["第3集", "2026-11-10"],
                ["第4集", "2026-11-17"],
              ],
            } as Record<number, Array<[string, string]>>,
          },
        ],
      },
      true,
    ],
  ])("a same-title show stays a rival when %s (#446)", async (_, sample, parent) => {
    const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
      ...sample,
      parent,
    });

    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(toolReplies[0]).toMatchObject({
      ok: false,
      error: "IDENTITY_CHECK_FAILED",
      reason: "ambiguous_tmdb_find",
    });
    expect(await externalIds(testDb, mediaId)).toEqual([]);
    expect(await mergedInto()).toBeNull();
  });

  // #447: TMDB lists 《圆桌派》 twice. The parent holds tv:95903; tv:314567 lists the same eight
  // seasons, year for year and count for count, its episodes named only 「第N集」, with no IDs or cast
  // of its own. The candidate's cast is illustrative.
  const ROUND_TABLE_SEASONS: SeriesSeason[] = [
    [1, 24, 2016],
    [2, 24, 2017],
    [3, 24, 2018],
    [4, 29, 2019],
    [5, 12, 2021],
    [6, 12, 2022],
    [7, 12, 2024],
    [8, 12, 2025],
  ];
  const ROUND_TABLE = {
    id: 95_903,
    name: "圆桌派",
    originalName: "圆桌派",
    seasons: ROUND_TABLE_SEASONS,
    cast: ["窦文涛"],
  };
  const ROUND_TABLE_DUPLICATE = {
    id: 314_567,
    name: "圆桌派",
    originalName: "圆桌派",
    seasons: ROUND_TABLE_SEASONS,
  };
  const roundTable8 = {
    title: "圆桌派 第八季",
    originalTitle: "圆桌派 第八季",
    douban: "37348320",
    entry: { year: 2025, episodes: 12 },
    series: ROUND_TABLE,
    others: [ROUND_TABLE_DUPLICATE],
    submit: { nativeId: "tv:95903", season: 8 },
  };

  test.each([
    ["without cast", ROUND_TABLE_DUPLICATE],
    ["with cast the candidate lists", { ...ROUND_TABLE_DUPLICATE, cast: ["窦文涛"] }],
  ])(
    "a same-title TMDB entry listing the parent's whole season table is no rival (#447): %s",
    async (_, duplicate) => {
      const { testDb, mediaId, parentId, mergedInto, runJobs } = await setupNumberedSeason({
        ...roundTable8,
        others: [duplicate],
        parent: true,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(await mergedInto()).toBe(parentId);
      expect(await externalIds(testDb, mediaId)).toEqual([]);
    },
  );

  test.each<[string, Parameters<typeof setupNumberedSeason>[0], boolean]>([
    ["no media holds the series", roundTable8, false],
    [
      "it lists a TVDB ID of its own",
      { ...roundTable8, others: [{ ...ROUND_TABLE_DUPLICATE, externalIds: { tvdb_id: 999_002 } }] },
      true,
    ],
    [
      "it lists an IMDb ID of its own",
      {
        ...roundTable8,
        others: [{ ...ROUND_TABLE_DUPLICATE, externalIds: { imdb_id: "tt99990002" } }],
      },
      true,
    ],
    [
      "it lists cast the candidate doesn't",
      { ...roundTable8, others: [{ ...ROUND_TABLE_DUPLICATE, cast: ["窦文涛", "某某某"] }] },
      true,
    ],
    [
      "only its season of the entry's year matches",
      {
        ...roundTable8,
        others: [
          {
            ...ROUND_TABLE_DUPLICATE,
            seasons: ROUND_TABLE_SEASONS.map(([season, count, year]): SeriesSeason =>
              season === 8 ? [season, count, year] : [season, (count ?? 0) + 1, year],
            ),
          },
        ],
      },
      true,
    ],
    [
      "it lists only some of the parent's seasons",
      {
        ...roundTable8,
        others: [{ ...ROUND_TABLE_DUPLICATE, seasons: ROUND_TABLE_SEASONS.slice(4) }],
      },
      true,
    ],
  ])(
    "a same-title TMDB entry with the same season stays a rival when %s (#447)",
    async (_, sample, parent) => {
      const { testDb, mediaId, toolReplies, mergedInto, runJobs } = await setupNumberedSeason({
        ...sample,
        parent,
      });

      expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      expect(toolReplies[0]).toMatchObject({
        ok: false,
        error: "IDENTITY_CHECK_FAILED",
        reason: "ambiguous_tmdb_find",
      });
      expect(await externalIds(testDb, mediaId)).toEqual([]);
      expect(await mergedInto()).toBeNull();
    },
  );

  // #386: 「干杯酒吧 第九季」 takes the whole series' TMDB ID (tv:141) through the IMDb chain, no
  // model step. Its own entry goes to the season it is, or it would stay the series' season 1
  // and block 「干杯酒吧 第一季」 from merging in.
  async function setupLaterSeasonEntry(input: {
    title: string;
    entry: { year: number; episodes: number };
    tmdb: { id: number; name: string; seasons: Array<[number, number, number, string?]> };
    locked?: boolean;
  }) {
    const imdb = "tt0083399";
    const ctx = await setup({
      baseline: "douban",
      type: "tv",
      title: input.title,
      originalTitle: input.tmdb.name,
      year: input.entry.year,
      seasons: [{ season: 1, episodeCount: input.entry.episodes, airYear: input.entry.year }],
      externalIds: [["imdb", imdb]],
      extraHttpStub(request) {
        const url = new URL(request.url);
        if (request.namespace === "tmdb" && url.pathname.endsWith(`/find/${imdb}`))
          return json(request.url, { movie_results: [], tv_results: [{ id: input.tmdb.id }] });
        if (request.namespace === "tmdb" && url.pathname.endsWith(`/tv/${input.tmdb.id}`))
          return json(request.url, {
            id: input.tmdb.id,
            name: input.tmdb.name,
            original_name: input.tmdb.name,
            first_air_date: `${input.tmdb.seasons[0]![2]}-09-30`,
            seasons: input.tmdb.seasons.map(([season, episodes, year, name]) => ({
              season_number: season,
              episode_count: episodes,
              air_date: `${year}-09-30`,
              name: name ?? `Season ${season}`,
            })),
            external_ids: { imdb_id: imdb },
          });
        return null;
      },
    });
    const db = ctx.testDb.writeDb;
    const entry = await db
      .insertInto("associations")
      .values({
        media_id: ctx.mediaId,
        namespace: "douban",
        native_id: "20444509",
        status: "confirmed",
        locked: input.locked ?? false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: entry.id,
        season: 1,
        episode_start: 1,
        episode_end: input.entry.episodes,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    const segments = () =>
      ctx.testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
        .where("association_id", "=", entry.id)
        .execute();
    const media = () =>
      ctx.testDb.readDb
        .selectFrom("media")
        .select(["baseline", "seasons"])
        .where("id", "=", ctx.mediaId)
        .executeTakeFirstOrThrow();
    return { ...ctx, segments, media };
  }
  const CHEERS_TMDB: Array<[number, number, number]> = [
    [1, 22, 1982],
    [2, 22, 1983],
    [3, 25, 1984],
    [4, 26, 1985],
    [5, 26, 1986],
    [6, 25, 1987],
    [7, 22, 1988],
    [8, 26, 1989],
    [9, 25, 1990],
    [10, 26, 1991],
    [11, 28, 1992],
  ];

  test("a later season's entry that takes its series' TMDB ID moves to the season its title names (#386)", async () => {
    const ctx = await setupLaterSeasonEntry({
      title: "干杯酒吧 第九季",
      entry: { year: 1990, episodes: 26 },
      tmdb: { id: 141, name: "Cheers", seasons: CHEERS_TMDB },
    });

    expect(await ctx.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toEqual([
      { namespace: "imdb", native_id: "tt0083399", source: "sync" },
      { namespace: "tmdb", native_id: "tv:141", source: "agent" },
    ]);
    // TMDB counts 25 in S9: positions kept, the 26th past its count, flagged.
    expect(await ctx.segments()).toEqual([
      { season: 9, episode_start: 1, episode_end: 26, baseline: "tmdb", needs_review: true },
    ]);
    expect(await ctx.media()).toMatchObject({
      baseline: "tmdb",
      seasons: CHEERS_TMDB.map(([season, episodeCount, airYear]) => ({
        season,
        episodeCount,
        airYear,
      })),
    });
  });

  test("a subtitle naming no season moves to its series' only season of its year and count (#386)", async () => {
    const ctx = await setupLaterSeasonEntry({
      title: "魔鬼的计谋：死亡重启",
      entry: { year: 2026, episodes: 14 },
      tmdb: {
        id: 214582,
        name: "데블스 플랜",
        seasons: [
          [1, 12, 2023],
          [2, 12, 2025],
          [3, 14, 2026],
        ],
      },
    });

    expect(await ctx.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toContainEqual({
      namespace: "tmdb",
      native_id: "tv:214582",
      source: "agent",
    });
    expect(await ctx.segments()).toEqual([
      { season: 3, episode_start: 1, episode_end: 14, baseline: "tmdb", needs_review: false },
    ]);
  });

  test("a later season's entry with a locked association keeps its coordinates (#386)", async () => {
    const ctx = await setupLaterSeasonEntry({
      title: "干杯酒吧 第九季",
      entry: { year: 1990, episodes: 26 },
      tmdb: { id: 141, name: "Cheers", seasons: CHEERS_TMDB },
      locked: true,
    });

    expect(await ctx.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    // The ID is written, as for an entry that places nowhere; the locked entry isn't moved.
    expect(await externalIds(ctx.testDb, ctx.mediaId)).toContainEqual({
      namespace: "tmdb",
      native_id: "tv:141",
      source: "agent",
    });
    expect(await ctx.segments()).toEqual([
      { season: 1, episode_start: 1, episode_end: 26, baseline: "douban", needs_review: false },
    ]);
    expect(await ctx.media()).toMatchObject({
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 26, airYear: 1990 }],
    });
  });

  test("a named season of another year or count off by more than one stays where it is (#386)", async () => {
    for (const entry of [
      { year: 1991, episodes: 26 },
      { year: 1990, episodes: 23 },
    ]) {
      const ctx = await setupLaterSeasonEntry({
        title: "干杯酒吧 第九季",
        entry,
        tmdb: { id: 141, name: "Cheers", seasons: CHEERS_TMDB },
      });
      expect(await ctx.runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
      // The series' ID is still written: only the entry's season stays unplaced.
      expect(await externalIds(ctx.testDb, ctx.mediaId)).toContainEqual({
        namespace: "tmdb",
        native_id: "tv:141",
        source: "agent",
      });
      expect(await ctx.segments()).toEqual([
        {
          season: 1,
          episode_start: 1,
          episode_end: entry.episodes,
          baseline: "douban",
          needs_review: false,
        },
      ]);
      expect(await ctx.media()).toMatchObject({ baseline: "douban" });
    }
  });

  test("approving the Douban request while TMDB is still missing reopens the demand to retry TMDB", async () => {
    const { testDb, mediaId, runJobs } = await setup({
      baseline: "douban",
      externalIds: [["imdb", "tt0137523"]],
      tmdbFindEmpty: true,
    });
    const demand = async () => (await listDemands(testDb.readDb, { mediaId }))[0]!;

    // TMDB not found, Douban change request submitted: waits for review.
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect((await demand()).status).toBe("awaiting_review");

    // Approval covers Douban but not TMDB: the demand is explorable again, not stuck.
    expect(await runJobs()).toEqual([EVIDENCE_CHECK_JOB_TYPE]);
    expect((await demand()).status).toBe("open");

    // The retry only has TMDB left; it is still not found, so the demand backs off.
    expect(await runJobs()).toEqual([EXPLORATION_JOB_TYPE]);
    expect((await demand()).status).toBe("not_found");
  });
});
