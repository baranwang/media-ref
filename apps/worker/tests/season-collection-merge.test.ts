import { verifyAndAutoMergeDuplicateMedia } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// #499: Tencent keeps 「魔道祖师」 S1–S3 in one collection, k4mutekomtrdbux: positions 1–15 are S1
// (2018, 15 集), 16–23 S2 (2019, 8 集), 24–35 S3 (2021, 12 集). The parent 「魔道祖师 第一季」 holds
// tmdb:tv:80732 and imdb:tt9005728, and the collection's S1 positions; the orphans 「魔道祖师 第二季」
// (Douban 30345939) and 「魔道祖师 第三季」 (Douban 34792351) hold their own positions in it.
const COLLECTION = "k4mutekomtrdbux";
const SEASONS = [
  { season: 1, episodeCount: 15, airYear: 2018 },
  { season: 2, episodeCount: 8, airYear: 2019 },
  { season: 3, episodeCount: 12, airYear: 2021 },
];

interface Orphan {
  title: string;
  douban: string;
  year: number;
  episodes: number;
  /** Where the orphan's episode 1 sits in the shared collection. */
  position: number;
}
const SECOND: Orphan = {
  title: "魔道祖师 第二季",
  douban: "30345939",
  year: 2019,
  episodes: 8,
  position: 16,
};
const THIRD: Orphan = {
  title: "魔道祖师 第三季",
  douban: "34792351",
  year: 2021,
  episodes: 12,
  position: 24,
};

async function tencentVariant(db: Db, mediaId: string) {
  return db
    .insertInto("variants")
    .values({ media_id: mediaId, platform: "tencent", description: "standard", is_default: true })
    .returning("id")
    .executeTakeFirstOrThrow();
}

async function createParent(db: Db, options: { tmdb?: boolean; position?: number } = {}) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "魔道祖师 第一季",
      original_title: "魔道祖师",
      year: 2018,
      seasons: JSON.stringify(SEASONS),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (options.tmdb !== false)
    await db
      .insertInto("associations")
      .values([
        {
          media_id: parent.id,
          namespace: "tmdb",
          native_id: "tv:80732",
          status: "confirmed",
          is_external_id: true,
          source: "agent",
        },
        {
          media_id: parent.id,
          namespace: "imdb",
          native_id: "tt9005728",
          status: "confirmed",
          is_external_id: true,
          source: "agent",
        },
      ])
      .execute();
  const variant = await tencentVariant(db, parent.id);
  const tencent = await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      variant_id: variant.id,
      namespace: "tencent",
      native_id: COLLECTION,
      status: "confirmed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: tencent.id,
      season: 1,
      episode_start: 1,
      episode_end: 15,
      target_episode_start: options.position ?? 1,
      baseline: "tmdb",
    })
    .execute();
  return parent.id;
}

async function createOrphan(db: Db, orphan: Orphan) {
  const media = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: orphan.title,
      original_title: orphan.title,
      year: orphan.year,
      seasons: JSON.stringify([{ season: 1, episodeCount: orphan.episodes, airYear: orphan.year }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const variant = await tencentVariant(db, media.id);
  const [douban, tencent] = await db
    .insertInto("associations")
    .values([
      {
        media_id: media.id,
        namespace: "douban",
        native_id: orphan.douban,
        status: "confirmed",
      },
      {
        media_id: media.id,
        variant_id: variant.id,
        namespace: "tencent",
        native_id: COLLECTION,
        status: "confirmed",
      },
    ])
    .returning("id")
    .execute();
  await db
    .insertInto("segments")
    .values([
      {
        association_id: douban!.id,
        season: 1,
        episode_start: 1,
        episode_end: orphan.episodes,
        target_episode_start: 1,
        baseline: "douban",
      },
      {
        association_id: tencent!.id,
        season: 1,
        episode_start: 1,
        episode_end: orphan.episodes,
        target_episode_start: orphan.position,
        baseline: "douban",
      },
    ])
    .execute();
  return media.id;
}

async function collectionSegments(db: Db, mediaId: string) {
  return db
    .selectFrom("associations as a")
    .innerJoin("segments as s", "s.association_id", "a.id")
    .select([
      "a.status",
      "s.season",
      "s.episode_start",
      "s.episode_end",
      "s.target_episode_start",
      "s.baseline",
    ])
    .where("a.media_id", "=", mediaId)
    .where("a.namespace", "=", "tencent")
    .where("a.native_id", "=", COLLECTION)
    .where("a.status", "!=", "delisted")
    .orderBy("s.season")
    .execute();
}

const merge = (db: Db, source: string, target: string) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: source,
    mediaIdB: target,
    actorUserId: null,
    reason: "exploration_external_id_match:imdb:tt9005728",
  });

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

