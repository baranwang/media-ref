import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  createChangeRequest,
  createDefaultAdapterRegistry,
  DOUBAN_API,
  verifyAndAutoMergeDuplicateMedia,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type ModelInvocationRequest,
  type ModelInvocationResponse,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { createFakeOutboundClient } from "./bilibili-premiere.ts";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// #594: 豆瓣 26101916 「伦敦夜生活」 dates The World Ten Times Over by its US release (1965); TMDB
// movie:260305 has 1963. The review agent approved the request after comparing original title,
// director and leads, and the merge of the standing Douban media then failed as year_mismatch.
const NOW = new Date("2026-12-28T13:57:00Z");
const adapterRegistry = createDefaultAdapterRegistry();
const TITLE = "The World Ten Times Over";

type ToolArguments = ModelInvocationResponse["toolCalls"][number]["arguments"];

interface Film {
  originalTitle: string;
  year: number;
  runtime: number | null;
  directors: string[];
  cast: string[];
}
interface Scenario {
  douban?: Partial<Film>;
  tmdb?: Partial<Film>;
  /** Whether the session looks at the TMDB entry before it approves. */
  fetchesEntry?: boolean;
}

/** As both catalogs list them: TMDB translates only one of the names. */
const DOUBAN: Film = {
  originalTitle: TITLE,
  year: 1965,
  runtime: 93,
  directors: ["沃尔夫·里拉"],
  cast: ["西尔维娅·西姆斯", "爱德华·贾德", "朱恩·里奇"],
};
const TMDB: Film = {
  originalTitle: TITLE,
  year: 1963,
  runtime: 93,
  directors: ["Wolf Rilla"],
  cast: ["西尔维娅·西姆斯", "Edward Judd", "June Ritchie", "William Hartnell"],
};

const people = (names: string[]) => names.map((name) => ({ name }));

function stub(douban: Film, tmdb: Film) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const json = (payload: unknown): ExternalHttpResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      url: request.url,
    });
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/26101916"))
      return json({
        id: "26101916",
        title: "伦敦夜生活",
        original_title: douban.originalTitle,
        year: String(douban.year),
        type: "movie",
        subtype: "movie",
        is_tv: false,
        durations: douban.runtime === null ? [] : [`${douban.runtime}分钟`],
        pubdate: [`${douban.year}-12-15(美国)`],
        directors: people(douban.directors),
        actors: people(douban.cast),
      });
    if (pathname.endsWith("/movie/260305"))
      return json({
        id: 260305,
        title: tmdb.originalTitle,
        original_title: tmdb.originalTitle,
        release_date: `${tmdb.year}-10-31`,
        runtime: tmdb.runtime,
        external_ids: { imdb_id: "tt0057690" },
        credits: {
          crew: tmdb.directors.map((name) => ({ name, job: "Director" })),
          cast: people(tmdb.cast),
        },
      });
    if (request.namespace === "trakt") return json([]);
    throw new Error(`Unexpected request: ${request.url}`);
  };
}

/** Looks at both sides, then approves with a reason for every conflict. */
const approves =
  (fetchesEntry: boolean) =>
  (request: ModelInvocationRequest): ModelInvocationResponse => {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const fetches: Array<[string, ToolArguments]> = [
      ["get_collection", { namespace: "douban", id: "26101916" }],
    ];
    if (fetchesEntry) fetches.push(["get_catalog_entry", { source: "tmdb", id: "movie:260305" }]);
    const calls: Array<[string, ToolArguments]> =
      turn === 0 ? fetches : [["approve", { reasons: reasonsFor(request) }]];
    return {
      content: null,
      toolCalls: calls.map(([name, args], i) => ({
        id: `call_${turn}_${i}`,
        name,
        arguments: args,
      })),
      model: "test-model",
      usage: { inputTokens: 100, outputTokens: 10 },
    };
  };

function reasonsFor(request: ModelInvocationRequest) {
  const prompt = String(request.messages.find((m) => m.role === "user")!.content);
  const { conflicts } = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
    conflicts: Array<{ code: string }>;
  };
  return [...new Set(conflicts.map((c) => c.code))].map((code) => ({
    code,
    reason: "豆瓣与目录的原名、导演及主演一致，足以确认是同一部电影",
  }));
}

