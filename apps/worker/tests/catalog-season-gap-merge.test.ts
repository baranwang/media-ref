import {
  convergeDuplicateMedia,
  namedSeasonCountMismatch,
  placeCatalogEntryInEpisodeGap,
  verifyAndAutoMergeDuplicateMedia,
  type SeasonEpisodeAirDates,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #312: production state on 2026-12-05. Each orphan is media built from one Douban entry of a
// later season, with no `catalogEntryPlacement` from exploration; its parent holds the series'
// TMDB ID, with its own Douban entries mapped in TMDB's numbering.
type Season = { season: number; episodeCount: number; airYear: number };
interface ParentEntry {
  douban: string;
  /** The entry's own episode count, from its Douban snapshot. */
  episodeCount: number | null;
  season: number;
  episodeStart: number;
  episodeEnd: number | null;
  /** The entry's own Douban title, where a rule reads it (「京剧猫（上）」, #395). */
  title?: string;
  /** Mapped non-linear: its episodes don't line up 1:1 with the season's (#409). */
  nonLinear?: boolean;
}
interface Case {
  parent: { title: string; year: number; tmdb: string; seasons: Season[]; douban: ParentEntry[] };
  orphan: { title: string; year: number; douban: string; episodes: number };
}

// 3754ecd6: TMDB numbers every season on in one S1. 年番1–3 were merged in by #295.
const SHIXIONG: Case = {
  parent: {
    title: "师兄啊师兄",
    year: 2023,
    tmdb: "tv:222766",
    seasons: [{ season: 1, episodeCount: 169, airYear: 2023 }],
    douban: [
      { douban: "36117913", episodeCount: 13, season: 1, episodeStart: 1, episodeEnd: 13 },
      { douban: "36703592", episodeCount: 52, season: 1, episodeStart: 40, episodeEnd: 91 },
      { douban: "37050553", episodeCount: 52, season: 1, episodeStart: 92, episodeEnd: 143 },
      { douban: "37443785", episodeCount: 26, season: 1, episodeStart: 144, episodeEnd: 169 },
    ],
  },
  orphan: { title: "师兄啊师兄 第二季", year: 2023, douban: "36478611", episodes: 26 },
};
// cc1efa0d: its own 第一季 maps S1 E1–open; Douban lists 15 集 for it.
const ICE_WALL: Case = {
  parent: {
    title: "冰之城墙",
    year: 2026,
    tmdb: "tv:283912",
    seasons: [{ season: 1, episodeCount: 28, airYear: 2026 }],
    douban: [
      { douban: "37220900", episodeCount: 15, season: 1, episodeStart: 1, episodeEnd: null },
    ],
  },
  orphan: { title: "冰之城墙 第2季", year: 2026, douban: "38540867", episodes: 13 },
};
// 34a430a8: TMDB S2 (2026) lists 26 episodes, Douban's 第二季 24.
const BLACK_CLOVER: Case = {
  parent: {
    title: "黑色五叶草",
    year: 2017,
    tmdb: "tv:73223",
    seasons: [
      { season: 1, episodeCount: 170, airYear: 2017 },
      { season: 2, episodeCount: 26, airYear: 2026 },
    ],
    douban: [
      { douban: "27063402", episodeCount: 170, season: 1, episodeStart: 1, episodeEnd: null },
    ],
  },
  orphan: { title: "黑色五叶草 第二季", year: 2026, douban: "37352866", episodes: 24 },
};

const handles: TestDbHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});
async function freshDb() {
  const testDb = await createTestDb();
  handles.push(testDb);
  return testDb.writeDb;
}

async function addDouban(
  db: Db,
  mediaId: string,
  nativeId: string,
  episodeCount: number | null,
  segment: {
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    baseline: "tmdb" | "douban";
    title?: string;
    nonLinear?: boolean;
  },
) {
  const row = await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      namespace: "douban",
      native_id: nativeId,
      status: "confirmed",
      episode_count: episodeCount,
      title: segment.title ?? null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: row.id,
      season: segment.season,
      episode_start: segment.episodeStart,
      episode_end: segment.episodeEnd,
      target_episode_start: 1,
      baseline: segment.baseline,
      non_linear: segment.nonLinear ?? false,
    })
    .execute();
  return row.id;
}

async function addOrphan(db: Db, c: Case) {
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: c.orphan.title,
      original_title: c.orphan.title,
      year: c.orphan.year,
      seasons: JSON.stringify([
        { season: 1, episodeCount: c.orphan.episodes, airYear: c.orphan.year },
      ]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orphanDouban = await addDouban(db, orphan.id, c.orphan.douban, c.orphan.episodes, {
    title: c.orphan.title,
    season: 1,
    episodeStart: 1,
    episodeEnd: null,
    baseline: "douban",
  });
  return { orphanId: orphan.id, orphanDouban };
}

async function seed(db: Db, c: Case) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: c.parent.title,
      original_title: c.parent.title,
      year: c.parent.year,
      seasons: JSON.stringify(c.parent.seasons),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "tmdb",
      native_id: c.parent.tmdb,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
  const parentDouban = new Map<string, string>();
  for (const d of c.parent.douban)
    parentDouban.set(
      d.douban,
      await addDouban(db, parent.id, d.douban, d.episodeCount, { ...d, baseline: "tmdb" }),
    );
  const { orphanId, orphanDouban } = await addOrphan(db, c);
  return { parentId: parent.id, orphanId, orphanDouban, parentDouban };
}

