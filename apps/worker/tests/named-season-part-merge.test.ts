import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  convergeDuplicateMedia,
  DOUBAN_API,
  placeNamedSeasonPart,
  verifyAndAutoMergeDuplicateMedia,
  type CatalogEntryPremiere,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type SeasonEpisodeAirDates,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// #548, #551: production state on 2026-12-23. Media 0a307404 「石纪元」 is in the Douban baseline and
// lists tv:86031's seasons; e92f2b2a 「护镖人」 is in the TMDB baseline.
type Season = { season: number; episodeCount: number; airYear: number | null };
interface Series {
  tmdb: string;
  imdb: string;
  title: string;
  originalTitle: string;
  baseline: "douban" | "tmdb";
  seasons: Season[];
  /** Each season's runs: from episode n, weekly (or `step` days apart) from that date. */
  runs: Record<number, [firstEpisode: number, date: string, step?: number][]>;
  /** TMDB's names of the seasons that have one of their own. */
  names?: Record<number, string>;
}
const DR_STONE: Series = {
  tmdb: "tv:86031",
  imdb: "tt9679542",
  title: "石纪元",
  originalTitle: "Dr.STONE",
  baseline: "douban",
  seasons: [
    { season: 0, episodeCount: 3, airYear: 2019 },
    { season: 1, episodeCount: 24, airYear: 2019 },
    { season: 2, episodeCount: 11, airYear: 2021 },
    { season: 3, episodeCount: 22, airYear: 2023 },
    { season: 4, episodeCount: 37, airYear: 2025 },
  ],
  runs: {
    1: [[1, "2019-07-05"]],
    2: [[1, "2021-01-14"]],
    3: [
      [1, "2023-04-06"],
      [12, "2023-10-12"],
    ],
    4: [
      [1, "2025-01-09"],
      [13, "2025-07-10"],
      [25, "2026-04-02"],
    ],
  },
};
const ESCORT: Series = {
  tmdb: "tv:327703",
  imdb: "tt32770300",
  title: "护镖人",
  originalTitle: "护镖人之无敌镖人，开局护送灭世帝女！",
  baseline: "tmdb",
  seasons: [94, 88, 63, 41, 64, 65, 84, 72, 141, 146, 149].map((episodeCount, i) => ({
    season: i + 1,
    episodeCount,
    airYear: 2026,
  })),
  runs: Object.fromEntries(
    [
      "2026-05-24",
      "2026-06-01",
      "2026-06-26",
      "2026-07-04",
      "2026-07-23",
      "2026-08-10",
      "2026-08-25",
      "2026-09-15",
      "2026-10-27",
      "2026-11-18",
      "2026-12-14",
    ].map((date, i) => [i + 1, [[1, date, 0]]]),
  ),
};

// tv:336651 on 2026-12-24: ten seasons of 100 episodes, S9 and S10 undated.
const ARMED: Series = {
  tmdb: "tv:336651",
  imdb: "tt33665100",
  title: "持械入宋",
  originalTitle: "持械入宋",
  baseline: "tmdb",
  seasons: Array.from({ length: 11 }, (_, i) => ({
    season: i + 1,
    episodeCount: i === 10 ? 113 : 100,
    airYear: i === 8 || i === 9 ? null : 2026,
  })),
  runs: {
    1: [[1, "2026-07-29", 0]],
    2: [[1, "2026-08-22", 0]],
    3: [[1, "2026-09-10", 0]],
    4: [[1, "2026-09-16", 0]],
    5: [[1, "2026-09-20", 0]],
    6: [[1, "2026-09-23", 0]],
    7: [[1, "2026-10-04", 0]],
    8: [[1, "2026-10-11", 0]],
    11: [[1, "2026-11-15", 0]],
  },
};

function episodesOf(series: Series, season: number): SeasonEpisodeAirDates {
  const count = series.seasons.find((s) => s.season === season)!.episodeCount;
  const runs = series.runs[season] ?? [];
  return {
    season,
    episodes: Array.from({ length: count }, (_, i) => {
      const run = runs.findLast(([first]) => first <= i + 1);
      if (!run) return { episode: i + 1, airDate: null };
      const [first, date, step = 7] = run;
      return {
        episode: i + 1,
        airDate: new Date(Date.parse(date) + (i + 1 - first) * step * 86_400_000)
          .toISOString()
          .slice(0, 10),
      };
    }),
  };
}

interface Entry {
  id: string;
  title: string;
  originalTitle: string;
  episodes: number;
  year: number;
  premiere: string | null;
}
const S3_PART2: Entry = {
  id: "36318293",
  title: "石纪元 第三季 Part 2",
  originalTitle: "Dr.STONE NEW WORLD Part 2",
  episodes: 11,
  year: 2023,
  premiere: "2023-10-12",
};
const S4_PART2: Entry = {
  id: "37005375",
  title: "石纪元 第四季 Part.2",
  originalTitle: "Dr.STONE SCIENCE FUTURE 第2クール",
  episodes: 12,
  year: 2025,
  premiere: "2025-07-10",
};
const S4_PART3: Entry = {
  id: "37005376",
  title: "石纪元 第四季 Part 3",
  originalTitle: "Dr.STONE SCIENCE FUTURE Part 3",
  episodes: 13,
  year: 2026,
  premiere: "2026-04-02",
};
const ESCORT_S7: Entry = {
  id: "38931506",
  title: "护镖人之无敌镖人，开局护送灭世帝女第七季",
  originalTitle: "护镖人之无敌镖人，开局护送灭世帝女第七季",
  episodes: 84,
  year: 2026,
  // S8's first day: Douban's date is wrong.
  premiere: "2026-09-15",
};

