import { describe, expect, test } from "vite-plus/test";
import { createTestDb } from "@media-ref/db/testing";
import { sql } from "kysely";
import {
  computeDemandTargetsForRead,
  isMediaDemandCoveredInTx,
  isNamespaceCoveredInTx,
  mergeExternalKeyDemandsIntoMedia,
  missingListedPlatforms,
  scheduleExplorationJobs,
} from "../src/index.ts";
import { lockDemandWithExternalKeyDemandsInTx } from "../src/demands.ts";
import type { QueryMediaByKeyResult } from "../src/read-media.ts";

// Only the fields demand targeting reads.
function readResult(
  externalIds: Array<{ namespace: string; nativeId: string }>,
): QueryMediaByKeyResult {
  return {
    kind: "ok",
    key: "douban:1292000",
    items: [
      {
        document: {
          media: { id: "m1", type: "movie", snapshot: { seasons: [] } },
          externalIds,
          associations: [
            {
              namespace: "douban",
              nativeId: "1292000",
              status: "confirmed",
              unconfirmed: false,
              segments: [],
            },
          ],
        },
        matchedAssociationId: null,
      },
    ],
  } as unknown as QueryMediaByKeyResult;
}

describe("catalog-group demand", () => {
  test("a Douban association without the TMDB external ID is still a gap", () => {
    const targets = computeDemandTargetsForRead({
      rawKey: "douban:1292000",
      queryResult: readResult([{ namespace: "imdb", nativeId: "tt0137523" }]),
      namespaceGroup: "catalog",
    });
    expect(targets).toEqual([
      { kind: "media", mediaId: "m1", season: null, namespaceGroup: "catalog", delta: 1 },
    ]);
  });

  test("with the TMDB external ID the media is covered", () => {
    expect(
      computeDemandTargetsForRead({
        rawKey: "douban:1292000",
        queryResult: readResult([{ namespace: "tmdb", nativeId: "movie:550" }]),
        namespaceGroup: "catalog",
      }),
    ).toEqual([]);
  });

  test("a TMDB segment association does not cover it: only Douban or Bangumi do", () => {
    const queryResult = readResult([{ namespace: "tmdb", nativeId: "movie:550" }]);
    const [doc] = (
      queryResult as unknown as { items: Array<{ document: { associations: unknown[] } }> }
    ).items;
    doc!.document.associations = [
      { namespace: "tmdb", nativeId: "movie:550", status: "confirmed", segments: [] },
    ];
    expect(
      computeDemandTargetsForRead({
        rawKey: "tmdb:movie:550",
        queryResult,
        namespaceGroup: "catalog",
      }),
    ).toEqual([
      { kind: "media", mediaId: "m1", season: null, namespaceGroup: "catalog", delta: 1 },
    ]);
  });
});

describe("external-key demand keys", () => {
  test("an upper-case IMDb read records demand under the stored lower-case key", () => {
    expect(
      computeDemandTargetsForRead({
        rawKey: "imdb:TT0903747",
        queryResult: { kind: "not_found", key: "imdb:TT0903747" },
        namespaceGroup: "platform",
      }),
    ).toMatchObject([{ kind: "external_key", externalKey: "imdb:tt0903747" }]);
  });
});

describe("platform coverage with a Douban subject (#130)", () => {
  const row = (namespace: string, seasons: number[], listedPlatforms: string[] | null = null) => ({
    namespace,
    seasons,
    listedPlatforms,
  });

  test("no platform covering the season wants every platform", () => {
    expect(missingListedPlatforms([row("douban", [4], ["tencent", "iqiyi"])], 4)).toBeNull();
  });

  test("a covered season still wants the platforms its Douban subject lists", () => {
    const rows = [row("douban", [4], ["tencent", "iqiyi"]), row("tencent", [4])];
    expect(missingListedPlatforms(rows, 4)).toEqual(["iqiyi"]);
    expect(missingListedPlatforms([...rows, row("iqiyi", [4])], 4)).toEqual([]);
  });

  test("another season's subject, an unfetched list and unknown vendors add nothing", () => {
    expect(missingListedPlatforms([row("douban", [3], ["iqiyi"]), row("tencent", [4])], 4)).toEqual(
      [],
    );
    expect(missingListedPlatforms([row("douban", [4], null), row("tencent", [4])], 4)).toEqual([]);
    expect(missingListedPlatforms([row("douban", [4], ["sohu"]), row("tencent", [4])], 4)).toEqual(
      [],
    );
  });

  test("a read of a season Douban says is also on iQIYI records a demand", () => {
    const queryResult = {
      kind: "ok",
      key: "tmdb:tv:68809",
      items: [
        {
          document: {
            media: { id: "m1", type: "tv", snapshot: { seasons: [] } },
            externalIds: [],
            associations: [
              {
                namespace: "douban",
                status: "confirmed",
                segments: [{ season: 4 }],
                listedPlatforms: ["tencent", "iqiyi"],
              },
              { namespace: "tencent", status: "confirmed", segments: [{ season: 4 }] },
            ],
          },
          matchedAssociationId: null,
        },
      ],
    } as unknown as QueryMediaByKeyResult;
    expect(
      computeDemandTargetsForRead({ rawKey: "tmdb:tv:68809", queryResult, season: 4 }),
    ).toEqual([{ kind: "media", mediaId: "m1", season: 4, namespaceGroup: "platform", delta: 1 }]);
  });
});