const merge = (
  db: Db,
  c: Case,
  orphanId: string,
  parentId: string,
  episodes: SeasonEpisodeAirDates | null = null,
) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: orphanId,
    mediaIdB: parentId,
    actorUserId: null,
    reason: "test_312",
    targetTmdbSeasons: { nativeId: c.parent.tmdb, seasons: c.parent.seasons },
    ...(episodes ? { targetSeasonEpisodes: { nativeId: c.parent.tmdb, ...episodes } } : {}),
  });

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end", "target_episode_start", "baseline"])
    .where("association_id", "=", associationId)
    .orderBy("episode_start")
    .execute();
}
async function mergedInto(db: Db, mediaId: string) {
  const row = await db
    .selectFrom("media")
    .select("merged_into_media_id")
    .where("id", "=", mediaId)
    .executeTakeFirstOrThrow();
  return row.merged_into_media_id;
}
const seg = (season: number, start: number, end: number | null) => ({
  season,
  episode_start: start,
  episode_end: end,
  target_episode_start: 1,
  baseline: "tmdb",
});

/** The pure placement over a case's parent, as the merge check sees it. */
function placeGap(
  c: Case,
  orphan: Partial<Case["orphan"]> = {},
  douban = c.parent.douban,
  episodes: SeasonEpisodeAirDates | null = null,
) {
  const o = { ...c.orphan, ...orphan };
  return placeCatalogEntryInEpisodeGap(
    {
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: o.episodes, airYear: o.year }],
      title: o.title,
    },
    {
      baseline: "tmdb",
      seasons: c.parent.seasons,
      associations: douban.map((d) => ({
        id: d.douban,
        namespace: "douban" as const,
        episodeCount: d.episodeCount,
        title: d.title ?? null,
        segments: [
          {
            season: d.season,
            episodeStart: d.episodeStart,
            episodeEnd: d.episodeEnd,
            targetEpisodeStart: 1,
            baseline: "tmdb" as const,
            nonLinear: d.nonLinear ?? false,
            needsReview: false,
          },
        ],
      })),
    },
    episodes,
  );
}

describe("later-season entries placed in the gap of one long TMDB season (#312)", () => {
  test("the one gap of the entry's count, after the seasons its title says come before it", () => {
    expect(placeGap(SHIXIONG)).toEqual({ ok: true, season: 1, firstEpisode: 14 });
    // The parent's open-ended 第一季 stops at its own 15 集 first.
    expect(placeGap(ICE_WALL)).toEqual({ ok: true, season: 1, firstEpisode: 16 });
    // One episode more at the season's end, as TMDB counts a trailing special (#291).
    expect(placeGap(ICE_WALL, { episodes: 12 })).toEqual({ ok: true, season: 1, firstEpisode: 16 });

    // No gap of the entry's count: a different count, or one episode more inside the season.
    expect(placeGap(SHIXIONG, { episodes: 25 })).toMatchObject({
      ok: false,
      reason: "no_unique_episode_gap",
      details: { gaps: [{ start: 14, end: 39 }] },
    });
    // A shorter entry in the season's last gap waits on TMDB's air dates (#318).
    expect(placeGap(ICE_WALL, { episodes: 11 })).toMatchObject({
      ok: false,
      reason: "episode_gap_unverified",
    });
    // Two gaps of its count can't be told apart.
    expect(
      placeGap(SHIXIONG, {}, [
        SHIXIONG.parent.douban[0]!,
        SHIXIONG.parent.douban[1]!,
        { ...SHIXIONG.parent.douban[2]!, episodeStart: 118, episodeEnd: 169 },
      ]),
    ).toMatchObject({ ok: false, reason: "no_unique_episode_gap" });
    // 第三季 is not the gap right after 第一季.
    expect(placeGap(SHIXIONG, { title: "师兄啊师兄 第三季" })).toMatchObject({
      ok: false,
      reason: "episode_gap_order_mismatch",
    });
    // An open end without the entry's own count says nothing of where it stops.
    expect(
      placeGap(ICE_WALL, {}, [{ ...ICE_WALL.parent.douban[0]!, episodeCount: null }]),
    ).toMatchObject({ ok: false, reason: "unknown_catalog_entry_positions" });

    // Not the rule's case: a title naming no later season, another year, a season TMDB lists, or a
    // season with nothing mapped on it yet.
    expect(placeGap(SHIXIONG, { title: "师兄啊师兄" })).toBeNull();
    expect(placeGap(SHIXIONG, { title: "师兄啊师兄 第一季" })).toBeNull();
    expect(placeGap(SHIXIONG, { year: 2025 })).toBeNull();
    expect(placeGap(BLACK_CLOVER)).toBeNull();
    expect(placeGap(ICE_WALL, {}, [])).toBeNull();
  });

  test("师兄啊师兄 第二季 merges onto S1 E14–39, between 第一季 and 年番1", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, SHIXIONG);
    expect(await merge(db, SHIXIONG, orphanId, parentId)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 14, 39)]);
    for (const d of SHIXIONG.parent.douban)
      expect(await segmentsOf(db, parentDouban.get(d.douban)!)).toEqual([
        seg(1, d.episodeStart, d.episodeEnd),
      ]);
  });

  test("冰之城墙 第2季 merges onto S1 E16–28; the parent's 第一季 stops at its own 15 集", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, ICE_WALL);
    expect(await merge(db, ICE_WALL, orphanId, parentId)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 16, 28)]);
    expect(await segmentsOf(db, parentDouban.get("37220900")!)).toEqual([seg(1, 1, 15)]);
  });

  test("an entry one episode short of the season's last gap stops before the extra episode", async () => {
    const db = await freshDb();
    const c = { ...ICE_WALL, orphan: { ...ICE_WALL.orphan, episodes: 12 } };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({ merged: true });
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 16, 27)]);
  });

  test.each([
    ["the parent's 第一季 without its own count", ICE_WALL, { episodeCount: null }, {}],
    ["a count no gap fits", ICE_WALL, {}, { episodes: 11 }],
    ["a same-name show of another year", ICE_WALL, {}, { year: 2024 }],
  ] as const)("冰之城墙 第2季 stays apart with %s", async (_, base, parentEntry, orphan) => {
    const db = await freshDb();
    const c: Case = {
      parent: { ...base.parent, douban: [{ ...base.parent.douban[0]!, ...parentEntry }] },
      orphan: { ...base.orphan, ...orphan },
    };
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, parentDouban.get("37220900")!)).toEqual([seg(1, 1, null)]);
  });

  test("黑色五叶草 第二季 stays apart: 24 集 against TMDB S2's 26 is no rule's count", async () => {
    expect(
      namedSeasonCountMismatch(
        {
          baseline: "douban",
          seasons: [{ season: 1, episodeCount: 24, airYear: 2026 }],
          title: BLACK_CLOVER.orphan.title,
        },
        { baseline: "tmdb", seasons: BLACK_CLOVER.parent.seasons },
      ),
    ).toEqual({ titleSeason: 2, entryEpisodes: 24, entryAirYear: 2026, seasonEpisodes: 26 });

    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seed(db, BLACK_CLOVER);
    expect(await merge(db, BLACK_CLOVER, orphanId, parentId)).toMatchObject({
      merged: false,
      blockReason: "named_season_count_mismatch",
      details: { namespace: "douban", titleSeason: 2, entryEpisodes: 24, seasonEpisodes: 26 },
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });

  test("黑色五叶草 第二季 with TMDB S2's count merges onto S2 as before", async () => {
    const db = await freshDb();
    const c = { ...BLACK_CLOVER, orphan: { ...BLACK_CLOVER.orphan, episodes: 26 } };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({ merged: true });
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(2, 1, null)]);
  });

  test("convergence retries the open alert of 师兄啊师兄 第二季 and merges it", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seed(db, SHIXIONG);
    const alert = await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphanId,
        status: "open" as const,
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: SHIXIONG.parent.tmdb,
          otherMediaId: parentId,
          matchedBy: { identityChain: "title" },
          autoMergeBlockedReason: "conflicting_catalog_association:douban",
          autoMergeCheckedAt: "2026-12-05T02:05:00.000Z",
          autoMergeAttempts: 1,
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    const gateway: TmdbGateway = {
      findByImdbId: unexpected,
      async fetchMediaSnapshotAndExternalIds() {
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: SHIXIONG.parent.title,
            originalTitle: SHIXIONG.parent.title,
            year: SHIXIONG.parent.year,
            seasons: SHIXIONG.parent.seasons,
          },
          externalIds: { tmdb: SHIXIONG.parent.tmdb, imdb: null, tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-06T02:05:00Z"),
      tmdbGateway: gateway,
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 14, 39)]);
    const row = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });
});

