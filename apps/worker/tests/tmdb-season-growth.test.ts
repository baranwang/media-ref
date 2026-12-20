import {
  classifySeasonChanges,
  clearGrownSeasonSegmentFlags,
  createFakeOutboundClient,
  ensureExplorationAgentUser,
  EXPLORATION_AGENT_USER_ID,
  runTmdbDailySync,
  verifyAndAutoMergeDuplicateMedia,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// #514: production state on 2026-12-20. TMDB sync flagged the parents' segments when their airing
// season gained episodes (笑有新生 S2 5 → 7, 我推的歌 S1 growing), which hid the positions the
// #510 side-by-side merge needs, so the orphans stayed blocked as `disjoint_collection_positions`.
type Platform = "bilibili" | "iqiyi" | "youku";
type Season = { season: number; episodeCount: number; airYear: number | null };
/** One linear segment: episodes `start`–`end` at collection position `position`. */
type Seg = [start: number, end: number, position: number];

interface Case {
  parent: {
    title: string;
    year: number;
    tmdb: string;
    /** TMDB's seasons when the parent's collections were checked and approved. */
    checkedSeasons: Season[];
    seasons: Season[];
    season: number;
  };
  orphan: { title: string; year: number; douban: string };
  collections: Array<{ platform: Platform; nativeId: string; parent: Seg[]; orphan: Seg[] }>;
}

// 65f214ac (tv:306845) and its orphan 「笑有新生2026」 efd3b279 (douban:39121871, S1 count 0).
const XIAO_YOU_XIN_SHENG: Case = {
  parent: {
    title: "笑有新生",
    year: 2025,
    tmdb: "tv:306845",
    checkedSeasons: [
      { season: 1, episodeCount: 10, airYear: 2025 },
      { season: 2, episodeCount: 5, airYear: 2026 },
    ],
    seasons: [
      { season: 1, episodeCount: 10, airYear: 2025 },
      { season: 2, episodeCount: 7, airYear: 2026 },
    ],
    season: 2,
  },
  orphan: { title: "笑有新生2026", year: 2026, douban: "39121871" },
  collections: [
    { platform: "bilibili", nativeId: "ss349039", parent: [[1, 5, 1]], orphan: [[6, 6, 6]] },
    { platform: "iqiyi", nativeId: "3704101072611101", parent: [[1, 5, 1]], orphan: [[6, 6, 6]] },
  ],
};

// aa67b2c9 (tv:341991, S0 18, S1 8) and its orphan 「我推的歌」 edc32aa2 (douban:38903261, S1 count
// 0). The count TMDB listed for S1 at approval is illustrative: three episodes or more.
const WO_TUI_DE_GE: Case = {
  parent: {
    title: "我推的歌",
    year: 2026,
    tmdb: "tv:341991",
    checkedSeasons: [
      { season: 0, episodeCount: 18, airYear: 2026 },
      { season: 1, episodeCount: 3, airYear: 2026 },
    ],
    seasons: [
      { season: 0, episodeCount: 18, airYear: 2026 },
      { season: 1, episodeCount: 8, airYear: 2026 },
    ],
    season: 1,
  },
  orphan: { title: "我推的歌", year: 2026, douban: "38903261" },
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

const CASES: Array<[string, Case]> = [
  ["笑有新生", XIAO_YOU_XIN_SHENG],
  ["我推的歌", WO_TUI_DE_GE],
];

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  await ensureExplorationAgentUser(handle.writeDb);
  return handle.writeDb;
}

const stored = (season: number, [start, end, position]: Seg, baseline: "tmdb" | "douban") => ({
  season,
  episodeStart: start,
  episodeEnd: end,
  targetEpisodeStart: position,
  baseline,
  nonLinear: false,
  needsReview: false,
});

interface SeedOptions {
  /** TMDB's seasons the media row holds; the parent's current ones by default. */
  mediaSeasons?: Season[];
  /** Flag the parent's collection segments as TMDB sync did before #514, with its alert. */
  flagged?: { changedSeasons: number[]; restructuredSeasons?: number[] };
  /** The parent's segments as they are now, when no longer what the revision records. */
  movedParentSegments?: Seg[];
  /** The catalog the approval's evidence check read. */
  evidenceCatalog?: string;
}

async function addCollection(
  db: Db,
  input: {
    mediaId: string;
    platform: Platform;
    nativeId: string;
    segments: Seg[];
    current?: Seg[];
    season: number;
    baseline: "tmdb" | "douban";
    targetExternalKey: string;
    evidence: Record<string, unknown>;
    needsReview: boolean;
  },
) {
  const variant = await db
    .insertInto("variants")
    .values({
      media_id: input.mediaId,
      platform: input.platform,
      description: "standard",
      is_default: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const assoc = await db
    .insertInto("associations")
    .values({
      media_id: input.mediaId,
      variant_id: variant.id,
      namespace: input.platform,
      native_id: input.nativeId,
      status: "confirmed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const segments = input.segments.map((seg) => stored(input.season, seg, input.baseline));
  const request = await db
    .insertInto("change_requests")
    .values({
      status: "approved",
      submitter_user_id: EXPLORATION_AGENT_USER_ID,
      media_id: input.mediaId,
      target_external_key: input.targetExternalKey,
      namespace: input.platform,
      raw_native_id: input.nativeId,
      native_id: input.nativeId,
      variant_id: variant.id,
      segments: JSON.stringify(segments),
      evidence: JSON.stringify(input.evidence),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const revision = await db
    .insertInto("association_revisions")
    .values({
      association_id: assoc.id,
      revision_number: 1,
      change_request_id: request.id,
      variant_id: variant.id,
      status: "confirmed",
      segments: JSON.stringify(segments),
      reason: "evidence_gate_passed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("associations")
    .set({ current_revision_id: revision.id })
    .where("id", "=", assoc.id)
    .execute();
  await db
    .updateTable("change_requests")
    .set({ applied_association_id: assoc.id, applied_revision_id: revision.id })
    .where("id", "=", request.id)
    .execute();
  await db
    .insertInto("segments")
    .values(
      (input.current ?? input.segments).map(([start, end, position]) => ({
        association_id: assoc.id,
        season: input.season,
        episode_start: start,
        episode_end: end,
        target_episode_start: position,
        baseline: input.baseline,
        needs_review: input.needsReview,
      })),
    )
    .execute();
}

async function seed(db: Db, c: Case, options: SeedOptions = {}) {
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: c.parent.title,
      original_title: c.parent.title,
      year: c.parent.year,
      seasons: JSON.stringify(options.mediaSeasons ?? c.parent.seasons),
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
      seasons: JSON.stringify([{ season: 1, episodeCount: 0, airYear: c.orphan.year }]),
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
      episode_end: null,
      target_episode_start: 1,
      baseline: "douban",
    })
    .execute();
  const parentEvidence = {
    catalog: {
      namespace: options.evidenceCatalog ?? "tmdb",
      canonicalId: options.evidenceCatalog === undefined ? c.parent.tmdb : "39121871",
      mediaType: "tv",
      title: c.parent.title,
      originalTitle: c.parent.title,
      year: c.parent.year,
      seasons: c.parent.checkedSeasons,
      externalIds: { tmdb: c.parent.tmdb },
    },
  };
  for (const col of c.collections) {
    await addCollection(db, {
      mediaId: parent.id,
      platform: col.platform,
      nativeId: col.nativeId,
      segments: col.parent,
      current: options.movedParentSegments,
      season: c.parent.season,
      baseline: "tmdb",
      targetExternalKey: `tmdb:${c.parent.tmdb}`,
      evidence: parentEvidence,
      needsReview: options.flagged !== undefined,
    });
    await addCollection(db, {
      mediaId: orphan.id,
      platform: col.platform,
      nativeId: col.nativeId,
      segments: col.orphan,
      season: 1,
      baseline: "douban",
      targetExternalKey: `douban:${c.orphan.douban}`,
      evidence: {},
      needsReview: false,
    });
  }
  if (options.flagged) {
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "segments_needs_review",
        media_id: parent.id,
        status: "open",
        details: JSON.stringify({
          reason: "tmdb_season_structure_changed",
          tmdbExternalKey: `tmdb:${c.parent.tmdb}`,
          changedSeasons: options.flagged.changedSeasons,
          ...(options.flagged.restructuredSeasons
            ? { restructuredSeasons: options.flagged.restructuredSeasons }
            : {}),
          flaggedSegmentCount: 1,
          detectedAt: "2026-12-10T04:00:00.000Z",
        }),
      })
      .execute();
  }
  return { parentId: parent.id, orphanId: orphan.id };
}

async function parentFlags(db: Db, mediaId: string) {
  const rows = await db
    .selectFrom("segments as s")
    .innerJoin("associations as a", "a.id", "s.association_id")
    .select("s.needs_review")
    .where("a.media_id", "=", mediaId)
    .where("a.is_external_id", "=", false)
    .execute();
  return rows.map((row) => row.needs_review);
}

async function alerts(db: Db, mediaId: string) {
  return db
    .selectFrom("review_alerts")
    .select(["status", "details", "resolved_by_user_id"])
    .where("media_id", "=", mediaId)
    .where("alert_type", "=", "segments_needs_review")
    .execute();
}

// Catalog exploration passes the parent's TMDB seasons and where the orphan's Douban entry
// premiered on them (ADR 0009): Douban lists no episode count for either orphan, so the premiere
// places it. The dates are illustrative.
const merge = (db: Db, c: Case, source: string, target: string) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: source,
    mediaIdB: target,
    actorUserId: null,
    reason: "exploration_shared_collection",
    targetTmdbSeasons: {
      nativeId: c.parent.tmdb,
      seasons: c.parent.seasons,
      entryPremieres: {
        [source]: {
          season: c.parent.season,
          firstEpisode: 1,
          premiereDate: "2026-01-09",
          airDate: "2026-01-09",
        },
      },
    },
  });

function fakeTmdb(c: Case, seasons: Season[]): TmdbGateway {
  const id = c.parent.tmdb.split(":")[1]!;
  return {
    async fetchMediaSnapshotAndExternalIds() {
      return {
        type: "tv",
        snapshot: {
          title: c.parent.title,
          originalTitle: c.parent.title,
          year: c.parent.year,
          type: "tv",
          seasons,
        },
        externalIds: { tmdb: c.parent.tmdb, imdb: null, tvdb: null, trakt: null },
      };
    },
    async fetchChanges(mediaType: "movie" | "tv", options: { startDate: string; endDate: string }) {
      return {
        mediaType,
        startDate: options.startDate,
        endDate: options.endDate,
        changedIds: mediaType === "tv" ? [id] : [],
        totalPages: 1,
        totalResults: 1,
        pagesFetched: 1,
      };
    },
  } as unknown as TmdbGateway;
}

const sync = (db: Db, c: Case, seasons: Season[]) =>
  runTmdbDailySync(db, createFakeOutboundClient(), {
    now: new Date("2026-12-20T04:00:00.000Z"),
    tmdbGateway: fakeTmdb(c, seasons),
    backfillMissingTrakt: false,
  });

const NOW = new Date("2026-12-20T06:00:00.000Z");

describe("classifySeasonChanges (#514)", () => {
  test("only growth within the same air year counts as grown", () => {
    expect(
      classifySeasonChanges(
        [
          { season: 1, episodeCount: 10, airYear: 2025 },
          { season: 2, episodeCount: 5, airYear: 2026 },
          { season: 3, episodeCount: 8, airYear: 2026 },
          { season: 4, episodeCount: 6, airYear: 2026 },
          { season: 5, episodeCount: 0, airYear: 2026 },
          { season: 6, episodeCount: 4, airYear: 2026 },
        ],
        [
          { season: 1, episodeCount: 10, airYear: 2025 },
          { season: 2, episodeCount: 7, airYear: 2026 },
          { season: 3, episodeCount: 6, airYear: 2026 },
          { season: 4, episodeCount: 9, airYear: 2027 },
          { season: 5, episodeCount: 3, airYear: 2026 },
        ],
      ),
    ).toEqual({
      restructured: [3, 4, 5, 6],
      grown: [{ season: 2, previousEpisodeCount: 5, episodeCount: 7 }],
    });
  });
});

describe("an airing TMDB season that only grows keeps its segments' positions (#514)", () => {
  test.each(CASES)("%s: sync leaves the parent's segments unflagged", async (_, c) => {
    const db = await setupDb();
    const { parentId } = await seed(db, c, { mediaSeasons: c.parent.checkedSeasons });
    const result = await sync(db, c, c.parent.seasons);
    expect(result.tv.refreshedCount).toBe(1);
    expect(result.tv.flaggedSegmentCount).toBe(0);
    expect(await parentFlags(db, parentId)).toEqual(
      c.collections.flatMap((col) => col.parent.map(() => false)),
    );
    expect(await alerts(db, parentId)).toEqual([]);
  });

  test("sync still flags a grown season's segment reaching past the old count", async () => {
    const db = await setupDb();
    // Illustrative: an open end from E4 would be fine, a bounded E1–6 runs past the old 5.
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      mediaSeasons: XIAO_YOU_XIN_SHENG.parent.checkedSeasons,
      movedParentSegments: [[1, 6, 1]],
    });
    const result = await sync(db, XIAO_YOU_XIN_SHENG, XIAO_YOU_XIN_SHENG.parent.seasons);
    expect(result.tv.flaggedSegmentCount).toBe(2);
    expect(await parentFlags(db, parentId)).toEqual([true, true]);
    const [alert] = await alerts(db, parentId);
    expect(alert).toMatchObject({
      status: "open",
      details: {
        reason: "tmdb_season_structure_changed",
        changedSeasons: [2],
        grownSeasons: [{ season: 2, previousEpisodeCount: 5, episodeCount: 7 }],
        restructuredSeasons: [],
      },
    });
  });

  test.each<[string, Season[]]>([
    [
      "fewer episodes",
      [
        { season: 1, episodeCount: 10, airYear: 2025 },
        { season: 2, episodeCount: 4, airYear: 2026 },
      ],
    ],
    [
      "another air year",
      [
        { season: 1, episodeCount: 10, airYear: 2025 },
        { season: 2, episodeCount: 7, airYear: 2027 },
      ],
    ],
    ["the season gone", [{ season: 1, episodeCount: 10, airYear: 2025 }]],
  ])("sync still flags every segment of a season with %s", async (_, seasons) => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      mediaSeasons: XIAO_YOU_XIN_SHENG.parent.checkedSeasons,
    });
    const result = await sync(db, XIAO_YOU_XIN_SHENG, seasons);
    expect(result.tv.flaggedSegmentCount).toBe(2);
    expect(await parentFlags(db, parentId)).toEqual([true, true]);
    const [alert] = await alerts(db, parentId);
    expect(alert?.details).toMatchObject({ restructuredSeasons: [2] });
  });
});

