import { resolveEpisode } from "@media-ref/client";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createAdapterRegistry, type CollectionInfo } from "../src/adapters/index.ts";
import { createEvidenceCheckJobHandler } from "../src/evidence-job.ts";
import { createEpisodeEvidence } from "../src/episode-evidence.ts";
import { createExplorationAgentExecutor } from "../src/exploration-agent.ts";
import { createInvalidationRecheckJobHandler } from "../src/invalidation.ts";
import { claimDueJobs, completeJobWithFencing, enqueueJob } from "../src/jobs.ts";
import { ensureReviewAgentUser } from "../src/review-agent.ts";
import { createReviewRulesRecheckJobHandler } from "../src/review-rules-recheck.ts";
import { createFakeOutboundClient } from "../src/outbound.ts";
import { queryMediaByKey } from "../src/read-media.ts";
import { createSeedEvidenceCheckJobHandler, SEED_EVIDENCE_CHECK_JOB_TYPE } from "../src/seeds.ts";
import { createTmdbGateway, type TmdbGateway } from "../src/tmdb.ts";
import split from "./fixtures/variety/placeholder-tail-tmdb-season.json" with { type: "json" };
import halves from "./fixtures/variety/douban-baseline-tmdb-seasons.json" with { type: "json" };

const now = new Date("2026-12-12T00:00:00Z");
const wangpai = split["iqiyi:4722049533329101"];
const earth = halves["tencent:mzc002005etgzma"];
const pair = {
  ...wangpai,
  season: 1,
  title: "合成综艺",
  media: "合成综艺",
  episodes: wangpai.episodes.slice(0, 2),
  catalogEpisodes: wangpai.catalogEpisodes.slice(0, 2),
};

