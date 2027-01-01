import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import type { SegmentInput } from "@media-ref/client";
import {
  approveChangeRequest,
  bilibiliAdapter,
  createAdapterRegistry,
  createChangeRequest,
  createChangeRequestComment,
  createReviewAgentJobHandler,
  createEvidenceCheckJobHandler,
  claimDueJobs,
  completeJobWithFencing,
  getJobById,
  createDefaultAdapterRegistry,
  createExplorationJobHandler,
  scheduleExplorationJobs,
  rejectChangeRequest,
  enqueueJob,
  enqueuePendingReviews,
  ensureExplorationAgentUser,
  EXPLORATION_AGENT_USER_ID,
  iqiyiAdapter,
  mgtvAdapter,
  tencentAdapter,
  youkuAdapter,
  type AdapterRegistry,
  type CollectionInfo,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type ModelInvocationRequest,
  type ModelInvocationResponse,
  type ModelToolCall,
} from "@media-ref/core";
import { DOUBAN_API } from "@media-ref/core";
import { createFakeOutboundClient, premieredOn } from "./bilibili-premiere.ts";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  createBackgroundWorker,
  parseWorkerConfig,
  type BackgroundWorkerConfig,
  type BackgroundWorkerEnv,
} from "../src/index.ts";

// Review agent (ADR 0003 §1–3, §6): a change request the Evidence Gate sent to needs_review gets
// one model session before a human sees it. Only approve and keep-for-human so far (#75).

// A test key, and no pacing delays against the fake Douban.
DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

const T0 = new Date("2026-11-26T08:00:00.000Z");
const REVIEW_AGENT_USER_ID = "system:review-agent";

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

// 灵笼 第一季 on Bilibili: 16 feature entries; 中章 sits between 006 and 007 (ADR 0003 §6.1). Here
// it is listed by an episode name with no 中章 marker, so the Evidence Gate cannot tell it is an
// extra and the split needs the review agent; ss28891 lists it as 「中章」.
const LINGLONG_TITLES = [
  "001",
  "002",
  "003",
  "004",
  "005",
  "006",
  "觉醒",
  "007",
  "008",
  "009",
  "010",
  "011",
  "012",
  "终章上",
  "终章下",
  "特别篇",
];

/** Correct split for 灵笼: episodes 1–6 at positions 1–6, 7–12 at positions 8–13. */
const LINGLONG_SEGMENTS = [
  { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1, baseline: "tmdb" },
  { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 8, baseline: "tmdb" },
] satisfies SegmentInput[];

// 妻子的浪漫旅行 on TMDB: season n aired in WIFE_SEASON_YEARS[n - 1]; season 8 has 10 episodes.
const WIFE_SEASON_YEARS = [2018, 2019, 2020, 2021, 2022, 2023, 2024, 2026];
const wifeEpisodeCount = (season: number) => (season === 8 ? 10 : 12);

function wifeTmdbStub(url: string): ExternalHttpResponse | null {
  const season = url.match(/\/tv\/70001\/season\/(\d+)/)?.[1];
  if (season) {
    return jsonResponse(url, {
      episodes: Array.from({ length: wifeEpisodeCount(Number(season)) }, (_, i) => ({
        episode_number: i + 1,
        name: `第${i + 1}期`,
        air_date: `${WIFE_SEASON_YEARS[Number(season) - 1]}-03-01`,
      })),
    });
  }
  if (url.includes("/tv/70001")) {
    return jsonResponse(url, {
      id: 70001,
      name: "妻子的浪漫旅行",
      original_name: "妻子的浪漫旅行",
      first_air_date: "2018-03-01",
      seasons: WIFE_SEASON_YEARS.map((year, i) => ({
        season_number: i + 1,
        episode_count: wifeEpisodeCount(i + 1),
        air_date: `${year}-03-01`,
      })),
      external_ids: { imdb_id: null, tvdb_id: null },
    });
  }
  return null;
}

function httpStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (request.namespace === "tmdb") {
    const wife = wifeTmdbStub(url);
    if (wife) {
      return wife;
    }
    if (url.includes("/movie/383498")) {
      return jsonResponse(url, {
        id: 383498,
        title: "死侍2",
        original_title: "Deadpool 2",
        release_date: "2018-05-10",
        external_ids: { imdb_id: "tt5463162" },
      });
    }
    if (url.includes("/tv/91234/season/1")) {
      return jsonResponse(url, {
        episodes: Array.from({ length: 12 }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}集`,
          air_date: "2019-07-13",
          runtime: 25,
        })),
      });
    }
    if (url.includes("/tv/91234/season/0")) {
      return jsonResponse(url, {
        episodes: ["觉醒", "终章上", "终章下", "特别篇"].map((name, i) => ({
          episode_number: i + 1,
          name,
          air_date: "2019-09-01",
        })),
      });
    }
    if (url.includes("/tv/91234")) {
      return jsonResponse(url, {
        id: 91234,
        name: "灵笼",
        original_name: "灵笼",
        first_air_date: "2019-07-13",
        seasons: [
          { season_number: 0, episode_count: 4, air_date: "2019-09-01" },
          { season_number: 1, episode_count: 12, air_date: "2019-07-13" },
        ],
        external_ids: { imdb_id: "tt10914566", tvdb_id: 370001 },
      });
    }
  }
  if (request.namespace === "trakt") {
    return jsonResponse(url, []);
  }
  if (request.namespace === "bilibili" && url.includes("season_id=28888")) {
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 28888,
        title: "灵笼",
        type: 4,
        ...premieredOn("2019-07-13 11:00:00"),
        episodes: LINGLONG_TITLES.map((title, i) => ({
          id: 300000 + i,
          title,
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 1500000,
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=28891")) {
    // 灵笼 as Bilibili lists it, the extras named: 中章, 终章上下, 特别篇.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 28891,
        title: "灵笼",
        type: 4,
        ...premieredOn("2019-07-13 11:00:00"),
        episodes: LINGLONG_TITLES.with(6, "中章").map((title, i) => ({
          id: 330000 + i,
          title,
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 1500000,
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && /season_id=2889[23]\b/.test(url)) {
    // 灵笼 as a fan guide (#241): ss28892 is titled 「带你看《灵笼》」; ss28893 has the plain
    // title, but its entries run three minutes against TMDB's 25. Both are listed as features.
    const guide = url.includes("season_id=28892");
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: guide ? 28892 : 28893,
        title: guide ? "带你看《灵笼》" : "灵笼",
        type: 4,
        ...premieredOn("2019-07-13 11:00:00"),
        episodes: LINGLONG_TITLES.map((title, i) => ({
          id: (guide ? 340000 : 350000) + i,
          title,
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 180000,
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=28894")) {
    // 灵笼 as a Youku variety collection files a show (#290): each full 25-minute episode is
    // followed by two four-minute cuts (会员版, 超前营业版), so the cuts outnumber the episodes.
    // No entry names its episode, so the gate cannot verify the skipped positions itself.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 28894,
        title: "灵笼",
        type: 4,
        ...premieredOn("2019-07-13 11:00:00"),
        episodes: Array.from({ length: 12 }).flatMap((_, i) =>
          ["正片", "会员版", "超前营业版"].map((cut, j) => ({
            id: 360000 + i * 3 + j,
            title: cut,
            long_title: "",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: j > 0 ? 240000 : 1500000,
          })),
        ),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=28889")) {
    // 灵笼's second half on its own: TMDB season 1 episodes 7–12.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 28889,
        title: "灵笼",
        type: 4,
        ...premieredOn("2019-09-01 11:00:00"),
        episodes: LINGLONG_TITLES.slice(7, 13).map((title, i) => ({
          id: 310000 + i,
          title,
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 1500000,
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=28890")) {
    // 灵笼 with episodes 1 and 2 in one entry, as 银魂 on Bilibili opens with 「01-02」.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 28890,
        title: "灵笼",
        type: 4,
        ...premieredOn("2019-07-13 11:00:00"),
        episodes: ["001-002", ...LINGLONG_TITLES.slice(2, 6), ...LINGLONG_TITLES.slice(7, 13)].map(
          (title, i) => ({
            id: 320000 + i,
            title,
            long_title: "",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: 1500000,
          }),
        ),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=77777")) {
    // The 2026 season, which is TMDB season 8.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 77777,
        title: "妻子的浪漫旅行2026",
        type: 7,
        ...premieredOn("2026-03-01 12:00:00"),
        episodes: Array.from({ length: 10 }, (_, i) => ({
          id: 400000 + i,
          title: String(i + 1),
          long_title: `第${i + 1}期`,
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 5400000,
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=46072")) {
    // 死侍2, listed on Bilibili in 2023: without its media's premiere date, the year is unknown.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 46072,
        title: "死侍2",
        type: 2,
        publish: { pub_time: "2023-10-05 18:00:00" },
        episodes: [{ id: 500000, title: "正片", badge: "付费", badge_type: 0, section_type: 0 }],
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=46073")) {
    // The same film on a page that lists no feature episode, as Youku does for some films.
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: 46073,
        title: "死侍2",
        type: 2,
        ...premieredOn("2018-05-10 00:00:00"),
        episodes: [],
      },
    });
  }
  if (request.namespace === "bilibili" && url.includes("season_id=404404")) {
    return jsonResponse(url, { code: -404, message: "啥都木有" });
  }
  throw new Error(`Unexpected outbound request: ${request.namespace} ${url}`);
}

function createScheduledController(scheduledTime: Date): ScheduledController {
  return { scheduledTime: scheduledTime.getTime(), cron: "* * * * *", noRetry() {} };
}

function createQueueBatch(bodies: JobQueueMessage[]): MessageBatch<JobQueueMessage> {
  const messages: Message<JobQueueMessage>[] = bodies.map((body, index) => ({
    id: `msg-${index}-${body.jobId}-${body.leaseGeneration}`,
    timestamp: T0,
    body,
    attempts: 1,
    ack() {},
    retry() {},
  }));
  return {
    queue: "media-ref-jobs",
    messages,
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

type ScriptedModel = (request: ModelInvocationRequest) => ModelInvocationResponse;

function reply(
  turn: number,
  calls: Array<[string, ModelToolCall["arguments"]]>,
  usage = { inputTokens: 1000, outputTokens: 100 },
): ModelInvocationResponse {
  return {
    content: null,
    toolCalls: calls.map(([name, args], i) => ({ id: `call_${turn}_${i}`, name, arguments: args })),
    model: "test-model",
    usage,
  };
}

const turnOf = (request: ModelInvocationRequest) =>
  request.messages.filter((m) => m.role === "assistant").length;

/**
 * Conflict codes the session is shown, read back from the first user message: of its one request,
 * or of request `number` in a same-work group.
 */
function conflictCodes(request: ModelInvocationRequest, number = 1): string[] {
  const prompt = request.messages.find((m) => m.role === "user")!.content;
  type Conflicts = { conflicts: Array<{ code: string }> };
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{"))) as Conflicts & {
    changeRequests?: Conflicts[];
  };
  const shown = payload.changeRequests?.[number - 1] ?? payload;
  return [...new Set(shown.conflicts.map((c) => c.code))];
}

/** How many requests the session decides: one, or the numbered list of a same-work group. */
function requestCount(request: ModelInvocationRequest): number {
  const prompt = request.messages.find((m) => m.role === "user")!.content;
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{"))) as { changeRequests?: unknown[] };
  return payload.changeRequests?.length ?? 1;
}

/** The number a same-work group gives the request for this collection. */
function requestNumberOf(request: ModelInvocationRequest, nativeId: string): number {
  const prompt = request.messages.find((m) => m.role === "user")!.content;
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
    changeRequests: Array<{ request: number; changeRequest: { nativeId: string } }>;
  };
  return payload.changeRequests.find((r) => r.changeRequest.nativeId === nativeId)!.request;
}

function reasonsFor(request: ModelInvocationRequest, number = 1) {
  return conflictCodes(request, number).map((code) => ({
    code,
    reason: "平台多出的 4 条是中章、终章上下、特别篇，TMDB 放在第 0 季",
  }));
}

/** Fetches the collection and season 1, then approves with a reason per conflict code. */
const approvesLikeLinglong: ScriptedModel = (request) => {
  const turn = turnOf(request);
  if (turn === 0) {
    return reply(turn, [
      ["get_collection", { namespace: "bilibili", id: "ss28888" }],
      ["get_catalog_season", { season: 1 }],
      ["get_catalog_season", { season: 0 }],
    ]);
  }
  return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
};

/** Bilibili, but its collection names an IMDb ID other than the catalog's: shared_id_conflict. */
const conflictingIdRegistry = createAdapterRegistry([
  {
    ...bilibiliAdapter,
    async fetchCollection(id, outbound) {
      const result = await bilibiliAdapter.fetchCollection(id, outbound);
      return result.status === "found"
        ? { ...result, info: { ...result.info, externalIds: { imdb: "tt0000001" } } }
        : result;
    },
  },
]);

async function setup(
  invokeModel: ScriptedModel,
  reviewAgent: BackgroundWorkerConfig["reviewAgent"] = {},
  adapterRegistry: AdapterRegistry = createDefaultAdapterRegistry(),
  workerConfig: Partial<BackgroundWorkerConfig> = {},
  fetchExternal: (request: ExternalHttpRequest) => ExternalHttpResponse = httpStub,
  callWebTool?: (name: string, args: Record<string, unknown>) => string,
) {
  const testDb = await createTestDb();
  const outbound = createFakeOutboundClient({
    fetchExternal,
    invokeModel,
    ...(callWebTool ? { callWebTool } : {}),
  });
  const emitted: JobQueueMessage[] = [];
  const worker = createBackgroundWorker({
    db: testDb.writeDb,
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
      reviewAgent: { dailyBudget: 10, ...reviewAgent },
      ...workerConfig,
    },
    now: () => T0,
  });

  const submit = async (
    nativeId = "ss28888",
    overrides: Partial<Parameters<typeof createChangeRequest>[1]> = {},
  ) => {
    await ensureExplorationAgentUser(testDb.writeDb);
    const cr = await createChangeRequest(
      testDb.writeDb,
      {
        submitterUserId: EXPLORATION_AGENT_USER_ID,
        submitterType: "agent",
        targetExternalKey: "tmdb:tv:91234",
        namespace: "bilibili",
        nativeId,
        variantDescription: "原声",
        setDefaultVariant: true,
        segments: LINGLONG_SEGMENTS,
        now: T0,
        ...overrides,
      },
      { adapterRegistry, outbound, now: T0 },
    );
    return cr.id;
  };

  /** Claims due jobs and runs each message once; returns what ran. */
  const tick = async () => {
    emitted.length = 0;
    await worker.scheduled(createScheduledController(T0));
    const ran = [...emitted];
    for (const message of ran) {
      await worker.queue(createQueueBatch([message]));
    }
    return ran;
  };

  /** Runs ticks until no job is left; returns the job types that ran, in order. */
  const drain = async () => {
    const ran: JobQueueMessage[] = [];
    for (let i = 0; i < 5; i += 1) {
      const batch = await tick();
      if (batch.length === 0) {
        break;
      }
      ran.push(...batch);
    }
    return ran;
  };

  const changeRequest = (id: string) =>
    testDb.readDb
      .selectFrom("change_requests")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  return { testDb, outbound, worker, emitted, submit, tick, drain, changeRequest };
}

describe("review agent (#75)", () => {
  const handles: TestDbHandle[] = [];
  const track = <T extends { testDb: TestDbHandle }>(ctx: T) => {
    handles.push(ctx.testDb);
    return ctx;
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  test("灵笼: the model fetched the collection and season and explained every conflict, so the change request is approved by the review agent", async () => {
    const { testDb, submit, drain, changeRequest, outbound } = track(
      await setup(approvesLikeLinglong),
    );
    const id = await submit();

    const ran = await drain();

    expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
    const cr = await changeRequest(id);
    expect(cr.status).toBe("approved");
    expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
    const evidence = cr.evidence as Record<string, any>;
    expect(evidence.gate.decision).toBe("needs_review");
    expect(evidence.reviewAgent).toMatchObject({ verdict: "approve", fallback: null });
    expect(evidence.reviewAgent.reasons.map((r: { code: string }) => r.code)).toEqual(
      conflictCodes(outbound.modelRequests[0]!),
    );
    // The split mapping is live, as a reviewer's approval would have made it.
    const association = await testDb.readDb
      .selectFrom("associations")
      .select(["id", "status"])
      .where("namespace", "=", "bilibili")
      .where("native_id", "=", "ss28888")
      .executeTakeFirstOrThrow();
    expect(association.status).toBe("confirmed");
    expect(cr.applied_association_id).toBe(association.id);

    // The session's tools: the query tools minus platform search, and the conclusions.
    const toolNames = outbound.modelRequests[0]!.tools!.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "get_collection",
        "get_catalog_season",
        "approve",
        "reject_with_correction",
        "reject",
      ]),
    );
    expect(toolNames).not.toContain("search_platform");

    // Two turns of 1100 tokens count towards the day's model usage, and one review is used.
    const budget = await testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select(["tokens_used", "review_consumed"])
      .executeTakeFirstOrThrow();
    expect(Number(budget.tokens_used)).toBe(2200);
    expect(budget.review_consumed).toBe(1);
  });

  test("two collections of the same work are decided in one session, each with its own verdict", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_collection", { namespace: "bilibili", id: "ss28889" }],
          ["get_catalog_season", { season: 1 }],
          ["get_catalog_season", { season: 0 }],
        ]);
      }
      const full = requestNumberOf(request, "ss28888");
      return reply(turn, [
        ["approve", { request: full, reasons: reasonsFor(request, full) }],
        [
          "reject",
          { request: requestNumberOf(request, "ss28889"), opinion: "只有后半季，提交的段对不上" },
        ],
      ]);
    };
    const { testDb, submit, drain, changeRequest, outbound } = track(await setup(model));
    const full = await submit();
    const half = await submit("ss28889", {
      segments: [
        { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 2, baseline: "tmdb" },
      ],
    });

    const ran = await drain();

    expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "evidence_check", "review_agent"]);
    expect(outbound.modelRequests).toHaveLength(2);
    const first = outbound.modelRequests[0]!;
    expect(requestCount(first)).toBe(2);
    const approve = first.tools!.find((t) => t.name === "approve")!;
    expect(approve.parameters).toMatchObject({ required: ["request", "reasons"] });
    expect(await changeRequest(full)).toMatchObject({
      status: "approved",
      evidence: { reviewAgent: { verdict: "approve", fallback: null } },
    });
    expect(await changeRequest(half)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject", opinion: "只有后半季，提交的段对不上" } },
    });
    // One session, one of the day's reviews.
    const budget = await testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("review_consumed")
      .executeTakeFirstOrThrow();
    expect(budget.review_consumed).toBe(1);
  });

  test("a request the group session leaves without a conclusion is rejected; the others keep theirs", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_catalog_season", { season: 1 }],
          ["get_catalog_season", { season: 0 }],
        ]);
      }
      // Concludes the full collection twice and never the half one.
      const full = requestNumberOf(request, "ss28888");
      return reply(turn, [
        ["approve", { request: full, reasons: reasonsFor(request, full) }],
        ["reject", { request: full, opinion: "再来一次" }],
        ["reject", { request: 3, opinion: "没有这张" }],
      ]);
    };
    const { submit, drain, changeRequest } = track(await setup(model));
    const full = await submit();
    const half = await submit("ss28889", {
      segments: [
        { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 2, baseline: "tmdb" },
      ],
    });

    await drain();

    expect((await changeRequest(full)).status).toBe("approved");
    expect(await changeRequest(half)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject", concluded: null } },
    });
  });

  test("a job queued by an unreviewable request reviews its work's reviewable one, with that one's prompt", async () => {
    const { testDb, submit, tick, drain, changeRequest, outbound } = track(
      await setup(approvesLikeLinglong),
    );
    const full = await submit();
    const half = await submit("ss28889", {
      segments: [
        { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 2, baseline: "tmdb" },
      ],
    });
    await tick(); // Evidence for both: one shared review job.
    // The job came from the half request, which no review can approve.
    await testDb.writeDb
      .updateTable("change_requests")
      .set({ conflict_reason: "locked_association_challenged" })
      .where("id", "=", half)
      .execute();
    await testDb.writeDb
      .updateTable("background_jobs")
      .set({ payload: JSON.stringify({ changeRequestId: half }) })
      .where("job_type", "=", "review_agent")
      .execute();

    await drain();

    const prompt = outbound.modelRequests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(prompt).toContain("ss28888");
    expect(prompt).not.toContain("ss28889");
    expect((await changeRequest(full)).status).toBe("approved");
    expect(await changeRequest(half)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject", fallback: "locked_association_challenged" } },
    });
  });

  test("a review waits, without a session or an attempt, for a same-work request still collecting evidence", async () => {
    const { testDb, worker, emitted, submit, tick, outbound } = track(
      await setup(approvesLikeLinglong),
    );
    const id = await submit();
    await tick(); // Evidence: needs_review, its review queued.
    await submit("ss28889"); // Another platform's request, just submitted.
    emitted.length = 0;
    await worker.scheduled(createScheduledController(T0));
    const review = emitted.find((m) => m.jobType === "review_agent")!;
    await worker.queue(createQueueBatch([review]));

    const job = (await getJobById(testDb.writeDb, review.jobId))!;
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    expect(job.runAfter).toEqual(new Date(T0.getTime() + 60_000));
    expect(outbound.modelRequests).toHaveLength(0);

    // Past the wait, the request is reviewed without the one still collecting evidence.
    const later = new Date(T0.getTime() + 11 * 60_000);
    const handler = createReviewAgentJobHandler({
      dailyBudget: 10,
      tmdbConfig: { accessToken: "fixture" },
    });
    const outcome = await handler({ db: testDb.writeDb, outbound, job, now: later });
    expect(outcome).toMatchObject({
      status: "completed",
      result: { changeRequestId: id, verdict: "approve" },
    });
    expect(requestCount(outbound.modelRequests[0]!)).toBe(1);
  });

  test("a session whose request a media merge moved to another season meanwhile decides nothing (#211, #213)", async () => {
    const { testDb, worker, emitted, submit, tick, changeRequest, outbound } = track(
      await setup(approvesLikeLinglong),
    );
    const db = testDb.writeDb;
    const id = await submit();
    await tick(); // Evidence: needs_review, its review queued.
    emitted.length = 0;
    await worker.scheduled(createScheduledController(T0));
    const message = emitted.find((m) => m.jobType === "review_agent")!;
    const job = (await getJobById(db, message.jobId))!;
    const handler = createReviewAgentJobHandler({
      dailyBudget: 10,
      tmdbConfig: { accessToken: "fixture" },
    });
    const outcome = await handler({ db, outbound, job, now: T0 });
    if (outcome.status !== "completed" || !outcome.onCommit)
      throw new Error("expected a review decision");
    expect(outcome.result).toMatchObject({ changeRequestId: id, verdict: "approve" });

    // Meanwhile a merge moved the request onto season 2 and its fresh evidence check sent it
    // back to needs_review: still the status the session read, but not the request it judged.
    const before = await changeRequest(id);
    const moved = (before.segments ?? []).map((s) => ({
      ...s,
      season: 2,
    }));
    await db
      .updateTable("change_requests")
      .set({ segments: JSON.stringify(moved), evidence: JSON.stringify({ refreshed: true }) })
      .where("id", "=", id)
      .execute();

    const commit = await completeJobWithFencing(db, {
      jobId: job.id,
      leaseGeneration: job.leaseGeneration,
      result: outcome.result,
      onCommit: outcome.onCommit,
      now: T0,
    });
    expect(commit.applied).toBe(true);
    const after = await changeRequest(id);
    expect(after).toMatchObject({
      status: "needs_review",
      reviewer_user_id: null,
      evidence: { refreshed: true },
    });
    expect(after.segments).toEqual(moved);
    expect(after.evidence).not.toHaveProperty("reviewAgent");
    expect(
      await db
        .selectFrom("associations")
        .select("id")
        .where("namespace", "=", "bilibili")
        .execute(),
    ).toEqual([]);
    expect((await getJobById(db, job.id))!.result).toMatchObject({
      changeRequestId: id,
      verdict: null,
      fallback: "changed_during_review",
    });
    // The cron queues its next review, on the request as it is now.
    expect(await enqueuePendingReviews(db, { now: T0 })).toBe(1);
  });

  test("an evidence check whose request a media merge moved while it ran decides nothing (#211, #213)", async () => {
    const { testDb, submit, changeRequest, outbound } = track(await setup(approvesLikeLinglong));
    const db = testDb.writeDb;
    const id = await submit();
    const [job] = await claimDueJobs(db, {
      now: T0,
      batchSize: 1,
      leaseDurationMs: 5 * 60_000,
      jobTypes: ["evidence_check"],
    });
    const handler = createEvidenceCheckJobHandler({
      adapterRegistry: createDefaultAdapterRegistry(),
      tmdbConfig: { accessToken: "test-tmdb-token" },
    });
    const outcome = await handler({ db, outbound, job: job!, now: T0 });
    if (outcome.status !== "completed" || !outcome.onCommit)
      throw new Error("expected an evidence decision");

    // A merge the check's job fence missed moved the request onto season 2 meanwhile.
    const before = await changeRequest(id);
    const moved = (before.segments ?? []).map((s) => ({ ...s, season: 2 }));
    await db
      .updateTable("change_requests")
      .set({ segments: JSON.stringify(moved) })
      .where("id", "=", id)
      .execute();

    const commit = await completeJobWithFencing(db, {
      jobId: job!.id,
      leaseGeneration: job!.leaseGeneration,
      result: outcome.result,
      onCommit: outcome.onCommit,
      now: T0,
    });
    expect(commit.applied).toBe(true);
    const after = await changeRequest(id);
    expect(after.status).toBe("pending_evidence");
    expect(after.segments).toEqual(moved);
    expect(after.evidence).toEqual(before.evidence);
    expect((await getJobById(db, job!.id))!.result).toMatchObject({
      discarded: "changed_during_check",
    });
  });

  test("死侍2: a movie has no season to correct, so the session approves its year conflict with the collection alone", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [["get_collection", { namespace: "bilibili", id: "ss46072" }]]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: [
              {
                code: "year_missing",
                reason: "平台没给首映年份，标题和类型都是 2018 年的这部电影",
              },
            ],
          },
        ],
      ]);
    };
    const { submit, drain, changeRequest, outbound } = track(await setup(model));
    const id = await submit("ss46072", { targetExternalKey: "tmdb:movie:383498", segments: [] });

    await drain();

    const first = outbound.modelRequests[0]!;
    expect(conflictCodes(first)).toEqual(["year_missing"]);
    const toolNames = first.tools!.map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["approve", "reject"]));
    expect(toolNames).not.toContain("reject_with_correction");
    expect(first.messages[0]!.content).toContain("The catalog entry is a movie");
    const cr = await changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  test("恐怖游轮 (#81cce62f): a film whose collection lists no feature episode still counts as fetched, so the approval holds", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [["get_collection", { namespace: "bilibili", id: "ss46073" }]]);
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };
    const { submit, drain, changeRequest, outbound } = track(await setup(model));
    const id = await submit("ss46073", { targetExternalKey: "tmdb:movie:383498", segments: [] });

    await drain();

    expect(conflictCodes(outbound.modelRequests[0]!)).toContain("episode_count_missing");
    const cr = await changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  const approveAfter =
    (queries: Array<[string, ModelToolCall["arguments"]]>, dropReason = false): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, queries);
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request).slice(dropReason ? 1 : 0) }]]);
    };

  test.each([1, 3])(
    "approval needs evidence for every split installment, starting at E%i",
    async (fromEpisode) => {
      const registry = createAdapterRegistry([
        {
          ...bilibiliAdapter,
          async fetchCollection(id) {
            const titles = ["第1期(一)", "第1期(二)", "第2期(一)", "第2期(二)"];
            return {
              status: "found",
              info: {
                namespace: "bilibili",
                canonicalId: id,
                mediaType: "tv",
                title: "灵笼",
                year: 2019,
                featureEpisodeCount: titles.length,
                featureEpisodes: titles.map((title, index) => ({ index: index + 1, title })),
              },
            };
          },
        },
      ]);
      const model = approveAfter([
        ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ["get_catalog_season", { season: 1, fromEpisode }],
      ]);
      const context = track(
        await setup(model, {}, registry, {}, (request) => {
          if (!request.url.includes("/tv/91234/season/1")) return httpStub(request);
          return jsonResponse(request.url, {
            episodes: Array.from({ length: 12 }, (_, index) => ({
              episode_number: index + 1,
              name: `第${index + 1}集`,
              air_date: `2019-07-${13 + index}`,
            })),
          });
        }),
      );
      const id = await context.submit("ss28888", {
        segments: [{ season: 1, baseline: "tmdb", episodeStart: 1, targetEpisodeStart: 1 }],
      });
      await context.drain();
      expect(conflictCodes(context.outbound.modelRequests[0]!)).toContain(
        "segment_split_installment_entries",
      );
      expect(await context.changeRequest(id)).toMatchObject({
        status: fromEpisode === 1 ? "approved" : "rejected",
        evidence: {
          reviewAgent: {
            fallback: fromEpisode === 1 ? null : "segment_split_installment_unverified",
          },
        },
      });
    },
  );

  test.each([
    {
      name: "approve after an empty collection window",
      model: approveAfter([
        ["get_collection", { namespace: "bilibili", id: "ss28888", fromPosition: 99 }],
        ["get_catalog_season", { season: 1 }],
      ]),
      fallback: "collection_not_fetched",
    },
    {
      name: "approve after an empty season window",
      model: approveAfter([
        ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ["get_catalog_season", { season: 1, fromEpisode: 99 }],
      ]),
      fallback: "season_not_fetched: 1",
    },
    {
      name: "approve without fetching the collection",
      model: approveAfter([["get_catalog_season", { season: 1 }]]),
      fallback: "collection_not_fetched",
    },
    {
      name: "approve without fetching the season the segments name",
      model: approveAfter([
        ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ["get_catalog_season", { season: 0 }],
      ]),
      fallback: "season_not_fetched: 1",
    },
    {
      name: "approve without a reason for every conflict code",
      model: approveAfter(
        [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_catalog_season", { season: 1 }],
        ],
        true,
      ),
      fallback: "no_reason_for: target_episode_start_mismatch",
    },
    {
      name: "a model that stops without a conclusion",
      model: (() => ({
        content: "I am not sure.",
        toolCalls: [],
        model: "test-model",
      })) as ScriptedModel,
      fallback: "no_decision",
    },
    {
      name: "a session that spends its token budget without concluding",
      model: ((request) =>
        reply(turnOf(request), [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ])) as ScriptedModel,
      config: { maxTaskTokens: 2000 },
      fallback: "tokens_exhausted",
    },
  ])(
    "$name rejects the change request; exploration tries again later",
    async ({ model, config, fallback }) => {
      const { submit, drain, changeRequest } = track(await setup(model, config));
      const id = await submit();

      await drain();

      const cr = await changeRequest(id);
      expect(cr.status).toBe("rejected");
      expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
      const evidence = cr.evidence as Record<string, any>;
      expect(evidence.reviewAgent).toMatchObject({ verdict: "reject", fallback });
      // The gate's evidence stays next to the verdict.
      expect(evidence.gate.decision).toBe("needs_review");
    },
  );

  test("a model that stops without a conclusion is asked once to conclude, with only the conclusion tools left", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      if (turn === 1) {
        return { content: "看起来没问题。", toolCalls: [], model: "test-model" };
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };
    const { submit, drain, changeRequest, outbound } = track(await setup(model));
    const id = await submit();

    await drain();

    const cr = await changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
    const nudged = outbound.modelRequests.at(-1)!;
    expect(nudged.messages.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("approve"),
    });
    expect(nudged.tools!.map((t) => t.name).sort()).toEqual(
      ["approve", "reject", "reject_with_correction"].sort(),
    );
  });

  test("an approval without its reasons comes back once, so the model can give them (#289)", async () => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [["approve", { reasons: turn === 1 ? [] : reasonsFor(request) }]]);
    };
    const { submit, drain, changeRequest, outbound } = track(await setup(model));
    const id = await submit();

    await drain();

    const cr = await changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
    const refused = outbound.modelRequests[2]!.messages.filter((m) => m.role === "tool").at(-1);
    expect(refused?.content).toContain("MISSING_REASONS");
    expect(refused?.content).toContain("target_episode_start_mismatch");
  });

  test("a session that runs out of time mid-turn is a rejection, not an outage to retry", async () => {
    // The model never answers: the session's time budget ends the call.
    const model = (() => new Promise(() => {})) as unknown as ScriptedModel;
    const { testDb, submit, drain, changeRequest } = track(
      await setup(model, { maxDurationMs: 500 }),
    );
    const id = await submit();

    await drain();

    const cr = await changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: "time_up",
    });
    expect(
      await testDb.readDb
        .selectFrom("background_jobs")
        .select("id")
        .where("job_type", "=", "review_agent")
        .where("status", "=", "pending")
        .execute(),
    ).toEqual([]);
  });

  test("fetches in the same turn as the approval do not count: the approval comes back once, then counts", async () => {
    const model: ScriptedModel = (request) =>
      reply(turnOf(request), [
        ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ["get_catalog_season", { season: 1 }],
        ["approve", { reasons: reasonsFor(request) }],
      ]);
    const { submit, drain, changeRequest, outbound } = track(await setup(model));
    const id = await submit();

    await drain();

    // The model never saw what it fetched in the approval's turn: the check sends it back.
    const refused = outbound.modelRequests[1]!.messages.find(
      (m) => m.role === "tool" && m.name === "approve",
    )!;
    expect(JSON.parse(refused.content)).toMatchObject({
      ok: false,
      error: "CODE_CHECK_FAILED",
      message: expect.stringContaining("collection_not_fetched"),
    });
    // Its next approval rests on what it had seen by then.
    expect((await changeRequest(id)).status).toBe("approved");
  });

  test("a fetch answered TIME_UP does not count, even when it finishes before the approval", async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      return turn === 0
        ? reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss28888" }],
            ["get_catalog_season", { season: 1 }],
          ])
        : reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };
    // Searching gets 1500 of the 2000 ms; the collection fetch outlasts it.
    const ctx = track(await setup(model, { maxDurationMs: 2000 }));
    const id = await ctx.submit();
    await ctx.tick(); // evidence_check
    const fetchExternal = ctx.outbound.fetchExternal.bind(ctx.outbound);
    ctx.outbound.fetchExternal = async (request) => {
      if (request.url.includes("season_id=28888")) {
        await released;
      }
      return fetchExternal(request);
    };
    const invokeModel = ctx.outbound.invokeModel.bind(ctx.outbound);
    ctx.outbound.invokeModel = async (request) => {
      if (turnOf(request) > 0) {
        // The late fetch completes before the model concludes.
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return invokeModel(request);
    };

    await ctx.tick(); // review_agent

    const toolReplies = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
    expect(JSON.parse(toolReplies[0]!.content)).toMatchObject({ error: "TIME_UP" });
    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: "collection_not_fetched",
    });
  });

  test("reject stores the model's opinion as the rejection reason", async () => {
    const model: ScriptedModel = (request) =>
      reply(turnOf(request), [["reject", { opinion: "季号看起来不对" }]]);
    const { submit, drain, changeRequest } = track(await setup(model));
    const id = await submit();

    await drain();

    const cr = await changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      opinion: "季号看起来不对",
      fallback: null,
    });
  });

  test.each([
    { name: "shared_id_conflict", registry: conflictingIdRegistry, nativeId: "ss28888" },
    { name: "collection_not_found", registry: undefined, nativeId: "ss404404" },
  ])(
    "$name: approval is impossible, so it is rejected without a model",
    async ({ name, registry, nativeId }) => {
      const { submit, drain, changeRequest, outbound, testDb } = track(
        await setup(approvesLikeLinglong, {}, registry),
      );
      const id = await submit(nativeId);

      const ran = await drain();

      expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
      expect(outbound.modelRequests).toHaveLength(0);
      const cr = await changeRequest(id);
      expect(cr.status).toBe("rejected");
      expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "reject",
        fallback: expect.stringContaining(name),
      });
      // No daily slot spent.
      const budget = await testDb.readDb
        .selectFrom("exploration_daily_budget")
        .select("review_consumed")
        .executeTakeFirst();
      expect(budget?.review_consumed ?? 0).toBe(0);
    },
  );

  test.each(["media_type_mismatch", "segment_episode_out_of_range", "segment_season_not_found"])(
    "an explained %s cannot be approved",
    async (code) => {
      const ctx = track(await setup(approvesLikeLinglong));
      const id = await ctx.submit();
      await ctx.tick();
      const evidence = (await ctx.changeRequest(id)).evidence!;
      await ctx.testDb.writeDb
        .updateTable("change_requests")
        .where("id", "=", id)
        .set({
          conflict_reason: code,
          evidence: JSON.stringify({ ...evidence, gate: { conflicts: [{ code }] } }),
        })
        .execute();
      await ctx.drain();
      expect(await ctx.changeRequest(id)).toMatchObject({
        status: "rejected",
        evidence: {
          reviewAgent: {
            verdict: "reject",
            concluded: "approve",
            fallback: `non_overridable_conflict: ${code}`,
          },
        },
      });
    },
  );

  test("a stored-only catalog season does not count as fetched", async () => {
    const ctx = track(await setup(approvesLikeLinglong));
    const id = await ctx.submit();
    await ctx.tick();
    const fetchExternal = ctx.outbound.fetchExternal.bind(ctx.outbound);
    ctx.outbound.fetchExternal = (request) =>
      request.namespace === "tmdb" && request.url.includes("/season/")
        ? Promise.resolve(jsonResponse(request.url, {}, 503))
        : fetchExternal(request);
    await ctx.drain();
    expect(await ctx.changeRequest(id)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { fallback: "season_not_fetched: 1" } },
    });
  });

  test.each([
    { nextPosition: 7, expected: "approved" },
    { nextPosition: 6, expected: "rejected" },
    { nextPosition: 12, expected: "rejected" },
  ])(
    "mixed approval checks linear positions only (second linear segment starts at $nextPosition)",
    async ({ nextPosition, expected }) => {
      const ctx = track(await setup(approvesLikeLinglong));
      const id = await ctx.submit("ss28888", {
        segments: [
          {
            season: 0,
            episodeStart: 1,
            episodeEnd: 4,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
          { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1, baseline: "tmdb" },
          {
            season: 1,
            episodeStart: 7,
            episodeEnd: 12,
            targetEpisodeStart: nextPosition,
            baseline: "tmdb",
          },
        ],
      });
      await ctx.drain();
      expect(await ctx.changeRequest(id)).toMatchObject({
        status: expected,
        evidence: {
          reviewAgent: {
            concluded: "approve",
            verdict: expected === "approved" ? "approve" : "reject",
          },
        },
      });
    },
  );

  test("approval refuses segments extending past the fetched collection", async () => {
    const ctx = track(await setup(approvesLikeLinglong));
    const id = await ctx.submit("ss28888", {
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 6, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    expect(await ctx.changeRequest(id)).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: { fallback: expect.stringContaining("segment reaches collection episode 17") },
      },
    });
  });

  test.each([
    ["ss28892", "derivative_work_title"],
    ["ss28893", "episode_duration_too_short"],
  ])(
    "牧神记 (#241): an approval of a fan guide (%s) is refused by code, whatever the model explained",
    async (nativeId, blocker) => {
      // The model approves as the review agent did for 「带你看《牧神记》」: it explains every
      // conflict away, the title one as only a guide's title over the same identity.
      const approvesGuide: ScriptedModel = (request) => {
        const turn = turnOf(request);
        if (turn === 0) {
          return reply(turn, [
            ["get_collection", { namespace: "bilibili", id: nativeId }],
            ["get_catalog_season", { season: 1 }],
          ]);
        }
        return reply(turn, [
          [
            "approve",
            {
              reasons: conflictCodes(request).map((code) => ({
                code,
                reason: "合集标题只是系列导看，不否定身份；平台标为正片",
              })),
            },
          ],
        ]);
      };
      const ctx = track(await setup(approvesGuide));
      const id = await ctx.submit(nativeId);
      await ctx.drain();
      const cr = await ctx.changeRequest(id);
      expect(cr).toMatchObject({
        status: "rejected",
        evidence: {
          reviewAgent: { verdict: "reject", fallback: expect.stringContaining(blocker) },
        },
      });
      expect(cr.applied_association_id).toBeNull();
    },
  );

  /** 灵笼 episode n at its own position in ss28894 (#290), or at a cut's after it (offset 1, 2). */
  const varietySegments = (offset = 0) =>
    Array.from({ length: 12 }, (_, i) => ({
      season: 1,
      episodeStart: i + 1,
      episodeEnd: i + 1,
      targetEpisodeStart: i * 3 + 1 + offset,
    }));

  test.each([
    { offset: 0, expected: "approved", fallback: null },
    {
      offset: 1,
      expected: "rejected",
      fallback: expect.stringContaining("episode_duration_too_short"),
    },
  ])(
    "极限挑战 (#290): durations are those of the positions mapped, not of the cuts between them (offset $offset)",
    async ({ offset, expected, fallback }) => {
      const approves: ScriptedModel = (request) => {
        const turn = turnOf(request);
        if (turn === 0) {
          return reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss28894" }],
            ["get_catalog_season", { season: 1 }],
          ]);
        }
        return reply(turn, [
          [
            "approve",
            {
              reasons: conflictCodes(request).map((code) => ({
                code,
                reason: "每期正片后的两条是会员版、超前营业版，映射只取正片",
              })),
            },
          ],
        ]);
      };
      const ctx = track(await setup(approves));
      const id = await ctx.submit("ss28894", {
        segments: varietySegments(offset).map((s) => ({ ...s, baseline: "tmdb" })),
      });
      await ctx.drain();
      // Every entry's median is a cut's four minutes, under 40% of TMDB's 25.
      expect(await ctx.changeRequest(id)).toMatchObject({
        status: expected,
        evidence: { reviewAgent: { concluded: "approve", fallback } },
      });
    },
  );

  test.each([
    { offset: 0, fallback: null },
    { offset: 2, fallback: expect.stringContaining("episode_duration_too_short") },
  ])(
    "极限挑战 (#290): a correction is checked on the positions it maps (offset $offset)",
    async ({ offset, fallback }) => {
      const corrects: ScriptedModel = (request) => {
        const turn = turnOf(request);
        if (turn === 0) {
          return reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss28894" }],
            ["get_catalog_season", { season: 1 }],
          ]);
        }
        return reply(turn, [
          [
            "reject_with_correction",
            {
              opinion: "正片在第 1、4、7……34 位，中间是会员版和超前营业版",
              season: 1,
              segments: varietySegments(offset),
            },
          ],
        ]);
      };
      const ctx = track(await setup(corrects));
      // Positions 1–12 run over the cuts.
      const id = await ctx.submit("ss28894", {
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
      });
      await ctx.drain();
      expect(await ctx.changeRequest(id)).toMatchObject({
        status: "rejected",
        evidence: { reviewAgent: { concluded: "reject_with_correction", fallback } },
      });
    },
  );

  test("the review prompt names derivative works as a veto the model must not explain away (#241)", async () => {
    const ctx = track(await setup(approvesLikeLinglong));
    await ctx.submit();
    await ctx.drain();
    const system = ctx.outbound.modelRequests[0]!.messages.find(
      (m) => m.role === "system",
    )!.content;
    expect(system).toContain("同人, 导看, 带你看, 解说");
    expect(system).toContain("Do not explain a title_mismatch away");
    expect(system).toContain("does not make them the feature");
  });

  test("the review prompt does not veto a travel show's 「带你看」 episode title (#572)", async () => {
    const ctx = track(await setup(approvesLikeLinglong));
    await ctx.submit();
    await ctx.drain();
    const system = ctx.outbound.modelRequests[0]!.messages.find(
      (m) => m.role === "system",
    )!.content;
    expect(system).toContain("a veto only when it says the entry is about a film or series");
    expect(system).toContain("第2期：尼格买提月亮姐姐带你看延吉美景");
    expect(system).toContain("A collection titled as a guide to the work stays a veto");
  });

  test("the review prompt keeps specials the catalog lists in season 0 out of the derivative veto (#591)", async () => {
    const ctx = track(await setup(approvesLikeLinglong));
    await ctx.submit();
    await ctx.drain();
    const system = ctx.outbound.modelRequests[0]!.messages.find(
      (m) => m.role === "system",
    )!.content;
    expect(system).toContain("A special the catalog itself lists in season 0 is part of the work");
    expect(system).toContain("向往的生活老友记");
    // Fan works stay vetoed, and such a collection covers no regular season.
    expect(system).toContain("The vetoes above on 同人, 导看, 解说");
    expect(system).toContain("never covers a regular season");
  });

  test("a model outage puts the review back for an hour instead of rejecting", async () => {
    const failing: ScriptedModel = () => {
      throw new Error("upstream 503");
    };
    const ctx = track(await setup(failing));
    const id = await ctx.submit();

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("needs_review");
    const job = await ctx.testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "run_after"])
      .where("job_type", "=", "review_agent")
      .executeTakeFirstOrThrow();
    expect(job.status).toBe("pending");
    expect(job.run_after.getTime()).toBe(T0.getTime() + 60 * 60 * 1000);
    // It reviewed nothing, so today's slot is given back (#341).
    const budget = await ctx.testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("review_consumed")
      .executeTakeFirstOrThrow();
    expect(budget.review_consumed).toBe(0);
  });

  test("a gateway that rejects every call does not spend the day's reviews (#341)", async () => {
    const rejecting: ScriptedModel = () => {
      throw new Error(
        'magpie (group/auto) error: 400: {"message":"Grok: Duplicate tool names: web_search","type":"invalid_request_error"}',
      );
    };
    const ctx = track(await setup(rejecting, { dailyBudget: 1 }));
    const id = await ctx.submit();
    await ctx.drain();
    const firstSession = ctx.outbound.modelRequests.length;
    expect(firstSession).toBeGreaterThan(0);

    // The retry comes due: with the day's only slot given back, it gets a session again.
    await ctx.testDb.writeDb
      .updateTable("background_jobs")
      .set({ run_after: T0 })
      .where("job_type", "=", "review_agent")
      .execute();
    await ctx.drain();

    expect(ctx.outbound.modelRequests.length).toBeGreaterThan(firstSession);
    expect((await ctx.changeRequest(id)).status).toBe("needs_review");
    const job = await ctx.testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "error_message"])
      .where("job_type", "=", "review_agent")
      .executeTakeFirstOrThrow();
    expect(job.status).toBe("pending");
    expect(job.error_message).toContain("Duplicate tool names");
  });

  test("a needs_review request without an active review job is queued again by the cron", async () => {
    const failing: ScriptedModel = () => {
      throw new Error("upstream 503");
    };
    const ctx = track(await setup(failing));
    const id = await ctx.submit();
    await ctx.drain();
    // The job gave up (e.g. every attempt hit an outage).
    await ctx.testDb.writeDb
      .updateTable("background_jobs")
      .set({ status: "failed" })
      .where("job_type", "=", "review_agent")
      .execute();

    expect(await enqueuePendingReviews(ctx.testDb.writeDb, { now: T0 })).toBe(1);
    expect(await enqueuePendingReviews(ctx.testDb.writeDb, { now: T0 })).toBe(0);
    const pending = await ctx.testDb.readDb
      .selectFrom("background_jobs")
      .select("payload")
      .where("job_type", "=", "review_agent")
      .where("status", "=", "pending")
      .execute();
    expect(pending).toEqual([{ payload: { changeRequestId: id } }]);
  });

  test("a redelivered review message does not review twice", async () => {
    const { worker, submit, tick, changeRequest, outbound, emitted } = track(
      await setup(approvesLikeLinglong),
    );
    const id = await submit();
    await tick(); // evidence_check
    await tick(); // review_agent
    const reviewMessage = emitted.find((m) => m.jobType === "review_agent")!;
    const callsAfterReview = outbound.modelRequests.length;

    const summary = await worker.queue(createQueueBatch([reviewMessage]));

    expect(summary.discarded).toBe(1);
    expect(outbound.modelRequests).toHaveLength(callsAfterReview);
    expect((await changeRequest(id)).status).toBe("approved");
  });

  test("a short default job lease still leaves a review room for its session", async () => {
    // A 1-minute default lease would fence a 2-minute session out; review jobs get their own,
    // restarted on delivery, so the review runs instead of being put back forever.
    const ctx = track(
      await setup(approvesLikeLinglong, {}, createDefaultAdapterRegistry(), {
        leaseDurationMs: 60_000,
      }),
    );
    const id = await ctx.submit();

    await ctx.tick(); // evidence_check
    const ran = await ctx.tick();

    expect(ran.map((m) => m.jobType)).toEqual(["review_agent"]);
    expect(ctx.outbound.modelRequests.length).toBeGreaterThan(0);
    expect((await ctx.changeRequest(id)).status).toBe("approved");
  });

  test.each(["gateway", "1000"])(
    "a %s token budget preserves review counts and usage",
    async (limit) => {
      const { testDb, submit, drain, changeRequest } = track(
        await setup(approvesLikeLinglong, {}, undefined, {
          exploration: parseWorkerConfig({ EXPLORATION_DAILY_TOKEN_BUDGET: limit }).exploration,
        }),
      );
      await testDb.writeDb
        .insertInto("exploration_daily_budget")
        .values({
          budget_date: "2026-11-26",
          consumed: 0,
          tokens_used: "1000000001",
          updated_at: T0,
        })
        .execute();
      const id = await submit();
      await drain();
      const row = await testDb.readDb
        .selectFrom("exploration_daily_budget")
        .select(["review_consumed", "tokens_used"])
        .executeTakeFirstOrThrow();
      const approved = limit === "gateway";
      expect((await changeRequest(id)).status).toBe(approved ? "approved" : "needs_review");
      expect(row.review_consumed).toBe(approved ? 1 : 0);
      expect(Number(row.tokens_used)).toBe(1_000_000_001 + (approved ? 2200 : 0));
    },
  );

  test("with no daily reviews left, the review waits for the next UTC day, without a session", async () => {
    const { testDb, submit, drain, changeRequest, outbound } = track(
      await setup(approvesLikeLinglong, { dailyBudget: 0 }),
    );
    const id = await submit();

    const ran = await drain();

    expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
    expect(outbound.modelRequests).toHaveLength(0);
    const cr = await changeRequest(id);
    expect(cr.status).toBe("needs_review");
    expect((cr.evidence as Record<string, any>).reviewAgent).toBeUndefined();
    const budget = await testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("review_consumed")
      .executeTakeFirst();
    expect(budget?.review_consumed ?? 0).toBe(0);
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "run_after"])
      .where("job_type", "=", "review_agent")
      .executeTakeFirstOrThrow();
    expect(job.status).toBe("pending");
    expect(job.run_after).toEqual(new Date("2026-11-27T00:00:00.000Z"));
  });

  test("worker env: the review agent is off unless REVIEW_AGENT_DAILY_BUDGET says otherwise", () => {
    const env = (vars: Record<string, string>) => vars as unknown as BackgroundWorkerEnv;
    expect(parseWorkerConfig(env({})).reviewAgent).toMatchObject({
      dailyBudget: 0,
      maxSteps: 16,
      maxDurationMs: 180_000,
      maxTaskTokens: 300_000,
    });
    expect(
      parseWorkerConfig(
        env({
          REVIEW_AGENT_DAILY_BUDGET: "20",
          REVIEW_AGENT_MAX_STEPS: "8",
          REVIEW_AGENT_MAX_DURATION_MS: "60000",
          REVIEW_AGENT_MAX_TASK_TOKENS: "100000",
          AI_MODEL: "group/test",
        }),
      ).reviewAgent,
    ).toMatchObject({
      dailyBudget: 20,
      maxSteps: 8,
      maxDurationMs: 60_000,
      maxTaskTokens: 100_000,
      model: "group/test",
    });
  });
});

// Reject with correction (ADR 0003 §4, #76): code re-runs Evidence Gate step 2 on the correction.

const WIFE_KEY = "tmdb:tv:70001";
const WIFE_OPINION = "这是 2026 年播出的一季，TMDB 第 8 季，不是第 6 季";
const wifeSegments = (season: number, episodeEnd = wifeEpisodeCount(season)): SegmentInput[] => [
  {
    season,
    episodeStart: 1,
    episodeEnd,
    targetEpisodeStart: 1,
    baseline: "tmdb",
  },
];
const correctionFor = (season: number) => ({
  season,
  segments: [
    { season, episodeStart: 1, episodeEnd: wifeEpisodeCount(season), targetEpisodeStart: 1 },
  ],
});

async function createWifeMedia(ctx: Ctx) {
  const media = await ctx.testDb.writeDb
    .insertInto("media")
    .values({
      type: "tv",
      baseline: "tmdb",
      title: "妻子的浪漫旅行",
      original_title: "妻子的浪漫旅行",
      year: 2018,
      seasons: JSON.stringify(
        WIFE_SEASON_YEARS.map((airYear, i) => ({
          season: i + 1,
          episodeCount: wifeEpisodeCount(i + 1),
          airYear,
        })),
      ),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await ctx.testDb.writeDb
    .insertInto("associations")
    .values({
      status: "confirmed",
      is_external_id: true,
      media_id: media.id,
      namespace: "tmdb",
      native_id: "tv:70001",
    })
    .execute();
  return media;
}

/** Fetches the collection and the corrected season, then rejects with that correction. */
const correctsTo =
  (season: number, reasons: Array<{ code: string; reason: string }> = []): ScriptedModel =>
  (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss77777" }],
        ["get_catalog_season", { season }],
      ]);
    }
    // Turn 2: a model that insists after the code checks sent its correction back once.
    if (turn === 1 || turn === 2) {
      return reply(turn, [
        ["reject_with_correction", { opinion: WIFE_OPINION, ...correctionFor(season), reasons }],
      ]);
    }
    return reply(turn, [["reject", { opinion: WIFE_OPINION }]]);
  };

/** Like correctsTo, for a session over several requests: corrects each one, by its number. */
const correctsEveryRequestTo =
  (season: number): ScriptedModel =>
  (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss77777" }],
        ["get_catalog_season", { season }],
      ]);
    }
    return reply(
      turn,
      Array.from({ length: requestCount(request) }, (_, i) => [
        "reject_with_correction",
        { request: i + 1, opinion: WIFE_OPINION, ...correctionFor(season) },
      ]),
    );
  };

describe("review agent: reject with correction (#76)", () => {
  const handles: TestDbHandle[] = [];
  const track = <T extends { testDb: TestDbHandle }>(ctx: T) => {
    handles.push(ctx.testDb);
    return ctx;
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  async function submitAsHuman(
    ctx: Awaited<ReturnType<typeof setup>>,
    season = 6,
    segments = wifeSegments(season),
  ) {
    await ctx.testDb.writeDb
      .insertInto("user")
      .values({
        id: "user-human",
        name: "Human",
        email: "human@example.test",
        emailVerified: true,
        image: null,
        role: "user",
        reputation: 0,
      })
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();
    return ctx.submit("ss77777", {
      submitterUserId: "user-human",
      submitterType: "human",
      targetExternalKey: WIFE_KEY,
      segments,
    });
  }

  const leads = (ctx: Awaited<ReturnType<typeof setup>>) =>
    ctx.testDb.readDb.selectFrom("leads").selectAll().execute();
  const demands = (ctx: Awaited<ReturnType<typeof setup>>) =>
    ctx.testDb.readDb.selectFrom("demands").selectAll().orderBy("season").execute();

  test.each([0, 1])(
    "a human whole-season nonLinear submission with %i actual episodes cannot be approved",
    async (available) => {
      const ctx = track(
        await setup((request) => {
          const turn = turnOf(request);
          return turn === 0
            ? reply(turn, [
                ["get_collection", { namespace: "bilibili", id: "ss77777" }],
                ["get_catalog_season", { season: 8 }],
              ])
            : reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
        }),
      );
      const fetch = ctx.outbound.fetchExternal.bind(ctx.outbound);
      ctx.outbound.fetchExternal = async (request) => {
        const response = await fetch(request);
        if (!request.url.includes("season_id=77777")) return response;
        const collection = JSON.parse(response.body);
        collection.result.episodes = collection.result.episodes.slice(0, available);
        return jsonResponse(request.url, collection);
      };
      const id = await submitAsHuman(ctx, 8, [
        {
          season: 8,
          episodeStart: 1,
          episodeEnd: null,
          nonLinear: true,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        },
      ]);
      await ctx.drain();
      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("rejected");
      expect((cr.evidence as Record<string, any>).gate.conflicts).toContainEqual(
        expect.objectContaining({
          code: available ? "season_finale_unverified" : "segment_episode_count_missing",
        }),
      );
      expect(
        await ctx.testDb.readDb
          .selectFrom("associations")
          .select("id")
          .where("native_id", "=", "ss77777")
          .execute(),
      ).toEqual([]);
    },
  );

  test("妻子的浪漫旅行: a human submitted season 6, the correction to season 8 passes step 2, so the request is rejected, a lead written and a demand opened now", async () => {
    const ctx = track(await setup(correctsTo(8)));
    const id = await submitAsHuman(ctx);

    const ran = await ctx.drain();

    expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
    expect(cr.decision_reason).toContain(WIFE_OPINION);
    expect(cr.decision_reason).toContain("第 8 季");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      correction: correctionFor(8),
      opinion: WIFE_OPINION,
      fallback: null,
    });
    expect(ctx.outbound.modelRequests[0]!.tools!.map((t) => t.name)).toContain(
      "reject_with_correction",
    );

    expect(await leads(ctx)).toEqual([
      expect.objectContaining({
        target_external_key: WIFE_KEY,
        namespace: "bilibili",
        native_id: "ss77777",
        season: 8,
        reporter_user_id: REVIEW_AGENT_USER_ID,
        reporter_key_id: REVIEW_AGENT_USER_ID,
        notes: expect.stringContaining(WIFE_OPINION),
      }),
    ]);
    // No media yet, so the demand is on the external key; explorable now, no not-found round.
    expect(await demands(ctx)).toEqual([
      expect.objectContaining({
        media_id: null,
        external_key: WIFE_KEY,
        season: 8,
        namespace_group: "platform",
        status: "open",
        not_found_count: 0,
        next_eligible_at: T0,
      }),
    ]);
  });

  test.each([true, false])(
    "a correction on a media ID rejects and reopens the demand (authority ID: %s)",
    async (withId) => {
      const ctx = track(await setup(correctsTo(8)));
      const media = await createWifeMedia(ctx);
      const id = await ctx.submit("ss77777", {
        targetExternalKey: media.id,
        segments: wifeSegments(6),
      });
      await ctx.tick(); // Collect the evidence before the external ID can disappear.
      if (!withId) {
        await ctx.testDb.writeDb
          .deleteFrom("associations")
          .where("media_id", "=", media.id)
          .where("is_external_id", "=", true)
          .execute();
      }
      await ctx.drain();
      expect(await ctx.changeRequest(id)).toMatchObject({
        target_external_key: `media:${media.id}`,
        status: "rejected",
        decision_reason: expect.stringContaining("改正：第 8 季"),
      });
      expect(await leads(ctx)).toEqual(
        withId ? [expect.objectContaining({ target_external_key: WIFE_KEY, season: 8 })] : [],
      );
      expect(await demands(ctx)).toEqual([
        expect.objectContaining({
          media_id: media.id,
          season: 8,
          status: "open",
          next_eligible_at: T0,
        }),
      ]);
    },
  );

  test("a correction that fails step 2 rejects the request plainly, keeping the opinion and the proposed correction", async () => {
    // Season 7 aired in 2024; the collection is from 2026.
    const ctx = track(await setup(correctsTo(7)));
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
    const reviewAgent = (cr.evidence as Record<string, any>).reviewAgent;
    expect(reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_mismatch/),
    });
    expect(reviewAgent.opinion).toContain(WIFE_OPINION);
    expect(reviewAgent.opinion).toContain("第 7 季");
    expect(reviewAgent.correction).toBeUndefined();
    expect(await leads(ctx)).toEqual([]);
    expect(await demands(ctx)).toEqual([]);
  });

  test("a correction on a collection of another show fails step 1: only the episode count may differ", async () => {
    const otherShow = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          return result.status === "found"
            ? { ...result, info: { ...result.info, title: "爸爸去哪儿2026" } }
            : result;
        },
      },
    ]);
    const ctx = track(await setup(correctsTo(8), {}, otherShow));
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: "correction_failed_step1: title_mismatch; no_reason_for: title_mismatch",
    });
    expect(await leads(ctx)).toEqual([]);
  });

  /** Bilibili, with the collection's title or year changed as the platform shows it. */
  const relabelled = (info: { title?: string; year?: number | null }) =>
    createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          return result.status === "found"
            ? { ...result, info: { ...result.info, ...info } }
            : result;
        },
      },
    ]);

  test.each([
    {
      name: "a platform upload year that matches no season (降世神通)",
      info: { year: 2031, title: "妻子的浪漫旅行" },
      code: "year_mismatch",
      reason: "2031 是平台上架年份，不是播出年份",
    },
    {
      name: "a collection whose platform gives no premiere year (#196)",
      info: { year: null, title: "妻子的浪漫旅行" },
      code: "year_missing",
      reason: "平台没给首映年份，标题和集数都对得上这一季",
    },
    {
      name: "a platform title suffix (斗破苍穹年番)",
      info: { title: "妻子的浪漫旅行 特别版" },
      code: "title_mismatch",
      reason: "「特别版」是平台给这一季起的名字，同一部作品",
    },
  ])(
    "a correction keeps a conflict the submission already had when it explains it: $name",
    async ({ info, code, reason }) => {
      const ctx = track(await setup(correctsTo(8, [{ code, reason }]), {}, relabelled(info)));
      const id = await submitAsHuman(ctx);

      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("rejected");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "reject_with_correction",
        correction: correctionFor(8),
        fallback: null,
      });
      expect(await leads(ctx)).toEqual([expect.objectContaining({ season: 8 })]);
    },
  );

  test("an open-ended correction on a finished season's shorter collection is handed over up to the last verified episode", async () => {
    // TMDB season 8 has 10 episodes, all aired; the platform carries only the first 7.
    const airing = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          return result.status === "found"
            ? {
                ...result,
                info: { ...result.info, featureEpisodes: result.info.featureEpisodes.slice(0, 7) },
              }
            : result;
        },
      },
    ]);
    const openEnded = {
      season: 8,
      segments: [{ season: 8, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
    };
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 8 }],
        ]);
      }
      return reply(turn, [["reject_with_correction", { opinion: WIFE_OPINION, ...openEnded }]]);
    };
    const ctx = track(await setup(model, {}, airing));
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    // Every episode has aired: the catalog reply does not call the season airing.
    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 8);
    expect(catalogReply).toMatchObject({ season: 8, live: true });
    expect(catalogReply).not.toHaveProperty("stillAiring");

    // Positions 1–7 are what the session saw: exploration resubmits exactly that, and its own
    // segment check (which reads an open end as the whole 10-episode season) accepts it.
    const bounded = {
      season: 8,
      segments: [{ season: 8, episodeStart: 1, episodeEnd: 7, targetEpisodeStart: 1 }],
    };
    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: { verdict: "reject_with_correction", correction: bounded, fallback: null },
    });
    expect(await leads(ctx)).toEqual([
      expect.objectContaining({ season: 8, segments: bounded.segments }),
    ]);
  });

  test("an open-ended correction on a season still airing keeps its open end", async () => {
    // TMDB season 8 lists 10 episodes, of which 8–10 are scheduled ahead; the platform has the first 7.
    const unaired: typeof httpStub = (request) => {
      const response = httpStub(request);
      if (!/\/tv\/70001\/season\/8/.test(request.url)) return response;
      const body = JSON.parse(response.body) as { episodes: Array<Record<string, unknown>> };
      for (const ep of body.episodes)
        if ((ep.episode_number as number) > 7) ep.air_date = "2026-12-31";
      return { ...response, body: JSON.stringify(body) };
    };
    const airing = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          return result.status === "found"
            ? {
                ...result,
                info: { ...result.info, featureEpisodes: result.info.featureEpisodes.slice(0, 7) },
              }
            : result;
        },
      },
    ]);
    const openEnded = {
      season: 8,
      segments: [{ season: 8, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
    };
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 8 }],
        ]);
      }
      return reply(turn, [["reject_with_correction", { opinion: WIFE_OPINION, ...openEnded }]]);
    };
    const ctx = track(await setup(model, {}, airing, {}, unaired));
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    // The model is told the season is still airing, and how open ends on such a season read.
    const [system] = ctx.outbound.modelRequests[0]!.messages;
    expect(system!.content).toContain("stillAiring");
    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 8);
    expect(catalogReply).toMatchObject({ stillAiring: { lastAiredEpisode: 7 } });

    // Exploration accepts an open end on a season still airing once every aired episode is there.
    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: { verdict: "reject_with_correction", correction: openEnded, fallback: null },
    });
    expect(await leads(ctx)).toEqual([
      expect.objectContaining({ season: 8, segments: openEnded.segments }),
    ]);
  });

  test("an open end on a long airing season stays open though the model read only the first window", async () => {
    // TMDB season 8 lists 100 episodes: 1–90 aired, 91–100 scheduled ahead. The platform has 90.
    const long: typeof httpStub = (request) => {
      const response = httpStub(request);
      const season8 = /\/tv\/70001\/season\/8/.test(request.url);
      if (!season8 && !/\/tv\/70001(\?|$)/.test(request.url)) return response;
      const body = JSON.parse(response.body) as Record<string, any>;
      if (season8) {
        body.episodes = Array.from({ length: 100 }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}期`,
          air_date: i < 90 ? "2026-03-01" : "2026-12-31",
        }));
      } else {
        for (const s of body.seasons) if (s.season_number === 8) s.episode_count = 100;
      }
      return { ...response, body: JSON.stringify(body) };
    };
    const ninety = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          const featureEpisodes = Array.from({ length: 90 }, (_, i) => ({ index: i + 1 }));
          return { ...result, info: { ...result.info, featureEpisodes, featureEpisodeCount: 90 } };
        },
      },
    ]);
    const openEnded = {
      season: 8,
      segments: [{ season: 8, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
    };
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 8 }],
        ]);
      }
      return reply(turn, [["reject_with_correction", { opinion: WIFE_OPINION, ...openEnded }]]);
    };
    const ctx = track(await setup(model, {}, ninety, {}, long));
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 8);
    expect(catalogReply).toMatchObject({
      stillAiring: { lastAiredEpisode: 90 },
      episodesTruncated: { total: 100, nextFromEpisode: 81 },
    });
    // The airing state comes from the whole list, so the correction is not cut to 1–90.
    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: { verdict: "reject_with_correction", correction: openEnded, fallback: null },
    });
  });

  test("an open end on a season not yet premiered can be approved over an empty collection", async () => {
    // Every TMDB season 8 episode is scheduled ahead; the platform cover is online with none yet.
    const unaired: typeof httpStub = (request) => {
      const response = httpStub(request);
      if (!/\/tv\/70001\/season\/8/.test(request.url)) return response;
      const body = JSON.parse(response.body) as { episodes: Array<Record<string, unknown>> };
      for (const ep of body.episodes) ep.air_date = "2099-01-01";
      return { ...response, body: JSON.stringify(body) };
    };
    const empty = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          return result.status === "found"
            ? {
                ...result,
                // A platform title the gate does not match, so the review agent decides.
                info: {
                  ...result.info,
                  title: "妻子的浪漫旅行 新季",
                  featureEpisodes: [],
                  featureEpisodeCount: 0,
                },
              }
            : result;
        },
      },
    ]);
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 8 }],
        ]);
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };
    const ctx = track(await setup(model, {}, empty, {}, unaired));
    const id = await submitAsHuman(ctx, 8, [
      { season: 8, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
    ]);

    await ctx.drain();

    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 8);
    expect(catalogReply).toMatchObject({ stillAiring: { lastAiredEpisode: 0 } });
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  test("an open end on a new TMDB entry that dates no episode yet can be approved over the platform's episodes", async () => {
    // 夜玲珑 badcase (#372): TMDB lists season 1 with one undated placeholder episode and no first air
    // date; Tencent already has six episodes of the 2026 drama.
    const stub: typeof httpStub = (request) => {
      if (/\/tv\/70001\/season\/1/.test(request.url)) {
        return jsonResponse(request.url, {
          episodes: [{ episode_number: 1, name: "第 1 集", air_date: null }],
        });
      }
      if (/\/tv\/70001(\?|$)/.test(request.url)) {
        return jsonResponse(request.url, {
          id: 70001,
          name: "妻子的浪漫旅行",
          original_name: "妻子的浪漫旅行",
          first_air_date: null,
          seasons: [{ season_number: 1, episode_count: 1, air_date: null }],
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      return httpStub(request);
    };
    const six = createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          const featureEpisodes = Array.from({ length: 6 }, (_, i) => ({ index: i + 1 }));
          return {
            ...result,
            info: {
              ...result.info,
              title: "妻子的浪漫旅行",
              year: 2026,
              featureEpisodes,
              featureEpisodeCount: 6,
            },
          };
        },
      },
    ]);
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };
    const ctx = track(await setup(model, {}, six, {}, stub));
    const id = await submitAsHuman(ctx, 1, [
      { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
    ]);

    await ctx.drain();

    // The model is told the catalog has not dated the season yet, and how to read that.
    const [system] = ctx.outbound.modelRequests[0]!.messages;
    expect(system!.content).toContain("undatedListing");
    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 1);
    expect(catalogReply).toMatchObject({ undatedListing: true });
    expect(catalogReply).not.toHaveProperty("stillAiring");
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  // 百家讲坛 badcase (#495): TMDB tv:103389 names season 20 「2020」 and lists no episode in it
  // (episode_count 0, episodes []); the Youku collection 《百家讲坛 2020》 holds that year's
  // broadcasts. Mapped open-ended and non-linear, the season was fetched but showed no episode.
  const baijiaStub: typeof httpStub = (request) => {
    if (/\/tv\/70001\/season\/20/.test(request.url)) {
      return jsonResponse(request.url, { name: "2020", episodes: [] });
    }
    if (/\/tv\/70001\/season\/19/.test(request.url)) {
      return jsonResponse(request.url, {
        episodes: Array.from({ length: 3 }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}期`,
          air_date: `2019-01-0${i + 1}`,
        })),
      });
    }
    if (/\/tv\/70001(\?|$)/.test(request.url)) {
      return jsonResponse(request.url, {
        id: 70001,
        name: "百家讲坛",
        original_name: "百家讲坛",
        first_air_date: "2001-07-09",
        seasons: [
          { season_number: 19, episode_count: 3, air_date: "2019-01-01", name: "2019" },
          { season_number: 20, episode_count: 0, air_date: "2020-01-01", name: "2020" },
        ],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    return httpStub(request);
  };
  const baijiaCollection = (title = "百家讲坛 2020") =>
    createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          const featureEpisodes = Array.from({ length: 30 }, (_, i) => ({
            index: i + 1,
            title: `百家讲坛 2020 第${i + 1}期`,
          }));
          return {
            ...result,
            info: {
              ...result.info,
              title,
              year: 2020,
              featureEpisodes,
              featureEpisodeCount: featureEpisodes.length,
            },
          };
        },
      },
    ]);
  const baijiaSegments: SegmentInput[] = [
    {
      season: 20,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "tmdb",
      nonLinear: true,
    },
  ];
  const approvesAfterSeason =
    (season: number, seasonArgs: Record<string, unknown> = {}): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season, ...seasonArgs }],
        ]);
      }
      return reply(turn, [["approve", { reasons: reasonsFor(request) }]]);
    };

  test("百家讲坛: a catalog season that lists no episode was fetched, so an open non-linear map can be approved (#495)", async () => {
    const ctx = track(await setup(approvesAfterSeason(20), {}, baijiaCollection(), {}, baijiaStub));
    const id = await submitAsHuman(ctx, 20, baijiaSegments);

    await ctx.drain();

    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 20);
    expect(catalogReply).toMatchObject({ live: true, episodes: [], emptySeason: true });
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  test("百家讲坛: an empty window past the list's first episode does not count as fetching the season (#495)", async () => {
    const ctx = track(
      await setup(
        approvesAfterSeason(20, { fromEpisode: 2 }),
        {},
        baijiaCollection(),
        {},
        baijiaStub,
      ),
    );
    const id = await submitAsHuman(ctx, 20, baijiaSegments);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({
      reviewAgent: { verdict: "reject", fallback: "season_not_fetched: 20" },
    });
    expect(cr.status).toBe("rejected");
  });

  test("百家讲坛: an empty list for a season the catalog counts episodes in does not count as fetching it (#495)", async () => {
    // TMDB counts 3 episodes in season 19 but its list came back empty: not the season.
    const emptied: typeof httpStub = (request) =>
      /\/tv\/70001\/season\/19/.test(request.url)
        ? jsonResponse(request.url, { episodes: [] })
        : baijiaStub(request);
    const ctx = track(await setup(approvesAfterSeason(19), {}, baijiaCollection(), {}, emptied));
    const id = await submitAsHuman(ctx, 19, [{ ...baijiaSegments[0]!, season: 19 }]);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({
      reviewAgent: { verdict: "reject", fallback: "season_not_fetched: 19" },
    });
    expect(cr.status).toBe("rejected");
  });

  test("百家讲坛: a derivative collection on the empty season is still refused (#495)", async () => {
    const ctx = track(
      await setup(
        approvesAfterSeason(20),
        {},
        baijiaCollection("百家讲坛 2020 解说"),
        {},
        baijiaStub,
      ),
    );
    const id = await submitAsHuman(ctx, 20, baijiaSegments);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as { reviewAgent: { fallback: string } }).reviewAgent.fallback).toMatch(
      /derivative/,
    );
  });

  // 音浪合伙人 badcase (#555): TMDB tv:106675 S1 lists 「第一期 2019-9-14」 alone; Youku
  // 422d2eefbfbdefbfbd69 holds the 11 broadcasts through 2019-11-30. The model read the finale's
  // report (新快报 2019-12-04) and approved; the count of 1 overturned it four times.
  const yinlangDates = [
    "2019-09-14",
    "2019-09-21",
    "2019-09-28",
    "2019-10-12",
    "2019-10-19",
    "2019-10-26",
    "2019-11-02",
    "2019-11-09",
    "2019-11-16",
    "2019-11-23",
    "2019-11-30",
  ];
  const yinlangStub =
    (count = 1, dates = yinlangDates): typeof httpStub =>
    (request) => {
      if (/\/tv\/70001\/season\/1/.test(request.url)) {
        return jsonResponse(request.url, {
          episodes: dates.slice(0, count).map((air_date, i) => ({
            episode_number: i + 1,
            name: i === 0 && dates === yinlangDates ? "第一期 2019-9-14" : `第 ${i + 1} 集`,
            air_date,
          })),
        });
      }
      if (/\/tv\/70001(\?|$)/.test(request.url)) {
        return jsonResponse(request.url, {
          id: 70001,
          name: "音浪合伙人",
          original_name: "音浪合伙人",
          first_air_date: "2019-09-14",
          seasons: [{ season_number: 1, episode_count: count, air_date: "2019-09-14" }],
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      return httpStub(request);
    };
  const yinlangRegistry = (entries: { title: string; airDate: string }[]) =>
    createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          const featureEpisodes = entries.map((entry, i) => ({
            ...entry,
            index: i + 1,
            durationSeconds: 4000,
          }));
          return {
            ...result,
            info: {
              ...result.info,
              title: "音浪合伙人",
              year: 2019,
              featureEpisodes,
              featureEpisodeCount: featureEpisodes.length,
            },
          };
        },
      },
    ]);
  const yinlangCollection = yinlangRegistry(
    yinlangDates.map((airDate, i) => ({
      title: i === 10 ? "李宇春携《新物种》劲爆开场，袁娅维温柔献唱《故乡的云》" : "合伙人开唱",
      airDate,
    })),
  );
  const yinlangSegments: SegmentInput[] = [{ ...baijiaSegments[0]!, season: 1 }];
  const finaleReport = "新快报 2019-12-04：收官盛典李宇春《新物种》、袁娅维《故乡的云》";
  /** Fetches both sides (and a page, when told to), then concludes. */
  const concludesYinlang =
    (readsPage: boolean, conclusion: "approve" | "reject_with_correction"): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        const calls: Parameters<typeof reply>[1] = [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 1 }],
        ];
        if (readsPage) calls.push(["fetch_web_page", { url: "https://ep.ycwb.com/epaper/xkb" }]);
        return reply(turn, calls);
      }
      const reasons = [
        ...reasonsFor(request).filter((r) => r.code !== "season_finale_unverified"),
        { code: "season_finale_unverified", reason: finaleReport },
      ];
      return reply(turn, [
        conclusion === "approve"
          ? ["approve", { reasons }]
          : [
              "reject_with_correction",
              {
                season: 1,
                segments: [
                  {
                    season: 1,
                    episodeStart: 1,
                    episodeEnd: null,
                    targetEpisodeStart: 1,
                    nonLinear: true,
                  },
                ],
                opinion: "应为整季非线性",
                reasons,
              },
            ],
      ]);
    };
  const reviewYinlang = async (
    model: ScriptedModel,
    {
      page = finaleReport,
      count = 1,
      segments = yinlangSegments,
      collection = yinlangCollection,
      dates = yinlangDates,
    } = {},
  ) => {
    const ctx = track(
      await setup(model, {}, collection, {}, yinlangStub(count, dates), () => {
        if (!page) throw new Error("fetch failed");
        return page;
      }),
    );
    const id = await submitAsHuman(ctx, 1, segments);
    await ctx.drain();
    return ctx.changeRequest(id);
  };

  test("音浪合伙人: a finale verified on a web page approves the 1-episode catalog season (#555)", async () => {
    const cr = await reviewYinlang(concludesYinlang(true, "approve"));
    expect(cr.evidence).toMatchObject({
      gate: { conflicts: [{ code: "season_finale_unverified" }] },
      reviewAgent: { verdict: "approve", fallback: null },
    });
    expect(cr.status).toBe("approved");
  });

  test("音浪合伙人: an approval that read no page, or whose page failed, is still refused (#555)", async () => {
    for (const cr of [
      await reviewYinlang(concludesYinlang(false, "approve")),
      await reviewYinlang(concludesYinlang(true, "approve"), { page: "" }),
    ]) {
      expect(cr).toMatchObject({
        status: "rejected",
        evidence: { reviewAgent: { concluded: "approve", fallback: "season_finale_unverified" } },
      });
    }
  });

  test("音浪合伙人: a catalog season of two episodes still holds the approval back (#555)", async () => {
    const cr = await reviewYinlang(concludesYinlang(true, "approve"), { count: 2 });
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { concluded: "approve", fallback: "season_finale_unverified" } },
    });
  });

  test("a catalog season cut off after five weekly broadcasts of ten, listed as 上 and 下, needs the page too (#593)", async () => {
    const dates = Array.from({ length: 10 }, (_, i) =>
      new Date(Date.UTC(2019, 7, 16 + 7 * i)).toISOString().slice(0, 10),
    );
    const collection = yinlangRegistry(
      dates.flatMap((airDate) =>
        ["上：合伙人开唱第一场", "下：合伙人开唱第二场", "爆笑加更：后台"].map((title) => ({
          title,
          airDate,
        })),
      ),
    );
    const options = { count: 5, dates, collection };
    const verified = await reviewYinlang(concludesYinlang(true, "approve"), options);
    expect(verified.evidence).toMatchObject({
      gate: { conflicts: [{ code: "season_finale_unverified" }] },
      reviewAgent: { verdict: "approve", fallback: null },
    });
    expect(verified.status).toBe("approved");
    expect(await reviewYinlang(concludesYinlang(false, "approve"), options)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { concluded: "approve", fallback: "season_finale_unverified" } },
    });
  });

  test("音浪合伙人: a linear submission is corrected to the whole season, on the same evidence (#555)", async () => {
    const segments = [{ ...yinlangSegments[0]!, nonLinear: false }];
    const corrected = await reviewYinlang(concludesYinlang(true, "reject_with_correction"), {
      segments,
    });
    expect(corrected).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject_with_correction", fallback: null } },
    });
    const unread = await reviewYinlang(concludesYinlang(false, "reject_with_correction"), {
      segments,
    });
    expect(unread).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          verdict: "reject",
          fallback: "correction_failed_step2: season_finale_unverified",
        },
      },
    });
  });

  // 聊斋之花烬 badcase (#662): TMDB tv:334773 S1 lists 「Four Lifetimes」, 2026-09-11, alone; iQIYI
  // 7292991075217601 holds all 20 entries, put up that day. The linear submission was to be corrected.
  const huajinSeconds = [
    377, 310, 508, 553, 520, 416, 593, 498, 530, 413, 468, 524, 591, 568, 589, 432, 372, 517, 418,
    446,
  ];
  const huajinStub: typeof httpStub = (request) => {
    const { url } = request;
    if (/\/tv\/70001\/season\/1/.test(url)) {
      return jsonResponse(url, {
        episodes: [{ episode_number: 1, name: "Four Lifetimes", air_date: "2026-09-11" }],
      });
    }
    if (/\/tv\/70001(\?|$)/.test(url)) {
      return jsonResponse(url, {
        id: 70001,
        name: "聊斋之花烬",
        original_name: "聊斋之花烬",
        first_air_date: "2026-09-11",
        seasons: [{ season_number: 1, episode_count: 1, air_date: "2026-09-11" }],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    return httpStub(request);
  };
  const huajinRegistry = (lastAirDate = "2026-09-11") =>
    createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          const featureEpisodes = huajinSeconds.map((durationSeconds, i) => ({
            index: i + 1,
            title: `聊斋之花烬第${i + 1}集`,
            durationSeconds,
            airDate: i === 19 ? lastAirDate : "2026-09-11",
          }));
          return {
            ...result,
            info: {
              ...result.info,
              title: "聊斋之花烬",
              year: 2026,
              featureEpisodes,
              featureEpisodeCount: featureEpisodes.length,
            },
          };
        },
      },
    ]);
  const reviewHuajin = async (
    readsPage: boolean,
    conclusion: "approve" | "reject_with_correction",
    lastAirDate?: string,
  ) => {
    const ctx = track(
      await setup(
        concludesYinlang(readsPage, conclusion),
        {},
        huajinRegistry(lastAirDate),
        {},
        huajinStub,
        () => "聊斋之花烬 全20集",
      ),
    );
    const nonLinear = conclusion === "approve";
    const id = await submitAsHuman(ctx, 1, [{ ...yinlangSegments[0]!, nonLinear }]);
    await ctx.drain();
    return ctx.changeRequest(id);
  };

  test("聊斋之花烬: a linear submission is corrected to the whole season, which is then approved (#662)", async () => {
    expect(await reviewHuajin(true, "reject_with_correction")).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject_with_correction", fallback: null } },
    });
    expect(await reviewHuajin(true, "approve")).toMatchObject({
      status: "approved",
      evidence: {
        gate: { conflicts: [{ code: "season_finale_unverified" }] },
        reviewAgent: { verdict: "approve", fallback: null },
      },
    });
  });

  test("聊斋之花烬: no page read, or a drama still being added to, is refused (#662)", async () => {
    const fallback = "correction_failed_step2: season_finale_unverified";
    for (const cr of [
      await reviewHuajin(false, "reject_with_correction"),
      await reviewHuajin(true, "reject_with_correction", "2026-09-12"),
    ])
      expect(cr).toMatchObject({ status: "rejected", evidence: { reviewAgent: { fallback } } });
  });

  // 海底小纵队 badcase (#509): TMDB tv:37472 names season 11 but counts and lists no episode in it
  // (episode_count 0, no air date, episodes []), so get_catalog_season reports neither stillAiring
  // nor undatedListing; the Bilibili, iQIYI and Mango TV collections 《海底小纵队 第十一季》 hold its
  // 26 episodes. The open end from episode 1 at position 1 was rejected as year_mismatch.
  const haidiStub: typeof httpStub = (request) => {
    if (/\/tv\/70001\/season\/11/.test(request.url)) {
      return jsonResponse(request.url, { name: "第 11 季", episodes: [] });
    }
    if (/\/tv\/70001\/season\/10/.test(request.url)) {
      return jsonResponse(request.url, {
        episodes: Array.from({ length: 3 }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}集`,
          air_date: `2024-01-0${i + 1}`,
        })),
      });
    }
    if (/\/tv\/70001(\?|$)/.test(request.url)) {
      return jsonResponse(request.url, {
        id: 70001,
        name: "海底小纵队",
        original_name: "Octonauts",
        first_air_date: "2010-10-04",
        seasons: [
          { season_number: 10, episode_count: 3, air_date: "2024-01-01", name: "第 10 季" },
          { season_number: 11, episode_count: 0, air_date: null, name: "第 11 季" },
        ],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    return httpStub(request);
  };
  const haidiCollection = createAdapterRegistry([
    {
      ...bilibiliAdapter,
      async fetchCollection(id, outbound) {
        const result = await bilibiliAdapter.fetchCollection(id, outbound);
        if (result.status !== "found") return result;
        const featureEpisodes = Array.from({ length: 26 }, (_, i) => ({ index: i + 1 }));
        return {
          ...result,
          info: {
            ...result.info,
            title: "海底小纵队 第十一季",
            year: 2026,
            featureEpisodes,
            featureEpisodeCount: featureEpisodes.length,
          },
        };
      },
    },
  ]);

  test("海底小纵队: an open end from episode 1 at position 1 over an empty catalog season can be approved without stillAiring or undatedListing (#509)", async () => {
    const ctx = track(await setup(approvesAfterSeason(11), {}, haidiCollection, {}, haidiStub));
    const id = await submitAsHuman(ctx, 11, [
      { season: 11, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
    ]);

    await ctx.drain();

    // The model is told the season is empty, and that an empty season needs no other mark.
    const [system] = ctx.outbound.modelRequests[0]!.messages;
    expect(system!.content).toContain("emptySeason");
    expect(system!.content).toMatch(
      /emptySeason[^\n]*needs neither stillAiring nor undatedListing/,
    );
    expect(
      ctx.outbound.modelRequests[0]!.tools!.find((t) => t.name === "get_catalog_season")!
        .description,
    ).toContain("emptySeason");
    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 11);
    expect(catalogReply).toMatchObject({ emptySeason: true, episodes: [] });
    expect(catalogReply).not.toHaveProperty("stillAiring");
    expect(catalogReply).not.toHaveProperty("undatedListing");
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  // 金枝 badcase (#496): TMDB tv:287722 lists season 1 as one undated placeholder episode, no first
  // air date (undatedListing); 腾讯视频's page mzc002001bw7ao5 has trailers only, no feature yet.
  const placeholderStub =
    (airDate: string | null, count = 1): typeof httpStub =>
    (request) => {
      if (/\/tv\/70001\/season\/1/.test(request.url)) {
        return jsonResponse(request.url, {
          episodes: Array.from({ length: count }, (_, i) => ({
            episode_number: i + 1,
            name: `第 ${i + 1} 集`,
            air_date: airDate,
          })),
        });
      }
      if (/\/tv\/70001(\?|$)/.test(request.url)) {
        return jsonResponse(request.url, {
          id: 70001,
          name: "金枝",
          original_name: "金枝",
          first_air_date: airDate,
          seasons: [{ season_number: 1, episode_count: count, air_date: airDate }],
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      return httpStub(request);
    };
  const trailersOnly = createAdapterRegistry([
    {
      ...bilibiliAdapter,
      async fetchCollection(id, outbound) {
        const result = await bilibiliAdapter.fetchCollection(id, outbound);
        return result.status === "found"
          ? {
              ...result,
              info: {
                ...result.info,
                title: "金枝",
                year: null,
                featureEpisodes: [],
                featureEpisodeCount: 0,
              },
            }
          : result;
      },
    },
  ]);
  const jinzhiOpen: SegmentInput[] = [
    { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
  ];

  test("金枝: an open end over an undated placeholder season can be approved over a trailers-only collection (#496)", async () => {
    const ctx = track(
      await setup(approvesAfterSeason(1), {}, trailersOnly, {}, placeholderStub(null)),
    );
    const id = await submitAsHuman(ctx, 1, jinzhiOpen);

    await ctx.drain();

    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 1);
    expect(catalogReply).toMatchObject({ undatedListing: true });
    expect(catalogReply).not.toHaveProperty("stillAiring");
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  // 天宝伏妖录 badcase (#539): TMDB tv:105644 names season 3 but counts and lists no episode in it
  // (emptySeason, no air date); bilibili ss39704 is its preview page, with the placeholder year 2049
  // and no feature episode (the adapter leaves the count unknown).
  type TianbaoSeason = { season_number: number; episode_count: number; air_date: string | null };
  const tianbaoStub =
    (last: TianbaoSeason[] = [{ season_number: 3, episode_count: 0, air_date: null }]) =>
    (request: Parameters<typeof httpStub>[0]) => {
      const season = request.url.match(/\/tv\/70001\/season\/(\d+)/)?.[1];
      if (season) {
        const year = { "1": 2020, "2": 2021 }[season];
        return jsonResponse(request.url, {
          episodes: year
            ? Array.from({ length: 13 }, (_, i) => ({
                episode_number: i + 1,
                name: `第${i + 1}话`,
                air_date: `${year}-07-${String(i + 1).padStart(2, "0")}`,
              }))
            : [],
        });
      }
      if (/\/tv\/70001(\?|$)/.test(request.url)) {
        return jsonResponse(request.url, {
          id: 70001,
          name: "天宝伏妖录",
          original_name: "天宝伏妖录",
          first_air_date: "2020-07-01",
          seasons: [
            { season_number: 1, episode_count: 13, air_date: "2020-07-01" },
            { season_number: 2, episode_count: 13, air_date: "2021-07-01" },
            ...last,
          ],
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      return httpStub(request);
    };
  const tianbaoPreview = (title = "天宝伏妖录 第三季", episodes = 0, year = 2049) =>
    createAdapterRegistry([
      {
        ...bilibiliAdapter,
        async fetchCollection(id, outbound) {
          const result = await bilibiliAdapter.fetchCollection(id, outbound);
          if (result.status !== "found") return result;
          return {
            ...result,
            info: {
              ...result.info,
              title,
              aliases: [title.replace(/ 第.季/, "")],
              year,
              previewOnly: episodes === 0 ? (true as const) : undefined,
              featureEpisodes: Array.from({ length: episodes }, (_, i) => ({ index: i + 1 })),
              featureEpisodeCount: episodes || null,
            },
          };
        },
      },
    ]);
  const tianbaoOpen = (season = 3, over: Partial<SegmentInput> = {}): SegmentInput[] => [
    {
      season,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "tmdb",
      ...over,
    },
  ];
  const correctsToTianbao3: ScriptedModel = (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss77777" }],
        ["get_catalog_season", { season: 3 }],
      ]);
    }
    return reply(turn, [
      [
        "reject_with_correction",
        {
          opinion: "合集是第三季的未开播预告页",
          season: 3,
          segments: [{ season: 3, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
          reasons: reasonsFor(request),
        },
      ],
    ]);
  };

  test("天宝伏妖录: an open end over an empty unreleased season is approved on a page with no feature episode (#539)", async () => {
    const ctx = track(await setup(approvesAfterSeason(3), {}, tianbaoPreview(), {}, tianbaoStub()));
    const id = await submitAsHuman(ctx, 3, tianbaoOpen());

    await ctx.drain();

    const replies = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool").map(
      (m) => JSON.parse(m.content) as Record<string, unknown>,
    );
    expect(replies.find((r) => r.season === 3)).toMatchObject({ emptySeason: true, episodes: [] });
    expect(replies.find((r) => "featureEpisodeCount" in r)).toMatchObject({
      featureEpisodeCount: 0,
      year: 2049,
    });
    expect(ctx.outbound.modelRequests[0]!.messages[0]!.content).toMatch(
      /emptySeason on a collection with no feature episode yet[^\n]*newest season and its airYear is null/,
    );
    const cr = await ctx.changeRequest(id);
    expect(cr.conflict_reason).toBe("year_mismatch");
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  test("天宝伏妖录: restating the open end over the empty season as a correction approves it too (#539)", async () => {
    const ctx = track(await setup(correctsToTianbao3, {}, tianbaoPreview(), {}, tianbaoStub()));
    const id = await submitAsHuman(ctx, 3, tianbaoOpen());

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { fallback: null } });
    expect(cr.status).toBe("approved");
  });

  test.each([
    {
      name: "a placeholder year that matches no season",
      year: 2049,
      verdict: "reject_with_correction",
    },
    { name: "the finished season 2's own year", year: 2021, verdict: "reject" },
  ])(
    "天宝伏妖录: a correction from season 2 to the empty season 3 on a page dated $name: $verdict (#539)",
    async ({ year, verdict }) => {
      const ctx = track(
        await setup(
          correctsToTianbao3,
          {},
          tianbaoPreview("天宝伏妖录 第三季", 0, year),
          {},
          tianbaoStub(),
        ),
      );
      const id = await submitAsHuman(ctx, 2, tianbaoOpen(2));

      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("rejected");
      expect(cr.evidence).toMatchObject({ reviewAgent: { verdict } });
    },
  );

  test.each([
    { name: "the finished season 2", season: 2, segments: tianbaoOpen(2) },
    { name: "a finite range", season: 3, segments: tianbaoOpen(3, { episodeEnd: 13 }) },
    { name: "a later start", season: 3, segments: tianbaoOpen(3, { episodeStart: 2 }) },
    { name: "a later position", season: 3, segments: tianbaoOpen(3, { targetEpisodeStart: 2 }) },
    {
      name: "a range past the episodes already out",
      season: 3,
      segments: tianbaoOpen(3, { episodeEnd: 5 }),
      registry: tianbaoPreview("天宝伏妖录 第三季", 3),
    },
    {
      name: "a derivative page",
      season: 3,
      segments: tianbaoOpen(),
      registry: tianbaoPreview("天宝伏妖录解说 第三季"),
    },
    {
      name: "an empty season the catalog dates",
      season: 3,
      segments: tianbaoOpen(),
      stub: tianbaoStub([{ season_number: 3, episode_count: 0, air_date: "2023-01-01" }]),
    },
    {
      name: "an empty season with a newer one",
      season: 3,
      segments: tianbaoOpen(),
      stub: tianbaoStub([
        { season_number: 3, episode_count: 0, air_date: null },
        { season_number: 4, episode_count: 0, air_date: null },
      ]),
    },
  ])(
    "天宝伏妖录: $name is still refused on a page the model approves (#539)",
    async ({ season, segments, registry = tianbaoPreview(), stub = tianbaoStub() }) => {
      const ctx = track(await setup(approvesAfterSeason(season), {}, registry, {}, stub));
      const id = await submitAsHuman(ctx, season, segments);

      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("rejected");
      const { reviewAgent } = cr.evidence as {
        reviewAgent: { concluded: string; fallback: string | null };
      };
      expect(reviewAgent.concluded).toBe("approve");
      expect(reviewAgent.fallback).toMatch(/episode|derivative/);
    },
  );

  test("斗罗大陆Ⅲ龙王传说: an open end over three undated placeholders can be approved over a trailers-only collection (#509)", async () => {
    // TMDB tv:340522 lists season 1 as three undated placeholder episodes; 腾讯视频's page
    // mzc00200dnap26f is the animation's trailer page with no feature episode. It was rejected as
    // year_missing: the prompt did not say undatedListing also covers a collection with no feature.
    const ctx = track(
      await setup(approvesAfterSeason(1), {}, trailersOnly, {}, placeholderStub(null, 3)),
    );
    const id = await submitAsHuman(ctx, 1, jinzhiOpen);

    await ctx.drain();

    const [system] = ctx.outbound.modelRequests[0]!.messages;
    expect(system!.content).toMatch(/undatedListing on a collection with no feature episode yet/);
    expect(system!.content).toContain("featureEpisodeCount 0");
    const catalogReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => r.season === 1);
    expect(catalogReply).toMatchObject({ undatedListing: true, episodeCount: 3 });
    expect(catalogReply).not.toHaveProperty("emptySeason");
    const collectionReply = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool")
      .map((m) => JSON.parse(m.content) as Record<string, unknown>)
      .find((r) => "featureEpisodeCount" in r);
    expect(collectionReply).toMatchObject({ featureEpisodeCount: 0 });
    const cr = await ctx.changeRequest(id);
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "approve", fallback: null } });
    expect(cr.status).toBe("approved");
  });

  test("斗罗大陆Ⅲ龙王传说: a finite range over the placeholders is not excused by a trailers-only collection (#509)", async () => {
    const ctx = track(
      await setup(approvesAfterSeason(1), {}, trailersOnly, {}, placeholderStub(null, 3)),
    );
    const id = await submitAsHuman(ctx, 1, [
      { season: 1, episodeStart: 1, episodeEnd: 3, targetEpisodeStart: 1, baseline: "tmdb" },
    ]);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.evidence).toMatchObject({ reviewAgent: { verdict: "reject" } });
  });

  test("金枝: a season with aired episodes is not excused by an empty collection (#496)", async () => {
    // The same season, dated and finished: the collection must hold its episodes.
    const ctx = track(
      await setup(approvesAfterSeason(1), {}, trailersOnly, {}, placeholderStub("2024-03-01", 12)),
    );
    const id = await submitAsHuman(ctx, 1, jinzhiOpen);

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.evidence).toMatchObject({
      reviewAgent: { verdict: "reject", fallback: "episodeEnd must not be before episodeStart" },
    });
  });

  test("without a reason for it, the submission's own title or year conflict still blocks the correction", async () => {
    const ctx = track(
      await setup(correctsTo(8), {}, relabelled({ year: 2031, title: "妻子的浪漫旅行" })),
    );
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: {
        verdict: "reject",
        fallback: "correction_failed_step1: year_mismatch; no_reason_for: year_mismatch",
      },
    });
    expect(await leads(ctx)).toEqual([]);
  });

  test("a season year the submission already had and the model explained no longer decides the corrected season; the season's own episodes still do (#384)", async () => {
    // The collection is from 2026, season 8's year; season 6 aired in 2022 and season 7 in 2024.
    // The submission on season 6 already failed the year, so the explained year is carried; but
    // season 7 has 12 episodes and the collection 10 entries.
    const ctx = track(
      await setup(
        correctsTo(7, [
          { code: "segment_year_mismatch", reason: "合集年份是上架年，集名已逐条核对" },
        ]),
      ),
    );
    const id = await submitAsHuman(ctx);

    await ctx.drain();

    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: {
        verdict: "reject",
        fallback: expect.not.stringContaining("segment_year_mismatch"),
      },
    });
    expect(
      ((await ctx.changeRequest(id)).evidence as Record<string, any>).reviewAgent.fallback,
    ).toMatch(/^correction_failed_step2: /);
    expect(await leads(ctx)).toEqual([]);
  });

  test("a correction with no authority ID survives later comments and applies only once across requests", async () => {
    const ctx = track(await setup(correctsTo(8)));
    const { id: mediaId } = await createWifeMedia(ctx);
    const submit = () =>
      ctx.submit("ss77777", { targetExternalKey: mediaId, segments: wifeSegments(6) });
    const first = await submit();
    await ctx.tick();
    const ext = await ctx.testDb.writeDb
      .deleteFrom("associations")
      .where("media_id", "=", mediaId)
      .where("is_external_id", "=", true)
      .returning(["media_id", "namespace", "native_id", "status", "is_external_id"])
      .executeTakeFirstOrThrow();
    await ctx.drain();
    expect(await ctx.changeRequest(first)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject_with_correction" } },
    });
    expect(await leads(ctx)).toEqual([]);
    for (const text of ["再改正一次", "请重试改正"]) {
      await comment(ctx, first, text);
      const calls = ctx.outbound.modelRequests.length;
      await ctx.drain();
      expect(ctx.outbound.modelRequests[calls]!.tools!.map((t) => t.name)).not.toContain(
        "reject_with_correction",
      );
      expect(await ctx.changeRequest(first)).toMatchObject({
        status: "rejected",
        evidence: { reviewAgent: { verdict: "reject" } },
      });
    }
    await ctx.testDb.writeDb.insertInto("associations").values(ext).execute();
    const next = await submit();
    const calls = ctx.outbound.modelRequests.length;
    await ctx.drain();
    expect(ctx.outbound.modelRequests[calls]!.tools!.map((t) => t.name)).not.toContain(
      "reject_with_correction",
    );
    expect(await ctx.changeRequest(next)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject" } },
    });
    expect(await leads(ctx)).toEqual([]);
  });

  test("racing corrections have one durable winner, and an aborted commit consumes no correction", async () => {
    // A job queued per request before same-work reviews were grouped races the group's own job:
    // both sessions decide both requests.
    const ctx = track(await setup(correctsEveryRequestTo(8)));
    const { id: mediaId } = await createWifeMedia(ctx);
    const db = ctx.testDb.writeDb;
    const submit = (setDefaultVariant: boolean) =>
      ctx.submit("ss77777", {
        targetExternalKey: mediaId,
        setDefaultVariant,
        segments: wifeSegments(6),
      });
    const ids = [await submit(true), await submit(false)];
    await ctx.tick(); // Evidence for both requests is now available to both sessions.
    await db
      .deleteFrom("associations")
      .where("media_id", "=", mediaId)
      .where("is_external_id", "=", true)
      .execute();
    await enqueueJob(db, {
      jobType: "review_agent",
      payload: { changeRequestId: ids[1] },
      dedupeKey: `review_agent:${ids[1]}`,
      runAfter: T0,
    });
    await ctx.worker.scheduled(createScheduledController(T0));
    const handler = createReviewAgentJobHandler({
      dailyBudget: 10,
      tmdbConfig: { accessToken: "fixture" },
    });
    const reviews = await Promise.all(
      ctx.emitted
        .filter((m) => m.jobType === "review_agent")
        .map(async (m) => {
          const job = (await getJobById(db, m.jobId))!;
          const outcome = await handler({ db, outbound: ctx.outbound, job, now: T0 });
          if (outcome.status !== "completed" || !outcome.onCommit)
            throw new Error("expected a review decision");
          expect(outcome.result?.verdict).toBe("reject_with_correction");
          return {
            jobId: job.id,
            leaseGeneration: job.leaseGeneration,
            result: outcome.result,
            onCommit: outcome.onCommit,
            now: T0,
          };
        }),
    );
    expect(reviews).toHaveLength(2);
    const first = reviews[0]!;
    await expect(
      completeJobWithFencing(db, {
        ...first,
        onCommit: async (trx, job) => {
          await first.onCommit(trx, job);
          throw new Error("abort deciding transaction");
        },
      }),
    ).rejects.toThrow("abort deciding transaction");
    expect(await db.selectFrom("review_corrections").selectAll().execute()).toEqual([]);
    expect(await demands(ctx)).toEqual([]);
    const commits = await Promise.all(reviews.map((r) => completeJobWithFencing(db, r)));
    expect(commits.every((c) => c.applied)).toBe(true);
    const rows = await db.selectFrom("review_corrections").selectAll().execute();
    expect(rows).toEqual([
      expect.objectContaining({ media_id: mediaId, namespace: "bilibili", native_id: "ss77777" }),
    ]);
    for (const id of ids) {
      const verdict = rows[0]!.change_request_id === id ? "reject_with_correction" : "reject";
      expect(await ctx.changeRequest(id)).toMatchObject({
        status: "rejected",
        evidence: {
          reviewAgent: {
            verdict,
            concluded: "reject_with_correction",
            fallback: verdict === "reject" ? "already_corrected" : null,
          },
        },
      });
    }
    const recorded = await Promise.all(reviews.map((r) => getJobById(db, r.jobId)));
    expect(
      recorded.flatMap((j) =>
        (j!.result!.reviews as Array<{ verdict: string }>).map((r) => r.verdict),
      ),
    ).toEqual(expect.arrayContaining(["reject", "reject_with_correction"]));
    expect(await leads(ctx)).toEqual([]);
    expect(await demands(ctx)).toHaveLength(1);
  });

  test("a receipt for an unresolved catalog key follows that key once it identifies a media", async () => {
    const ctx = track(await setup(correctsTo(8)));
    const { id: mediaId } = await createWifeMedia(ctx);
    const origin = await ctx.submit("ss77777", {
      targetExternalKey: "douban:1234",
      segments: wifeSegments(6),
      initialStatus: "needs_review",
    });
    const db = ctx.testDb.writeDb;
    await db
      .updateTable("change_requests")
      .set({ status: "rejected" })
      .where("id", "=", origin)
      .execute();
    await db
      .insertInto("review_corrections")
      .values({
        change_request_id: origin,
        namespace: "bilibili",
        native_id: "ss77777",
        target_external_key: "douban:1234",
      })
      .execute();
    await db
      .insertInto("associations")
      .values({ media_id: mediaId, namespace: "douban", native_id: "1234", status: "confirmed" })
      .execute();
    const next = await ctx.submit("ss77777", {
      targetExternalKey: mediaId,
      segments: wifeSegments(6),
    });
    await ctx.drain();
    expect(ctx.outbound.modelRequests[0]!.tools!.map((t) => t.name)).not.toContain(
      "reject_with_correction",
    );
    expect(await ctx.changeRequest(next)).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject" } },
    });
    expect(await leads(ctx)).toEqual([]);
  });

  test("the same media and platform ID is corrected only once: the second review cannot reject", async () => {
    const ctx = track(await setup(correctsTo(8)));
    await submitAsHuman(ctx);
    await ctx.drain();
    // Corrections made before receipts existed may have only their lead left.
    await ctx.testDb.writeDb.deleteFrom("review_corrections").execute();
    const callsAfterFirst = ctx.outbound.modelRequests.length;

    const second = await submitAsHuman(ctx);
    await ctx.drain();

    // The second session is not offered the tool; calling it anyway gets UNKNOWN_TOOL.
    const tools = ctx.outbound.modelRequests[callsAfterFirst]!.tools!.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["approve", "reject"]));
    expect(tools).not.toContain("reject_with_correction");
    const cr = await ctx.changeRequest(second);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      opinion: WIFE_OPINION,
    });
    expect(await leads(ctx)).toHaveLength(1);
  });

  /** Fetches 灵笼's collection and season 1, then rejects with these segments. */
  const correctsLinglong =
    (segments: typeof linglongCorrection): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28888" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      // Turn 2: a model that insists after the code checks sent its correction back once.
      if (turn === 1 || turn === 2) {
        return reply(turn, [
          ["reject_with_correction", { opinion: "中章夹在第 6、7 集之间", season: 1, segments }],
        ]);
      }
      return reply(turn, [["reject", { opinion: "改正没过复核" }]]);
    };
  const linglongWholeSeason: SegmentInput[] = [
    { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
  ];
  const linglongCorrection = LINGLONG_SEGMENTS.map(
    ({ season, episodeStart, episodeEnd, targetEpisodeStart }) => ({
      season,
      episodeStart,
      episodeEnd,
      targetEpisodeStart,
    }),
  );

  test("灵笼: the whole season from position 1 is off by one after 中章; the split correction skips positions and fits the collection, so it holds", async () => {
    const ctx = track(await setup(correctsLinglong(linglongCorrection)));
    const id = await ctx.submit("ss28888", { segments: linglongWholeSeason });

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      correction: { season: 1, segments: linglongCorrection },
      fallback: null,
    });
    expect(await leads(ctx)).toEqual([
      expect.objectContaining({ native_id: "ss28888", season: 1 }),
    ]);
  });

  test("two episodes in one entry: the correction leaves episode 2 unmapped and shifts the rest back one position, so it holds", async () => {
    // ss28890 opens with 「001-002」: 11 entries for 12 episodes, every later position one ahead.
    const correction = [
      { season: 1, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 1 },
      { season: 1, episodeStart: 3, episodeEnd: 12, targetEpisodeStart: 2 },
    ];
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28890" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [
        [
          "reject_with_correction",
          { opinion: "位置 1 是第 1、2 集合并", season: 1, segments: correction },
        ],
      ]);
    };
    const ctx = track(await setup(model));
    const id = await ctx.submit("ss28890", { segments: linglongWholeSeason });

    await ctx.drain();

    expect((await ctx.changeRequest(id)).evidence).toMatchObject({
      reviewAgent: {
        verdict: "reject_with_correction",
        correction: { season: 1, segments: correction },
        fallback: null,
      },
    });
    expect(await leads(ctx)).toEqual([
      expect.objectContaining({ native_id: "ss28890", season: 1, segments: correction }),
    ]);
  });

  test("two episodes in one entry: the corrected segments resubmitted pass the Evidence Gate with no model", async () => {
    // Spans 1 + 10 equal the 11 entries, and the second segment starts right after the first.
    const ctx = track(
      await setup(() => {
        throw new Error("the review agent must not run");
      }),
    );
    const id = await ctx.submit("ss28890", {
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 1, baseline: "tmdb" },
        { season: 1, episodeStart: 3, episodeEnd: 12, targetEpisodeStart: 2, baseline: "tmdb" },
      ],
    });

    await ctx.drain();

    expect((await ctx.changeRequest(id)).status).toBe("approved");
  });

  test("灵笼 with its 中章 named: the split resubmitted passes the Evidence Gate with no model", async () => {
    const ctx = track(
      await setup(() => {
        throw new Error("the review agent must not run");
      }),
    );
    const id = await ctx.submit("ss28891");

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).gate.conflicts).toEqual([]);
  });

  test.each([
    {
      name: "overlapping positions",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1 },
        { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 6, baseline: "tmdb" },
      ],
    },
    {
      name: "positions past the collection's last feature episode",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1 },
        { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 12 },
      ],
    },
  ])("灵笼: a split correction with $name still fails step 2", async ({ segments }) => {
    const ctx = track(await setup(correctsLinglong(segments)));
    const id = await ctx.submit("ss28888", { segments: linglongWholeSeason });

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: expect.stringMatching(/^correction_failed_step2: /),
    });
    expect(await leads(ctx)).toEqual([]);
  });

  test("灵笼: a correction mapping the same catalog episodes twice cannot be resubmitted, so the request is rejected plainly", async () => {
    // Positions 1–6 and 8–13 fit the collection without overlap, but TMDB 1–6 appears twice.
    const ctx = track(
      await setup(
        correctsLinglong([
          { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1 },
          { season: 1, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 8 },
        ]),
      ),
    );
    const id = await ctx.submit("ss28888", { segments: linglongWholeSeason });

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: expect.stringMatching(
        /^correction_invalid_segments: .*OVERLAPPING_VARIANT_SEGMENTS/,
      ),
    });
    expect(await leads(ctx)).toEqual([]);
  });

  test.each([
    ["restates the submission", linglongCorrection],
    [
      "adds a season 0 special to it",
      [...linglongCorrection, { season: 0, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 7 }],
    ],
  ])(
    "灵笼: a correction that %s confirms the submitted split, so the request is approved",
    async (_, segments) => {
      const ctx = track(await setup(correctsLinglong(segments)));
      const id = await ctx.submit("ss28888", { segments: LINGLONG_SEGMENTS });

      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("approved");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "approve",
        concluded: "reject_with_correction",
        endorsed: true,
        fallback: null,
      });
      expect(await leads(ctx)).toEqual([]);
      expect(
        await ctx.testDb.readDb.selectFrom("review_corrections").selectAll().execute(),
      ).toEqual([]);
    },
  );

  test("a correction restating the submission still needs the collection fetched before it", async () => {
    const ctx = track(
      await setup((request) => {
        const turn = turnOf(request);
        return turn === 0
          ? reply(turn, [["get_catalog_season", { season: 1 }]])
          : reply(turn, [
              [
                "reject_with_correction",
                { opinion: "照原样", season: 1, segments: linglongCorrection },
              ],
            ]);
      }),
    );
    const id = await ctx.submit("ss28888", { segments: LINGLONG_SEGMENTS });

    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      endorsed: true,
      fallback: "collection_not_fetched",
    });
  });

  test("灵笼 split in two: a segment-only correction reaches exploration, whose fast path resubmits with the corrected segments", async () => {
    // ss28889 holds only TMDB season 1 episodes 7–12; the submission mapped the whole season.
    const wholeSeason: SegmentInput[] = [
      { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
    ];
    const secondHalf = { season: 1, episodeStart: 7, episodeEnd: 12, targetEpisodeStart: 1 };
    const model: ScriptedModel = (request) => {
      const tool = request.tools?.find((t) => t.name === "mark_not_found");
      if (tool) {
        // Exploration: nothing on the other platforms.
        const { enum: namespaces } = (
          tool.parameters as { properties: { namespace: { enum: string[] } } }
        ).properties.namespace;
        return reply(
          turnOf(request),
          namespaces.map((namespace) => ["mark_not_found", { namespace, reason: "no match" }]),
        );
      }
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss28889" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [
        [
          "reject_with_correction",
          { opinion: "这是第一季的后半部分", season: 1, segments: [secondHalf] },
        ],
      ]);
    };
    const ctx = track(
      await setup(model, {}, createDefaultAdapterRegistry(), {
        enableExplorationScheduling: true,
        exploration: { dailyBudget: 10 },
        explorationAgent: { discover: async () => ({ candidates: [], sources: [], dropped: [] }) },
      }),
    );
    const media = await ctx.testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "灵笼",
        original_title: "灵笼",
        year: 2019,
        seasons: JSON.stringify([
          { season: 0, episodeCount: 4, airYear: 2019 },
          { season: 1, episodeCount: 12, airYear: 2019 },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "tv:91234",
      })
      .execute();
    const demand = await ctx.testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: 1,
        namespace_group: "platform",
        status: "awaiting_review",
        not_found_count: 0,
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // A dub: the correction must not turn it into the default original-audio variant.
    const id = await ctx.submit("ss28889", {
      segments: wholeSeason,
      demandId: demand.id,
      variantDescription: "国语配音",
      setDefaultVariant: false,
    });

    await ctx.tick(); // evidence_check
    await ctx.tick(); // review_agent

    expect((await ctx.changeRequest(id)).status).toBe("rejected");
    expect(await leads(ctx)).toEqual([
      expect.objectContaining({ native_id: "ss28889", season: 1, segments: [secondHalf] }),
    ]);
    // The correction keeps the request's season: its demand is explorable now, no not-found round.
    expect(await demands(ctx)).toEqual([
      expect.objectContaining({ id: demand.id, status: "open", not_found_count: 0 }),
    ]);

    await ctx.tick(); // exploration of season 1
    const resubmitted = await ctx.testDb.readDb
      .selectFrom("change_requests")
      .selectAll()
      .where("id", "!=", id)
      .execute();
    expect(resubmitted).toEqual([
      expect.objectContaining({
        native_id: "ss28889",
        submitter_user_id: EXPLORATION_AGENT_USER_ID,
        segments: [expect.objectContaining(secondHalf)],
        variant_description: "国语配音",
        set_default_variant: false,
      }),
    ]);
  });

  /** Stop after exploration has submitted a request; run its commit separately from review. */
  async function leasedReview(season = 8, ordinary = false, mixed = false) {
    const ctx = track(
      await setup(
        ordinary
          ? (request) => reply(turnOf(request), [["reject", { opinion: "no match" }]])
          : correctsTo(8),
        {},
        createDefaultAdapterRegistry(),
        { jobTypes: ["evidence_check", "review_agent"] },
      ),
    );
    const db = ctx.testDb.writeDb;
    const media = await createWifeMedia(ctx);
    const demand = await db
      .insertInto("demands")
      .values({
        media_id: media.id,
        season,
        namespace_group: "platform",
        not_found_count: 1,
        next_eligible_at: T0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const read = () =>
      db.selectFrom("demands").selectAll().where("id", "=", demand.id).executeTakeFirstOrThrow();
    const [job] = (await scheduleExplorationJobs(db, { now: T0 })).jobs;
    if (!job) throw new Error("missing exploration job");
    let requestId = "";
    const handler = createExplorationJobHandler({
      executor: async () => {
        // The same-season submission includes more episodes than this collection has.
        requestId = await ctx.submit("ss77777", {
          targetExternalKey: WIFE_KEY,
          segments: season === 8 && !mixed ? wifeSegments(8, 12) : wifeSegments(6),
          demandId: demand.id,
        });
        const submitted = {
          namespace: "bilibili",
          status: "submitted",
          changeRequestId: requestId,
        } as const;
        return {
          platformOutcomes: mixed
            ? [submitted, { namespace: "iqiyi", status: "transient_error", reason: "timeout" }]
            : [submitted],
        };
      },
    });
    const outcome = await handler({ db, outbound: ctx.outbound, now: T0, job });
    if (outcome.status !== "completed" || !outcome.onCommit)
      throw new Error("missing exploration commit");
    const commit = () => db.transaction().execute((trx) => outcome.onCommit!(trx, job));
    const review = async () => {
      expect((await ctx.drain()).map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
      expect(await ctx.changeRequest(requestId)).toMatchObject({
        status: "rejected",
        evidence: { reviewAgent: { verdict: ordinary ? "reject" : "reject_with_correction" } },
      });
    };
    const sibling = () =>
      createChangeRequest(db, {
        submitterUserId: EXPLORATION_AGENT_USER_ID,
        targetExternalKey: WIFE_KEY,
        namespace: "bilibili",
        nativeId: "ss77778",
        variantDescription: "原声",
        segments: wifeSegments(8),
        demandId: demand.id,
        initialStatus: "needs_review",
        now: T0,
      });
    return { ctx, db, review, commit, read, sibling };
  }

  test.each([
    { name: "same season", season: 8, ordinary: false, mixed: false, backoff: false },
    {
      name: "same season with another platform unavailable",
      season: 8,
      ordinary: false,
      mixed: true,
      backoff: false,
    },
    { name: "different season", season: 6, ordinary: false, mixed: false, backoff: true },
    { name: "ordinary rejection", season: 8, ordinary: true, mixed: false, backoff: true },
  ])("review before exploration commits: $name", async ({ season, ordinary, mixed, backoff }) => {
    const f = await leasedReview(season, ordinary, mixed);
    await f.review();
    expect(await f.read()).toMatchObject({ status: "leased", not_found_count: 1 });
    await f.commit();
    expect(await f.read()).toMatchObject({
      status: "open",
      lease_expires_at: null,
      not_found_count: backoff ? 2 : 1,
      next_eligible_at: backoff ? new Date(T0.getTime() + 259_200_000) : T0,
    });
  });

  test("a same-season correction survives until the last pending request is rejected", async () => {
    const f = await leasedReview();
    await f.review();
    const sibling = await f.sibling();
    await f.commit();
    expect(await f.read()).toMatchObject({ status: "awaiting_review", not_found_count: 1 });
    await rejectChangeRequest(f.db, {
      changeRequestId: sibling.id,
      reviewerUserId: REVIEW_AGENT_USER_ID,
    });
    const reopened = await f.read();
    expect(reopened).toMatchObject({
      status: "open",
      not_found_count: 1,
      next_eligible_at: reopened.updated_at,
    });
  });

  test("a same-season correction never reopens an already covered demand", async () => {
    const f = await leasedReview();
    await f.commit();
    const sibling = await f.sibling();
    await approveChangeRequest(f.db, f.ctx.outbound, {
      changeRequestId: sibling.id,
      reviewerUserId: null,
      now: T0,
    });
    expect(await f.read()).toMatchObject({ status: "fulfilled" });
    await f.review();
    expect(await f.read()).toMatchObject({ status: "fulfilled", not_found_count: 1 });
  });

  test("neither the old exploration commit nor its correction overrides the next lease", async () => {
    const f = await leasedReview();
    await f.review();
    const later = new Date(T0.getTime() + 86_400_000);
    const [job] = (await scheduleExplorationJobs(f.db, { now: later })).jobs;
    if (!job) throw new Error("missing replacement exploration job");
    await f.commit();
    expect(await f.read()).toMatchObject({
      status: "leased",
      lease_generation: 2,
      not_found_count: 1,
    });
    const handler = createExplorationJobHandler({
      executor: async () => ({
        platformOutcomes: [{ namespace: "bilibili", status: "not_found" }],
      }),
    });
    const result = await handler({ db: f.db, outbound: f.ctx.outbound, now: later, job });
    if (result.status !== "completed" || !result.onCommit)
      throw new Error("missing replacement commit");
    await f.db.transaction().execute((trx) => result.onCommit!(trx, job));
    expect(await f.read()).toMatchObject({
      status: "not_found",
      not_found_count: 2,
      next_eligible_at: new Date(later.getTime() + 259_200_000),
    });
  });

  test("a correction to another season: the submission's own demand backs off, the corrected season is explorable now, and exploration resubmits from the lead", async () => {
    // The exploration agent marks every platform it has no candidate for as not found.
    const model: ScriptedModel = (request) => {
      const tool = request.tools?.find((t) => t.name === "mark_not_found");
      if (!tool) {
        return correctsTo(8)(request);
      }
      const { enum: namespaces } = (
        tool.parameters as { properties: { namespace: { enum: string[] } } }
      ).properties.namespace;
      return reply(
        turnOf(request),
        namespaces.map((namespace) => ["mark_not_found", { namespace, reason: "no match" }]),
      );
    };
    const ctx = track(
      await setup(model, {}, createDefaultAdapterRegistry(), {
        enableExplorationScheduling: true,
        exploration: { dailyBudget: 10 },
        explorationAgent: { discover: async () => ({ candidates: [], sources: [], dropped: [] }) },
      }),
    );
    const media = await createWifeMedia(ctx);
    // The season 6 demand the exploration agent submitted for, now waiting on that review.
    const demand = await ctx.testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: 6,
        namespace_group: "platform",
        status: "awaiting_review",
        not_found_count: 1,
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const id = await ctx.submit("ss77777", {
      targetExternalKey: WIFE_KEY,
      segments: wifeSegments(6),
      demandId: demand.id,
    });

    // evidence_check, then review_agent: nothing else is due before the rejection.
    await ctx.tick();
    await ctx.tick();

    expect((await ctx.changeRequest(id)).status).toBe("rejected");
    expect(await demands(ctx)).toEqual([
      // Season 6 was not corrected, only abandoned: its second not-found round, 3 days.
      expect.objectContaining({
        id: demand.id,
        season: 6,
        status: "open",
        not_found_count: 2,
        next_eligible_at: new Date(T0.getTime() + 259_200_000),
      }),
      expect.objectContaining({
        media_id: media.id,
        season: 8,
        status: "open",
        not_found_count: 0,
        next_eligible_at: T0,
      }),
    ]);

    // Exploration of season 8 finds the lead's collection and submits it as season 8.
    await ctx.drain();
    const resubmitted = await ctx.testDb.readDb
      .selectFrom("change_requests")
      .selectAll()
      .where("id", "!=", id)
      .execute();
    expect(resubmitted).toEqual([
      expect.objectContaining({
        native_id: "ss77777",
        submitter_user_id: EXPLORATION_AGENT_USER_ID,
        status: "approved",
      }),
    ]);
    expect((resubmitted[0]!.segments as Array<{ season: number }>).map((s) => s.season)).toEqual([
      8,
    ]);
  });
});

// People take part by commenting (ADR 0003 amendment 2): each comment drives a review session,
// which verifies before it acts and always replies in the thread.

const COMMENTER_ID = "user-commenter";
/** Comments are written a minute before the worker's clock. */
const BEFORE_T0 = new Date(T0.getTime() - 60_000);

/** Comment contents the session was shown, read back from its first user message. */
function commentsShown(request: ModelInvocationRequest): string[] {
  const prompt = request.messages.find((m) => m.role === "user")!.content;
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
    comments?: Array<{ content: string }>;
  };
  return (payload.comments ?? []).map((c) => c.content);
}