/** Douban's entries of 「持械入宋」, with its own dates. */
const ARMED_ENTRIES = (
  [
    [1, "一", "38903411", "2026-08-21"],
    [2, "二", "38903412", "2026-08-26"],
    [3, "三", "38650437", "2026-09-01"],
    [4, "四", "38903414", "2026-09-10"],
    [5, "五", "38903413", "2026-09-16"],
    [6, "六", "38993211", "2026-09-25"],
    [7, "七", "39003999", "2026-10-06"],
    [8, "八", "39004002", "2026-10-15"],
    [9, "九", "39004001", "2026-10-17"],
    [10, "十", "39009888", "2026-10-23"],
    [11, "十一", "39047346", "2026-11-14"],
  ] as const
).map(([n, numeral, id, premiere]) => ({
  id,
  title: `持械入宋：第${numeral}季`,
  originalTitle: "",
  episodes: n === 11 ? 113 : 100,
  year: 2026,
  premiere,
}));
const armed = (n: number): Entry => ARMED_ENTRIES[n - 1]!;

type Segment = [season: number, start: number, end: number | null, target?: number];
interface Mapped {
  id: string;
  title: string | null;
  episodes: number;
  segment: Segment;
  needsReview?: boolean;
  /** The association flagged, its segments not: its content no longer matches. */
  contentFlagged?: boolean;
  status?: "confirmed" | "seed_unconfirmed";
}
const S3_START: Mapped = {
  id: "35417825",
  title: "石纪元 第三季",
  episodes: 11,
  segment: [3, 1, 11],
};
const S4_START: Mapped = {
  id: "36700351",
  title: "石纪元 第四季",
  episodes: 12,
  segment: [4, 1, 12],
};
const mappedPart = (entry: Entry, segment: Segment, title: string | null = null): Mapped => ({
  id: entry.id,
  title,
  episodes: entry.episodes,
  segment,
});

const premiereAt = (season: number, firstEpisode: number, date: string): CatalogEntryPremiere => ({
  season,
  firstEpisode,
  premiereDate: date,
  airDate: date,
  // Douban files the season's first episode under the entry the part follows.
  imdbConflict: "35417825",
});

/** The pure placement of an entry on 石纪元, beside `mapped`. */
function place(
  entry: Entry,
  mapped: readonly Mapped[],
  premiere: CatalogEntryPremiere | null,
  options: {
    dated?: boolean | SeasonEpisodeAirDates;
    matched?: boolean;
    seasons?: Season[];
    tmdbSeasons?: Season[] | null;
  } = {},
) {
  const { dated = false, matched = true, seasons = DR_STONE.seasons } = options;
  const season = entry.title.includes("第四季") ? 4 : 3;
  return placeNamedSeasonPart(
    {
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: entry.episodes, airYear: entry.year }],
      title: entry.title,
      originalTitle: entry.originalTitle,
      matchedSeriesId: matched,
    },
    {
      baseline: "douban",
      seasons,
      associations: mapped.map((m) => ({
        id: m.id,
        namespace: "douban" as const,
        status: m.status ?? "confirmed",
        title: m.title,
        needsReview: m.contentFlagged ?? false,
        episodeCount: m.episodes,
        segments: [
          {
            season: m.segment[0],
            episodeStart: m.segment[1],
            episodeEnd: m.segment[2],
            targetEpisodeStart: 1,
            baseline: "douban" as const,
            nonLinear: false,
            needsReview: m.needsReview ?? false,
          },
        ],
      })),
    },
    options.tmdbSeasons === undefined ? seasons : options.tmdbSeasons,
    premiere,
    dated === true ? episodesOf(DR_STONE, season) : dated || null,
  );
}

const P32 = premiereAt(3, 12, "2023-10-12");
const P42 = premiereAt(4, 13, "2025-07-10");
const P43 = premiereAt(4, 25, "2026-04-02");
const refused = (reason: string) => ({ ok: false, reason });