describe("flags set before #514 on a season that only grew are cleared", () => {
  test.each(CASES)(
    "%s: the sweep clears the parent's flags, and the orphan then merges beside them",
    async (_, c) => {
      const db = await setupDb();
      const { parentId, orphanId } = await seed(db, c, {
        flagged: { changedSeasons: [c.parent.season] },
      });
      // Flagged, the parent's positions are unproven: the merge stays blocked, as in production.
      expect(await merge(db, c, orphanId, parentId)).toMatchObject({
        merged: false,
        blockReason: "disjoint_collection_positions",
      });

      const segmentCount = c.collections.reduce((n, col) => n + col.parent.length, 0);
      expect(await clearGrownSeasonSegmentFlags(db, { now: NOW })).toEqual({
        checkedAlerts: 1,
        clearedSegments: segmentCount,
        resolvedAlerts: 1,
      });
      expect(await parentFlags(db, parentId)).toEqual(Array(segmentCount).fill(false));
      const [alert] = await alerts(db, parentId);
      expect(alert).toMatchObject({ status: "resolved", resolved_by_user_id: null });
      expect(alert?.details.grownSeasonClearedSegments).toHaveLength(segmentCount);
      expect(alert?.details.grownSeasonClearedSegments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            season: c.parent.season,
            checkedEpisodeCount: c.parent.checkedSeasons.find((s) => s.season === c.parent.season)!
              .episodeCount,
            episodeCount: c.parent.seasons.find((s) => s.season === c.parent.season)!.episodeCount,
          }),
        ]),
      );

      // Nothing left to clear: a second sweep changes nothing.
      expect(await clearGrownSeasonSegmentFlags(db, { now: NOW })).toEqual({
        checkedAlerts: 0,
        clearedSegments: 0,
        resolvedAlerts: 0,
      });

      expect(await merge(db, c, orphanId, parentId)).toMatchObject({
        merged: true,
        targetMediaId: parentId,
      });
    },
  );

  test.each<[string, SeedOptions]>([
    [
      // Illustrative: TMDB now lists fewer episodes than the approval's check saw.
      "the season now has fewer episodes than when it was checked",
      {
        mediaSeasons: [
          { season: 1, episodeCount: 10, airYear: 2025 },
          { season: 2, episodeCount: 4, airYear: 2026 },
        ],
        flagged: { changedSeasons: [2] },
      },
    ],
    [
      "the season's air year changed",
      {
        mediaSeasons: [
          { season: 1, episodeCount: 10, airYear: 2025 },
          { season: 2, episodeCount: 7, airYear: 2027 },
        ],
        flagged: { changedSeasons: [2] },
      },
    ],
    [
      "the alert recorded more than growth on the season",
      { flagged: { changedSeasons: [2], restructuredSeasons: [2] } },
    ],
    ["the alert names another season", { flagged: { changedSeasons: [1] } }],
    [
      "the segment is no longer what its revision records",
      { flagged: { changedSeasons: [2] }, movedParentSegments: [[1, 4, 1]] },
    ],
    [
      "the approval's evidence read another catalog",
      { flagged: { changedSeasons: [2] }, evidenceCatalog: "douban" },
    ],
  ])("the sweep keeps the flags when %s", async (_, options) => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, options);
    expect((await clearGrownSeasonSegmentFlags(db, { now: NOW })).clearedSegments).toBe(0);
    expect(await parentFlags(db, parentId)).toEqual([true, true]);
    expect((await alerts(db, parentId)).map((a) => a.status)).toEqual(["open"]);
  });

  test("the sweep keeps the flags when the alert's reason is not a TMDB season change", async () => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      flagged: { changedSeasons: [2] },
    });
    await db
      .updateTable("review_alerts")
      .set({ details: JSON.stringify({ reason: "baseline_switched", changedSeasons: [2] }) })
      .where("media_id", "=", parentId)
      .execute();
    expect((await clearGrownSeasonSegmentFlags(db, { now: NOW })).clearedSegments).toBe(0);
    expect(await parentFlags(db, parentId)).toEqual([true, true]);
  });

  test("the sweep keeps the flags of a locked association", async () => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      flagged: { changedSeasons: [2] },
    });
    await db
      .updateTable("associations")
      .set({ locked: true })
      .where("media_id", "=", parentId)
      .where("namespace", "=", "bilibili")
      .execute();
    expect((await clearGrownSeasonSegmentFlags(db, { now: NOW })).clearedSegments).toBe(1);
    expect(await parentFlags(db, parentId)).toContain(true);
    // A flagged segment remains, so the alert stays open.
    expect((await alerts(db, parentId)).map((a) => a.status)).toEqual(["open"]);
  });

  test("a later sync flagging another season keeps the open alert's earlier seasons", async () => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      flagged: { changedSeasons: [2] },
      mediaSeasons: XIAO_YOU_XIN_SHENG.parent.seasons,
    });
    // Illustrative: an S1 segment that a later S1 restructure (10 → 9) flags.
    const bilibili = await db
      .selectFrom("associations")
      .select("id")
      .where("media_id", "=", parentId)
      .where("namespace", "=", "bilibili")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: bilibili.id,
        season: 1,
        episode_start: 1,
        episode_end: 10,
        target_episode_start: 20,
        baseline: "tmdb",
      })
      .execute();
    const result = await sync(db, XIAO_YOU_XIN_SHENG, [
      { season: 1, episodeCount: 9, airYear: 2025 },
      { season: 2, episodeCount: 7, airYear: 2026 },
    ]);
    expect(result.tv.flaggedSegmentCount).toBe(1);
    const [alert] = await alerts(db, parentId);
    expect(alert?.details).toMatchObject({ changedSeasons: [1, 2], restructuredSeasons: [1] });
    // The earlier season's growth-only flags are still cleared; the restructured S1 keeps its.
    expect((await clearGrownSeasonSegmentFlags(db, { now: NOW })).clearedSegments).toBe(2);
    expect((await parentFlags(db, parentId)).filter(Boolean)).toHaveLength(1);
    expect((await alerts(db, parentId)).map((a) => a.status)).toEqual(["open"]);
  });

  test("a growth-only sync does not record growth over an earlier restructure", async () => {
    const db = await setupDb();
    const { parentId } = await seed(db, XIAO_YOU_XIN_SHENG, {
      flagged: { changedSeasons: [2] },
      mediaSeasons: XIAO_YOU_XIN_SHENG.parent.checkedSeasons,
    });
    // TMDB renumbers S2 (5 → 4: every segment already flagged), then it grows to 7.
    await sync(db, XIAO_YOU_XIN_SHENG, [
      { season: 1, episodeCount: 10, airYear: 2025 },
      { season: 2, episodeCount: 4, airYear: 2026 },
    ]);
    expect((await alerts(db, parentId))[0]?.details).toMatchObject({ restructuredSeasons: [2] });
    await db.deleteFrom("sync_state").where("sync_key", "like", "tmdb_changes_%").execute();
    await sync(db, XIAO_YOU_XIN_SHENG, XIAO_YOU_XIN_SHENG.parent.seasons);
    expect((await clearGrownSeasonSegmentFlags(db, { now: NOW })).clearedSegments).toBe(0);
    expect(await parentFlags(db, parentId)).toEqual([true, true]);
  });
});