// #318: 517367ed holds tv:130330, where TMDB numbers the three parts of 8 on in S1 (24 集). Only
// its 第一季 (8 集) is mapped, S1 E1–open; 第三季 is not in the library yet.
const LIGHT_THE_NIGHT: Case = {
  parent: {
    title: "华灯初上",
    year: 2021,
    tmdb: "tv:130330",
    seasons: [{ season: 1, episodeCount: 24, airYear: 2021 }],
    douban: [{ douban: "34607516", episodeCount: 8, season: 1, episodeStart: 1, episodeEnd: null }],
  },
  orphan: { title: "华灯初上 第二季", year: 2021, douban: "35550794", episodes: 8 },
};
/** TMDB S1 of tv:130330: three batches, each released at once. */
const lightTheNightEpisodes = (dates: Partial<Record<number, string | null>> = {}) => ({
  season: 1,
  episodes: Array.from({ length: 24 }, (_, i) => {
    const episode = i + 1;
    const batch = episode <= 8 ? "2021-11-27" : episode <= 16 ? "2021-12-30" : "2022-03-18";
    return { episode, airDate: episode in dates ? (dates[episode] ?? null) : batch };
  }),
});

function tmdbGatewayFor(c: Case, episodes: SeasonEpisodeAirDates | null): TmdbGateway {
  const unexpected = () => {
    throw new Error("unexpected TMDB call");
  };
  return {
    findByImdbId: unexpected,
    async fetchMediaSnapshotAndExternalIds() {
      return {
        type: "tv",
        snapshot: {
          type: "tv",
          title: c.parent.title,
          originalTitle: c.parent.title,
          year: c.parent.year,
          seasons: c.parent.seasons,
        },
        externalIds: { tmdb: c.parent.tmdb, imdb: null, tvdb: null, trakt: null },
      };
    },
    fetchChanges: unexpected,
    search: unexpected,
    searchTrakt: unexpected,
    lookupTrakt: unexpected,
    async fetchSeasonEpisodes(tmdbId, season) {
      expect(`tv:${tmdbId}`).toBe(c.parent.tmdb);
      return episodes && episodes.season === season
        ? episodes.episodes.map((e) => ({ ...e, title: null }))
        : null;
    },
    fetchEpisodeImdbId: unexpected,
  };
}