describe("a later part of the season its title names (#548)", () => {
  test("starts at the episode its premiere aired as, filling what is free", () => {
    expect(place(S3_PART2, [S3_START], P32)).toEqual({ ok: true, season: 3, firstEpisode: 12 });
    // Part 3 with Part 2 still missing, and with it.
    expect(place(S4_PART3, [S4_START], P43)).toEqual({ ok: true, season: 4, firstEpisode: 25 });
    expect(place(S4_PART3, [S4_START, mappedPart(S4_PART2, [4, 13, 24])], P43)).toEqual({
      ok: true,
      season: 4,
      firstEpisode: 25,
    });
    // Part 2 with Part 3 mapped after it.
    expect(place(S4_PART2, [S4_START, mappedPart(S4_PART3, [4, 25, 37])], P42)).toEqual({
      ok: true,
      season: 4,
      firstEpisode: 13,
    });
    // The season start titled as its Part 1, or a first season without its number.
    expect(place(S3_PART2, [{ ...S3_START, title: "石纪元 第3季 Part.1" }], P32)).toMatchObject({
      ok: true,
    });
    for (const title of ["石纪元 第三季 第二部分", "石纪元 第三季 第2クール", "石纪元 第3季Part.2"])
      expect(place({ ...S3_PART2, title }, [S3_START], P32)).toMatchObject({ firstEpisode: 12 });
  });

  test("Part 2 without Part 3 mapped needs TMDB's dates to show where it ends", () => {
    expect(place(S4_PART2, [S4_START], P42)).toMatchObject({
      ...refused("episode_gap_unverified"),
      details: { season: 4, gap: { start: 13, end: 37 } },
    });
    expect(place(S4_PART2, [S4_START], P42, { dated: true })).toEqual({
      ok: true,
      season: 4,
      firstEpisode: 13,
    });
    // E25 airs on a week after E24, or TMDB doesn't date it yet: 12 集 may be a wrong count.
    const { episodes } = episodesOf(DR_STONE, 4);
    for (const next of ["2025-10-02", null])
      expect(
        place(S4_PART2, [S4_START], P42, {
          dated: {
            season: 4,
            episodes: episodes.map((e) => (e.episode === 25 ? { ...e, airDate: next } : e)),
          },
        }),
      ).toMatchObject(refused("episode_gap_air_dates_mismatch"));
  });

  test("without a premiere it only follows all the earlier parts, filling what is free", () => {
    expect(place(S3_PART2, [S3_START], null)).toEqual({ ok: true, season: 3, firstEpisode: 12 });
    // A year later than the season waits on TMDB's dates.
    const both = [S4_START, mappedPart(S4_PART2, [4, 13, 24])];
    expect(place(S4_PART3, both, null)).toMatchObject(refused("episode_gap_unverified"));
    expect(place(S4_PART3, both, null, { dated: true })).toMatchObject({ firstEpisode: 25 });
    expect(place({ ...S4_PART3, year: 2027 }, both, null, { dated: true })).toMatchObject(
      refused("episode_gap_air_dates_mismatch"),
    );
    // Part 2 missing, or more free than its count.
    expect(place(S4_PART3, [S4_START], null, { dated: true })).toMatchObject(
      refused("part_order_mismatch"),
    );
    expect(place(S4_PART2, [S4_START], null, { dated: true })).toMatchObject(
      refused("part_episode_gap_mismatch"),
    );
  });

  test.each<[string, string, ReturnType<typeof place>]>([
    [
      "a season TMDB counts otherwise",
      "part_season_not_in_target",
      place(S3_PART2, [S3_START], P32, {
        tmdbSeasons: DR_STONE.seasons.map((s) => (s.season === 3 ? { ...s, episodeCount: 23 } : s)),
      }),
    ],
    [
      "a season the parent doesn't list",
      "part_season_not_in_target",
      place(S3_PART2, [S3_START], P32, { seasons: DR_STONE.seasons.slice(0, 3) }),
    ],
    [
      "no shared ID",
      "part_series_unconfirmed",
      place(S3_PART2, [S3_START], P32, { matched: false }),
    ],
    [
      "no TMDB seasons",
      "part_series_unconfirmed",
      place(S3_PART2, [S3_START], P32, { tmdbSeasons: null }),
    ],
    [
      "one episode too few",
      "episode_gap_unverified",
      place({ ...S3_PART2, episodes: 10 }, [S3_START], P32),
    ],
    [
      "one episode too few, dated",
      "episode_gap_air_dates_mismatch",
      place({ ...S3_PART2, episodes: 10 }, [S3_START], P32, { dated: true }),
    ],
    [
      "more episodes than the season has left",
      "part_episode_gap_mismatch",
      place({ ...S3_PART2, episodes: 12 }, [S3_START], P32),
    ],
    [
      "an unknown count",
      "part_entry_incomplete",
      place({ ...S3_PART2, episodes: 0 }, [S3_START], P32),
    ],
    ["another year", "part_air_year_mismatch", place({ ...S3_PART2, year: 2024 }, [S3_START], P32)],
    [
      "a premiere on another season",
      "part_premiere_mismatch",
      place(S3_PART2, [S3_START], premiereAt(4, 13, "2025-07-10")),
    ],
    [
      "a premiere on the season's first episode",
      "part_premiere_mismatch",
      place(S3_PART2, [S3_START], premiereAt(3, 1, "2023-04-06")),
    ],
    ["no season start mapped", "part_season_start_missing", place(S3_PART2, [], P32)],
    [
      "an untitled season start",
      "part_season_start_missing",
      place(S3_PART2, [{ ...S3_START, title: null }], P32),
    ],
    [
      "another show's entry before it",
      "part_season_start_missing",
      place(S3_PART2, [{ ...S3_START, title: "石纪元外传 第三季" }], P32),
    ],
    [
      "a season start still a seed",
      "part_season_unconfirmed",
      place(S3_PART2, [{ ...S3_START, status: "seed_unconfirmed" }], P32),
    ],
    [
      "a season start flagged for review",
      "unknown_catalog_entry_positions",
      place(S3_PART2, [{ ...S3_START, needsReview: true }], P32),
    ],
    [
      "a season start whose content no longer matches",
      "part_season_needs_review",
      place(S3_PART2, [{ ...S3_START, contentFlagged: true }], P32),
    ],
    [
      "a season start reaching into it",
      "part_season_start_missing",
      place(S3_PART2, [{ ...S3_START, segment: [3, 1, 12] }], P32),
    ],
    [
      "another entry in its episodes",
      "part_episode_gap_mismatch",
      place(S3_PART2, [S3_START, { ...S3_START, id: "x", title: null, segment: [3, 20, 22] }], P32),
    ],
    [
      "an episode between Part 1 and Part 2",
      "part_order_mismatch",
      place(S3_PART2, [{ ...S3_START, segment: [3, 1, 10] }], P32),
    ],
    [
      "Part 3 right after Part 1",
      "part_order_mismatch",
      place(
        { ...S3_PART2, title: "石纪元 第三季 Part 3", originalTitle: "Dr.STONE" },
        [S3_START],
        P32,
      ),
    ],
    [
      "Part 3 mapped before Part 2",
      "part_order_mismatch",
      place(
        S4_PART2,
        [S4_START, mappedPart(S4_PART3, [4, 13, 24], S4_PART3.title)],
        premiereAt(4, 25, "2025-07-10"),
      ),
    ],
    [
      "titles naming two parts",
      "part_title_conflict",
      place({ ...S3_PART2, originalTitle: "Dr.STONE NEW WORLD Part 3" }, [S3_START], P32),
    ],
    [
      "titles naming two seasons",
      "part_title_conflict",
      place({ ...S3_PART2, originalTitle: "Dr.STONE Season 4 Part 2" }, [S3_START], P32),
    ],
  ])("refuses %s", (_, reason, result) => {
    expect(result).toMatchObject(refused(reason));
  });

  test("leaves titles naming no part of a season to the other rules", () => {
    for (const title of ["石纪元 龙水", "石纪元 第三季", "石纪元 第三季 Part 1", "石纪元 Part 2"])
      expect(place({ ...S3_PART2, title, originalTitle: "Dr.STONE" }, [S3_START], P32)).toBeNull();
  });
});