/** One script for sessions without comments, another for sessions that read comments. */
const byComments =
  (without: ScriptedModel, withComments: ScriptedModel): ScriptedModel =>
  (request) =>
    commentsShown(request).length > 0 ? withComments(request) : without(request);

const rejects: ScriptedModel = (request) =>
  reply(turnOf(request), [["reject", { opinion: "拿不准分段对不对" }]]);

/** Like `approvesLikeLinglong`, with a reply to the comments. */
const approvesReplying =
  (text: string): ScriptedModel =>
  (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return approvesLikeLinglong(request);
    }
    return reply(turn, [["approve", { reasons: reasonsFor(request), reply: text }]]);
  };

type Ctx = Awaited<ReturnType<typeof setup>>;

async function comment(ctx: Ctx, changeRequestId: string, content: string, now = BEFORE_T0) {
  await ctx.testDb.writeDb
    .insertInto("user")
    .values({
      id: COMMENTER_ID,
      name: "Commenter",
      email: "commenter@example.test",
      emailVerified: true,
      image: null,
      role: "user",
      reputation: 0,
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
  const created = await createChangeRequestComment(ctx.testDb.writeDb, {
    changeRequestId,
    authorUserId: COMMENTER_ID,
    content,
    now,
  });
  return created.id;
}

const agentReplies = (ctx: Ctx, changeRequestId: string) =>
  ctx.testDb.readDb
    .selectFrom("change_request_comments")
    .selectAll()
    .where("change_request_id", "=", changeRequestId)
    .where("author_user_id", "=", REVIEW_AGENT_USER_ID)
    .execute();

const replyTo = async (ctx: Ctx, changeRequestId: string, commentId: string) =>
  (await agentReplies(ctx, changeRequestId)).filter((r) => r.reply_to_ids.includes(commentId));

describe("review agent: people comment, the agent verifies and replies (amendment 2)", () => {
  const handles: TestDbHandle[] = [];
  const track = <T extends { testDb: TestDbHandle }>(ctx: T) => {
    handles.push(ctx.testDb);
    return ctx;
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  test("a review without comments still writes its conclusion into the thread", async () => {
    const ctx = track(await setup(rejects));
    const id = await ctx.submit();

    await ctx.drain();

    expect((await ctx.changeRequest(id)).status).toBe("rejected");
    expect(await agentReplies(ctx, id)).toEqual([
      expect.objectContaining({
        reply_to_ids: [],
        content: expect.stringContaining("拿不准分段对不对"),
      }),
    ]);
  });

  test("a 「通过」 comment on a rejected request: the agent fetches, approves from rejected and replies", async () => {
    const ctx = track(
      await setup(byComments(rejects, approvesReplying("核实过，多出来的是中章等额外内容"))),
    );
    const id = await ctx.submit();
    await ctx.drain();
    expect((await ctx.changeRequest(id)).status).toBe("rejected");

    const commentId = await comment(ctx, id, "通过：多出来的 4 条是中章、终章和特别篇");
    const ran = await ctx.drain();

    expect(ran.map((m) => m.jobType)).toEqual(["review_agent"]);
    expect(commentsShown(ctx.outbound.modelRequests.at(-1)!)).toEqual([
      "通过：多出来的 4 条是中章、终章和特别篇",
    ]);
    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("approved");
    expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
    const association = await ctx.testDb.readDb
      .selectFrom("associations")
      .select(["id", "status"])
      .where("native_id", "=", "ss28888")
      .executeTakeFirstOrThrow();
    expect(association.status).toBe("confirmed");
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({
        content: expect.stringMatching(/通过[\s\S]*核实过，多出来的是中章等额外内容/),
      }),
    ]);
  });

  test("a comment written while evidence is collected waits for the review; a request the agent cannot verify is not followed, and the reply says why", async () => {
    const ctx = track(
      await setup(
        approvesReplying("留言说这是第二季，但 TMDB 只有第 1 季，合集也对得上第 1 季，没有照做"),
      ),
    );
    const id = await ctx.submit();
    const commentId = await comment(ctx, id, "这是第二季，请改成第 2 季");

    const ran = await ctx.drain();

    // No job of its own: the review after the evidence check reads it.
    expect(ran.map((m) => m.jobType)).toEqual(["evidence_check", "review_agent"]);
    expect(commentsShown(ctx.outbound.modelRequests[0]!)).toEqual(["这是第二季，请改成第 2 季"]);
    expect((await ctx.changeRequest(id)).status).toBe("approved");
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("没有照做") }),
    ]);
    // The prompt tells the model a comment may be wrong and must be verified first.
    const system = ctx.outbound.modelRequests[0]!.messages.find((m) => m.role === "system")!;
    expect(system.content).toMatch(/comment/i);
    expect(system.content).toMatch(/verify/i);
    // Lookups go out side by side, so a session does not spend a turn on each (#566).
    expect(system.content).toMatch(
      /lookups that do not depend on each other's results in the same turn/,
    );
  });

  test("「这是第 8 季」 on a rejected request: the agent rejects with the correction, writes the lead and replies", async () => {
    const ctx = track(await setup(byComments(rejects, correctsTo(8))));
    await ctx.testDb.writeDb
      .insertInto("user")
      .values({
        id: "user-human",
        name: "Human",
        email: "human@example.test",
        emailVerified: true,
        image: null,
        role: "user",
        reputation: 0,
      })
      .execute();
    const id = await ctx.submit("ss77777", {
      submitterUserId: "user-human",
      submitterType: "human",
      targetExternalKey: WIFE_KEY,
      segments: wifeSegments(6),
    });
    await ctx.drain();
    expect((await ctx.changeRequest(id)).status).toBe("rejected");

    const commentId = await comment(ctx, id, "这是 2026 年那季，是第 8 季");
    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.decision_reason).toContain("第 8 季");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      correction: correctionFor(8),
    });
    expect(await ctx.testDb.readDb.selectFrom("leads").select("season").execute()).toEqual([
      { season: 8 },
    ]);
    expect(
      await ctx.testDb.readDb
        .selectFrom("demands")
        .select(["season", "status", "next_eligible_at"])
        .where("season", "=", 8)
        .execute(),
    ).toEqual([{ season: 8, status: "open", next_eligible_at: T0 }]);
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("第 8 季") }),
    ]);
  });

  test("on a model outage the comment gets no reply until the retried session concludes", async () => {
    let failing = false;
    const ctx = track(
      await setup((request) => {
        if (failing) {
          throw new Error("upstream 503");
        }
        return rejects(request);
      }),
    );
    const id = await ctx.submit();
    await ctx.drain();
    failing = true;

    const commentId = await comment(ctx, id, "通过");
    await ctx.drain();

    expect(await replyTo(ctx, id, commentId)).toEqual([]);
    const job = await ctx.testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "run_after"])
      .where("job_type", "=", "review_agent")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    expect(job.run_after.getTime()).toBe(T0.getTime() + 60 * 60 * 1000);
  });

  /** First review: fetches the collection and season 6, then approves season 6. */
  const approvesSeason6: ScriptedModel = (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss77777" }],
        ["get_catalog_season", { season: 6 }],
      ]);
    }
    return reply(turn, [
      [
        "approve",
        { reasons: conflictCodes(request).map((code) => ({ code, reason: "看着没问题" })) },
      ],
    ]);
  };

  /** Fetches the collection and season 1, then takes the live mapping down. */
  const revokesLinglong: ScriptedModel = (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss28888" }],
        ["get_catalog_season", { season: 1 }],
      ]);
    }
    return reply(turn, [
      [
        "revoke",
        { opinion: "位置 7 是中章，第 7–12 集错开了一位", reply: "核实过，确实错开一位，已撤下" },
      ],
    ]);
  };

  const keeps: ScriptedModel = (request) =>
    reply(turnOf(request), [["keep", { opinion: "对应没问题", reply: "核实过，维持" }]]);

  /** Approves 灵笼 in its first review, then lets `withComments` answer comments. */
  async function approvedLinglong(withComments: ScriptedModel) {
    const ctx = track(await setup(byComments(approvesLikeLinglong, withComments)));
    const id = await ctx.submit();
    await ctx.drain();
    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("approved");
    return { ctx, id, associationId: cr.applied_association_id!, mediaId: cr.media_id! };
  }

  const association = (ctx: Ctx, associationId: string) =>
    ctx.testDb.readDb
      .selectFrom("associations")
      .select(["status", "current_revision_id"])
      .where("id", "=", associationId)
      .executeTakeFirstOrThrow();

  test("revoke: a comment says the approved mapping is wrong; the agent verifies, delists the association with a revision, reopens the season's demand and replies", async () => {
    const { ctx, id, associationId, mediaId } = await approvedLinglong(revokesLinglong);
    // The season 1 demand and the whole-media demand the approval fulfilled.
    await ctx.testDb.writeDb
      .insertInto("demands")
      .values(
        [1, null].map((season) => ({
          media_id: mediaId,
          season,
          namespace_group: "platform" as const,
          status: "fulfilled",
          not_found_count: 0,
          next_eligible_at: T0,
          last_demanded_at: T0,
        })),
      )
      .execute();

    const commentId = await comment(ctx, id, "撤下：第 7 集起错开一位");
    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("rejected");
    expect(cr.reviewer_user_id).toBe(REVIEW_AGENT_USER_ID);
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "revoke",
      fallback: null,
    });
    const after = await association(ctx, associationId);
    expect(after.status).toBe("delisted");
    const revision = await ctx.testDb.readDb
      .selectFrom("association_revisions")
      .selectAll()
      .where("id", "=", after.current_revision_id!)
      .executeTakeFirstOrThrow();
    expect(revision).toMatchObject({
      status: "delisted",
      actor_user_id: REVIEW_AGENT_USER_ID,
      change_request_id: id,
      revision_number: 2,
    });
    expect(revision.reason).toContain("撤下：第 7 集起错开一位");
    expect(revision.reason).toContain("位置 7 是中章");
    expect(
      await ctx.testDb.readDb
        .selectFrom("segments")
        .select("id")
        .where("association_id", "=", associationId)
        .execute(),
    ).toEqual([]);
    // Both wanted again after a not-found round, like a rejection.
    const reopened = {
      status: "open",
      not_found_count: 1,
      next_eligible_at: new Date(T0.getTime() + 86_400_000),
    };
    expect(
      await ctx.testDb.readDb
        .selectFrom("demands")
        .select(["season", "status", "not_found_count", "next_eligible_at"])
        .orderBy("season")
        .execute(),
    ).toEqual([
      { season: 1, ...reopened },
      { season: null, ...reopened },
    ]);
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({ content: expect.stringMatching(/撤下[\s\S]*已撤下/) }),
    ]);
  });

  async function revokeHistorySetup() {
    const ctx = track(
      await setup((request) => {
        const turn = turnOf(request);
        return turn === 0
          ? reply(turn, [
              ["get_collection", { namespace: "bilibili", id: "ss77777" }],
              ["get_catalog_season", { season: 1 }],
              ["get_catalog_season", { season: 2 }],
            ])
          : reply(turn, [["revoke", { opinion: "核实后撤下本次变更" }]]);
      }),
    );
    const { id: mediaId } = await createWifeMedia(ctx);
    const approve = async (
      nativeId: string,
      season: number,
      episodeStart: number,
      episodeEnd: number,
      targetEpisodeStart = 1,
    ) => {
      const id = await ctx.submit(nativeId, {
        targetExternalKey: mediaId,
        initialStatus: "needs_review",
        segments: [{ season, episodeStart, episodeEnd, targetEpisodeStart, baseline: "tmdb" }],
      });
      return approveChangeRequest(ctx.testDb.writeDb, ctx.outbound, {
        changeRequestId: id,
        reviewerUserId: null,
        now: T0,
        evidence: {
          catalog: {
            namespace: "tmdb",
            canonicalId: "tv:70001",
            seasons: [
              { season: 1, episodeCount: 12 },
              { season: 2, episodeCount: 12 },
            ],
          },
        },
      });
    };
    const segments = (associationId: string) =>
      ctx.testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "target_episode_start"])
        .where("association_id", "=", associationId)
        .orderBy("season")
        .orderBy("episode_start")
        .execute();
    return { ctx, approve, segments, mediaId };
  }

  test("revoking the second season restores the first season and records a confirmed revision", async () => {
    const { ctx, approve, segments } = await revokeHistorySetup();
    const first = await approve("ss77777", 1, 1, 5);
    const before = await segments(first.associationId);
    const second = await approve("ss77777", 2, 1, 5, 6);
    expect(second.associationId).toBe(first.associationId);
    expect(await segments(first.associationId)).toHaveLength(2);
    await comment(ctx, second.changeRequest.id, "撤下第二季");
    await ctx.drain();
    expect((await ctx.changeRequest(second.changeRequest.id)).status).toBe("rejected");
    expect((await ctx.changeRequest(first.changeRequest.id)).status).toBe("approved");
    expect(await segments(first.associationId)).toEqual(before);
    const restored = await association(ctx, first.associationId);
    expect(restored.status).toBe("confirmed");
    const revision = await ctx.testDb.readDb
      .selectFrom("association_revisions")
      .selectAll()
      .where("id", "=", restored.current_revision_id!)
      .executeTakeFirstOrThrow();
    expect(revision).toMatchObject({
      revision_number: 3,
      status: "confirmed",
      change_request_id: second.changeRequest.id,
      segments: first.changeRequest.segments,
      actor_user_id: REVIEW_AGENT_USER_ID,
      reason: expect.stringContaining("撤下第二季"),
    });
  });

  test.each([false, true])(
    "a restored approval can still be revoked, while locked or superseded ones cannot (another approval: %s)",
    async (withC) => {
      const { ctx, approve, segments } = await revokeHistorySetup();
      const a = await approve("ss77777", 1, 1, 5);
      const b = await approve("ss77777", 2, 1, 5, 6);
      await comment(ctx, b.changeRequest.id, "撤下第二张单");
      await ctx.drain();
      expect(await ctx.changeRequest(b.changeRequest.id)).toMatchObject({ status: "rejected" });
      const c = withC ? await approve("ss77777", 2, 2, 3, 8) : null;
      if (c) {
        await comment(ctx, a.changeRequest.id, "撤下已被替代的第一张单");
        await ctx.drain();
        expect(await ctx.changeRequest(a.changeRequest.id)).toMatchObject({
          status: "approved",
          evidence: { reviewAgent: { fallback: "revoke_failed: ASSOCIATION_SUPERSEDED" } },
        });
        expect((await association(ctx, a.associationId)).current_revision_id).toBe(c.revisionId);
        await comment(ctx, c.changeRequest.id, "撤下第三张单");
        await ctx.drain();
        expect(await ctx.changeRequest(c.changeRequest.id)).toMatchObject({ status: "rejected" });
      }
      const restored = await association(ctx, a.associationId);
      await ctx.testDb.writeDb
        .updateTable("associations")
        .where("id", "=", a.associationId)
        .set({ locked: true })
        .execute();
      await comment(ctx, a.changeRequest.id, "撤下锁定的关联");
      await ctx.drain();
      expect(await association(ctx, a.associationId)).toEqual(restored);
      expect(await ctx.changeRequest(a.changeRequest.id)).toMatchObject({
        status: "approved",
        evidence: { reviewAgent: { fallback: "revoke_failed: ASSOCIATION_LOCKED" } },
      });
      await ctx.testDb.writeDb
        .updateTable("associations")
        .where("id", "=", a.associationId)
        .set({ locked: false })
        .execute();
      await comment(ctx, a.changeRequest.id, "核实后撤下第一张单");
      await ctx.drain();
      expect(await ctx.changeRequest(a.changeRequest.id)).toMatchObject({
        status: "rejected",
        evidence: { reviewAgent: { verdict: "revoke" } },
      });
      expect((await association(ctx, a.associationId)).status).toBe("delisted");
      expect(await segments(a.associationId)).toEqual([]);
      expect(
        await ctx.testDb.readDb
          .selectFrom("association_revisions")
          .select(["change_request_id", "status", "restored_from_revision_id"])
          .where("association_id", "=", a.associationId)
          .orderBy("revision_number")
          .execute(),
      ).toEqual([
        {
          change_request_id: a.changeRequest.id,
          status: "confirmed",
          restored_from_revision_id: null,
        },
        {
          change_request_id: b.changeRequest.id,
          status: "confirmed",
          restored_from_revision_id: null,
        },
        {
          change_request_id: b.changeRequest.id,
          status: "confirmed",
          restored_from_revision_id: a.revisionId,
        },
        ...(c
          ? [
              {
                change_request_id: c.changeRequest.id,
                status: "confirmed",
                restored_from_revision_id: null,
              },
              {
                change_request_id: c.changeRequest.id,
                status: "confirmed",
                restored_from_revision_id: a.revisionId,
              },
            ]
          : []),
        {
          change_request_id: a.changeRequest.id,
          status: "delisted",
          restored_from_revision_id: null,
        },
      ]);
    },
  );

  test("a pre-migration restore without provable provenance cannot authorize a later delist", async () => {
    const { ctx, approve, segments } = await revokeHistorySetup();
    const a = await approve("ss77777", 1, 1, 5);
    const b = await approve("ss77777", 2, 1, 5, 6);
    await comment(ctx, b.changeRequest.id, "撤下第二张单");
    await ctx.drain();
    const restored = await association(ctx, a.associationId);
    await ctx.testDb.writeDb
      .updateTable("association_revisions")
      .set({ restored_from_revision_id: null })
      .where("id", "=", restored.current_revision_id!)
      .execute();
    const c = await approve("ss77777", 2, 1, 5, 6);
    const before = await segments(a.associationId);
    await comment(ctx, c.changeRequest.id, "撤下第三张单");
    await ctx.drain();
    expect(await ctx.changeRequest(c.changeRequest.id)).toMatchObject({
      status: "approved",
      evidence: { reviewAgent: { verdict: "keep" } },
    });
    expect((await association(ctx, a.associationId)).current_revision_id).toBe(c.revisionId);
    expect(await segments(a.associationId)).toEqual(before);
  });

  test("delisting reopens demands for all seasons removed, including segments inherited from a seed", async () => {
    const { ctx, approve, mediaId } = await revokeHistorySetup();
    const first = await approve("ss77777", 1, 1, 5);
    // A seeded revision did not come from a change request.
    await ctx.testDb.writeDb
      .updateTable("association_revisions")
      .set({ change_request_id: null })
      .where("id", "=", first.revisionId)
      .execute();
    const second = await approve("ss77777", 2, 1, 5, 6);
    await ctx.testDb.writeDb
      .insertInto("demands")
      .values(
        [1, 2].map((season) => ({
          media_id: mediaId,
          season,
          namespace_group: "platform" as const,
          status: "fulfilled" as const,
          next_eligible_at: T0,
          last_demanded_at: T0,
        })),
      )
      .execute();
    await comment(ctx, second.changeRequest.id, "撤下第二季");
    await ctx.drain();
    expect((await association(ctx, first.associationId)).status).toBe("delisted");
    expect(
      await ctx.testDb.readDb
        .selectFrom("demands")
        .select(["season", "status"])
        .orderBy("season")
        .execute(),
    ).toEqual([
      { season: 1, status: "open" },
      { season: 2, status: "open" },
    ]);
  });

  test("a restore that overlaps another collection keeps both segment sets, revisions and demands unchanged and explains why", async () => {
    const { ctx, approve, segments, mediaId } = await revokeHistorySetup();
    await approve("ss77777", 1, 1, 12);
    const a = await approve("ss77777", 1, 1, 6);
    const b = await approve("ss28889", 1, 7, 12);
    const before = await Promise.all([segments(a.associationId), segments(b.associationId)]);
    const demand = await ctx.testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: mediaId,
        season: 1,
        namespace_group: "platform",
        status: "fulfilled",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const commentId = await comment(ctx, a.changeRequest.id, "撤下缩短范围的变更");
    await ctx.drain();
    expect(await ctx.changeRequest(a.changeRequest.id)).toMatchObject({
      status: "approved",
      evidence: {
        reviewAgent: {
          verdict: "keep",
          concluded: "revoke",
          fallback: expect.stringContaining("Overlapping segments in season 1"),
        },
      },
    });
    expect(await replyTo(ctx, a.changeRequest.id, commentId)).toEqual([
      expect.objectContaining({
        content: expect.stringContaining("Overlapping segments in season 1"),
      }),
    ]);
    expect(await Promise.all([segments(a.associationId), segments(b.associationId)])).toEqual(
      before,
    );
    for (const live of [a, b]) {
      expect(await association(ctx, live.associationId)).toEqual({
        status: "confirmed",
        current_revision_id: live.revisionId,
      });
    }
    expect(
      await ctx.testDb.readDb
        .selectFrom("association_revisions")
        .select("id")
        .where("association_id", "=", a.associationId)
        .execute(),
    ).toHaveLength(2);
    expect(
      await ctx.testDb.readDb
        .selectFrom("demands")
        .selectAll()
        .where("id", "=", demand.id)
        .executeTakeFirst(),
    ).toEqual(demand);
  });

  test("revoke without fetching the collection and season keeps the mapping, and the reply says why", async () => {
    const lazyRevoke: ScriptedModel = (request) =>
      reply(turnOf(request), [["revoke", { opinion: "留言说错了" }]]);
    const { ctx, id, associationId } = await approvedLinglong(lazyRevoke);

    const commentId = await comment(ctx, id, "这条是错的，撤下");
    await ctx.drain();

    expect((await ctx.changeRequest(id)).status).toBe("approved");
    expect((await association(ctx, associationId)).status).toBe("confirmed");
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({
        content: expect.stringMatching(/维持通过[\s\S]*collection_not_fetched/),
      }),
    ]);
  });

  test("revoking a whole-media mapping reopens every season's demand it fulfilled, unless another mapping still covers it", async () => {
    const { ctx, id, associationId, mediaId } = await approvedLinglong(revokesLinglong);
    // Make the live mapping whole-media (no segments), as a movie or whole-show mapping is.
    await ctx.testDb.writeDb
      .deleteFrom("segments")
      .where("association_id", "=", associationId)
      .execute();
    await ctx.testDb.writeDb
      .updateTable("change_requests")
      .set({ segments: JSON.stringify([]) })
      .where("id", "=", id)
      .execute();
    // Season 2 is also covered by another platform's mapping, which stays.
    const variant = await ctx.testDb.writeDb
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "iqiyi", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    const other = await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        media_id: mediaId,
        namespace: "iqiyi",
        native_id: "a_2",
        variant_id: variant.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("segments")
      .values({
        association_id: other.id,
        season: 2,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();
    await ctx.testDb.writeDb
      .insertInto("demands")
      .values(
        [1, 2, null].map((season) => ({
          media_id: mediaId,
          season,
          namespace_group: "platform" as const,
          status: "fulfilled",
          not_found_count: 0,
          next_eligible_at: T0,
          last_demanded_at: T0,
        })),
      )
      .execute();

    await comment(ctx, id, "撤下：第 7 集起错开一位");
    await ctx.drain();

    expect((await association(ctx, associationId)).status).toBe("delisted");
    expect(
      await ctx.testDb.readDb
        .selectFrom("demands")
        .select(["season", "status"])
        .orderBy("season")
        .execute(),
    ).toEqual([
      { season: 1, status: "open" },
      { season: 2, status: "fulfilled" },
      { season: null, status: "fulfilled" },
    ]);
  });

  test("revoke_with_correction still needs the revoked seasons fetched: a session that only checked the corrected season keeps the mapping", async () => {
    // Fetches the collection and season 8, never season 6, and takes season 6 down.
    const correctsUnchecked: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss77777" }],
          ["get_catalog_season", { season: 8 }],
        ]);
      }
      return reply(turn, [
        ["revoke_with_correction", { opinion: WIFE_OPINION, ...correctionFor(8) }],
      ]);
    };
    const ctx = track(await setup(byComments(approvesSeason6, correctsUnchecked)));
    const id = await ctx.submit("ss77777", {
      targetExternalKey: WIFE_KEY,
      segments: wifeSegments(6, 10),
    });
    await ctx.drain();
    const approved = await ctx.changeRequest(id);
    expect(approved.status).toBe("approved");

    const commentId = await comment(ctx, id, "这是 2026 年那季，第 8 季");
    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "keep",
      concluded: "revoke_with_correction",
      fallback: "season_not_fetched: 6",
    });
    expect((await association(ctx, approved.applied_association_id!)).status).toBe("confirmed");
    expect(await ctx.testDb.readDb.selectFrom("leads").select("id").execute()).toEqual([]);
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("season_not_fetched: 6") }),
    ]);
  });

  test("a locked association cannot be revoked: the request stays approved", async () => {
    const { ctx, id, associationId } = await approvedLinglong(revokesLinglong);
    await ctx.testDb.writeDb
      .updateTable("associations")
      .set({ locked: true })
      .where("id", "=", associationId)
      .execute();

    const commentId = await comment(ctx, id, "撤下：第 7 集起错开一位");
    await ctx.drain();

    const cr = await ctx.changeRequest(id);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "keep",
      concluded: "revoke",
      fallback: "revoke_failed: ASSOCIATION_LOCKED",
    });
    expect((await association(ctx, associationId)).status).toBe("confirmed");
    expect(await replyTo(ctx, id, commentId)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("ASSOCIATION_LOCKED") }),
    ]);
  });

  test.each([true, false])(
    "revoke_with_correction: 妻子的浪漫旅行 approved as season 6 is taken down, and season 8 handed to exploration without backoff (authority ID: %s)",
    async (withId) => {
      // The first review approves season 6; the comment session corrects it to season 8.
      const correctsApproved: ScriptedModel = (request) => {
        const turn = turnOf(request);
        if (turn === 0) {
          return reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss77777" }],
            ["get_catalog_season", { season: 6 }],
            ["get_catalog_season", { season: 8 }],
          ]);
        }
        return reply(turn, [
          ["revoke_with_correction", { opinion: WIFE_OPINION, ...correctionFor(8) }],
        ]);
      };
      const ctx = track(await setup(byComments(approvesSeason6, correctsApproved)));
      const media = await createWifeMedia(ctx);
      const id = await ctx.submit("ss77777", {
        targetExternalKey: media.id,
        segments: wifeSegments(6, 10),
      });
      await ctx.drain();
      const approved = await ctx.changeRequest(id);
      expect(approved.status).toBe("approved");

      if (!withId) {
        await ctx.testDb.writeDb
          .deleteFrom("associations")
          .where("media_id", "=", media.id)
          .where("is_external_id", "=", true)
          .execute();
      }
      const commentId = await comment(ctx, id, "这是 2026 年那季，第 8 季");
      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr).toMatchObject({
        status: "rejected",
        target_external_key: `media:${media.id}`,
        decision_reason: expect.stringContaining("改正：第 8 季"),
      });
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "revoke_with_correction",
        correction: correctionFor(8),
        fallback: null,
      });
      expect(
        await ctx.testDb.readDb
          .selectFrom("review_corrections")
          .select(["change_request_id", "media_id"])
          .execute(),
      ).toEqual([{ change_request_id: id, media_id: media.id }]);
      expect((await association(ctx, approved.applied_association_id!)).status).toBe("delisted");
      expect(
        await ctx.testDb.readDb
          .selectFrom("leads")
          .select(["target_external_key", "season", "reporter_user_id"])
          .execute(),
      ).toEqual(
        withId
          ? [{ target_external_key: WIFE_KEY, season: 8, reporter_user_id: REVIEW_AGENT_USER_ID }]
          : [],
      );
      expect(
        await ctx.testDb.readDb
          .selectFrom("demands")
          .select(["media_id", "season", "status", "not_found_count", "next_eligible_at"])
          .execute(),
      ).toEqual([
        {
          media_id: approved.media_id,
          season: 8,
          status: "open",
          not_found_count: 0,
          next_eligible_at: T0,
        },
      ]);
      expect(await replyTo(ctx, id, commentId)).toEqual([
        expect.objectContaining({ content: expect.stringMatching(/撤下并改正[\s\S]*第 8 季/) }),
      ]);
    },
  );

  test(`comments drive at most ${3} sessions per change request a day; the next comment waits for the next UTC day`, async () => {
    const { ctx, id } = await approvedLinglong(keeps);
    for (let i = 1; i <= 3; i += 1) {
      await comment(ctx, id, `第 ${i} 条：请再核实`);
      await ctx.drain();
    }
    const sessionsBefore = ctx.outbound.modelRequests.length;

    const fourth = await comment(ctx, id, "第 4 条：请再核实");
    await ctx.drain();

    expect(ctx.outbound.modelRequests).toHaveLength(sessionsBefore);
    expect(await replyTo(ctx, id, fourth)).toEqual([]);
    const answered = (await agentReplies(ctx, id)).filter((r) => r.reply_to_ids.length > 0);
    expect(answered).toHaveLength(3);
    const job = await ctx.testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "run_after"])
      .where("job_type", "=", "review_agent")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    expect(job.run_after).toEqual(new Date("2026-11-27T00:00:00.000Z"));
    // Each comment session took one of the day's review slots, as did the first review.
    const budget = await ctx.testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("review_consumed")
      .executeTakeFirstOrThrow();
    expect(budget.review_consumed).toBe(4);
  });

  test("the cron queues a review for a decided request with unanswered comments and no active job, but not for one still collecting evidence", async () => {
    const { ctx, id } = await approvedLinglong(keeps);
    const pendingId = await ctx.submit("ss28889", {
      variantDescription: "国语配音",
      setDefaultVariant: false,
    });
    // Comments without a job of their own (e.g. written while a session ran).
    const write = (changeRequestId: string) =>
      ctx.testDb.writeDb
        .insertInto("change_request_comments")
        .values({
          change_request_id: changeRequestId,
          author_user_id: EXPLORATION_AGENT_USER_ID,
          content: "请再核实",
          created_at: BEFORE_T0,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const unanswered = await write(id);
    await write(pendingId);
    await ctx.testDb.writeDb
      .updateTable("background_jobs")
      .set({ status: "completed" })
      .where("job_type", "=", "review_agent")
      .execute();

    expect(await enqueuePendingReviews(ctx.testDb.writeDb, { now: T0 })).toBe(1);
    expect(await enqueuePendingReviews(ctx.testDb.writeDb, { now: T0 })).toBe(0);
    await ctx.tick();

    expect(await replyTo(ctx, id, unanswered.id)).toEqual([
      expect.objectContaining({ content: expect.stringContaining("维持通过") }),
    ]);
  });

  test.each(["complete", "partial", "shared"])(
    "rechecks the live finale and shared collection before handing over a %s season correction",
    async (scenario) => {
      const correctsToNonLinear: ScriptedModel = (request) => {
        const turn = turnOf(request);
        if (turn === 0) {
          return reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss77777" }],
            ["get_catalog_season", { season: 8 }],
          ]);
        }
        return reply(turn, [
          [
            "revoke_with_correction",
            {
              opinion: "这是整季综艺合集，与 TMDB 分集口径不同，应按整季不拆集关联",
              season: 8,
              segments: [
                {
                  season: 8,
                  episodeStart: 1,
                  episodeEnd: scenario === "shared" ? 20 : null,
                  targetEpisodeStart: 1,
                  nonLinear: true,
                },
              ],
              reasons: [],
              reply: "核实后已撤下原分段映射，改为整季不按集对应并重开探索。",
            },
          ],
        ]);
      };
      const ctx = track(await setup(byComments(approvesSeason6, correctsToNonLinear)));
      const media = await createWifeMedia(ctx);
      let updatedBroadcastLabels = false;
      const fetch = ctx.outbound.fetchExternal.bind(ctx.outbound);
      ctx.outbound.fetchExternal = async (request) => {
        const response = await fetch(request);
        if (request.namespace !== "tmdb" || !request.url.includes("/tv/70001")) return response;
        const body = JSON.parse(response.body);
        if (request.url.includes("/season/8")) {
          body.episodes = Array.from({ length: 20 }, (_, i) => ({
            episode_number: i + 1,
            name: updatedBroadcastLabels
              ? `第${Math.ceil((i + 1) / 2)}期${i % 2 ? "下" : "上"}`
              : `第${i + 1}期`,
            air_date: "2026-03-01",
          }));
        } else if (body.seasons) {
          body.seasons.find((s: { season_number: number }) => s.season_number === 8).episode_count =
            20;
        }
        return jsonResponse(request.url, body);
      };
      // The original catalog numbered 20 installments; the platform listed the first ten.
      const id = await ctx.submit("ss77777", {
        targetExternalKey: media.id,
        segments: wifeSegments(8, 10),
      });
      await ctx.drain();
      const approved = await ctx.changeRequest(id);
      expect(approved.status).toBe("approved");

      updatedBroadcastLabels = scenario !== "partial";
      if (scenario === "shared") {
        const other = await ctx.testDb.writeDb
          .insertInto("media")
          .values({ type: "tv", baseline: "tmdb", title: "另一部", seasons: "[]" })
          .returning("id")
          .executeTakeFirstOrThrow();
        const variant = await ctx.testDb.writeDb
          .insertInto("variants")
          .values({
            media_id: other.id,
            platform: "bilibili",
            description: "原声",
            is_default: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const assoc = await ctx.testDb.writeDb
          .insertInto("associations")
          .values({
            media_id: other.id,
            namespace: "bilibili",
            variant_id: variant.id,
            native_id: "ss77777",
            status: "confirmed",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await ctx.testDb.writeDb
          .insertInto("segments")
          .values({
            association_id: assoc.id,
            season: 1,
            episode_start: 1,
            episode_end: 5,
            target_episode_start: 11,
            baseline: "tmdb",
          })
          .execute();
      }
      const commentId = await comment(ctx, id, "明明整季都在这，不用拆集看");
      await ctx.drain();

      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe("rejected");
      if (scenario !== "complete") {
        expect(cr.evidence).toMatchObject({
          reviewAgent: {
            verdict: "revoke",
            fallback: expect.stringContaining(
              scenario === "partial"
                ? "season_finale_unverified"
                : "SHARED_COLLECTION_NON_LINEAR_SEGMENT",
            ),
          },
        });
        expect(await ctx.testDb.readDb.selectFrom("leads").select("id").execute()).toEqual([]);
        return;
      }
      expect(cr.decision_reason).toContain("整季（不按集对应）");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "revoke_with_correction",
        fallback: null,
        correction: {
          season: 8,
          segments: [
            {
              season: 8,
              episodeStart: 1,
              episodeEnd: null,
              targetEpisodeStart: 1,
              nonLinear: true,
            },
          ],
        },
      });
      expect(
        await ctx.testDb.readDb.selectFrom("leads").select(["season", "segments"]).execute(),
      ).toEqual([
        {
          season: 8,
          segments: [
            {
              season: 8,
              episodeStart: 1,
              episodeEnd: null,
              targetEpisodeStart: 1,
              nonLinear: true,
            },
          ],
        },
      ]);
      expect(await replyTo(ctx, id, commentId)).toEqual([
        expect.objectContaining({ content: expect.stringContaining("整季（不按集对应）") }),
      ]);
    },
  );
});

