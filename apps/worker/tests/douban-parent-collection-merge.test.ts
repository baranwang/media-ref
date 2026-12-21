import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  CATALOG_MERGE_RULES_VERSION,
  convergeDuplicateMedia,
  createFakeOutboundClient,
  createTmdbGateway,
  DOUBAN_API,
  runTmdbDailySync,
  verifyAndAutoMergeDuplicateMedia,
  type ExternalHttpRequest,
  type JobQueueMessage,
  type TmdbSeasonStructure,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// #524: production state on 2026-12-21. 「魔道祖师 第一季」 was built from its Douban entry and later
// took tv:80732 and tt9005728, but its baseline stayed Douban and it lists only its own season 1.
// The orphans hold the later positions of the Tencent collection all three share.
const T0 = new Date("2026-12-21T06:00:00.000Z");
const COLLECTION = "k4mutekomtrdbux";
const TMDB = "tv:80732";
const IMDB = "tt9005728";
const SEASONS = [
  { season: 1, episodeCount: 15, airYear: 2018 },
  { season: 2, episodeCount: 8, airYear: 2019 },
  { season: 3, episodeCount: 12, airYear: 2021 },
];
const STRUCTURE: TmdbSeasonStructure = {
  nativeId: TMDB,
  seasons: SEASONS,
  titles: ["魔道祖师", "魔道祖师"],
};

interface Entry {
  title: string;
  douban: string;
  year: number;
  episodes: number;
  /** Where the entry's episode 1 sits in the shared collection. */
  position: number;
}
const FIRST: Entry = {
  title: "魔道祖师 第一季",
  douban: "27015848",
  year: 2018,
  episodes: 15,
  position: 1,
};
const SECOND: Entry = {
  title: "魔道祖师 第二季",
  douban: "30345939",
  year: 2019,
  episodes: 8,
  position: 16,
};
const THIRD: Entry = {
  title: "魔道祖师 第三季",
  douban: "34792351",
  year: 2021,
  episodes: 12,
  position: 24,
};

async function createEntry(db: Db, entry: Entry) {
  const media = await db
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "douban",
      title: entry.title,
      original_title: null,
      year: entry.year,
      seasons: JSON.stringify([{ season: 1, episodeCount: entry.episodes, airYear: entry.year }]),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const variant = await db
    .insertInto("variants")
    .values({ media_id: media.id, platform: "tencent", description: "standard", is_default: true })
    .returning("id")
    .executeTakeFirstOrThrow();
  const rows = await db
    .insertInto("associations")
    .values([
      { media_id: media.id, namespace: "douban", native_id: entry.douban, status: "confirmed" },
      {
        media_id: media.id,
        variant_id: variant.id,
        namespace: "tencent",
        native_id: COLLECTION,
        status: "confirmed",
      },
    ])
    .returning(["id", "namespace"])
    .execute();
  await db
    .insertInto("segments")
    .values(
      rows.map((row) => ({
        association_id: row.id,
        season: 1,
        episode_start: 1,
        episode_end: entry.episodes,
        target_episode_start: row.namespace === "tencent" ? entry.position : 1,
        baseline: "douban" as const,
      })),
    )
    .execute();
  return media.id;
}

async function createParent(db: Db, entry: Entry = FIRST) {
  const id = await createEntry(db, entry);
  await db
    .insertInto("associations")
    .values(
      (
        [
          ["tmdb", TMDB],
          ["imdb", IMDB],
          ["tvdb", "341295"],
          ["trakt", "show:127075"],
        ] as const
      ).map(([namespace, native_id]) => ({
        media_id: id,
        namespace,
        native_id,
        status: "confirmed" as const,
        is_external_id: true,
        source: "agent" as const,
      })),
    )
    .execute();
  return id;
}