const handles: TestDbHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

async function freshDb() {
  const testDb = await createTestDb();
  handles.push(testDb);
  return testDb.writeDb;
}

async function addMedia(
  db: Db,
  media: {
    title: string;
    originalTitle: string;
    year: number;
    baseline: string;
    seasons: Season[];
  },
) {
  const row = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: media.baseline as "douban" | "tmdb",
      title: media.title,
      original_title: media.originalTitle,
      year: media.year,
      seasons: JSON.stringify(media.seasons),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function addAssociation(
  db: Db,
  mediaId: string,
  baseline: "douban" | "tmdb",
  association: Mapped & { platform?: "bilibili" },
) {
  const namespace = association.platform ?? "douban";
  let variantId: string | null = null;
  if (association.platform) {
    const variant = await db
      .insertInto("variants")
      .values({ media_id: mediaId, platform: association.platform, description: "原声" })
      .returning("id")
      .executeTakeFirstOrThrow();
    variantId = variant.id;
  }
  const { id } = await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      namespace,
      native_id: association.id,
      variant_id: variantId,
      status: association.status ?? "confirmed",
      title: association.title,
      episode_count: association.episodes,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const [season, start, end, target = 1] = association.segment;
  await db
    .insertInto("segments")
    .values({
      association_id: id,
      season,
      episode_start: start,
      episode_end: end,
      target_episode_start: target,
      baseline,
      needs_review: association.needsReview ?? false,
    })
    .execute();
  return id;
}

async function addParent(db: Db, series: Series, mapped: readonly Mapped[]) {
  const id = await addMedia(db, { ...series, year: series.seasons[0]!.airYear! });
  for (const [namespace, nativeId] of [
    ["tmdb", series.tmdb],
    ["imdb", series.imdb],
  ] as const)
    await db
      .insertInto("associations")
      .values({
        media_id: id,
        namespace,
        native_id: nativeId,
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
  for (const m of mapped) await addAssociation(db, id, series.baseline, m);
  return id;
}

async function addOrphan(db: Db, entry: Entry) {
  const id = await addMedia(db, {
    ...entry,
    baseline: "douban",
    seasons: [{ season: 1, episodeCount: entry.episodes, airYear: entry.year }],
  });
  await addAssociation(db, id, "douban", {
    id: entry.id,
    title: null,
    episodes: entry.episodes,
    segment: [1, 1, entry.episodes],
  });
  return id;
}

async function segmentsOf(db: Db, nativeId: string) {
  const rows = await db
    .selectFrom("segments as s")
    .innerJoin("associations as a", "a.id", "s.association_id")
    .select(["s.season", "s.episode_start", "s.episode_end", "s.target_episode_start"])
    .select(["s.baseline", "s.needs_review", "a.media_id"])
    .where("a.native_id", "=", nativeId)
    .orderBy("s.season")
    .orderBy("s.episode_start")
    .execute();
  return rows.map(
    (s) =>
      `${s.baseline}/S${s.season}:${s.episode_start}-${s.episode_end ?? ""}@${s.target_episode_start}` +
      (s.needs_review ? " NR" : ""),
  );
}
async function mergedInto(db: Db, mediaId: string) {
  const row = await db
    .selectFrom("media")
    .select("merged_into_media_id")
    .where("id", "=", mediaId)
    .executeTakeFirstOrThrow();
  return row.merged_into_media_id;
}

const json = (url: string, payload: unknown): ExternalHttpResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
  url,
});

/** Douban's entries and TMDB's series as they answer in production. */
function httpStub(series: Series, entries: readonly Entry[]) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const url = new URL(request.url);
    const subject = /\/subject\/(\d+)$/.exec(url.pathname)?.[1];
    const entry = entries.find((e) => e.id === subject);
    if (url.hostname === "frodo.douban.com" && entry)
      return json(request.url, {
        id: entry.id,
        title: entry.title,
        original_title: entry.originalTitle,
        year: String(entry.year),
        is_tv: true,
        episodes_count: entry.episodes,
        pubdate: entry.premiere ? [`${entry.premiere}(日本)`] : [],
      });
    if (url.hostname === "api.douban.com" && url.pathname.startsWith("/v2/movie/imdb/"))
      return json(request.url, { id: "https://api.douban.com/movie/36700351" });
    if (url.hostname === "api.themoviedb.org") {
      const path = url.pathname.replace(/^\/3/, "");
      const id = series.tmdb.slice(3);
      if (path === `/tv/${id}`)
        return json(request.url, {
          id: Number(id),
          name: series.title,
          original_name: series.originalTitle,
          first_air_date: `${series.seasons[0]!.airYear}-01-01`,
          seasons: series.seasons.map((s) => ({
            season_number: s.season,
            episode_count: s.episodeCount,
            air_date: s.airYear === null ? null : `${s.airYear}-01-01`,
            name: series.names?.[s.season] ?? `第 ${s.season} 季`,
          })),
          external_ids: { imdb_id: series.imdb },
        });
      if (path.endsWith("/episode/1/external_ids")) return json(request.url, { imdb_id: "tt1" });
      const season = /^\/tv\/\d+\/season\/(\d+)$/.exec(path)?.[1];
      if (season)
        return json(request.url, {
          episodes: episodesOf(series, Number(season)).episodes.map((e) => ({
            episode_number: e.episode,
            air_date: e.airDate,
          })),
        });
    }
    throw new Error(`Unexpected request: ${request.url}`);
  };
}