describe("seasons sharing one platform collection (#499)", () => {
  test("魔道祖师 第二季 and 第三季 join their parent with the collection's three seasons", async () => {
    const db = await setupDb();
    const parent = await createParent(db);
    const second = await createOrphan(db, SECOND);
    const third = await createOrphan(db, THIRD);

    expect(await merge(db, second, parent)).toMatchObject({
      merged: true,
      targetMediaId: parent,
    });
    expect(await merge(db, third, parent)).toMatchObject({ merged: true, targetMediaId: parent });

    expect(await collectionSegments(db, parent)).toEqual(
      [
        [1, 15, 1],
        [2, 8, 16],
        [3, 12, 24],
      ].map(([season, end, position]) => ({
        status: "confirmed",
        season,
        episode_start: 1,
        episode_end: end,
        target_episode_start: position,
        baseline: "tmdb",
      })),
    );
    // Each orphan's Douban entry is the season it was placed on.
    const douban = await db
      .selectFrom("associations as a")
      .innerJoin("segments as s", "s.association_id", "a.id")
      .select(["a.native_id", "s.season"])
      .where("a.media_id", "=", parent)
      .where("a.namespace", "=", "douban")
      .orderBy("s.season")
      .execute();
    expect(douban).toEqual([
      { native_id: SECOND.douban, season: 2 },
      { native_id: THIRD.douban, season: 3 },
    ]);
    // The joined association records both seasons in a revision.
    const revision = await db
      .selectFrom("associations as a")
      .innerJoin("association_revisions as r", "r.id", "a.current_revision_id")
      .select(["r.reason", "r.segments"])
      .where("a.media_id", "=", parent)
      .where("a.namespace", "=", "tencent")
      .where("a.status", "=", "confirmed")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain("joined_season_collection: S3");
    expect((revision.segments as unknown[]).length).toBe(3);
  });

  test.each<[string, (db: Db) => Promise<{ source: string; target: string }>]>([
    [
      // Illustrative: a same-collection work whose year and count place it on no season.
      "the source is placed on no season",
      async (db) => ({
        target: await createParent(db),
        source: await createOrphan(db, { ...SECOND, title: "魔道祖师 番外", year: 2023 }),
      }),
    ],
    [
      // Illustrative: the parent lists TMDB-like seasons but holds no TMDB series confirmed.
      "the target holds no TMDB series",
      async (db) => ({
        target: await createParent(db, { tmdb: false }),
        source: await createOrphan(db, SECOND),
      }),
    ],
    [
      // Illustrative: the orphan's place in the collection is still an unconfirmed seed.
      "the source's collection positions are unconfirmed",
      async (db) => {
        const target = await createParent(db);
        const source = await createOrphan(db, SECOND);
        await db
          .updateTable("associations")
          .set({ status: "seed_unconfirmed" })
          .where("media_id", "=", source)
          .where("namespace", "=", "tencent")
          .execute();
        return { source, target };
      },
    ],
    [
      // Illustrative: the collection lists S2's positions before S1's.
      "the collection orders the positions against the seasons",
      async (db) => ({
        target: await createParent(db, { position: 9 }),
        source: await createOrphan(db, { ...SECOND, position: 1 }),
      }),
    ],
  ])("disjoint positions still block the merge when %s (#499)", async (_, arrange) => {
    const db = await setupDb();
    const { source, target } = await arrange(db);
    expect(await merge(db, source, target)).toMatchObject({
      merged: false,
      blockReason: "disjoint_collection_positions",
    });
    expect(
      await db
        .selectFrom("media")
        .select("merged_into_media_id")
        .where("id", "=", source)
        .executeTakeFirstOrThrow(),
    ).toEqual({ merged_into_media_id: null });
  });
});
