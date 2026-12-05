import type { Db } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { reopenDemandsAfterRevokeInTx } from "../src/demands.ts";
import { revokeChangeRequestInTx } from "../src/media-service.ts";
import { moveAssociationSegments } from "../src/segment-correction.ts";

const handles: TestDbHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

interface Run {
  season: number;
  episodeStart: number;
  episodeEnd: number;
}

function stored(run: Run) {
  return {
    season: run.season,
    episodeStart: run.episodeStart,
    episodeEnd: run.episodeEnd,
    targetEpisodeStart: 1,
    baseline: "tmdb" as const,
    nonLinear: false,
    needsReview: false,
  };
}

async function setup() {
  const handle = await createTestDb();
  handles.push(handle);
  const db = handle.writeDb;
  await db
    .insertInto("user")
    .values([
      { id: "submitter", name: "Submitter", email: "s@example.test", emailVerified: true },
      { id: "reviewer", name: "Reviewer", email: "r@example.test", emailVerified: true },
    ])
    .execute();
  const media = await db
    .insertInto("media")
    .values({
      type: "tv",
      title: "Correction provenance",
      baseline: "tmdb",
      seasons: JSON.stringify([
        { season: 1, episodeCount: 10, airYear: 2020 },
        { season: 2, episodeCount: 10, airYear: 2021 },
        { season: 7, episodeCount: 10, airYear: 2026 },
      ]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const association = await db
    .insertInto("associations")
    .values({ media_id: media.id, namespace: "douban", native_id: "1001", status: "confirmed" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { db, mediaId: media.id, associationId: association.id };
}

/** Records an approved change request as the association's next revision, as approval does. */
async function approve(
  db: Db,
  ctx: { mediaId: string; associationId: string },
  run: Run,
): Promise<{ changeRequestId: string; revisionId: string }> {
  const segments = [stored(run)];
  const cr = await db
    .insertInto("change_requests")
    .values({
      status: "approved",
      submitter_user_id: "submitter",
      media_id: ctx.mediaId,
      target_external_key: ctx.mediaId,
      namespace: "douban",
      raw_native_id: "1001",
      native_id: "1001",
      segments: JSON.stringify(segments),
      applied_association_id: ctx.associationId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const last = await db
    .selectFrom("association_revisions")
    .select("revision_number")
    .where("association_id", "=", ctx.associationId)
    .orderBy("revision_number", "desc")
    .executeTakeFirst();
  const revision = await db
    .insertInto("association_revisions")
    .values({
      association_id: ctx.associationId,
      revision_number: (last?.revision_number ?? 0) + 1,
      change_request_id: cr.id,
      status: "confirmed",
      segments: JSON.stringify(segments),
      reason: "approved",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("change_requests")
    .set({ applied_revision_id: revision.id })
    .where("id", "=", cr.id)
    .execute();
  await db.deleteFrom("segments").where("association_id", "=", ctx.associationId).execute();
  await db
    .insertInto("segments")
    .values({
      association_id: ctx.associationId,
      season: run.season,
      episode_start: run.episodeStart,
      episode_end: run.episodeEnd,
      target_episode_start: 1,
      baseline: "tmdb",
    })
    .execute();
  await db
    .updateTable("associations")
    .set({ current_revision_id: revision.id })
    .where("id", "=", ctx.associationId)
    .execute();
  return { changeRequestId: cr.id, revisionId: revision.id };
}

async function revoke(db: Db, changeRequestId: string) {
  return db.transaction().execute((trx) =>
    revokeChangeRequestInTx(trx, {
      changeRequestId,
      reviewerUserId: "reviewer",
      reason: "revoked",
      evidence: {},
      now: new Date(),
    }),
  );
}

async function state(db: Db, associationId: string) {
  const association = await db
    .selectFrom("associations")
    .select("status")
    .where("id", "=", associationId)
    .executeTakeFirstOrThrow();
  const segments = await db
    .selectFrom("segments")
    .select(["season", "episode_start", "episode_end"])
    .where("association_id", "=", associationId)
    .orderBy("season")
    .execute();
  return { status: association.status, segments };
}

describe("segment corrections keep approval provenance (#212)", () => {
  test("the review agent can still revoke an approval after its segments were moved", async () => {
    const ctx = await setup();
    const { db, associationId } = ctx;
    const approved = await approve(db, ctx, { season: 1, episodeStart: 1, episodeEnd: 8 });

    const moved = await moveAssociationSegments(db, {
      associationId,
      fromSeason: 1,
      toSeason: 2,
      actorUserId: "reviewer",
      reason: "season 2, not season 1",
    });
    const correction = await db
      .selectFrom("association_revisions")
      .select(["change_request_id", "restored_from_revision_id"])
      .where("id", "=", moved.revisionId)
      .executeTakeFirstOrThrow();
    expect(correction).toEqual({
      change_request_id: null,
      restored_from_revision_id: approved.revisionId,
    });

    const revoked = await revoke(db, approved.changeRequestId);
    expect(revoked.changeRequest.status).toBe("rejected");
    expect(revoked.deletedSeasons).toEqual([2]);
    expect((await state(db, associationId)).status).toBe("delisted");
  });

  test("revoking a later approval restores the corrected segments, not the pre-move ones", async () => {
    const ctx = await setup();
    const { db, associationId } = ctx;
    const first = await approve(db, ctx, { season: 1, episodeStart: 1, episodeEnd: 8 });
    await moveAssociationSegments(db, {
      associationId,
      fromSeason: 1,
      toSeason: 2,
      actorUserId: "reviewer",
      reason: "season 2, not season 1",
    });
    const second = await approve(db, ctx, { season: 2, episodeStart: 1, episodeEnd: 10 });

    await revoke(db, second.changeRequestId);
    expect(await state(db, associationId)).toEqual({
      status: "confirmed",
      segments: [{ season: 2, episode_start: 1, episode_end: 8 }],
    });
    const latest = await db
      .selectFrom("association_revisions")
      .select("restored_from_revision_id")
      .where("association_id", "=", associationId)
      .orderBy("revision_number", "desc")
      .executeTakeFirstOrThrow();
    expect(latest.restored_from_revision_id).toBe(first.revisionId);

    // The first approval is still revocable through the restore that points at it.
    await revoke(db, first.changeRequestId);
    expect((await state(db, associationId)).status).toBe("delisted");
  });
});

describe("moving segments rechecks demand coverage (#228)", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  async function catalogDemand(
    db: Db,
    mediaId: string,
    season: number,
    status: "fulfilled" | "open",
  ) {
    return db
      .insertInto("demands")
      .values({
        media_id: mediaId,
        season,
        namespace_group: "catalog",
        status,
        not_found_count: 2,
        next_eligible_at: new Date("2030-01-01T00:00:00Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  }

  async function demand(db: Db, id: string) {
    return db
      .selectFrom("demands")
      .select(["status", "not_found_count", "next_eligible_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  }

  /** Douban 1001 is the only confirmed catalog association on season 1, whose demand is fulfilled. */
  async function setupCoverage() {
    const ctx = await setup();
    await ctx.db
      .insertInto("associations")
      .values({
        media_id: ctx.mediaId,
        namespace: "tmdb",
        native_id: "tv:228",
        status: "confirmed",
        is_external_id: true,
      })
      .execute();
    await approve(ctx.db, ctx, { season: 1, episodeStart: 1, episodeEnd: 8 });
    const season1 = await catalogDemand(ctx.db, ctx.mediaId, 1, "fulfilled");
    const season7 = await catalogDemand(ctx.db, ctx.mediaId, 7, "open");
    return { ...ctx, season1: season1.id, season7: season7.id };
  }

  function moveToSeason7(db: Db, associationId: string) {
    return moveAssociationSegments(db, {
      associationId,
      fromSeason: 1,
      toSeason: 7,
      actorUserId: "reviewer",
      reason: "season 7, not season 1",
      now,
    });
  }

  test("the season its only covering association left is explorable again", async () => {
    const { db, associationId, season1, season7 } = await setupCoverage();

    await moveToSeason7(db, associationId);

    // Nothing was looked for and missed: open now, without another not-found round.
    expect(await demand(db, season1)).toEqual({
      status: "open",
      not_found_count: 2,
      next_eligible_at: now,
    });
    expect((await demand(db, season7)).status).toBe("fulfilled");
  });

  test("the season stays fulfilled while another association still covers it", async () => {
    const { db, mediaId, associationId, season1 } = await setupCoverage();
    const other = await db
      .insertInto("associations")
      .values({ media_id: mediaId, namespace: "douban", native_id: "2002", status: "confirmed" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: other.id,
        season: 1,
        episode_start: 9,
        episode_end: 10,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();

    await moveToSeason7(db, associationId);

    expect((await demand(db, season1)).status).toBe("fulfilled");
  });
});

describe("moving or revoking a Douban subject rechecks platform coverage (#232, #238)", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  async function platformDemand(
    db: Db,
    mediaId: string,
    season: number,
    status: "fulfilled" | "open",
  ) {
    const row = await db
      .insertInto("demands")
      .values({
        media_id: mediaId,
        season,
        namespace_group: "platform",
        status,
        not_found_count: 2,
        next_eligible_at: new Date("2030-01-01T00:00:00Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function bilibiliOnSeason(db: Db, mediaId: string, season: number) {
    const variant = await db
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "bilibili", description: `season ${season}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const association = await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "bilibili",
        native_id: `ss${season}`,
        variant_id: variant.id,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: association.id,
        season,
        episode_start: 1,
        episode_end: 10,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();
  }

  async function demand(db: Db, id: string) {
    return db
      .selectFrom("demands")
      .select(["status", "not_found_count", "next_eligible_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  }

  /**
   * Bilibili covers seasons 1 and 7. Douban 1001, on season 1, lists iQIYI too, so season 1's
   * platform demand is still open while season 7's is fulfilled.
   */
  async function setupPlatformCoverage() {
    const ctx = await setup();
    await ctx.db
      .updateTable("associations")
      .set({ listed_platforms: ["bilibili", "iqiyi"] })
      .where("id", "=", ctx.associationId)
      .execute();
    await approve(ctx.db, ctx, { season: 1, episodeStart: 1, episodeEnd: 8 });
    await bilibiliOnSeason(ctx.db, ctx.mediaId, 1);
    await bilibiliOnSeason(ctx.db, ctx.mediaId, 7);
    const season1 = await platformDemand(ctx.db, ctx.mediaId, 1, "open");
    const season7 = await platformDemand(ctx.db, ctx.mediaId, 7, "fulfilled");
    return { ...ctx, season1, season7 };
  }

  test("the listed platforms follow the subject to its new season", async () => {
    const { db, associationId, season1, season7 } = await setupPlatformCoverage();

    await moveAssociationSegments(db, {
      associationId,
      fromSeason: 1,
      toSeason: 7,
      actorUserId: "reviewer",
      reason: "season 7, not season 1",
      now,
    });

    // Season 7 now wants iQIYI as well: explorable now, without another not-found round.
    expect(await demand(db, season7)).toEqual({
      status: "open",
      not_found_count: 2,
      next_eligible_at: now,
    });
    // Season 1 no longer wants iQIYI; Bilibili alone covers it.
    expect((await demand(db, season1)).status).toBe("fulfilled");
  });

  test("revoking the subject's approval fulfils the platform demands only its list kept open (#238)", async () => {
    const { db, mediaId, season1, season7 } = await setupPlatformCoverage();
    const approved = await db
      .selectFrom("change_requests")
      .select("id")
      .where("media_id", "=", mediaId)
      .executeTakeFirstOrThrow();

    // As the review agent's revoke does: take the approval back, then recheck the demands.
    await db.transaction().execute(async (trx) => {
      const { deletedSeasons } = await revokeChangeRequestInTx(trx, {
        changeRequestId: approved.id,
        reviewerUserId: "reviewer",
        reason: "revoked",
        evidence: {},
        now,
      });
      await reopenDemandsAfterRevokeInTx(trx, {
        mediaId,
        seasons: deletedSeasons,
        namespace: "douban",
        now,
      });
    });

    // Season 1 no longer wants iQIYI; Bilibili alone covers it.
    expect((await demand(db, season1)).status).toBe("fulfilled");
    expect((await demand(db, season7)).status).toBe("fulfilled");
  });

  test("revoking a later approval reopens the platform demands of the season it restores (#244)", async () => {
    const { db, mediaId, associationId, season1, season7 } = await setupPlatformCoverage();
    // A later approval moved the subject to season 7: Bilibili alone fulfilled season 1, and
    // season 7 wanted iQIYI too.
    const later = await approve(
      db,
      { mediaId, associationId },
      { season: 7, episodeStart: 1, episodeEnd: 10 },
    );
    await db
      .updateTable("demands")
      .set({ status: "fulfilled" })
      .where("id", "=", season1)
      .execute();
    await db.updateTable("demands").set({ status: "open" }).where("id", "=", season7).execute();

    // As the review agent's revoke does: take the approval back, then recheck the demands.
    await db.transaction().execute(async (trx) => {
      const { deletedSeasons, restoredSeasons } = await revokeChangeRequestInTx(trx, {
        changeRequestId: later.changeRequestId,
        reviewerUserId: "reviewer",
        reason: "revoked",
        evidence: {},
        now,
      });
      expect({ deletedSeasons, restoredSeasons }).toEqual({
        deletedSeasons: [7],
        restoredSeasons: [1],
      });
      await reopenDemandsAfterRevokeInTx(trx, {
        mediaId,
        seasons: deletedSeasons,
        restoredSeasons,
        namespace: "douban",
        now,
      });
    });

    // The subject is back on season 1, which wants iQIYI again: explorable now, without another
    // not-found round.
    expect(await demand(db, season1)).toEqual({
      status: "open",
      not_found_count: 2,
      next_eligible_at: now,
    });
    // Season 7 no longer wants iQIYI; Bilibili alone covers it.
    expect((await demand(db, season7)).status).toBe("fulfilled");
  });
});

describe("moving an entry recorded in another baseline (#309)", () => {
  /** Douban 1001 on its own S1 E1–10 / douban, as older code left later seasons' entries. */
  async function legacy() {
    const ctx = await setup();
    await ctx.db
      .insertInto("segments")
      .values({
        association_id: ctx.associationId,
        season: 1,
        episode_start: 1,
        episode_end: 10,
        target_episode_start: 1,
        baseline: "douban",
      })
      .execute();
    const revision = await ctx.db
      .insertInto("association_revisions")
      .values({
        association_id: ctx.associationId,
        revision_number: 1,
        status: "confirmed",
        segments: JSON.stringify([
          { ...stored({ season: 1, episodeStart: 1, episodeEnd: 10 }), baseline: "douban" },
        ]),
        reason: "initial_catalog_target",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.db
      .updateTable("associations")
      .set({ current_revision_id: revision.id })
      .where("id", "=", ctx.associationId)
      .execute();
    const addSibling = async (nativeId: string, baseline: "tmdb" | "douban") => {
      const row = await ctx.db
        .insertInto("associations")
        .values({
          media_id: ctx.mediaId,
          namespace: "douban",
          native_id: nativeId,
          status: "confirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await ctx.db
        .insertInto("segments")
        .values({
          association_id: row.id,
          season: 1,
          episode_start: 1,
          episode_end: 10,
          target_episode_start: 1,
          baseline,
        })
        .execute();
    };
    return { ...ctx, revisionId: revision.id, addSibling };
  }

  const toTmdbS1 = (associationId: string, extra: Record<string, unknown> = {}) => ({
    associationId,
    fromSeason: 1,
    toSeason: 1,
    actorUserId: null,
    reason: "its own season 1 is TMDB's season 1",
    ...extra,
  });

  test("another entry left on its own season 1 / douban does not block a move onto TMDB S1", async () => {
    const { db, associationId, addSibling } = await legacy();
    await addSibling("2002", "douban");

    const moved = await moveAssociationSegments(db, toTmdbS1(associationId));
    expect(moved.segments).toMatchObject([{ season: 1, baseline: "tmdb", needsReview: false }]);
  });

  test("an entry on TMDB S1 still does", async () => {
    const { db, associationId, addSibling } = await legacy();
    await addSibling("2002", "tmdb");

    await expect(moveAssociationSegments(db, toTmdbS1(associationId))).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
    });
  });

  test("a job's move checks the revision it read and leaves a locked association alone", async () => {
    const { db, associationId, revisionId } = await legacy();
    await expect(
      moveAssociationSegments(db, toTmdbS1(associationId, { expectedRevisionId: null })),
    ).rejects.toMatchObject({ code: "ASSOCIATION_CHANGED" });
    await db
      .updateTable("associations")
      .set({ locked: true })
      .where("id", "=", associationId)
      .execute();
    await expect(
      moveAssociationSegments(
        db,
        toTmdbS1(associationId, { expectedRevisionId: revisionId, refuseLocked: true }),
      ),
    ).rejects.toMatchObject({ code: "ASSOCIATION_LOCKED" });
    // A move with no account behind it still writes a revision.
    await db
      .updateTable("associations")
      .set({ locked: false })
      .where("id", "=", associationId)
      .execute();
    const moved = await moveAssociationSegments(
      db,
      toTmdbS1(associationId, { expectedRevisionId: revisionId, refuseLocked: true }),
    );
    const revision = await db
      .selectFrom("association_revisions")
      .select(["actor_user_id", "reason", "restored_from_revision_id"])
      .where("id", "=", moved.revisionId)
      .executeTakeFirstOrThrow();
    expect(revision).toEqual({
      actor_user_id: null,
      reason: "its own season 1 is TMDB's season 1",
      restored_from_revision_id: null,
    });
  });
});