/** Records the conflict exploration left, and retries it as the hourly convergence does. */
async function converge(
  db: Db,
  series: Series,
  entry: Entry,
  orphanId: string,
  parentId: string,
  reason: string,
  others: readonly Entry[] = [],
) {
  await db
    .insertInto("review_alerts")
    .values({
      alert_type: "agent_external_id_conflict",
      media_id: orphanId,
      status: "open",
      details: JSON.stringify({
        namespace: "tmdb",
        nativeId: series.tmdb,
        otherMediaId: parentId,
        matchedBy: { identityChain: "title" },
        autoMergeBlockedReason: reason,
        autoMergeCheckedAt: "2026-12-23T02:05:00.000Z",
        autoMergeAttempts: 1,
      }),
    })
    .execute();
  return convergeDuplicateMedia(db, {
    now: new Date("2026-12-24T02:05:00Z"),
    outbound: createFakeOutboundClient({ fetchExternal: httpStub(series, [entry, ...others]) }),
  });
}

describe("石纪元's parts merge into the series (#548)", () => {
  test("第三季 Part 2 is S3 E12–22, its bilibili collection at its own positions", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, [S3_START, S4_START]);
    await addAssociation(db, parentId, "douban", {
      platform: "bilibili",
      id: "ss44865",
      title: "Ｄｒ．ＳＴＯＮＥ 石纪元 (第三季)",
      episodes: 22,
      segment: [3, 1, 22],
    });
    const orphanId = await addOrphan(db, S3_PART2);
    await addAssociation(db, orphanId, "douban", {
      platform: "bilibili",
      id: "ss45008",
      title: "Dr. STONE 新石紀（第三季）",
      episodes: 22,
      segment: [1, 1, 11, 12],
    });
    const result = await converge(
      db,
      DR_STONE,
      S3_PART2,
      orphanId,
      parentId,
      "conflicting_catalog_association:douban",
    );
    expect(result.mergedPairs).toMatchObject([
      { sourceMediaId: orphanId, targetMediaId: parentId },
    ]);
    expect(await segmentsOf(db, "36318293")).toEqual(["douban/S3:12-22@1"]);
    expect(await segmentsOf(db, "ss45008")).toEqual(["douban/S3:12-22@12"]);
    expect(await segmentsOf(db, "35417825")).toEqual(["douban/S3:1-11@1"]);
    expect(await segmentsOf(db, "ss44865")).toEqual(["douban/S3:1-22@1"]);
  });

  test("第四季 Part 3 is S4 E25–37 while Part.2 still lies on S1", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, [
      S4_START,
      { ...mappedPart(S4_PART2, [1, 1, 12]), needsReview: true },
    ]);
    const orphanId = await addOrphan(db, S4_PART3);
    await converge(db, DR_STONE, S4_PART3, orphanId, parentId, "season_episode_count_mismatch");
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, "37005376")).toEqual(["douban/S4:25-37@1"]);
  });

  test("an orphan Part.2 before Part 3 merges once TMDB's dates are fetched", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, [S4_START]);
    const orphanId = await addOrphan(db, S4_PART2);
    await converge(db, DR_STONE, S4_PART2, orphanId, parentId, "x");
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, "37005375")).toEqual(["douban/S4:13-24@1"]);
  });

  test.each<[string, Entry, Mapped[], string]>([
    ["no season start", S3_PART2, [S4_START], "part_season_start_missing"],
    ["another count", { ...S4_PART3, episodes: 14 }, [S4_START], "part_episode_gap_mismatch"],
    ["another year", { ...S4_PART3, year: 2025 }, [S4_START], "part_air_year_mismatch"],
  ])("stays apart with %s", async (_, entry, mapped, reason) => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, mapped);
    const orphanId = await addOrphan(db, entry);
    await converge(db, DR_STONE, entry, orphanId, parentId, "x");
    expect(await mergedInto(db, orphanId)).toBeNull();
    const alert = await db
      .selectFrom("review_alerts")
      .select("details")
      .where("media_id", "=", orphanId)
      .executeTakeFirstOrThrow();
    expect(alert.details).toMatchObject({ lastAutoMergeBlockedReason: reason });
  });

  test("a pair no external ID matched, and the special 龙水, stay apart", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, [S3_START]);
    const orphanId = await addOrphan(db, S3_PART2);
    const structure = { nativeId: DR_STONE.tmdb, seasons: DR_STONE.seasons };
    const merge = (mediaIdA: string, matched: boolean) =>
      verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_548",
        targetTmdbSeasons: { ...structure, entryPremieres: { [orphanId]: P32 } },
        ...(matched ? { matchedExternalId: { namespace: "imdb", nativeId: DR_STONE.imdb } } : {}),
      });
    expect(await merge(orphanId, false)).toMatchObject({
      merged: false,
      blockReason: "part_series_unconfirmed",
    });
    const special = await addOrphan(db, {
      id: "35674355",
      title: "石纪元 龙水",
      originalTitle: "Dr.STONE 龍水",
      episodes: 1,
      year: 2022,
      premiere: "2022-07-10",
    });
    expect(await merge(special, true)).toMatchObject({ merged: false });
    expect(await merge(orphanId, true)).toMatchObject({ merged: true });
  });
});

describe("护镖人 第七季 goes by its title over Douban's wrong date (#551)", () => {
  test("merges onto S7 (84), not S8 (72) that began on its premiere date", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ESCORT, [
      { id: "38509775", title: null, episodes: 94, segment: [1, 1, 94] },
      { id: "38931507", title: null, episodes: 72, segment: [8, 1, 72] },
    ]);
    const orphanId = await addOrphan(db, ESCORT_S7);
    await converge(db, ESCORT, ESCORT_S7, orphanId, parentId, "premiere_title_season_conflict");
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, "38931506")).toEqual(["tmdb/S7:1-84@1"]);
  });

  test("a near count keeps refusing", async () => {
    const db = await freshDb();
    const entry = { ...ESCORT_S7, episodes: 83 };
    const parentId = await addParent(db, ESCORT, []);
    const orphanId = await addOrphan(db, entry);
    await converge(db, ESCORT, entry, orphanId, parentId, "premiere_title_season_conflict");
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});