// 无悔追踪 (#226): Douban 2238727 is the 1996 series of 20 episodes; Bilibili ss23653 lists the same
// 20 episodes as a 1995 release. Douban has no episode list, so get_catalog_season answers with
// the season's count and year only.
const WUHUI_KEY = "douban:2238727";
const wuhuiSegments = (episodeEnd = 20): SegmentInput[] => [
  { season: 1, episodeStart: 1, episodeEnd, targetEpisodeStart: 1, baseline: "douban" },
];

function wuhuiStub(request: ExternalHttpRequest): ExternalHttpResponse {
  if (request.namespace === "douban" && new URL(request.url).pathname.endsWith("/2238727")) {
    return jsonResponse(request.url, {
      id: "2238727",
      title: "无悔追踪",
      original_title: "无悔追踪",
      year: "1996",
      type: "tv",
      is_tv: true,
      episodes_count: 20,
    });
  }
  if (request.namespace === "bilibili" && request.url.includes("season_id=23653")) {
    return jsonResponse(request.url, {
      code: 0,
      message: "success",
      result: {
        season_id: 23653,
        title: "无悔追踪",
        type: 5,
        ...premieredOn("1995-01-01 00:00:00"),
        episodes: Array.from({ length: 20 }, (_, i) => ({
          id: 600000 + i,
          title: String(i + 1),
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 2800000,
        })),
      },
    });
  }
  return httpStub(request);
}

