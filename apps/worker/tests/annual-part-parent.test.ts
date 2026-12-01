import {
  createExplorationJobHandler,
  createFakeOutboundClient,
  EXPLORATION_JOB_TYPE,
  type TmdbGateway,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";

// #249: the scheduler builds media for 牧神记 年番2 (Bangumi 499991, 52 episodes, 2025). TMDB lists
// the show as tv:236534, one season numbered on across years (115 episodes from 2024), and the
// parent media already holds 年番1 (Bangumi 499990) on S1 E1–52.
const T0 = new Date("2026-12-01T09:00:00.000Z");
const ENTRY_KEY = "bangumi:499991";

describe("a 年番 entry built by the scheduler joins its parent series (#249)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(
    options: {
      title?: string;
      year?: number;
      year1Open?: boolean;
      /** Another active media with the show's title. */
      twin?: boolean;
      /** Air year of every TMDB episode after the 52nd. */
      laterAirYear?: number;
    } = {},
  ) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const title = options.title ?? "牧神记 年番2";
    const year = options.year ?? 2025;

    const insertShow = () =>
      db
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "tmdb",
          title: "牧神记",
          original_title: "牧神记",
          year: 2024,
          seasons: JSON.stringify([{ season: 1, episodeCount: 115, airYear: 2024 }]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const parent = await insertShow();
    await db
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "tmdb",
        native_id: "tv:236534",
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();
    if (options.twin) {
      const twin = await insertShow();
      await db
        .insertInto("associations")
        .values({
          media_id: twin.id,
          namespace: "tmdb",
          native_id: "tv:236535",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .execute();
    }
    const year1 = await db
      .insertInto("associations")
      .values({
        media_id: parent.id,
        namespace: "bangumi",
        native_id: "499990",
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: year1.id,
        season: 1,
        episode_start: 1,
        episode_end: options.year1Open ? null : 52,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();

    const demand = await db
      .insertInto("demands")
      .values({
        external_key: ENTRY_KEY,
        season: null,
        namespace_group: "platform",
        status: "leased",
        lease_generation: 1,
        lease_expires_at: new Date(T0.getTime() + 60_000),
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const payload = {
      demandId: demand.id,
      mediaId: null,
      externalKey: ENTRY_KEY,
      season: null,
      namespaceGroup: "platform",
      targetNamespaces: ["bilibili"],
      demandLeaseGeneration: 1,
    };
    const job = await db
      .insertInto("background_jobs")
      .values({
        job_type: EXPLORATION_JOB_TYPE,
        status: "leased",
        lease_generation: 1,
        payload: JSON.stringify(payload),
        leased_at: T0,
        lease_expires_at: new Date(T0.getTime() + 60_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const laterAirYear = options.laterAirYear;
    const tmdbGateway = {
      async fetchSeasonEpisodes(tmdbId: string, season: number) {
        if (season !== 1 || (tmdbId !== "236534" && tmdbId !== "236535")) return null;
        return Array.from({ length: 115 }, (_, i) => ({
          episode: i + 1,
          title: `第${i + 1}话`,
          airDate:
            i < 52
              ? "2024-12-01"
              : `${laterAirYear ?? (i < 104 ? 2025 : 2026)}-${i < 104 ? "10-19" : "10-18"}`,
        }));
      },
    } as unknown as TmdbGateway;

    const exploredMediaIds: string[] = [];
    const handler = createExplorationJobHandler({
      tmdbGateway,
      executor: async (ctx) => {
        exploredMediaIds.push(ctx.media.id);
        return { platformOutcomes: [] };
      },
      catalogVerifier: async () => ({
        status: "found",
        canonicalKey: ENTRY_KEY,
        mediaType: "tv",
        baseline: "bangumi",
        snapshot: {
          title,
          originalTitle: null,
          year,
          type: "tv",
          seasons: [{ season: 1, episodeCount: 52, airYear: year }],
        },
        initialAssociation: { namespace: "bangumi", nativeId: "499991" },
      }),
    });
    const run = () =>
      handler({
        db,
        outbound: createFakeOutboundClient(),
        now: T0,
        job: {
          id: job.id,
          jobType: EXPLORATION_JOB_TYPE,
          payload,
          leaseGeneration: 1,
          leaseExpiresAt: new Date(T0.getTime() + 60_000),
        },
      });

    const entryAssociation = async () => {
      const row = await testDb.readDb
        .selectFrom("associations")
        .select(["id", "media_id", "status"])
        .where("namespace", "=", "bangumi")
        .where("native_id", "=", "499991")
        .executeTakeFirst();
      if (!row) return null;
      const segments = await testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "baseline", "needs_review"])
        .where("association_id", "=", row.id)
        .execute();
      return { mediaId: row.media_id, status: row.status, segments };
    };
    const mediaTitles = async () =>
      (await testDb.readDb.selectFrom("media").select("title").orderBy("title").execute()).map(
        (m) => m.title,
      );
    return { testDb, parentId: parent.id, run, entryAssociation, mediaTitles, exploredMediaIds };
  }

  test("reuses the parent and places the part on its range of the parent's season", async () => {
    const ctx = await setup();
    await ctx.run();

    expect(await ctx.mediaTitles()).toEqual(["牧神记"]);
    expect(await ctx.entryAssociation()).toEqual({
      mediaId: ctx.parentId,
      status: "confirmed",
      segments: [
        { season: 1, episode_start: 53, episode_end: 104, baseline: "tmdb", needs_review: false },
      ],
    });
    // The entry's demand moved onto the parent, which this run explores.
    expect(ctx.exploredMediaIds).toEqual([ctx.parentId]);
  });

  test("年番1's open end still claiming the range: the part gets its own media as before", async () => {
    const ctx = await setup({ year1Open: true });
    await ctx.run();

    expect(await ctx.mediaTitles()).toEqual(["牧神记", "牧神记 年番2"]);
    const assoc = await ctx.entryAssociation();
    expect(assoc?.mediaId).not.toBe(ctx.parentId);
    expect(assoc?.segments).toEqual([
      { season: 1, episode_start: 1, episode_end: 52, baseline: "bangumi", needs_review: false },
    ]);
  });

  test("a range past TMDB's known count, two same-titled shows, or a first episode from another year build their own media", async () => {
    // 年番3 would be E105–156 of 115.
    const beyond = await setup({ title: "牧神记 年番3", year: 2026 });
    await beyond.run();
    expect(await beyond.mediaTitles()).toEqual(["牧神记", "牧神记 年番3"]);

    const twins = await setup({ twin: true });
    await twins.run();
    expect(await twins.mediaTitles()).toEqual(["牧神记", "牧神记", "牧神记 年番2"]);

    const otherYear = await setup({ laterAirYear: 2027 });
    await otherYear.run();
    expect(await otherYear.mediaTitles()).toEqual(["牧神记", "牧神记 年番2"]);
    expect((await otherYear.entryAssociation())?.mediaId).not.toBe(otherYear.parentId);
  });

  test("a spin-off with its own title stays independent (牧神记之延康变法)", async () => {
    const ctx = await setup({ title: "牧神记之延康变法 年番1", year: 2025 });
    await ctx.run();
    expect(await ctx.mediaTitles()).toEqual(["牧神记", "牧神记之延康变法 年番1"]);
  });
});
