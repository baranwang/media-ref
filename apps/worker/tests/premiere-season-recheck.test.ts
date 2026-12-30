import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  CATALOG_SEASON_RECHECK_REASON,
  DOUBAN_API,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
} from "@media-ref/core";
import type { BaselineSourceRow, Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// ADR 0009: the season re-check places a Douban entry by its premiere date on the TMDB series its
// media holds, where its title, year and count can't: Douban dates 「某剧：新篇」 2025, the year its
// broadcast was announced, while it premiered on 2026-01-02 with TMDB's S2.

const SERIES_ID = "990100";
const SEASONS = [
  { season: 1, episodeCount: 10, airYear: 2024, firstAired: "2024-01-05", imdb: "tt9901001" },
  { season: 2, episodeCount: 10, airYear: 2026, firstAired: "2026-01-02", imdb: "tt9901002" },
];
const ENTRY_ID = "90100001";

/** What Douban files TMDB S2 E1's IMDb ID under: the entry itself unless a test says otherwise. */
let imdbSubject = ENTRY_ID;
let entryTitle = "某剧：新篇";

function json(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    url,
  };
}

function httpStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = new URL(request.url);
  if (url.hostname === "frodo.douban.com" && url.pathname.endsWith(`/subject/${ENTRY_ID}`))
    return json(request.url, {
      id: ENTRY_ID,
      title: entryTitle,
      original_title: entryTitle,
      year: "2025",
      is_tv: true,
      episodes_count: 10,
      pubdate: ["2026-01-02(中国大陆)"],
    });
  if (url.pathname === "/api/v2/search/subjects" && url.searchParams.get("q") === SEASONS[1]!.imdb)
    return json(request.url, {
      subjects: { items: [{ target_type: "tv", target_id: imdbSubject }] },
    });
  if (url.pathname.endsWith(`/subject/${imdbSubject}/desc`))
    return json(request.url, { html: `<td>IMDb</td><td>${SEASONS[1]!.imdb}</td>` });
  if (url.hostname === "api.themoviedb.org") {
    const path = url.pathname.replace(/^\/3/, "");
    if (path === `/tv/${SERIES_ID}`)
      return json(request.url, {
        id: Number(SERIES_ID),
        name: "某剧",
        original_name: "某剧",
        first_air_date: SEASONS[0]!.firstAired,
        seasons: SEASONS.map((s) => ({
          season_number: s.season,
          episode_count: s.episodeCount,
          air_date: s.firstAired,
          name: `第 ${s.season} 季`,
        })),
        external_ids: {},
      });
    const ext = /^\/tv\/\d+\/season\/(\d+)\/episode\/1\/external_ids$/.exec(path);
    if (ext) return json(request.url, { imdb_id: SEASONS[Number(ext[1]) - 1]?.imdb ?? null });
    const season = /^\/tv\/\d+\/season\/(\d+)$/.exec(path);
    const listed = season ? SEASONS[Number(season[1]) - 1] : undefined;
    if (listed)
      return json(request.url, {
        episodes: Array.from({ length: listed.episodeCount }, (_, i) => ({
          episode_number: i + 1,
          air_date: new Date(Date.parse(listed.firstAired) + i * 7 * 86_400_000)
            .toISOString()
            .slice(0, 10),
        })),
      });
  }
  throw new Error(`Unexpected request: ${request.url}`);
}