describe("review agent: a baseline catalog that lists no episodes (#226)", () => {
  const handles: TestDbHandle[] = [];
  const track = <T extends { testDb: TestDbHandle }>(ctx: T) => {
    handles.push(ctx.testDb);
    return ctx;
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  type Call = [string, ModelToolCall["arguments"]];
  const fetchesThen =
    (queries: Call[], conclusion: (request: ModelInvocationRequest) => Call): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      return turn === 0 ? reply(turn, queries) : reply(turn, [conclusion(request)]);
    };
  const fetchesBoth: Call[] = [
    ["get_collection", { namespace: "bilibili", id: "ss23653" }],
    ["get_catalog_season", { season: 1 }],
  ];
  const explained = (request: ModelInvocationRequest) =>
    conflictCodes(request).map((code) => ({
      code,
      reason: "1995 是平台的上架年份，豆瓣记作 1996 年首播；20 集、主演都一致",
    }));
  const approves = (request: ModelInvocationRequest): Call => [
    "approve",
    { reasons: explained(request) },
  ];

  const run = async (model: ScriptedModel, segments = wuhuiSegments()) => {
    const ctx = track(await setup(model, {}, createDefaultAdapterRegistry(), {}, wuhuiStub));
    const id = await ctx.submit("ss23653", { targetExternalKey: WUHUI_KEY, segments });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("无悔追踪: the season the catalog answered without episodes counts as fetched, so the approval holds", async () => {
    const { ctx, cr } = await run(fetchesThen(fetchesBoth, approves));

    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("year_mismatch");
    const replies = ctx.outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
    expect(JSON.parse(replies[1]!.content)).toEqual({
      season: 1,
      episodeCount: 20,
      airYear: 1996,
      live: false,
      episodesUnavailable: true,
    });
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  test("approving without get_catalog_season still does not count", async () => {
    const { cr } = await run(fetchesThen(fetchesBoth.slice(0, 1), approves));
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { concluded: "approve", fallback: "season_not_fetched: 1" } },
    });
  });

  test("segments past the season's end still cannot be approved", async () => {
    const { ctx, cr } = await run(fetchesThen(fetchesBoth, approves), wuhuiSegments(22));
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("segment_episode_out_of_range");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          concluded: "approve",
          fallback: expect.stringContaining("non_overridable_conflict"),
        },
      },
    });
  });

  test("a model that rejects keeps the request rejected", async () => {
    const { cr } = await run(
      fetchesThen(fetchesBoth, () => ["reject", { opinion: "不是同一部作品" }]),
    );
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { verdict: "reject", concluded: "reject" } },
    });
  });

  test("a correction is checked on the season the catalog answered without episodes", async () => {
    // Submitted one position off; the correction maps all 20 episodes from position 1.
    const { cr } = await run(
      fetchesThen(fetchesBoth, (request) => [
        "reject_with_correction",
        {
          opinion: "平台第 1 个位置就是第 1 集",
          season: 1,
          segments: [{ season: 1, episodeStart: 1, episodeEnd: 20, targetEpisodeStart: 1 }],
          reasons: explained(request),
        },
      ]),
      [{ season: 1, episodeStart: 1, episodeEnd: 19, targetEpisodeStart: 2, baseline: "douban" }],
    );
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
    });
  });
});

// 乐队的夏天 第二季 (#259): Douban 34660591 counts 15 期 and lists no episodes; ss900259 lists them
// all, the last one the 总决赛, with an extra cut in between that counts for nothing.
const BAND_KEY = "douban:34660591";
const bandWholeSeason: SegmentInput[] = [
  {
    season: 1,
    episodeStart: 1,
    episodeEnd: null,
    targetEpisodeStart: 1,
    baseline: "douban",
    nonLinear: true,
  },
];

function bandStub(installments: number) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    if (request.namespace === "douban" && new URL(request.url).pathname.endsWith("/34660591")) {
      return jsonResponse(request.url, {
        id: "34660591",
        title: "乐队的夏天 第二季",
        original_title: "乐队的夏天 第二季",
        year: "2020",
        type: "tv",
        is_tv: true,
        episodes_count: 15,
      });
    }
    if (request.namespace === "bilibili" && request.url.includes("season_id=900259")) {
      const premiere = Date.parse("2020-07-25T12:00:00Z") / 1000;
      const episodes = Array.from({ length: installments }, (_, i) => [
        { title: `第${i + 1}期`, long_title: i === 14 ? "总决赛HOT5乐队诞生" : "乐队改编赛" },
        ...(i === 2 ? [{ title: `第${i + 1}期加更`, long_title: "乐队后台故事" }] : []),
      ])
        .flat()
        .map((ep, i) => ({
          ...ep,
          id: 900000 + i,
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 5400000,
          pub_time: premiere + i * 7 * 86400,
        }));
      return jsonResponse(request.url, {
        code: 0,
        message: "success",
        result: {
          season_id: 900259,
          title: "乐队的夏天 第二季",
          type: 7,
          ...premieredOn("2020-07-25 20:00:00"),
          episodes,
        },
      });
    }
    return httpStub(request);
  };
}

// 新大头儿子和小头爸爸 (tmdb:tv:88954): TMDB names season 10 「带你看中国」. Bilibili ss124948 is that
// season, 40 entries of 781 seconds; ss124949 stands for a guide to it. Here TMDB lists all 40
// episodes; on 2026-12-30 it listed one, which leaves season_finale_unverified to block (#621).
const BIG_HEAD_KEY = "tmdb:tv:88954";
function bigHeadStub(seasonName: string) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const { url } = request;
    if (request.namespace === "tmdb" && url.includes("/tv/88954/season/10")) {
      return jsonResponse(url, {
        episodes: Array.from({ length: 40 }, (_, i) => ({
          episode_number: i + 1,
          name: `第 ${i + 1} 集`,
          air_date: "2024-12-20",
          runtime: 13,
        })),
      });
    }
    if (request.namespace === "tmdb" && /\/tv\/88954\?/.test(url)) {
      return jsonResponse(url, {
        id: 88954,
        name: "新大头儿子和小头爸爸",
        original_name: "新大头儿子和小头爸爸",
        first_air_date: "2013-08-23",
        seasons: [
          { season_number: 1, name: "第 1 季", episode_count: 52, air_date: "2013-08-23" },
          {
            season_number: 10,
            name: seasonName,
            episode_count: 40,
            air_date: "2024-12-20",
          },
        ],
        external_ids: {},
      });
    }
    const id = Number(url.match(/season_id=(\d+)/)?.[1] ?? 0);
    if (request.namespace === "bilibili" && (id === 124948 || id === 124949)) {
      const title =
        id === 124948 ? "新大头儿子和小头爸爸 带你看中国 第1季" : "带你看《新大头儿子和小头爸爸》";
      return jsonResponse(url, {
        code: 0,
        message: "success",
        result: {
          season_id: id,
          title,
          type: 4,
          ...premieredOn("2024-12-20 10:00:00"),
          episodes: Array.from({ length: 40 }, (_, i) => ({
            id: id * 100 + i,
            title: String(i + 1),
            long_title: `${title} ${String(i + 1).padStart(2, "0")}`,
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: 781_000,
          })),
        },
      });
    }
    return httpStub(request);
  };
}

describe("review agent: 新大头儿子和小头爸爸——带你看中国, a season named with a marker (#621)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const run = async (nativeId: string, seasonName: string) => {
    const approves: ScriptedModel = (request) => {
      const turn = turnOf(request);
      return turn === 0
        ? reply(turn, [
            ["get_collection", { namespace: "bilibili", id: nativeId }],
            ["get_catalog_season", { season: 10 }],
          ])
        : reply(turn, [
            [
              "approve",
              {
                reasons: conflictCodes(request).map((code) => ({
                  code,
                  reason: "TMDB 第 10 季名为「带你看中国」，合集 40 集正片与该季一致",
                })),
              },
            ],
          ]);
    };
    const ctx = await setup(
      approves,
      {},
      createDefaultAdapterRegistry(),
      {},
      bigHeadStub(seasonName),
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit(nativeId, {
      targetExternalKey: BIG_HEAD_KEY,
      segments: [
        { season: 10, episodeStart: 1, episodeEnd: 40, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test.each([{ recorded: true }, { recorded: false }])(
    "its page is approved, and the rules re-check keeps it (season names recorded: $recorded)",
    async ({ recorded }) => {
      const { ctx, cr } = await run("ss124948", "带你看中国");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({ fallback: null });
      expect(cr.status).toBe("approved");
      expect((cr.evidence as Record<string, any>).catalog.seasonNames).toMatchObject({
        10: "带你看中国",
      });

      const db = ctx.testDb.writeDb;
      if (!recorded) {
        // An approval stored before the evidence kept season names: the re-check fetches them.
        const { seasonNames: _names, ...catalog } = (cr.evidence as Record<string, any>).catalog;
        await db
          .updateTable("change_requests")
          .set({ evidence: JSON.stringify({ ...(cr.evidence as object), catalog }) })
          .where("id", "=", cr.id)
          .execute();
      }
      const association = await db
        .selectFrom("associations")
        .select("id")
        .where("native_id", "=", "ss124948")
        .executeTakeFirstOrThrow();
      const { job } = await enqueueJob(db, {
        jobType: "review_rules_recheck",
        payload: { associationId: association.id },
        dedupeKey: `test:${association.id}`,
        runAfter: T0,
      });
      await ctx.drain();
      expect((await getJobById(db, job.id))!.result).toMatchObject({ outcome: "still_valid" });
    },
  );

  test.each([
    { name: "a guide to the show", nativeId: "ss124949", seasonName: "带你看中国" },
    { name: "a season named by its number", nativeId: "ss124948", seasonName: "第 10 季" },
  ])("$name is still refused by code", async ({ nativeId, seasonName }) => {
    const { cr } = await run(nativeId, seasonName);
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          concluded: "approve",
          fallback: expect.stringContaining("derivative_work_title"),
        },
      },
    });
  });
});

