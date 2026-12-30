import type { Message, MessageBatch } from "@cloudflare/workers-types";
import {
  createFakeOutboundClient,
  DOUBAN_API,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type ModelInvocationResponse,
  type ModelToolCall,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";

// TMDB lists one show twice, its seasons split and numbered otherwise, the second entry with IMDb
// and TVDB IDs of its own (#614): catalog exploration merges a season its title names into the
// parent holding the entry with that season, and still refuses a remake or an unproven rival.

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

const T0 = new Date("2026-12-29T12:00:00.000Z");

const json = (url: string, payload: unknown, status = 200): ExternalHttpResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
  url,
});

function callTool(name: string, args: ModelToolCall["arguments"]): ModelInvocationResponse {
  return { content: null, toolCalls: [{ id: name, name, arguments: args }], model: "test-model" };
}

interface TmdbSeason {
  season: number;
  name?: string;
  count: number;
  /** The first episode's air date; the others follow weekly. Null: undated. */
  from: string | null;
  /** Air dates of some episodes, over the weekly ones. */
  dates?: Record<number, string | null>;
  /** Episodes the season page lists, when fewer than its count. */
  listed?: number;
}

interface TmdbSeries {
  id: number;
  name: string;
  originalName?: string;
  aliases?: string[];
  imdb?: string;
  tvdb?: number;
  cast?: string[];
  seasons: TmdbSeason[];
}

interface Case {
  entry: {
    doubanId: string;
    title: string;
    originalTitle?: string;
    year: number;
    episodes: number;
    pubdate?: string[];
  };
  /** The media holding `series[0]`, confirmed: its baseline and its own catalog entries. */
  parent: {
    baseline: "tmdb" | "douban";
    entries: Array<{
      doubanId: string;
      title: string | null;
      count: number | null;
      season: number;
      end: number | null;
      needsReview?: boolean;
    }>;
  } | null;
  series: [TmdbSeries, ...TmdbSeries[]];
  submit: { season: number; episodeStart?: number };
  /** A TVDB ID the entry's own media holds, confirmed; TMDB finds no show by it. */
  entryTvdb?: string;
  /** TMDB's search for the entry's title lists more shows than it returns. */
  truncated?: boolean;
}

const yearOf = (date: string | null) => (date ? Number(date.slice(0, 4)) : null);
const weeksAfter = (from: string, weeks: number) =>
  new Date(Date.parse(from) + weeks * 7 * 86_400_000).toISOString().slice(0, 10);