/** The parent's entries on 2026-12-24, none with a stored title. */
const armedMapped = (...seasons: number[]): Mapped[] =>
  seasons.map((n) => ({
    id: armed(n).id,
    title: null,
    episodes: armed(n).episodes,
    segment: [n, 1, armed(n).episodes],
  }));
/** 「第十季」, left on its own season 1 in the Douban baseline, flagged. */
const addStrayTenth = (db: Db, parentId: string) =>
  addAssociation(db, parentId, "douban", {
    id: armed(10).id,
    title: null,
    episodes: 100,
    segment: [1, 1, 100],
    needsReview: true,
  });
async function addBackedOffDemand(db: Db, mediaId: string) {
  await db
    .insertInto("demands")
    .values({
      media_id: mediaId,
      namespace_group: "catalog",
      status: "not_found",
      not_found_count: 3,
      next_eligible_at: new Date("2027-01-20T00:00:00Z"),
      last_explored_at: new Date("2026-12-23T00:00:00Z"),
    })
    .execute();
  return async () => {
    const row = await db
      .selectFrom("demands")
      .select("next_eligible_at")
      .where("media_id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return new Date(row.next_eligible_at!).toISOString();
  };
}
const CONFLICT = "premiere_title_season_conflict";

describe("持械入宋's seasons of one count go by their titles beside the entry the date is of (#551)", () => {
  test("each merges once its neighbour is mapped, 第五季 made due by 第四季", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, armedMapped(2, 3, 6, 8, 11));
    await addStrayTenth(db, parentId);
    const orphans = new Map<number, string>();
    for (const n of [1, 4, 5, 7, 9]) orphans.set(n, await addOrphan(db, armed(n)));
    const merge = (n: number, reason = CONFLICT) =>
      converge(db, ARMED, armed(n), orphans.get(n)!, parentId, reason, ARMED_ENTRIES);

    // Its date is S4's, which nothing holds yet.
    const demandOf5 = await addBackedOffDemand(db, orphans.get(5)!);
    await merge(5);
    expect(await mergedInto(db, orphans.get(5)!)).toBeNull();
    expect(await demandOf5()).toBe("2027-01-20T00:00:00.000Z");
    await merge(4);
    expect(await mergedInto(db, orphans.get(4)!)).toBe(parentId);
    expect(await demandOf5()).not.toBe("2027-01-20T00:00:00.000Z");
    await merge(5);
    await merge(7);
    await merge(1);
    await merge(9, "conflicting_catalog_association:douban");
    for (const n of [1, 4, 5, 7, 9]) {
      expect(await mergedInto(db, orphans.get(n)!), armed(n).title).toBe(parentId);
      expect(await segmentsOf(db, armed(n).id)).toEqual([`tmdb/S${n}:1-100@1`]);
    }
  });

  test.each<[string, Partial<Mapped>, Partial<Entry>]>([
    ["unconfirmed", { status: "seed_unconfirmed" }, {}],
    ["flagged for review", { needsReview: true }, {}],
    ["on a part of the season", { segment: [3, 1, 50] }, {}],
    ["open-ended with half the season's count", { segment: [3, 1, null], episodes: 50 }, {}],
    ["titled as another season", {}, { title: "持械入宋：第二季" }],
  ])("第四季 stays apart when the entry on S3 is %s", async (_, mapping, listed) => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, [{ ...armedMapped(3)[0]!, ...mapping }]);
    const orphanId = await addOrphan(db, armed(4));
    await converge(db, ARMED, armed(4), orphanId, parentId, CONFLICT, [{ ...armed(3), ...listed }]);
    expect(await mergedInto(db, orphanId)).toBeNull();
  });

  test("第四季 merges beside an open-ended 第三季 of the season's count", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, [{ ...armedMapped(3)[0]!, segment: [3, 1, null] }]);
    const orphanId = await addOrphan(db, armed(4));
    await converge(db, ARMED, armed(4), orphanId, parentId, CONFLICT, ARMED_ENTRIES);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
  });

  // The date may be right and the show's numbers one off TMDB's: each entry is then dated on the
  // same side of the season it is mapped on.
  test.each<[string, number, number[], Record<number, string | null>, boolean]>([
    [
      "第三季 is dated on S2, 第二季 on S1",
      4,
      [1, 2, 3],
      { 3: "2026-08-22", 2: "2026-07-29" },
      false,
    ],
    ["第三季 is dated on S2, held by nothing", 4, [3], { 3: "2026-08-22" }, false],
    ["第三季 is dated on S2, 第二季 is not on S1", 4, [2, 3], { 3: "2026-08-22" }, true],
    ["第三季 has no full date", 4, [3], { 3: null }, false],
    ["第一季 is dated on its own S1", 2, [1], { 1: "2026-07-29", 2: "2026-07-29" }, true],
    ["第一季 is dated on none", 2, [1], { 1: "2026-08-10", 2: "2026-07-29" }, false],
    ["第二季 is dated on S3, 第三季 on S4", 1, [2, 3], { 2: "2026-09-10", 3: "2026-09-16" }, false],
  ])("when %s: 第%s季", async (_, n, mapped, dates, merges) => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, armedMapped(...mapped));
    const entry = { ...armed(n), premiere: dates[n] ?? armed(n).premiere };
    const orphanId = await addOrphan(db, entry);
    const listed = ARMED_ENTRIES.map((e, i) =>
      i + 1 in dates ? { ...e, premiere: dates[i + 1]! } : e,
    );
    await converge(db, ARMED, entry, orphanId, parentId, CONFLICT, listed);
    expect(await mergedInto(db, orphanId)).toBe(merges ? parentId : null);
  });

  test("a season already held keeps another entry of its number out", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, [
      ...armedMapped(3),
      { id: "1", title: null, episodes: 100, segment: [4, 1, 100] },
    ]);
    const orphanId = await addOrphan(db, armed(4));
    await converge(db, ARMED, armed(4), orphanId, parentId, CONFLICT, ARMED_ENTRIES);
    expect(await mergedInto(db, orphanId)).toBeNull();
  });

  test("the holder read before the transaction must still hold the season in it", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, armedMapped(6));
    const orphanId = await addOrphan(db, armed(4));
    const attempt = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphanId,
      mediaIdB: parentId,
      actorUserId: null,
      reason: "test_551",
      targetTmdbSeasons: {
        nativeId: ARMED.tmdb,
        seasons: ARMED.seasons,
        entryPremieres: {
          [orphanId]: {
            season: 3,
            firstEpisode: 1,
            premiereDate: "2026-09-10",
            airDate: "2026-09-10",
            seasonHolder: { doubanId: armed(3).id, title: armed(3).title, originalTitle: null },
          },
        },
      },
    });
    expect(attempt).toMatchObject({ merged: false, blockReason: CONFLICT });
  });
});