describe("review agent: a whole season on a catalog that lists no episodes (#259)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const fetchesThenApproves: ScriptedModel = (request) => {
    const turn = turnOf(request);
    return turn === 0
      ? reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss900259" }],
          ["get_catalog_season", { season: 1 }],
        ])
      : reply(turn, [
          [
            "approve",
            {
              reasons: conflictCodes(request).map((code) => ({
                code,
                reason: "豆瓣没有分集；合集第 1–15 期齐全，末期是第15期总决赛，与豆瓣 15 期一致",
              })),
            },
          ],
        ]);
  };

  const run = async (installments: number) => {
    const ctx = await setup(
      fetchesThenApproves,
      {},
      createDefaultAdapterRegistry(),
      {},
      bandStub(installments),
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit("ss900259", {
      targetExternalKey: BAND_KEY,
      segments: bandWholeSeason,
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("a collection through the season's last 期 is approved", async () => {
    const { ctx, cr } = await run(15);
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("season_finale_unverified");
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  test("a collection that stops partway through the season is still rejected", async () => {
    const { cr } = await run(10);
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: { reviewAgent: { concluded: "approve", fallback: "season_finale_unverified" } },
    });
  });
});

// 徒手攀岩 (#227): TMDB movie 515042 (Free Solo, 2018). Bilibili files it under 纪录片 (type 3), as
// one 100-minute entry, so its type reads tv; ss48253 is a three-part documentary series instead.
function freeSoloStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (request.namespace === "tmdb" && url.includes("/movie/515042")) {
    return jsonResponse(url, {
      id: 515042,
      title: "徒手攀岩",
      original_title: "Free Solo",
      release_date: "2018-08-31",
      external_ids: { imdb_id: "tt7775622" },
    });
  }
  const parts = url.includes("season_id=48252") ? 1 : url.includes("season_id=48253") ? 3 : 0;
  if (request.namespace === "bilibili" && parts > 0) {
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: parts === 1 ? 48252 : 48253,
        title: "徒手攀岩",
        type: 3,
        show_season_type: 3,
        ...premieredOn("2018-08-31 00:00:00"),
        episodes: Array.from({ length: parts }, (_, i) => ({
          id: 831099 + i,
          title: String(i + 1),
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: parts === 1 ? 6005000 : 3000000,
        })),
      },
    });
  }
  return httpStub(request);
}

describe("review agent: a film the platform files under a genre channel (#227)", () => {
  const handles: TestDbHandle[] = [];
  const track = <T extends { testDb: TestDbHandle }>(ctx: T) => {
    handles.push(ctx.testDb);
    return ctx;
  };

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const approvesTheFilm =
    (nativeId: string): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [["get_collection", { namespace: "bilibili", id: nativeId }]]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: conflictCodes(request).map((code) => ({
              code,
              reason: "纪录片频道只说明题材；唯一正片 6005 秒，就是 2018 年的整部电影",
            })),
          },
        ],
      ]);
    };

  const run = async (nativeId: string) => {
    const ctx = track(
      await setup(approvesTheFilm(nativeId), {}, createDefaultAdapterRegistry(), {}, freeSoloStub),
    );
    const id = await ctx.submit(nativeId, {
      targetExternalKey: "tmdb:movie:515042",
      segments: [],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("徒手攀岩: one feature-length entry in 纪录片 is a conflict the model may explain, so its approval holds", async () => {
    const { ctx, cr } = await run("ss48252");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toEqual(["media_type_genre_channel"]);
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  test("a documentary series of three episodes against the film stays a media_type_mismatch no approval overrides", async () => {
    const { ctx, cr } = await run("ss48253");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_mismatch");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          verdict: "reject",
          concluded: "approve",
          fallback: expect.stringContaining("non_overridable_conflict: media_type_mismatch"),
        },
      },
    });
  });
});

// 奥特胜利格斗 (#270): TMDB tv 214842 has one season of one 38-minute episode. Bilibili ss45178
// files it as a movie (type 2) with one 2293-second entry; ss45179 is a 110-minute film instead.
// `episodes` lengthens the season (every episode 38 minutes); `seasonDown` makes TMDB answer the
// season page with a 404 while it returns true; `entries` is how many entries Bilibili lists.
function victoryFightStub({
  episodes = 1,
  seasonDown = () => false,
  entries = () => 1,
}: { episodes?: number; seasonDown?: () => boolean; entries?: () => number } = {}) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const url = request.url;
    if (request.namespace === "tmdb" && url.includes("/tv/214842/season/1")) {
      if (seasonDown()) return jsonResponse(url, { status_code: 34 }, 404);
      return jsonResponse(url, {
        episodes: Array.from({ length: episodes }, (_, i) => ({
          episode_number: i + 1,
          name: episodes === 1 ? "完整版" : `第${i + 1}话`,
          air_date: "2015-03-31",
          runtime: 38,
        })),
      });
    }
    if (request.namespace === "tmdb" && url.includes("/tv/214842")) {
      return jsonResponse(url, {
        id: 214842,
        name: "奥特胜利格斗",
        original_name: "ウルトラファイトビクトリー",
        first_air_date: "2015-03-31",
        seasons: [{ season_number: 1, episode_count: episodes, air_date: "2015-03-31" }],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    const film = url.includes("season_id=45179");
    if (request.namespace === "bilibili" && (film || url.includes("season_id=45178"))) {
      return jsonResponse(url, {
        code: 0,
        message: "success",
        result: {
          season_id: film ? 45179 : 45178,
          title: "奥特格斗 维克特利",
          type: 2,
          ...premieredOn("2015-03-31 00:00:00"),
          episodes: Array.from({ length: entries() }, (_, i) => ({
            id: (film ? 845179 : 845178) * 10 + i,
            title: entries() === 1 ? "全片" : String(i + 1),
            long_title: "",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: film ? 6600000 : 2293000,
          })),
        },
      });
    }
    return httpStub(request);
  };
}

describe("review agent: one episode the platform files as a movie (#270)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const approvesTheEpisode =
    (nativeId: string, onCall: () => void = () => {}): ScriptedModel =>
    (request) => {
      onCall();
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: nativeId }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: conflictCodes(request).map((code) => ({
              code,
              reason:
                "平台把单集作品放在电影频道；唯一正片 2293 秒，就是 TMDB 第 1 季唯一一集（38 分钟）",
            })),
          },
        ],
      ]);
    };

  const run = async (
    nativeId: string,
    {
      episodes = 1,
      episode = 1,
      seasonDownUntilReview = false,
      entries = () => 1,
      onComments,
    }: {
      episodes?: number;
      episode?: number;
      seasonDownUntilReview?: boolean;
      entries?: () => number;
      /** How the agent answers comments on the approved request. */
      onComments?: ScriptedModel;
    } = {},
  ) => {
    let reviewing = false;
    const approves = approvesTheEpisode(nativeId, () => {
      reviewing = true;
    });
    const ctx = await setup(
      onComments ? byComments(approves, onComments) : approves,
      {},
      createDefaultAdapterRegistry(),
      {},
      victoryFightStub({
        episodes,
        seasonDown: () => seasonDownUntilReview && !reviewing,
        entries,
      }),
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit(nativeId, {
      targetExternalKey: "tmdb:tv:214842",
      segments: [
        {
          season: 1,
          episodeStart: episode,
          episodeEnd: episode,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        },
      ],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  /** Runs an invalidation recheck of the request's association; returns its job and association. */
  const recheck = async (ctx: Awaited<ReturnType<typeof run>>["ctx"], nativeId: string) => {
    const db = ctx.testDb.writeDb;
    const association = await db
      .selectFrom("associations")
      .select("id")
      .where("namespace", "=", "bilibili")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    const { job } = await enqueueJob(db, {
      jobType: "invalidation_recheck",
      payload: { associationId: association.id },
      dedupeKey: `invalidation_recheck:${association.id}`,
      runAfter: T0,
    });
    await ctx.drain();
    return {
      job: (await getJobById(db, job.id))!,
      association: await db
        .selectFrom("associations")
        .select(["status", "needs_review"])
        .where("id", "=", association.id)
        .executeTakeFirstOrThrow(),
    };
  };

  test("奥特胜利格斗: one entry of the episode's length is a conflict the model may explain, so its approval holds", async () => {
    const { ctx, cr } = await run("ss45178");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_single_episode");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).not.toContain("media_type_mismatch");
    expect(cr.status).toBe("approved");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
    });
  });

  test("a film far longer than the episode stays a media_type_mismatch no approval overrides", async () => {
    // The season has one episode, so only its fetched runtime tells the film apart.
    const { ctx, cr } = await run("ss45179");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_mismatch");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          verdict: "reject",
          concluded: "approve",
          fallback: expect.stringContaining("non_overridable_conflict: media_type_mismatch"),
        },
      },
    });
  });

  test("a film the gate let through on the episode count is rejected once the review fetches the runtime", async () => {
    // TMDB's season page is down during the evidence check: the one-episode season stands in for
    // the runtime. The review session then reads 38 minutes against 6600 seconds.
    const { ctx, cr } = await run("ss45179", { seasonDownUntilReview: true });
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_single_episode");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          verdict: "reject",
          concluded: "approve",
          fallback: "non_overridable_conflict: media_type_mismatch",
        },
      },
    });
  });

  test.each([
    { name: "the only episode of a one-episode season", episodes: 1, episode: 1 },
    { name: "one episode of a twelve-episode season", episodes: 12, episode: 5 },
  ])(
    "an invalidation recheck keeps the reviewed exception of $name while the collection is unchanged",
    async ({ episodes, episode }) => {
      const { ctx, cr } = await run("ss45178", { episodes, episode });
      expect(cr.status).toBe("approved");
      const { job, association } = await recheck(ctx, "ss45178");
      expect(job.result).toMatchObject({ outcome: "still_valid" });
      expect(association).toEqual({ status: "confirmed", needs_review: false });
    },
  );

  test("a later keep verdict on a comment leaves the approval's reviewed exception to the recheck", async () => {
    const keeps: ScriptedModel = (request) =>
      reply(turnOf(request), [["keep", { opinion: "对应没问题", reply: "核实过，维持" }]]);
    const { ctx, cr } = await run("ss45178", { onComments: keeps });
    expect(cr.status).toBe("approved");
    await comment(ctx, cr.id, "这是电影还是单集？请再核实");
    await ctx.drain();
    const kept = (await ctx.changeRequest(cr.id)).evidence as Record<string, any>;
    expect(kept.reviewAgent).toMatchObject({ verdict: "keep", reasons: [] });
    expect(kept.approvedReview).toMatchObject({ verdict: "approve" });
    const { job, association } = await recheck(ctx, "ss45178");
    expect(job.result).toMatchObject({ outcome: "still_valid" });
    expect(association).toEqual({ status: "confirmed", needs_review: false });
  });

  test("an invalidation recheck flags the association once the collection no longer holds one entry", async () => {
    let entries = 1;
    const { ctx, cr } = await run("ss45178", { entries: () => entries });
    expect(cr.status).toBe("approved");
    entries = 3;
    const { job, association } = await recheck(ctx, "ss45178");
    expect(job.result).toMatchObject({ outcome: "content_mismatch" });
    expect((job.result as { conflicts: string[] }).conflicts).toContain("media_type_mismatch");
    expect(association.needs_review).toBe(true);
  });
});

// 我们的父辈 (#304): TMDB tv 46849 has one season of three episodes (94 / 90 / 96 minutes).
// Bilibili ss28839 files it as a movie (type 2) of three entries of about 90 minutes; ss28840 is
// three 110-minute films instead. 罪恶之家: TMDB movie 359305 (An Inspector Calls, 2015) runs 88
// minutes; Bilibili ss45028 files it as 电视剧 (type 5), one 5175-second entry; ss45029 is a
// 10-episode series of the same name.
function filedAsOtherTypeStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (request.namespace === "tmdb" && url.includes("/tv/46849/season/1")) {
    return jsonResponse(url, {
      episodes: [94, 90, 96].map((runtime, i) => ({
        episode_number: i + 1,
        name: ["一个不同的时代", "一场不同的战争", "一个面目全非的国家"][i],
        air_date: "2013-03-17",
        runtime,
      })),
    });
  }
  if (request.namespace === "tmdb" && url.includes("/tv/46849")) {
    return jsonResponse(url, {
      id: 46849,
      name: "我们的父辈",
      original_name: "Unsere Mütter, unsere Väter",
      first_air_date: "2013-03-17",
      seasons: [{ season_number: 1, episode_count: 3, air_date: "2013-03-17" }],
      external_ids: { imdb_id: null, tvdb_id: null },
    });
  }
  if (request.namespace === "tmdb" && url.includes("/movie/359305")) {
    return jsonResponse(url, {
      id: 359305,
      title: "罪恶之家",
      original_title: "An Inspector Calls",
      release_date: "2015-09-13",
      runtime: 88,
      external_ids: { imdb_id: null },
    });
  }
  const seasonId = Number(url.match(/season_id=(\d+)/)?.[1] ?? 0);
  if (request.namespace === "bilibili" && (seasonId === 28839 || seasonId === 28840)) {
    const minutes = seasonId === 28839 ? [90.6, 88.5, 94.5] : [110, 110, 110];
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: seasonId,
        title: "我们的父辈",
        type: 2,
        ...premieredOn("2013-03-17 00:00:00"),
        episodes: minutes.map((m, i) => ({
          id: seasonId * 10 + i,
          title: String(i + 1),
          long_title: ["一个不同的时代", "一场不同的战争", "一个面目全非的国家"][i],
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: Math.round(m * 60_000),
        })),
      },
    });
  }
  if (request.namespace === "bilibili" && (seasonId === 45028 || seasonId === 45029)) {
    const series = seasonId === 45029;
    return jsonResponse(url, {
      code: 0,
      message: "success",
      result: {
        season_id: seasonId,
        title: "检察官来访",
        type: 5,
        ...premieredOn("2015-09-13 00:00:00"),
        episodes: Array.from({ length: series ? 10 : 1 }, (_, i) => ({
          id: seasonId * 10 + i,
          title: String(i + 1),
          long_title: "",
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: series ? 45 * 60_000 : 5_175_000,
        })),
      },
    });
  }
  return httpStub(request);
}

describe("review agent: a work the platform files under the other media type (#304)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const approves =
    (nativeId: string, tv: boolean): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return tv
          ? reply(turn, [
              ["get_collection", { namespace: "bilibili", id: nativeId }],
              ["get_catalog_season", { season: 1 }],
            ])
          : reply(turn, [["get_collection", { namespace: "bilibili", id: nativeId }]]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: conflictCodes(request).map((code) => ({
              code,
              reason: "平台的类型标反了；各条正片的标题和时长与目录逐一对应，是同一部作品",
            })),
          },
        ],
      ]);
    };

  const run = async (nativeId: string, tv: boolean) => {
    const ctx = await setup(
      approves(nativeId, tv),
      {},
      createDefaultAdapterRegistry(),
      {},
      filedAsOtherTypeStub,
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit(
      nativeId,
      tv
        ? {
            targetExternalKey: "tmdb:tv:46849",
            segments: [
              {
                season: 1,
                episodeStart: 1,
                episodeEnd: 3,
                targetEpisodeStart: 1,
                baseline: "tmdb",
              },
            ],
          }
        : { targetExternalKey: "tmdb:movie:359305", segments: [] },
    );
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  const recheck = async (ctx: Awaited<ReturnType<typeof run>>["ctx"], nativeId: string) => {
    const db = ctx.testDb.writeDb;
    const association = await db
      .selectFrom("associations")
      .select("id")
      .where("namespace", "=", "bilibili")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    const { job } = await enqueueJob(db, {
      jobType: "invalidation_recheck",
      payload: { associationId: association.id },
      dedupeKey: `invalidation_recheck:${association.id}`,
      runAfter: T0,
    });
    await ctx.drain();
    return {
      job: (await getJobById(db, job.id))!,
      association: await db
        .selectFrom("associations")
        .select(["status", "needs_review"])
        .where("id", "=", association.id)
        .executeTakeFirstOrThrow(),
    };
  };

  test.each([
    { name: "我们的父辈: a miniseries filed as three films", nativeId: "ss28839", tv: true },
    { name: "罪恶之家: a TV film filed as 电视剧", nativeId: "ss45028", tv: false },
  ])(
    "$name is a conflict the model may explain, and its approval holds on a recheck",
    async ({ nativeId, tv }) => {
      const { ctx, cr } = await run(nativeId, tv);
      const codes = conflictCodes(ctx.outbound.modelRequests[0]!);
      expect(codes).toContain("media_type_platform_category");
      expect(codes).not.toContain("media_type_mismatch");
      expect(cr.status).toBe("approved");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "approve",
        fallback: null,
      });
      const { job, association } = await recheck(ctx, nativeId);
      expect(job.result).toMatchObject({ outcome: "still_valid" });
      expect(association).toEqual({ status: "confirmed", needs_review: false });
    },
  );

  test.each([
    { name: "three films far longer than the episodes", nativeId: "ss28840", tv: true },
    { name: "a series of the film's name", nativeId: "ss45029", tv: false },
  ])("$name stays a media_type_mismatch no approval overrides", async ({ nativeId, tv }) => {
    const { ctx, cr } = await run(nativeId, tv);
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_mismatch");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          verdict: "reject",
          concluded: "approve",
          fallback: expect.stringContaining("non_overridable_conflict: media_type_mismatch"),
        },
      },
    });
  });
});

// 中国节气——谷雨奇遇记 (#328): 豆瓣 35876414 is a 17-minute short film (durations ["17分钟"]).
// Bilibili ss41646 files it as 电视剧 (type 5), one 1001-second entry; ss41647 is one 45-minute
// entry of the same name instead. 豆瓣 35876415 stands for the same film listing an IMDb ID, which
// makes IMDb the media's baseline while the evidence comes from 豆瓣.
function grainRainStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const subject = new URL(request.url).pathname.match(/\/(3587641[45])$/)?.[1];
  if (request.namespace === "douban" && subject) {
    return jsonResponse(request.url, {
      id: subject,
      title: "中国节气——谷雨奇遇记",
      original_title: "中国节气——谷雨奇遇记",
      year: "2022",
      pubdate: ["2022-04-20(中国大陆)"],
      type: "movie",
      subtype: "movie",
      is_tv: false,
      durations: ["17分钟"],
      ...(subject === "35876415" ? { imdb: "tt20000415" } : {}),
    });
  }
  const seasonId = Number(request.url.match(/season_id=(\d+)/)?.[1] ?? 0);
  if (request.namespace === "bilibili" && (seasonId === 41646 || seasonId === 41647)) {
    return jsonResponse(request.url, {
      code: 0,
      message: "success",
      result: {
        season_id: seasonId,
        title: "中国节气——谷雨奇遇记",
        type: 5,
        ...premieredOn("2022-04-20 00:00:00"),
        episodes: [
          {
            id: seasonId * 10,
            title: "全程回顾",
            long_title: "邂逅春天最后一场奇遇",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: seasonId === 41646 ? 1_001_000 : 45 * 60_000,
          },
        ],
      },
    });
  }
  return httpStub(request);
}

describe("review agent: a 豆瓣 film the platform files as 电视剧 (#328)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const approves =
    (nativeId: string): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [["get_collection", { namespace: "bilibili", id: nativeId }]]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: conflictCodes(request).map((code) => ({
              code,
              reason:
                "目录电影与合集同为2022年《谷雨奇遇记》；合集只有一条完整影片条目，对应整部电影",
            })),
          },
        ],
      ]);
    };

  const run = async (nativeId: string, doubanId = "35876414") => {
    const ctx = await setup(
      approves(nativeId),
      {},
      createDefaultAdapterRegistry(),
      {},
      grainRainStub,
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit(nativeId, {
      targetExternalKey: `douban:${doubanId}`,
      segments: [],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test.each([
    { name: "谷雨奇遇记", doubanId: "35876414", baseline: "douban" },
    { name: "谷雨奇遇记 with an IMDb ID", doubanId: "35876415", baseline: "imdb" },
  ])(
    "$name: the 豆瓣 runtime makes it a conflict the model may explain, and the approval holds on a recheck",
    async ({ doubanId, baseline }) => {
      const { ctx, cr } = await run("ss41646", doubanId);
      const codes = conflictCodes(ctx.outbound.modelRequests[0]!);
      expect(codes).toContain("media_type_platform_category");
      expect(codes).not.toContain("media_type_mismatch");
      expect((cr.evidence as Record<string, any>).catalog).toMatchObject({ runtimeMinutes: 17 });
      expect(cr.status).toBe("approved");
      expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
        verdict: "approve",
        fallback: null,
      });

      const db = ctx.testDb.writeDb;
      const association = await db
        .selectFrom("associations")
        .select("id")
        .where("namespace", "=", "bilibili")
        .where("native_id", "=", "ss41646")
        .executeTakeFirstOrThrow();
      const { job } = await enqueueJob(db, {
        jobType: "invalidation_recheck",
        payload: { associationId: association.id },
        dedupeKey: `invalidation_recheck:${association.id}`,
        runAfter: T0,
      });
      const media = await db
        .selectFrom("media")
        .select("baseline")
        .where("id", "=", cr.media_id!)
        .executeTakeFirstOrThrow();
      expect(media.baseline).toBe(baseline);
      await ctx.drain();
      expect((await getJobById(db, job.id))!.result).toMatchObject({ outcome: "still_valid" });
    },
  );

  test("a 45-minute entry against the 17-minute film stays a media_type_mismatch", async () => {
    const { ctx, cr } = await run("ss41647");
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("media_type_mismatch");
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          concluded: "approve",
          fallback: expect.stringContaining("non_overridable_conflict: media_type_mismatch"),
        },
      },
    });
  });
});

// 时代医者2026 (#329): 豆瓣 39083174 is a documentary still airing, its episode count not recorded
// (0); Bilibili ss358262 holds the 5 installments aired so far, about 30 minutes each. 豆瓣 39083175
// stands for the 2025 work of the same name.
function doctorsStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const subject = new URL(request.url).pathname.match(/\/(3908317[45])$/)?.[1];
  if (request.namespace === "douban" && subject) {
    const year = subject === "39083174" ? "2026" : "2025";
    return jsonResponse(request.url, {
      id: subject,
      title: "时代医者",
      original_title: "时代医者",
      year,
      pubdate: [`${year}-11-06(中国大陆)`],
      type: "tv",
      subtype: "tv",
      is_tv: true,
      episodes_count: 0,
      durations: ["30分钟"],
    });
  }
  if (request.namespace === "bilibili" && request.url.includes("season_id=358262")) {
    const premiere = Date.parse("2026-11-06T12:00:00Z") / 1000;
    return jsonResponse(request.url, {
      code: 0,
      message: "success",
      result: {
        season_id: 358262,
        title: "时代医者",
        type: 3,
        ...premieredOn("2026-11-06 20:00:00"),
        episodes: Array.from({ length: 5 }, (_, i) => ({
          id: 3582620 + i,
          title: String(i + 1),
          long_title: `第${i + 1}集`,
          badge: "",
          badge_type: 0,
          section_type: 0,
          duration: 1_800_000,
          pub_time: premiere + i * 7 * 86400,
        })),
      },
    });
  }
  return httpStub(request);
}

describe("review agent: a correction on a 豆瓣 season of unknown episode count (#329)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  // The model explains every conflict but a year: a different work's year is not the platform's label.
  const corrects =
    (episodeEnd: number | null): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "bilibili", id: "ss358262" }],
          ["get_catalog_season", { season: 1 }],
        ]);
      }
      return reply(turn, [
        [
          "reject_with_correction",
          {
            opinion: "目录第1季的集数缺失；按已核实的5条正片限定为已播的集",
            season: 1,
            segments: [{ season: 1, episodeStart: 1, episodeEnd, targetEpisodeStart: 1 }],
            reasons: conflictCodes(request)
              .filter((code) => !code.includes("year"))
              .map((code) => ({ code, reason: "目录集数缺失，不妨碍按已核实的正片限定映射" })),
          },
        ],
      ]);
    };

  const run = async (model: ScriptedModel, doubanId = "39083174") => {
    const ctx = await setup(model, {}, createDefaultAdapterRegistry(), {}, doctorsStub);
    handles.push(ctx.testDb);
    const id = await ctx.submit("ss358262", {
      targetExternalKey: `douban:${doubanId}`,
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("时代医者2026: the open segment needs the count, but its correction to the 5 aired installments passes", async () => {
    const { ctx, cr } = await run(corrects(5));
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain(
      "segment_season_episode_count_missing",
    );
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
    });
  });

  test("a correction past the platform's entries is still rejected by its positions", async () => {
    const { cr } = await run(corrects(8));
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      // Its count is not waived: positions past the entries leave it blocking.
      fallback: "correction_failed_step2: segment_season_episode_count_missing",
    });
  });

  test("a correction that keeps the end open still needs the season's count", async () => {
    const { cr } = await run(corrects(null));
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step2: /),
    });
  });

  test("the 2025 work of the same name is still rejected by Step 1", async () => {
    const { cr } = await run(corrects(5), "39083175");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step1: /),
    });
  });
});

// A correction that keeps the submitted season over a conflict the collection's own label already
// raised (#384). 奇迹少女 (TMDB tv 65334, Miraculous) aired season n in MIRACULOUS_SEASON_YEARS[n - 1];
// 宝可梦 (TMDB tv 60572) aired season 1 in 1997 and season 2 in 1999. Platforms date a season's
// collection by the whole run's premiere or by an upload year, so it lands on another season: 优酷
// 奇迹少女 第五季 says 2025 (season 6), Bilibili ss5761 says 1997 (season 1). 腾讯视频 states no
// media type at all.
const MIRACULOUS_SEASON_YEARS = [2015, 2016, 2019, 2021, 2022, 2025];
const POKEMON_SEASONS = [
  { season: 1, count: 82, year: 1997 },
  { season: 2, count: 36, year: 1999 },
  { season: 3, count: 41, year: 2000 },
];

function miraculousAndPokemonStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (request.namespace === "tmdb") {
    const miraculous = url.match(/\/tv\/65334(?:\/season\/(\d+))?/);
    if (miraculous?.[1]) {
      const season = Number(miraculous[1]);
      return jsonResponse(url, {
        episodes: Array.from({ length: 26 }, (_, i) => ({
          episode_number: i + 1,
          name: season === 5 ? (["坚韧", "关爱", "重逢", "幻象"][i - 4] ?? `第${i + 1}集`) : "",
          air_date: `${MIRACULOUS_SEASON_YEARS[season - 1]}-11-01`,
          runtime: 22,
        })),
      });
    }
    if (miraculous) {
      return jsonResponse(url, {
        id: 65334,
        name: "奇迹少女",
        original_name: "Miraculous, les aventures de Ladybug et Chat Noir",
        first_air_date: "2015-10-19",
        seasons: MIRACULOUS_SEASON_YEARS.map((year, i) => ({
          season_number: i + 1,
          episode_count: 26,
          air_date: `${year}-11-01`,
        })),
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    const pokemon = url.match(/\/tv\/60572(?:\/season\/(\d+))?/);
    if (pokemon?.[1]) {
      const { count, year } = POKEMON_SEASONS[Number(pokemon[1]) - 1]!;
      return jsonResponse(url, {
        episodes: Array.from({ length: count }, (_, i) => ({
          episode_number: i + 1,
          name: "",
          air_date: `${year}-04-01`,
          runtime: 24,
        })),
      });
    }
    if (pokemon) {
      return jsonResponse(url, {
        id: 60572,
        name: "宝可梦",
        original_name: "ポケットモンスター",
        first_air_date: "1997-04-01",
        seasons: POKEMON_SEASONS.map(({ season, count, year }) => ({
          season_number: season,
          episode_count: count,
          air_date: `${year}-04-01`,
        })),
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
  }
  return httpStub(request);
}

/** The platform's collections as the adapters read them, offline. */
const MIRACULOUS_COLLECTIONS: Record<string, Omit<CollectionInfo, "featureEpisodes">> = {
  // 优酷 奇迹少女 第五季: 27 entries, the 27th the 环保特别篇 TMDB leaves out of season 5.
  fdfd7c1ae2424ad0a7ef: {
    namespace: "youku",
    canonicalId: "fdfd7c1ae2424ad0a7ef",
    title: "奇迹少女 第五季",
    year: 2025,
    mediaType: "tv",
    featureEpisodeCount: 27,
  },
  // 腾讯视频 奇迹少女第四季: 26 entries, no media type, dated by season 4's own year.
  mzc00200lq32slr: {
    namespace: "tencent",
    canonicalId: "mzc00200lq32slr",
    title: "奇迹少女第四季",
    year: 2021,
    mediaType: null,
    featureEpisodeCount: 26,
  },
};

/** 腾讯视频 or 优酷 with the collection read as the platform lists it, or with `info` changed. */
const miraculousRegistry = (info: Partial<CollectionInfo> = {}) =>
  createAdapterRegistry(
    [youkuAdapter, tencentAdapter].map((adapter) => ({
      ...adapter,
      async canonicalize(raw: string) {
        return raw;
      },
      async fetchCollection(id: string) {
        const collection = MIRACULOUS_COLLECTIONS[id]!;
        return {
          status: "found" as const,
          info: {
            ...collection,
            featureEpisodes: Array.from({ length: collection.featureEpisodeCount! }, (_, i) => ({
              index: i + 1,
              durationSeconds: 1350,
            })),
            ...info,
          },
        };
      },
    })),
  );

/** Bilibili ss5761 (宝可梦): 155 entries, 无印 then 橘子联盟 then 城都联盟, dated 1997. */
const pokemonRegistry = createAdapterRegistry([
  {
    ...bilibiliAdapter,
    async fetchCollection(id) {
      return {
        status: "found" as const,
        info: {
          namespace: "bilibili",
          canonicalId: id,
          title: "宝可梦",
          year: 1997,
          mediaType: "tv",
          featureEpisodeCount: 155,
          featureEpisodes: Array.from({ length: 155 }, (_, i) => ({
            index: i + 1,
            durationSeconds: 1440,
          })),
        },
      };
    },
  },
]);

type CorrectionSegment = {
  season: number;
  episodeStart: number;
  episodeEnd: number | null;
  targetEpisodeStart: number;
};

/** Platform position → catalog episode, as runs of consecutive pairs. */
const runs = (season: number, pairs: Array<[number, number, number?]>): CorrectionSegment[] =>
  pairs.map(([position, episode, length = 1]) => ({
    season,
    episodeStart: episode,
    episodeEnd: episode + length - 1,
    targetEpisodeStart: position,
  }));

// 奇迹少女 S5 on 爱奇艺 / 优酷 / 芒果TV: 1–4→1–4, 5→8, 6–8→5–7, 9–26→9–26.
const MIRACULOUS_S5_CORRECTION = runs(5, [
  [1, 1, 4],
  [5, 8],
  [6, 5, 3],
  [9, 9, 18],
]);
// 奇迹少女 S4 on 腾讯视频 (episode order of 优酷 S4, which names its entries).
const MIRACULOUS_S4_CORRECTION = runs(4, [
  [1, 1, 4],
  [5, 21],
  [6, 5, 3],
  [9, 20],
  [10, 13],
  [11, 8, 4],
  [15, 17],
  [16, 15],
  [17, 12],
  [18, 14],
  [19, 16],
  [20, 24],
  [21, 18, 2],
  [23, 22, 2],
  [25, 25, 2],
]);
// 宝可梦 S2 on Bilibili ss5761: 81–89→1–9, 90–97→11–18, 98–114→20–36 (E10 and E19 missing).
const POKEMON_S2_CORRECTION = runs(2, [
  [81, 1, 9],
  [90, 11, 8],
  [98, 20, 17],
]);

describe("review agent: a correction keeps the submission's explained segment year or missing type (#384)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const OPINION = "平台位置错开：按平台集名与 TMDB 集名逐条核对后改正";

  /**
   * Fetches the collection and the seasons the correction maps, then rejects with the correction,
   * explaining every conflict the submission had except `unexplained`.
   */
  const corrects =
    (
      namespace: string,
      nativeId: string,
      segments: CorrectionSegment[],
      unexplained: string[] = [],
    ): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      const seasons = [...new Set(segments.map((s) => s.season))];
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace, id: nativeId }],
          ...seasons.map((season): [string, ModelToolCall["arguments"]] => [
            "get_catalog_season",
            { season },
          ]),
        ]);
      }
      if (turn === 1 || turn === 2) {
        return reply(turn, [
          [
            "reject_with_correction",
            {
              opinion: OPINION,
              season: seasons[0],
              segments,
              reasons: conflictCodes(request)
                .filter((code) => !unexplained.includes(code))
                .map((code) => ({
                  code,
                  reason:
                    "合集年份是平台上架年或整部合集的首播年，腾讯视频不给类型；季和集名已逐条核对",
                })),
            },
          ],
        ]);
      }
      return reply(turn, [["reject", { opinion: OPINION }]]);
    };

  const run = async (
    model: ScriptedModel,
    registry: AdapterRegistry,
    submission: {
      namespace: "bilibili" | "youku" | "tencent";
      nativeId: string;
      targetExternalKey: string;
      segments: SegmentInput[];
    },
  ) => {
    const ctx = await setup(model, {}, registry, {}, miraculousAndPokemonStub);
    handles.push(ctx.testDb);
    const id = await ctx.submit(submission.nativeId, {
      namespace: submission.namespace,
      targetExternalKey: submission.targetExternalKey,
      segments: submission.segments,
    });
    await ctx.drain();
    const cr = await ctx.changeRequest(id);
    return {
      cr,
      gateCodes: conflictCodes(ctx.outbound.modelRequests[0]!),
      reviewAgent: (cr.evidence as Record<string, any>).reviewAgent,
      leads: await ctx.testDb.readDb.selectFrom("leads").selectAll().execute(),
    };
  };

  const linear = (season: number, episodeEnd: number, targetEpisodeStart = 1): SegmentInput[] => [
    { season, episodeStart: 1, episodeEnd, targetEpisodeStart, baseline: "tmdb" },
  ];
  const youkuS5 = {
    namespace: "youku" as const,
    nativeId: "fdfd7c1ae2424ad0a7ef",
    targetExternalKey: "tmdb:tv:65334",
    segments: linear(5, 26),
  };
  const tencentS4 = {
    namespace: "tencent" as const,
    nativeId: "mzc00200lq32slr",
    targetExternalKey: "tmdb:tv:65334",
    segments: linear(4, 26),
  };
  const bilibiliS2 = {
    namespace: "bilibili" as const,
    nativeId: "ss5761",
    targetExternalKey: "tmdb:tv:60572",
    segments: linear(2, 34, 81),
  };

  test("优酷 奇迹少女 第五季 dated 2025 (season 6): the correction within season 5 passes over the explained segment year", async () => {
    const { cr, gateCodes, reviewAgent, leads } = await run(
      corrects("youku", youkuS5.nativeId, MIRACULOUS_S5_CORRECTION),
      miraculousRegistry(),
      youkuS5,
    );
    expect(gateCodes).toContain("segment_year_mismatch");
    expect(gateCodes).not.toContain("year_mismatch");
    expect(cr.status).toBe("rejected");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 5, segments: MIRACULOUS_S5_CORRECTION },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: youkuS5.nativeId, season: 5 })]);
  });

  test("Bilibili 宝可梦 dated 1997 (season 1): the correction of season 2's positions passes over the explained segment year", async () => {
    const { gateCodes, reviewAgent } = await run(
      corrects("bilibili", "ss5761", POKEMON_S2_CORRECTION),
      pokemonRegistry,
      bilibiliS2,
    );
    expect(gateCodes).toContain("segment_year_mismatch");
    expect(reviewAgent).toMatchObject({ verdict: "reject_with_correction", fallback: null });
  });

  test("腾讯视频 奇迹少女第四季 with no media type: the correction passes over the explained media_type_missing", async () => {
    const { gateCodes, reviewAgent, leads } = await run(
      corrects("tencent", tencentS4.nativeId, MIRACULOUS_S4_CORRECTION),
      miraculousRegistry(),
      tencentS4,
    );
    expect(gateCodes).toContain("media_type_missing");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 4, segments: MIRACULOUS_S4_CORRECTION },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: tencentS4.nativeId, season: 4 })]);
  });

  test("the submission's explained segment year carries to another season of the same work", async () => {
    // Season 4 aired in 2021; the collection says 2025, as it said for the submitted season 5.
    const { reviewAgent, leads } = await run(
      corrects("youku", youkuS5.nativeId, runs(4, [[1, 1, 26]])),
      miraculousRegistry(),
      youkuS5,
    );
    expect(reviewAgent).toMatchObject({ verdict: "reject_with_correction", fallback: null });
    expect(leads).toEqual([expect.objectContaining({ native_id: youkuS5.nativeId, season: 4 })]);
  });

  test("a segment year the correction introduces is not carried", async () => {
    // Submitted on season 6, whose year the collection's 2025 is; the correction moves to season 5.
    const { gateCodes, reviewAgent } = await run(
      corrects("youku", youkuS5.nativeId, MIRACULOUS_S5_CORRECTION),
      miraculousRegistry(),
      { ...youkuS5, segments: linear(6, 26) },
    );
    expect(gateCodes).not.toContain("segment_year_mismatch");
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: "correction_failed_step2: segment_year_mismatch",
    });
  });

  test.each([
    [
      "segment_year_mismatch",
      youkuS5,
      "correction_failed_step2: segment_year_mismatch; no_reason_for: segment_year_mismatch",
    ],
    [
      "media_type_missing",
      tencentS4,
      "correction_failed_step1: media_type_missing; no_reason_for: media_type_missing",
    ],
  ] as const)(
    "without a reason for it, the submission's %s still blocks the correction",
    async (code, submission, fallback) => {
      const segments = submission === youkuS5 ? MIRACULOUS_S5_CORRECTION : MIRACULOUS_S4_CORRECTION;
      const namespace = submission === youkuS5 ? "youku" : "tencent";
      const { reviewAgent } = await run(
        corrects(namespace, submission.nativeId, segments, [code]),
        miraculousRegistry(),
        submission,
      );
      expect(reviewAgent).toMatchObject({ concluded: "reject_with_correction", fallback });
    },
  );

  test("a media type the platform states and the catalog contradicts still blocks the correction", async () => {
    const { reviewAgent, leads } = await run(
      corrects("tencent", tencentS4.nativeId, MIRACULOUS_S4_CORRECTION),
      miraculousRegistry({ mediaType: "movie" }),
      tencentS4,
    );
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringContaining("media_type_mismatch"),
    });
    expect(leads).toEqual([]);
  });
});