async function openConflictAlert(db: Db, c: Case, orphanId: string, parentId: string) {
  return db
    .insertInto("review_alerts")
    .values({
      alert_type: "agent_external_id_conflict",
      media_id: orphanId,
      status: "open" as const,
      details: JSON.stringify({
        namespace: "tmdb",
        nativeId: c.parent.tmdb,
        otherMediaId: parentId,
        matchedBy: { identityChain: "title" },
        autoMergeBlockedReason: "no_unique_episode_gap",
        autoMergeCheckedAt: "2026-12-05T14:10:33.000Z",
        autoMergeAttempts: 1,
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

describe("a later season placed at the start of the season's longer last gap (#318)", () => {
  test("only with TMDB's air dates showing it starts a batch of its own", () => {
    const dated = lightTheNightEpisodes();
    expect(placeGap(LIGHT_THE_NIGHT, {}, undefined, dated)).toEqual({
      ok: true,
      season: 1,
      firstEpisode: 9,
    });
    // Without the dates it waits for the caller to fetch them.
    expect(placeGap(LIGHT_THE_NIGHT)).toMatchObject({
      ok: false,
      reason: "episode_gap_unverified",
      details: { gap: { start: 9, end: 24 } },
    });
    // Unscheduled later episodes say nothing against it.
    expect(
      placeGap(LIGHT_THE_NIGHT, {}, undefined, lightTheNightEpisodes({ 17: null, 18: null })),
    ).toMatchObject({ ok: true, firstEpisode: 9 });

    // Dates that don't line up: no break before E9, E17 in the same batch as E16, another year,
    // or no date for E9.
    for (const dates of [
      { 9: "2021-12-04" },
      { 17: "2022-01-06" },
      { 9: "2022-01-06" },
      { 9: null },
    ])
      expect(placeGap(LIGHT_THE_NIGHT, {}, undefined, lightTheNightEpisodes(dates))).toMatchObject({
        ok: false,
        reason: "episode_gap_air_dates_mismatch",
      });
    // Dates of another season don't count.
    expect(placeGap(LIGHT_THE_NIGHT, {}, undefined, { ...dated, season: 2 })).toMatchObject({
      ok: false,
      reason: "episode_gap_unverified",
    });

    // Still refused: 第三季 has only 第一季 before the gap, an entry longer than the gap, more
    // than one gap, or a gap between two entries that the entry doesn't fill.
    expect(placeGap(LIGHT_THE_NIGHT, { title: "华灯初上 第三季" }, undefined, dated)).toMatchObject(
      {
        ok: false,
        reason: "episode_gap_order_mismatch",
      },
    );
    expect(placeGap(LIGHT_THE_NIGHT, { episodes: 17 }, undefined, dated)).toMatchObject({
      ok: false,
      reason: "no_unique_episode_gap",
    });
    const first = LIGHT_THE_NIGHT.parent.douban[0]!;
    for (const later of [
      { episodeCount: 3, episodeStart: 12, episodeEnd: 14 },
      { episodeCount: 6, episodeStart: 19, episodeEnd: 24 },
    ])
      expect(
        placeGap(LIGHT_THE_NIGHT, {}, [first, { ...first, douban: "x", ...later }], dated),
      ).toMatchObject({ ok: false, reason: "no_unique_episode_gap" });
  });

  test("the merge check alone refuses without TMDB's air dates", async () => {
    const db = await freshDb();
    const { parentId, orphanId, parentDouban } = await seed(db, LIGHT_THE_NIGHT);
    expect(await merge(db, LIGHT_THE_NIGHT, orphanId, parentId)).toMatchObject({
      merged: false,
      blockReason: "episode_gap_unverified",
      details: { season: 1, gap: { start: 9, end: 24 } },
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, parentDouban.get("34607516")!)).toEqual([seg(1, 1, null)]);
  });

  test("convergence fetches the season's air dates and merges 华灯初上 第二季 onto S1 E9–16", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, LIGHT_THE_NIGHT);
    const alert = await openConflictAlert(db, LIGHT_THE_NIGHT, orphanId, parentId);
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-06T14:10:33Z"),
      tmdbGateway: tmdbGatewayFor(LIGHT_THE_NIGHT, lightTheNightEpisodes()),
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 9, 16)]);
    // The parent's open-ended 第一季 stops at its own 8 集.
    expect(await segmentsOf(db, parentDouban.get("34607516")!)).toEqual([seg(1, 1, 8)]);
    const row = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });

  test("convergence leaves 华灯初上 第二季 apart when TMDB's air dates don't line up", async () => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, LIGHT_THE_NIGHT);
    const alert = await openConflictAlert(db, LIGHT_THE_NIGHT, orphanId, parentId);
    // E9–24 weekly right after E8: no batch starts at E9.
    const weekly = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [
        i + 9,
        new Date(Date.UTC(2021, 11, 4 + 7 * i)).toISOString().slice(0, 10),
      ]),
    );
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-06T14:10:33Z"),
      tmdbGateway: tmdbGatewayFor(LIGHT_THE_NIGHT, lightTheNightEpisodes(weekly)),
    });
    expect(result.mergedPairs).toEqual([]);
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
    expect(await segmentsOf(db, parentDouban.get("34607516")!)).toEqual([seg(1, 1, null)]);
    const row = await db
      .selectFrom("review_alerts")
      .select(["status", "details"])
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("open");
    expect(row.details).toMatchObject({
      lastAutoMergeBlockedReason: "episode_gap_air_dates_mismatch",
    });
  });
});

// #395: Douban splits 京剧猫's first season in two; TMDB tv:89104 numbers both on in S1 (60 集):
// E1 2015-12-18 … E20 2016-04-29 are 「京剧猫（上）」, E21 2016-05-06 … E60 2017-02-03
// 「京剧猫（下）」. The parent b797396e already maps 「京剧猫（上）」 on S1 E1–20.
const BEIJING_OPERA_CAT: Case = {
  parent: {
    title: "京剧猫",
    year: 2015,
    tmdb: "tv:89104",
    seasons: [
      { season: 1, episodeCount: 60, airYear: 2015 },
      { season: 2, episodeCount: 52, airYear: 2018 },
    ],
    douban: [
      {
        douban: "26345138",
        title: "京剧猫（上）",
        episodeCount: 20,
        season: 1,
        episodeStart: 1,
        episodeEnd: 20,
      },
    ],
  },
  orphan: { title: "京剧猫（下）", year: 2016, douban: "26870064", episodes: 40 },
};
/** TMDB S1 of tv:89104: weekly from 2015-12-18; E21 2016-05-06, E60 2017-02-03. */
const operaCatEpisodes = (dates: Partial<Record<number, string | null>> = {}) => ({
  season: 1,
  episodes: Array.from({ length: 60 }, (_, i) => {
    const episode = i + 1;
    const day =
      episode <= 20 ? Date.UTC(2015, 11, 18 + 7 * i) : Date.UTC(2016, 4, 6 + 7 * (episode - 21));
    const airDate = episode === 60 ? "2017-02-03" : new Date(day).toISOString().slice(0, 10);
    return { episode, airDate: episode in dates ? (dates[episode] ?? null) : airDate };
  }),
});