describe("the season re-check moves an entry to the season its title names (#548, #551)", () => {
  async function sweep(
    db: Db,
    entry: Entry,
    clock = new Date("2026-12-23T00:11:00Z"),
    series = DR_STONE,
  ) {
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({
        fetchExternal: httpStub(series, [
          entry,
          ...ARMED_ENTRIES,
          { ...S4_PART2, id: S4_START.id, title: S4_START.title!, premiere: "2025-01-09" },
          S4_PART3,
        ]),
      }),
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
    await worker.queue({
      queue: "media-ref-jobs",
      messages: emitted.splice(0).map(
        (body, i) =>
          ({
            id: `msg-${i}`,
            timestamp: clock,
            body,
            attempts: 1,
            ack() {},
            retry() {},
          }) as Message<JobQueueMessage>,
      ),
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll() {},
      retryAll() {},
    } as MessageBatch<JobQueueMessage>);
    const { id } = await db
      .selectFrom("associations")
      .select("id")
      .where("native_id", "=", entry.id)
      .executeTakeFirstOrThrow();
    const jobs = await db
      .selectFrom("background_jobs")
      .select(["status", "result", "error_message", "payload"])
      .orderBy("created_at", "desc")
      .execute();
    return jobs.find((job) => job.payload.associationId === id)!;
  }
  // As production has it: no title of its own, flagged, on S1 of the Douban-baseline media.
  const misplaced = { ...mappedPart(S4_PART2, [1, 1, 12]), needsReview: true };

  test.each([
    ["with Part 3 merged", [mappedPart(S4_PART3, [4, 25, 37])]],
    ["before Part 3 is merged", []],
  ])("第四季 Part.2 goes from S1 E1–12 to S4 E13–24 %s", async (_, later) => {
    const db = await freshDb();
    await addParent(db, DR_STONE, [S4_START, misplaced, ...later]);
    expect(await sweep(db, S4_PART2)).toMatchObject({
      status: "completed",
      result: { outcome: "moved", placed: { season: 4, rule: "named_season_part" } },
    });
    expect(await segmentsOf(db, "37005375")).toEqual(["douban/S4:13-24@1"]);
    const revision = await db
      .selectFrom("association_revisions")
      .select("reason")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain("premiered 2025-07-10, TMDB S4 E13 aired 2025-07-10");
    expect(await segmentsOf(db, "36700351")).toEqual(["douban/S4:1-12@1"]);
  });

  test("it stays, to be checked again, while the season's start isn't mapped", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, DR_STONE, [misplaced]);
    const job = await sweep(db, S4_PART2);
    expect(job.status).toBe("failed");
    expect(job.error_message).toContain("part_season_start_missing");
    expect(await segmentsOf(db, "37005375")).toEqual(["douban/S1:1-12@1 NR"]);
    await addAssociation(db, parentId, "douban", S4_START);
    expect(await sweep(db, S4_PART2, new Date("2026-12-31T00:11:00Z"))).toMatchObject({
      status: "completed",
    });
    expect(await segmentsOf(db, "37005375")).toEqual(["douban/S4:13-24@1"]);
  });

  test("one already on the season it names is left alone", async () => {
    const db = await freshDb();
    await addParent(db, DR_STONE, [S4_START, mappedPart(S4_PART2, [4, 13, 24])]);
    expect(await sweep(db, S4_PART2)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "part_on_named_season" },
    });
  });

  test("护镖人 第七季 goes to S7 over the premiere on S8 (#551)", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ESCORT, []);
    await addAssociation(db, parentId, "douban", {
      id: ESCORT_S7.id,
      title: null,
      episodes: 84,
      segment: [1, 1, 84],
    });
    expect(await sweep(db, ESCORT_S7, undefined, ESCORT)).toMatchObject({
      status: "completed",
      result: { outcome: "moved", placed: { season: 7, rule: "same_year_and_count" } },
    });
    expect(await segmentsOf(db, ESCORT_S7.id)).toEqual(["tmdb/S7:1-84@1"]);
  });

  test.each([
    ["moves to S4 beside 第三季 on S3", [2, 3], ["tmdb/S4:1-100@1"]],
    ["stays while nothing holds S3", [2], ["douban/S1:1-100@1 NR"]],
  ])(
    "持械入宋：第四季, dated on S3 and left on its own S1, %s (#551)",
    async (_, held, segments) => {
      const db = await freshDb();
      const parentId = await addParent(db, ARMED, armedMapped(...held));
      await addAssociation(db, parentId, "douban", {
        id: armed(4).id,
        title: null,
        episodes: 100,
        segment: [1, 1, 100],
        needsReview: true,
      });
      const job = await sweep(db, armed(4), undefined, ARMED);
      expect(await segmentsOf(db, armed(4).id)).toEqual(segments);
      if (held.includes(3))
        expect(job).toMatchObject({
          status: "completed",
          result: { outcome: "moved", placed: { season: 4, rule: "same_year_and_count" } },
        });
      else expect(job.error_message).toContain(CONFLICT);
    },
  );

  test("持械入宋：第十季 goes from its own S1 to the undated S10, and blocked orphans are due (#551)", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, armedMapped(2, 3, 6, 8, 11));
    await addStrayTenth(db, parentId);
    const demands: (() => Promise<string>)[] = [];
    for (const [n, reason, other] of [
      [9, "conflicting_catalog_association:douban", parentId],
      [4, CONFLICT, parentId],
      [7, "title_mismatch", parentId],
      [1, CONFLICT, crypto.randomUUID()],
    ] as const) {
      const orphanId = await addOrphan(db, armed(n));
      demands.push(await addBackedOffDemand(db, orphanId));
      await db
        .insertInto("review_alerts")
        .values({
          alert_type: "agent_external_id_conflict",
          media_id: orphanId,
          status: "resolved",
          details: JSON.stringify({
            namespace: "tmdb",
            nativeId: ARMED.tmdb,
            otherMediaId: other,
            autoMergeBlockedReason: reason,
          }),
        })
        .execute();
    }
    expect(await sweep(db, armed(10), undefined, ARMED)).toMatchObject({
      status: "completed",
      result: {
        outcome: "moved",
        placed: { season: 10, rule: "named_season_undated_count" },
        requeuedDemands: 2,
      },
    });
    expect(await segmentsOf(db, armed(10).id)).toEqual(["tmdb/S10:1-100@1"]);
    // Blocked for another reason, or by other media: left backing off.
    expect(await Promise.all(demands.map((due) => due()))).toEqual([
      "2026-12-23T00:11:00.000Z",
      "2026-12-23T00:11:00.000Z",
      "2027-01-20T00:00:00.000Z",
      "2027-01-20T00:00:00.000Z",
    ]);
  });

  test("it stays when another entry holds S10, or its count is another (#551)", async () => {
    const db = await freshDb();
    const parentId = await addParent(db, ARMED, [
      { id: "1", title: null, episodes: 100, segment: [10, 1, 100] },
    ]);
    await addStrayTenth(db, parentId);
    expect((await sweep(db, armed(10), undefined, ARMED)).status).toBe("failed");
    expect(await segmentsOf(db, armed(10).id)).toEqual(["douban/S1:1-100@1 NR"]);

    const other = await freshDb();
    const otherParent = await addParent(other, ARMED, []);
    await addStrayTenth(other, otherParent);
    expect(await sweep(other, { ...armed(10), episodes: 98 }, undefined, ARMED)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });
  });
});

