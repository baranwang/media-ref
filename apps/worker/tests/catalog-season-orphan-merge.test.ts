import {
  areMediaSnapshotsCompatibleForAutoMerge,
  catalogEntrySeasonInTarget,
  verifyAndAutoMergeDuplicateMedia,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// Samples verified in #201: a Douban per-season / 年番 entry built as its own media.
type Season = { season: number; episodeCount: number; airYear: number };
interface Sample {
  name: string;
  parent: { title: string; year: number; tmdb: string; seasons: Season[] };
  parentDouban: Array<{ id: string; season: number; episodeEnd: number | null }>;
  orphan: { title: string; year: number; douban: string; episodes: number };
}

const GOT: Sample = {
  name: "权力的游戏 第三季",
  parent: {
    title: "权力的游戏",
    year: 2011,
    tmdb: "tv:1399",
    seasons: [
      { season: 0, episodeCount: 300, airYear: 2010 },
      ...[2011, 2012, 2013, 2014, 2015, 2016].map((airYear, i) => ({
        season: i + 1,
        episodeCount: 10,
        airYear,
      })),
      { season: 7, episodeCount: 7, airYear: 2017 },
      { season: 8, episodeCount: 6, airYear: 2019 },
    ],
  },
  parentDouban: [
    { id: "3016187", season: 1, episodeEnd: null },
    { id: "6558062", season: 2, episodeEnd: null },
  ],
  orphan: { title: "权力的游戏 第三季", year: 2013, douban: "10590706", episodes: 10 },
};
const SQUID: Sample = {
  name: "鱿鱼游戏 第一季",
  parent: {
    title: "鱿鱼游戏",
    year: 2021,
    tmdb: "tv:93405",
    seasons: [
      { season: 1, episodeCount: 9, airYear: 2021 },
      { season: 2, episodeCount: 7, airYear: 2024 },
      { season: 3, episodeCount: 6, airYear: 2025 },
    ],
  },
  parentDouban: [{ id: "35656342", season: 2, episodeEnd: 7 }],
  orphan: { title: "鱿鱼游戏 第一季", year: 2021, douban: "34812928", episodes: 9 },
};
const STRANGER: Sample = {
  name: "怪奇物语 第二季",
  parent: {
    title: "怪奇物语",
    year: 2016,
    tmdb: "tv:66732",
    seasons: [
      { season: 1, episodeCount: 8, airYear: 2016 },
      { season: 2, episodeCount: 9, airYear: 2017 },
      { season: 3, episodeCount: 8, airYear: 2019 },
      { season: 4, episodeCount: 9, airYear: 2022 },
      { season: 5, episodeCount: 8, airYear: 2025 },
    ],
  },
  parentDouban: [{ id: "35774681", season: 1, episodeEnd: 8 }],
  orphan: { title: "怪奇物语 第二季", year: 2017, douban: "26844438", episodes: 9 },
};
const XIANNI: Sample = {
  name: "仙逆 年番2",
  parent: {
    title: "仙逆",
    year: 2023,
    tmdb: "tv:223911",
    seasons: [
      { season: 0, episodeCount: 2, airYear: 2025 },
      { season: 1, episodeCount: 200, airYear: 2023 },
    ],
  },
  parentDouban: [{ id: "35679839", season: 1, episodeEnd: null }],
  orphan: { title: "仙逆 年番2", year: 2025, douban: "37220616", episodes: 52 },
};
const MUSHEN: Sample = {
  name: "牧神记 年番2",
  parent: {
    title: "牧神记",
    year: 2024,
    tmdb: "tv:236534",
    seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
  },
  parentDouban: [{ id: "36576581", season: 1, episodeEnd: null }],
  orphan: { title: "牧神记 年番2", year: 2025, douban: "37449251", episodes: 52 },
};

const orphanSeasons = (s: Sample) => [
  { season: 1, episodeCount: s.orphan.episodes, airYear: s.orphan.year },
];

async function seed(db: Db, s: Sample) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: s.parent.title,
      original_title: s.parent.title,
      year: s.parent.year,
      seasons: JSON.stringify(s.parent.seasons),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orphan = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: s.orphan.title,
      original_title: s.orphan.title,
      year: s.orphan.year,
      seasons: JSON.stringify(orphanSeasons(s)),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "tmdb",
      native_id: s.parent.tmdb,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
  const addDouban = async (
    mediaId: string,
    nativeId: string,
    segment: { season: number; episodeEnd: number | null; baseline: "tmdb" | "douban" },
  ) => {
    const row = await db
      .insertInto("associations")
      .values({ media_id: mediaId, namespace: "douban", native_id: nativeId, status: "confirmed" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: row.id,
        season: segment.season,
        episode_start: 1,
        episode_end: segment.episodeEnd,
        target_episode_start: 1,
        baseline: segment.baseline,
      })
      .execute();
    return row.id;
  };
  for (const d of s.parentDouban) await addDouban(parent.id, d.id, { ...d, baseline: "tmdb" });
  const orphanDouban = await addDouban(orphan.id, s.orphan.douban, {
    season: 1,
    episodeEnd: s.orphan.episodes,
    baseline: "douban",
  });
  return { parentId: parent.id, orphanId: orphan.id, orphanDouban };
}