describe("the second part of a season Douban splits in two, after the first (#395)", () => {
  test("goes in the gap right after the first part, as TMDB's air dates confirm", () => {
    const c = BEIJING_OPERA_CAT;
    const dated = operaCatEpisodes();
    expect(dated.episodes[20]).toEqual({ episode: 21, airDate: "2016-05-06" });
    expect(placeGap(c, {}, undefined, dated)).toEqual({ ok: true, season: 1, firstEpisode: 21 });
    // 上部/下部 and 上篇/下篇 name the parts too.
    const firstAs = (title: string) => [{ ...c.parent.douban[0]!, title }];
    expect(placeGap(c, { title: "京剧猫 下部" }, firstAs("京剧猫 上部"), dated)).toMatchObject({
      ok: true,
      firstEpisode: 21,
    });
    expect(placeGap(c, { title: "京剧猫下篇" }, firstAs("京剧猫上篇"), dated)).toMatchObject({
      ok: true,
      firstEpisode: 21,
    });
    // One episode more at the season's end (#291).
    expect(placeGap(c, { episodes: 39 }, undefined, dated)).toMatchObject({
      ok: true,
      firstEpisode: 21,
    });
    // A season that began the year before waits on the dates; one of the entry's year doesn't.
    expect(placeGap(c)).toMatchObject({
      ok: false,
      reason: "episode_gap_unverified",
      details: { season: 1, gap: { start: 21, end: 60 } },
    });
    expect(placeGap(c, { year: 2015 })).toEqual({ ok: true, season: 1, firstEpisode: 21 });
  });

  test("stays apart without the first part, or when the gap or the dates disagree", () => {
    const c = BEIJING_OPERA_CAT;
    const dated = operaCatEpisodes();
    // No first part in the library, a first part of another title, or one without a title.
    expect(placeGap(c, {}, [], dated)).toBeNull();
    const first = c.parent.douban[0]!;
    expect(placeGap(c, {}, [{ ...first, title: "京剧猫外传（上）" }], dated)).toBeNull();
    expect(placeGap(c, {}, [{ ...first, title: undefined }], dated)).toBeNull();
    // A gap of another length: the entry's count, or the first part's end, disagrees.
    const cases: Array<[Partial<Case["orphan"]>, ParentEntry[]]> = [
      [{ episodes: 38 }, c.parent.douban],
      [{ episodes: 41 }, c.parent.douban],
      [{}, [{ ...first, episodeEnd: 22, episodeCount: 22 }]],
    ];
    for (const [orphan, douban] of cases)
      expect(placeGap(c, orphan, douban, dated)).toMatchObject({
        ok: false,
        reason: "part_episode_gap_mismatch",
      });
    // Another entry already in the gap.
    expect(
      placeGap(
        c,
        {},
        [
          first,
          {
            ...first,
            douban: "x",
            title: "京剧猫 特别篇",
            episodeStart: 41,
            episodeEnd: 45,
            episodeCount: 5,
          },
        ],
        dated,
      ),
    ).toMatchObject({
      ok: false,
      reason: "part_episode_gap_mismatch",
      details: { gap: { start: 21, end: 40 } },
    });
    // The gap's first episode aired in another year, or TMDB doesn't date it.
    for (const dates of [{ 21: "2017-01-06" }, { 21: null }])
      expect(placeGap(c, {}, undefined, operaCatEpisodes(dates))).toMatchObject({
        ok: false,
        reason: "episode_gap_air_dates_mismatch",
      });
    // An entry older than the season.
    expect(placeGap(c, { year: 2014 }, undefined, dated)).toMatchObject({
      ok: false,
      reason: "part_air_year_mismatch",
    });
    // The first part's own entry isn't a second part's anchor: 「（上）」 places as before.
    expect(placeGap(c, { title: "京剧猫（上）", episodes: 20, year: 2015 }, [])).toBeNull();
  });

  test("京剧猫（下） merges onto S1 E21–60 beside 京剧猫（上）", async () => {
    const db = await freshDb();
    const c = BEIJING_OPERA_CAT;
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, c);
    // Without TMDB's dates the check waits on them.
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({
      merged: false,
      blockReason: "episode_gap_unverified",
    });
    expect(await merge(db, c, orphanId, parentId, operaCatEpisodes())).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 21, 60)]);
    expect(await segmentsOf(db, parentDouban.get("26345138")!)).toEqual([seg(1, 1, 20)]);
  });

  test("京剧猫（下） goes after 京剧猫（上） even when another season matches its year and count", async () => {
    // Illustrative: a 2016 season of 40 episodes would take the entry by year and count alone.
    const db = await freshDb();
    const c: Case = {
      ...BEIJING_OPERA_CAT,
      parent: {
        ...BEIJING_OPERA_CAT.parent,
        seasons: [
          { season: 1, episodeCount: 60, airYear: 2015 },
          { season: 2, episodeCount: 40, airYear: 2016 },
        ],
      },
    };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId, operaCatEpisodes())).toMatchObject({
      merged: true,
    });
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 21, 60)]);
  });

  test("京剧猫（下） waits on the anchored gap even where its own coordinates don't conflict", async () => {
    // Illustrative: 京剧猫（上） on S2 E1–20, so the entry's own S1 E1–40 overlaps nothing.
    const db = await freshDb();
    const c: Case = {
      ...BEIJING_OPERA_CAT,
      parent: {
        ...BEIJING_OPERA_CAT.parent,
        seasons: [
          { season: 1, episodeCount: 10, airYear: 2013 },
          { season: 2, episodeCount: 60, airYear: 2015 },
        ],
        douban: [{ ...BEIJING_OPERA_CAT.parent.douban[0]!, season: 2 }],
      },
    };
    const { parentId, orphanId } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({
      merged: false,
      blockReason: "episode_gap_unverified",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });

  test("京剧猫（下） stays apart when the parent holds no 京剧猫（上）", async () => {
    const db = await freshDb();
    const c: Case = {
      ...BEIJING_OPERA_CAT,
      parent: {
        ...BEIJING_OPERA_CAT.parent,
        douban: [{ ...BEIJING_OPERA_CAT.parent.douban[0]!, title: undefined }],
      },
    };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId, operaCatEpisodes())).toMatchObject({
      merged: false,
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });
});