describe("a rival TMDB entry that splits the same show into other seasons", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function explore(c: Case) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const [held] = c.series;
    const tmdbSeasons = held.seasons.map((s) => ({
      season: s.season,
      episodeCount: s.count,
      airYear: yearOf(s.from),
    }));
    const addEntry = async (
      mediaId: string,
      e: NonNullable<Case["parent"]>["entries"][number],
      baseline: "tmdb" | "douban",
    ) => {
      const row = await db
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "douban",
          native_id: e.doubanId,
          title: e.title,
          episode_count: e.count,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: e.season,
          episode_start: 1,
          episode_end: e.end,
          target_episode_start: 1,
          baseline,
          needs_review: e.needsReview ?? false,
        })
        .execute();
      return row.id;
    };

    let parentId: string | null = null;
    if (c.parent) {
      const parent = await db
        .insertInto("media")
        .values({
          type: "tv",
          baseline: c.parent.baseline,
          title: held.name,
          original_title: held.originalName ?? held.name,
          year: tmdbSeasons.find((s) => s.season > 0)!.airYear,
          seasons: JSON.stringify(tmdbSeasons),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      parentId = parent.id;
      for (const [namespace, native_id] of [
        ["tmdb", `tv:${held.id}`],
        ...(held.imdb ? [["imdb", held.imdb]] : []),
        ...(held.tvdb ? [["tvdb", String(held.tvdb)]] : []),
      ] as Array<["tmdb" | "imdb" | "tvdb", string]>)
        await db
          .insertInto("associations")
          .values({
            media_id: parent.id,
            namespace,
            native_id,
            status: "confirmed",
            is_external_id: true,
            source: "sync",
          })
          .execute();
      for (const e of c.parent.entries) await addEntry(parent.id, e, c.parent.baseline);
    }
    const orphan = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: c.entry.title,
        original_title: c.entry.originalTitle ?? null,
        year: c.entry.year,
        seasons: JSON.stringify([
          { season: 1, episodeCount: c.entry.episodes, airYear: c.entry.year },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entryId = await addEntry(
      orphan.id,
      { ...c.entry, title: null, count: null, season: 1, end: c.entry.episodes },
      "douban",
    );
    if (c.entryTvdb)
      await db
        .insertInto("associations")
        .values({
          media_id: orphan.id,
          namespace: "tvdb",
          native_id: c.entryTvdb,
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
    await db
      .insertInto("demands")
      .values({
        media_id: orphan.id,
        namespace_group: "catalog",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    const replies: Array<Record<string, unknown>> = [];
    // The agent looks at every same-title series first, as the real runs did.
    const calls = [
      ...c.series
        .slice(1)
        .map((s) => callTool("get_catalog_entry", { source: "tmdb", id: `tv:${s.id}` })),
      callTool("submit_tmdb_id", { nativeId: `tv:${held.id}`, ...c.submit }),
    ];
    let step = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) => {
        const url = new URL(request.url);
        if (url.hostname === "frodo.douban.com" && url.pathname.endsWith(`/${c.entry.doubanId}`))
          return json(request.url, {
            title: c.entry.title,
            original_title: c.entry.originalTitle ?? "",
            year: String(c.entry.year),
            is_tv: true,
            subtype: "tv",
            episodes_count: c.entry.episodes,
            pubdate: c.entry.pubdate ?? [],
          });
        if (request.namespace !== "tmdb") return json(request.url, {}, 404);
        if (url.pathname.endsWith("/search/tv"))
          return json(request.url, {
            results: [],
            ...(c.truncated ? { total_pages: 2, total_results: 30 } : {}),
          });
        if (url.pathname.includes("/find/")) return json(request.url, { tv_results: [] });
        if (/\/episode\/\d+\/external_ids$/.test(url.pathname))
          return json(request.url, { imdb_id: null });
        const m = /\/tv\/(\d+)(?:\/season\/(\d+))?$/.exec(url.pathname);
        const series = m && c.series.find((s) => s.id === Number(m[1]));
        if (!series) return json(request.url, {}, 404);
        const episodesOf = (s: TmdbSeason) =>
          Array.from({ length: s.listed ?? s.count }, (_, i) => ({
            episode_number: i + 1,
            name: `第 ${i + 1} 集`,
            air_date:
              s.dates && i + 1 in s.dates ? s.dates[i + 1] : s.from ? weeksAfter(s.from, i) : null,
          }));
        if (m![2]) {
          const season = series.seasons.find((s) => s.season === Number(m![2]));
          return season
            ? json(request.url, { episodes: episodesOf(season) })
            : json(request.url, {}, 404);
        }
        const appended = (url.searchParams.get("append_to_response") ?? "").split(",");
        return json(request.url, {
          id: series.id,
          name: series.name,
          original_name: series.originalName ?? series.name,
          first_air_date: series.seasons.find((s) => s.season > 0)?.from ?? null,
          alternative_titles: { results: (series.aliases ?? []).map((title) => ({ title })) },
          seasons: series.seasons.map((s) => ({
            season_number: s.season,
            name: s.name ?? `第 ${s.season} 季`,
            episode_count: s.count,
            air_date: s.from,
          })),
          external_ids: { imdb_id: series.imdb ?? null, tvdb_id: series.tvdb ?? null },
          credits: { cast: (series.cast ?? []).map((name) => ({ name })) },
          ...Object.fromEntries(
            series.seasons
              .filter((s) => appended.includes(`season/${s.season}`))
              .map((s) => [`season/${s.season}`, { episodes: episodesOf(s) }]),
          ),
        });
      },
      invokeModel(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") replies.push(JSON.parse(last.content));
        return calls[step++] ?? callTool("mark_not_found", { reason: "refused" });
      },
    });
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
        explorationAgent: { maxDurationMs: 10 * 60_000, clockMs: () => T0.getTime() },
      },
      now: () => T0,
    });
    await worker.scheduled({ scheduledTime: T0.getTime(), cron: "* * * * *", noRetry() {} });
    const batch = {
      queue: "media-ref-jobs",
      messages: emitted.map((body): Message<JobQueueMessage> => ({
        id: body.jobId,
        timestamp: T0,
        body,
        attempts: 1,
        ack() {},
        retry() {},
      })),
      metadata: { metrics: { backlogCount: emitted.length, backlogBytes: 0 } },
      ackAll() {},
      retryAll() {},
    } satisfies MessageBatch<JobQueueMessage>;
    await worker.queue(batch);

    const row = await testDb.readDb
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", orphan.id)
      .executeTakeFirstOrThrow();
    const segments = await testDb.readDb
      .selectFrom("segments")
      .select(["season", "episode_start", "episode_end", "needs_review"])
      .where("association_id", "=", entryId)
      .execute();
    return {
      merged: parentId !== null && row.merged_into_media_id === parentId,
      mergedInto: row.merged_into_media_id,
      segments,
      /** The answer to the submission, or undefined when it was accepted. */
      refusal: replies[c.series.length - 1],
    };
  }

  const refused = (reason: string) => ({ ok: false, error: "IDENTITY_CHECK_FAILED", reason });

  const CAST = ["Úrsula Corberó", "Álvaro Morte", "Itziar Ituño"];
  /** Part 5 came out in two halves of five episodes. */
  const PART_5 = Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [i + 1, i < 5 ? "2021-09-03" : "2021-12-03"]),
  );
  const PARENT: TmdbSeries = {
    id: 345514,
    name: "纸钞屋",
    originalName: "La casa de papel",
    imdb: "tt90345514",
    tvdb: 9345514,
    cast: CAST,
    seasons: [
      { season: 0, name: "特别篇", count: 2, from: "2020-04-03" },
      { season: 1, count: 9, from: "2017-05-02" },
      { season: 2, count: 6, from: "2017-10-16" },
      { season: 3, count: 8, from: "2019-07-19" },
      { season: 4, count: 8, from: "2020-04-03" },
      { season: 5, count: 10, from: "2021-09-03", dates: PART_5 },
    ],
  };
  const RIVAL: TmdbSeries = {
    id: 71446,
    name: "纸钞屋",
    originalName: "La casa de papel",
    imdb: "tt6468322",
    tvdb: 327417,
    cast: [...CAST].reverse(),
    seasons: [
      { season: 0, name: "特别篇", count: 2, from: "2020-04-03" },
      { season: 1, count: 15, from: "2017-05-02" },
      { season: 2, count: 16, from: "2019-07-19" },
      { season: 3, count: 10, from: "2021-09-03", dates: PART_5 },
    ],
  };
  const HEIST: Case = {
    entry: {
      doubanId: "35162581",
      title: "纸钞屋 第五季",
      originalTitle: "La casa de papel Season 5",
      year: 2021,
      episodes: 10,
      pubdate: ["2021-09-03(西班牙)"],
    },
    parent: {
      baseline: "tmdb",
      entries: [
        { doubanId: "30374143", title: "纸钞屋 第三季", count: 8, season: 3, end: 8 },
        { doubanId: "34804147", title: "纸钞屋 第四季", count: 8, season: 4, end: 8 },
      ],
    },
    series: [PARENT, RIVAL],
    submit: { season: 5 },
  };
  /** The case with the rival changed, and its S3 (the entry's ten episodes) by `s3`. */
  const rival = (over: Partial<TmdbSeries>, s3: Partial<TmdbSeason> = {}): Partial<Case> => ({
    series: [
      PARENT,
      {
        ...RIVAL,
        seasons: RIVAL.seasons.map((s) => (s.season === 3 ? { ...s, ...s3 } : s)),
        ...over,
      },
    ],
  });
  const ON_S5 = [{ season: 5, episode_start: 1, episode_end: 10, needs_review: false }];

  test("纸钞屋 第五季 merges into tv:345514's S5 past tv:71446, which lists it as S3 (#614)", async () => {
    for (const truncated of [false, true]) {
      const result = await explore({ ...HEIST, truncated });
      expect(result.refusal).toBeUndefined();
      expect(result.merged).toBe(true);
      expect(result.segments).toEqual(ON_S5);
    }
  });

  test.each<[string, Partial<Case>]>([
    // The alias keeps it sharing as many titles as the parent: with fewer, it is told apart (#483).
    [
      "another original title",
      rival({ originalName: "종이의 집: 공동경제구역", aliases: ["La casa de papel"] }),
    ],
    ["another cast", rival({ cast: ["유지태", "김윤진", "박해수"] })],
    ["one shared cast member", rival({ cast: [CAST[0]!, "유지태", "김윤진"] })],
    ["no cast on the rival", rival({ cast: [] })],
    ["no cast on the parent", { series: [{ ...PARENT, cast: [] }, RIVAL] }],
    ["one episode a day off", rival({}, { dates: { ...PART_5, 7: "2021-12-04" } })],
    ["one episode undated", rival({}, { dates: { ...PART_5, 10: null } })],
    ["a partial episode list", rival({}, { listed: 9 })],
    ["an episode over the season's count", rival({}, { listed: 11 })],
    [
      "both undated at the same episode",
      {
        series: [PARENT, RIVAL].map((s) => ({
          ...s,
          seasons: s.seasons.map((t) =>
            t.count === 10 ? { ...t, dates: { ...PART_5, 10: null } } : t,
          ),
        })) as [TmdbSeries, TmdbSeries],
      },
    ],
    [
      "two seasons of the entry's year and count",
      rival({ seasons: [...RIVAL.seasons, { season: 4, count: 10, from: "2021-01-01" }] }),
    ],
    [
      "the same season number",
      rival({ seasons: [{ season: 5, count: 10, from: "2021-09-03", dates: PART_5 }] }),
    ],
    [
      "a bare number in the title",
      { entry: { ...HEIST.entry, title: "纸钞屋5", originalTitle: "La casa de papel" } },
    ],
    [
      "an original title naming another season",
      { entry: { ...HEIST.entry, originalTitle: "La casa de papel Season 3", pubdate: [] } },
    ],
    ["no media holding the series", { parent: null }],
  ])("%s keeps it ambiguous (#614)", async (_name, over) => {
    const result = await explore({ ...HEIST, ...over });
    expect(result.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    expect(result.mergedInto).toBeNull();
  });

  test("a rival matching by an external ID the submission lacks stays ambiguous (#614)", async () => {
    const result = await explore({
      ...HEIST,
      entryTvdb: String(RIVAL.tvdb),
      series: [{ ...PARENT, tvdb: undefined }, RIVAL],
    });
    expect(result.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    expect(result.mergedInto).toBeNull();
  });

  test("episodes TMDB lists only as season 0 on the parent place the entry nowhere (#614)", async () => {
    const seasons = PARENT.seasons.flatMap((s) =>
      s.season === 0 ? [] : [s.season === 5 ? { ...s, season: 0 } : s],
    );
    for (const season of [0, 5]) {
      const result = await explore({
        ...HEIST,
        series: [{ ...PARENT, seasons }, RIVAL],
        submit: { season },
      });
      expect(result.refusal).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
      expect(result.mergedInto).toBeNull();
      expect(result.segments).toEqual([expect.objectContaining({ season: 1 })]);
    }
  });
});
