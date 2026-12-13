import {
  approveChangeRequestInTransaction,
  createChangeRequest,
  type TmdbMediaFetchResult,
} from "@media-ref/core";
import type { Db, JsonObject } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #445: 豆瓣 39132050 「THIS SYMPHONY MAY CONTAIN HOPE.」 (2026) already stands as its own media.
// The request maps it onto tmdb:movie:1832527 「RAYE: THIS SYMPHONY MAY CONTAIN HOPE.」, which no
// media holds yet; the review agent approved it and explained the title_mismatch (Douban leaves
// out the artist's name). Approval creates the TMDB media and merges the Douban one into it.
const TMDB_ID = "movie:1832527";
const DOUBAN_ID = "39132050";
const DOUBAN_TITLE = "THIS SYMPHONY MAY CONTAIN HOPE.";
const TMDB_TITLE = "RAYE: THIS SYMPHONY MAY CONTAIN HOPE.";
const NOW = new Date("2026-12-13T14:34:41Z");

interface Scenario {
  /** The Douban media's year and type, as it stands. */
  orphanYear?: number;
  orphanType?: "movie" | "tv";
  /** Another TMDB ID the Douban media already holds, confirmed. */
  orphanTmdbId?: string;
  /** The review agent's record, or null when it did not review the request. */
  reviewAgent?: JsonObject | null;
}

const APPROVED_REVIEW: JsonObject = {
  verdict: "approve",
  concluded: "approve",
  reasons: [
    {
      code: "title_mismatch",
      reason:
        "豆瓣标题仅省略片名前的艺人名 RAYE；两条目的片名主体、2026 年份、导演 Rohan Blair-Mangat 和主演 RAYE 一致",
    },
  ],
};

const tmdb: TmdbMediaFetchResult = {
  type: "movie",
  snapshot: {
    type: "movie",
    title: TMDB_TITLE,
    originalTitle: TMDB_TITLE,
    year: 2026,
    seasons: [],
  },
  externalIds: { tmdb: TMDB_ID, imdb: null, tvdb: null, trakt: null },
};

describe("an approved request bridges the titles of the media it merges (#445)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function seed(scenario: Scenario = {}) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const orphanYear = scenario.orphanYear ?? 2026;
    const orphan = await db
      .insertInto("media")
      .values({
        type: scenario.orphanType ?? "movie",
        title: DOUBAN_TITLE,
        original_title: DOUBAN_TITLE,
        year: orphanYear,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: orphan.id,
        namespace: "douban",
        native_id: DOUBAN_ID,
        status: "confirmed",
      })
      .execute();
    const userId = "submitter-445";
    await db
      .insertInto("user")
      .values({
        id: userId,
        name: "Submitter",
        email: "submitter-445@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: userId,
      targetExternalKey: `tmdb:${TMDB_ID}`,
      namespace: "douban",
      nativeId: DOUBAN_ID,
      segments: [],
      initialStatus: "needs_review",
      now: NOW,
    });
    // Learned after submission, which would otherwise refuse the request outright.
    if (scenario.orphanTmdbId)
      await db
        .insertInto("associations")
        .values({
          media_id: orphan.id,
          namespace: "tmdb",
          native_id: scenario.orphanTmdbId,
          is_external_id: true,
          status: "confirmed",
        })
        .execute();

    const reviewAgent = scenario.reviewAgent === undefined ? APPROVED_REVIEW : scenario.reviewAgent;
    const evidence: JsonObject = {
      collection: {
        title: DOUBAN_TITLE,
        originalTitle: DOUBAN_TITLE,
        year: 2026,
        mediaType: "movie",
        aliases: [],
      },
      ...(reviewAgent ? { reviewAgent } : {}),
    };
    const approve = () =>
      db.transaction().execute((trx) =>
        approveChangeRequestInTransaction(trx, {
          changeRequestId: cr.id,
          reviewerUserId: null,
          evidence,
          prefetchedTmdb: tmdb,
          now: NOW,
        }),
      );
    return { db, orphanId: orphan.id, approve };
  }

  async function doubanHolders(db: Db) {
    const rows = await db
      .selectFrom("associations")
      .select("media_id")
      .where("namespace", "=", "douban")
      .where("native_id", "=", DOUBAN_ID)
      .where("status", "!=", "delisted")
      .execute();
    return rows.map((r) => r.media_id);
  }

  async function tmdbHolder(db: Db) {
    const row = await db
      .selectFrom("associations")
      .select("media_id")
      .where("namespace", "=", "tmdb")
      .where("native_id", "=", TMDB_ID)
      .where("is_external_id", "=", true)
      .executeTakeFirst();
    return row?.media_id ?? null;
  }

  async function mergedInto(db: Db, mediaId: string) {
    const row = await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", mediaId)
      .executeTakeFirstOrThrow();
    return row.merged_into_media_id;
  }

  test("RAYE's concert film is approved and the Douban entry joins the TMDB media", async () => {
    const { db, orphanId, approve } = await seed();
    const result = await approve();
    expect(result.changeRequest.status).toBe("approved");
    const canonical = (await mergedInto(db, orphanId)) ?? orphanId;
    expect(result.mediaId).toBe(canonical);
    expect(await tmdbHolder(db)).toBe(canonical);
    expect(await doubanHolders(db)).toEqual([canonical]);
  });

  test.each<[string, Scenario, string]>([
    ["without the review agent's title_mismatch reason", { reviewAgent: null }, "title_mismatch"],
    [
      "with a reason for another conflict only",
      {
        reviewAgent: {
          ...APPROVED_REVIEW,
          reasons: [{ code: "year_mismatch", reason: "上映年份不同" }],
        },
      },
      "title_mismatch",
    ],
    ["with the Douban media two years off", { orphanYear: 2024 }, "year_mismatch"],
    ["with the Douban media a series", { orphanType: "tv" }, "type_mismatch"],
    [
      "with the Douban media holding another TMDB movie",
      { orphanTmdbId: "movie:999999" },
      "conflicting_external_id:tmdb",
    ],
  ])("%s, the merge is still refused", async (_name, scenario, blockReason) => {
    const { db, orphanId, approve } = await seed(scenario);
    await expect(approve()).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      mergeBlockReason: blockReason,
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await doubanHolders(db)).toEqual([orphanId]);
  });
});