describe("external-key demand merge", () => {
  test.each(["leased", "invalid_key"] as const)(
    "opens every season of a %s external-key demand immediately",
    async (status) => {
      const handle = await createTestDb();
      try {
        const db = handle.writeDb;
        const now = new Date("2026-11-23T12:00:00Z");
        const later = new Date("2026-12-23T12:00:00Z");
        const media = await db
          .insertInto("media")
          .values({ type: "tv", title: "Season merge", baseline: "tmdb" })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("demands")
          .values({
            external_key: "tmdb:tv:123",
            namespace_group: "platform",
            status,
            lease_expires_at: status === "leased" ? later : null,
            next_eligible_at: later,
            demand_count: 3,
          })
          .execute();
        const result = await mergeExternalKeyDemandsIntoMedia(db, {
          mediaId: media.id,
          externalKeys: ["tmdb:tv:123"],
          seasons: [1, 2],
          mediaType: "tv",
          now,
        });
        expect(result.mergedSourceCount).toBe(1);
        expect(result.demands).toMatchObject(
          [1, 2].map((season) => ({
            season,
            mediaId: media.id,
            status: "open",
            demandCount: 3,
            nextEligibleAt: now.toISOString(),
            leaseExpiresAt: null,
          })),
        );
      } finally {
        await handle.cleanup();
      }
    },
  );

  test("keeps the merged demand's change requests linked to the new media demand", async () => {
    const handle = await createTestDb();
    try {
      const db = handle.writeDb;
      const media = await db
        .insertInto("media")
        .values({ type: "movie", title: "Linked merge", baseline: "douban" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const source = await db
        .insertInto("demands")
        .values({ external_key: "douban:1292000", namespace_group: "platform", status: "leased" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("user")
        .values({
          id: "submitter",
          name: "Submitter",
          email: "s@example.test",
          emailVerified: true,
        })
        .execute();
      const cr = await db
        .insertInto("change_requests")
        .values({
          status: "needs_review",
          submitter_user_id: "submitter",
          submitter_key_id: null,
          task_id: null,
          demand_id: source.id,
          media_id: null,
          target_external_key: "douban:1292000",
          namespace: "iqiyi",
          raw_native_id: "a_1",
          native_id: "a_1",
          variant_id: null,
          variant_description: null,
          segments: JSON.stringify([]),
          evidence: null,
          conflict_reason: null,
          decision_reason: null,
          reviewer_user_id: null,
          reviewed_at: null,
          applied_association_id: null,
          applied_revision_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const result = await mergeExternalKeyDemandsIntoMedia(db, {
        mediaId: media.id,
        externalKeys: ["douban:1292000"],
        mediaType: "movie",
      });
      expect(result.demands).toHaveLength(1);
      const linked = await db
        .selectFrom("change_requests")
        .select("demand_id")
        .where("id", "=", cr.id)
        .executeTakeFirstOrThrow();
      expect(linked.demand_id).toBe(result.demands[0]!.id);
      expect(
        await db.selectFrom("demands").select("id").where("id", "=", source.id).execute(),
      ).toEqual([]);
    } finally {
      await handle.cleanup();
    }
  });

  test("the scheduler recovers a media demand merged before lease normalization", async () => {
    const handle = await createTestDb();
    try {
      const db = handle.writeDb;
      const media = await db
        .insertInto("media")
        .values({ type: "movie", title: "Legacy merge", baseline: "tmdb" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const demand = await db
        .insertInto("demands")
        .values({
          media_id: media.id,
          namespace_group: "platform",
          status: "leased",
          lease_expires_at: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const scheduled = await scheduleExplorationJobs(db);
      expect(scheduled.jobs).toMatchObject([
        { payload: { demandId: demand.id, demandLeaseGeneration: 1 } },
      ]);
    } finally {
      await handle.cleanup();
    }
  });
});

describe("lockDemandWithExternalKeyDemandsInTx", () => {
  test("two explorations of one key's seasons queue instead of deadlocking (#187)", async () => {
    const handle = await createTestDb();
    try {
      const db = handle.writeDb;
      const media = await db
        .insertInto("media")
        .values({ type: "tv", title: "Two seasons", baseline: "tmdb" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const [first, second] = await db
        .insertInto("demands")
        .values(
          [1, 2].map((season) => ({
            external_key: "tmdb:tv:187",
            season,
            namespace_group: "platform",
            status: "leased",
          })),
        )
        .returning("id")
        .execute();

      let releaseFirst!: () => void;
      const firstMayMerge = new Promise<void>((resolve) => (releaseFirst = resolve));
      let firstLocked!: () => void;
      const firstHoldsLocks = new Promise<void>((resolve) => (firstLocked = resolve));

      const firstTx = db.transaction().execute(async (trx) => {
        const locked = await lockDemandWithExternalKeyDemandsInTx(trx, {
          demandId: first!.id,
          externalKeys: ["tmdb:tv:187"],
        });
        firstLocked();
        await firstMayMerge;
        await mergeExternalKeyDemandsIntoMedia(trx, {
          mediaId: media.id,
          externalKeys: ["tmdb:tv:187"],
          seasons: [1, 2],
          mediaType: "tv",
        });
        return locked.map((row) => row.id);
      });
      await firstHoldsLocks;

      // The sibling must wait before it holds its own demand, or the merge above waits on it.
      const secondTx = handle.readDb.transaction().execute((trx) =>
        lockDemandWithExternalKeyDemandsInTx(trx, {
          demandId: second!.id,
          externalKeys: ["tmdb:tv:187"],
        }),
      );
      for (;;) {
        const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(db);
        if (waiting.rows[0]!.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      releaseFirst();

      expect(await firstTx).toEqual([first!.id, second!.id].sort());
      expect(await secondTx).toEqual([]);
      const remaining = await db
        .selectFrom("demands")
        .select(["media_id", "season"])
        .orderBy("season")
        .execute();
      expect(remaining).toEqual([
        { media_id: media.id, season: 1 },
        { media_id: media.id, season: 2 },
      ]);
    } finally {
      await handle.cleanup();
    }
  });
});

describe("demand coverage reads seasons in the media's baseline (#309)", () => {
  test("a later-season entry left on its own season 1 / douban covers no TMDB season", async () => {
    const handle = await createTestDb();
    try {
      const db = handle.writeDb;
      const media = await db
        .insertInto("media")
        .values({
          type: "tv",
          title: "怪奇物语",
          baseline: "tmdb",
          seasons: JSON.stringify([
            { season: 1, episodeCount: 8, airYear: 2016 },
            { season: 5, episodeCount: 8, airYear: 2025 },
          ]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("associations")
        .values({
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:66732",
          is_external_id: true,
          status: "confirmed",
        })
        .execute();
      const add = async (
        namespace: "douban" | "tencent",
        nativeId: string,
        segment: { season: number; baseline: "tmdb" | "douban" },
      ) => {
        const variant =
          namespace === "douban"
            ? null
            : await db
                .insertInto("variants")
                .values({ media_id: media.id, platform: namespace, description: nativeId })
                .returning("id")
                .executeTakeFirstOrThrow();
        const row = await db
          .insertInto("associations")
          .values({
            media_id: media.id,
            namespace,
            native_id: nativeId,
            variant_id: variant?.id ?? null,
            status: "confirmed",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("segments")
          .values({
            association_id: row.id,
            season: segment.season,
            episode_start: 1,
            episode_end: 8,
            target_episode_start: 1,
            baseline: segment.baseline,
          })
          .execute();
      };
      const covered = async (namespace: "douban" | "tencent", season: number | null) =>
        db.transaction().execute(async (trx) => ({
          namespace: await isNamespaceCoveredInTx(trx, { mediaId: media.id, namespace, season }),
          group: await isMediaDemandCoveredInTx(trx, {
            mediaId: media.id,
            season,
            namespaceGroup: namespace === "douban" ? "catalog" : "platform",
          }),
        }));

      // 「怪奇物语 第五季」 as older code left it, and a platform page that followed it.
      await add("douban", "35774681", { season: 1, baseline: "douban" });
      await add("tencent", "mzc-s5", { season: 1, baseline: "douban" });
      expect(await covered("douban", 1)).toEqual({ namespace: false, group: false });
      expect(await covered("tencent", 1)).toEqual({ namespace: false, group: false });
      // Nor the whole media: no other season either. A whole-media demand is met by any entry.
      expect(await covered("douban", 5)).toEqual({ namespace: false, group: false });
      expect(await covered("douban", null)).toEqual({ namespace: true, group: true });

      // The season-1 entry in TMDB's numbering covers S1.
      await add("douban", "26359270", { season: 1, baseline: "tmdb" });
      await add("tencent", "mzc-s1", { season: 1, baseline: "tmdb" });
      expect(await covered("douban", 1)).toEqual({ namespace: true, group: true });
      expect(await covered("tencent", 1)).toEqual({ namespace: true, group: true });
      expect(await covered("douban", 5)).toEqual({ namespace: false, group: false });
    } finally {
      await handle.cleanup();
    }
  });

  test("a row with segments only in another baseline covers no season; one without any, all", () => {
    const tencent = { namespace: "tencent", seasons: [], listedPlatforms: null };
    expect(missingListedPlatforms([{ ...tencent, segmented: true }], 1)).toBeNull();
    expect(missingListedPlatforms([tencent], 1)).toEqual([]);
  });
});