function queueBatch(bodies: JobQueueMessage[], timestamp: Date): MessageBatch<JobQueueMessage> {
  return {
    queue: "media-ref-jobs",
    messages: bodies.map(
      (body, index) =>
        ({
          id: `msg-${index}-${body.jobId}`,
          timestamp,
          body,
          attempts: 1,
          ack() {},
          retry() {},
        }) as Message<JobQueueMessage>,
    ),
    metadata: { metrics: { backlogCount: bodies.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

async function sweep(db: Db, clock = new Date("2026-12-14T00:11:00Z")) {
  const emitted: JobQueueMessage[] = [];
  const worker = createBackgroundWorker({
    db,
    outbound: createFakeOutboundClient({ fetchExternal: httpStub }),
    queue: {
      async send(message) {
        emitted.push(message);
      },
    },
    config: { jobTypes: [CATALOG_SEASON_RECHECK_JOB_TYPE] },
    now: () => clock,
  });
  await worker.scheduled({
    scheduledTime: clock.getTime(),
    cron: "* * * * *",
    noRetry() {},
  } as ScheduledController);
  const checks = emitted.splice(0);
  if (checks.length) await worker.queue(queueBatch(checks, clock));
  return checks.length;
}

describe("the season re-check places a Douban entry by its premiere (ADR 0009)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
    imdbSubject = ENTRY_ID;
    entryTitle = "某剧：新篇";
    SEASONS[1]!.episodeCount = 10;
  });

  async function setup(media: {
    baseline: BaselineSourceRow;
    seasons: { season: number; episodeCount: number; airYear: number }[];
    segmentBaseline: BaselineSourceRow;
  }) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const mediaId = (
      await db
        .insertInto("media")
        .values({
          type: "tv",
          title: entryTitle,
          original_title: entryTitle,
          year: 2025,
          baseline: media.baseline,
          seasons: JSON.stringify(media.seasons),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "tmdb",
        native_id: `tv:${SERIES_ID}`,
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
    const entry = (
      await db
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "douban",
          native_id: ENTRY_ID,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const segment = {
      season: 1,
      episodeStart: 1,
      episodeEnd: 10,
      targetEpisodeStart: 1,
      baseline: media.segmentBaseline,
      nonLinear: false,
      needsReview: false,
    };
    await db
      .insertInto("segments")
      .values({
        association_id: entry,
        season: 1,
        episode_start: 1,
        episode_end: 10,
        target_episode_start: 1,
        baseline: media.segmentBaseline,
      })
      .execute();
    const revision = await db
      .insertInto("association_revisions")
      .values({
        association_id: entry,
        revision_number: 1,
        status: "confirmed",
        segments: JSON.stringify([segment]),
        reason: "initial_catalog_target",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("associations")
      .set({ current_revision_id: revision.id })
      .where("id", "=", entry)
      .execute();
    return { db, mediaId, entry };
  }

  const ownEntry = (storedEpisodes = 10) =>
    setup({
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: storedEpisodes, airYear: 2025 }],
      segmentBaseline: "douban",
    });

  test("the move follows the entry's count as Douban lists it now, not the media's stale one", async () => {
    // Stored while Douban listed no episodes yet; it lists 10 now, TMDB counts S2 in 20 parts.
    SEASONS[1]!.episodeCount = 20;
    const { db, mediaId, entry } = await ownEntry(0);
    expect(await sweep(db)).toBe(1);
    const segments = await db
      .selectFrom("segments")
      .select(["season", "baseline", "non_linear"])
      .where("association_id", "=", entry)
      .execute();
    expect(segments).toEqual([{ season: 2, baseline: "tmdb", non_linear: true }]);
    expect((await state(db, mediaId, entry)).job.result).toMatchObject({
      outcome: "moved_onto_series",
      placed: { season: 2, rule: "split_episodes" },
    });
  });

  async function state(db: Db, mediaId: string, entry: string) {
    const media = await db
      .selectFrom("media")
      .select(["baseline", "seasons"])
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    const segments = await db
      .selectFrom("segments")
      .select(["season", "episode_start", "episode_end", "baseline"])
      .where("association_id", "=", entry)
      .execute();
    const job = await db
      .selectFrom("background_jobs")
      .select(["status", "result", "error_message"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .orderBy("created_at")
      .executeTakeFirstOrThrow();
    return { media, segments, job };
  }

  test("media built from the entry, holding its series, moves onto the season it premiered on", async () => {
    const { db, mediaId, entry } = await ownEntry();
    expect(await sweep(db)).toBe(1);
    const { media, segments, job } = await state(db, mediaId, entry);
    expect(media.baseline).toBe("tmdb");
    expect(segments).toEqual([{ season: 2, episode_start: 1, episode_end: 10, baseline: "tmdb" }]);
    expect(job).toMatchObject({
      status: "completed",
      result: {
        outcome: "moved_onto_series",
        placed: {
          season: 2,
          rule: "premiere_date",
          premiere: { date: "2026-01-02", airDate: "2026-01-02" },
        },
      },
    });
  });

  test("a locked association on the media fails the check, and the sweep moves it once unlocked", async () => {
    const { db, mediaId, entry } = await ownEntry();
    const variant = await db
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "tencent", description: "原声" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "tencent",
        native_id: "mzc90100",
        variant_id: variant.id,
        status: "confirmed",
        locked: true,
      })
      .execute();
    expect(await sweep(db)).toBe(1);
    const blocked = await state(db, mediaId, entry);
    expect(blocked.media.baseline).toBe("douban");
    expect(blocked.job).toMatchObject({ status: "failed", error_message: "association_locked" });
    await db
      .updateTable("associations")
      .set({ locked: false })
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "tencent")
      .execute();
    expect(await sweep(db, new Date("2026-12-22T00:11:00Z"))).toBe(1);
    expect((await state(db, mediaId, entry)).segments).toEqual([
      { season: 2, episode_start: 1, episode_end: 10, baseline: "tmdb" },
    ]);
  });

  test("a title naming another season leaves it where it is", async () => {
    entryTitle = "某剧 第三季";
    const { db, mediaId, entry } = await ownEntry();
    expect(await sweep(db)).toBe(1);
    const { media, segments, job } = await state(db, mediaId, entry);
    expect(media.baseline).toBe("douban");
    expect(segments).toEqual([
      { season: 1, episode_start: 1, episode_end: 10, baseline: "douban" },
    ]);
    // Failed, not completed: the sweep checks it again a week later, the title perhaps corrected.
    expect(job).toMatchObject({
      status: "failed",
      error_message: expect.stringContaining("premiere_title_season_conflict"),
    });
    expect(await sweep(db, new Date("2026-12-22T00:11:00Z"))).toBe(1);
  });

  test("Douban filing that season under another subject leaves it where it is", async () => {
    imdbSubject = "90100099";
    const { db, mediaId, entry } = await ownEntry();
    expect(await sweep(db)).toBe(1);
    const { segments, job } = await state(db, mediaId, entry);
    expect(segments).toEqual([
      { season: 1, episode_start: 1, episode_end: 10, baseline: "douban" },
    ]);
    expect(job).toMatchObject({
      status: "failed",
      error_message: expect.stringContaining('premiere_imdb_conflict {"season":2'),
    });
    // Once Douban files the season under the entry itself, the next sweep a week on moves it.
    imdbSubject = ENTRY_ID;
    expect(await sweep(db, new Date("2026-12-22T00:11:00Z"))).toBe(1);
    expect((await state(db, mediaId, entry)).segments).toEqual([
      { season: 2, episode_start: 1, episode_end: 10, baseline: "tmdb" },
    ]);
  });

  test("a series confirmed after a check queues it again, and the premiere then moves it", async () => {
    const { db, mediaId, entry } = await setup({
      baseline: "tmdb",
      seasons: SEASONS.map(({ season, episodeCount, airYear }) => ({
        season,
        episodeCount,
        airYear,
      })),
      segmentBaseline: "douban",
    });
    const disputed = db
      .updateTable("associations")
      .where("media_id", "=", mediaId)
      .where("is_external_id", "=", true);
    await disputed.set({ needs_review: true }).execute();
    expect(await sweep(db)).toBe(1);
    expect((await state(db, mediaId, entry)).segments).toMatchObject([{ season: 1 }]);
    await disputed.set({ needs_review: false }).execute();
    expect(await sweep(db, new Date("2026-12-14T00:26:00Z"))).toBe(1);
    expect((await state(db, mediaId, entry)).segments).toEqual([
      { season: 2, episode_start: 1, episode_end: 10, baseline: "tmdb" },
    ]);
  });

  test("media holding two entries of its season is not moved by one of them", async () => {
    const { db, mediaId, entry } = await setup({
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: 20, airYear: 2025 }],
      segmentBaseline: "douban",
    });
    const other = (
      await db
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "douban",
          native_id: "90100002",
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("segments")
      .values({
        association_id: other,
        season: 1,
        episode_start: 11,
        episode_end: 20,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    await sweep(db);
    const media = await db
      .selectFrom("media")
      .select("baseline")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    expect(media.baseline).toBe("douban");
    expect((await state(db, mediaId, entry)).segments).toEqual([
      { season: 1, episode_start: 1, episode_end: 10, baseline: "douban" },
    ]);
  });

  test("an entry left in Douban's baseline on TMDB-baseline media moves to its premiere season", async () => {
    const { db, mediaId, entry } = await setup({
      baseline: "tmdb",
      seasons: SEASONS.map(({ season, episodeCount, airYear }) => ({
        season,
        episodeCount,
        airYear,
      })),
      segmentBaseline: "douban",
    });
    expect(await sweep(db)).toBe(1);
    const { segments, job } = await state(db, mediaId, entry);
    expect(segments).toEqual([{ season: 2, episode_start: 1, episode_end: 10, baseline: "tmdb" }]);
    expect(job.result).toMatchObject({
      outcome: "moved",
      placed: { season: 2, rule: "premiere_date" },
      mediaTmdbId: `tv:${SERIES_ID}`,
    });
    const revision = await db
      .selectFrom("association_revisions")
      .select("reason")
      .where("association_id", "=", entry)
      .orderBy("revision_number", "desc")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain(CATALOG_SEASON_RECHECK_REASON);
    expect(revision.reason).toContain("premiered 2026-01-02, TMDB S2 E1 aired 2026-01-02");
  });
});
