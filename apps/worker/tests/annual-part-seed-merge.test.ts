import {
  convergeDuplicateMedia,
  mergeMediaInTx,
  placeCatalogEntrySeason,
  verifyAndAutoMergeDuplicateMedia,
  verifyAndAutoMergeDuplicateMediaInTx,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #317: production state on 2026-12-05. 大主宰 b4acc789 holds tv:226045, which TMDB numbers on
// through every 年番 in one S1 (157 集 from 2023). The seed import left a Douban entry of another
// work on it: 34450859, 「大主宰」 (2019, 2D, 12 集), unconfirmed, without a count, S1 E1–open.
const TMDB = "tv:226045";
const SEASONS = [{ season: 1, episodeCount: 157, airYear: 2023 }];
const SEED = "34450859";
const PARTS = [
  { title: "大主宰 年番1", year: 2023, douban: "35517453", firstEpisode: 1 },
  { title: "大主宰 年番2", year: 2026, douban: "36882237", firstEpisode: 53 },
  { title: "大主宰 年番3", year: 2026, douban: "38589203", firstEpisode: 105 },
] as const;
type Part = (typeof PARTS)[number];

const handles: TestDbHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

async function seed(options: { seedStatus?: "seed_unconfirmed" | "confirmed"; seedId?: string }) {
  const testDb = await createTestDb();
  handles.push(testDb);
  const db = testDb.writeDb;
  const parent = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "大主宰",
      original_title: "大主宰",
      year: 2023,
      seasons: JSON.stringify(SEASONS),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "tmdb",
      native_id: TMDB,
      is_external_id: true,
      status: "confirmed",
    })
    .execute();
  const seedRow = await db
    .insertInto("associations")
    .values({
      media_id: parent.id,
      namespace: "douban",
      native_id: options.seedId ?? SEED,
      status: options.seedStatus ?? "seed_unconfirmed",
      needs_review: true,
      episode_count: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const seedSegment = {
    season: 1,
    episodeStart: 1,
    episodeEnd: null,
    targetEpisodeStart: 1,
    baseline: "tmdb",
  };
  const rev = await db
    .insertInto("association_revisions")
    .values({
      association_id: seedRow.id,
      revision_number: 1,
      status: options.seedStatus ?? "seed_unconfirmed",
      segments: JSON.stringify([seedSegment]),
      reason: "seed_import:wikidata",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("associations")
    .set({ current_revision_id: rev.id })
    .where("id", "=", seedRow.id)
    .execute();
  await db
    .insertInto("segments")
    .values({
      association_id: seedRow.id,
      season: 1,
      episode_start: 1,
      episode_end: null,
      target_episode_start: 1,
      baseline: "tmdb",
    })
    .execute();
  const seedAlert = await db
    .insertInto("review_alerts")
    .values({
      alert_type: "seed_evidence_failed",
      media_id: parent.id,
      association_id: seedRow.id,
      status: "open",
      details: JSON.stringify({ namespace: "douban", nativeId: SEED }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const orphans = new Map<Part["douban"], { mediaId: string; associationId: string }>();
  for (const part of PARTS) {
    const media = await db
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "douban",
        title: part.title,
        original_title: part.title,
        year: part.year,
        seasons: JSON.stringify([{ season: 1, episodeCount: 52, airYear: part.year }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assoc = await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace: "douban",
        native_id: part.douban,
        status: "confirmed",
        episode_count: 52,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: assoc.id,
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    orphans.set(part.douban, { mediaId: media.id, associationId: assoc.id });
  }
  return { db, parentId: parent.id, seedId: seedRow.id, seedAlertId: seedAlert.id, orphans };
}

type Ctx = Awaited<ReturnType<typeof seed>>;

/** As exploration and the alert retry merge it: a later 年番 with its verified range (#241). */
const mergePart = (ctx: Ctx, part: Part) => {
  const orphan = ctx.orphans.get(part.douban)!;
  return verifyAndAutoMergeDuplicateMedia(ctx.db, {
    mediaIdA: orphan.mediaId,
    mediaIdB: ctx.parentId,
    actorUserId: null,
    reason: "test_317",
    ...(part.firstEpisode > 1
      ? {
          catalogEntryPlacement: {
            mediaId: orphan.mediaId,
            season: 1,
            firstEpisode: part.firstEpisode,
          },
        }
      : {}),
    targetTmdbSeasons: { nativeId: TMDB, seasons: SEASONS },
  });
};

async function segmentsOf(db: Db, associationId: string) {
  return db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
    .where("association_id", "=", associationId)
    .orderBy("episode_start")
    .execute();
}
const seg = (start: number, end: number | null) => ({
  season: 1,
  episode_start: start,
  episode_end: end,
  baseline: "tmdb",
  needs_review: false,
});
async function mergedInto(db: Db, mediaId: string) {
  const row = await db
    .selectFrom("media")
    .select("merged_into_media_id")
    .where("id", "=", mediaId)
    .executeTakeFirstOrThrow();
  return row.merged_into_media_id;
}

async function expectSeedDelisted(ctx: Ctx, sourceMediaId: string) {
  const row = await ctx.db
    .selectFrom("associations")
    .select(["status", "media_id", "current_revision_id"])
    .where("id", "=", ctx.seedId)
    .executeTakeFirstOrThrow();
  expect(row).toMatchObject({ status: "delisted", media_id: ctx.parentId });
  expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([]);
  const revisions = await ctx.db
    .selectFrom("association_revisions")
    .select(["id", "revision_number", "status", "segments", "reason"])
    .where("association_id", "=", ctx.seedId)
    .orderBy("revision_number")
    .execute();
  // The seed's own revision keeps its segments; the new one says which merge displaced it.
  expect(revisions).toMatchObject([
    { revision_number: 1, status: "seed_unconfirmed", segments: [{ episodeStart: 1 }] },
    {
      revision_number: 2,
      status: "delisted",
      segments: [],
      reason: `media_merge_displaced_unconfirmed_seed:${sourceMediaId}`,
    },
  ]);
  expect(row.current_revision_id).toBe(revisions[1]!.id);
  const alert = await ctx.db
    .selectFrom("review_alerts")
    .select("status")
    .where("id", "=", ctx.seedAlertId)
    .executeTakeFirstOrThrow();
  expect(alert.status).toBe("resolved");
}

describe("an unconfirmed seed on the parent doesn't hold back its 年番 (#317)", () => {
  test("年番1 is the start of the parent's only season that began in its year", () => {
    const entry = (title: string, airYear = 2023) => ({
      baseline: "douban" as const,
      seasons: [{ season: 1, episodeCount: 52, airYear }],
      title,
    });
    const parent = { baseline: "tmdb" as const, seasons: SEASONS };
    const placed = { season: 1, rule: "first_annual_part", entryEpisodes: 52 };
    expect(placeCatalogEntrySeason(entry("大主宰 年番1"), parent)).toEqual(placed);
    expect(placeCatalogEntrySeason(entry("大主宰 年番一"), parent)).toEqual(placed);
    // A later 年番 needs its verified range; another year, or a parent with more seasons, no rule.
    expect(placeCatalogEntrySeason(entry("大主宰 年番2"), parent)).toBeNull();
    expect(placeCatalogEntrySeason(entry("大主宰"), parent)).toBeNull();
    expect(placeCatalogEntrySeason(entry("大主宰 年番1", 2024), parent)).toBeNull();
    expect(
      placeCatalogEntrySeason(entry("大主宰 年番1"), {
        baseline: "tmdb",
        seasons: [...SEASONS, { season: 2, episodeCount: 52, airYear: 2026 }],
      }),
    ).toBeNull();
  });

  test.each([
    ["as they were explored: 年番3, 年番2, 年番1", [2, 1, 0]],
    ["年番1 first", [0, 1, 2]],
  ] as const)("年番1–3 merge onto S1 E1–52 / E53–104 / E105–156, %s", async (_, order) => {
    const ctx = await seed({});
    const first = PARTS[order[0]];
    for (const i of order) {
      const part = PARTS[i];
      const orphan = ctx.orphans.get(part.douban)!;
      expect(await mergePart(ctx, part)).toMatchObject({
        merged: true,
        sourceMediaId: orphan.mediaId,
        targetMediaId: ctx.parentId,
      });
      expect(await mergedInto(ctx.db, orphan.mediaId)).toBe(ctx.parentId);
    }
    for (const part of PARTS)
      expect(await segmentsOf(ctx.db, ctx.orphans.get(part.douban)!.associationId)).toEqual([
        seg(part.firstEpisode, part.firstEpisode + 51),
      ]);
    // The first merge delisted the seed; it no longer claims S1 E1–open on the parent.
    await expectSeedDelisted(ctx, ctx.orphans.get(first.douban)!.mediaId);
  });

  test("a confirmed entry's open end on the parent still blocks the 年番 it overlaps", async () => {
    const ctx = await seed({ seedStatus: "confirmed" });
    for (const part of PARTS) {
      expect(await mergePart(ctx, part)).toMatchObject({
        merged: false,
        blockReason: "conflicting_catalog_association:douban",
      });
      expect(await mergedInto(ctx.db, ctx.orphans.get(part.douban)!.mediaId)).toBeNull();
    }
    expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([seg(1, null)]);
  });

  test("a seed that is the merged entry itself is confirmed by the merge, not delisted", async () => {
    const ctx = await seed({ seedId: PARTS[0].douban });
    expect(await mergePart(ctx, PARTS[0])).toMatchObject({ merged: true });
    const row = await ctx.db
      .selectFrom("associations")
      .select("status")
      .where("id", "=", ctx.seedId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("confirmed");
    expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([seg(1, 52)]);
  });

  test("an entry placed on no season leaves the seed and the merge as they were", async () => {
    const ctx = await seed({});
    // 年番1 of another year: no rule places it, so its own season 1 says nothing of positions.
    await ctx.db
      .updateTable("media")
      .set({ seasons: JSON.stringify([{ season: 1, episodeCount: 52, airYear: 2022 }]) })
      .where("id", "=", ctx.orphans.get(PARTS[0].douban)!.mediaId)
      .execute();
    expect(await mergePart(ctx, PARTS[0])).toMatchObject({ merged: false });
    const row = await ctx.db
      .selectFrom("associations")
      .select("status")
      .where("id", "=", ctx.seedId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("seed_unconfirmed");
    expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([seg(1, null)]);
  });

  test("a seed confirmed after the check aborts the merge instead of being skipped", async () => {
    const ctx = await seed({});
    const part = PARTS[1];
    const orphan = ctx.orphans.get(part.douban)!;
    const result = await ctx.db.transaction().execute((trx) =>
      verifyAndAutoMergeDuplicateMediaInTx(
        trx,
        {
          mediaIdA: orphan.mediaId,
          mediaIdB: ctx.parentId,
          actorUserId: null,
          reason: "test_317",
          catalogEntryPlacement: { mediaId: orphan.mediaId, season: 1, firstEpisode: 53 },
          targetTmdbSeasons: { nativeId: TMDB, seasons: SEASONS },
        },
        // The seed check confirms the seed between the eligibility check and the merge.
        async (trx) => {
          await trx
            .updateTable("associations")
            .set({ status: "confirmed" })
            .where("id", "=", ctx.seedId)
            .execute();
          return null;
        },
      ),
    );
    expect(result).toMatchObject({
      merged: false,
      blockReason: "displaced_seed_changed",
      details: { displacedSeedAssociationIds: [ctx.seedId] },
    });
    expect(await mergedInto(ctx.db, orphan.mediaId)).toBeNull();
    const row = await ctx.db
      .selectFrom("associations")
      .select("status")
      .where("id", "=", ctx.seedId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("confirmed");
    expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([seg(1, null)]);
    expect(await segmentsOf(ctx.db, orphan.associationId)).toMatchObject([
      { season: 1, episode_start: 1, baseline: "douban" },
    ]);
  });

  test("mergeMediaInTx refuses a seed to delist that is no longer one, before writing", async () => {
    const ctx = await seed({ seedStatus: "confirmed" });
    const orphan = ctx.orphans.get(PARTS[1].douban)!;
    await expect(
      ctx.db.transaction().execute((trx) =>
        mergeMediaInTx(trx, {
          sourceMediaId: orphan.mediaId,
          targetMediaId: ctx.parentId,
          actorUserId: null,
          targetSeason: 1,
          targetEpisodeStart: 53,
          displacedSeedAssociationIds: [ctx.seedId],
        }),
      ),
    ).rejects.toMatchObject({ code: "DISPLACED_SEED_CHANGED", status: 409 });
    expect(await mergedInto(ctx.db, orphan.mediaId)).toBeNull();
    expect(await segmentsOf(ctx.db, ctx.seedId)).toEqual([seg(1, null)]);
  });

  test("convergence retries 年番2's open alert, with its saved range, and merges it", async () => {
    const ctx = await seed({});
    const part = PARTS[1];
    const orphan = ctx.orphans.get(part.douban)!;
    const alert = await ctx.db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphan.mediaId,
        status: "open" as const,
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: TMDB,
          otherMediaId: ctx.parentId,
          matchedBy: { identityChain: "title" },
          catalogEntryPlacement: { mediaId: orphan.mediaId, season: 1, firstEpisode: 53 },
          autoMergeBlockedReason: "conflicting_catalog_association:douban",
          autoMergeCheckedAt: "2026-12-05T14:56:45.000Z",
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
            title: "大主宰",
            originalTitle: "大主宰",
            year: 2023,
            seasons: SEASONS,
          },
          externalIds: { tmdb: TMDB, imdb: null, tvdb: null, trakt: null },
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      async fetchSeasonEpisodes() {
        return [{ episode: 53, title: "无尽火域", airDate: "2026-01-09" }];
      },
      fetchEpisodeImdbId: unexpected,
    };
    const result = await convergeDuplicateMedia(ctx.db, {
      now: new Date("2026-12-06T15:00:00Z"),
      tmdbGateway: gateway,
    });
    expect(result.mergedPairs).toEqual([
      expect.objectContaining({ sourceMediaId: orphan.mediaId, targetMediaId: ctx.parentId }),
    ]);
    expect(await segmentsOf(ctx.db, orphan.associationId)).toEqual([seg(53, 104)]);
    await expectSeedDelisted(ctx, orphan.mediaId);
    const row = await ctx.db
      .selectFrom("review_alerts")
      .select("status")
      .where("id", "=", alert.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("resolved");
  });
});
