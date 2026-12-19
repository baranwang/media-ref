import { verifyAndAutoMergeDuplicateMedia } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// #511: production state on 2026-12-19. 「海绵宝宝」 (tmdb:tv:387, imdb:tt0206512) counts its
// 11-minute shorts on TMDB, two to a half-hour episode but a 22-minute special whole; Douban counts
// the half-hour episodes. Exploration found each orphan season's series on TMDB, whose IMDb ID
// tt0206512 the parent holds confirmed, and tried the merge matched by it
// (`exploration_external_id_match:imdb:tt0206512`). Each title names the season TMDB dates in its
// year. Only the seasons the issue reports are listed.
const TMDB = "tv:387";
const IMDB = "tt0206512";
const SEASONS = [
  // Illustrative: S1, which the parent's own Douban entry covers.
  { season: 1, episodeCount: 41, airYear: 1999 },
  { season: 5, episodeCount: 36, airYear: 2007 },
  { season: 6, episodeCount: 47, airYear: 2008 },
  { season: 9, episodeCount: 47, airYear: 2012 },
  { season: 15, episodeCount: 24, airYear: 2024 },
  { season: 16, episodeCount: 22, airYear: 2025 },
];

interface Orphan {
  title: string;
  douban: string;
  year: number;
  episodes: number;
  season: number;
}
const ORPHANS: Orphan[] = [
  { title: "海绵宝宝 第五季", douban: "11612338", year: 2007, episodes: 20, season: 5 },
  { title: "海绵宝宝 第六季", douban: "6427540", year: 2008, episodes: 26, season: 6 },
  { title: "海绵宝宝 第九季", douban: "11584090", year: 2012, episodes: 26, season: 9 },
  { title: "海绵宝宝 第十五季", douban: "36715788", year: 2024, episodes: 13, season: 15 },
  { title: "海绵宝宝 第十六季", douban: "37650499", year: 2025, episodes: 13, season: 16 },
];
const FIFTH = ORPHANS[0]!;

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

async function createParent(db: Db, imdbStatus: "confirmed" | "seed_unconfirmed" = "confirmed") {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "海绵宝宝",
      original_title: "SpongeBob SquarePants",
      year: 1999,
      seasons: JSON.stringify(SEASONS),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values([
      {
        media_id: parent.id,
        namespace: "tmdb",
        native_id: TMDB,
        status: "confirmed",
        is_external_id: true,
        source: "agent",
      },
      {
        media_id: parent.id,
        namespace: "imdb",
        native_id: IMDB,
        status: imdbStatus,
        is_external_id: true,
        source: "agent",
      },
    ])
    .execute();
  // Illustrative: the parent's own Douban entry, 「海绵宝宝 第一季」, mapped whole onto S1.
  const own = await db
    .insertInto("associations")
    .values({ media_id: parent.id, namespace: "douban", native_id: "1000001", status: "confirmed" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("segments")
    .values({
      association_id: own.id,
      season: 1,
      episode_start: 1,
      episode_end: null,
      target_episode_start: 1,
      baseline: "tmdb",
      non_linear: true,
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
  const douban = await db
    .insertInto("associations")
    .values({
      media_id: media.id,
      namespace: "douban",
      native_id: orphan.douban,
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
      episode_end: orphan.episodes,
      target_episode_start: 1,
      baseline: "douban",
    })
    .execute();
  return { mediaId: media.id, doubanId: douban.id };
}

const merge = (
  db: Db,
  source: string,
  target: string,
  matched: { namespace: string; nativeId: string } | null = { namespace: "imdb", nativeId: IMDB },
) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: source,
    mediaIdB: target,
    actorUserId: null,
    reason: matched
      ? `exploration_external_id_match:${matched.namespace}:${matched.nativeId}`
      : "converge",
    targetTmdbSeasons: { nativeId: TMDB, seasons: SEASONS },
    matchedExternalId: matched,
  });

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select([
      "season",
      "episode_start",
      "episode_end",
      "target_episode_start",
      "baseline",
      "non_linear",
    ])
    .where("association_id", "=", associationId)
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

describe("a named season TMDB counts in segments (#511)", () => {
  test("海绵宝宝's five orphan seasons merge onto tv:387's seasons, whole and non-linear", async () => {
    const db = await setupDb();
    const parent = await createParent(db);
    for (const orphan of ORPHANS) {
      const { mediaId, doubanId } = await createOrphan(db, orphan);
      expect(await merge(db, mediaId, parent)).toMatchObject({
        merged: true,
        targetMediaId: parent,
      });
      expect(await mergedInto(db, mediaId)).toBe(parent);
      expect(await segmentsOf(db, doubanId)).toEqual([
        {
          season: orphan.season,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: "tmdb",
          non_linear: true,
        },
      ]);
    }
  });

  test.each<
    [
      string,
      Orphan,
      {
        matched?: { namespace: string; nativeId: string } | null;
        imdb?: "seed_unconfirmed";
        reason?: string;
      },
    ]
  >([
    // Illustrative: the pair met by a shared catalog entry or title, no ID.
    ["no matched ID", FIFTH, { matched: null }],
    // Illustrative: matched by TMDB's own ID, which the title search chose.
    ["only the TMDB ID matched", FIFTH, { matched: { namespace: "tmdb", nativeId: TMDB } }],
    // Illustrative: the parent holds the IMDb ID unconfirmed.
    ["an unconfirmed IMDb ID on the parent", FIFTH, { imdb: "seed_unconfirmed" }],
    // Illustrative: TMDB's S5 is of 2007, the entry of 2006.
    [
      "another year",
      { ...FIFTH, year: 2006 },
      { reason: "conflicting_catalog_association:douban" },
    ],
    // Illustrative: 36 segments for 26 episodes is another count, not two shorts an episode.
    ["a count under one and a half times", { ...FIFTH, episodes: 26 }, {}],
    // Illustrative: no season named explicitly, only a bare number.
    [
      "a bare season number",
      { ...FIFTH, title: "海绵宝宝5" },
      { reason: "conflicting_catalog_association:douban" },
    ],
  ])("海绵宝宝 第五季 stays apart with %s", async (_, orphan, options) => {
    const db = await setupDb();
    const parent = await createParent(db, options.imdb);
    const { mediaId, doubanId } = await createOrphan(db, orphan);
    expect(
      await merge(db, mediaId, parent, options.matched === undefined ? undefined : options.matched),
    ).toMatchObject({
      merged: false,
      blockReason: options.reason ?? "named_season_count_mismatch",
    });
    expect(await mergedInto(db, mediaId)).toBeNull();
    expect(await segmentsOf(db, doubanId)).toMatchObject([{ season: 1, baseline: "douban" }]);
  });
});