// #409: production state of 京剧猫 (tv:89104): 「京剧猫（上）」 is mapped non-linear on S1 E1–20,
// and the parent's other Douban entries map S2–S4 whole.
const OPERA_CAT_NON_LINEAR: Case = {
  ...BEIJING_OPERA_CAT,
  parent: {
    ...BEIJING_OPERA_CAT.parent,
    seasons: [
      { season: 0, episodeCount: 1, airYear: 2015 },
      { season: 1, episodeCount: 60, airYear: 2015 },
      { season: 2, episodeCount: 52, airYear: 2017 },
      { season: 3, episodeCount: 52, airYear: 2018 },
      { season: 4, episodeCount: 70, airYear: 2020 },
    ],
    douban: [
      { ...BEIJING_OPERA_CAT.parent.douban[0]!, nonLinear: true },
      { douban: "27080245", episodeCount: 52, season: 2, episodeStart: 1, episodeEnd: 52 },
      { douban: "30227708", episodeCount: 52, season: 3, episodeStart: 1, episodeEnd: 52 },
      { douban: "34894372", episodeCount: 70, season: 4, episodeStart: 1, episodeEnd: 70 },
    ],
  },
};

describe("a second part after a first part mapped non-linear (#409)", () => {
  test("the first part's explicit end still bounds the gap; an open end doesn't", () => {
    const c = OPERA_CAT_NON_LINEAR;
    const dated = operaCatEpisodes();
    expect(placeGap(c, {}, undefined, dated)).toEqual({ ok: true, season: 1, firstEpisode: 21 });
    const [first, ...rest] = c.parent.douban;
    expect(placeGap(c, {}, [{ ...first!, episodeEnd: null }, ...rest], dated)).toMatchObject({
      ok: false,
      reason: "unknown_catalog_entry_positions",
    });
  });

  test("convergence retries the alert and merges 京剧猫（下） onto S1 E21–60", async () => {
    const db = await freshDb();
    const c = OPERA_CAT_NON_LINEAR;
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, c);
    const alert = await openConflictAlert(db, c, orphanId, parentId);
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-11T14:10:33Z"),
      tmdbGateway: tmdbGatewayFor(c, operaCatEpisodes()),
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, 21, 60)]);
    // 京剧猫（上） keeps its range, still non-linear.
    const first = parentDouban.get("26345138")!;
    expect(await segmentsOf(db, first)).toEqual([seg(1, 1, 20)]);
    const flags = await db
      .selectFrom("segments")
      .select("non_linear")
      .where("association_id", "=", first)
      .execute();
    expect(flags).toEqual([{ non_linear: true }]);
    for (const [douban, season, end] of [
      ["27080245", 2, 52],
      ["30227708", 3, 52],
      ["34894372", 4, 70],
    ] as const)
      expect(await segmentsOf(db, parentDouban.get(douban)!)).toEqual([seg(season, 1, end)]);
    const row = await db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });

  test("京剧猫（下） stays apart when the non-linear 京剧猫（上） has an open end", async () => {
    const db = await freshDb();
    const [first, ...rest] = OPERA_CAT_NON_LINEAR.parent.douban;
    const c: Case = {
      ...OPERA_CAT_NON_LINEAR,
      parent: {
        ...OPERA_CAT_NON_LINEAR.parent,
        douban: [{ ...first!, episodeEnd: null }, ...rest],
      },
    };
    const { parentId, orphanId } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId, operaCatEpisodes())).toMatchObject({
      merged: false,
      blockReason: "unknown_catalog_entry_positions",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});

// #394: per-season Douban entries listing 0 集 while their season airs; each parent holds the
// series' TMDB ID, its own seasons TMDB's.
const SYNTHESIZED_WORLD: Case = {
  parent: {
    title: "我合成了全世界",
    year: 2025,
    tmdb: "tv:337644",
    seasons: [
      { season: 1, episodeCount: 300, airYear: 2025 },
      { season: 2, episodeCount: 320, airYear: 2026 },
      { season: 3, episodeCount: 351, airYear: 2026 },
    ],
    douban: [
      { douban: "38000001", episodeCount: 300, season: 1, episodeStart: 1, episodeEnd: null },
    ],
  },
  orphan: { title: "我合成了全世界第3季", year: 2026, douban: "39034329", episodes: 0 },
};
const COMEDY_NIGHT: Case = {
  parent: {
    title: "喜人奇妙夜",
    year: 2024,
    tmdb: "tv:257161",
    seasons: [
      { season: 1, episodeCount: 12, airYear: 2024 },
      { season: 2, episodeCount: 12, airYear: 2025 },
      { season: 3, episodeCount: 10, airYear: 2026 },
    ],
    douban: [],
  },
  orphan: { title: "喜人奇妙夜3", year: 2026, douban: "38645712", episodes: 0 },
};

describe("an entry of unknown episode count merges onto the season its title names (#394)", () => {
  test.each([
    ["我合成了全世界第3季", SYNTHESIZED_WORLD],
    ["喜人奇妙夜3", COMEDY_NIGHT],
  ] as const)("%s merges onto S3", async (_, c) => {
    const db = await freshDb();
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({
      merged: true,
      sourceMediaId: orphanId,
      targetMediaId: parentId,
    });
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(3, 1, null)]);
  });

  test.each([
    ["a title naming no season", { title: "我合成了全世界" }],
    ["another year", { year: 2027 }],
  ] as const)("stays apart with %s", async (_, orphan) => {
    const db = await freshDb();
    const c = { ...SYNTHESIZED_WORLD, orphan: { ...SYNTHESIZED_WORLD.orphan, ...orphan } };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });
});

