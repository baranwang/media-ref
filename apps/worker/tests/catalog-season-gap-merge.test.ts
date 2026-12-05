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
  const addDouban = async (
    mediaId: string,
    nativeId: string,
    episodeCount: number | null,
    segment: {
      season: number;
      episodeStart: number;
      episodeEnd: number | null;
      baseline: "tmdb" | "douban";
    },
  ) => {
    const row = await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "douban",
        native_id: nativeId,
        status: "confirmed",
        episode_count: episodeCount,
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
      })
      .execute();
    return row.id;
  };
  const parentDouban = new Map<string, string>();
  for (const d of c.parent.douban)
    parentDouban.set(
      d.douban,
      await addDouban(parent.id, d.douban, d.episodeCount, { ...d, baseline: "tmdb" }),
    );
  const orphanDouban = await addDouban(orphan.id, c.orphan.douban, c.orphan.episodes, {
    season: 1,
    episodeStart: 1,
    episodeEnd: null,
    baseline: "douban",
  });
  return { parentId: parent.id, orphanId: orphan.id, orphanDouban, parentDouban };
}

const merge = (db: Db, c: Case, orphanId: string, parentId: string) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: orphanId,
    mediaIdB: parentId,
    actorUserId: null,
    reason: "test_312",
    targetTmdbSeasons: { nativeId: c.parent.tmdb, seasons: c.parent.seasons },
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
