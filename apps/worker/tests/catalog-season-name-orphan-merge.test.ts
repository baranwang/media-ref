import {
  approveChangeRequest,
  createChangeRequest,
  createFakeOutboundClient,
  verifyAndAutoMergeDuplicateMedia,
  type TmdbGateway,
  type TmdbSeasonStructure,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// Orphaned Douban per-season media merging into the parent that holds the series' TMDB ID, with
// the season structure and season names TMDB lists (#433, #435, #436). Seasons and names are
// TMDB's as of 2026-12-13.
type Season = { season: number; episodeCount: number; airYear: number | null };
interface Side {
  title: string;
  originalTitle?: string;
  baseline: "tmdb" | "douban";
  year: number;
  seasons: Season[];
  /** Douban entries, each one segment from E1. */
  douban: Array<{
    id: string;
    season: number;
    episodeEnd: number | null;
    baseline: "tmdb" | "douban";
  }>;
}

const handles: TestDbHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

async function seed(parent: Side & { tmdb: string; holdsTmdb?: boolean }, orphan: Side) {
  const testDb = await createTestDb();
  handles.push(testDb);
  const db = testDb.writeDb;
  const insertMedia = async (side: Side, createdAt: string) =>
    (
      await db
        .insertInto("media")
        .values({
          type: "tv",
          baseline: side.baseline,
          title: side.title,
          original_title: side.originalTitle ?? side.title,
          year: side.year,
          seasons: JSON.stringify(side.seasons),
          created_at: new Date(createdAt),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  const parentId = await insertMedia(parent, "2026-11-01T00:00:00Z");
  const orphanId = await insertMedia(orphan, "2026-12-01T00:00:00Z");
  if (parent.holdsTmdb !== false)
    await db
      .insertInto("associations")
      .values({
        media_id: parentId,
        namespace: "tmdb",
        native_id: parent.tmdb,
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
  const ids = new Map<string, string>();
  for (const [mediaId, side] of [
    [parentId, parent],
    [orphanId, orphan],
  ] as const) {
    for (const d of side.douban) {
      const row = await db
        .insertInto("associations")
        .values({ media_id: mediaId, namespace: "douban", native_id: d.id, status: "confirmed" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: d.season,
          episode_start: 1,
          episode_end: d.episodeEnd,
          target_episode_start: 1,
          baseline: d.baseline,
        })
        .execute();
      ids.set(d.id, row.id);
    }
  }
  return { db, parentId, orphanId, ids };
}

// As the approval merges a catalog duplicate (#411): no extra titles, TMDB's structure only.
const merge = (db: Db, orphanId: string, parentId: string, structure: TmdbSeasonStructure) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: orphanId,
    mediaIdB: parentId,
    actorUserId: null,
    reason: "test_433_435_436",
    targetTmdbSeasons: structure,
  });

async function doubanSegments(db: Db, nativeId: string) {
  return db
    .selectFrom("associations")
    .innerJoin("segments", "segments.association_id", "associations.id")
    .select([
      "associations.media_id",
      "segments.season",
      "segments.episode_start",
      "segments.episode_end",
      "segments.baseline",
    ])
    .where("associations.namespace", "=", "douban")
    .where("associations.native_id", "=", nativeId)
    .where("associations.status", "!=", "delisted")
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

const orphanEntry = (
  title: string,
  year: number,
  episodes: number,
  douban: string,
  episodeEnd: number | null = episodes,
  originalTitle?: string,
): Side => ({
  title,
  ...(originalTitle ? { originalTitle } : {}),
  baseline: "douban",
  year,
  seasons: [{ season: 1, episodeCount: episodes, airYear: year }],
  douban: [{ id: douban, season: 1, episodeEnd, baseline: "douban" }],
});

describe("Douban seasons Douban names by TMDB's season name merge into the parent (#433)", () => {
  // tmdb:tv:103397 「守护解放西」: S7 「探案季」 and S8 「传承季」, both 2026, 10 episodes each.
  const GUARD_TMDB: Season[] = [
    { season: 0, episodeCount: 8, airYear: 2023 },
    ...[2019, 2020, 2022, 2023, 2024, 2025, 2026, 2026].map((airYear, i) => ({
      season: i + 1,
      episodeCount: 10,
      airYear,
    })),
  ];
  const GUARD: TmdbSeasonStructure = {
    nativeId: "tv:103397",
    seasons: GUARD_TMDB,
    seasonNames: {
      0: "特别篇",
      1: "第 1 季",
      2: "第 2 季",
      3: "第 3 季",
      4: "第 4 季",
      5: "第 5 季",
      6: "第 6 季",
      7: "探案季",
      8: "传承季",
    },
    titles: ["守护解放西", "守护解放西"],
  };
  const GUARD_PARENT = {
    title: "守护解放西",
    baseline: "tmdb" as const,
    year: 2019,
    seasons: GUARD_TMDB,
    tmdb: "tv:103397",
    douban: [{ id: "34880302", season: 1, episodeEnd: 10, baseline: "tmdb" as const }],
  };
  // tmdb:tv:205594 「快乐再出发」: S3 「山海季」 first aired 2025-01-09, 12 episodes.
  const HAPPY_TMDB: Season[] = [
    { season: 0, episodeCount: 39, airYear: 2022 },
    { season: 1, episodeCount: 7, airYear: 2022 },
    { season: 2, episodeCount: 12, airYear: 2022 },
    { season: 3, episodeCount: 12, airYear: 2025 },
  ];
  const HAPPY: TmdbSeasonStructure = {
    nativeId: "tv:205594",
    seasons: HAPPY_TMDB,
    seasonNames: { 0: "特别篇", 1: "第 1 季", 2: "第 2 季", 3: "山海季" },
    titles: ["快乐再出发", "快乐再出发"],
  };
  const HAPPY_PARENT = {
    title: "快乐再出发",
    baseline: "tmdb" as const,
    year: 2022,
    seasons: HAPPY_TMDB,
    tmdb: "tv:205594",
    douban: [{ id: "35951574", season: 1, episodeEnd: 7, baseline: "tmdb" as const }],
  };

  test("守护解放西·传承季 (豆瓣 38619356) merges onto S8: its title less 「·传承季」 is the parent's", async () => {
    const { db, parentId, orphanId } = await seed(
      GUARD_PARENT,
      orphanEntry("守护解放西·传承季", 2026, 10, "38619356"),
    );
    expect(await merge(db, orphanId, parentId, GUARD)).toMatchObject({
      merged: true,
      targetMediaId: parentId,
    });
    expect(await doubanSegments(db, "38619356")).toEqual([
      { media_id: parentId, season: 8, episode_start: 1, episode_end: 10, baseline: "tmdb" },
    ]);
  });

  test("快乐再出发·山海季 (豆瓣 36533898, 2024) merges onto S3 (2025) by name and count", async () => {
    const { db, parentId, orphanId } = await seed(
      HAPPY_PARENT,
      orphanEntry("快乐再出发·山海季", 2024, 12, "36533898"),
    );
    expect(await merge(db, orphanId, parentId, HAPPY)).toMatchObject({
      merged: true,
      targetMediaId: parentId,
    });
    expect(await doubanSegments(db, "36533898")).toEqual([
      { media_id: parentId, season: 3, episode_start: 1, episode_end: 12, baseline: "tmdb" },
    ]);
    expect(await doubanSegments(db, "35951574")).toEqual([
      { media_id: parentId, season: 1, episode_start: 1, episode_end: 7, baseline: "tmdb" },
    ]);
  });

  // The review agent's approval of 「豆瓣条目 → TMDB 第 N 季」 merges the orphan first (#411).
  async function approve(
    parent: Side & { tmdb: string },
    orphan: Side,
    structure: TmdbSeasonStructure,
    season: number,
  ) {
    const { db, parentId, orphanId } = await seed(parent, orphan);
    const now = new Date("2026-12-12T00:17:48Z");
    await db
      .insertInto("user")
      .values({
        id: "reviewer-433",
        name: "Reviewer",
        email: "reviewer-433@example.com",
        emailVerified: true,
        role: "reviewer",
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    const nativeId = orphan.douban[0]!.id;
    const cr = await createChangeRequest(db, {
      submitterUserId: "reviewer-433",
      targetExternalKey: `tmdb:${structure.nativeId}`,
      namespace: "douban",
      nativeId,
      segments: [{ season, episodeStart: 1, targetEpisodeStart: 1, baseline: "tmdb" }],
      initialStatus: "needs_review",
      now,
    });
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
            title: parent.title,
            originalTitle: parent.title,
            year: parent.year,
            seasons: [...structure.seasons],
          },
          externalIds: { tmdb: structure.nativeId, imdb: null, tvdb: null, trakt: null },
          ...(structure.seasonNames ? { seasonNames: structure.seasonNames } : {}),
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        throw new Error(`Unexpected outbound URL: ${request.url}`);
      },
    });
    const result = await approveChangeRequest(db, outbound, {
      changeRequestId: cr.id,
      reviewerUserId: "reviewer-433",
      tmdbGateway: gateway,
      now,
    });
    return { db, parentId, orphanId, nativeId, result };
  }

  test.each([
    [
      "守护解放西·传承季",
      GUARD_PARENT,
      orphanEntry("守护解放西·传承季", 2026, 10, "38619356"),
      GUARD,
      8,
    ],
    [
      "快乐再出发·山海季",
      HAPPY_PARENT,
      orphanEntry("快乐再出发·山海季", 2024, 12, "36533898"),
      HAPPY,
      3,
    ],
  ] as const)(
    "the approval of %s merges the orphan and approves the season",
    async (_, parent, orphan, structure, season) => {
      const { db, parentId, orphanId, nativeId, result } = await approve(
        parent,
        orphan,
        structure,
        season,
      );
      expect(result.changeRequest.status).toBe("approved");
      expect(result.mediaId).toBe(parentId);
      expect(await mergedInto(db, orphanId)).toBe(parentId);
      expect(await doubanSegments(db, nativeId)).toMatchObject([
        { media_id: parentId, season, episode_start: 1, baseline: "tmdb" },
      ]);
    },
  );

  test("an approval the merge refuses says why, beside the overlap", async () => {
    await expect(
      approve(
        GUARD_PARENT,
        orphanEntry("守护解放西·传承季 精华版", 2026, 10, "38619356"),
        GUARD,
        8,
      ),
    ).rejects.toMatchObject({ code: "SEGMENT_OVERLAP", mergeBlockReason: expect.any(String) });
  });

  test.each<[string, Side & { tmdb: string }, Side, TmdbSeasonStructure]>([
    [
      "a season name two years off",
      HAPPY_PARENT,
      orphanEntry("快乐再出发·山海季", 2023, 12, "36533898"),
      HAPPY,
    ],
    [
      "a season name a year off at another count",
      HAPPY_PARENT,
      orphanEntry("快乐再出发·山海季", 2024, 10, "36533898"),
      HAPPY,
    ],
    [
      "a title only partly the season's name",
      GUARD_PARENT,
      orphanEntry("守护解放西·传承季 精华版", 2026, 10, "38619356"),
      GUARD,
    ],
    [
      "two seasons of one name",
      GUARD_PARENT,
      orphanEntry("守护解放西·传承季", 2026, 10, "38619356"),
      { ...GUARD, seasonNames: { ...GUARD.seasonNames, 7: "传承季" } },
    ],
    [
      "a namesake of another show under that season's name",
      GUARD_PARENT,
      orphanEntry("巡逻现场·传承季", 2026, 10, "38619356"),
      GUARD,
    ],
  ])("%s stays apart", async (_, parent, orphan, structure) => {
    const { db, parentId, orphanId } = await seed(parent, orphan);
    expect(await merge(db, orphanId, parentId, structure)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await doubanSegments(db, orphan.douban[0]!.id)).toMatchObject([
      { media_id: orphanId, season: 1, baseline: "douban" },
    ]);
  });
});

describe("a parent that is itself a later season's Douban entry gives way to its siblings (#435)", () => {
  // tmdb:tv:109096 「密室大逃脱 大神版」. The parent is Douban's 「第八季」, 0 集 while it airs.
  const ESCAPE_TMDB: Season[] = [
    { season: 0, episodeCount: 109, airYear: 2021 },
    { season: 1, episodeCount: 13, airYear: 2019 },
    { season: 2, episodeCount: 13, airYear: 2020 },
    { season: 3, episodeCount: 14, airYear: 2021 },
    { season: 4, episodeCount: 15, airYear: 2022 },
    { season: 5, episodeCount: 16, airYear: 2023 },
    { season: 6, episodeCount: 14, airYear: 2024 },
    { season: 7, episodeCount: 14, airYear: 2025 },
    { season: 8, episodeCount: 27, airYear: 2026 },
  ];
  const ESCAPE: TmdbSeasonStructure = {
    nativeId: "tv:109096",
    seasons: ESCAPE_TMDB,
    seasonNames: {
      0: "特别篇",
      1: "第 1 季",
      2: "第 2 季",
      3: "第 3 季",
      4: "第 4 季",
      5: "第 5 季 · 无限流季",
      6: "第 6 季 · 特别行动季",
      7: "第 7 季 · 生存季",
      8: "第 8 季",
    },
    titles: ["密室大逃脱 大神版", "密室大逃脱 大神版"],
  };
  const eighth = (title = "密室大逃脱大神版 第八季") => ({
    title,
    baseline: "douban" as const,
    year: 2026,
    seasons: [{ season: 1, episodeCount: 0, airYear: 2026 }],
    tmdb: "tv:109096",
    douban: [{ id: "37210001", season: 1, episodeEnd: null, baseline: "douban" as const }],
  });

  test.each([
    ["密室大逃脱大神版 第一季", 2019, 13, "35135353", 1],
    ["密室大逃脱大神版 第四季", 2022, 15, "35983228", 4],
  ] as const)(
    "%s merges onto its own season; the parent's own entry moves to S8",
    async (title, year, episodes, douban, season) => {
      const { db, parentId, orphanId } = await seed(
        eighth(),
        orphanEntry(title, year, episodes, douban),
      );
      expect(await merge(db, orphanId, parentId, ESCAPE)).toMatchObject({
        merged: true,
        targetMediaId: parentId,
      });
      expect(await doubanSegments(db, douban)).toEqual([
        { media_id: parentId, season, episode_start: 1, episode_end: episodes, baseline: "douban" },
      ]);
      expect(await doubanSegments(db, "37210001")).toEqual([
        { media_id: parentId, season: 8, episode_start: 1, episode_end: null, baseline: "douban" },
      ]);
    },
  );

  test.each<[string, ReturnType<typeof eighth>, TmdbSeasonStructure]>([
    ["a parent naming no season", eighth("密室大逃脱大神版"), ESCAPE],
    ["a parent naming its season by a bare number", eighth("密室大逃脱大神版8"), ESCAPE],
    [
      "TMDB's S8 of another year",
      eighth(),
      {
        ...ESCAPE,
        seasons: ESCAPE_TMDB.map((s) => (s.season === 8 ? { ...s, airYear: 2025 } : s)),
      },
    ],
    [
      "a parent not holding the series' TMDB ID",
      { ...eighth(), holdsTmdb: false } as never,
      ESCAPE,
    ],
  ])("%s keeps its entry on S1, and the sibling stays apart", async (_, parent, structure) => {
    const { db, parentId, orphanId } = await seed(
      parent,
      orphanEntry("密室大逃脱大神版 第一季", 2019, 13, "35135353"),
    );
    expect(await merge(db, orphanId, parentId, structure)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await doubanSegments(db, "37210001")).toMatchObject([{ media_id: parentId, season: 1 }]);
  });

  // tmdb:tv:202396 「晚酌的流派」: S6 「第 5 季 夏篇」 and S7 「第 5 季 秋冬篇」, both 2026, 10 each.
  const BANSHAKU_TMDB: Season[] = [
    { season: 0, episodeCount: 1, airYear: 2022 },
    { season: 1, episodeCount: 8, airYear: 2022 },
    { season: 2, episodeCount: 12, airYear: 2023 },
    { season: 3, episodeCount: 12, airYear: 2024 },
    { season: 4, episodeCount: 20, airYear: 2025 },
    { season: 5, episodeCount: 20, airYear: 2025 },
    { season: 6, episodeCount: 10, airYear: 2026 },
    { season: 7, episodeCount: 10, airYear: 2026 },
  ];
  const BANSHAKU: TmdbSeasonStructure = {
    nativeId: "tv:202396",
    seasons: BANSHAKU_TMDB,
    seasonNames: {
      0: "特别篇",
      1: "第 1 季",
      2: "第 2 季",
      3: "第 3 季",
      4: "第 4 季 夏篇",
      5: "第 4 季 秋冬篇",
      6: "第 5 季 夏篇",
      7: "第 5 季 秋冬篇",
    },
    titles: ["晚酌的流派", "晩酌の流儀"],
  };
  // The parent is Douban's 「晚酌的流派5：夏篇」 (38509863), on S1 / douban 1–10.
  const SUMMER = {
    title: "晚酌的流派5：夏篇",
    originalTitle: "晩酌の流儀5 ~夏編~",
    baseline: "douban" as const,
    year: 2026,
    seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
    tmdb: "tv:202396",
    douban: [{ id: "38509863", season: 1, episodeEnd: 10, baseline: "douban" as const }],
  };

  test("晚酌的流派5：秋・冬篇 merges onto S7; the parent's 5：夏篇 moves to S6", async () => {
    const { db, parentId, orphanId } = await seed(
      SUMMER,
      orphanEntry("晚酌的流派5：秋・冬篇", 2026, 10, "38509862", 10, "晩酌の流儀5 ~秋・冬編~"),
    );
    expect(await merge(db, orphanId, parentId, BANSHAKU)).toMatchObject({
      merged: true,
      targetMediaId: parentId,
    });
    expect(await doubanSegments(db, "38509862")).toEqual([
      { media_id: parentId, season: 7, episode_start: 1, episode_end: 10, baseline: "douban" },
    ]);
    expect(await doubanSegments(db, "38509863")).toEqual([
      { media_id: parentId, season: 6, episode_start: 1, episode_end: 10, baseline: "douban" },
    ]);
  });

  test.each([
    ["only the subtitle", "晚酌的流派：秋・冬篇"],
    ["only the season number", "晚酌的流派5"],
    ["the number and subtitle of another year's season", "晚酌的流派4：秋・冬篇"],
  ])("a sibling naming %s stays apart", async (_, title) => {
    const { db, parentId, orphanId } = await seed(SUMMER, orphanEntry(title, 2026, 10, "38509862"));
    expect(await merge(db, orphanId, parentId, BANSHAKU)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});

describe("a named season TMDB lists without air dates (#436)", () => {
  // tmdb:tv:207799 「通灵之王」: S1 2022, 15 episodes; S2's 9 episodes carry no air date.
  const PSYCHIC_TMDB: Season[] = [
    { season: 1, episodeCount: 15, airYear: 2022 },
    { season: 2, episodeCount: 9, airYear: null },
  ];
  const PSYCHIC: TmdbSeasonStructure = {
    nativeId: "tv:207799",
    seasons: PSYCHIC_TMDB,
    seasonNames: { 1: "Season 1", 2: "season 2" },
    titles: ["通灵之王", "通靈之王"],
  };
  // The parent is Douban's 「通灵之王」 (35936889, 2022, 15 集) holding tv:207799.
  const PARENT = {
    title: "通灵之王",
    originalTitle: "通靈之王",
    baseline: "douban" as const,
    year: 2022,
    seasons: [{ season: 1, episodeCount: 15, airYear: 2022 }],
    tmdb: "tv:207799",
    douban: [{ id: "35936889", season: 1, episodeEnd: 15, baseline: "douban" as const }],
  };

  test("通灵之王 第二季 (豆瓣 36576653) merges onto S2 E1–9", async () => {
    const { db, parentId, orphanId } = await seed(
      PARENT,
      orphanEntry("通灵之王 第二季", 2023, 9, "36576653", 9, "通靈之王 第二輯"),
    );
    // Without TMDB's structure it is still refused, as before.
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_436",
      }),
    ).toMatchObject({ merged: false, blockReason: "season_episode_count_mismatch" });
    expect(await merge(db, orphanId, parentId, PSYCHIC)).toMatchObject({
      merged: true,
      targetMediaId: parentId,
    });
    expect(await doubanSegments(db, "36576653")).toEqual([
      { media_id: parentId, season: 2, episode_start: 1, episode_end: 9, baseline: "douban" },
    ]);
  });

  test.each<[string, Side, TmdbSeasonStructure]>([
    ["a title naming no season", orphanEntry("通灵之王", 2023, 9, "36576653"), PSYCHIC],
    ["another count", orphanEntry("通灵之王 第二季", 2023, 10, "36576653"), PSYCHIC],
    [
      "an S1 TMDB dates after the entry",
      orphanEntry("通灵之王 第二季", 2023, 9, "36576653"),
      { ...PSYCHIC, seasons: [{ ...PSYCHIC_TMDB[0]!, airYear: 2024 }, PSYCHIC_TMDB[1]!] },
    ],
  ])("%s stays apart", async (_, orphan, structure) => {
    const { db, parentId, orphanId } = await seed(PARENT, orphan);
    expect(await merge(db, orphanId, parentId, structure)).toMatchObject({ merged: false });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });

  test("a parent not holding the series' TMDB ID merges nothing", async () => {
    const { db, parentId, orphanId } = await seed(
      { ...PARENT, holdsTmdb: false },
      orphanEntry("通灵之王 第二季", 2023, 9, "36576653"),
    );
    expect(await merge(db, orphanId, parentId, PSYCHIC)).toMatchObject({ merged: false });
  });
});