const segmentsOf = (db: Db, mediaId: string, namespace: "tencent" | "douban") =>
  db
    .selectFrom("associations as a")
    .innerJoin("segments as s", "s.association_id", "a.id")
    .select([
      "a.native_id",
      "s.season",
      "s.episode_start",
      "s.episode_end",
      "s.target_episode_start",
      "s.baseline",
      "s.needs_review",
    ])
    .where("a.media_id", "=", mediaId)
    .where("a.namespace", "=", namespace)
    .where("a.status", "=", "confirmed")
    .orderBy("s.season")
    .execute();

const mediaRow = (db: Db, id: string) =>
  db
    .selectFrom("media")
    .select(["baseline", "seasons", "merged_into_media_id"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

/** Every season at its own positions, numbered as TMDB does, in the parent's one baseline. */
async function expectWholeSeries(db: Db, parent: string) {
  const row = (entry: Entry, season: number, nativeId: string, position: number) => ({
    native_id: nativeId,
    season,
    episode_start: 1,
    episode_end: entry.episodes,
    target_episode_start: position,
    baseline: "douban",
    needs_review: false,
  });
  const entries = [FIRST, SECOND, THIRD];
  expect(await segmentsOf(db, parent, "tencent")).toEqual(
    entries.map((e, i) => row(e, i + 1, COLLECTION, e.position)),
  );
  expect(await segmentsOf(db, parent, "douban")).toEqual(
    entries.map((e, i) => row(e, i + 1, e.douban, 1)),
  );
  expect(await mediaRow(db, parent)).toMatchObject({
    baseline: "douban",
    seasons: SEASONS,
    merged_into_media_id: null,
  });
}

const merge = (
  db: Db,
  source: string,
  target: string,
  structure: TmdbSeasonStructure | null = STRUCTURE,
) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: source,
    mediaIdB: target,
    actorUserId: null,
    reason: `exploration_external_id_match:imdb:${IMDB}`,
    targetTmdbSeasons: structure,
    matchedExternalId: { namespace: "imdb", nativeId: IMDB },
  });

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

/** tv:80732 and the three Douban entries, as TMDB and Douban list them. */
function httpStub(request: ExternalHttpRequest) {
  const url = new URL(request.url);
  const json = (payload: unknown, status = 200) => ({
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    url: request.url,
  });
  const series = {
    id: 80732,
    name: "魔道祖师",
    original_name: "魔道祖师",
    first_air_date: "2018-07-09",
  };
  if (request.namespace === "tmdb") {
    if (url.pathname.endsWith("/changes"))
      return json({
        results: url.pathname.endsWith("/tv/changes") ? [{ id: 80732 }] : [],
        total_pages: 1,
        total_results: 1,
      });
    if (url.pathname.includes("/find/")) return json({ tv_results: [series], movie_results: [] });
    if (url.pathname.endsWith("/search/tv")) return json({ results: [series], total_results: 1 });
    if (url.pathname.includes("/search/")) return json({ results: [] });
    if (url.pathname.endsWith("/tv/80732"))
      return json({
        ...series,
        seasons: SEASONS.map((s) => ({
          season_number: s.season,
          episode_count: s.episodeCount,
          air_date: `${s.airYear}-07-09`,
        })),
        external_ids: { imdb_id: IMDB, tvdb_id: 341295 },
      });
    return json({}, 404);
  }
  const entry = [FIRST, SECOND, THIRD].find((e) => url.pathname.endsWith(`/${e.douban}`));
  if (entry && url.hostname === "frodo.douban.com")
    return json({
      title: entry.title,
      original_title: "",
      year: String(entry.year),
      is_tv: true,
      subtype: "tv",
      episodes_count: entry.episodes,
    });
  return json({}, 404);
}