// #639: production state on 2026-12-31. TMDB numbers 完美世界 on in S1 of tv:124003, weekly and
// without a break between its Douban seasons. 第二季 and 第六季 are the two gaps of 52 left. The
// parent's later entries hold neither a title nor a count.
const heldPart = (douban: string, episodeStart: number, episodeEnd: number): ParentEntry => ({
  douban,
  episodeCount: null,
  season: 1,
  episodeStart,
  episodeEnd,
});
const PERFECT_WORLD: Case = {
  parent: {
    title: "完美世界",
    year: 2021,
    tmdb: "tv:124003",
    seasons: [{ season: 1, episodeCount: 338, airYear: 2021 }],
    douban: [
      { ...heldPart("35312003", 1, 26), episodeCount: 26, title: "完美世界 第一季" },
      heldPart("36318455", 79, 130),
      heldPart("36589504", 131, 182),
      heldPart("37046586", 183, 234),
      heldPart("38454423", 287, 338),
    ],
  },
  orphan: { title: "完美世界 第六季", year: 2025, douban: "37516275", episodes: 52 },
};
const SEASON_2 = { title: "完美世界 第二季", year: 2021, douban: "36097599", episodes: 52 };
const PERFECT_WORLD_2: Case = { ...PERFECT_WORLD, orphan: SEASON_2 };
/** TMDB S1 of tv:124003 around the parts' first episodes; weekly in between. */
const perfectWorldEpisodes = (dates: Partial<Record<number, string | null>> = {}) => ({
  season: 1,
  episodes: Array.from({ length: 338 }, (_, i) => {
    const episode = i + 1;
    const [from, day] = (
      [
        [287, "2026-09-24"],
        [235, "2025-10-09"],
        [183, "2024-10-10"],
        [131, "2023-10-13"],
        [27, "2021-10-15"],
        [1, "2021-04-16"],
      ] as const
    ).find(([start]) => episode >= start)!;
    const airDate = new Date(Date.parse(day) + (episode - from) * 7 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    return { episode, airDate: episode in dates ? (dates[episode] ?? null) : airDate };
  }),
});

describe("a later season in one of several gaps, or of a later year than its season (#639)", () => {
  type Held = ParentEntry & { status?: "confirmed" | "seed_unconfirmed"; needsReview?: boolean };
  const place = (
    over: {
      orphan?: Partial<Case["orphan"]> & { originalTitle?: string };
      held?: Held[];
      episodes?: SeasonEpisodeAirDates | null;
      seasons?: Season[];
      matched?: boolean;
      premiereDate?: string;
    } = {},
  ) => {
    const o = { originalTitle: null, ...PERFECT_WORLD.orphan, ...over.orphan };
    return placeCatalogEntryInEpisodeGap(
      {
        baseline: "douban",
        seasons: [{ season: 1, episodeCount: o.episodes, airYear: o.year }],
        title: o.title,
        originalTitle: o.originalTitle,
        matchedSeriesId: over.matched ?? true,
      },
      {
        baseline: "tmdb",
        seasons: over.seasons ?? PERFECT_WORLD.parent.seasons,
        associations: (over.held ?? PERFECT_WORLD.parent.douban).map((d: Held) => ({
          id: d.douban,
          namespace: "douban" as const,
          episodeCount: d.episodeCount,
          title: d.title ?? null,
          status: d.status ?? ("confirmed" as const),
          needsReview: d.needsReview ?? false,
          segments: [
            {
              season: d.season,
              episodeStart: d.episodeStart,
              episodeEnd: d.episodeEnd,
              targetEpisodeStart: 1,
              baseline: "tmdb" as const,
              nonLinear: false,
              needsReview: false,
            },
          ],
        })),
      },
      over.episodes === undefined ? perfectWorldEpisodes() : over.episodes,
      over.premiereDate
        ? { season: 1, firstEpisode: 234, premiereDate: over.premiereDate, airDate: "2025-10-02" }
        : null,
    );
  };
  const refused = (reason: string) => ({ ok: false, reason });
  const held = PERFECT_WORLD.parent.douban;

  test("the title's number and TMDB's date of the gap's first episode pick the gap", () => {
    const sixth = { ok: true, season: 1, firstEpisode: 235, laterYear: true };
    const second = { ok: true, season: 1, firstEpisode: 27 };
    expect(place()).toEqual(sixth);
    expect(place({ orphan: SEASON_2 })).toEqual(second);
    // Whichever merges first, the other's gap is then the only one.
    expect(place({ held: [...held, heldPart("36097599", 27, 78)] })).toEqual(sixth);
    expect(place({ orphan: SEASON_2, held: [...held, heldPart("37516275", 235, 286)] })).toEqual(
      second,
    );
    // Douban's premiere is a week before TMDB's date, on the episode before the gap.
    expect(place({ premiereDate: "2025-10-03" })).toEqual(sixth);
  });

  test("the title's number must agree with the gap's place", () => {
    for (const [title, year] of [
      ["完美世界 第三季", 2022],
      ["完美世界 第五季", 2025],
      ["完美世界 第七季", 2025],
      ["完美世界 第八季", 2025],
    ] as const)
      expect(place({ orphan: { title, year } }), title).toMatchObject(
        refused("episode_gap_order_mismatch"),
      );
    // An earlier gap of another count holds an unknown number of seasons.
    expect(place({ held: held.filter((h) => h.douban !== "36318455") })).toMatchObject(
      refused("episode_gap_order_mismatch"),
    );
    // Its number adds up, but a hole of another count lies before the gap.
    expect(
      place({
        held: [{ ...held[0]!, episodeCount: 20, episodeEnd: 20 }, ...held.slice(1)],
      }),
    ).toMatchObject(refused("episode_gap_order_mismatch"));
    // Two entries on the same episodes are not two seasons.
    expect(
      place({
        orphan: { title: "完美世界 第三季", year: 2021 },
        held: [...held, heldPart("x", 1, 26)],
      }),
    ).toMatchObject(refused("episode_gap_order_mismatch"));
    expect(place({ orphan: { originalTitle: "Perfect World Season 5" } })).toMatchObject(
      refused("title_season_conflict"),
    );
  });

  test("TMDB must date the gap's first episode in the entry's year", () => {
    for (const orphan of [{}, SEASON_2]) {
      expect(place({ orphan, episodes: null })).toMatchObject(refused("episode_gap_unverified"));
      expect(place({ orphan, episodes: { ...perfectWorldEpisodes(), season: 2 } })).toMatchObject(
        refused("episode_gap_unverified"),
      );
      expect(
        place({ orphan, episodes: perfectWorldEpisodes({ 27: null, 235: null }) }),
      ).toMatchObject(refused("episode_gap_air_dates_mismatch"));
    }
    // A same-titled work of another year, the season's own among them.
    for (const year of [2021, 2024, 2026])
      expect(place({ orphan: { year } }), String(year)).toMatchObject(
        refused("episode_gap_air_dates_mismatch"),
      );
    expect(place({ orphan: { ...SEASON_2, year: 2022 } })).toMatchObject(
      refused("episode_gap_air_dates_mismatch"),
    );
    // An entry of the right year that premiered months from the gap's start.
    expect(place({ premiereDate: "2025-03-14" })).toMatchObject(
      refused("episode_gap_premiere_mismatch"),
    );
  });

  test("the count must fill a gap between confirmed entries, on a series matched by ID", () => {
    for (const episodes of [51, 53, 26, 104])
      expect(place({ orphan: { episodes } }), String(episodes)).toMatchObject(
        refused("no_unique_episode_gap"),
      );
    // A shorter last gap's dates prove no later year: 第八季 of 40 in a season grown to 390.
    expect(
      place({
        orphan: { title: "完美世界 第八季", year: 2027, episodes: 40 },
        held: [...held, heldPart("36097599", 27, 78), heldPart("37516275", 235, 286)],
        seasons: [{ season: 1, episodeCount: 390, airYear: 2021 }],
      }),
    ).toMatchObject(refused("no_unique_episode_gap"));
    for (const flag of [{ status: "seed_unconfirmed" as const }, { needsReview: true }])
      expect(place({ held: [{ ...held[0]!, ...flag }, ...held.slice(1)] })).toMatchObject(
        refused("unconfirmed_catalog_entry_positions"),
      );
    expect(place({ matched: false })).toBeNull();
    expect(place({ matched: false, orphan: SEASON_2 })).toMatchObject(
      refused("no_unique_episode_gap"),
    );
    // Not the show's only season, one of no known year, or one that began after the entry.
    const [s1] = PERFECT_WORLD.parent.seasons as [Season];
    for (const seasons of [
      [s1, { season: 2, episodeCount: 12, airYear: 2027 }],
      [{ season: 1, episodeCount: 338 } as Season],
      [{ ...s1, airYear: 2026 }],
    ])
      expect(place({ seasons })).toBeNull();
  });

  test.each([
    ["第六季", PERFECT_WORLD, PERFECT_WORLD_2],
    ["第二季", PERFECT_WORLD_2, PERFECT_WORLD],
  ] as const)("convergence merges 完美世界 %s first, then the other", async (_, c, other) => {
    const db = await freshDb();
    const start = (o: Case) => (o === PERFECT_WORLD ? 235 : 27);
    const { parentId, orphanId, orphanDouban, parentDouban } = await seed(db, c);
    // Exploration's merge check has no dates: it leaves the alert the sweep retries.
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_639",
        targetTmdbSeasons: { nativeId: c.parent.tmdb, seasons: c.parent.seasons },
        matchedExternalId: { namespace: "tmdb", nativeId: c.parent.tmdb },
      }),
    ).toMatchObject({ merged: false, blockReason: "episode_gap_unverified" });
    await openConflictAlert(db, c, orphanId, parentId);
    const sweep = () =>
      convergeDuplicateMedia(db, {
        now: new Date("2026-12-06T14:10:33Z"),
        tmdbGateway: tmdbGatewayFor(c, perfectWorldEpisodes()),
      });
    expect((await sweep()).mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphanId, targetMediaId: parentId }),
    ]);
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await segmentsOf(db, orphanDouban)).toEqual([seg(1, start(c), start(c) + 51)]);

    const rest = await addOrphan(db, other);
    await openConflictAlert(db, other, rest.orphanId, parentId);
    expect((await sweep()).mergedPairs).toHaveLength(1);
    expect(await segmentsOf(db, rest.orphanDouban)).toEqual([
      seg(1, start(other), start(other) + 51),
    ]);
    for (const d of c.parent.douban)
      expect(await segmentsOf(db, parentDouban.get(d.douban)!)).toEqual([
        seg(1, d.episodeStart, d.episodeEnd),
      ]);
  });

  test.each([
    ["TMDB dates E235 in another year", {}, { 235: "2024-10-09" }],
    ["TMDB doesn't date E235", {}, { 235: null }],
    ["the entry is of another year", { year: 2024 }, {}],
    ["its count fits no gap", { episodes: 40 }, {}],
    ["its number is another gap's", { title: "完美世界 第五季" }, {}],
    ["it is another show", { title: "完美时代 第六季" }, {}],
  ] as const)("完美世界 第六季 stays apart when %s", async (_, orphan, dates) => {
    const db = await freshDb();
    const c: Case = { ...PERFECT_WORLD, orphan: { ...PERFECT_WORLD.orphan, ...orphan } };
    const { parentId, orphanId, orphanDouban } = await seed(db, c);
    await openConflictAlert(db, c, orphanId, parentId);
    const result = await convergeDuplicateMedia(db, {
      now: new Date("2026-12-06T14:10:33Z"),
      tmdbGateway: tmdbGatewayFor(c, perfectWorldEpisodes(dates)),
    });
    expect(result.mergedPairs).toEqual([]);
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await segmentsOf(db, orphanDouban)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });
});
