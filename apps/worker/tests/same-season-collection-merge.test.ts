import { verifyAndAutoMergeDuplicateMedia } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// #510: production state on 2026-12-19. A Douban orphan and its TMDB parent share confirmed
// platform collections and hold disjoint parts of the same season in them, in order.
type Platform = "bilibili" | "iqiyi" | "youku";
type Season = { season: number; episodeCount: number; airYear: number };
/** One linear segment: episodes `start`–`end` at collection position `position`. */
type Seg = [start: number, end: number, position: number];

interface Case {
  parent: { title: string; year: number; tmdb: string; seasons: Season[]; season: number };
  orphan: { title: string; year: number; douban: string; episodes: number };
  collections: Array<{ platform: Platform; nativeId: string; parent: Seg[]; orphan: Seg[] }>;
}

// Alert c8c41a23: 「笑有新生2026」 (douban:39121871) is tv:306845's S2 (2026, 6). The parent holds S2
// E1–5 at positions 1–5 of bilibili ss349039 and iqiyi 3704101072611101; the orphan holds E6 at 6.
const XIAO_YOU_XIN_SHENG: Case = {
  parent: {
    title: "笑有新生",
    year: 2025,
    tmdb: "tv:306845",
    seasons: [
      { season: 1, episodeCount: 10, airYear: 2025 },
      { season: 2, episodeCount: 6, airYear: 2026 },
    ],
    season: 2,
  },
  orphan: { title: "笑有新生2026", year: 2026, douban: "39121871", episodes: 6 },
  collections: [
    { platform: "bilibili", nativeId: "ss349039", parent: [[1, 5, 1]], orphan: [[6, 6, 6]] },
    { platform: "iqiyi", nativeId: "3704101072611101", parent: [[1, 5, 1]], orphan: [[6, 6, 6]] },
  ],
};

// Alert d12750ed: 「我推的歌」 (douban:38903261) is tv:341991's S1 (2026, 7). Youku
// facca9f45f394fb094e6 lists each episode in three parts: the parent holds E1, E2, E3 at 1, 4, 7,
// the orphan E4, E5 at 10, 13.
const WO_TUI_DE_GE: Case = {
  parent: {
    title: "我推的歌",
    year: 2026,
    tmdb: "tv:341991",
    seasons: [{ season: 1, episodeCount: 7, airYear: 2026 }],
    season: 1,
  },
  orphan: { title: "我推的歌", year: 2026, douban: "38903261", episodes: 7 },
  collections: [
    {
      platform: "youku",
      nativeId: "facca9f45f394fb094e6",
      parent: [
        [1, 1, 1],
        [2, 2, 4],
        [3, 3, 7],
      ],
      orphan: [
        [4, 4, 10],
        [5, 5, 13],
      ],
    },
  ],
};

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

async function addCollection(
  db: Db,
  mediaId: string,
  platform: Platform,
  nativeId: string,
  segments: Seg[],
  season: number,
  baseline: "tmdb" | "douban",
  status: "confirmed" | "seed_unconfirmed" = "confirmed",
) {
  const variant = await db
    .insertInto("variants")
    .values({ media_id: mediaId, platform, description: "standard", is_default: true })
    .returning("id")
    .executeTakeFirstOrThrow();
  const assoc = await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      variant_id: variant.id,
      namespace: platform,
      native_id: nativeId,
      status,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values(
      segments.map(([start, end, position]) => ({
        association_id: assoc.id,
        season,
        episode_start: start,
        episode_end: end,
        target_episode_start: position,
        baseline,
      })),
    )
    .execute();
}

async function seed(db: Db, c: Case, options: { orphanStatus?: "seed_unconfirmed" } = {}) {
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
      status: "confirmed",
      is_external_id: true,
      source: "agent",
    })
    .execute();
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
  const douban = await db
    .insertInto("associations")
    .values({
      media_id: orphan.id,
      namespace: "douban",
      native_id: c.orphan.douban,
      status: "confirmed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: douban.id,
      season: 1,
      episode_start: 1,
      episode_end: c.orphan.episodes,
      target_episode_start: 1,
      baseline: "douban",
    })
    .execute();
  for (const col of c.collections) {
    await addCollection(
      db,
      parent.id,
      col.platform,
      col.nativeId,
      col.parent,
      c.parent.season,
      "tmdb",
    );
    await addCollection(
      db,
      orphan.id,
      col.platform,
      col.nativeId,
      col.orphan,
      1,
      "douban",
      options.orphanStatus ?? "confirmed",
    );
  }
  return { parentId: parent.id, orphanId: orphan.id };
}