describe("seasons sharing one collection on a Douban-baseline parent (#524)", () => {
  test.each([
    ["第二季 then 第三季", [SECOND, THIRD]],
    ["第三季 then 第二季", [THIRD, SECOND]],
  ])("魔道祖师 %s join 第一季, numbered as tv:80732", async (_, order) => {
    const db = await setupDb();
    const parent = await createParent(db);
    for (const entry of order) {
      const orphan = await createEntry(db, entry);
      expect(await merge(db, orphan, parent)).toMatchObject({
        merged: true,
        sourceMediaId: orphan,
        targetMediaId: parent,
        mergeResult: { flaggedSegmentCount: 0 },
      });
    }
    await expectWholeSeries(db, parent);
  });

  test("catalog exploration merges the orphans it once left in not_found", async () => {
    const db = await setupDb();
    const parent = await createParent(db);
    const orphans = [await createEntry(db, SECOND), await createEntry(db, THIRD)];
    for (const mediaId of orphans) {
      // Explored under the old rules, backing off for a month, its alert closed as rule version 2.
      await db
        .insertInto("demands")
        .values({
          media_id: mediaId,
          season: null,
          namespace_group: "catalog",
          status: "not_found",
          not_found_count: 6,
          last_explored_at: new Date(T0.getTime() - 3_600_000),
          next_eligible_at: new Date(T0.getTime() + 30 * 86_400_000),
          last_demanded_at: T0,
        })
        .execute();
    }
    const emitted: JobQueueMessage[] = [];
    let now = T0;
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({
        fetchExternal: httpStub,
        invokeModel: () => ({
          content: null,
          model: "test-model",
          toolCalls: [
            {
              id: "submit",
              name: "submit_tmdb_id",
              arguments: { nativeId: TMDB, rationale: "Same donghua." },
            },
          ],
        }),
      }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 } },
      now: () => now,
    });
    for (let minute = 0; minute <= 90; minute += 1) {
      now = new Date(T0.getTime() + minute * 60_000);
      await worker.scheduled({
        scheduledTime: now.getTime(),
        cron: "* * * * *",
        noRetry() {},
      } as ScheduledController);
      const bodies = emitted.splice(0);
      if (bodies.length > 0)
        await worker.queue({
          queue: "media-ref-jobs",
          messages: bodies.map((body, i): Message<JobQueueMessage> => ({
            id: `msg-${minute}-${i}`,
            timestamp: now,
            body,
            attempts: 1,
            ack() {},
            retry() {},
          })),
          metadata: { metrics: { backlogCount: bodies.length, backlogBytes: 0 } },
          ackAll() {},
          retryAll() {},
        } as MessageBatch<JobQueueMessage>);
      const left = await db
        .selectFrom("media")
        .select("id")
        .where("id", "in", orphans)
        .where("merged_into_media_id", "is", null)
        .execute();
      if (left.length === 0) break;
    }
    await expectWholeSeries(db, parent);
  }, 30_000);

  test("an open alert's retry merges the orphan", async () => {
    const db = await setupDb();
    const parent = await createParent(db);
    const orphan = await createEntry(db, SECOND);
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphan,
        status: "open",
        details: JSON.stringify({
          namespace: "imdb",
          nativeId: IMDB,
          claimantMediaId: orphan,
          otherMediaId: parent,
          matchedBy: { identityChain: SECOND.title },
          autoMergeAttempts: 3,
          autoMergeCheckedAt: "2026-12-13T13:00:33.000Z",
          autoMergeRuleVersion: 2,
          autoMergeBlockedReason: "disjoint_collection_positions",
        }),
      })
      .execute();
    const outbound = createFakeOutboundClient({ fetchExternal: httpStub });
    expect(
      await convergeDuplicateMedia(db, {
        now: T0,
        outbound,
        tmdbGateway: createTmdbGateway(outbound),
      }),
    ).toMatchObject({ mergedCount: 1 });
    expect(await mediaRow(db, orphan)).toMatchObject({ merged_into_media_id: parent });
    // The round restarted under the merge rules' version.
    const alert = await db
      .selectFrom("review_alerts")
      .select(["status", "details"])
      .executeTakeFirstOrThrow();
    expect(alert).toMatchObject({
      status: "resolved",
      details: { autoMergeRuleVersion: CATALOG_MERGE_RULES_VERSION, autoMergeAttempts: 1 },
    });
  });

  test("TMDB sync's merge on a TMDB-baseline parent keeps the orphan's positions too", async () => {
    const db = await setupDb();
    // Illustrative: the parent in TMDB's baseline, the series' IMDb ID still on the orphan.
    const parent = await createParent(db);
    await db
      .updateTable("media")
      .set({ baseline: "tmdb", seasons: JSON.stringify(SEASONS) })
      .where("id", "=", parent)
      .execute();
    await db.updateTable("segments").set({ baseline: "tmdb" }).execute();
    const orphan = await createEntry(db, SECOND);
    await db
      .updateTable("associations")
      .set({ media_id: orphan })
      .where("namespace", "=", "imdb")
      .execute();
    const outbound = createFakeOutboundClient({ fetchExternal: httpStub });
    await runTmdbDailySync(db, outbound, { now: T0, tmdbGateway: createTmdbGateway(outbound) });
    expect(await mediaRow(db, orphan)).toMatchObject({ merged_into_media_id: parent });
    expect(
      (await segmentsOf(db, parent, "tencent")).map((s) => [
        s.season,
        s.episode_end,
        s.target_episode_start,
      ]),
    ).toEqual([
      [1, 15, 1],
      [2, 8, 16],
    ]);
  });

  test("a conflict TMDB sync meets on a Douban-baseline parent merges on its alert's retry", async () => {
    const db = await setupDb();
    // Illustrative: the series' IMDb ID still on the orphan. Sync rewrites the parent's season list
    // in the same transaction, before it flags the segments a change puts in doubt, so it leaves
    // the join to the retry, which fetches the evidence again.
    const parent = await createParent(db);
    const orphan = await createEntry(db, SECOND);
    await db
      .updateTable("associations")
      .set({ media_id: orphan })
      .where("namespace", "=", "imdb")
      .execute();
    const outbound = createFakeOutboundClient({ fetchExternal: httpStub });
    const tmdbGateway = createTmdbGateway(outbound);
    await runTmdbDailySync(db, outbound, { now: T0, tmdbGateway });
    expect(await mediaRow(db, orphan)).toMatchObject({ merged_into_media_id: null });
    const alert = await db
      .selectFrom("review_alerts")
      .where("status", "=", "open")
      .select(["media_id", "details"])
      .executeTakeFirstOrThrow();
    expect(alert).toMatchObject({ media_id: parent, details: { source: "tmdb_sync" } });

    const later = new Date(T0.getTime() + 2 * 3_600_000);
    expect(await convergeDuplicateMedia(db, { now: later, outbound, tmdbGateway })).toMatchObject({
      mergedCount: 1,
    });
    expect(await mediaRow(db, orphan)).toMatchObject({ merged_into_media_id: parent });
    expect(
      (await segmentsOf(db, parent, "tencent")).map((s) => [
        s.season,
        s.episode_end,
        s.target_episode_start,
      ]),
    ).toEqual([
      [1, 15, 1],
      [2, 8, 16],
    ]);
  });

  const segmentUpdate = async (
    db: Db,
    mediaId: string,
    set: { non_linear?: boolean; needs_review?: boolean; target_episode_start?: number },
  ) => {
    await db
      .updateTable("segments")
      .set(set)
      .where("association_id", "in", (eb) =>
        eb
          .selectFrom("associations")
          .select("id")
          .where("media_id", "=", mediaId)
          .where("namespace", "=", "tencent"),
      )
      .execute();
  };
  const DISJOINT = "disjoint_collection_positions";
  // An unplaced entry's own season 1 is compared with the target's, before any collection is.
  const UNPLACED = "season_episode_count_mismatch";

  // All illustrative: 魔道祖师's data with one fact changed.
  test.each<
    [
      string,
      string,
      (db: Db) => Promise<{
        source: string;
        target: string;
        structure?: TmdbSeasonStructure | null;
      }>,
    ]
  >([
    [
      "no TMDB seasons were fetched",
      UNPLACED,
      async (db) => ({
        target: await createParent(db),
        source: await createEntry(db, SECOND),
        structure: null,
      }),
    ],
    [
      "the TMDB seasons are another series'",
      UNPLACED,
      async (db) => ({
        target: await createParent(db),
        source: await createEntry(db, SECOND),
        structure: { ...STRUCTURE, nativeId: "tv:999" },
      }),
    ],
    [
      "the target's TMDB ID is unconfirmed",
      UNPLACED,
      async (db) => {
        const target = await createParent(db);
        await db
          .updateTable("associations")
          .set({ status: "seed_unconfirmed" })
          .where("media_id", "=", target)
          .where("namespace", "=", "tmdb")
          .execute();
        return { target, source: await createEntry(db, SECOND) };
      },
    ],
    [
      "the target's season 1 is not TMDB's",
      DISJOINT,
      async (db) => ({
        target: await createParent(db, { ...FIRST, episodes: 14 }),
        source: await createEntry(db, SECOND),
      }),
    ],
    [
      "the target's title names another season than the one it lists",
      DISJOINT,
      async (db) => ({
        target: await createParent(db, { ...FIRST, title: "魔道祖师 第三季" }),
        source: await createEntry(db, SECOND),
      }),
    ],
    [
      "an unnumbered target could be either of two like seasons",
      DISJOINT,
      async (db) => ({
        target: await createParent(db, { ...FIRST, title: "魔道祖师" }),
        source: await createEntry(db, SECOND),
        structure: {
          ...STRUCTURE,
          seasons: [...SEASONS, { season: 4, episodeCount: 15, airYear: 2018 }],
        },
      }),
    ],
    [
      "the source is placed on no season",
      UNPLACED,
      async (db) => ({
        target: await createParent(db),
        source: await createEntry(db, { ...SECOND, title: "魔道祖师 番外", year: 2023 }),
      }),
    ],
    [
      "the collection orders the positions against the seasons",
      DISJOINT,
      async (db) => ({
        target: await createParent(db, { ...FIRST, position: 9 }),
        source: await createEntry(db, { ...SECOND, position: 1 }),
      }),
    ],
    [
      "the positions overlap",
      "conflicting_confirmed_segments",
      async (db) => ({
        target: await createParent(db),
        source: await createEntry(db, { ...SECOND, position: 15 }),
      }),
    ],
    [
      "the target's segment is flagged for review",
      DISJOINT,
      async (db) => {
        const target = await createParent(db);
        await segmentUpdate(db, target, { needs_review: true });
        return { target, source: await createEntry(db, SECOND) };
      },
    ],
    [
      "the source's segment is non-linear",
      DISJOINT,
      async (db) => {
        const source = await createEntry(db, SECOND);
        await segmentUpdate(db, source, { non_linear: true });
        return { target: await createParent(db), source };
      },
    ],
    [
      "the source's collection is unconfirmed",
      DISJOINT,
      async (db) => {
        const source = await createEntry(db, SECOND);
        await db
          .updateTable("associations")
          .set({ status: "seed_unconfirmed" })
          .where("media_id", "=", source)
          .where("namespace", "=", "tencent")
          .execute();
        return { target: await createParent(db), source };
      },
    ],
    [
      "the target's collection is locked",
      "locked_association",
      async (db) => {
        const target = await createParent(db);
        await db
          .updateTable("associations")
          .set({ locked: true })
          .where("media_id", "=", target)
          .where("namespace", "=", "tencent")
          .execute();
        return { target, source: await createEntry(db, SECOND) };
      },
    ],
    [
      "the source is another work",
      "title_mismatch",
      async (db) => ({
        target: await createParent(db),
        source: await createEntry(db, { ...SECOND, title: "天官赐福 第二季" }),
      }),
    ],
  ])("nothing merges when %s", async (_, blockReason, arrange) => {
    const db = await setupDb();
    const { source, target, structure } = await arrange(db);
    const before = await segmentsOf(db, target, "tencent");
    expect(
      await merge(db, source, target, structure === undefined ? STRUCTURE : structure),
    ).toMatchObject({ merged: false, blockReason });
    expect(await mediaRow(db, source)).toMatchObject({ merged_into_media_id: null });
    expect(await segmentsOf(db, target, "tencent")).toEqual(before);
  });
});