// Corrections still rejected after the first #384 fix (2026-12-11), replayed offline. 咖宝车神
// (TMDB tv 96121) aired seasons 13–18 in CARBOT_SEASON_YEARS; its platform collections are dated by
// an upload year (2025, season 18's year), so a collection of season 15 submitted as season 17
// already fails the season year, and the correction to season 15 moves to another season. TMDB tv
// 2304 season 14 sits at positions 355–374 of a 腾讯视频 collection that states no media type.
const CARBOT_SEASON_YEARS: Record<number, number> = {
  13: 2023,
  14: 2023,
  15: 2024,
  16: 2024,
  17: 2024,
  18: 2025,
};
const TV2304_SEASON_YEARS = [
  2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
];

function reopenedSamplesStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  if (request.namespace === "tmdb") {
    const show = url.match(/\/tv\/(96121|2304)(?:\/season\/(\d+))?/);
    if (show) {
      const years =
        show[1] === "96121"
          ? Array.from({ length: 18 }, (_, i) => CARBOT_SEASON_YEARS[i + 1] ?? 2010 + i)
          : TV2304_SEASON_YEARS;
      const count = 20;
      if (show[2]) {
        const season = Number(show[2]);
        return jsonResponse(url, {
          episodes: Array.from({ length: count }, (_, i) => ({
            episode_number: i + 1,
            name: "",
            air_date: `${years[season - 1]}-03-01`,
            runtime: 12,
          })),
        });
      }
      return jsonResponse(url, {
        id: Number(show[1]),
        name: show[1] === "96121" ? "咖宝车神" : "tv 2304",
        original_name: show[1] === "96121" ? "헬로카봇" : "tv 2304",
        first_air_date: `${years[0]}-03-01`,
        seasons: years.map((year, i) => ({
          season_number: i + 1,
          episode_count: count,
          air_date: `${year}-03-01`,
        })),
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
  }
  return miraculousAndPokemonStub(request);
}

const REOPENED_COLLECTIONS: Record<string, Omit<CollectionInfo, "featureEpisodes">> = {
  // 优酷 咖宝车神 (season 15's episodes) dated by its upload year.
  fbbc176828734f08860e: {
    namespace: "youku",
    canonicalId: "fbbc176828734f08860e",
    title: "咖宝车神",
    year: 2025,
    mediaType: "tv",
    featureEpisodeCount: 20,
  },
  // 腾讯视频 咖宝车神: no media type either.
  mzc00200dbls6xy: {
    namespace: "tencent",
    canonicalId: "mzc00200dbls6xy",
    title: "咖宝车神",
    year: 2025,
    mediaType: null,
    featureEpisodeCount: 20,
  },
  // 腾讯视频, the whole run: season 14 at positions 355–374, dated by season 14's year.
  "7xjb3eflneei42w": {
    namespace: "tencent",
    canonicalId: "7xjb3eflneei42w",
    title: "tv 2304",
    year: 2024,
    mediaType: null,
    featureEpisodeCount: 374,
  },
};

const reopenedRegistry = createAdapterRegistry(
  [youkuAdapter, tencentAdapter].map((adapter) => ({
    ...adapter,
    async canonicalize(raw: string) {
      return raw;
    },
    async fetchCollection(id: string) {
      const collection = REOPENED_COLLECTIONS[id]!;
      return {
        status: "found" as const,
        info: {
          ...collection,
          featureEpisodes: Array.from({ length: collection.featureEpisodeCount! }, (_, i) => ({
            index: i + 1,
            durationSeconds: 720,
          })),
        },
      };
    },
  })),
);

describe("review agent: corrections rejected after the first #384 fix (#384 reopened)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const OPINION = "平台集名与 TMDB 集名逐条核对：原提交季或位置不对，改正如下";

  /**
   * Fetches the collection and every corrected season, then rejects with the correction. Its
   * reasons explain the conflicts named in `explains` (the old prompt asked only for title and
   * year conflicts); a second conclusion adds a reason for each code a code check said lacked one,
   * as a model following that message would.
   */
  const corrects =
    (
      namespace: string,
      nativeId: string,
      segments: CorrectionSegment[],
      explains: (codes: string[]) => string[] = (codes) => codes,
    ): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      const seasons = [...new Set(segments.map((s) => s.season))];
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace, id: nativeId }],
          ...seasons.map((season): [string, ModelToolCall["arguments"]] => [
            "get_catalog_season",
            { season },
          ]),
        ]);
      }
      if (turn === 1 || turn === 2) {
        const sentBack = request.messages
          .filter((m) => m.role === "tool")
          .map((m) => m.content.match(/no_reason_for: ([a-z_, ]+)/)?.[1] ?? "")
          .join(",")
          .split(",")
          .map((code) => code.trim())
          .filter(Boolean);
        const codes = [...new Set([...explains(conflictCodes(request)), ...sentBack])];
        return reply(turn, [
          [
            "reject_with_correction",
            {
              opinion: OPINION,
              season: seasons[0],
              segments,
              reasons: codes.map((code) => ({
                code,
                reason: "合集年份是平台上架年，腾讯视频不给类型；季和集名已逐条核对",
              })),
            },
          ],
        ]);
      }
      return reply(turn, [["reject", { opinion: OPINION }]]);
    };

  const run = async (
    model: ScriptedModel,
    submission: {
      namespace: "youku" | "tencent";
      nativeId: string;
      targetExternalKey: string;
      segments: SegmentInput[];
    },
  ) => {
    const ctx = await setup(model, {}, reopenedRegistry, {}, reopenedSamplesStub);
    handles.push(ctx.testDb);
    const id = await ctx.submit(submission.nativeId, {
      namespace: submission.namespace,
      targetExternalKey: submission.targetExternalKey,
      segments: submission.segments,
    });
    await ctx.drain();
    const cr = await ctx.changeRequest(id);
    return {
      cr,
      outbound: ctx.outbound,
      gateCodes: conflictCodes(ctx.outbound.modelRequests[0]!),
      reviewAgent: (cr.evidence as Record<string, any>).reviewAgent,
      leads: await ctx.testDb.readDb.selectFrom("leads").selectAll().execute(),
    };
  };

  const linear = (season: number, episodeEnd: number, targetEpisodeStart = 1): SegmentInput[] => [
    { season, episodeStart: 1, episodeEnd, targetEpisodeStart, baseline: "tmdb" },
  ];
  const carbotS15 = runs(15, [[1, 1, 20]]);
  const tv2304S14 = runs(14, [[355, 1, 20]]);

  test("优酷 咖宝车神 dated 2025, submitted as season 17: the correction to season 15 carries the explained segment year", async () => {
    const { gateCodes, reviewAgent, leads } = await run(
      corrects("youku", "fbbc176828734f08860e", carbotS15),
      {
        namespace: "youku",
        nativeId: "fbbc176828734f08860e",
        targetExternalKey: "tmdb:tv:96121",
        segments: linear(17, 20),
      },
    );
    expect(gateCodes).toContain("segment_year_mismatch");
    expect(gateCodes).not.toContain("year_mismatch");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 15, segments: carbotS15 },
    });
    expect(leads).toEqual([
      expect.objectContaining({ native_id: "fbbc176828734f08860e", season: 15 }),
    ]);
  });

  test("腾讯视频 咖宝车神 with no media type, season 17 corrected to season 15: both explained conflicts carry", async () => {
    const { gateCodes, reviewAgent, leads } = await run(
      corrects("tencent", "mzc00200dbls6xy", carbotS15),
      {
        namespace: "tencent",
        nativeId: "mzc00200dbls6xy",
        targetExternalKey: "tmdb:tv:96121",
        segments: linear(17, 20),
      },
    );
    expect(gateCodes).toEqual(
      expect.arrayContaining(["media_type_missing", "segment_year_mismatch"]),
    );
    expect(reviewAgent).toMatchObject({ verdict: "reject_with_correction", fallback: null });
    expect(leads).toEqual([expect.objectContaining({ native_id: "mzc00200dbls6xy", season: 15 })]);
  });

  test("腾讯视频 tv 2304 season 14 at the wrong positions: a model that explains only title and year conflicts is told the missing reason and the correction passes", async () => {
    const { outbound, gateCodes, reviewAgent, leads } = await run(
      corrects("tencent", "7xjb3eflneei42w", tv2304S14, (codes) =>
        codes.filter((code) => code.startsWith("title_") || code.startsWith("year_")),
      ),
      {
        namespace: "tencent",
        nativeId: "7xjb3eflneei42w",
        targetExternalKey: "tmdb:tv:2304",
        segments: linear(14, 20, 335),
      },
    );
    expect(gateCodes).toContain("media_type_missing");
    expect(gateCodes).not.toContain("segment_year_mismatch");
    // The tool schema and the prompt ask for a reason for the missing media type.
    const first = outbound.modelRequests[0]!;
    const schema = first.tools!.find((t) => t.name === "reject_with_correction")!;
    expect(JSON.stringify(schema.parameters)).toContain("media_type_missing");
    expect(first.messages[0]!.content).toContain("media_type_missing");
    // The first conclusion came back naming the reason it lacked.
    const sentBack = outbound.modelRequests
      .flatMap((r) => r.messages)
      .filter((m) => m.role === "tool" && m.content.includes("CODE_CHECK_FAILED"));
    expect(sentBack[0]?.content).toContain(
      "correction_failed_step1: media_type_missing; no_reason_for: media_type_missing",
    );
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 14, segments: tv2304S14 },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: "7xjb3eflneei42w", season: 14 })]);
  });

  test("a correction to another season the collection's year does date is still blocked when the submission had no season year conflict", async () => {
    // Submitted as season 18, the year 2025 names; the correction to season 15 introduces it.
    const { gateCodes, reviewAgent, leads } = await run(
      corrects("tencent", "mzc00200dbls6xy", carbotS15),
      {
        namespace: "tencent",
        nativeId: "mzc00200dbls6xy",
        targetExternalKey: "tmdb:tv:96121",
        segments: linear(18, 20),
      },
    );
    expect(gateCodes).not.toContain("segment_year_mismatch");
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: "correction_failed_step2: segment_year_mismatch",
    });
    expect(leads).toEqual([]);
  });
});

// 爱奇艺「小猪佩奇 第12季」(8772184898375501, 26 entries of 300 s, all listed 2026-08-03) holds
// TMDB tv 12225 (小猪佩奇) season 9 out of order (#444). TMDB has seasons 1–9 only, so the submitted
// season 12 does not exist and no season year conflict can arise at submission. Season 9 premiered
// in 2025: E1–17 aired 2025-08 to 11, E18–26 in 2026-03; the collection is dated 2026.
const PEPPA_SEASONS = [
  { season: 1, count: 52, date: "2004-01-08" },
  { season: 2, count: 52, date: "2006-01-02" },
  { season: 3, count: 52, date: "2009-03-23" },
  { season: 4, count: 52, date: "2011-02-14" },
  { season: 5, count: 52, date: "2017-03-06" },
  { season: 6, count: 52, date: "2019-03-04" },
  { season: 7, count: 52, date: "2021-03-01" },
  { season: 8, count: 52, date: "2023-03-06" },
  { season: 9, count: 63, date: "2025-08-04" },
];

function peppaAirDate(season: number, episode: number): string {
  if (season !== 9) {
    return PEPPA_SEASONS[season - 1]!.date;
  }
  if (episode <= 17) {
    return `2025-${String(8 + Math.floor((episode - 1) / 5)).padStart(2, "0")}-04`;
  }
  return `2026-03-${String(Math.min(episode - 17, 28)).padStart(2, "0")}`;
}

function peppaStub(request: ExternalHttpRequest): ExternalHttpResponse {
  const url = request.url;
  const show = request.namespace === "tmdb" ? url.match(/\/tv\/12225(?:\/season\/(\d+))?/) : null;
  if (show?.[1]) {
    const season = Number(show[1]);
    return jsonResponse(url, {
      episodes: Array.from({ length: PEPPA_SEASONS[season - 1]!.count }, (_, i) => ({
        episode_number: i + 1,
        name: "",
        air_date: peppaAirDate(season, i + 1),
        runtime: 5,
      })),
    });
  }
  if (show) {
    return jsonResponse(url, {
      id: 12225,
      name: "小猪佩奇",
      original_name: "Peppa Pig",
      first_air_date: "2004-01-08",
      seasons: PEPPA_SEASONS.map(({ season, count, date }) => ({
        season_number: season,
        episode_count: count,
        air_date: date,
      })),
      external_ids: { imdb_id: null, tvdb_id: null },
    });
  }
  return httpStub(request);
}

/** 爱奇艺 小猪佩奇「第12季」, dated 2026 as listed, or by `year`. */
const peppaRegistry = (year = 2026) =>
  createAdapterRegistry([
    {
      ...iqiyiAdapter,
      async canonicalize(raw: string) {
        return raw;
      },
      async fetchCollection(id: string) {
        return {
          status: "found" as const,
          info: {
            namespace: "iqiyi" as const,
            canonicalId: id,
            title: "小猪佩奇 第12季",
            year,
            mediaType: "tv" as const,
            featureEpisodeCount: 26,
            featureEpisodes: Array.from({ length: 26 }, (_, i) => ({
              index: i + 1,
              durationSeconds: 300,
            })),
          },
        };
      },
    },
  ]);

// The model's correction of 214c9857, checked title by title against TMDB season 9.
const PEPPA_S9_CORRECTION = runs(9, [
  [1, 1, 4],
  [5, 12, 2],
  [7, 5],
  [8, 10, 2],
  [10, 6, 4],
  [14, 18, 4],
  [18, 14, 2],
  [20, 22],
  [21, 16, 2],
  [23, 23, 4],
]);

describe("review agent: a correction from a season the catalog lacks, dated by a later segment (#444)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const OPINION = "平台第12季是爱奇艺自己的季号：集名逐条核对，对应 TMDB 第 9 季";
  const NATIVE_ID = "8772184898375501";

  /**
   * Fetches the collection and the corrected season, then rejects with the correction, explaining
   * every conflict the submission had except `unexplained`, and every code a code check sent back.
   */
  const corrects =
    (
      segments: CorrectionSegment[],
      unexplained: string[] = [],
      { alsoFetched = [] as number[] } = {},
    ): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      const seasons = [...new Set(segments.map((s) => s.season))];
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace: "iqiyi", id: NATIVE_ID }],
          ...[...seasons, ...alsoFetched].map((season): [string, ModelToolCall["arguments"]] => [
            "get_catalog_season",
            { season },
          ]),
        ]);
      }
      if (turn === 1 || turn === 2) {
        const sentBack = request.messages
          .filter((m) => m.role === "tool")
          .map((m) => m.content.match(/no_reason_for: ([a-z_, ]+)/)?.[1] ?? "")
          .join(",")
          .split(",")
          .map((code) => code.trim())
          .filter(Boolean);
        const codes = [
          ...new Set([...conflictCodes(request), "segment_year_mismatch", ...sentBack]),
        ].filter((code) => !unexplained.includes(code));
        return reply(turn, [
          [
            "reject_with_correction",
            {
              opinion: OPINION,
              season: seasons[0],
              segments,
              reasons: codes.map((code) => ({
                code,
                reason: "合集年份是爱奇艺上架年，第 9 季 E18–26 在 2026 年播出；集名已逐条核对",
              })),
            },
          ],
        ]);
      }
      return reply(turn, [["reject", { opinion: OPINION }]]);
    };

  const run = async (model: ScriptedModel, year?: number) => {
    const ctx = await setup(model, {}, peppaRegistry(year), {}, peppaStub);
    handles.push(ctx.testDb);
    const id = await ctx.submit(NATIVE_ID, {
      namespace: "iqiyi",
      targetExternalKey: "tmdb:tv:12225",
      segments: [
        { season: 12, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    const cr = await ctx.changeRequest(id);
    return {
      gateCodes: conflictCodes(ctx.outbound.modelRequests[0]!),
      reviewAgent: (cr.evidence as Record<string, any>).reviewAgent,
      leads: await ctx.testDb.readDb.selectFrom("leads").selectAll().execute(),
    };
  };

  test("爱奇艺 小猪佩奇 第12季 dated 2026: the correction to season 9, whose E18–21 segment aired in 2026, passes", async () => {
    const { gateCodes, reviewAgent, leads } = await run(corrects(PEPPA_S9_CORRECTION));
    expect(gateCodes).toContain("segment_season_not_found");
    expect(gateCodes).not.toContain("segment_year_mismatch");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 9, segments: PEPPA_S9_CORRECTION },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: NATIVE_ID, season: 9 })]);
  });

  test("a collection dated by season 9's premiere (2025) corrected to season 8 (2023) is still blocked on the season year", async () => {
    // 2025 starts no segment of the correction: the year names season 9, not the season corrected to.
    const { reviewAgent, leads } = await run(corrects(runs(8, [[1, 1, 26]])), 2025);
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_mismatch/),
    });
    expect(leads).toEqual([]);
  });

  test("a collection dated 2026 corrected to season 8 (2023) with every conflict explained is blocked once the session read season 9 airing in 2026 (#454)", async () => {
    // 2026 matches no season premiere, but season 9 E18–26 aired then and no season 8 episode did:
    // the year is season 9's airing, not an upload year, so the season year conflict stands.
    const { reviewAgent, leads } = await run(
      corrects(runs(8, [[1, 1, 26]]), [], { alsoFetched: [9] }),
    );
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_mismatch/),
    });
    expect(leads).toEqual([]);
  });

  test("the correction to season 9 still passes when the session also read season 8", async () => {
    const { reviewAgent, leads } = await run(
      corrects(PEPPA_S9_CORRECTION, [], { alsoFetched: [8] }),
    );
    expect(reviewAgent).toMatchObject({ verdict: "reject_with_correction", fallback: null });
    expect(leads).toEqual([expect.objectContaining({ native_id: NATIVE_ID, season: 9 })]);
  });

  test("a correction to season 8 (2023), none of whose episodes aired in 2026, without a reason for the year is blocked and told which reason it lacks", async () => {
    const { reviewAgent, leads } = await run(
      corrects(runs(8, [[1, 1, 26]]), ["year_mismatch", "segment_year_mismatch"]),
    );
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/no_reason_for: .*year_mismatch/),
    });
    expect(leads).toEqual([]);
  });
});

// 打歌2026 (#471): Douban 37862630 lists 「打歌2026·X舞台」 as an alias and no episode count; the
// platforms title the collection by that alias. A correction to S1 1–13 reruns step 1, which must
// still match the collection by the alias the submission's gate matched it by.
const DAGE_KEY = "douban:37862630";
const DAGE_ALIAS = "打歌2026·X舞台";

function dageStub(collectionTitle: string) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    if (request.namespace === "douban" && new URL(request.url).pathname.endsWith("/37862630")) {
      return jsonResponse(request.url, {
        id: "37862630",
        title: "打歌2026",
        original_title: "打歌2026",
        aka: [DAGE_ALIAS],
        year: "2026",
        type: "tv",
        is_tv: true,
        episodes_count: 0,
      });
    }
    if (request.namespace === "bilibili" && request.url.includes("season_id=299701")) {
      const premiere = Date.parse("2026-09-11T12:00:00Z") / 1000;
      return jsonResponse(request.url, {
        code: 0,
        message: "success",
        result: {
          season_id: 299701,
          title: collectionTitle,
          type: 7,
          ...premieredOn("2026-09-11 20:00:00"),
          episodes: Array.from({ length: 13 }, (_, i) => ({
            id: 299700000 + i,
            title: `第${i + 1}期`,
            long_title: "",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: 5400000,
            pub_time: premiere + i * 7 * 86400,
          })),
        },
      });
    }
    return httpStub(request);
  };
}

describe("review agent: a correction on a collection titled by the catalog's alias (#471)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  type Call = [string, ModelToolCall["arguments"]];
  const fetches: Call[] = [
    ["get_collection", { namespace: "bilibili", id: "ss299701" }],
    ["get_catalog_season", { season: 1 }],
  ];
  const fetchesEntry: Call[] = [
    ...fetches,
    ["get_catalog_entry", { source: "douban", id: "37862630" }],
  ];
  /** Corrects the open end to the 13 期 aired, with a reason for every code but `unexplained`. */
  const correctsTo13 =
    (queries: Call[], unexplained: readonly string[] = []): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) return reply(turn, queries);
      return reply(turn, [
        [
          "reject_with_correction",
          {
            opinion: "豆瓣集数未知，末期未证实是收官：只映射已播出的第 1–13 期",
            season: 1,
            segments: [{ season: 1, episodeStart: 1, episodeEnd: 13, targetEpisodeStart: 1 }],
            reasons: conflictCodes(request)
              .filter((code) => !unexplained.includes(code))
              .map((code) => ({
                code,
                reason: `合集标题「${DAGE_ALIAS}」是豆瓣别名；首期 2026-09-11 与豆瓣首播日相同`,
              })),
          },
        ],
      ]);
    };

  const run = async (
    model: ScriptedModel,
    { collectionTitle = DAGE_ALIAS, storedAliases = true } = {},
  ) => {
    const ctx = await setup(
      model,
      {},
      createDefaultAdapterRegistry(),
      {},
      dageStub(collectionTitle),
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit("ss299701", {
      targetExternalKey: DAGE_KEY,
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    if (!storedAliases) {
      // A request checked before the catalog evidence kept aliases.
      await ctx.tick();
      const cr = await ctx.changeRequest(id);
      const evidence = cr.evidence as Record<string, any>;
      expect(evidence.catalog.aliases).toEqual([DAGE_ALIAS]);
      expect(evidence).not.toHaveProperty("reviewAgent");
      delete evidence.catalog.aliases;
      await ctx.testDb.writeDb
        .updateTable("change_requests")
        .set({ evidence: JSON.stringify(evidence) as never })
        .where("id", "=", id)
        .execute();
    }
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("打歌2026·X舞台: the catalog evidence keeps the alias, so the correction to 1–13 holds", async () => {
    const { ctx, cr } = await run(correctsTo13(fetches));
    const codes = conflictCodes(ctx.outbound.modelRequests[0]!);
    expect(codes).not.toContain("title_mismatch");
    expect(codes).toContain("segment_season_episode_count_missing");
    expect((cr.evidence as Record<string, any>).catalog.aliases).toEqual([DAGE_ALIAS]);
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
    });
  });

  test("a request stored without the alias is checked with the alias of the catalog entry the session fetched", async () => {
    const { cr } = await run(correctsTo13(fetchesEntry), { storedAliases: false });
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
    });
  });

  test("a request stored without the alias, whose session never fetched the catalog entry, still fails the title", async () => {
    const { cr } = await run(correctsTo13(fetches), { storedAliases: false });
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: "correction_failed_step1: title_mismatch",
    });
  });

  test("a collection titled neither by the title nor by an alias still fails the title without a reason", async () => {
    const { ctx, cr } = await run(correctsTo13(fetchesEntry, ["title_mismatch"]), {
      collectionTitle: "打歌2026·幕后花絮",
    });
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain("title_mismatch");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: "correction_failed_step1: title_mismatch; no_reason_for: title_mismatch",
    });
  });
});

// 贝乐虎睡前故事 (#473): TMDB tv:273374 dates nothing, no first air date and 81 undated episodes in
// season 1; the platform states 2023. The correction to an open end cannot conflict with a year the
// catalog does not have.
const BELEHU_KEY = "tmdb:tv:273374";

function belehuStub(
  firstAirDate: string | null,
  { lastEpisodeAirDate = null as string | null } = {},
) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    if (/\/tv\/273374\/season\/1/.test(request.url)) {
      return jsonResponse(request.url, {
        episodes: Array.from({ length: 81 }, (_, i) => ({
          episode_number: i + 1,
          name: i === 0 ? "乌鸦和狐狸" : i === 80 ? "青蛙庸医" : `睡前故事${i + 1}`,
          air_date: i === 80 ? lastEpisodeAirDate : null,
          runtime: 2,
        })),
      });
    }
    if (/\/tv\/273374(\?|$)/.test(request.url)) {
      return jsonResponse(request.url, {
        id: 273374,
        name: "贝乐虎睡前故事",
        original_name: "贝乐虎睡前故事",
        first_air_date: firstAirDate,
        seasons: [{ season_number: 1, episode_count: 81, air_date: null }],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    return httpStub(request);
  };
}

/** 贝乐虎睡前故事 as 腾讯视频 lists it: 81 two-minute entries, no media type, dated 2023. */
const belehuRegistry = createAdapterRegistry([
  {
    ...bilibiliAdapter,
    async fetchCollection(id, outbound) {
      const result = await bilibiliAdapter.fetchCollection(id, outbound);
      if (result.status !== "found") return result;
      const featureEpisodes = Array.from({ length: 81 }, (_, i) => ({
        index: i + 1,
        title: i === 0 ? "乌鸦和狐狸" : i === 80 ? "青蛙庸医" : `睡前故事${i + 1}`,
        durationSeconds: 120,
      }));
      return {
        ...result,
        info: {
          ...result.info,
          title: "贝乐虎睡前故事",
          year: 2023,
          mediaType: null,
          featureEpisodes,
          featureEpisodeCount: 81,
        },
      };
    },
  },
]);

describe("review agent: a correction on a catalog that dates nothing (#473)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const correctsToOpenEnd: ScriptedModel = (request) => {
    const turn = turnOf(request);
    if (turn === 0) {
      return reply(turn, [
        ["get_collection", { namespace: "bilibili", id: "ss77777" }],
        ["get_catalog_season", { season: 1 }],
      ]);
    }
    return reply(turn, [
      [
        "reject_with_correction",
        {
          opinion: "TMDB 没有为任何一集标日期（undatedListing），映射应当开放结束",
          season: 1,
          segments: [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
          reasons: conflictCodes(request).map((code) => ({
            code,
            reason:
              "TMDB 没有首播年也没有分集日期，2023 是平台年份；81 集、集名顺序与末集「青蛙庸医」一致",
          })),
        },
      ],
    ]);
  };

  const run = async (firstAirDate: string | null, lastEpisodeAirDate: string | null = null) => {
    const ctx = await setup(
      correctsToOpenEnd,
      {},
      belehuRegistry,
      {},
      belehuStub(firstAirDate, { lastEpisodeAirDate }),
    );
    handles.push(ctx.testDb);
    const id = await ctx.submit("ss77777", {
      targetExternalKey: BELEHU_KEY,
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 81, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    return { ctx, cr: await ctx.changeRequest(id) };
  };

  test("贝乐虎睡前故事: the platform's 2023 has no catalog year to conflict with, so the open-ended correction holds", async () => {
    const { ctx, cr } = await run(null);
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toEqual(
      expect.arrayContaining(["year_missing", "segment_year_missing"]),
    );
    expect(cr.status).toBe("rejected");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
    });
  });

  test("a catalog first-aired in another year still blocks the season's missing year", async () => {
    const { cr } = await run("2021-05-01");
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_missing/),
    });
  });

  test("a season dated past the first 80 episodes the session read still blocks the season's missing year", async () => {
    // get_catalog_season shows episodes 1–80, all undated; episode 81, which it truncated, is dated.
    const { ctx, cr } = await run(null, "2023-06-01");
    expect(
      ctx.outbound.modelRequests.some((r) => JSON.stringify(r).includes("episodesTruncated")),
    ).toBe(true);
    expect((cr.evidence as Record<string, any>).reviewAgent).toMatchObject({
      verdict: "reject",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_missing/),
    });
  });
});

// 吉伊卡哇 (#480, #481): TMDB tv:194916 (original title ちいかわ) has one regular season, S1 of 382
// episodes from 2022-04-04, and S2, an undated placeholder of 0 episodes. Platforms list 第 121 话
// on as their own 「第二季」, dated 2025 (the year they listed it): S1 E121 aired 2023-11-28, E228
// 2024-12-13, E240 2025-01-31, E233–305 in 2025. Exploration submitted each as S2 from episode 1;
// the model corrected each to S1 from episode 121, checked title by title.
const CHIIKAWA_KEY = "tmdb:tv:194916";

const CHIIKAWA_AIR_ANCHORS: Array<[number, string]> = [
  [1, "2022-04-04"],
  [121, "2023-11-28"],
  [228, "2024-12-13"],
  [233, "2025-01-10"],
  [240, "2025-01-31"],
  [305, "2025-11-28"],
  [382, "2026-09-25"],
];

/** S1 episode `episode`'s air date, spread evenly between the dates above. */
function chiikawaAirDate(episode: number): string {
  const i = CHIIKAWA_AIR_ANCHORS.findIndex(([e]) => e >= episode);
  const [e1, d1] = CHIIKAWA_AIR_ANCHORS[Math.max(i - 1, 0)]!;
  const [e2, d2] = CHIIKAWA_AIR_ANCHORS[i]!;
  const t1 = Date.parse(d1);
  const t = e2 === e1 ? t1 : t1 + ((Date.parse(d2) - t1) * (episode - e1)) / (e2 - e1);
  return new Date(Math.round(t / 86400000) * 86400000).toISOString().slice(0, 10);
}