// Catalog exploration passes the parent's TMDB seasons, as it does here.
const merge = (db: Db, c: Case, source: string, target: string) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: source,
    mediaIdB: target,
    actorUserId: null,
    reason: "exploration_shared_collection",
    targetTmdbSeasons: { nativeId: c.parent.tmdb, seasons: c.parent.seasons },
  });

async function collectionSegments(db: Db, mediaId: string, platform: Platform, nativeId: string) {
  return db
    .selectFrom("associations as a")
    .innerJoin("segments as s", "s.association_id", "a.id")
    .select([
      "s.season",
      "s.episode_start",
      "s.episode_end",
      "s.target_episode_start",
      "s.baseline",
    ])
    .where("a.media_id", "=", mediaId)
    .where("a.namespace", "=", platform)
    .where("a.native_id", "=", nativeId)
    .where("a.status", "=", "confirmed")
    .orderBy("s.episode_start")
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

describe("one season split between parent and orphan in one platform collection (#510)", () => {
  test.each([
    ["笑有新生2026 joins 笑有新生's S2", XIAO_YOU_XIN_SHENG],
    ["我推的歌 joins 我推的歌's S1", WO_TUI_DE_GE],
    [
      // Illustrative: Douban lists more episodes than TMDB has so far (`airing_same_year`).
      "我推的歌, still airing, joins 我推的歌's S1",
      { ...WO_TUI_DE_GE, orphan: { ...WO_TUI_DE_GE.orphan, episodes: 12 } },
    ],
  ])("%s, keeping every segment", async (_, c) => {
    const db = await setupDb();
    const { parentId, orphanId } = await seed(db, c);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({
      merged: true,
      targetMediaId: parentId,
    });
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    for (const col of c.collections) {
      expect(await collectionSegments(db, parentId, col.platform, col.nativeId)).toEqual(
        [...col.parent, ...col.orphan].map(([start, end, position]) => ({
          season: c.parent.season,
          episode_start: start,
          episode_end: end,
          target_episode_start: position,
          baseline: "tmdb",
        })),
      );
    }
    const revision = await db
      .selectFrom("associations as a")
      .innerJoin("association_revisions as r", "r.id", "a.current_revision_id")
      .select("r.reason")
      .where("a.media_id", "=", parentId)
      .where("a.namespace", "=", c.collections[0]!.platform)
      .where("a.status", "=", "confirmed")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain(`joined_season_collection: S${c.parent.season}`);
  });

  test.each<[string, Case, { orphanStatus?: "seed_unconfirmed" }?]>([
    [
      // Illustrative: the orphan's E3 overlaps the parent's E3 at another position.
      "an episode both hold at different positions",
      {
        ...WO_TUI_DE_GE,
        collections: [
          {
            ...WO_TUI_DE_GE.collections[0]!,
            orphan: [
              [3, 3, 10],
              [4, 4, 13],
            ],
          },
        ],
      },
    ],
    [
      // Illustrative: the orphan's later episodes sit before the parent's in the collection.
      "positions ordered against the episodes",
      {
        ...WO_TUI_DE_GE,
        collections: [
          {
            ...WO_TUI_DE_GE.collections[0]!,
            parent: [
              [1, 1, 10],
              [2, 2, 13],
              [3, 3, 16],
            ],
            orphan: [
              [4, 4, 1],
              [5, 5, 4],
            ],
          },
        ],
      },
    ],
    [
      // Illustrative: a same-name show of another year places on no season: another work.
      "the orphan is placed on no season",
      { ...WO_TUI_DE_GE, orphan: { ...WO_TUI_DE_GE.orphan, year: 2024 } },
    ],
    [
      // Illustrative: the orphan's place in the collection is still an unconfirmed seed.
      "the orphan's positions are unconfirmed",
      XIAO_YOU_XIN_SHENG,
      { orphanStatus: "seed_unconfirmed" },
    ],
  ])("disjoint positions still block the merge with %s", async (_, c, options) => {
    const db = await setupDb();
    const { parentId, orphanId } = await seed(db, c, options);
    expect(await merge(db, c, orphanId, parentId)).toMatchObject({
      merged: false,
      blockReason: "disjoint_collection_positions",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});