describe("episode evidence across submissions and imported associations", () => {
  let handle: TestDbHandle;
  afterEach(async () => handle.cleanup());

  async function setup(sample: typeof wangpai | typeof earth, maxAttempts = 5) {
    handle = await createTestDb();
    const db = handle.writeDb;
    const outbound = createFakeOutboundClient();
    const { season, airYear, year } = sample;
    const namespace = sample.tmdb === earth.tmdb ? "tencent" : "iqiyi";
    const nativeId = namespace === "tencent" ? "mzc002005etgzma" : "4722049533329101";
    const tmdb = sample.tmdb.slice("tmdb:".length);
    const seasons = [{ season, airYear, episodeCount: sample.catalogEpisodes.length }];
    const snapshot = {
      title: sample.media,
      type: "tv" as const,
      year,
      originalTitle: null,
      seasons,
    };
    const media = await db
      .insertInto("media")
      .values({
        title: snapshot.title,
        type: "tv",
        year,
        baseline: "tmdb",
        seasons: JSON.stringify(seasons),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace: "tmdb",
        native_id: tmdb,
        is_external_id: true,
        source: "sync",
        status: "confirmed",
      })
      .execute();
    const variant = await db
      .insertInto("variants")
      .values({
        media_id: media.id,
        platform: namespace,
        description: "原声",
        is_default: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const seed = await db
      .insertInto("associations")
      .values({
        media_id: media.id,
        namespace,
        native_id: nativeId,
        variant_id: variant.id,
        status: "seed_unconfirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: seed.id,
        season,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "tmdb",
        non_linear: false,
      })
      .execute();
    const episodes = (sample.catalogEpisodes as [number, string | null, string | null][]).map(
      ([episode, title, airDate]) => ({ episode, title, airDate }),
    );
    const fetchSeasonEpisodes = vi.fn<TmdbGateway["fetchSeasonEpisodes"]>(async () => episodes);
    const info: CollectionInfo = {
      namespace,
      canonicalId: nativeId,
      title: sample.title,
      year,
      mediaType: "tv",
      featureEpisodeCount: sample.episodes.length,
      featureEpisodes: (sample.episodes as [string, string, string][]).map(
        ([title, longTitle, airDate], index) => ({ index: index + 1, title, longTitle, airDate }),
      ),
    };
    const options = {
      tmdbGateway: {
        ...createTmdbGateway(outbound),
        fetchSeasonEpisodes,
        fetchEpisodeImdbId: async () => null,
        fetchMediaSnapshotAndExternalIds: async () => ({
          type: "tv" as const,
          snapshot,
          externalIds: { tmdb, imdb: null, tvdb: null, trakt: null },
        }),
      },
      adapterRegistry: createAdapterRegistry([
        {
          namespace,
          tier: 2,
          parseInput: (id) => ({ kind: "album", id, canonicalId: id }),
          canonicalize: async (raw) => raw,
          fetchCollection: async (canonicalId) => ({
            status: "found",
            info:
              canonicalId === nativeId
                ? info
                : {
                    ...info,
                    canonicalId,
                    featureEpisodeCount: episodes.length,
                    featureEpisodes: episodes.map(({ episode }) => ({
                      index: episode,
                      title: `第${episode}期`,
                    })),
                  },
          }),
        },
      ]),
    };
    await enqueueJob(db, {
      jobType: SEED_EVIDENCE_CHECK_JOB_TYPE,
      maxAttempts,
      payload: { associationId: seed.id, mediaId: media.id },
      runAfter: now,
    });
    const [job] = await claimDueJobs(db, { now, batchSize: 1, leaseDurationMs: 60_000 });
    const context = { job, db, outbound, now };
    const check = () => createSeedEvidenceCheckJobHandler(options)(context);
    const submit = async (replace = false) => {
      const incoming = replace ? "1234567" : nativeId;
      const request = await db
        .insertInto("change_requests")
        .values({
          status: "pending_evidence",
          submitter_user_id: await ensureReviewAgentUser(db),
          media_id: media.id,
          target_external_key: `media:${media.id}`,
          namespace,
          native_id: incoming,
          raw_native_id: incoming,
          variant_id: variant.id,
          evidence: replace ? JSON.stringify({ replacesAssociationId: seed.id }) : null,
          segments: JSON.stringify([
            {
              season,
              baseline: "tmdb",
              episodeStart: 1,
              targetEpisodeStart: 1,
              episodeEnd: null,
              nonLinear: false,
              needsReview: false,
            },
          ]),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return createEvidenceCheckJobHandler(options)({
        ...context,
        job: { ...job, jobType: "evidence_check", payload: { changeRequestId: request.id } },
      });
    };
    const commit = async (result: Awaited<ReturnType<typeof check>>) => {
      if (result.status !== "completed") throw new Error(result.errorMessage);
      await completeJobWithFencing(db, {
        jobId: job.id,
        leaseGeneration: job.leaseGeneration,
        now,
        ...result,
      });
      const read = await queryMediaByKey(handle.readDb, media.id);
      if (read.kind !== "ok") throw new Error(read.kind);
      return resolveEpisode(read.items[0]!.document, { namespace, season, episode: 2 });
    };
    const recheck = () => createReviewRulesRecheckJobHandler(options)(context);
    const invalidate = () => createInvalidationRecheckJobHandler(options)(context);
    const explore = async (discovered = true) => {
      const demand = await db
        .insertInto("demands")
        .values({
          media_id: media.id,
          season,
          namespace_group: "platform",
          status: "open",
          next_eligible_at: now,
          last_demanded_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const execute = createExplorationAgentExecutor({
        discover: async () => ({
          candidates: discovered
            ? [{ namespace, canonicalId: nativeId, title: info.title, year, sources: [] }]
            : [],
          sources: [],
          dropped: [],
        }),
      });
      return execute({
        ...options,
        db,
        outbound,
        jobId: job.id,
        jobLeaseGeneration: job.leaseGeneration,
        demandId: demand.id,
        demandLeaseGeneration: 1,
        media: {
          ...media,
          type: "tv",
          baseline: "tmdb",
          snapshot,
          externalIds: [{ namespace: "tmdb", nativeId: tmdb }],
        },
        season,
        namespaceGroup: "platform",
        targetNamespaces: [namespace],
        now,
      });
    };
    return {
      check,
      submit,
      commit,
      recheck,
      invalidate,
      explore,
      db,
      outbound,
      seasons,
      seed,
      info,
      fetchSeasonEpisodes,
      episodes,
    };
  }

  test("a two-entry split is held at both gates even when the season also counts two", async () => {
    const { check, submit, commit, fetchSeasonEpisodes } = await setup(pair);
    const conflict = {
      decision: "needs_review",
      conflictReason: "segment_split_installment_entries",
    };
    expect(await submit()).toMatchObject({ result: conflict });
    const result = await check();
    expect(result).toMatchObject({ result: { ...conflict, decision: "rejected" } });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(2);
    expect(await commit(result)).toMatchObject({ kind: "unmapped" });
  });

  test("王牌对王牌 S7: the whole season passes and both the client and revision lose the wrong jump", async () => {
    const { check, commit, db, seed, fetchSeasonEpisodes } = await setup(wangpai);
    const result = await check();
    expect(result).toMatchObject({ result: { decision: "confirmed", wholeSeason: true } });
    expect(await commit(result)).toMatchObject({ kind: "collection_only", reason: "non_linear" });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
    const revision = await db
      .selectFrom("association_revisions")
      .select(["segments", "reason"])
      .where("association_id", "=", seed.id)
      .executeTakeFirstOrThrow();
    expect(revision.segments).toMatchObject([{ season: 7, nonLinear: true }]);
    expect(revision.reason).toContain("segment_split_installment_entries");
    expect(
      await db
        .selectFrom("segments")
        .select("non_linear")
        .where("association_id", "=", seed.id)
        .execute(),
    ).toEqual([{ non_linear: true }]);
  });

  test("地球超新鲜 S2: both lists split the first installment, so episode 2 still resolves directly", async () => {
    const { check, commit, fetchSeasonEpisodes } = await setup(earth);
    expect(await commit(await check())).toMatchObject({ kind: "mapped", targetEpisode: 2 });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
  });

  test("the submitted linear mapping stays unchanged even with proof for the whole season", async () => {
    const { submit, db } = await setup(wangpai);
    expect(await submit()).toMatchObject({
      result: { decision: "needs_review", conflictReason: "segment_split_installment_entries" },
    });
    expect(
      await db.selectFrom("change_requests").select("segments").executeTakeFirst(),
    ).toMatchObject({
      segments: [{ season: 7, nonLinear: false }],
    });
  });

  test("a whole season cannot clear a different title", async () => {
    const { info, check, commit } = await setup(wangpai);
    info.title = "另一部作品";
    const result = await check();
    expect(result).toMatchObject({
      result: {
        decision: "rejected",
        evidence: {
          wholeSeason: null,
          gate: {
            conflicts: expect.arrayContaining([
              expect.objectContaining({ code: "title_mismatch" }),
            ]),
          },
        },
      },
    });
    expect(await commit(result)).toMatchObject({ kind: "unmapped" });
  });

  test("a shared collection cannot be turned into one media's non-linear season", async () => {
    const { db, seed, info, check, commit } = await setup(wangpai);
    await db
      .updateTable("segments")
      .set({ episode_end: 27 })
      .where("association_id", "=", seed.id)
      .execute();
    const result = await check();
    expect(result).toMatchObject({ result: { wholeSeason: true } });
    const other = await db
      .insertInto("media")
      .values({
        title: "另一个条目",
        type: "tv",
        baseline: "tmdb",
        seasons: JSON.stringify([{ season: 1, episodeCount: 1 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const variant = await db
      .insertInto("variants")
      .values({
        media_id: other.id,
        platform: "iqiyi",
        description: "原声",
        is_default: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const shared = await db
      .insertInto("associations")
      .values({
        media_id: other.id,
        namespace: "iqiyi",
        native_id: info.canonicalId,
        variant_id: variant.id,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("segments")
      .values({
        association_id: shared.id,
        season: 1,
        episode_start: 1,
        episode_end: 1,
        target_episode_start: 28,
        baseline: "tmdb",
      })
      .execute();
    expect(await commit(result)).toMatchObject({ kind: "unmapped" });
    const job = await db
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", SEED_EVIDENCE_CHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job.result).toMatchObject({
      decision: "rejected",
      conflictReason: "shared_collection_non_linear_segment",
    });
    expect(job.result).not.toHaveProperty("wholeSeason");
    expect(
      await db
        .selectFrom("associations")
        .select(["id", "status"])
        .where("status", "=", "confirmed")
        .where("namespace", "=", "iqiyi")
        .execute(),
    ).toEqual([{ id: shared.id, status: "confirmed" }]);
  });

  test("an incomplete TMDB response cannot confirm two parts by count alone", async () => {
    const { check, commit, fetchSeasonEpisodes, episodes } = await setup(pair);
    fetchSeasonEpisodes.mockResolvedValueOnce(episodes.slice(0, 1));
    expect(await commit(await check())).toMatchObject({ kind: "unmapped" });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
  });

  test("an outage retries each job without confirming the seed or reporting a split", async () => {
    const { check, submit, fetchSeasonEpisodes } = await setup(pair);
    fetchSeasonEpisodes.mockRejectedValue(new Error("TMDB unavailable"));
    expect(await check()).toMatchObject({ status: "retry", errorMessage: "TMDB unavailable" });
    expect(await submit()).toMatchObject({ status: "retry", errorMessage: "TMDB unavailable" });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(2);
  });

  test("an entire missing installment cannot be repaired by switching to a whole season", async () => {
    const sample = {
      ...wangpai,
      episodes: wangpai.episodes.filter(([title]) => !title.startsWith("第7期")),
    };
    const { check, commit } = await setup(sample);
    expect(await commit(await check())).toMatchObject({ kind: "unmapped" });
  });

  test("a different air date or a missing part in the middle breaks the proof of a full season", async () => {
    const { check, info } = await setup(wangpai);
    info.featureEpisodes[8]!.airDate = "2022-04-09";
    expect(await check()).toMatchObject({ result: { decision: "rejected" } });
    info.featureEpisodes = info.featureEpisodes
      .filter((entry) => entry.index !== 9)
      .map((entry, index) => ({ ...entry, index: index + 1 }));
    info.featureEpisodeCount = info.featureEpisodes.length;
    expect(await check()).toMatchObject({ result: { decision: "rejected" } });
  });

  test("a truncated or displaced segment is never expanded to the entire season", async () => {
    const { check, db, seed } = await setup(wangpai);
    await db
      .updateTable("segments")
      .set({ episode_end: 24 })
      .where("association_id", "=", seed.id)
      .execute();
    expect(await check()).toMatchObject({ result: { decision: "rejected" } });
    await db
      .updateTable("segments")
      .set({ episode_end: null, target_episode_start: 2 })
      .where("association_id", "=", seed.id)
      .execute();
    expect(await check()).toMatchObject({ result: { decision: "rejected" } });
  });

  test("exhaustion ends the import without treating a timeout as a mismatch", async () => {
    const { check, commit, db, seed, fetchSeasonEpisodes } = await setup(pair, 1);
    fetchSeasonEpisodes.mockRejectedValue(new Error("TMDB unavailable"));
    const result = await check();
    expect(result).toMatchObject({
      result: { decision: "rejected", conflictReason: "evidence_unavailable" },
    });
    expect(await commit(result)).toMatchObject({ kind: "unmapped" });
    expect(
      await db
        .selectFrom("associations")
        .select(["status", "needs_review"])
        .where("id", "=", seed.id)
        .executeTakeFirst(),
    ).toEqual({ status: "delisted", needs_review: false });
    expect(await db.selectFrom("review_alerts").select("id").execute()).toHaveLength(0);
  });

  test("a changed mapping cannot be overwritten by an earlier whole-season decision", async () => {
    const { check, commit, db, seed } = await setup(wangpai);
    const result = await check();
    await db
      .updateTable("segments")
      .set({ episode_end: 10 })
      .where("association_id", "=", seed.id)
      .execute();
    await expect(commit(result)).rejects.toThrow("seed_changed_during_evidence_check");
    expect(
      await db
        .selectFrom("segments")
        .select(["non_linear", "episode_end"])
        .where("association_id", "=", seed.id)
        .execute(),
    ).toEqual([{ non_linear: false, episode_end: 10 }]);
    expect(
      await db
        .selectFrom("association_revisions")
        .select("id")
        .where("association_id", "=", seed.id)
        .execute(),
    ).toHaveLength(0);
  });

  test("an exhausted check cannot withdraw an association confirmed while it ran", async () => {
    const { db, seed, check, commit, fetchSeasonEpisodes } = await setup(pair, 1);
    fetchSeasonEpisodes.mockRejectedValueOnce(new Error("timeout"));
    const result = await check();
    await db
      .updateTable("associations")
      .set({ status: "confirmed" })
      .where("id", "=", seed.id)
      .execute();
    await commit(result);
    const job = await db
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", SEED_EVIDENCE_CHECK_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job.result).toMatchObject({ skipped: true });
    expect(job.result).not.toHaveProperty("decision");
    expect(
      await db
        .selectFrom("associations")
        .select("status")
        .where("id", "=", seed.id)
        .executeTakeFirst(),
    ).toEqual({ status: "confirmed" });
    expect(await db.selectFrom("association_revisions").select("id").execute()).toHaveLength(0);
  });

  test("an existing and an incoming split on the same season need only one fetch", async () => {
    const { db, seed, submit, fetchSeasonEpisodes } = await setup(earth);
    await db
      .updateTable("associations")
      .set({ status: "confirmed" })
      .where("id", "=", seed.id)
      .execute();
    expect(await submit()).toMatchObject({ result: { decision: "approved" } });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
  });

  test("when only the old collection splits, missing episodes or an outage cannot displace it", async () => {
    const { db, seed, submit, recheck, fetchSeasonEpisodes } = await setup(pair);
    await db
      .updateTable("associations")
      .set({ status: "confirmed" })
      .where("id", "=", seed.id)
      .execute();
    fetchSeasonEpisodes
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("timeout"));
    expect(await submit(true)).toMatchObject({
      result: { decision: "needs_review", conflictReason: "evidence_unavailable" },
    });
    expect(await recheck()).toMatchObject({
      result: { skipped: true, reason: "segment_split_installment_unverified" },
    });
    expect(await submit(true)).toMatchObject({ status: "retry" });
    expect(await recheck()).toMatchObject({ status: "retry" });
    expect(await submit(true)).toMatchObject({
      result: { decision: "approved", conflictReplaced: true },
    });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(5);
  });

  test("discovery reuses the finished season and submits a checked whole season without a model", async () => {
    const { db, explore, fetchSeasonEpisodes } = await setup(wangpai);
    expect(await explore()).toMatchObject({ platformOutcomes: [{ status: "submitted" }] });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
    const request = await db
      .selectFrom("change_requests")
      .select(["segments", "status"])
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      status: "pending_evidence",
      segments: [{ season: 7, nonLinear: true }],
    });
  });

  test("a model lookup of an older season gets the same verified suggestion and episode list", async () => {
    const { db, explore, fetchSeasonEpisodes, info, outbound, seasons } = await setup(wangpai);
    seasons.push({ season: 8, airYear: 2023, episodeCount: 41 });
    const target = { namespace: info.namespace, canonicalId: info.canonicalId };
    const invoke = vi.spyOn(outbound, "invokeModel");
    invoke
      .mockResolvedValueOnce({
        content: null,
        model: "test",
        toolCalls: [
          {
            id: "collection",
            name: "get_collection",
            arguments: { namespace: info.namespace, id: info.canonicalId },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: null,
        model: "test",
        toolCalls: [
          { id: "season", name: "get_catalog_season", arguments: { season: 7 } },
          {
            id: "none",
            name: "mark_not_found",
            arguments: { namespace: info.namespace, reason: "no match" },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: null,
        model: "test",
        toolCalls: [
          {
            id: "submit",
            name: "submit_mapping",
            arguments: {
              ...target,
              segments: [
                {
                  season: 7,
                  episodeStart: 1,
                  episodeEnd: null,
                  targetEpisodeStart: 1,
                  nonLinear: true,
                },
              ],
            },
          },
        ],
      });
    expect(await explore(false)).toMatchObject({ platformOutcomes: [{ status: "submitted" }] });
    const responses = invoke.mock.calls[2]![0].messages.filter(
      (message) => message.role === "tool",
    ).map((message) => JSON.parse(message.content));
    expect(responses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          suggestedMapping: expect.objectContaining({ passesAutomaticCheck: true }),
        }),
        expect.objectContaining({ error: "REQUESTED_SEASON_CANDIDATE_FITS" }),
      ]),
    );
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
    expect(fetchSeasonEpisodes.mock.calls[0]?.slice(0, 2)).toEqual(["88580", 7]);
    expect(
      await db.selectFrom("change_requests").select("segments").executeTakeFirst(),
    ).toMatchObject({
      segments: [{ season: 7, nonLinear: true }],
    });
  });

  test("an empty imported collection needs a future premiere for its open segment", async () => {
    const { check, submit, fetchSeasonEpisodes } = await setup({
      ...pair,
      year: 2026,
      airYear: 2026,
      episodes: [],
    });
    fetchSeasonEpisodes.mockResolvedValue([{ episode: 1, title: null, airDate: "2026-12-13" }]);
    expect(await check()).toMatchObject({ result: { decision: "confirmed" } });
    expect(await submit()).toMatchObject({ result: { decision: "approved" } });
    fetchSeasonEpisodes.mockResolvedValue([]);
    expect(await check()).toMatchObject({
      result: { conflictReason: "segment_episode_count_mismatch" },
    });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(3);
  });

  test("an outage checking a premiere cannot count against an empty collection", async () => {
    const { check, submit, invalidate, fetchSeasonEpisodes, db, seed } = await setup({
      ...pair,
      year: 2026,
      airYear: 2026,
      episodes: [],
    });
    fetchSeasonEpisodes.mockRejectedValue(new Error("timeout"));
    expect(await check()).toMatchObject({ status: "retry" });
    expect(await submit()).toMatchObject({ status: "retry" });
    await db
      .updateTable("associations")
      .set({ status: "confirmed" })
      .where("id", "=", seed.id)
      .execute();
    expect(await submit(true)).toMatchObject({ status: "retry" });
    expect(await invalidate()).toMatchObject({ status: "retry" });
    fetchSeasonEpisodes.mockResolvedValue([{ episode: 1, title: null, airDate: "2026-12-13" }]);
    expect(await invalidate()).toMatchObject({ result: { outcome: "still_valid" } });
  });

  test("one episode filed as a film uses its fetched runtime at both gates", async () => {
    const { info, check, submit, fetchSeasonEpisodes } = await setup({
      ...pair,
      catalogEpisodes: pair.catalogEpisodes.slice(0, 1),
    });
    info.mediaType = "movie";
    info.featureEpisodeCount = 1;
    info.featureEpisodes = [{ index: 1, durationSeconds: 2293 }];
    fetchSeasonEpisodes.mockResolvedValue([
      { episode: 1, title: null, airDate: null, runtimeMinutes: 38 },
    ]);
    for (const run of [check, submit]) {
      expect(await run()).toMatchObject({
        result: { conflictReason: "media_type_single_episode" },
      });
    }
    fetchSeasonEpisodes.mockResolvedValue([
      { episode: 1, title: null, airDate: null, runtimeMinutes: 90 },
    ]);
    expect(await check()).toMatchObject({ result: { conflictReason: "media_type_mismatch" } });
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(3);
  });

  test("normal episodes need no separate season lookup", async () => {
    const { info, check, submit, fetchSeasonEpisodes } = await setup(pair);
    info.featureEpisodes = [
      { index: 1, title: "第1期" },
      { index: 2, title: "第2期" },
    ];
    expect(await check()).toMatchObject({ result: { decision: "confirmed" } });
    expect(await submit()).toMatchObject({ result: { decision: "approved" } });
    expect(fetchSeasonEpisodes).not.toHaveBeenCalled();
  });
});

describe("season requests within one task", () => {
  const segment = {
    baseline: "tmdb" as const,
    season: 1,
    episodeStart: 1,
    targetEpisodeStart: 1,
    episodeEnd: null,
  };
  const catalog = {
    namespace: "tmdb" as const,
    canonicalId: "tv:290001",
    mediaType: "tv" as const,
    title: "古乐风华录",
    year: 2026,
    externalIds: {},
    seasons: [{ season: 1, airYear: 2026, episodeCount: 40 }],
  };
  const preview: CollectionInfo = {
    namespace: "tencent",
    canonicalId: "preview",
    mediaType: "tv",
    previewOnly: true,
    title: catalog.title,
    year: catalog.year,
    featureEpisodeCount: 0,
    featureEpisodes: [],
  };
  test("the open premiere and another candidate share a single pending request", async () => {
    const fetchSeasonEpisodes = vi.fn(async () => [
      { episode: 1, title: null, airDate: "2026-11-29" },
    ]);
    const evidence = createEpisodeEvidence(
      { fetchSeasonEpisodes },
      catalog,
      new Date("2026-11-28T00:00:00Z"),
    );
    const [first, second] = await Promise.all([
      evidence.forCollection(preview, [segment]),
      evidence.forCollection({ ...preview, canonicalId: "other" }, [segment]),
    ]);
    expect(first.unairedSeasons).toEqual([1]);
    expect(second.unairedSeasons).toEqual([1]);
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
  });

  test("a failed optional runtime lookup is still an outage when the season becomes required", async () => {
    const fetchSeasonEpisodes = vi
      .fn<TmdbGateway["fetchSeasonEpisodes"]>()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce([
        { episode: 1, title: "完整版", airDate: "2015-03-31", runtimeMinutes: 38 },
      ]);
    const film = {
      ...catalog,
      canonicalId: "tv:214842",
      title: "奥特胜利格斗",
      year: 2015,
      seasons: [{ season: 1, episodeCount: 1, airYear: 2015 }],
    };
    const collection: CollectionInfo = {
      namespace: "bilibili",
      canonicalId: "ss45178",
      title: "奥特格斗 维克特利",
      year: 2015,
      mediaType: "movie",
      featureEpisodeCount: 1,
      featureEpisodes: [{ index: 1, durationSeconds: 2293 }],
    };
    const first = createEpisodeEvidence({ fetchSeasonEpisodes }, film, now);
    expect((await first.forCollection(collection, [segment])).seasonEpisodes?.[1]).toBeUndefined();
    await expect(first.forCollection(collection, [segment], "recheck")).rejects.toThrow("timeout");
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(1);
    const second = createEpisodeEvidence({ fetchSeasonEpisodes }, film, now);
    const refreshed = await second.forCollection(collection, [segment]);
    expect(refreshed.seasonEpisodes?.[1]?.[0]?.runtimeMinutes).toBe(38);
    expect(fetchSeasonEpisodes).toHaveBeenCalledTimes(2);
  });
});