describe("Douban per-season entries built as their own media (#201)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  test("the entry's season is the parent's only regular season with the same air year and episode count", () => {
    const place = (s: Sample) =>
      catalogEntrySeasonInTarget(
        { baseline: "douban", seasons: orphanSeasons(s) },
        { baseline: "tmdb", seasons: s.parent.seasons },
      );
    expect(place(GOT)).toBe(3);
    expect(place(SQUID)).toBe(1);
    expect(place(STRANGER)).toBe(2);
    // A 年番 is an episode range of one TMDB season; air year and count alone can't place it,
    // and season 0 specials (剧场版《神临之战》《弑仙之战》) never qualify.
    expect(place(XIANNI)).toBeNull();
    expect(place(MUSHEN)).toBeNull();
    // Only an entry's own baseline is in Douban/Bangumi season-1 coordinates.
    expect(
      catalogEntrySeasonInTarget(
        { baseline: "tmdb", seasons: orphanSeasons(GOT) },
        { baseline: "tmdb", seasons: GOT.parent.seasons },
      ),
    ).toBeNull();
  });

  test("「年番 N」 normalizes like 「第 N 季」, while a same-title show from another year stays apart", () => {
    const tv = (title: string, year: number) => ({
      type: "tv" as const,
      title,
      originalTitle: null,
      year,
      seasons: [],
    });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("仙逆 年番2", 2023), tv("仙逆", 2023)),
    ).toEqual({ compatible: true });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("牧神记 年番 2", 2024), tv("牧神记", 2024)),
    ).toEqual({ compatible: true });
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(tv("疾风劲草", 1987), tv("疾风劲草", 2027)),
    ).toEqual({ compatible: false, reason: "year_mismatch" });
  });

  test.each([
    [GOT.name, GOT, 3],
    [SQUID.name, SQUID, 1],
    [STRANGER.name, STRANGER, 2],
  ] as const)(
    "%s merges into its TMDB parent with the entry on season %i",
    async (_, sample, season) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const { parentId, orphanId, orphanDouban } = await seed(db, sample);

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_201",
      });
      expect(result).toMatchObject({
        merged: true,
        sourceMediaId: orphanId,
        targetMediaId: parentId,
      });

      const assoc = await db
        .selectFrom("associations")
        .select("media_id")
        .where("id", "=", orphanDouban)
        .executeTakeFirstOrThrow();
      expect(assoc.media_id).toBe(parentId);
      const segments = await db
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "target_episode_start", "baseline"])
        .select("needs_review")
        .where("association_id", "=", orphanDouban)
        .execute();
      expect(segments).toEqual([
        {
          season,
          episode_start: 1,
          episode_end: sample.orphan.episodes,
          target_episode_start: 1,
          baseline: "tmdb",
          needs_review: false,
        },
      ]);
    },
  );

  test.each([
    [XIANNI.name, XIANNI],
    [MUSHEN.name, MUSHEN],
  ] as const)(
    "%s is not placed on the parent's season 1 start or on season 0",
    async (_, sample) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const db = testDb.writeDb;
      const { parentId, orphanId, orphanDouban } = await seed(db, sample);

      const result = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: parentId,
        actorUserId: null,
        reason: "test_201",
      });
      expect(result).toMatchObject({
        merged: false,
        blockReason: "conflicting_catalog_association:douban",
      });
      const segments = await db
        .selectFrom("segments")
        .select(["season", "baseline"])
        .where("association_id", "=", orphanDouban)
        .execute();
      expect(segments).toEqual([{ season: 1, baseline: "douban" }]);
    },
  );
});