function chiikawaStub({
  originalName = "ちいかわ",
  season2 = null as { count: number; airDate: string } | null,
} = {}) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const url = request.url;
    const show =
      request.namespace === "tmdb" ? url.match(/\/tv\/194916(?:\/season\/(\d+))?/) : null;
    if (show?.[1]) {
      const season = Number(show[1]);
      const count = season === 1 ? 382 : (season2?.count ?? 0);
      return jsonResponse(url, {
        episodes: Array.from({ length: count }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}话`,
          air_date: season === 1 ? chiikawaAirDate(i + 1) : season2!.airDate,
          runtime: 2,
        })),
      });
    }
    if (show) {
      return jsonResponse(url, {
        id: 194916,
        name: "吉伊卡哇",
        original_name: originalName,
        first_air_date: "2022-04-04",
        seasons: [
          { season_number: 1, episode_count: 382, air_date: "2022-04-04" },
          {
            season_number: 2,
            episode_count: season2?.count ?? 0,
            air_date: season2?.airDate ?? null,
          },
        ],
        external_ids: { imdb_id: null, tvdb_id: null },
      });
    }
    return httpStub(request);
  };
}

/** 优酷 and 芒果TV 「第二季」 collections of 吉伊卡哇 第 121 话 on: `count` entries, dated 2025. */
const chiikawaRegistry = (youkuTitle: string, count: number) =>
  createAdapterRegistry(
    [
      [youkuAdapter, youkuTitle],
      [mgtvAdapter, "吉伊卡哇 第二季"],
    ].map(([adapter, title]) => ({
      ...(adapter as typeof youkuAdapter),
      async canonicalize(raw: string) {
        return raw;
      },
      async fetchCollection(id: string) {
        return {
          status: "found" as const,
          info: {
            namespace: (adapter as typeof youkuAdapter).namespace,
            canonicalId: id,
            title: title as string,
            year: 2025,
            mediaType: "tv" as const,
            featureEpisodeCount: count,
            featureEpisodes: Array.from({ length: count }, (_, i) => ({
              index: i + 1,
              title: `第${121 + i}话`,
              durationSeconds: 120,
            })),
          },
        };
      },
    })),
  );

describe("review agent: 吉伊卡哇「第二季」corrected to season 1 from episode 121 (#480, #481)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const YOUKU_ID = "eacd52e924384f22a3de";
  const MGTV_ID = "780565";

  /** Reads the collection and S1 from episode 121, then corrects to S1 121–(120 + count). */
  const correctsToSeason1 =
    (namespace: "youku" | "mgtv", id: string, count: number): ScriptedModel =>
    (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace, id }],
          ["get_collection", { namespace, id, fromPosition: 81 }],
          ["get_catalog_season", { season: 1, fromEpisode: 121 }],
          ["get_catalog_season", { season: 1, fromEpisode: 201 }],
          ["get_catalog_season", { season: 2 }],
        ]);
      }
      return reply(turn, [
        [
          "reject_with_correction",
          {
            opinion:
              "平台「第二季」是吉伊卡哇第 121 话起，TMDB 第 2 季是空占位：集名逐条核对，对应第 1 季",
            season: 1,
            segments: [
              { season: 1, episodeStart: 121, episodeEnd: 120 + count, targetEpisodeStart: 1 },
            ],
            reasons: [...new Set([...conflictCodes(request), "segment_year_mismatch"])].map(
              (code) => ({
                code,
                reason:
                  "作品原语言是日语，日配版即日语原声；平台标示 2025 是其合集年份，目录第一季从 2022 年开播并持续多年，首尾集标题与第 121 话起吻合",
              }),
            ),
          },
        ],
      ]);
    };

  const run = async (
    namespace: "youku" | "mgtv",
    {
      youkuTitle = "吉伊卡哇 第二季 日配版",
      count = namespace === "youku" ? 120 : 108,
      stub = chiikawaStub(),
    } = {},
  ) => {
    const id = namespace === "youku" ? YOUKU_ID : MGTV_ID;
    const ctx = await setup(
      correctsToSeason1(namespace, id, count),
      {},
      chiikawaRegistry(youkuTitle, count),
      {},
      stub,
    );
    handles.push(ctx.testDb);
    const crId = await ctx.submit(id, {
      namespace,
      targetExternalKey: CHIIKAWA_KEY,
      segments: [
        { season: 2, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    const cr = await ctx.changeRequest(crId);
    return {
      gateCodes: conflictCodes(ctx.outbound.modelRequests[0]!),
      reviewAgent: (cr.evidence as Record<string, any>).reviewAgent,
      leads: await ctx.testDb.readDb.selectFrom("leads").selectAll().execute(),
    };
  };

  test("优酷「吉伊卡哇 第二季 日配版」: 日配 on a Japanese original is its original audio, so the correction to S1 121–240 holds (#480)", async () => {
    const { gateCodes, reviewAgent, leads } = await run("youku");
    expect(gateCodes).not.toContain("non_original_collection_title");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: { season: 1 },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: YOUKU_ID, season: 1 })]);
  });

  test("a 日配版 of a work whose original title does not show Japanese still blocks the correction (#480)", async () => {
    const { gateCodes, reviewAgent, leads } = await run("youku", {
      stub: chiikawaStub({ originalName: "Chiikawa" }),
    });
    expect(gateCodes).toContain("non_original_collection_title");
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step2: .*non_original_collection_title/),
    });
    expect(leads).toEqual([]);
  });

  test("a 速看 cut of the Japanese original still blocks the correction (#480)", async () => {
    const { gateCodes, reviewAgent, leads } = await run("youku", {
      youkuTitle: "吉伊卡哇 第二季 日配版 速看",
    });
    expect(gateCodes).toContain("non_original_collection_title");
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/速看|non_original_collection_title/),
    });
    expect(leads).toEqual([]);
  });

  test("芒果TV「吉伊卡哇 第二季」dated 2025: later S1 episodes airing in 2025 do not make it another season's year, so the correction to S1 121–228 holds (#481)", async () => {
    const { gateCodes, reviewAgent, leads } = await run("mgtv");
    expect(gateCodes).toContain("segment_year_missing");
    expect(gateCodes).not.toContain("segment_year_mismatch");
    expect(reviewAgent).toMatchObject({
      verdict: "reject_with_correction",
      fallback: null,
      correction: {
        season: 1,
        segments: [{ season: 1, episodeStart: 121, episodeEnd: 228, targetEpisodeStart: 1 }],
      },
    });
    expect(leads).toEqual([expect.objectContaining({ native_id: MGTV_ID, season: 1 })]);
  });

  test("the same correction is still blocked when another season the session read aired in 2025 (#481, #454)", async () => {
    const { reviewAgent, leads } = await run("mgtv", {
      stub: chiikawaStub({ season2: { count: 12, airDate: "2025-03-01" } }),
    });
    expect(reviewAgent).toMatchObject({
      concluded: "reject_with_correction",
      fallback: expect.stringMatching(/^correction_failed_step2: .*segment_year_mismatch/),
    });
    expect(leads).toEqual([]);
  });
});

// 炫卡斗士之虫族危机 (#581): Douban 37468733 has 26 episodes and the year 2030, still to come; the
// platforms released all 26 in 2026. The review rejected them for the year alone, not knowing today.
function xuankaStub(collectionYear = 2026, catalogYear = "2030") {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    if (request.namespace === "douban" && new URL(request.url).pathname.endsWith("/37468733")) {
      return jsonResponse(request.url, {
        id: "37468733",
        title: "炫卡斗士之虫族危机",
        original_title: "",
        year: catalogYear,
        type: "tv",
        is_tv: true,
        episodes_count: 26,
      });
    }
    if (request.namespace === "bilibili" && request.url.includes("season_id=58100")) {
      return jsonResponse(request.url, {
        code: 0,
        message: "success",
        result: {
          season_id: 58100,
          title: "炫卡斗士之虫族危机",
          type: 4,
          ...premieredOn(`${collectionYear}-06-03 00:00:00`),
          episodes: Array.from({ length: 26 }, (_, i) => ({
            id: 5810000 + i,
            title: String(i + 1),
            long_title: i === 25 ? "时空旅行者的告别" : "",
            badge: "",
            badge_type: 0,
            section_type: 0,
            duration: 900000,
          })),
        },
      });
    }
    return httpStub(request);
  };
}

describe("review agent: a catalog year still to come (#581)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const run = async (
    conclusion: (request: ModelInvocationRequest) => [string, ModelToolCall["arguments"]],
    { stub = xuankaStub(), episodeEnd = 26 } = {},
  ) => {
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      return turn === 0
        ? reply(turn, [
            ["get_collection", { namespace: "bilibili", id: "ss58100" }],
            ["get_catalog_season", { season: 1 }],
          ])
        : reply(turn, [conclusion(request)]);
    };
    const ctx = await setup(model, {}, createDefaultAdapterRegistry(), {}, stub);
    handles.push(ctx.testDb);
    const id = await ctx.submit("ss58100", {
      targetExternalKey: "douban:37468733",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await ctx.drain();
    const messages = ctx.outbound.modelRequests[0]!.messages;
    const prompt = messages.find((m) => m.role === "user")!.content;
    return {
      system: messages.find((m) => m.role === "system")!.content,
      payload: JSON.parse(prompt.slice(prompt.indexOf("{"))) as Record<string, unknown>,
      codes: conflictCodes(ctx.outbound.modelRequests[0]!),
      cr: await ctx.changeRequest(id),
    };
  };
  const approves = (request: ModelInvocationRequest): [string, ModelToolCall["arguments"]] => [
    "approve",
    {
      reasons: conflictCodes(request).map((code) => ({
        code,
        reason: "豆瓣的 2030 年尚未到来，26 集已在 2026 年全部上线，是目录年份错误",
      })),
    },
  ];
  const rejects = (): [string, ModelToolCall["arguments"]] => [
    "reject",
    { opinion: "不是同一部作品" },
  ];

  test("炫卡斗士之虫族危机: the session is told the catalog's 2030 is still to come, and its approval holds", async () => {
    const { system, payload, codes, cr } = await run(approves);
    expect(codes).toEqual(["year_mismatch", "segment_year_mismatch"]);
    expect(payload.futureCatalogYear).toEqual({ catalogYear: 2030, today: "2026-11-26" });
    expect(system).toContain("is not by itself evidence of another work");
    expect(system).toContain("when the title, type, episode count or people differ");
    expect(cr.status).toBe("approved");
  });

  test("the future year approves nothing by itself: a session that finds another work still rejects", async () => {
    const { payload, cr } = await run(rejects);
    expect(payload.futureCatalogYear).toBeDefined();
    expect(cr.status).toBe("rejected");
  });

  test("the future year lifts no code check: episodes the season does not have still cannot be approved", async () => {
    const { payload, cr } = await run(approves, { episodeEnd: 27 });
    expect(payload.futureCatalogYear).toBeDefined();
    expect(cr).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: { fallback: expect.stringContaining("non_overridable_conflict") },
      },
    });
  });

  test("a catalog year already here is an ordinary year conflict", async () => {
    const { payload, codes } = await run(rejects, { stub: xuankaStub(2020, "2026") });
    expect(codes).toContain("year_mismatch");
    expect(payload).not.toHaveProperty("futureCatalogYear");
  });

  test("a coming season of a show with a season already out is not flagged as a wrong year", async () => {
    // 妻子的浪漫旅行 with season 8 dated 2030 on TMDB, against a collection of the 2026 season.
    const model: ScriptedModel = (request) => reply(turnOf(request), [rejects()]);
    const ctx = await setup(model, {}, createDefaultAdapterRegistry(), {}, (request) => {
      const response = httpStub(request);
      return request.namespace === "tmdb"
        ? { ...response, body: String(response.body).replaceAll("2026-03-01", "2030-03-01") }
        : response;
    });
    handles.push(ctx.testDb);
    await ctx.submit("ss77777", {
      targetExternalKey: "tmdb:tv:70001",
      segments: [
        { season: 8, episodeStart: 1, episodeEnd: 10, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });
    await ctx.drain();
    const request = ctx.outbound.modelRequests[0]!;
    expect(conflictCodes(request)).toContain("segment_year_mismatch");
    expect(request.messages.find((m) => m.role === "user")!.content).not.toContain(
      "futureCatalogYear",
    );
  });
});

// Collections as listed live on 2026-12-26, for change requests the review agent had to reject
// after checking them (c033aee3, 94cbf33d, 33145376).
describe("review agent: correct mappings a code check refused (#573, #574, #575, #612, #613, #663)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.cleanup();
    }
  });

  const episodesOf = (rows: ReadonlyArray<readonly [string, number, string]>) => ({
    featureEpisodeCount: rows.length,
    featureEpisodes: rows.map(([title, durationSeconds, airDate], i) => ({
      index: i + 1,
      title,
      longTitle: title,
      durationSeconds,
      airDate,
    })),
  });
  const collections: Record<string, CollectionInfo> = {
    ss37835: {
      namespace: "bilibili",
      canonicalId: "ss37835",
      title: "逃避虽可耻但有用 特别篇",
      aliases: ["逃避虽可耻但有用"],
      year: 2021,
      mediaType: "tv",
      ...episodesOf([["1", 7322, "2021-04-09"]]),
    },
    "8052642132983201": {
      namespace: "iqiyi",
      canonicalId: "8052642132983201",
      title: "航海王ONE PIECE HEROINES",
      year: 2026,
      mediaType: "tv",
      mediaTypeFromGenre: true,
      featureEpisodeCount: 1,
      featureEpisodes: [
        {
          index: 1,
          nativeEpisodeId: "1066579768348800",
          title: "ONE PIECE HEROINES",
          longTitle: "航海王特别篇ONE PIECE HEROINES",
          durationSeconds: 1400,
          airDate: "2026-06-30",
        },
      ],
    },
    ijx52i2lw45t21t: {
      namespace: "tencent",
      canonicalId: "ijx52i2lw45t21t",
      title: "沙丘之子",
      year: 2003,
      mediaType: "movie",
      ...episodesOf([
        ["沙丘之子（上）(原声版)", 4990, "2010-01-01"],
        ["沙丘之子（中）(原声版)", 4968, "2010-01-01"],
        ["沙丘之子（下）(原声版)", 5008, "2010-01-01"],
        ["沙丘之子（上）(普通话版)", 4990, "2010-01-01"],
        ["沙丘之子（中）(普通话版)", 4968, "2010-01-01"],
        ["沙丘之子（下）(普通话版)", 5008, "2010-01-01"],
      ]),
    },
    mzc00200ljlpzr3: {
      namespace: "tencent",
      canonicalId: "mzc00200ljlpzr3",
      title: "五十公里桃花坞 第2季",
      year: 2022,
      mediaType: "tv",
      ...episodesOf([
        ["第1期：坞民齐聚海岛合睡大通铺，花式抢活内卷", 7646, "2022-06-19"],
        ["第2期上：郭麒麟回归，桃花坞联欢会开启", 4745, "2022-06-26"],
        ["第2期下：孟子义夸张翰版道明寺比王鹤棣演的好", 3972, "2022-06-26"],
        ["第3期：汪苏泷变卷王？坞民集体挑战海上睡觉", 6384, "2022-07-03"],
        ["第4期：沙滩运动会！宋丹丹王传君联手", 8225, "2022-07-10"],
        ["第5期：桃花坞维密秀！宋丹丹携新西游记霸气入场", 7085, "2022-07-17"],
        ["第6期上：王鹤棣为辣目争风吃醋，孟子义宋丹丹起冲突？", 4930, "2022-07-24"],
        ["第6期下：李雪琴徐志胜史上最伤感脱口秀引泪崩", 3837, "2022-07-24"],
        ["第7期上：三傻串吧开业！汪苏泷李雪琴650遇危机", 5175, "2022-07-31"],
        ["第7期下：海边音乐会！汪苏泷催泪新歌首唱", 3945, "2022-07-31"],
        ["第8期：宋丹丹回应尴尬9分钟，坞民水枪战玩儿嗨", 6892, "2022-08-07"],
        ["第9期：王鹤棣吃醋郭麒麟，徐志胜汪苏泷踹开导演门", 7656, "2022-08-14"],
        ["第10期：王鹤棣王传君凌晨大闹桃花坞惹哭宋丹丹", 8896, "2022-08-21"],
      ]),
    },
    // Listed live on 2026-12-29, for 9075185d, eece710f, 69eef0ab and acddf8ea (#612, #613).
    mzc00200eud1hc1: {
      namespace: "tencent",
      canonicalId: "mzc00200eud1hc1",
      title: "神话继续",
      year: 2025,
      mediaType: "movie",
      ...episodesOf([
        ["《神话继续》第一集", 1939, "2025-01-31"],
        ["《神话继续》第二集", 1442, "2025-02-01"],
        ["《神话继续》第三集", 1714, "2025-02-02"],
      ]),
    },
    "5362980047923600": {
      namespace: "iqiyi",
      canonicalId: "5362980047923600",
      title: "电影幕后纪录片《神话继续》第一集",
      year: 2025,
      mediaType: "movie",
      ...episodesOf([["电影幕后纪录片《神话继续》第一集", 1939, "2025-01-31"]]),
    },
    "3596610849008001": {
      namespace: "iqiyi",
      canonicalId: "3596610849008001",
      title: "2026北京春晚",
      year: 2026,
      mediaType: "tv",
      ...episodesOf([
        ["北京春晚(上)", 5018, "2026-02-17"],
        ["北京春晚(中)", 5276, "2026-02-17"],
        ["北京春晚(下)", 4853, "2026-02-17"],
      ]),
    },
    cadfc3bccbcc45009371: {
      namespace: "youku",
      canonicalId: "cadfc3bccbcc45009371",
      title: "北京广播电视台春节联欢晚会 2026",
      aliases: ["北京台春晚2026", "北京春晚2026"],
      year: 2026,
      mediaType: "tv",
      ...episodesOf([
        ["上： 肖战《岁岁年年》舞台首唱，刘宇宁檀健次齐聚献声", 7699, "2026-02-17"],
        ["下：周深唱尽岁月流转，金靖关晓彤王玉雯三美同台", 8496, "2026-02-17"],
        ["语言纯享：梗王宋小宝笑料十足，老朋友冯巩共贺新春", 7532, "2026-02-18"],
        ["歌舞纯享：凤凰传奇迎春纳福《拜新年》歌舞相声闹新春", 5173, "2026-02-18"],
        ["群访特辑上：回答你，北京到底有谁在！", 2073, "2026-02-17"],
        ["群访特辑下：人人从众！舞台快要站不下啦", 2704, "2026-02-17"],
      ]),
    },
  };
  const ADAPTERS = {
    bilibili: bilibiliAdapter,
    tencent: tencentAdapter,
    iqiyi: iqiyiAdapter,
    youku: youkuAdapter,
  };
  const SEASONS = [10, 13, 20, 20, 23, 24].map((count, i) => ({
    season: i + 1,
    episodeCount: count,
    airYear: 2021 + i,
  }));

  /** TMDB as the issues give it; 桃花坞 S2's episodes air with the collection's entries. */
  const tmdbStub =
    (movieTitle: string) =>
    (request: ExternalHttpRequest): ExternalHttpResponse => {
      const { url } = request;
      if (request.namespace === "douban" && url.includes("/35211578")) {
        return jsonResponse(url, {
          id: "35211578",
          title: "月薪娇妻 新春SP",
          original_title: "逃げるは恥だが役に立つ ガンバレ人類！新春スペシャル！！",
          aka: ["逃避虽可耻但有用 特别篇"],
          year: "2021",
          pubdate: ["2021-01-02(日本)"],
          type: "movie",
          subtype: "movie",
          is_tv: false,
          durations: ["122分钟"],
        });
      }
      if (request.namespace === "douban" && url.includes("/37234369")) {
        return jsonResponse(url, {
          id: "37234369",
          title: "神话继续",
          original_title: "",
          aka: ["《封神第二部》电影幕后纪录片"],
          year: "2025",
          pubdate: ["2025-01-31(中国大陆)"],
          type: "tv",
          subtype: "tv",
          is_tv: true,
          episodes_count: 3,
          durations: ["30分钟"],
        });
      }
      // A bare iQIYI video ID is looked up when submitted: a film is its own album.
      const iqiyiId = url.match(/\/video\/video\/baseinfo\/(5362980047923600|8052642132983201)$/);
      if (iqiyiId) {
        const id = Number(iqiyiId[1]);
        return jsonResponse(url, {
          code: "A00000",
          data: { tvId: id, albumId: id, channelId: 1 },
        });
      }
      if (url.includes("/movie/1659389")) {
        return jsonResponse(url, {
          id: 1659389,
          title: "海贼王：女英雄们的故事",
          original_title: "ONE PIECE HEROINES",
          release_date: "2026-07-05",
          runtime: 23,
          external_ids: { imdb_id: "tt41295042" },
        });
      }
      if (url.includes("/movie/1638161")) {
        return jsonResponse(url, {
          id: 1638161,
          title: "2026年北京卫视春节联欢晚会",
          original_title: "2026年北京卫视春节联欢晚会",
          release_date: "2026-02-17",
          runtime: 252,
          external_ids: { imdb_id: null },
        });
      }
      if (url.includes("/movie/960478")) {
        return jsonResponse(url, {
          id: 960478,
          title: movieTitle,
          original_title: "逃げるは恥だが役に立つ ガンバレ人類！新春スペシャル！！",
          release_date: "2021-01-02",
          runtime: 122,
          external_ids: { imdb_id: null },
        });
      }
      if (url.includes("/tv/9156/season/1")) {
        return jsonResponse(url, {
          episodes: [1, 2, 3].map((n) => ({
            episode_number: n,
            name: `第 ${n} 集`,
            air_date: `2003-03-${15 + n}`,
            runtime: 88,
          })),
        });
      }
      if (url.includes("/tv/9156")) {
        return jsonResponse(url, {
          id: 9156,
          name: "沙丘之子",
          original_name: "Frank Herbert's Children of Dune",
          first_air_date: "2003-03-16",
          seasons: [{ season_number: 1, episode_count: 3, air_date: "2003-03-16" }],
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      if (url.includes("/tv/126398/season/2")) {
        return jsonResponse(url, {
          episodes: collections.mzc00200ljlpzr3!.featureEpisodes.map((ep) => ({
            episode_number: ep.index,
            name: `第 ${ep.index} 集`,
            air_date: ep.airDate,
          })),
        });
      }
      if (url.includes("/tv/126398")) {
        return jsonResponse(url, {
          id: 126398,
          name: "五十公里桃花坞",
          original_name: "五十公里桃花坞",
          first_air_date: "2021-05-23",
          seasons: SEASONS.map((s) => ({
            season_number: s.season,
            episode_count: s.episodeCount,
            air_date: `${s.airYear}-05-23`,
          })),
          external_ids: { imdb_id: null, tvdb_id: null },
        });
      }
      return httpStub(request);
    };

  const start = async (
    namespace: "bilibili" | "tencent" | "iqiyi" | "youku",
    nativeId: string,
    { season = null as number | null, movieTitle = "逃避虽可耻但有用 新春特别篇", year = 0 } = {},
  ) => {
    let info: CollectionInfo = { ...collections[nativeId]!, ...(year ? { year } : {}) };
    const adapter = {
      ...ADAPTERS[namespace],
      fetchCollection: async () => ({ status: "found" as const, info }),
    };
    const model: ScriptedModel = (request) => {
      const turn = turnOf(request);
      if (turn === 0) {
        return reply(turn, [
          ["get_collection", { namespace, id: nativeId }],
          ...(season === null
            ? []
            : [["get_catalog_season", { season }] as [string, ModelToolCall["arguments"]]]),
        ]);
      }
      return reply(turn, [
        [
          "approve",
          {
            reasons: conflictCodes(request).map((code) => ({
              code,
              reason: "标题、年份、时长和播出日期与目录逐条核对一致",
            })),
          },
        ],
      ]);
    };
    const ctx = await setup(model, {}, createAdapterRegistry([adapter]), {}, tmdbStub(movieTitle));
    handles.push(ctx.testDb);
    const serve = (page: CollectionInfo) => {
      info = page;
    };
    return { ...ctx, serve };
  };
  /** A recheck of the approved association against the same page. */
  const recheck = async (ctx: Awaited<ReturnType<typeof start>>, nativeId: string) => {
    const db = ctx.testDb.writeDb;
    const { id } = await db
      .selectFrom("associations")
      .select("id")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    const { job } = await enqueueJob(db, {
      jobType: "invalidation_recheck",
      payload: { associationId: id },
      dedupeKey: `invalidation_recheck:${id}`,
      runAfter: T0,
    });
    await ctx.drain();
    return (await getJobById(db, job.id))!.result;
  };

  // The 豆瓣 entry stands for one that names the film 特别篇 only in its aliases.
  test.each(["tmdb:movie:960478", "douban:35211578"])(
    "逃避虽可耻但有用 新春特别篇 (%s): a TV film named 特别篇 is approved, and stays so on a recheck (#574)",
    async (targetExternalKey) => {
      const ctx = await start("bilibili", "ss37835");
      const id = await ctx.submit("ss37835", { targetExternalKey, segments: [] });
      await ctx.drain();
      expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toContain(
        "media_type_platform_category",
      );
      expect((await ctx.changeRequest(id)).status).toBe("approved");
      expect(await recheck(ctx, "ss37835")).toMatchObject({ outcome: "still_valid" });
    },
  );

  test("a film approved by its 豆瓣 entry's alias stays so once the media gains a TMDB ID (#574)", async () => {
    const ctx = await start("bilibili", "ss37835");
    const id = await ctx.submit("ss37835", { targetExternalKey: "douban:35211578", segments: [] });
    await ctx.drain();
    expect((await ctx.changeRequest(id)).status).toBe("approved");
    const { media_id } = await ctx.testDb.writeDb
      .selectFrom("associations")
      .select("media_id")
      .where("native_id", "=", "ss37835")
      .executeTakeFirstOrThrow();
    await ctx.testDb.writeDb
      .insertInto("associations")
      .values({
        media_id,
        namespace: "tmdb",
        native_id: "movie:960478",
        status: "confirmed",
        is_external_id: true,
        source: "sync",
      })
      .execute();
    expect(await recheck(ctx, "ss37835")).toMatchObject({ outcome: "still_valid" });
  });

  test("海贼王：女英雄们的故事: a film the platform labels 特别篇 is approved, and stays so on a recheck (#663)", async () => {
    const nativeId = "8052642132983201";
    const ctx = await start("iqiyi", nativeId);
    const id = await ctx.submit(nativeId, {
      targetExternalKey: "tmdb:movie:1659389",
      namespace: "iqiyi",
      segments: [],
    });
    await ctx.drain();
    expect(conflictCodes(ctx.outbound.modelRequests[0]!)).toEqual([
      "media_type_genre_channel",
      "title_mismatch",
    ]);
    expect(await ctx.changeRequest(id)).toMatchObject({
      status: "approved",
      evidence: { reviewAgent: { verdict: "approve", fallback: null } },
    });
    expect(await recheck(ctx, nativeId)).toMatchObject({ outcome: "still_valid" });
    const [only] = collections[nativeId]!.featureEpisodes;
    ctx.serve({
      ...collections[nativeId]!,
      featureEpisodes: [{ ...only!, title: "ONE PIECE FAN LETTER" }],
    });
    expect(await recheck(ctx, nativeId)).not.toMatchObject({ outcome: "still_valid" });
  });

  test("a 特别篇 of a film not named so stays a media_type_mismatch (#574)", async () => {
    const ctx = await start("bilibili", "ss37835", { movieTitle: "逃避虽可耻但有用" });
    const id = await ctx.submit("ss37835", {
      targetExternalKey: "tmdb:movie:960478",
      segments: [],
    });
    await ctx.drain();
    expect(await ctx.changeRequest(id)).toMatchObject({
      status: "rejected",
      evidence: {
        reviewAgent: {
          fallback: expect.stringContaining("non_overridable_conflict: media_type_mismatch"),
        },
      },
    });
  });

  test.each([
    { targetEpisodeStart: 1, status: "approved" },
    { targetEpisodeStart: 2, status: "rejected" },
  ])(
    "沙丘之子 from entry $targetEpisodeStart of its two language versions is $status (#575)",
    async ({ targetEpisodeStart, status }) => {
      const ctx = await start("tencent", "ijx52i2lw45t21t", { season: 1 });
      const id = await ctx.submit("ijx52i2lw45t21t", {
        targetExternalKey: "tmdb:tv:9156",
        namespace: "tencent",
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 3, targetEpisodeStart, baseline: "tmdb" },
        ],
      });
      await ctx.drain();
      expect((await ctx.changeRequest(id)).status).toBe(status);
      if (status === "approved") {
        expect(await recheck(ctx, "ijx52i2lw45t21t")).toMatchObject({ outcome: "still_valid" });
        // The page losing an entry of the version left unmapped is no longer what was approved.
        const page = collections.ijx52i2lw45t21t!;
        ctx.serve({
          ...page,
          featureEpisodeCount: 5,
          featureEpisodes: page.featureEpisodes.slice(0, 5),
        });
        expect(await recheck(ctx, "ijx52i2lw45t21t")).toMatchObject({
          outcome: "content_mismatch",
        });
      }
    },
  );

  test.each([
    { namespace: "tencent" as const, nativeId: "mzc00200eud1hc1", episodeEnd: 3 },
    { namespace: "iqiyi" as const, nativeId: "5362980047923600", episodeEnd: 1 },
  ])(
    "神话继续 S1 E1–$episodeEnd on $namespace, filed as films, is approved and stays so on a recheck (#612)",
    async ({ namespace, nativeId, episodeEnd }) => {
      const ctx = await start(namespace, nativeId, { season: 1 });
      const id = await ctx.submit(nativeId, {
        targetExternalKey: "douban:37234369",
        namespace,
        segments: [
          { season: 1, episodeStart: 1, episodeEnd, targetEpisodeStart: 1, baseline: "douban" },
        ],
      });
      await ctx.drain();
      expect((await ctx.changeRequest(id)).status).toBe("approved");
      expect(await recheck(ctx, nativeId)).toMatchObject({ outcome: "still_valid" });
    },
  );

  test("神话继续 under a page title that is only its 豆瓣 alias stays approved on a recheck (#612)", async () => {
    const ctx = await start("tencent", "mzc00200eud1hc1", { season: 1 });
    ctx.serve({ ...collections.mzc00200eud1hc1!, title: "《封神第二部》电影幕后纪录片" });
    const id = await ctx.submit("mzc00200eud1hc1", {
      targetExternalKey: "douban:37234369",
      namespace: "tencent",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 3, targetEpisodeStart: 1, baseline: "douban" },
      ],
    });
    await ctx.drain();
    expect((await ctx.changeRequest(id)).status).toBe("approved");
    expect(await recheck(ctx, "mzc00200eud1hc1")).toMatchObject({ outcome: "still_valid" });
  });

  test.each([
    { namespace: "iqiyi" as const, nativeId: "3596610849008001" },
    { namespace: "youku" as const, nativeId: "cadfc3bccbcc45009371" },
  ])(
    "2026北京春晚 in parts on $namespace is approved and stays so on a recheck (#613)",
    async ({ namespace, nativeId }) => {
      const ctx = await start(namespace, nativeId);
      const id = await ctx.submit(nativeId, {
        targetExternalKey: "tmdb:movie:1638161",
        namespace,
        segments: [],
      });
      await ctx.drain();
      expect((await ctx.changeRequest(id)).status).toBe("approved");
      expect(await recheck(ctx, nativeId)).toMatchObject({ outcome: "still_valid" });
      // A page that lost a part is no longer the event approved.
      const page = collections[nativeId]!;
      ctx.serve({
        ...page,
        featureEpisodeCount: page.featureEpisodeCount! - 1,
        featureEpisodes: page.featureEpisodes.slice(1),
      });
      expect(await recheck(ctx, nativeId)).toMatchObject({ outcome: "content_mismatch" });
    },
  );

  // `year` 2021 (a platform's upload or series year) leaves the gate a conflict for the model.
  test.each([
    { name: "at the gate", year: 2022, seasons: SEASONS, status: "approved", reviewed: false },
    { name: "in review", year: 2021, seasons: SEASONS, status: "approved", reviewed: true },
    {
      name: "not where the media counts its seasons otherwise",
      year: 2022,
      seasons: SEASONS.map((s) => (s.season === 2 ? { ...s, episodeCount: 10 } : s)),
      status: "rejected",
      reviewed: true,
    },
  ])(
    "五十公里桃花坞 S2 counted in Douban is checked against TMDB's parts $name (#573)",
    async ({ year, seasons, status, reviewed }) => {
      const ctx = await start("tencent", "mzc00200ljlpzr3", { season: 2, year });
      const db = ctx.testDb.writeDb;
      const media = await db
        .insertInto("media")
        .values({
          type: "tv",
          baseline: "douban",
          title: "五十公里桃花坞6",
          original_title: "五十公里桃花坞",
          year: 2026,
          seasons: JSON.stringify(seasons),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("associations")
        .values({
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:126398",
        })
        .execute();
      const id = await ctx.submit("mzc00200ljlpzr3", {
        targetExternalKey: "tmdb:tv:126398",
        namespace: "tencent",
        segments: [
          {
            season: 2,
            episodeStart: 1,
            episodeEnd: 10,
            targetEpisodeStart: 1,
            baseline: "douban",
          },
        ],
      });
      // The media's own count bounds a submission: the request reads as c033aee3 did.
      await db
        .updateTable("change_requests")
        .set({
          segments: JSON.stringify([
            {
              season: 2,
              episodeStart: 1,
              episodeEnd: 13,
              targetEpisodeStart: 1,
              baseline: "douban",
              nonLinear: false,
              needsReview: false,
            },
          ]),
        })
        .where("id", "=", id)
        .execute();
      await ctx.drain();
      const cr = await ctx.changeRequest(id);
      expect(cr.status).toBe(status);
      expect(ctx.outbound.modelRequests.length > 0).toBe(reviewed);
      if (status === "rejected") {
        expect(cr.evidence).toMatchObject({
          reviewAgent: { fallback: "segment_split_installment_unverified" },
        });
      }
    },
  );
});