// tv:45790 on 2026-12-30: the parent holds S5's Part.2 alone.
const JOJO: Series = {
  tmdb: "tv:45790",
  imdb: "tt2359704",
  title: "JOJO的奇妙冒险",
  originalTitle: "ジョジョの奇妙な冒険",
  baseline: "tmdb",
  seasons: [
    [26, 2012],
    [48, 2014],
    [39, 2016],
    [39, 2018],
    [38, 2022],
    [24, 2026],
  ].map(([episodeCount, airYear], i) => ({
    season: i + 1,
    episodeCount: episodeCount!,
    airYear: airYear!,
  })),
  runs: {
    5: [
      [1, "2022-01-08"],
      [13, "2022-10-08"],
      [25, "2023-01-07"],
    ],
  },
  names: { 4: "黄金之风篇", 5: "石之海篇", 6: "飙马野郎篇" },
};
const STONE_OCEAN_3: Entry = {
  id: "36056267",
  title: "JOJO的奇妙冒险 石之海 Part.3",
  originalTitle: "ジョジョの奇妙な冒険 ストーンオーシャン 第3クール",
  episodes: 14,
  year: 2022,
  premiere: "2022-12-01",
};
const STONE_OCEAN_2: Mapped = { id: "35819151", title: null, episodes: 12, segment: [5, 13, 24] };

describe("a conflict exploration left on an arc's part is retried (#629)", () => {
  const retry = async (entry: Entry, mapped: Mapped[], series = JOJO) => {
    const db = await freshDb();
    const parentId = await addParent(db, series, mapped);
    const orphanId = await addOrphan(db, entry);
    await converge(db, series, entry, orphanId, parentId, "conflicting_catalog_association:douban");
    return { merged: (await mergedInto(db, orphanId)) === parentId, db };
  };

  test("石之海 Part.3 merges on S5 E25–38, also dated by its broadcast", async () => {
    for (const over of [{}, { year: 2023, premiere: null }, { premiere: "2023-01-07" }]) {
      const { merged, db } = await retry({ ...STONE_OCEAN_3, ...over }, [STONE_OCEAN_2]);
      expect(merged).toBe(true);
      expect(await segmentsOf(db, "36056267")).toEqual(["tmdb/S5:25-38@1"]);
      expect(await segmentsOf(db, "35819151")).toEqual(["tmdb/S5:13-24@1"]);
    }
  }, 20_000);

  test("a part aired two years after the arc began merges by its first episode's year", async () => {
    const late = { ...STONE_OCEAN_3, year: 2024, premiere: null };
    const runs = { ...JOJO.runs, 5: [...JOJO.runs[5]!.slice(0, 2), [25, "2024-01-06"]] };
    const { merged, db } = await retry(late, [STONE_OCEAN_2], { ...JOJO, runs } as Series);
    expect(merged).toBe(true);
    expect(await segmentsOf(db, "36056267")).toEqual(["tmdb/S5:25-38@1"]);
  }, 20_000);

  test("it stays apart while Part.2 isn't mapped, or in a year its episodes didn't air", async () => {
    expect((await retry(STONE_OCEAN_3, [])).merged).toBe(false);
    const late = { ...STONE_OCEAN_3, year: 2024, premiere: null };
    expect((await retry(late, [STONE_OCEAN_2])).merged).toBe(false);
  }, 20_000);
});