describe("an approved film whose two catalogs date it two years apart (#594)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(scenario: Scenario = {}) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const douban = { ...DOUBAN, ...scenario.douban };
    const orphan = await db
      .insertInto("media")
      .values({
        type: "movie",
        baseline: "douban",
        title: "伦敦夜生活",
        original_title: douban.originalTitle,
        year: douban.year,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: orphan.id,
        namespace: "douban",
        native_id: "26101916",
        status: "confirmed",
      })
      .execute();
    await db
      .insertInto("user")
      .values({
        id: "submitter-594",
        name: "Submitter",
        email: "submitter-594@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const outbound = createFakeOutboundClient({
      fetchExternal: stub(douban, { ...TMDB, ...scenario.tmdb }),
      invokeModel: approves(scenario.fetchesEntry ?? true),
    });
    return { db, outbound, orphanId: orphan.id };
  }

  /** Submits the request and runs its evidence check and review; returns how it was decided. */
  async function review(scenario: Scenario = {}) {
    const { db, outbound, orphanId } = await setup(scenario);
    const cr = await createChangeRequest(
      db,
      {
        submitterUserId: "submitter-594",
        targetExternalKey: "tmdb:movie:260305",
        namespace: "douban",
        nativeId: "26101916",
        segments: [],
        now: NOW,
      },
      { adapterRegistry, outbound, now: NOW },
    );
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      adapterRegistry,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
        tmdb: { accessToken: "test-tmdb-token" },
        reviewAgent: { dailyBudget: 10 },
        jobTypes: ["evidence_check", "review_agent"],
      },
      now: () => NOW,
    });
    for (let i = 0; i < 3; i += 1) {
      await worker.scheduled({
        scheduledTime: NOW.getTime(),
        cron: "* * * * *",
        noRetry() {},
      } as ScheduledController);
      for (const body of emitted.splice(0))
        await worker.queue({
          queue: "media-ref-jobs",
          messages: [
            { id: body.jobId, timestamp: NOW, body, attempts: 1, ack() {}, retry() {} },
          ] as Message<JobQueueMessage>[],
          metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
          ackAll() {},
          retryAll() {},
        } as MessageBatch<JobQueueMessage>);
    }
    const decided = await db
      .selectFrom("change_requests")
      .select(["status", "conflict_reason", "evidence"])
      .where("id", "=", cr.id)
      .executeTakeFirstOrThrow();
    const live = await db
      .selectFrom("media")
      .select(["id", "year"])
      .where("merged_into_media_id", "is", null)
      .execute();
    const held = await db
      .selectFrom("associations")
      .select(["media_id", "namespace", "native_id"])
      .where("namespace", "in", ["douban", "tmdb"])
      .where("status", "=", "confirmed")
      .orderBy("namespace")
      .execute();
    const reviewAgent = (decided.evidence as Record<string, any>).reviewAgent;
    return { decided, reviewAgent, live, held, orphanId };
  }

  const refusedAs = (reason: string) =>
    `approval_failed: SEGMENT_OVERLAP (merge_blocked: ${reason})`;

  test("The World Ten Times Over is approved and its two records become one", async () => {
    const { decided, reviewAgent, live, held } = await review();
    expect(reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
      reasons: [{ code: "year_mismatch" }],
      // What the merge went by stays with the verdict.
      filmIdentity: {
        collection: { directors: ["沃尔夫·里拉"], runtimeMinutes: 93 },
        catalog: { directors: ["Wolf Rilla"], runtimeMinutes: 93 },
      },
    });
    expect(decided.status).toBe("approved");
    expect(live).toHaveLength(1);
    expect(held).toEqual([
      { media_id: live[0]!.id, namespace: "douban", native_id: "26101916" },
      { media_id: live[0]!.id, namespace: "tmdb", native_id: "movie:260305" },
    ]);
  });

  test.each<[string, Scenario]>([
    [
      "the same director, no runtime listed",
      {
        douban: { directors: ["Wolf Rilla"], cast: [], runtime: null },
      },
    ],
    [
      "two of the same leads",
      {
        tmdb: { directors: [], cast: ["西尔维娅·西姆斯", "爱德华·贾德"], runtime: null },
      },
    ],
    [
      "the same director of a short, its seconds listed on one side and whole minutes on the other (#623)",
      { douban: { directors: ["Wolf Rilla"], cast: [], runtime: 4.52 }, tmdb: { runtime: 4 } },
    ],
  ])("%s confirm the film too", async (_name, scenario) => {
    expect((await review(scenario)).decided.status).toBe("approved");
  });

  test.each<[string, Scenario]>([
    ["other original titles", { douban: { originalTitle: "Pussycat Alley" } }],
    ["years three apart", { douban: { year: 1966 } }],
    ["another director", { tmdb: { directors: ["瓦尔·盖斯特"] } }],
    ["another cast", { tmdb: { cast: ["戴安娜·多丝", "赫伯特·洛姆"] } }],
    [
      "the same director's short of that title",
      { douban: { directors: ["Wolf Rilla"] }, tmdb: { runtime: 28 } },
    ],
    ["names in two scripts and another runtime", { tmdb: { cast: ["June Ritchie"], runtime: 98 } }],
    ["names in two scripts and no runtime", { tmdb: { cast: ["June Ritchie"], runtime: null } }],
    ["no credits on TMDB", { tmdb: { directors: [], cast: [] } }],
    ["a session that never looked at the TMDB entry", { fetchesEntry: false }],
  ])("%s: the approval is still refused as year_mismatch", async (_name, scenario) => {
    const { decided, reviewAgent, live, held, orphanId } = await review(scenario);
    expect(decided.status).toBe("rejected");
    expect(reviewAgent).toMatchObject({
      verdict: "reject",
      concluded: "approve",
      fallback: refusedAs("year_mismatch"),
    });
    // Rolled back whole: the Douban media stands alone, as before.
    expect(live).toEqual([{ id: orphanId, year: scenario.douban?.year ?? 1965 }]);
    expect(held).toEqual([{ media_id: orphanId, namespace: "douban", native_id: "26101916" }]);
  });

  test("the same pair is refused where no approval vouches for it", async () => {
    const { db, outbound, orphanId } = await setup();
    const other = await db
      .insertInto("media")
      .values({ type: "movie", title: TITLE, original_title: TITLE, year: 1963 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("associations")
      .values({
        media_id: other.id,
        namespace: "tmdb",
        native_id: "movie:260305",
        is_external_id: true,
        status: "confirmed",
      })
      .execute();
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: other.id,
        actorUserId: null,
        reason: "test_594",
        outbound,
        tmdbConfig: { accessToken: "test-tmdb-token" },
        now: NOW,
      }),
    ).toMatchObject({ merged: false, blockReason: "year_mismatch" });
  });
});
