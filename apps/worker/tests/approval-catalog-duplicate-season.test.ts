import {
  approveChangeRequest,
  approveChangeRequestInTransaction,
  createChangeRequest,
  createFakeOutboundClient,
  fetchApprovalTargetTmdbSeasons,
  getChangeRequestById,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #411: 豆瓣 38645712 《喜人奇妙夜3》 (2026, 0 集) is tmdb:tv:257161 《喜人奇妙夜》 S3, not aired yet.
// It already stands as its own media, its entry on its own S1 E1–open. Approving the request that
// maps it onto the parent's S3 merges that orphan as a catalog duplicate, which places it on S3 by
// the season its title names only on the series the parent holds, confirmed, as TMDB lists it.
type Season = { season: number; episodeCount: number; airYear: number | null };
const TMDB_ID = "tv:257161";
const SKETCH: Season[] = [
  { season: 1, episodeCount: 23, airYear: 2024 },
  { season: 2, episodeCount: 23, airYear: 2025 },
  { season: 3, episodeCount: 10, airYear: 2026 },
];
const NOW = new Date("2026-12-11T08:00:00Z");

interface Scenario {
  /** The parent's own seasons, as TMDB sync last stored them. */
  parentSeasons?: Season[];
  /** Whether the parent holds the series' TMDB ID, confirmed: it does unless said otherwise. */
  parentHoldsTmdb?: boolean;
  orphanTitle?: string;
  orphanYear?: number;
  /** The seasons TMDB lists for the series. */
  tmdbSeasons?: Season[];
}

function gatewayFor(tmdbSeasons: Season[], calls: string[]): TmdbGateway {
  const unexpected = () => {
    throw new Error("unexpected TMDB call");
  };
  return {
    findByImdbId: unexpected,
    async fetchMediaSnapshotAndExternalIds(type, id) {
      calls.push(`${type}:${id}`);
      return {
        type: "tv",
        snapshot: {
          type: "tv",
          title: "喜人奇妙夜",
          originalTitle: "喜人奇妙夜",
          year: 2024,
          seasons: tmdbSeasons,
        },
        externalIds: { tmdb: TMDB_ID, imdb: null, tvdb: null, trakt: null },
      };
    },
    fetchChanges: unexpected,
    search: unexpected,
    searchTrakt: unexpected,
    lookupTrakt: unexpected,
    fetchSeasonEpisodes: unexpected,
    fetchEpisodeImdbId: unexpected,
  };
}

const outbound = createFakeOutboundClient({
  fetchExternal(request) {
    throw new Error(`Unexpected outbound URL: ${request.url}`);
  },
});

describe("approval merges a catalog duplicate on the TMDB seasons its media holds (#411)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function seed(scenario: Scenario = {}) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const parent = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "喜人奇妙夜",
        original_title: "喜人奇妙夜",
        year: 2024,
        seasons: JSON.stringify(scenario.parentSeasons ?? SKETCH),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const holdsTmdb = scenario.parentHoldsTmdb ?? true;
    if (holdsTmdb)
      await db
        .insertInto("associations")
        .values({
          media_id: parent.id,
          namespace: "tmdb",
          native_id: TMDB_ID,
          is_external_id: true,
          status: "confirmed",
        })
        .execute();
    const addCollection = async (
      mediaId: string,
      namespace: "douban",
      nativeId: string,
      segment: { season: number; episodeEnd: number | null; baseline: "tmdb" | "douban" },
    ) => {
      const row = await db
        .insertInto("associations")
        .values({ media_id: mediaId, namespace, native_id: nativeId, status: "confirmed" })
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
    await addCollection(parent.id, "douban", "36540857", {
      season: 1,
      episodeEnd: 12,
      baseline: "tmdb",
    });
    await addCollection(parent.id, "douban", "37388213", {
      season: 2,
      episodeEnd: null,
      baseline: "tmdb",
    });

    const orphanTitle = scenario.orphanTitle ?? "喜人奇妙夜3";
    const orphanYear = scenario.orphanYear ?? 2026;
    const orphan = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: orphanTitle,
        original_title: orphanTitle,
        year: orphanYear,
        seasons: JSON.stringify([{ season: 1, episodeCount: 0, airYear: orphanYear }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await addCollection(orphan.id, "douban", "38645712", {
      season: 1,
      episodeEnd: null,
      baseline: "douban",
    });

    const reviewerUserId = "reviewer-411";
    await db
      .insertInto("user")
      .values({
        id: reviewerUserId,
        name: "Reviewer",
        email: "reviewer-411@example.com",
        emailVerified: true,
        role: "reviewer",
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: reviewerUserId,
      targetExternalKey: holdsTmdb ? `tmdb:${TMDB_ID}` : `media:${parent.id}`,
      namespace: "douban",
      nativeId: "38645712",
      segments: [{ season: 3, episodeStart: 1, targetEpisodeStart: 1, baseline: "tmdb" }],
      initialStatus: "needs_review",
      now: NOW,
    });
    return { db, parentId: parent.id, orphanId: orphan.id, crId: cr.id, reviewerUserId };
  }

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

  test("喜人奇妙夜3 is approved and the orphan merges onto the parent's S3", async () => {
    const { db, parentId, orphanId, crId, reviewerUserId } = await seed();
    const calls: string[] = [];
    const result = await approveChangeRequest(db, outbound, {
      changeRequestId: crId,
      reviewerUserId,
      tmdbGateway: gatewayFor(SKETCH, calls),
      now: NOW,
    });
    expect(calls).toEqual([TMDB_ID]);
    expect(result.mediaId).toBe(parentId);
    expect(result.changeRequest.status).toBe("approved");
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await doubanSegments(db, "38645712")).toEqual([
      { media_id: parentId, season: 3, episode_start: 1, episode_end: null, baseline: "tmdb" },
    ]);
    // The parent's own S1 entry stays where it is.
    expect(await doubanSegments(db, "36540857")).toEqual([
      { media_id: parentId, season: 1, episode_start: 1, episode_end: 12, baseline: "tmdb" },
    ]);
  });

  test("the review agent's shape: seasons fetched before the transaction, approved inside it", async () => {
    const { db, parentId, orphanId, crId, reviewerUserId } = await seed();
    const cr = (await getChangeRequestById(db, crId))!;
    const targetTmdbSeasons = await fetchApprovalTargetTmdbSeasons(db, cr, gatewayFor(SKETCH, []));
    expect(targetTmdbSeasons).toMatchObject({ nativeId: TMDB_ID, seasons: SKETCH });
    await db.transaction().execute((trx) =>
      approveChangeRequestInTransaction(trx, {
        changeRequestId: crId,
        reviewerUserId,
        targetTmdbSeasons,
        now: NOW,
      }),
    );
    expect(await mergedInto(db, orphanId)).toBe(parentId);
  });

  test("a parent whose own seasons predate S3 gains it from TMDB", async () => {
    const { db, parentId, orphanId, crId, reviewerUserId } = await seed({
      parentSeasons: SKETCH.slice(0, 2),
    });
    await approveChangeRequest(db, outbound, {
      changeRequestId: crId,
      reviewerUserId,
      tmdbGateway: gatewayFor(SKETCH, []),
      now: NOW,
    });
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await doubanSegments(db, "38645712")).toEqual([
      { media_id: parentId, season: 3, episode_start: 1, episode_end: null, baseline: "tmdb" },
    ]);
  });

  test("without TMDB's seasons the approval still fails as before", async () => {
    const { db, orphanId, crId, reviewerUserId } = await seed();
    await expect(
      db.transaction().execute((trx) =>
        approveChangeRequestInTransaction(trx, {
          changeRequestId: crId,
          reviewerUserId,
          now: NOW,
        }),
      ),
    ).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      // The merge's own refusal travels with the overlap it leaves (#433).
      mergeBlockReason: "conflicting_catalog_association:douban",
      message: expect.stringContaining(
        "catalog duplicate merge blocked: conflicting_catalog_association:douban",
      ),
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });

  test.each<[string, Scenario]>([
    ["a title naming no season", { orphanTitle: "喜人奇妙夜" }],
    [
      "TMDB's season of another year",
      { tmdbSeasons: SKETCH.map((s) => (s.season === 3 ? { ...s, airYear: 2027 } : s)) },
    ],
    ["a parent holding no confirmed TMDB ID", { parentHoldsTmdb: false }],
  ])("%s still rejects with SEGMENT_OVERLAP and merges nothing", async (_name, scenario) => {
    const { db, parentId, orphanId, crId, reviewerUserId } = await seed({
      ...scenario,
      // The parent's own seasons follow TMDB's, as TMDB sync stores them.
      ...(scenario.tmdbSeasons ? { parentSeasons: scenario.tmdbSeasons } : {}),
    });
    await expect(
      approveChangeRequest(db, outbound, {
        changeRequestId: crId,
        reviewerUserId,
        tmdbGateway: gatewayFor(scenario.tmdbSeasons ?? SKETCH, []),
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "SEGMENT_OVERLAP", mergeBlockReason: expect.any(String) });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await doubanSegments(db, "38645712")).toEqual([
      { media_id: orphanId, season: 1, episode_start: 1, episode_end: null, baseline: "douban" },
    ]);
    expect(
      await db
        .selectFrom("change_requests")
        .select("status")
        .where("id", "=", crId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "needs_review" });
    expect(parentId).toBeTruthy();
  });

  // ADR 0009: the orphan's premiere places it where its title and counts can't.
  const premiereGateway = (calls: string[]): TmdbGateway => ({
    ...gatewayFor(SKETCH, calls),
    async fetchSeasonEpisodes(tvId, season) {
      calls.push(`season:${tvId}:${season}`);
      const first = { 1: "2024-10-12", 2: "2025-10-11", 3: "2026-12-11" }[season];
      return first ? [{ episode: 1, title: null, airDate: first }] : null;
    },
    async fetchEpisodeImdbId() {
      return null;
    },
  });
  const premiereOutbound = createFakeOutboundClient({
    fetchExternal(request) {
      if (request.url.includes("frodo.douban.com/api/v2/subject/38645712"))
        return {
          status: 200,
          headers: {},
          url: request.url,
          body: JSON.stringify({
            id: "38645712",
            title: "喜人奇妙夜",
            is_tv: true,
            year: "2026",
            episodes_count: 0,
            pubdate: ["2026-12-11(中国大陆)"],
          }),
        };
      throw new Error(`Unexpected outbound URL: ${request.url}`);
    },
  });

  test("an orphan whose title names no season merges onto the season it premiered on", async () => {
    const { db, parentId, orphanId, crId, reviewerUserId } = await seed({
      orphanTitle: "喜人奇妙夜",
    });
    const calls: string[] = [];
    await approveChangeRequest(db, premiereOutbound, {
      changeRequestId: crId,
      reviewerUserId,
      tmdbGateway: premiereGateway(calls),
      now: NOW,
    });
    expect(calls).toEqual(expect.arrayContaining([TMDB_ID, "season:257161:3"]));
    expect(await mergedInto(db, orphanId)).toBe(parentId);
    expect(await doubanSegments(db, "38645712")).toEqual([
      { media_id: parentId, season: 3, episode_start: 1, episode_end: null, baseline: "tmdb" },
    ]);
  });

  test("a premiere on another season than the title names merges nothing", async () => {
    const { db, orphanId, crId, reviewerUserId } = await seed({ orphanTitle: "喜人奇妙夜 第二季" });
    await expect(
      approveChangeRequest(db, premiereOutbound, {
        changeRequestId: crId,
        reviewerUserId,
        tmdbGateway: premiereGateway([]),
        now: NOW,
      }),
    ).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      mergeBlockReason: "premiere_title_season_conflict",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
  });
});
