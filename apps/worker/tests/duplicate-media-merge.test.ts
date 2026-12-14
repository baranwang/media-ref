import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import { createApiApp } from "@media-ref/api/app";
import {
  approveChangeRequest,
  bilibiliAdapter,
  convergeDuplicateMedia,
  findSharedCatalogDuplicateMediaIdsInTx,
  createAdapterRegistry,
  createChangeRequest,
  createFakeOutboundClient,
  createTmdbGateway,
  DOUBAN_API,
  doubanAdapter,
  ensureExplorationAgentUser,
  EXPLORATION_JOB_TYPE,
  listDemands,
  mergeMedia,
  queryMediaByKey,
  recordDemandForRead,
  runTmdbDailySync,
  SEED_EVIDENCE_CHECK_JOB_TYPE,
  tencentAdapter,
  verifyAndAutoMergeDuplicateMedia,
  type AdapterRegistry,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type Tier3Adapter,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { sql } from "kysely";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import {
  approveInCore,
  createRpcClients,
  issueApiKeyRpc,
  mediaRef,
  signUpAndVerifyUser,
  TEST_BASE_URL,
  toProtoSegmentInput,
} from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-secret-for-duplicate-media-merge-regression-tests-0123456789";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

function createScheduledController(scheduledTime: Date): ScheduledController {
  return {
    scheduledTime: scheduledTime.getTime(),
    cron: "* * * * *",
    noRetry() {},
  };
}

function createQueueBatch(
  bodies: JobQueueMessage[],
  timestamp: Date = new Date(),
): {
  batch: MessageBatch<JobQueueMessage>;
} {
  const messages: Message<JobQueueMessage>[] = bodies.map((body, index) => ({
    id: `msg-${index + 1}-${body.jobId}-gen-${body.leaseGeneration}`,
    timestamp,
    body,
    attempts: 1,
    ack() {},
    retry() {},
  }));

  return {
    batch: {
      queue: "media-ref-jobs",
      messages,
      metadata: {
        metrics: {
          backlogCount: messages.length,
          backlogBytes: 0,
        },
      },
      ackAll() {},
      retryAll() {},
    },
  };
}

function createTier3BilibiliStub(): Tier3Adapter<"bilibili"> {
  return {
    ...bilibiliAdapter,
    tier: 3,
    async search() {
      return { status: "ok", candidates: [] };
    },
  };
}

function createTestPlatformRegistry(): AdapterRegistry {
  return createAdapterRegistry([createTier3BilibiliStub(), tencentAdapter]);
}

function createDoubanSubjectResponse(
  request: ExternalHttpRequest,
  options: {
    id: string;
    title: string;
    originalTitle?: string;
    year?: string;
    type?: "movie" | "tv";
    episodesCount?: number | null;
    imdbId?: string | null;
    aka?: string[];
  },
): ExternalHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    url: request.url,
    body: JSON.stringify({
      id: options.id,
      title: options.title,
      original_title: options.originalTitle ?? options.title,
      year: options.year ?? "2026",
      type: options.type ?? "tv",
      subtype: options.type ?? "tv",
      episodes_count: options.episodesCount ?? (options.type === "movie" ? null : 40),
      pubdate: [`${options.year ?? "2026"}-01-01(中国大陆)`],
      aka: options.aka ?? [],
      ...(options.imdbId ? { imdb: options.imdbId } : {}),
      pic: { normal: `https://img.doubanio.com/${options.id}.jpg` },
    }),
  };
}

function createDoubanHtmlResponse(
  request: ExternalHttpRequest,
  options: {
    id: string;
    title: string;
    year?: string;
    type?: "movie" | "tv";
    episodesCount?: number | null;
    imdbId?: string | null;
  },
): ExternalHttpResponse {
  const imdbBlock = options.imdbId ? `<span class="pl">IMDb:</span> ${options.imdbId}<br/>` : "";
  const epBlock =
    options.type !== "movie" && options.episodesCount
      ? `<span class="pl">集数:</span> ${options.episodesCount}<br/>`
      : "";
  return {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    url: request.url,
    body: `<!doctype html><html><head><title>${options.title} (豆瓣)</title></head><body><h1><span property="v:itemreviewed">${options.title}</span><span class="year">(${options.year ?? "2026"})</span></h1><div id="info">${epBlock}${imdbBlock}</div></body></html>`,
  };
}

