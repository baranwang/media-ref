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
import { afterEach } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";

// One catalog exploration of a per-season Douban entry in media of its own, beside the media holding
// its TMDB series: the model submits the season, code decides, and the merge moves the entry.

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

const T0 = new Date("2026-12-27T12:00:00.000Z");

const json = (url: string, payload: unknown, status = 200): ExternalHttpResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
  url,
});

function callTool(name: string, args: ModelToolCall["arguments"]): ModelInvocationResponse {
  return { content: null, toolCalls: [{ id: name, name, arguments: args }], model: "test-model" };
}

export interface TmdbSeason {
  season: number;
  name?: string;
  count: number;
  /** The first episode's air date; the others follow weekly. Null: undated. */
  from: string | null;
  /** Air dates of some episodes, over the weekly ones. */
  dates?: Record<number, string>;
}

export interface TmdbSeries {
  id: number;
  name: string;
  originalName?: string;
  aliases?: string[];
  imdb?: string;
  seasons: TmdbSeason[];
  /** TMDB genre IDs (16 is Animation); none unless given. */
  genres?: number[];
}

export interface Case {
  entry: {
    doubanId: string;
    title: string;
    originalTitle?: string;
    year: number;
    episodes: number;
    pubdate?: string[];
    aka?: string[];
    cast?: string[];
    genres?: string[];
    /** An IMDb ID the entry's media holds and TMDB's `/find` doesn't know. */
    imdb?: string;
  };
  /** The media holding `series[0]`, confirmed: its baseline and its own catalog entries. */
  parent: {
    baseline: "tmdb" | "douban";
    entries: Array<{
      doubanId: string;
      title: string | null;
      count: number | null;
      season: number;
      /** 1 unless given. */
      start?: number;
      end: number | null;
      /** The parent's own unless given. */
      baseline?: "tmdb" | "douban";
      status?: "confirmed" | "seed_unconfirmed";
      needsReview?: boolean;
    }>;
  } | null;
  series: [TmdbSeries, ...TmdbSeries[]];
  submit: { season?: number; episodeStart?: number };
  /** TMDB's search for the entry's title lists more shows than it returns. */
  truncated?: boolean;
}

const yearOf = (date: string | null) => (date ? Number(date.slice(0, 4)) : null);
const weeksAfter = (from: string, weeks: number) =>
  new Date(Date.parse(from) + weeks * 7 * 86_400_000).toISOString().slice(0, 10);

/**
 * Call it in a `describe`. Each run drops the database of the one before, as a test with many cases
 * would otherwise use up the server's connections; the last is dropped after the test.
 */
export function orphanSeasonExploration() {
  const handles: TestDbHandle[] = [];
  const cleanup = async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  };
  afterEach(cleanup);

  return async function explore(c: Case) {
    await cleanup();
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
          status: e.status ?? "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: e.season,
          episode_start: e.start ?? 1,
          episode_end: e.end,
          target_episode_start: 1,
          baseline: e.baseline ?? baseline,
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
      ] as Array<["tmdb" | "imdb", string]>)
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
      { ...c.entry, title: null, count: null, season: 1, end: c.entry.episodes || null },
      "douban",
    );
    if (c.entry.imdb)
      await db
        .insertInto("associations")
        .values({
          media_id: orphan.id,
          namespace: "imdb",
          native_id: c.entry.imdb,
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
            aka: c.entry.aka ?? [],
            genres: c.entry.genres ?? [],
            actors: (c.entry.cast ?? []).map((name) => ({ name })),
          });
        if (request.namespace !== "tmdb") return json(request.url, {}, 404);
        if (url.pathname.includes("/find/"))
          return json(request.url, { movie_results: [], tv_results: [] });
        if (url.pathname.endsWith("/search/tv"))
          return json(request.url, {
            results: [],
            ...(c.truncated ? { total_pages: 2, total_results: 30 } : {}),
          });
        if (/\/episode\/\d+\/external_ids$/.test(url.pathname))
          return json(request.url, { imdb_id: null });
        const m = /\/tv\/(\d+)(?:\/season\/(\d+))?$/.exec(url.pathname);
        const series = m && c.series.find((s) => s.id === Number(m[1]));
        if (!series) return json(request.url, {}, 404);
        const episodesOf = (s: TmdbSeason) =>
          Array.from({ length: s.count }, (_, i) => ({
            episode_number: i + 1,
            name: `第 ${i + 1} 集`,
            air_date: s.dates?.[i + 1] ?? (s.from ? weeksAfter(s.from, i) : null),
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
          genres: (series.genres ?? []).map((id) => ({ id })),
          external_ids: { imdb_id: series.imdb ?? null },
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
  };
}