describe("Duplicate media creation prevention & auto-merge (#99)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle) {
        await handle.cleanup();
      }
    }
  });

  test("exploration keeps the external-key demand separate until the catalog seed passes the evidence gate", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // Existing TMDB media 3e1981bd already holds seed_unconfirmed douban:35235320
    const tmdbMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "tmdb",
        native_id: "tv:203483",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    const seedDoubanAssoc = await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "seed_unconfirmed",
        needs_review: false,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("segments")
      .values({
        association_id: seedDoubanAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "tmdb",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    // Reading douban:35235320 with default includeUnconfirmed=false creates an external_key demand
    const queryResult = await queryMediaByKey(db, "douban:35235320");
    await recordDemandForRead(db, {
      rawKey: "douban:35235320",
      queryResult,
      now,
    });
    await db
      .updateTable("demands")
      .set({ demand_count: 10, next_eligible_at: now })
      .where("external_key", "=", "douban:35235320")
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
          return createDoubanSubjectResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
          });
        }
        if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/35235320")) {
          return createDoubanHtmlResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
          });
        }
        if (url.pathname.endsWith("/tv/203483")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 203483,
              name: "两京十五日",
              original_name: "两京十五日",
              first_air_date: "2026-06-01",
              seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(msg) {
          emitted.push(msg);
        },
      },
      adapterRegistry: createAdapterRegistry([
        createTier3BilibiliStub(),
        tencentAdapter,
        doubanAdapter,
      ]),
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken: "test-tmdb-token" },
        exploration: { dailyBudget: 10 },
      },
      explorationExecutor: async () => ({
        platformOutcomes: [{ namespace: "bilibili", status: "not_found" }],
      }),
      now: () => now,
    });

    await worker.scheduled(createScheduledController(now));
    const explorationMsgs = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(explorationMsgs).toHaveLength(1);

    await worker.queue(createQueueBatch(explorationMsgs, now).batch);

    const activeMedia = await db
      .selectFrom("media")
      .selectAll()
      .where("merged_into_media_id", "is", null)
      .execute();
    expect(activeMedia).toHaveLength(1);
    expect(activeMedia[0]!.id).toBe(tmdbMedia.id);

    expect(
      await db
        .selectFrom("demands")
        .select(["media_id", "status"])
        .where("external_key", "=", "douban:35235320")
        .executeTakeFirstOrThrow(),
    ).toEqual({ media_id: null, status: "not_found" });
    // Only the seed evidence job may confirm the catalog key.
    const doubanBeforeGate = await db
      .selectFrom("associations")
      .selectAll()
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .where("status", "!=", "delisted")
      .execute();
    expect(doubanBeforeGate).toHaveLength(1);
    expect(doubanBeforeGate[0]!.media_id).toBe(tmdbMedia.id);
    expect(doubanBeforeGate[0]!.status).toBe("seed_unconfirmed");

    emitted.length = 0;
    await worker.scheduled(createScheduledController(now));
    const seedMsgs = emitted.filter((m) => m.jobType === SEED_EVIDENCE_CHECK_JOB_TYPE);
    expect(seedMsgs).toHaveLength(1);
    await worker.queue(createQueueBatch(seedMsgs, now).batch);

    const doubanRows = await db
      .selectFrom("associations")
      .selectAll()
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .where("status", "!=", "delisted")
      .execute();
    expect(doubanRows).toHaveLength(1);
    expect(doubanRows[0]!.media_id).toBe(tmdbMedia.id);
    expect(doubanRows[0]!.status).toBe("confirmed");
    emitted.length = 0;
    await worker.scheduled(createScheduledController(now));
    const retries = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(retries).toHaveLength(1);
    await worker.queue(createQueueBatch(retries, now).batch);
    expect(
      await db
        .selectFrom("demands")
        .select("id")
        .where("external_key", "=", "douban:35235320")
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom("demands").select("id").where("media_id", "=", tmdbMedia.id).execute(),
    ).toHaveLength(1);
  });

  test("exploring external keys neither reuses wrong seeds nor moves their demands onto the seed owners", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // Existing TMDB media holds a BAD seed_unconfirmed douban:35235320 (wrong work) already flagged needs_review
    const wrongMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "完全不同的剧",
        original_title: "Completely Different Show",
        year: 2019,
        seasons: JSON.stringify([{ season: 1, episodeCount: 12, airYear: 2019 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values({
        media_id: wrongMedia.id,
        namespace: "tmdb",
        native_id: "tv:999111",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    const badSeed = await db
      .insertInto("associations")
      .values({
        media_id: wrongMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "seed_unconfirmed",
        needs_review: true,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    // Also create a second media whose seed_unconfirmed has needs_review=false but fails Evidence Gate
    const uncheckedWrongMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "另一部无关作品",
        original_title: "Another Wrong Show",
        year: 2020,
        seasons: JSON.stringify([{ season: 1, episodeCount: 10, airYear: 2020 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values({
        media_id: uncheckedWrongMedia.id,
        namespace: "tmdb",
        native_id: "tv:999222",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    const uncheckedBadSeed = await db
      .insertInto("associations")
      .values({
        media_id: uncheckedWrongMedia.id,
        namespace: "douban",
        native_id: "35235321",
        is_external_id: false,
        status: "seed_unconfirmed",
        needs_review: false,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("segments")
      .values({
        association_id: uncheckedBadSeed.id,
        season: 1,
        episode_start: 1,
        episode_end: 10,
        target_episode_start: 1,
        baseline: "tmdb",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    // A catalog's episode IMDb ID is not a whole-show identity chain either.
    for (const [mediaId, nativeId] of [
      [wrongMedia.id, "tt1234520"],
      [uncheckedWrongMedia.id, "tt1234521"],
    ] as const) {
      const episode = await db
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "imdb",
          native_id: nativeId,
          status: "confirmed",
          is_external_id: false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: episode.id,
          season: 1,
          episode_start: 1,
          episode_end: 1,
          target_episode_start: 1,
          baseline: "tmdb",
        })
        .execute();
    }
    for (const key of ["douban:35235320", "douban:35235321"]) {
      const qr = await queryMediaByKey(db, key);
      await recordDemandForRead(db, { rawKey: key, queryResult: qr, now });
      await db
        .updateTable("demands")
        .set({ demand_count: 10, next_eligible_at: now })
        .where("external_key", "=", key)
        .execute();
    }

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (
          url.hostname === "frodo.douban.com" &&
          (url.pathname.includes("35235320") || url.pathname.includes("35235321"))
        ) {
          const id = url.pathname.includes("35235320") ? "35235320" : "35235321";
          return createDoubanSubjectResponse(request, {
            id,
            title: "两京十五日",
            imdbId: id.endsWith("20") ? "tt1234520" : "tt1234521",
            year: "2026",
            type: "tv",
            episodesCount: 40,
          });
        }
        if (
          url.hostname === "movie.douban.com" &&
          (url.pathname.includes("/subject/35235320") || url.pathname.includes("/subject/35235321"))
        ) {
          const id = url.pathname.includes("35235320") ? "35235320" : "35235321";
          return createDoubanHtmlResponse(request, {
            id,
            title: "两京十五日",
            imdbId: id.endsWith("20") ? "tt1234520" : "tt1234521",
            year: "2026",
            type: "tv",
            episodesCount: 40,
          });
        }
        if (url.pathname.endsWith("/tv/999222")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 999222,
              name: "另一部无关作品",
              original_name: "Another Wrong Show",
              first_air_date: "2020-01-01",
              seasons: [{ season_number: 1, episode_count: 10, air_date: "2020-01-01" }],
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(msg) {
          emitted.push(msg);
        },
      },
      adapterRegistry: createAdapterRegistry([
        createTier3BilibiliStub(),
        tencentAdapter,
        doubanAdapter,
      ]),
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken: "test-tmdb-token" },
        exploration: { dailyBudget: 10 },
      },
      explorationExecutor: async () => ({
        platformOutcomes: [{ namespace: "bilibili", status: "not_found" }],
      }),
      now: () => now,
    });

    await worker.scheduled(createScheduledController(now));
    const explorationMsgs = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(explorationMsgs).toHaveLength(2);
    await worker.queue(createQueueBatch(explorationMsgs, now).batch);

    const externalDemands = await db
      .selectFrom("demands")
      .select(["external_key", "media_id", "status"])
      .where("external_key", "in", ["douban:35235320", "douban:35235321"])
      .orderBy("external_key")
      .execute();
    expect(externalDemands).toEqual(
      ["douban:35235320", "douban:35235321"].map((external_key) => ({
        external_key,
        media_id: null,
        status: "not_found",
      })),
    );
    expect(
      await db
        .selectFrom("demands")
        .select("id")
        .where("media_id", "in", [wrongMedia.id, uncheckedWrongMedia.id])
        .execute(),
    ).toEqual([]);

    // Neither wrong seed may become confirmed, and `needs_review=true` must NOT be queued again
    emitted.length = 0;
    await worker.scheduled(createScheduledController(now));
    const seedMsgs = emitted.filter((m) => m.jobType === SEED_EVIDENCE_CHECK_JOB_TYPE);
    expect(seedMsgs).toHaveLength(1);
    expect(seedMsgs[0]!.payload.associationId).toBe(uncheckedBadSeed.id);
    await worker.queue(createQueueBatch(seedMsgs, now).batch);

    const refreshedSeeds = await db
      .selectFrom("associations")
      .select(["id", "status", "needs_review"])
      .where("id", "in", [badSeed.id, uncheckedBadSeed.id])
      .execute();
    for (const row of refreshedSeeds) {
      expect(row.status).toBe("seed_unconfirmed");
      expect(row.needs_review).toBe(true);
    }
  });

  test.each([
    "verified single season",
    "multiple seasons",
    "wrong episode count",
    "conflicting sibling",
  ] as const)(
    "binds new-target catalog keys only with verified canonical coordinates: %s",
    async (scenario) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const now = new Date("2026-11-24T10:00:00.000Z");

      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          const url = new URL(request.url);
          if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
            return createDoubanSubjectResponse(request, {
              id: "35235320",
              title: "两京十五日",
              year: "2026",
              type: "tv",
              episodesCount: 40,
              imdbId: "tt9915020",
            });
          }
          if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/35235320")) {
            return createDoubanHtmlResponse(request, {
              id: "35235320",
              title: "两京十五日",
              year: "2026",
              type: "tv",
              episodesCount: 40,
              imdbId: "tt9915020",
            });
          }
          if (url.pathname.endsWith("/find/tt9915020")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                movie_results: [],
                tv_results: [{ id: 203483, name: "两京十五日" }],
              }),
            };
          }
          if (url.pathname.endsWith("/tv/203483")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                id: 203483,
                name: "两京十五日",
                original_name: "两京十五日",
                first_air_date: "2026-06-01",
                seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
                external_ids: { imdb_id: "tt9915020" },
              }),
            };
          }
          throw new Error(`Unexpected outbound URL: ${request.url}`);
        },
      });

      const existingTmdb = await db
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "tmdb",
          title: "两京十五日",
          original_title: "两京十五日",
          year: 2026,
          seasons: JSON.stringify(
            scenario === "multiple seasons"
              ? [
                  { season: 1, episodeCount: 8, airYear: 2025 },
                  { season: 2, episodeCount: 40, airYear: 2026 },
                ]
              : [
                  {
                    season: 1,
                    episodeCount: scenario === "wrong episode count" ? 8 : 40,
                    airYear: 2026,
                  },
                ],
          ),
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await db
        .insertInto("associations")
        .values([
          {
            media_id: existingTmdb.id,
            namespace: "tmdb",
            native_id: "tv:203483",
            is_external_id: true,
            status: "confirmed",
            needs_review: false,
            locked: false,
          },
          {
            media_id: existingTmdb.id,
            namespace: "imdb",
            native_id: "tt9915020",
            is_external_id: true,
            status: "confirmed",
            needs_review: false,
            locked: false,
          },
        ])
        .execute();

      const userId = "cr-submitter-1";
      await db
        .insertInto("user")
        .values({
          id: userId,
          name: "Submitter",
          email: "cr-submitter@example.com",
          emailVerified: true,
          role: "reviewer",
          createdAt: now,
          updatedAt: now,
        })
        .execute();

      const cr = await createChangeRequest(db, {
        submitterUserId: userId,
        targetExternalKey: "douban:35235320",
        namespace: "tencent",
        nativeId: "mzc00200999",
        variantDescription: "国语",
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 40, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
        now,
      });

      if (scenario !== "verified single season") {
        if (scenario === "conflicting sibling") {
          await db
            .insertInto("associations")
            .values({
              media_id: existingTmdb.id,
              namespace: "douban",
              native_id: "999999",
              status: "confirmed",
            })
            .execute();
        }
        const key = "douban:35235320";
        await recordDemandForRead(db, {
          rawKey: key,
          queryResult: await queryMediaByKey(db, key),
          now,
        });
        await expect(
          approveChangeRequest(db, outbound, {
            changeRequestId: cr.id,
            reviewerUserId: userId,
            now,
          }),
        ).rejects.toMatchObject({ code: "INVALID_SEGMENTS", status: 409 });
        const emitted: JobQueueMessage[] = [];
        const seenMedia: string[] = [];
        const worker = createBackgroundWorker({
          db,
          outbound,
          queue: {
            async send(m) {
              emitted.push(m);
            },
          },
          adapterRegistry: createTestPlatformRegistry(),
          config: { jobTypes: [EXPLORATION_JOB_TYPE], exploration: { dailyBudget: 10 } },
          explorationExecutor: async (ctx) => {
            seenMedia.push(ctx.media.id);
            return { platformOutcomes: [] };
          },
          now: () => now,
        });
        await worker.scheduled(createScheduledController(now));
        expect(emitted.length).toBeGreaterThan(0);
        await worker.queue(createQueueBatch(emitted, now).batch);
        expect(seenMedia).toEqual([]);
        expect(
          await db
            .selectFrom("demands")
            .select(["media_id", "status"])
            .where("external_key", "=", key)
            .execute(),
        ).toContainEqual({ media_id: null, status: "not_found" });
        expect((await queryMediaByKey(db, key)).kind).toBe("not_found");
        expect(
          await db
            .selectFrom("associations")
            .select("id")
            .where("namespace", "=", "tencent")
            .execute(),
        ).toEqual([]);
        return;
      }

      const approved = await approveChangeRequest(db, outbound, {
        changeRequestId: cr.id,
        reviewerUserId: userId,
        reason: "Confirmed",
        now,
        tmdbConfig: { accessToken: "test-tmdb-token" },
      });

      expect(approved.mediaId).toBe(existingTmdb.id);

      const activeMedia = await db
        .selectFrom("media")
        .selectAll()
        .where("merged_into_media_id", "is", null)
        .execute();
      expect(activeMedia).toHaveLength(1);

      const doubanRows = await db
        .selectFrom("associations")
        .selectAll()
        .where("is_external_id", "=", false)
        .where("namespace", "=", "douban")
        .where("native_id", "=", "35235320")
        .where("status", "=", "confirmed")
        .execute();
      expect(doubanRows).toHaveLength(1);
      expect(doubanRows[0]!.media_id).toBe(existingTmdb.id);
    },
  );

  test.each(["compatible owners", "distinct owners", "one wrong cross-reference"])(
    "Trakt approval verifies stored identity before merging demands with %s",
    async (scenario) => {
      const sameTitle = scenario === "compatible owners";
      const onlyWrongReference = scenario === "one wrong cross-reference";
      const handle = await createTestDb();
      handles.push(handle);
      const db = handle.writeDb;
      const createMovie = (title: string) =>
        db
          .insertInto("media")
          .values({ type: "movie", title, year: 2020 })
          .returning("id")
          .executeTakeFirstOrThrow();
      const tmdb = await createMovie("First film");
      const fetchedTitle = sameTitle ? "First film" : "Other film";
      const imdb = await createMovie(fetchedTitle);
      await db
        .insertInto("associations")
        .values([
          {
            media_id: tmdb.id,
            namespace: "tmdb",
            native_id: "movie:10",
            is_external_id: true,
            status: "confirmed",
          },
          {
            media_id: imdb.id,
            namespace: "imdb",
            native_id: onlyWrongReference ? "tt0000003" : "tt0000002",
            is_external_id: true,
            status: "confirmed",
          },
        ])
        .execute();
      const keys = ["trakt:movie:7", "imdb:tt0000002"];
      await db
        .insertInto("demands")
        .values(
          keys.map((external_key) => ({
            external_key,
            namespace_group: "platform" as const,
            demand_count: 3,
          })),
        )
        .execute();
      const cr = await createChangeRequest(db, {
        submitterUserId: await ensureExplorationAgentUser(db),
        targetExternalKey: keys[0]!,
        namespace: "douban",
        nativeId: "400",
        initialStatus: "needs_review",
      });
      const outbound = createFakeOutboundClient({
        fetchExternal({ url }) {
          expect(new URL(url).pathname).toBe("/movies/7");
          return {
            url,
            status: 200,
            headers: {},
            body: JSON.stringify({
              title: fetchedTitle,
              year: 2020,
              ids: { trakt: 7, tmdb: 10, imdb: "tt0000002" },
            }),
          };
        },
      });
      const approval = approveChangeRequest(db, outbound, {
        changeRequestId: cr.id,
        reviewerUserId: null,
      });
      if (sameTitle) {
        expect((await approval).mediaId).toBe(tmdb.id);
        expect(await listDemands(db, { mediaId: tmdb.id })).toMatchObject([{ demandCount: 6 }]);
        for (const key of keys) expect(await listDemands(db, { externalKey: key })).toEqual([]);
      } else if (onlyWrongReference) {
        const { mediaId } = await approval;
        expect([tmdb.id, imdb.id]).not.toContain(mediaId);
        expect(await listDemands(db, { mediaId })).toMatchObject([{ demandCount: 3 }]);
        expect(await listDemands(db, { externalKey: "imdb:tt0000002" })).toMatchObject([
          { mediaId: null, demandCount: 3 },
        ]);
        expect((await queryMediaByKey(db, "imdb:tt0000002")).kind).toBe("not_found");
      } else {
        await expect(approval).rejects.toMatchObject({ code: "INVALID_SEGMENTS", status: 409 });
        expect((await queryMediaByKey(db, keys[0]!)).kind).toBe("not_found");
        for (const key of keys)
          expect(await listDemands(db, { externalKey: key })).toMatchObject([
            { mediaId: null, demandCount: 3 },
          ]);
      }
      const row = await db
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", imdb.id)
        .executeTakeFirstOrThrow();
      expect(row.merged_into_media_id).toBe(sameTitle ? tmdb.id : null);
    },
  );

  test("an approval that merges takes the media's merge lock before its row lock (#251)", async () => {
    const handle = await createTestDb();
    handles.push(handle);
    const db = handle.writeDb;
    const createMovie = () =>
      db
        .insertInto("media")
        .values({ type: "movie", title: "First film", year: 2020 })
        .returning("id")
        .executeTakeFirstOrThrow();
    const tmdb = await createMovie();
    const imdb = await createMovie();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: tmdb.id,
          namespace: "tmdb",
          native_id: "movie:10",
          is_external_id: true,
          status: "confirmed",
        },
        {
          media_id: imdb.id,
          namespace: "imdb",
          native_id: "tt0000002",
          is_external_id: true,
          status: "confirmed",
        },
      ])
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: await ensureExplorationAgentUser(db),
      targetExternalKey: "trakt:movie:7",
      namespace: "douban",
      nativeId: "400",
      initialStatus: "needs_review",
    });
    const outbound = createFakeOutboundClient({
      fetchExternal({ url }) {
        return {
          url,
          status: 200,
          headers: {},
          body: JSON.stringify({
            title: "First film",
            year: 2020,
            ids: { trakt: 7, tmdb: 10, imdb: "tt0000002" },
          }),
        };
      },
    });

    // Another approval of the same media merging it, in mergeMediaInTx's order: the merge locks,
    // then the media rows FOR UPDATE.
    const ids = [tmdb.id, imdb.id].sort();
    let approval: Promise<{ mediaId: string }> | undefined;
    await db.transaction().execute(async (trx) => {
      for (const id of ids)
        await sql`select pg_advisory_xact_lock(1008, hashtext(${id}))`.execute(trx);
      approval = approveChangeRequest(db, outbound, {
        changeRequestId: cr.id,
        reviewerUserId: null,
      });
      approval.catch(() => {});
      for (let i = 0; ; i += 1) {
        const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks
          where locktype = 'advisory' and classid = 1008 and not granted
        `.execute(handle.readDb);
        if (waiting.rows[0]!.n > 0) break;
        if (i > 200) throw new Error("approval never waited on the merge lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Had the approval already key-share-locked a media row, the two would wait on each other: 40P01.
      await trx
        .selectFrom("media")
        .select("id")
        .where("id", "in", ids)
        .orderBy("id")
        .forUpdate()
        .execute();
    });
    expect((await approval!).mediaId).toBe(tmdb.id);
    const row = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", imdb.id)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(tmdb.id);
  });

  test("an approval does not wait for the merge lock of a collection duplicate it finds late (#254)", async () => {
    const handle = await createTestDb();
    handles.push(handle);
    const db = handle.writeDb;
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
          return createDoubanSubjectResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
            imdbId: "tt9915020",
          });
        }
        if (url.pathname.endsWith("/tv/203483")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 203483,
              name: "两京十五日",
              original_name: "两京十五日",
              first_air_date: "2026-06-01",
              seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
              external_ids: { imdb_id: "tt9915020" },
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });
    // The duplicate sorts before any media the approval creates: a merge of the pair takes its
    // merge lock first.
    const duplicate = await db
      .insertInto("media")
      .values({
        id: "00000000-0000-4000-8000-000000000001",
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const doubanAssoc = await db
      .insertInto("associations")
      .values({
        media_id: duplicate.id,
        namespace: "douban",
        native_id: "35235320",
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: doubanAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: await ensureExplorationAgentUser(db),
      targetExternalKey: "tmdb:tv:203483",
      namespace: "douban",
      nativeId: "35235320",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 40, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
      initialStatus: "needs_review",
    });
    const approve = () =>
      approveChangeRequest(db, outbound, {
        changeRequestId: cr.id,
        reviewerUserId: null,
        tmdbConfig: { accessToken: "test-tmdb-token" },
      });

    // Another approval or merge of the pair: the duplicate's merge lock, then the approved media's.
    let failure: unknown;
    await db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(1008, hashtext(${duplicate.id}))`.execute(trx);
      let settled = false;
      const approval = approve().then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          failure = error;
        },
      );
      for (let i = 0; !settled; i += 1) {
        const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks
          where locktype = 'advisory' and classid = 1008 and not granted
            and database = (select oid from pg_database where datname = current_database())
        `.execute(handle.readDb);
        if (waiting.rows[0]!.n > 0) break;
        if (i > 200) throw new Error("approval never reached the duplicate's merge lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Had the approval waited for the duplicate's lock while holding its own media's, the two
      // would wait on each other: 40P01.
      await sql`
        select pg_advisory_xact_lock(1008, l.objid::int4)
        from pg_locks l
        where l.locktype = 'advisory' and l.classid = 1008 and l.granted
          and l.pid <> pg_backend_pid()
          and l.database = (select oid from pg_database where datname = current_database())
      `.execute(trx);
      await approval;
    });
    expect(failure).toMatchObject({ code: "55P03" });

    // The retry, with no one holding the duplicate, merges it.
    const { mediaId } = await approve();
    expect(mediaId).not.toBe(duplicate.id);
    const row = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", duplicate.id)
      .executeTakeFirstOrThrow();
    expect(row.merged_into_media_id).toBe(mediaId);
  });

  test("catalog exploration automatically merges Douban-only duplicate into matching TMDB media via IMDb /find", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // 3e1981bd-style TMDB media (without Douban yet)
    const tmdbMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "tmdb",
        native_id: "tv:203483",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    // da1fa0d3-style Douban-only media with IMDb external ID
    const doubanMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const doubanAssoc = await db
      .insertInto("associations")
      .values({
        media_id: doubanMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: doubanAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      })
      .execute();
    await db
      .insertInto("associations")
      .values({
        media_id: doubanMedia.id,
        namespace: "imdb",
        native_id: "tt9915020",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    await db
      .insertInto("demands")
      .values({
        media_id: doubanMedia.id,
        season: null,
        namespace_group: "catalog",
        demand_count: 3,
        status: "open",
        next_eligible_at: now,
        last_demanded_at: now,
      })
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/find/tt9915020")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              movie_results: [],
              tv_results: [{ id: 203483, name: "两京十五日", first_air_date: "2026-06-01" }],
            }),
          };
        }
        if (url.pathname.endsWith("/tv/203483")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 203483,
              name: "两京十五日",
              original_name: "两京十五日",
              first_air_date: "2026-06-01",
              seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
              external_ids: { imdb_id: "tt9915020" },
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(msg) {
          emitted.push(msg);
        },
      },
      adapterRegistry: createTestPlatformRegistry(),
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken: "test-tmdb-token" },
        exploration: { dailyBudget: 10 },
      },
      now: () => now,
    });

    await worker.scheduled(createScheduledController(now));
    const explorationMsgs = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(explorationMsgs.length).toBeGreaterThan(0);

    await worker.queue(createQueueBatch(explorationMsgs, now).batch);

    const mergedDoubanMedia = await db
      .selectFrom("media")
      .select(["id", "merged_into_media_id"])
      .where("id", "=", doubanMedia.id)
      .executeTakeFirstOrThrow();
    expect(mergedDoubanMedia.merged_into_media_id).toBe(tmdbMedia.id);

    const movedDoubanAssoc = await db
      .selectFrom("associations")
      .selectAll()
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .where("status", "=", "confirmed")
      .execute();
    expect(movedDoubanAssoc).toHaveLength(1);
    expect(movedDoubanAssoc[0]!.media_id).toBe(tmdbMedia.id);

    const movedDemands = await listDemands(db, { mediaId: tmdbMedia.id });
    const catalogDemand = movedDemands.find((d) => d.namespaceGroup === "catalog");
    expect(catalogDemand).toBeDefined();
    expect(catalogDemand!.demandCount).toBe(3);
    expect(catalogDemand!.status).toBe("fulfilled");

    const openConflictAlerts = await db
      .selectFrom("review_alerts")
      .selectAll()
      .where("alert_type", "=", "agent_external_id_conflict")
      .where("status", "=", "open")
      .execute();
    expect(openConflictAlerts).toHaveLength(0);
  });

  test("catalog exploration merges duplicate media sharing douban:35235320 even without IMDb ID (exact #99 comment #4 state)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // 3e1981bd: has BOTH tmdb:tv:203483 and douban:35235320
    const tmdbMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "tmdb",
        native_id: "tv:203483",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();
    const tmdbDoubanAssoc = await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "confirmed",
        needs_review: false,
        locked: false,
        source: "agent",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: tmdbDoubanAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "tmdb",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    // da1fa0d3: Douban-only (no IMDb, no TMDB) also linked to douban:35235320
    const doubanMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const doubanOnlyAssoc = await db
      .insertInto("associations")
      .values({
        media_id: doubanMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: doubanOnlyAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    await db
      .insertInto("demands")
      .values({
        media_id: doubanMedia.id,
        season: null,
        namespace_group: "catalog",
        demand_count: 5,
        status: "open",
        next_eligible_at: now,
        last_demanded_at: now,
      })
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
          return createDoubanSubjectResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
          });
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(msg) {
          emitted.push(msg);
        },
      },
      adapterRegistry: createTestPlatformRegistry(),
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken: "test-tmdb-token" },
        exploration: { dailyBudget: 10 },
      },
      now: () => now,
    });

    await worker.scheduled(createScheduledController(now));
    const explorationMsgs = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(explorationMsgs.length).toBeGreaterThan(0);

    await worker.queue(createQueueBatch(explorationMsgs, now).batch);

    const refreshed = await db
      .selectFrom("media")
      .select(["id", "merged_into_media_id"])
      .where("id", "=", doubanMedia.id)
      .executeTakeFirstOrThrow();
    expect(refreshed.merged_into_media_id).toBe(tmdbMedia.id);

    const activeDouban = await db
      .selectFrom("associations")
      .selectAll()
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .where("status", "=", "confirmed")
      .execute();
    expect(activeDouban).toHaveLength(1);
    expect(activeDouban[0]!.media_id).toBe(tmdbMedia.id);

    const sourceDemands = await listDemands(db, { mediaId: doubanMedia.id });
    expect(sourceDemands).toHaveLength(0);
    const targetDemands = await listDemands(db, { mediaId: tmdbMedia.id });
    const catalogDemand = targetDemands.find((d) => d.namespaceGroup === "catalog");
    expect(catalogDemand?.demandCount).toBe(5);
    expect(catalogDemand?.status).toBe("fulfilled");
  });

  test("submitting and approving douban:35235320 onto TMDB media merges non-TMDB duplicate instead of rejecting with SEGMENT_OVERLAP, while distinct TMDB media still reject", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
          return createDoubanSubjectResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
            imdbId: "tt9915020",
          });
        }
        if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/35235320")) {
          return createDoubanHtmlResponse(request, {
            id: "35235320",
            title: "两京十五日",
            year: "2026",
            type: "tv",
            episodesCount: 40,
            imdbId: "tt9915020",
          });
        }
        if (url.pathname.endsWith("/tv/203483")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 203483,
              name: "两京十五日",
              original_name: "两京十五日",
              first_air_date: "2026-06-01",
              seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
              external_ids: { imdb_id: "tt9915020" },
            }),
          };
        }
        if (url.pathname.endsWith("/tv/888888")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 888888,
              name: "无关剧集",
              original_name: "Unrelated Show",
              first_air_date: "2021-01-01",
              seasons: [{ season_number: 1, episode_count: 12, air_date: "2021-01-01" }],
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: db,
      outbound,
      adapterRegistry: createTestPlatformRegistry(),
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });

    const submitter = await signUpAndVerifyUser(app, outbound, {
      email: "dup-submitter@example.com",
      password: "StrongPassword123!",
      name: "Submitter",
    });
    const reviewer = await signUpAndVerifyUser(app, outbound, {
      email: "dup-reviewer@example.com",
      password: "StrongPassword123!",
      name: "Reviewer",
    });
    await db
      .updateTable("user")
      .set({ role: "reviewer" })
      .where("id", "=", reviewer.userId)
      .execute();

    const submitKey = await issueApiKeyRpc(app, submitter.cookie, {
      name: "Submit Key",
      canSubmit: true,
    });

    // Existing non-TMDB duplicate holding douban:35235320
    const doubanMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const doubanAssoc = await db
      .insertInto("associations")
      .values({
        media_id: doubanMedia.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: doubanAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    const secondPart = await db
      .insertInto("media")
      .values({ type: "tv", baseline: "douban", title: "两京十五日 Part 2", year: 2026 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const secondPartAssoc = await db
      .insertInto("associations")
      .values({
        media_id: secondPart.id,
        namespace: "douban",
        native_id: "35235320",
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: secondPartAssoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 41,
        baseline: "douban",
      })
      .execute();
    expect(await convergeDuplicateMedia(db)).toMatchObject({ inspectedPairs: 1, mergedCount: 0 });

    // Unrelated TMDB show: submitting overlapping douban:35235320 MUST still be rejected
    const rpc = createRpcClients(app, { apiKey: submitKey.key });
    await expect(
      (async () => {
        const unrelatedCr = await rpc.changeRequest.createChangeRequest({
          target: mediaRef("tmdb:tv:888888"),
          namespace: "douban",
          nativeId: "35235320",
          segments: [
            toProtoSegmentInput({
              season: 1,
              episodeStart: 1,
              episodeEnd: 12,
              targetEpisodeStart: 1,
              baseline: "tmdb",
            }),
          ],
        });
        await approveInCore(
          { db, outbound },
          {
            id: unrelatedCr.changeRequest!.id,
            reason: "Should fail",
            reviewerUserId: reviewer.userId,
          },
        );
      })(),
    ).rejects.toThrow();

    // Clean unrelated CR row if created so next submission works cleanly
    const mediaStillUnmerged = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", doubanMedia.id)
      .executeTakeFirstOrThrow();
    expect(mediaStillUnmerged.merged_into_media_id).toBeNull();

    // Matching TMDB show (两京十五日 tmdb:tv:203483): submitting and approving douban:35235320 succeeds and merges doubanMedia!
    const matchingCr = await rpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:203483"),
      namespace: "douban",
      nativeId: "35235320",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 40,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });

    const approved = await approveInCore(
      { db, outbound },
      {
        id: matchingCr.changeRequest!.id,
        reason: "Merge duplicate",
        reviewerUserId: reviewer.userId,
      },
    );

    const tmdbMedia = await db
      .selectFrom("associations")
      .select("media_id")
      .where("is_external_id", "=", true)
      .where("namespace", "=", "tmdb")
      .where("native_id", "=", "tv:203483")
      .executeTakeFirstOrThrow();

    expect(approved.mediaId).toBe(tmdbMedia.media_id);

    const mergedSource = await db
      .selectFrom("media")
      .select(["id", "merged_into_media_id"])
      .where("id", "=", doubanMedia.id)
      .executeTakeFirstOrThrow();
    expect(mergedSource.merged_into_media_id).toBe(tmdbMedia.media_id);

    const doubanAfterMerge = await db
      .selectFrom("associations")
      .selectAll()
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .where("status", "=", "confirmed")
      .execute();
    expect(doubanAfterMerge.map((a) => a.media_id).sort()).toEqual(
      [tmdbMedia.media_id, secondPart.id].sort(),
    );
    expect(
      await db
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", secondPart.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ merged_into_media_id: null });
  });

  test.each([
    {
      targetStatus: "seed_unconfirmed",
      sourceStatus: "confirmed",
      sourceSeason: 2,
      siblingSeason: 2,
      merged: false,
    },
    {
      targetStatus: "seed_unconfirmed",
      sourceStatus: "confirmed",
      sourceSeason: 3,
      siblingSeason: 2,
      merged: true,
    },
    {
      targetStatus: "confirmed",
      sourceStatus: "seed_unconfirmed",
      sourceSeason: 2,
      siblingSeason: 2,
      merged: true,
    },
    {
      targetStatus: "seed_unconfirmed",
      sourceStatus: "confirmed",
      sourceSeason: null,
      siblingSeason: 2,
      merged: false,
    },
    {
      targetStatus: "seed_unconfirmed",
      sourceStatus: "confirmed",
      sourceSeason: null,
      siblingSeason: null,
      merged: true,
    },
    {
      targetStatus: "delisted",
      sourceStatus: "confirmed",
      sourceSeason: 2,
      siblingSeason: 2,
      merged: false,
    },
  ] as const)(
    "validates retained catalog segments ($targetStatus / $sourceStatus, incoming $sourceSeason, sibling $siblingSeason)",
    async ({ targetStatus, sourceStatus, sourceSeason, siblingSeason, merged }) => {
      const handle = await createTestDb();
      handles.push(handle);
      const db = handle.writeDb;
      const media = { type: "tv", title: "同一部剧", year: 2026 } as const;
      const target = await db
        .insertInto("media")
        .values({ ...media, baseline: "tmdb" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const source = await db
        .insertInto("media")
        .values({ ...media, baseline: "douban" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const rows = await db
        .insertInto("associations")
        .values([
          { media_id: target.id, namespace: "douban", native_id: "1", status: targetStatus },
          { media_id: source.id, namespace: "douban", native_id: "1", status: sourceStatus },
          ...(siblingSeason === null
            ? []
            : [
                {
                  media_id: target.id,
                  namespace: "douban",
                  native_id: "2",
                  status: "confirmed",
                } as const,
              ]),
        ])
        .returning(["id", "media_id", "native_id"])
        .execute();
      const targetRow = rows.find((row) => row.media_id === target.id && row.native_id === "1")!;
      for (const row of rows) {
        const season =
          row.media_id === source.id ? sourceSeason : row.native_id === "2" ? siblingSeason : 1;
        if (season !== null) {
          await db
            .insertInto("segments")
            .values({
              association_id: row.id,
              season,
              episode_start: 1,
              episode_end: 10,
              target_episode_start: 1,
              baseline: "tmdb",
            })
            .execute();
        }
      }

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: source.id,
        mediaIdB: target.id,
        actorUserId: null,
        reason: "shared catalog",
      });
      expect(result).toMatchObject(
        merged
          ? { merged, targetMediaId: target.id }
          : { merged, blockReason: "conflicting_catalog_association:douban" },
      );
      expect(
        await db
          .selectFrom("media")
          .select("merged_into_media_id")
          .where("id", "=", source.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ merged_into_media_id: merged ? target.id : null });
      const storedSeason = merged && sourceStatus === "confirmed" ? sourceSeason : 1;
      expect(
        await db
          .selectFrom("segments")
          .select("season")
          .where("association_id", "=", targetRow.id)
          .execute(),
      ).toEqual(storedSeason === null ? [] : [{ season: storedSeason }]);
      expect(
        await db
          .selectFrom("associations")
          .select("status")
          .where("id", "=", targetRow.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: merged ? "confirmed" : targetStatus });
    },
  );

  test.each([
    "season_episode_count_mismatch",
    "locked_association",
    "conflicting_confirmed_segments",
  ] as const)("keeps both media and their confirmed mappings on %s", async (reason) => {
    const handle = await createTestDb();
    handles.push(handle);
    const db = handle.writeDb;
    const owners = [];
    for (const source of [false, true]) {
      const owner = await db
        .insertInto("media")
        .values({
          type: "tv",
          title: "Shared show",
          baseline: "tmdb",
          year: 2026,
          created_at: new Date(source ? "2026-02-02" : "2026-01-01"),
          seasons: JSON.stringify([
            {
              season: 1,
              episodeCount: reason === "season_episode_count_mismatch" && source ? 52 : 10,
              airYear: 2026,
            },
          ]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      owners.push(owner.id);
      const row = await db
        .insertInto("associations")
        .values({
          media_id: owner.id,
          namespace: "douban",
          native_id: "1000",
          status: "confirmed",
          locked: reason === "locked_association" && source,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: 1,
          episode_start: 1,
          episode_end: 10,
          target_episode_start: reason === "conflicting_confirmed_segments" && source ? 2 : 1,
          baseline: "tmdb",
        })
        .execute();
    }
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: owners[0]!,
        mediaIdB: owners[1]!,
        actorUserId: null,
        reason: "shared catalog",
      }),
    ).toMatchObject({ merged: false, blockReason: reason });
    expect(
      await db.selectFrom("media").select("id").where("merged_into_media_id", "is", null).execute(),
    ).toHaveLength(2);
    expect(await db.selectFrom("segments").select("id").execute()).toHaveLength(2);
  });

  test("mergeMedia preserves confirmed association over seed_unconfirmed, coalesces overlapping demands, and resolves pairwise conflict alerts", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    const actorId = "merge-actor-1";
    await db
      .insertInto("user")
      .values({
        id: actorId,
        name: "Merge Actor",
        email: "merge-actor@example.com",
        emailVerified: true,
        role: "reviewer",
        createdAt: now,
        updatedAt: now,
      })
      .execute();

    const target = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: target.id,
          namespace: "tmdb",
          native_id: "tv:203483",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          // Target only has seed_unconfirmed without segments
          media_id: target.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    const source = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const sourceDouban = await db
      .insertInto("associations")
      .values({
        media_id: source.id,
        namespace: "douban",
        native_id: "35235320",
        is_external_id: false,
        status: "confirmed",
        needs_review: true,
        locked: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: sourceDouban.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    // Overlapping demand rows (-1, 'catalog') + source-only demand row (1, 'platform') + open pairwise alert
    await db
      .insertInto("demands")
      .values([
        {
          media_id: target.id,
          season: null,
          namespace_group: "catalog",
          demand_count: 2,
          status: "open",
          next_eligible_at: now,
          last_demanded_at: now,
        },
        {
          media_id: source.id,
          season: null,
          namespace_group: "catalog",
          demand_count: 4,
          status: "open",
          next_eligible_at: now,
          last_demanded_at: now,
        },
        {
          media_id: target.id,
          season: 1,
          namespace_group: "platform",
          demand_count: 1,
          status: "leased",
          lease_generation: 3,
          lease_expires_at: new Date(now.getTime() + 60_000),
          next_eligible_at: now,
          last_demanded_at: now,
        },
        {
          media_id: source.id,
          season: 1,
          namespace_group: "platform",
          demand_count: 1,
          status: "open",
          next_eligible_at: now,
          last_demanded_at: now,
        },
      ])
      .execute();

    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: source.id,
        association_id: null,
        status: "open",
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: "tv:203483",
          conflictingMediaId: target.id,
        }),
      })
      .execute();

    await mergeMedia(db, {
      sourceMediaId: source.id,
      targetMediaId: target.id,
      actorUserId: actorId,
      reason: "Test merge",
      now,
    });

    const mergedDouban = await db
      .selectFrom("associations")
      .selectAll()
      .where("media_id", "=", target.id)
      .where("is_external_id", "=", false)
      .where("namespace", "=", "douban")
      .where("native_id", "=", "35235320")
      .executeTakeFirstOrThrow();
    expect(mergedDouban.status).toBe("confirmed");
    expect(mergedDouban.needs_review).toBe(true);

    const mergedSegs = await db
      .selectFrom("segments")
      .selectAll()
      .where("association_id", "=", mergedDouban.id)
      .execute();
    expect(mergedSegs).toHaveLength(1);
    expect(mergedSegs[0]!.episode_end).toBe(40);

    const sourceDemands = await listDemands(db, { mediaId: source.id });
    expect(sourceDemands).toHaveLength(0);
    const targetDemands = await listDemands(db, { mediaId: target.id });
    const catalogDemand = targetDemands.find(
      (d) => d.season === null && d.namespaceGroup === "catalog",
    );
    const platformDemand = targetDemands.find(
      (d) => d.season === 1 && d.namespaceGroup === "platform",
    );
    expect(catalogDemand?.demandCount).toBe(6);
    expect(platformDemand).toMatchObject({
      demandCount: 2,
      status: "leased",
      leaseGeneration: 3,
      leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
    });

    const conflictAlerts = await db
      .selectFrom("review_alerts")
      .selectAll()
      .where("alert_type", "=", "agent_external_id_conflict")
      .execute();
    expect(conflictAlerts).toHaveLength(1);
    expect(conflictAlerts[0]!.status).toBe("resolved");
  });

  test("an exploration IMDb collision with mismatched snapshots waits for cooldown and merges only after correction", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // Existing movie
    const movieMedia = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "tmdb",
        title: "Fight Club",
        original_title: "Fight Club",
        year: 1999,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: movieMedia.id,
        namespace: "tmdb",
        native_id: "movie:550",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    // Different media with incompatible title/year (`Totally Unrelated Movie` 2024) sharing same IMDb -> MUST NOT auto-merge!
    const mismatchTvMedia = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "Totally Unrelated Movie",
        original_title: "Totally Unrelated Movie",
        year: 2024,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: mismatchTvMedia.id,
          namespace: "douban",
          native_id: "99999999",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: mismatchTvMedia.id,
          namespace: "imdb",
          native_id: "tt0137523",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    await db
      .insertInto("demands")
      .values({
        media_id: mismatchTvMedia.id,
        season: null,
        namespace_group: "catalog",
        demand_count: 1,
        status: "open",
        next_eligible_at: now,
        last_demanded_at: now,
      })
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/find/tt0137523")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              movie_results: [{ id: 550, title: "Fight Club" }],
              tv_results: [],
            }),
          };
        }
        if (url.pathname.endsWith("/movie/550")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 550,
              title: "Fight Club",
              original_title: "Fight Club",
              release_date: "1999-10-15",
              external_ids: { imdb_id: "tt0137523" },
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(msg) {
          emitted.push(msg);
        },
      },
      adapterRegistry: createTestPlatformRegistry(),
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken: "test-tmdb-token" },
        exploration: { dailyBudget: 10 },
      },
      now: () => now,
    });

    await worker.scheduled(createScheduledController(now));
    const explorationMsgs = emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE);
    expect(explorationMsgs).toHaveLength(1);

    await worker.queue(createQueueBatch(explorationMsgs, now).batch);

    const stillUnmerged = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mismatchTvMedia.id)
      .executeTakeFirstOrThrow();
    expect(stillUnmerged.merged_into_media_id).toBeNull();

    const conflictAlerts = await db
      .selectFrom("review_alerts")
      .selectAll()
      .where("alert_type", "=", "agent_external_id_conflict")
      .where("status", "=", "open")
      .execute();
    expect(conflictAlerts).toHaveLength(1);
    expect(conflictAlerts[0]!.details).toMatchObject({
      autoMergeCheckedAt: now.toISOString(),
      matchedBy: { imdb: "tt0137523" },
    });

    const options = { outbound, tmdbConfig: { accessToken: "test-tmdb-token" } };
    expect((await convergeDuplicateMedia(db, { ...options, now })).inspectedPairs).toBe(0);
    const stillBlocked = await convergeDuplicateMedia(db, {
      ...options,
      now: new Date("2026-11-25T10:00:00Z"),
    });
    expect(stillBlocked).toMatchObject({ inspectedPairs: 1, mergedCount: 0 });
    await db
      .updateTable("media")
      .set({ title: "Fight Club", year: 1999 })
      .where("id", "=", mismatchTvMedia.id)
      .execute();
    const retry = await convergeDuplicateMedia(db, {
      ...options,
      now: new Date("2026-12-01T10:00:00Z"),
    });
    expect(retry.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: mismatchTvMedia.id, targetMediaId: movieMedia.id }),
    ]);
    expect(
      await db
        .selectFrom("review_alerts")
        .select("status")
        .where("id", "=", conflictAlerts[0]!.id)
        .executeTakeFirst(),
    ).toEqual({ status: "resolved" });
  });

  test.each([
    ["owner moved", 0, "resolved"],
    ["claimant IMDb changed", 0, "resolved"],
    ["empty IMDb lookup", 1, "open"],
    ["ambiguous IMDb lookup", 1, "resolved"],
    ["TMDB withdrew IMDb", 2, "resolved"],
    ["incomplete upstream IDs", 2, "open"],
    ["conflicting upstream TVDB", 2, "resolved"],
    ["owner moved during fetch", 2, "resolved"],
    ["alert closed during fetch", 2, "resolved"],
    ["both redirected to a third film", 0, "resolved"],
    ["invalid other UUID", 0, "resolved"],
    ["delisted owner", 0, "resolved"],
    ["invalid native ID", 0, "resolved"],
    ["invalid namespace", 0, "resolved"],
    ["missing proof", 0, "resolved"],
  ] as const)(
    "a conflict alert keeps same-name films separate when %s",
    async (change, requests, status) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const [claimant, owner, third] = await db
        .insertInto("media")
        .values(
          ["Same Film", "Same Film", "Third Film"].map((title) => ({
            type: "movie" as const,
            title,
            year: 1999,
          })),
        )
        .returning("id")
        .execute();
      await db
        .insertInto("associations")
        .values([
          {
            media_id: claimant!.id,
            namespace: "imdb",
            native_id: change === "claimant IMDb changed" ? "tt9999999" : "tt0137523",
            is_external_id: true,
            status: "confirmed",
          },
          {
            media_id: change === "owner moved" ? third!.id : owner!.id,
            namespace: "tmdb",
            native_id: "movie:550",
            is_external_id: true,
            status: change === "delisted owner" ? "delisted" : "confirmed",
          },
        ])
        .execute();
      if (change === "conflicting upstream TVDB") {
        await db
          .insertInto("associations")
          .values({
            media_id: claimant!.id,
            namespace: "tvdb",
            native_id: "123",
            is_external_id: true,
            status: "confirmed",
          })
          .execute();
      }
      const alert = await db
        .insertInto("review_alerts")
        .values({
          media_id: claimant!.id,
          alert_type: "agent_external_id_conflict",
          details: JSON.stringify({
            namespace: change === "invalid namespace" ? "douban" : "tmdb",
            nativeId: change === "invalid native ID" ? "movie:bad" : "movie:550",
            conflictingMediaId: change === "invalid other UUID" ? "bad-id" : owner!.id,
            ...(change === "missing proof" ? {} : { matchedBy: { imdb: "tt0137523" } }),
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (change === "both redirected to a third film") {
        for (const source of [owner!, claimant!])
          await mergeMedia(db, {
            sourceMediaId: source.id,
            targetMediaId: third!.id,
            actorUserId: null,
            reason: "prior merge",
          });
        expect(
          await db
            .selectFrom("review_alerts")
            .select(["status", "media_id"])
            .where("id", "=", alert.id)
            .executeTakeFirst(),
        ).toEqual({ status: "open", media_id: third!.id });
      }
      const outbound = createFakeOutboundClient({
        async fetchExternal(request) {
          const lookup = new URL(request.url).pathname.includes("/find/");
          if (!lookup && change === "owner moved during fetch") {
            await db
              .updateTable("associations")
              .set({ media_id: third!.id })
              .where("namespace", "=", "tmdb")
              .execute();
          }
          if (!lookup && change === "alert closed during fetch") {
            await db
              .updateTable("review_alerts")
              .set({ status: "resolved", resolved_at: new Date() })
              .where("id", "=", alert.id)
              .execute();
          }
          const body = lookup
            ? {
                movie_results:
                  change === "empty IMDb lookup"
                    ? []
                    : change === "ambiguous IMDb lookup"
                      ? [{ id: 550 }, { id: 551 }]
                      : [{ id: 550 }],
              }
            : {
                id: 550,
                title: "Same Film",
                release_date: "1999-01-01",
                external_ids: {
                  imdb_id:
                    change === "incomplete upstream IDs"
                      ? null
                      : change === "TMDB withdrew IMDb"
                        ? "tt0000001"
                        : "tt0137523",
                  tvdb_id: 456,
                },
              };
          return { status: 200, url: request.url, headers: {}, body: JSON.stringify(body) };
        },
      });
      expect((await convergeDuplicateMedia(db, { outbound })).mergedCount).toBe(0);
      expect(
        await db
          .selectFrom("media")
          .select("id")
          .where("merged_into_media_id", "is", null)
          .execute(),
      ).toHaveLength(change === "both redirected to a third film" ? 1 : 3);
      expect(
        await db
          .selectFrom("review_alerts")
          .select("status")
          .where("id", "=", alert.id)
          .executeTakeFirst(),
      ).toEqual({ status });
      expect(outbound.httpRequests).toHaveLength(requests);
    },
  );

  test("unchecked conflicts go first, then the least recently checked; the third failed attempt ends the round", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-25T10:00:00Z");
    const hours = (n: number) => new Date(now.getTime() + n * 3_600_000);
    const [a, b] = await db
      .insertInto("media")
      .values(["Claimant", "Owner"].map((title) => ({ title, type: "movie" as const })))
      .returning("id")
      .execute();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: a!.id,
          namespace: "imdb",
          native_id: "tt12345",
          is_external_id: true,
          status: "confirmed",
        },
        {
          media_id: b!.id,
          namespace: "tmdb",
          native_id: "movie:123",
          is_external_id: true,
          status: "confirmed",
        },
      ])
      .execute();
    const alerts = await db
      .insertInto("review_alerts")
      .values(
        [-2, -4, null, 0].map((h, i) => ({
          alert_type: "agent_external_id_conflict",
          media_id: a!.id,
          created_at: hours(i - 24),
          details: JSON.stringify({
            namespace: "tmdb",
            nativeId: "movie:123",
            otherMediaId: b!.id,
            matchedBy: { imdb: "tt12345" },
            ...(h !== null ? { autoMergeCheckedAt: hours(h).toISOString() } : {}),
          }),
        })),
      )
      .returning("id")
      .execute();
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        return { url: request.url, headers: {}, status: 503, body: "" };
      },
    });
    const run = (h: number, batchSize: number) =>
      convergeDuplicateMedia(db, { now: hours(h), batchSize, outbound });
    for (const index of [2, 1, 0]) {
      expect((await run(0, 1)).inspectedPairs).toBe(1);
      const row = await db
        .selectFrom("review_alerts")
        .select(["details", "status"])
        .where("id", "=", alerts[index]!.id)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("open");
      expect(row.details).toMatchObject({
        autoMergeCheckedAt: now.toISOString(),
        autoMergeBlockedReason: "tmdb_lookup_failed",
      });
    }
    expect((await run(0, 10)).inspectedPairs).toBe(0);
    expect(outbound.httpRequests).toHaveLength(3);
    expect((await run(6, 10)).inspectedPairs).toBe(4);
    expect((await run(29, 10)).inspectedPairs).toBe(2);
    expect((await run(30, 10)).inspectedPairs).toBe(0);
    const closed = await db.selectFrom("review_alerts").select(["status", "details"]).execute();
    expect(closed).toHaveLength(4);
    for (const row of closed) {
      expect(row).toMatchObject({
        status: "resolved",
        details: { autoMergeAttempts: 3, lastAutoMergeBlockedReason: "tmdb_lookup_failed" },
      });
    }
  });

  test.each(["immediate", "retry", "withdrawn"])("TMDB sync IMDb collision: %s", async (mode) => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    const tmdbMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: tmdbMedia.id,
        namespace: "tmdb",
        native_id: "tv:203483",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    // Non-TMDB duplicate holding douban:35235320 + imdb:tt9915020
    const doubanMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: mode === "immediate" ? "两京十五日" : "未校正的标题",
        original_title: null,
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const doubanAssoc = await db
      .insertInto("associations")
      .values([
        {
          media_id: doubanMedia.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: doubanMedia.id,
          namespace: "imdb",
          native_id: "tt9915020",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .returning("id")
      .execute();
    await db
      .insertInto("segments")
      .values({
        association_id: doubanAssoc[0]!.id,
        season: 1,
        episode_start: 1,
        episode_end: 40,
        target_episode_start: 1,
        baseline: "douban",
        non_linear: false,
        needs_review: false,
      })
      .execute();

    let upstreamImdb = "tt9915020";
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/tv/changes")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              page: 1,
              total_pages: 1,
              total_results: 1,
              results: [{ id: 203483, adult: false }],
            }),
          };
        }
        if (url.pathname.endsWith("/tv/203483")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 203483,
              name: "两京十五日",
              original_name: "两京十五日",
              first_air_date: "2026-06-01",
              seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
              external_ids: { imdb_id: upstreamImdb },
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    await runTmdbDailySync(db, outbound, {
      now,
      tmdbGateway: createTmdbGateway(outbound, { accessToken: "test-tmdb-token" }),
    });

    if (mode !== "immediate") {
      const alert = await db
        .selectFrom("review_alerts")
        .selectAll()
        .where("alert_type", "=", "agent_external_id_conflict")
        .executeTakeFirstOrThrow();
      expect(alert.details).toMatchObject({
        source: "tmdb_sync",
        claimantMediaId: tmdbMedia.id,
        otherMediaId: doubanMedia.id,
        autoMergeCheckedAt: now.toISOString(),
      });
      await db
        .updateTable("media")
        .set({ title: "两京十五日" })
        .where("id", "=", doubanMedia.id)
        .execute();
      if (mode === "withdrawn") upstreamImdb = "tt0000001";
      outbound.reset();
      const worker = createBackgroundWorker({
        db,
        outbound,
        queue: { async send() {} },
        config: {
          enableDailyTmdbSync: false,
          tmdb: { apiBaseUrl: "https://tmdb.test/3", accessToken: "configured-token" },
        },
      });
      await worker.scheduled(createScheduledController(new Date("2026-11-26T10:00:00Z")));
      // The Douban entry's premiere is read too (ADR 0009); Douban failing here leaves the merge
      // to the other placement rules.
      expect(outbound.httpRequests).toEqual([
        expect.objectContaining({
          url: expect.stringContaining("https://tmdb.test/3/tv/203483"),
          headers: expect.objectContaining({ authorization: "Bearer configured-token" }),
        }),
        ...(mode === "withdrawn"
          ? []
          : [expect.objectContaining({ url: expect.stringContaining("/subject/35235320") })]),
      ]);
      expect(
        await db
          .selectFrom("review_alerts")
          .select("status")
          .where("id", "=", alert.id)
          .executeTakeFirst(),
      ).toEqual({ status: "resolved" });
    }

    const mergedRow = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", doubanMedia.id)
      .executeTakeFirstOrThrow();
    if (mode === "withdrawn") {
      expect(mergedRow.merged_into_media_id).toBeNull();
      return;
    }
    expect(mergedRow.merged_into_media_id).toBe(tmdbMedia.id);

    const movedImdb = await db
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .selectAll()
      .where("media_id", "=", tmdbMedia.id)
      .where("namespace", "=", "imdb")
      .executeTakeFirstOrThrow();
    expect(movedImdb.native_id).toBe("tt9915020");
  });

  test("convergeDuplicateMedia is idempotent across runs, merges shared Douban duplicates, and skips mismatched works", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    const tmdbMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const dupDoubanMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "两京十五日",
        original_title: "两京十五日",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 40, airYear: 2026 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const unrelatedMedia = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "完全无关的剧",
        original_title: "Unrelated Drama",
        year: 2020,
        seasons: JSON.stringify([{ season: 1, episodeCount: 12, airYear: 2020 }]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values([
        {
          media_id: tmdbMedia.id,
          namespace: "tmdb",
          native_id: "tv:203483",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: unrelatedMedia.id,
          namespace: "tmdb",
          native_id: "tv:777777",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: tmdbMedia.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: dupDoubanMedia.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: unrelatedMedia.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    const first = await convergeDuplicateMedia(db, { now });
    expect(first.mergedCount).toBe(1);
    expect(first.mergedPairs).toEqual([
      expect.objectContaining({
        sourceMediaId: dupDoubanMedia.id,
        targetMediaId: tmdbMedia.id,
      }),
    ]);

    const mergedRow = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", dupDoubanMedia.id)
      .executeTakeFirstOrThrow();
    expect(mergedRow.merged_into_media_id).toBe(tmdbMedia.id);

    const unrelatedRow = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", unrelatedMedia.id)
      .executeTakeFirstOrThrow();
    expect(unrelatedRow.merged_into_media_id).toBeNull();

    // Idempotent second sweep: dupDoubanMedia already merged, unrelated stays skipped
    const second = await convergeDuplicateMedia(db, { now });
    expect(second.mergedCount).toBe(0);
  });

  test("verifyAndAutoMergeDuplicateMedia refuses to merge unrelated media sharing a bad seed even after fetching shared catalog aliases", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    const unrelatedA = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "完全无关电影甲",
        original_title: "Unrelated Film Alpha",
        year: 2024,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const unrelatedB = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "完全无关电影乙",
        original_title: "Unrelated Film Beta",
        year: 2024,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values([
        {
          media_id: unrelatedA.id,
          namespace: "douban",
          native_id: "999001",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: unrelatedB.id,
          namespace: "douban",
          native_id: "999001",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    // Positive cross-language pair sharing douban:1292000 where BOTH sides independently match the entry
    const tmdbFightClub = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "tmdb",
        title: "Fight Club",
        original_title: "Fight Club",
        year: 1999,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const doubanFightClub = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "搏击俱乐部",
        original_title: null,
        year: 1999,
        seasons: JSON.stringify([]),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values([
        {
          media_id: tmdbFightClub.id,
          namespace: "tmdb",
          native_id: "movie:550",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: tmdbFightClub.id,
          namespace: "douban",
          native_id: "1292000",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: doubanFightClub.id,
          namespace: "douban",
          native_id: "1292000",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("999001")) {
          return createDoubanSubjectResponse(request, {
            id: "999001",
            title: "第三部无关作品",
            originalTitle: "Third Movie",
            year: "2024",
            type: "movie",
            aka: ["Third Movie Alias"],
          });
        }
        if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/999001")) {
          return createDoubanHtmlResponse(request, {
            id: "999001",
            title: "第三部无关作品",
            year: "2024",
            type: "movie",
          });
        }
        if (url.hostname === "frodo.douban.com" && url.pathname.includes("1292000")) {
          return createDoubanSubjectResponse(request, {
            id: "1292000",
            title: "搏击俱乐部",
            originalTitle: "Fight Club",
            year: "1999",
            type: "movie",
            aka: ["Fight Club"],
          });
        }
        if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/1292000")) {
          return createDoubanHtmlResponse(request, {
            id: "1292000",
            title: "搏击俱乐部",
            year: "1999",
            type: "movie",
          });
        }
        if (url.pathname.endsWith("/movie/550")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 550,
              title: "Fight Club",
              original_title: "Fight Club",
              release_date: "1999-10-15",
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });

    const blocked = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: unrelatedA.id,
      mediaIdB: unrelatedB.id,
      actorUserId: null,
      reason: "test_bad_shared_seed",
      outbound,
      tmdbConfig: { accessToken: "test-tmdb-token" },
      now,
    });
    expect(blocked.merged).toBe(false);
    if (!blocked.merged) {
      expect(blocked.blockReason).toBe("title_mismatch");
    }

    const validCrossLang = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: tmdbFightClub.id,
      mediaIdB: doubanFightClub.id,
      actorUserId: null,
      reason: "test_valid_cross_language",
      outbound,
      tmdbConfig: { accessToken: "test-tmdb-token" },
      now,
    });
    expect(validCrossLang.merged).toBe(true);
    if (validCrossLang.merged) {
      expect(validCrossLang.targetMediaId).toBe(tmdbFightClub.id);
    }
  });

  test.each(["active", "delisted", "flagged"])(
    "catalog retries are bounded and require live coverage after alias lookup: %s",
    async (coverage) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const media = await db
        .insertInto("media")
        .values(
          ["搏击俱乐部", "Fight Club"].map((title) => ({
            title,
            type: "movie" as const,
            year: 1999,
          })),
        )
        .returning("id")
        .execute();
      await db
        .insertInto("associations")
        .values(
          media.flatMap((m) =>
            (["bangumi", "douban"] as const).map((namespace) => ({
              media_id: m.id,
              namespace,
              native_id: "1292000",
              status: "confirmed" as const,
            })),
          ),
        )
        .execute();
      let corrected = false;
      const outbound = createFakeOutboundClient({
        async fetchExternal(request) {
          if (request.namespace === "bangumi")
            return { status: 404, headers: {}, body: "", url: request.url };
          if (corrected && coverage !== "active") {
            await db
              .updateTable("associations")
              .set(coverage === "delisted" ? { status: "delisted" } : { needs_review: true })
              .where("media_id", "=", media[0]!.id)
              .where("namespace", "=", "douban")
              .execute();
          }
          return createDoubanSubjectResponse(request, {
            id: "1292000",
            title: corrected ? "搏击俱乐部" : "另一部电影",
            originalTitle: corrected ? "Fight Club" : "Another Movie",
            year: "1999",
            type: "movie",
          });
        },
      });
      const worker = createBackgroundWorker({
        db,
        outbound,
        queue: { async send() {} },
        config: {
          enableDailyTmdbSync: false,
          catalog: {
            doubanApiBaseUrl: "https://catalog.test",
            bangumiApiBaseUrl: "https://bangumi.test",
          },
        },
      });
      const tick = (time: string) => worker.scheduled(createScheduledController(new Date(time)));
      await tick("2026-11-24T10:00:00Z");
      expect(outbound.httpRequests.map((r) => new URL(r.url).host)).toEqual([
        "bangumi.test",
        "catalog.test",
      ]);
      await tick("2026-11-24T10:01:00Z");
      expect(outbound.httpRequests).toHaveLength(2);
      corrected = true;
      await tick("2026-11-25T10:00:00Z");
      expect(outbound.httpRequests).toHaveLength(4);
      expect(
        await db
          .selectFrom("media")
          .select("id")
          .where("merged_into_media_id", "is", null)
          .execute(),
      ).toHaveLength(coverage === "active" ? 1 : 2);
    },
  );

  test("convergeDuplicateMedia advances past blocked prefix catalog groups and still inspects open conflict alerts", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    const createBlockedGroup = async (nativeId: string, idx: number) => {
      const m1 = await db
        .insertInto("media")
        .values({
          type: "movie",
          baseline: "douban",
          title: `阻断作品A-${idx}`,
          year: 2010 + idx,
          seasons: JSON.stringify([]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const m2 = await db
        .insertInto("media")
        .values({
          type: "movie",
          baseline: "douban",
          title: `阻断作品B-${idx}`,
          year: 2015 + idx,
          seasons: JSON.stringify([]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("associations")
        .values([
          {
            media_id: m1.id,
            namespace: "douban",
            native_id: nativeId,
            is_external_id: false,
            status: "confirmed",
            needs_review: false,
            locked: false,
          },
          {
            media_id: m2.id,
            namespace: "douban",
            native_id: nativeId,
            is_external_id: false,
            status: "seed_unconfirmed",
            needs_review: false,
            locked: false,
          },
        ])
        .execute();
    };

    // First 2 catalog groups (sorted ascending) are blocked and cannot merge
    await createBlockedGroup("100001", 1);
    await createBlockedGroup("100002", 2);

    // 3rd catalog group (sorted later) is mergeable
    const targetLater = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "后续可合并剧集",
        original_title: "后续可合并剧集",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 12, airYear: 2026 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const sourceLater = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: "后续可合并剧集",
        original_title: "后续可合并剧集",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 12, airYear: 2026 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: targetLater.id,
          namespace: "tmdb",
          native_id: "tv:444555",
          is_external_id: true,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: targetLater.id,
          namespace: "douban",
          native_id: "900001",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
        {
          media_id: sourceLater.id,
          namespace: "douban",
          native_id: "900001",
          is_external_id: false,
          status: "confirmed",
          needs_review: false,
          locked: false,
        },
      ])
      .execute();

    // Also create an unchecked open agent_external_id_conflict alert between another mergeable pair
    const alertTarget = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "tmdb",
        title: "告警收敛电影",
        original_title: "Alert Convergence Movie",
        year: 2025,
        seasons: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const alertSource = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "告警收敛电影",
        original_title: "Alert Convergence Movie",
        year: 2025,
        seasons: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values([
        {
          media_id: alertTarget.id,
          namespace: "tmdb",
          native_id: "movie:555666",
          is_external_id: true,
          status: "confirmed",
        },
        {
          media_id: alertSource.id,
          namespace: "imdb",
          native_id: "tt5556660",
          is_external_id: true,
          status: "confirmed",
        },
      ])
      .execute();
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: alertSource.id,
        association_id: null,
        status: "open",
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: "movie:555666",
          otherMediaId: alertTarget.id,
          matchedBy: { imdb: "tt5556660" },
        }),
      })
      .execute();

    const tmdbGateway = createTmdbGateway(
      createFakeOutboundClient({
        fetchExternal(request) {
          const body = request.url.includes("/find/")
            ? { movie_results: [{ id: 555666 }] }
            : {
                title: "告警收敛电影",
                id: 555666,
                release_date: "2025-01-01",
                external_ids: { imdb_id: "tt5556660" },
              };
          return { status: 200, headers: {}, url: request.url, body: JSON.stringify(body) };
        },
      }),
    );
    // With batchSize=2, blocked groups 100001 & 100002 must not starve either the alert branch or 900001
    const options = { batchSize: 2, now, tmdbGateway };
    const run1 = await convergeDuplicateMedia(db, options);
    const run2 = await convergeDuplicateMedia(db, options);
    const run3 = await convergeDuplicateMedia(db, options);

    expect(run1.mergedCount + run2.mergedCount + run3.mergedCount).toBe(2);

    const [laterRefreshed, alertRefreshed] = await Promise.all([
      db
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", sourceLater.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", alertSource.id)
        .executeTakeFirstOrThrow(),
    ]);
    expect(laterRefreshed.merged_into_media_id).toBe(targetLater.id);
    expect(alertRefreshed.merged_into_media_id).toBe(alertTarget.id);
  });

  test.each(["incompatible seed", "matching title only"])(
    "a new-target CR does not trust an unconfirmed association: %s",
    async (scenario) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const now = new Date("2026-11-24T10:00:00.000Z");

      // Unrelated media holding a wrong seed_unconfirmed douban:35235320 (e.g. from bad seed import)
      const wrongMedia = await db
        .insertInto("media")
        .values({
          type: scenario === "incompatible seed" ? "movie" : "tv",
          baseline: "douban",
          title: scenario === "incompatible seed" ? "完全不同的错误电影" : "两京十五日",
          year: scenario === "incompatible seed" ? 2015 : 2026,
          seasons: JSON.stringify([]),
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await db
        .insertInto("associations")
        .values({
          media_id: wrongMedia.id,
          namespace: "douban",
          native_id: "35235320",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        })
        .execute();

      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          const url = new URL(request.url);
          if (url.hostname === "frodo.douban.com" && url.pathname.includes("35235320")) {
            return createDoubanSubjectResponse(request, {
              id: "35235320",
              title: "两京十五日",
              year: "2026",
              type: "tv",
              episodesCount: 40,
              imdbId: "tt9915020",
            });
          }
          if (url.hostname === "movie.douban.com" && url.pathname.includes("/subject/35235320")) {
            return createDoubanHtmlResponse(request, {
              id: "35235320",
              title: "两京十五日",
              year: "2026",
              type: "tv",
              episodesCount: 40,
              imdbId: "tt9915020",
            });
          }
          if (url.pathname.endsWith("/find/tt9915020")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                movie_results: [],
                tv_results: [{ id: 203483, name: "两京十五日" }],
              }),
            };
          }
          if (url.pathname.endsWith("/tv/203483")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                id: 203483,
                name: "两京十五日",
                original_name: "两京十五日",
                first_air_date: "2026-06-01",
                seasons: [{ season_number: 1, episode_count: 40, air_date: "2026-06-01" }],
                external_ids: { imdb_id: "tt9915020" },
              }),
            };
          }
          throw new Error(`Unexpected outbound URL: ${request.url}`);
        },
      });

      const userId = "cr-wrong-seed-submitter";
      await db
        .insertInto("user")
        .values({
          id: userId,
          name: "Submitter",
          email: "cr-wrong-seed@example.com",
          emailVerified: true,
          role: "reviewer",
          createdAt: now,
          updatedAt: now,
        })
        .execute();

      const cr = await createChangeRequest(db, {
        submitterUserId: userId,
        targetExternalKey: "douban:35235320",
        namespace: "tencent",
        nativeId: "mzc00200888",
        variantDescription: "国语",
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 40, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
        now,
      });

      const key = "douban:35235320";
      await recordDemandForRead(db, {
        rawKey: key,
        queryResult: await queryMediaByKey(db, key),
        now,
      });
      await expect(
        approveChangeRequest(db, outbound, { changeRequestId: cr.id, reviewerUserId: userId, now }),
      ).rejects.toMatchObject({ code: "INVALID_SEGMENTS", status: 409 });
      expect(await db.selectFrom("media").select("id").execute()).toEqual([{ id: wrongMedia.id }]);
      expect(
        await db.selectFrom("associations").select(["media_id", "status", "namespace"]).execute(),
      ).toEqual([{ media_id: wrongMedia.id, status: "seed_unconfirmed", namespace: "douban" }]);
      expect(
        await db
          .selectFrom("demands")
          .select("media_id")
          .where("external_key", "=", key)
          .executeTakeFirstOrThrow(),
      ).toEqual({ media_id: null });
    },
  );

  test("convergeDuplicateMedia caps inspectedPairs at batchSize within a large multi-member group and resumes across sweeps", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-11-24T10:00:00.000Z");

    // Six active members, with the mergeable pair anywhere among fifteen pairs in UUID order.
    const blockedIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const m = await db
        .insertInto("media")
        .values({
          type: "movie",
          baseline: "douban",
          title: `不兼容独立电影-${i}`,
          year: 2000 + i * 5,
          seasons: JSON.stringify([]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      blockedIds.push(m.id);
    }
    const compatA = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "tmdb",
        title: "多成员收敛目标电影",
        original_title: "Multi-Member Convergence Target",
        year: 2026,
        seasons: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const compatB = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "多成员收敛目标电影",
        original_title: "Multi-Member Convergence Target",
        year: 2026,
        seasons: JSON.stringify([]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("associations")
      .values({
        media_id: compatA.id,
        namespace: "tmdb",
        native_id: "movie:777888",
        is_external_id: true,
        status: "confirmed",
        needs_review: false,
        locked: false,
      })
      .execute();

    for (const id of [...blockedIds, compatA.id, compatB.id]) {
      await db
        .insertInto("associations")
        .values({
          media_id: id,
          namespace: "douban",
          native_id: "555000",
          is_external_id: false,
          status: "seed_unconfirmed",
          needs_review: false,
          locked: false,
        })
        .execute();
    }

    // With 6 members (15 pairs) and batchSize=2, every run must inspect <= 2 pairs and eventually merge compatB -> compatA
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        return { status: 404, headers: {}, url: request.url, body: "" };
      },
    });
    const immediate = await db
      .transaction()
      .execute((trx) => findSharedCatalogDuplicateMediaIdsInTx(trx, compatA.id));
    expect(immediate).toHaveLength(1);

    let totalMerged = 0;
    for (let step = 0; step < 12; step += 1) {
      const batchTime = new Date(now.getTime() + step * 5 * 60_000);
      const res = await convergeDuplicateMedia(db, { batchSize: 2, outbound, now: batchTime });
      expect(res.inspectedPairs).toBeLessThanOrEqual(2);
      if (step === 0) {
        const requests = outbound.httpRequests.length;
        const minuteLater = await convergeDuplicateMedia(db, {
          batchSize: 2,
          outbound,
          now: new Date(batchTime.getTime() + 60_000),
        });
        expect(minuteLater.inspectedPairs).toBe(0);
        expect(outbound.httpRequests).toHaveLength(requests);
      }
      totalMerged += res.mergedCount;
      if (totalMerged > 0) {
        break;
      }
    }
    expect(totalMerged).toBe(1);

    const mergedCompat = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", compatB.id)
      .executeTakeFirstOrThrow();
    expect(mergedCompat.merged_into_media_id).toBe(compatA.id);
  });
});
