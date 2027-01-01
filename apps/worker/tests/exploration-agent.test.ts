import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  createChangeRequest,
  deriveExplorationTaskId,
  EVIDENCE_CHECK_JOB_TYPE,
  EXPLORATION_AGENT_USER_ID,
  EXPLORATION_JOB_TYPE,
  ensureExplorationAgentUser,
  getExplorationTargetNamespaces,
  createDefaultAdapterRegistry,
  ensureReviewAgentUser,
  listDemands,
  scheduleExplorationJobs,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type ModelInvocationRequest,
  type ModelInvocationResponse,
  type ModelToolCall,
} from "@media-ref/core";
import { createFakeOutboundClient, premieredOn } from "./bilibili-premiere.ts";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { sql } from "kysely";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import { DOUBAN_API } from "@media-ref/core";

// A test key, and no pacing delays against the fake Douban.
DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// Exploration agent (ADR 0002): discovery → fast path / model judge → gate.

const T0 = new Date("2026-11-24T01:00:00.000Z");

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function bilibiliEpisodes(count: number, idBase: number) {
  const episodes: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= count; i += 1) {
    episodes.push({
      id: idBase + i,
      title: String(i),
      long_title: `第${i}话`,
      badge: "",
      badge_type: 0,
      section_type: 0,
      duration: 1435000,
    });
  }
  return episodes;
}

const BILIBILI_SEASONS: Record<string, Record<string, unknown>> = {
  "34430": {
    season_id: 34430,
    title: "咒术回战",
    season_title: "第一季",
    jp_title: "呪術廻戦",
    type: 1,
    total: 24,
    ...premieredOn("2020-10-03 01:25:00"),
    episodes: bilibiliEpisodes(24, 341200),
  },
  // A dubbed copy of season 1: its title marks the dub, so the gate holds it for review.
  "34431": {
    season_id: 34431,
    title: "咒术回战（中配）",
    jp_title: "呪術廻戦",
    type: 1,
    total: 24,
    ...premieredOn("2020-10-03 01:25:00"),
    episodes: bilibiliEpisodes(24, 343200),
  },
  // Another album of season 1 with nothing marking it: passes the same check as ss34430.
  "34432": {
    season_id: 34432,
    title: "咒术回战（港澳台）",
    jp_title: "呪術廻戦",
    type: 1,
    total: 24,
    ...premieredOn("2020-10-03 01:25:00"),
    episodes: bilibiliEpisodes(24, 344200),
  },
  "45574": {
    season_id: 45574,
    title: "咒术回战 第二季",
    season_title: "第二季",
    jp_title: "呪術廻戦",
    type: 1,
    total: 23,
    ...premieredOn("2023-07-06 23:56:00"),
    episodes: bilibiliEpisodes(23, 750100),
  },
  // A film (type 2): never season 1 of the series, whatever the segments say.
  "34600": {
    season_id: 34600,
    title: "咒术回战 0",
    jp_title: "劇場版 呪術廻戦 0",
    type: 2,
    total: 1,
    ...premieredOn("2021-12-24 00:00:00"),
    episodes: bilibiliEpisodes(1, 346000),
  },
  // A long collection: get_collection lists it in windows of 80.
  "34500": {
    season_id: 34500,
    title: "咒术回战 合集",
    jp_title: "呪術廻戦",
    type: 1,
    total: 100,
    ...premieredOn("2020-10-03 01:25:00"),
    episodes: bilibiliEpisodes(100, 345000),
  },
};

interface StubOptions {
  /**
   * 360kan rows as `[titleTxt, year, bilibili id]` (`34430` → `ss34430`, `ep1` → an episode link);
   * null = 360kan answers HTTP 500.
   */
  kan360Rows: Array<[string, string, string]> | null;
  /** iQIYI search answers HTTP 500 (a failing discovery source). */
  failIqiyiSearch?: boolean;
  /** bilibili season ids the Douban subject lists under "where to watch". */
  doubanBilibili?: string[];
  /** The platform demand's season (default 1). */
  demandSeason?: number;
  /** TMDB fails the requested season's first-episode IMDb lookup. */
  failSeasonImdb?: boolean;
}

function createHttpStub({
  kan360Rows,
  failIqiyiSearch,
  doubanBilibili = [],
  failSeasonImdb,
}: StubOptions) {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const url = new URL(request.url);
    if (failSeasonImdb && url.pathname.endsWith("/episode/1/external_ids")) {
      return jsonResponse(request.url, {}, 500);
    }
    const tmdbSeason = url.pathname.match(/\/tv\/95479\/season\/(\d+)$/);
    if (request.namespace === "tmdb" && tmdbSeason?.[1] === "3") {
      // A long season: 100 episodes.
      return jsonResponse(request.url, {
        season_number: 3,
        episodes: Array.from({ length: 100 }, (_, i) => ({
          episode_number: i + 1,
          name: `第${i + 1}集`,
          air_date: "2024-01-01",
        })),
      });
    }
    if (request.namespace === "tmdb" && tmdbSeason) {
      // Season 2's episode list is down: the tool falls back to count and year.
      return tmdbSeason[1] === "2"
        ? jsonResponse(request.url, {}, 500)
        : jsonResponse(request.url, {
            season_number: Number(tmdbSeason[1]),
            episodes: [
              { episode_number: 1, name: "两面宿傩", air_date: "2020-10-03" },
              { episode_number: 2, name: "为了自己", air_date: null },
            ],
          });
    }
    if (request.namespace === "tmdb" && request.url.includes("/tv/95479")) {
      return jsonResponse(request.url, {
        id: 95479,
        name: "咒术回战",
        original_name: "呪術廻戦",
        first_air_date: "2020-10-03",
        seasons: [
          { season_number: 1, episode_count: 24, air_date: "2020-10-03" },
          { season_number: 2, episode_count: 23, air_date: "2023-07-06" },
        ],
        external_ids: { imdb_id: "tt12343534", tvdb_id: 377543 },
      });
    }
    if (request.namespace === "trakt") {
      return jsonResponse(request.url, []);
    }
    if (url.hostname === "api.so.360kan.com") {
      if (kan360Rows === null) {
        return jsonResponse(request.url, {}, 500);
      }
      return jsonResponse(request.url, {
        code: 0,
        data: {
          longData: {
            rows: kan360Rows.map(([titleTxt, year, ssid]) => ({
              titleTxt,
              year,
              playlinks: {
                bilibili: `https://www.bilibili.com/bangumi/play/${ssid.startsWith("ep") ? ssid : `ss${ssid}`}`,
              },
            })),
          },
        },
      });
    }
    if (url.hostname === "frodo.douban.com" && url.pathname.startsWith("/api/v2/subject/")) {
      return jsonResponse(request.url, {
        title: "咒术回战",
        year: "2020",
        is_tv: true,
        episodes_count: 24,
        vendors: doubanBilibili.map((ssid) => ({
          id: "bilibili",
          url: `https://www.bilibili.com/bangumi/play/ss${ssid}`,
        })),
      });
    }
    if (url.pathname === "/api/v2/search/subjects") {
      return jsonResponse(request.url, { subjects: { items: [] } });
    }
    if (url.hostname === "search.youku.com") {
      return jsonResponse(request.url, { message: "success", pageComponentList: [] });
    }
    if (url.hostname === "search.video.iqiyi.com") {
      if (failIqiyiSearch) {
        return jsonResponse(request.url, {}, 500);
      }
      return jsonResponse(request.url, { code: "A00000", data: { code: 0, docinfos: [] } });
    }
    if (request.url.startsWith("https://api.bilibili.com/pgc/view/web/season?ep_id=")) {
      return jsonResponse(request.url, {}, 503);
    }
    if (request.url.startsWith("https://api.bilibili.com/pgc/view/web/season?season_id=")) {
      const season = BILIBILI_SEASONS[url.searchParams.get("season_id") ?? ""];
      return season
        ? jsonResponse(request.url, { code: 0, message: "success", result: season })
        : jsonResponse(request.url, { code: -404, message: "啥都木有" });
    }
    throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
  };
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

/** Namespaces the agent session still has to conclude, read from the mark_not_found tool. */
function openNamespaces(request: ModelInvocationRequest): string[] {
  const tool = request.tools?.find((t) => t.name === "mark_not_found");
  return (tool?.parameters as { properties: { namespace: { enum: string[] } } }).properties
    .namespace.enum;
}

/**
 * A model that, shown a mapping's gate conflicts, submits it again unchanged (sending it to the
 * review agent), as tests written before the submit-time gate expect.
 */
function insistingOnGate(
  model: (request: ModelInvocationRequest) => ModelInvocationResponse,
): (request: ModelInvocationRequest) => ModelInvocationResponse {
  return (request) => {
    const lastAssistant = request.messages.findLastIndex((m) => m.role === "assistant");
    const sentBack = request.messages
      .slice(lastAssistant + 1)
      .filter((m) => m.role === "tool" && m.content.includes('"GATE_CONFLICTS"'));
    const calls = request.messages[lastAssistant]?.toolCalls ?? [];
    const again = sentBack.flatMap((m) => calls.filter((c) => c.id === m.toolCallId));
    return again.length > 0
      ? {
          content: null,
          toolCalls: again.map((c) => ({ ...c, id: `${c.id}_again` })),
          model: "test-model",
        }
      : model(request);
  };
}

/** A model that concludes every open namespace as not found in one turn. */
function markAllNotFound(request: ModelInvocationRequest): ModelInvocationResponse {
  return {
    content: null,
    toolCalls: openNamespaces(request).map((namespace, i) => ({
      id: `call_nf_${i}`,
      name: "mark_not_found",
      arguments: { namespace, reason: "no match" },
    })),
    model: "test-model",
    usage: { inputTokens: 1000, outputTokens: 50 },
  };
}

describe("Exploration agent: discover → judge → gate", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()?.cleanup();
    }
  });

  /** JJK media with TMDB + IMDb IDs and an open season-1 platform demand. */
  async function setup(
    stub: StubOptions,
    invokeModel: (request: ModelInvocationRequest) => ModelInvocationResponse = markAllNotFound,
    explorationAgent: Record<string, unknown> = {},
    callWebTool?: (name: string, args: Record<string, unknown>) => string,
  ) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "咒术回战",
        original_title: "呪術廻戦",
        year: 2020,
        seasons: JSON.stringify([
          { season: 1, episodeCount: 24, airYear: 2020 },
          { season: 2, episodeCount: 23, airYear: 2023 },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values([
        {
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:95479",
        },
        {
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "imdb",
          native_id: "tt12343534",
        },
      ])
      .execute();
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: stub.demandSeason ?? 1,
        namespace_group: "platform",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    const outbound = createFakeOutboundClient({
      fetchExternal: createHttpStub(stub),
      invokeModel: insistingOnGate(invokeModel),
      ...(callWebTool ? { callWebTool } : {}),
    });
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 }, explorationAgent },
      now: () => T0,
    });

    await worker.scheduled(createScheduledController(T0));
    expect(emitted.map((m) => m.jobType)).toEqual([EXPLORATION_JOB_TYPE]);
    const explorationMessage = emitted[0]!;
    emitted.length = 0;
    const explore = () => worker.queue(createQueueBatch([explorationMessage]));
    return { testDb, mediaId: media.id, outbound, worker, emitted, explore, explorationMessage };
  }

  const platformCount = getExplorationTargetNamespaces(
    createDefaultAdapterRegistry(),
    "platform",
  ).length;
  // Mango has no search: with no candidate it is left unchecked, not recorded as not found (#346).
  const checkedPlatformCount = platformCount - 1;

  /** The exploration job's outcome for Mango. */
  async function mgtvOutcome(testDb: TestDbHandle) {
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .executeTakeFirstOrThrow();
    return (job.result?.platformOutcomes as Array<{ namespace: string }> | undefined)?.find(
      (o) => o.namespace === "mgtv",
    );
  }

  test("every platform with fetchCollection is a target, not only the searchable ones", () => {
    expect(getExplorationTargetNamespaces(createDefaultAdapterRegistry(), "platform")).toEqual([
      "bilibili",
      "iqiyi",
      "mgtv",
      "tencent",
      "youku",
    ]);
  });

  test("fast path: one discovered candidate that passes the gate is submitted without the model, then approved", async () => {
    const { testDb, mediaId, outbound, worker, emitted, explore, explorationMessage } = await setup(
      {
        kan360Rows: [["咒术回战", "2020", "34430"]],
      },
    );

    expect((await explore()).completed).toBe(1);
    // bilibili is settled without the model; one session turn concludes the other platforms.
    expect(outbound.modelRequests).toHaveLength(1);
    expect(openNamespaces(outbound.modelRequests[0]!)).toEqual([
      "iqiyi",
      "mgtv",
      "tencent",
      "youku",
    ]);

    const taskId = await deriveExplorationTaskId(
      explorationMessage.jobId,
      "bilibili",
      platformCount,
    );
    const crs = await testDb.readDb.selectFrom("change_requests").selectAll().execute();
    expect(crs).toHaveLength(1);
    expect(crs[0]).toMatchObject({
      task_id: taskId,
      native_id: "ss34430",
      submitter_type: "agent",
      submitter_user_id: EXPLORATION_AGENT_USER_ID,
      variant_description: "原声",
      status: "pending_evidence",
    });

    // The agent found nothing on the other platforms while every source answered: absence.
    const checks = await testDb.readDb
      .selectFrom("platform_checks")
      .select(["platform", "status"])
      .orderBy("platform")
      .execute();
    expect(checks).toEqual([
      { platform: "iqiyi", status: "not_found" },
      { platform: "tencent", status: "not_found" },
      { platform: "youku", status: "not_found" },
    ]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("awaiting_review");

    // The real Evidence Gate accepts what the fast path predicted, and the demand is fulfilled.
    await worker.scheduled(createScheduledController(T0));
    expect(emitted.map((m) => m.jobType)).toEqual([EVIDENCE_CHECK_JOB_TYPE]);
    expect((await worker.queue(createQueueBatch(emitted))).completed).toBe(1);
    const approved = await testDb.readDb
      .selectFrom("change_requests")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(approved.status).toBe("approved");
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("a transient demand waits an hour, and the next job does not resubmit a platform under review", async () => {
    // bilibili is submitted on the fast path; iQIYI search fails, so the demand is transient.
    const { testDb, mediaId, outbound, worker, emitted, explore } = await setup({
      kan360Rows: [["咒术回战", "2020", "34430"]],
      failIqiyiSearch: true,
    });
    await explore();
    const demand = (await listDemands(testDb.readDb, { mediaId }))[0]!;
    expect(demand.status).toBe("open");
    expect(new Date(demand.nextEligibleAt).getTime() - T0.getTime()).toBe(60 * 60 * 1000);

    // An hour later the demand runs again while the bilibili submission is still unchecked.
    const later = new Date(T0.getTime() + 60 * 60 * 1000);
    const again = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 } },
      now: () => later,
    });
    emitted.length = 0;
    await again.scheduled(createScheduledController(later));
    expect(emitted.map((m) => m.jobType)).toContain(EXPLORATION_JOB_TYPE);
    await again.queue(createQueueBatch(emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE)));

    const crs = await testDb.readDb.selectFrom("change_requests").select("namespace").execute();
    expect(crs).toEqual([{ namespace: "bilibili" }]);
    worker;
  });

  test("an identical request another run left pending answers this platform instead of an error", async () => {
    const { testDb, mediaId, outbound, explore } = await setup({
      kan360Rows: [["咒术回战", "2020", "34430"]],
    });
    await explore();
    // The fast path's request now belongs to another run (another demand of the same media).
    const first = await testDb.writeDb
      .updateTable("change_requests")
      .set({ demand_id: null, task_id: null })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .updateTable("demands")
      .set({ status: "open", next_eligible_at: T0 })
      .where("media_id", "=", mediaId)
      .execute();

    const later = new Date(T0.getTime() + 60_000);
    const emitted: JobQueueMessage[] = [];
    const again = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, exploration: { dailyBudget: 10 } },
      now: () => later,
    });
    await again.scheduled(createScheduledController(later));
    await again.queue(createQueueBatch(emitted.filter((m) => m.jobType === EXPLORATION_JOB_TYPE)));

    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual([
      { id: first.id },
    ]);
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    expect(job.result?.platformOutcomes).toContainEqual(
      expect.objectContaining({
        namespace: "bilibili",
        status: "submitted",
        changeRequestId: first.id,
        reason: "duplicate_of_pending_request",
      }),
    );
  });

  /** Season 1 shortened to 23 episodes, so season 2's collection (ss45574, 2023, 23 eps) fits it. */
  async function setSeasonOneLength(testDb: TestDbHandle, mediaId: string) {
    await testDb.writeDb
      .updateTable("media")
      .set({
        seasons: JSON.stringify([
          { season: 1, episodeCount: 23, airYear: 2020 },
          { season: 2, episodeCount: 23, airYear: 2023 },
        ]),
      })
      .where("id", "=", mediaId)
      .execute();
  }

  test("another season's collection with the same episode count is not fast-pathed as this season", async () => {
    const { testDb, mediaId, outbound, explore } = await setup({
      kan360Rows: [["咒术回战 第二季", "2023", "45574"]],
    });
    await setSeasonOneLength(testDb, mediaId);

    await explore();

    // Step 1 alone matched season 2's year and count; the full gate sees 2023 ≠ season 1's 2020.
    expect(outbound.modelRequests.length).toBeGreaterThan(0);
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual([]);
  });

  test.each([
    {
      name: "refused when it takes the positions another season holds",
      held: { episode_end: null },
      submitted: undefined,
      error: "ALREADY_MAPPED_TO_OTHER_SEASON",
      mappedInPrompt: true,
    },
    {
      name: "accepted on the positions another season leaves free",
      held: { episode_end: 10 },
      submitted: [{ season: 1, episodeStart: 1, episodeEnd: 13, targetEpisodeStart: 11 }],
      error: undefined,
      mappedInPrompt: true,
    },
    // #306: older Douban-seeded data put 「大江大河2」's collections on the TMDB-baseline series as
    // their own `season 1 / douban`. Another baseline's season 2 is not this media's season 2:
    // the submission goes on, and the conflict check at review replaces the old mapping.
    {
      name: "accepted when the season it holds is in another baseline",
      held: { episode_end: null, baseline: "douban" as const },
      submitted: undefined,
      error: undefined,
      mappedInPrompt: false,
    },
  ])(
    "a collection already holding another season of the media: $name",
    async ({ held, submitted, error, mappedInPrompt }) => {
      const replies: unknown[] = [];
      const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
        const tools = request.messages.filter((m) => m.role === "tool");
        if (tools.length === 0) {
          return {
            content: null,
            toolCalls: [
              {
                id: "call_s",
                name: "submit_mapping",
                arguments: {
                  namespace: "bilibili",
                  canonicalId: "ss45574",
                  ...(submitted ? { segments: submitted } : {}),
                },
              },
            ],
            model: "test-model",
          };
        }
        replies.push(JSON.parse(tools.at(-1)!.content));
        return markAllNotFound(request);
      };
      const { testDb, mediaId, outbound, explore } = await setup(
        { kan360Rows: [["咒术回战 第二季", "2023", "45574"]] },
        invokeModel,
      );
      await setSeasonOneLength(testDb, mediaId);
      const variant = await testDb.writeDb
        .insertInto("variants")
        .values({ media_id: mediaId, platform: "bilibili", description: "原声", is_default: true })
        .returning("id")
        .executeTakeFirstOrThrow();
      const assoc = await testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "bilibili",
          native_id: "ss45574",
          status: "confirmed",
          variant_id: variant.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await testDb.writeDb
        .insertInto("segments")
        .values({
          association_id: assoc.id,
          season: 2,
          episode_start: 1,
          target_episode_start: 1,
          baseline: "tmdb",
          ...held,
        })
        .execute();

      await explore();

      const prompt = outbound.modelRequests[0]!.messages.find((m) => m.role === "user")!.content;
      if (mappedInPrompt) expect(prompt).toContain('"alreadyMappedToSeasons"');
      else expect(prompt).not.toContain('"alreadyMappedToSeasons"');
      const requests = await testDb.readDb.selectFrom("change_requests").select("id").execute();
      if (error) {
        expect(replies).toMatchObject([{ ok: false, error }]);
        expect(requests).toEqual([]);
      } else {
        expect(replies).toMatchObject([{ ok: true }]);
        expect(requests).toHaveLength(1);
      }
    },
  );

  test("a failed season IMDb lookup keeps the platforms' absence inconclusive", async () => {
    const platformChecks = async (failSeasonImdb: boolean) => {
      const { testDb, explore } = await setup({ kan360Rows: [], demandSeason: 2, failSeasonImdb });
      await explore();
      return testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    };
    // Every source answered and the season's Douban subject was checked: absence is recorded.
    expect(await platformChecks(false)).toHaveLength(checkedPlatformCount);
    // Discovery read only the series subject (season 1's): nothing is recorded as absent.
    expect(await platformChecks(true)).toEqual([]);
  });

  test("redelivered job does not submit twice", async () => {
    const { testDb, explore } = await setup({ kan360Rows: [["咒术回战", "2020", "34430"]] });
    await explore();
    await explore();
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toHaveLength(
      1,
    );
  });

  test("judge: the model may only submit fetched candidates, with segments inside the fetched episodes", async () => {
    const replies: unknown[] = [];
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const toolMessages = request.messages.filter((m) => m.role === "tool");
      replies.splice(0, replies.length, ...toolMessages.map((m) => JSON.parse(m.content)));
      const submit = (args: ModelToolCall["arguments"]) => ({
        content: null,
        toolCalls: [
          {
            id: `call_${toolMessages.length}`,
            name: "submit_mapping",
            arguments: { namespace: "bilibili", ...args },
          },
        ],
        model: "test-model",
      });
      if (toolMessages.length === 0) {
        return submit({ canonicalId: "ss99999" });
      }
      if (toolMessages.length === 1) {
        return submit({
          canonicalId: "ss34430",
          segments: [{ season: 1, episodeStart: 1, episodeEnd: 30, targetEpisodeStart: 1 }],
        });
      }
      if (toolMessages.length === 2) {
        return submit({ canonicalId: "ss34430" });
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup(
      {
        kan360Rows: [
          ["咒术回战", "2020", "34430"],
          ["咒术回战（港澳台）", "2020", "34432"],
        ],
      },
      invokeModel,
    );

    await explore();

    // Two fetched candidates both pass → no fast path; the prompt lists exactly those two.
    const prompt = outbound.modelRequests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(prompt).toContain('"canonicalId": "ss34430"');
    expect(prompt).toContain('"canonicalId": "ss34432"');
    expect(outbound.modelRequests).toHaveLength(4);
    // All turns of one job share one session (routing stickiness).
    const sessions = new Set(outbound.modelRequests.map((r) => r.sessionId));
    expect(sessions.size).toBe(1);
    expect([...sessions][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(replies.slice(0, 3)).toMatchObject([
      { ok: false, error: "UNKNOWN_CANDIDATE" },
      { ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION" },
      { ok: true },
    ]);
    const crs = await testDb.readDb.selectFrom("change_requests").select("native_id").execute();
    expect(crs).toEqual([{ native_id: "ss34430" }]);
  });

  // #130: a seeded subject's links go first among all candidates; a confirmed subject's links
  // are the only candidates on the platforms it lists.
  test.each([
    ["seed_unconfirmed", ["34430", "34431", "45574", "34500"]],
    ["confirmed", ["34430"]],
  ] as const)(
    "a %s Douban subject's link wins the fast path over search hits (#130)",
    async (status, fetched) => {
      // Five search-like candidates come first, one of them a dub.
      const { testDb, mediaId, outbound, explore } = await setup({
        kan360Rows: [
          ["咒术回战（中配）", "2020", "34431"],
          ["咒术回战", "2020", "45574"],
          ["咒术回战", "2020", "34500"],
          ["咒术回战", "2020", "90001"],
          ["咒术回战", "2020", "90002"],
        ],
        doubanBilibili: ["34430"],
      });
      await testDb.writeDb
        .insertInto("associations")
        .values({ media_id: mediaId, namespace: "douban", native_id: "33376700", status })
        .execute();

      await explore();

      const bilibiliFetches = outbound.httpRequests
        .map((r) => new URL(r.url))
        .filter((u) => u.hostname === "api.bilibili.com" && u.searchParams.has("season_id"))
        .map((u) => u.searchParams.get("season_id"));
      expect(bilibiliFetches).toEqual(fetched);
      expect(openNamespaces(outbound.modelRequests[0]!)).not.toContain("bilibili");
      const crs = await testDb.readDb
        .selectFrom("change_requests")
        .select("native_id")
        .where("namespace", "=", "bilibili")
        .execute();
      expect(crs).toEqual([{ native_id: "ss34430" }]);
    },
  );

  test("a failing discovery source makes candidate-less platforms transient, never not_found", async () => {
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: null });

    await explore();

    // The agent still looks, but its "not found" while a source failed is not evidence.
    expect(outbound.modelRequests).toHaveLength(1);
    expect(await testDb.readDb.selectFrom("platform_checks").select("id").execute()).toEqual([]);
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual([]);
    const demand = (await listDemands(testDb.readDb, { mediaId }))[0]!;
    expect(demand.status).toBe("open");
    expect(demand.notFoundCount).toBe(0);
    // The outcome names the failing source, so re-runs can be traced to it.
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .executeTakeFirstOrThrow();
    expect(job.result?.platformOutcomes).toContainEqual(
      expect.objectContaining({
        status: "transient_error",
        reason: "discovery_source_error: 360kan: http_500",
      }),
    );
  });

  test("all sources answer with nothing: every platform is not_found and the demand backs off", async () => {
    const { testDb, mediaId, explore } = await setup({ kan360Rows: [] });

    await explore();

    const checks = await testDb.readDb
      .selectFrom("platform_checks")
      .select("platform")
      .orderBy("platform")
      .execute();
    // Mango, with no candidate and no search, was not looked through: it is not recorded (#346).
    expect(checks.map((c) => c.platform)).toEqual(["bilibili", "iqiyi", "tencent", "youku"]);
    expect(await mgtvOutcome(testDb)).toMatchObject({ status: "not_found", unsearched: true });
    const demand = (await listDemands(testDb.readDb, { mediaId }))[0]!;
    expect(demand.status).toBe("not_found");
    expect(demand.notFoundCount).toBe(1);
  });

  describe("earlier submissions as candidates (#346)", () => {
    /** 左宗棠收复新疆's Mango collection, as the JJK target's season 1 (24 episodes, 2020). */
    function mgtvStub(collections: Record<string, { year: number } | "delisted">) {
      return (request: ExternalHttpRequest): ExternalHttpResponse | null => {
        if (request.namespace !== "mgtv") return null;
        const url = new URL(request.url);
        const cid = url.searchParams.get("collection_id") ?? url.searchParams.get("cid") ?? "";
        const collection = collections[cid];
        if (!collection || collection === "delisted") {
          return jsonResponse(request.url, { code: 404, msg: "合集不存在", data: null });
        }
        if (url.pathname === "/video/info") {
          return jsonResponse(request.url, {
            code: 200,
            data: {
              info: {
                clipId: cid,
                clipName: "咒术回战",
                fstlvlId: "2",
                fstlvlType: "电视剧",
                detail: { releaseTime: `${collection.year}-10-03` },
              },
            },
          });
        }
        return jsonResponse(request.url, {
          code: 200,
          data: {
            total: 24,
            count: 24,
            total_page: 1,
            info: { title: "咒术回战", type: "电视剧" },
            list: Array.from({ length: 24 }, (_, i) => ({
              video_id: String(9000 + i),
              clip_id: cid,
              t1: String(i + 1),
              t2: "",
              t3: `第${i + 1}集`,
              ts: `${collection.year}-10-03 20:00:00`,
              time: "24:00",
              url: `/b/${cid}/${9000 + i}.html`,
              isIntact: "1",
              contentType: "0",
            })),
          },
        });
      };
    }

    async function setupWithEarlierRequest(
      conflictReason: string,
      collections: Record<string, { year: number } | "delisted">,
      invokeModel?: (request: ModelInvocationRequest) => ModelInvocationResponse,
      onMergedMedia = false,
      /** Later requests for the same collection and season, oldest first. */
      laterRequests: Array<{
        status: "rejected" | "approved" | "pending_evidence";
        conflictReason: string | null;
      }> = [],
    ) {
      const run = await setup({ kan360Rows: [] }, invokeModel);
      const fetch = run.outbound.fetchExternal.bind(run.outbound);
      const mgtv = mgtvStub(collections);
      const mgtvRequests: ExternalHttpRequest[] = [];
      run.outbound.fetchExternal = async (request) => {
        if (request.namespace === "mgtv") mgtvRequests.push(request);
        return mgtv(request) ?? fetch(request);
      };
      const userId = await ensureExplorationAgentUser(run.testDb.writeDb);
      let mediaId = run.mediaId;
      if (onMergedMedia) {
        // A duplicate media later merged into the target: its requests count as the target's.
        const merged = await run.testDb.writeDb
          .insertInto("media")
          .values({
            type: "tv",
            baseline: "douban",
            title: "咒术回战",
            year: 2020,
            seasons: JSON.stringify([{ season: 1, episodeCount: 24, airYear: 2020 }]),
            merged_into_media_id: run.mediaId,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        mediaId = merged.id;
      }
      // The agent's own earlier submission, filed under the Douban baseline before the switch.
      const requests = [{ status: "rejected" as const, conflictReason }, ...laterRequests];
      await run.testDb.writeDb
        .insertInto("change_requests")
        .values(
          requests.map(({ status, conflictReason }, i) => ({
            status,
            created_at: new Date(T0.getTime() - (requests.length - i) * 3_600_000),
            submitter_user_id: userId,
            submitter_type: "agent",
            media_id: mediaId,
            target_external_key: `media:${mediaId}`,
            namespace: "mgtv",
            raw_native_id: "777513",
            native_id: "777513",
            segments: JSON.stringify([
              {
                season: 1,
                episodeStart: 1,
                episodeEnd: null,
                targetEpisodeStart: 1,
                baseline: "douban",
                nonLinear: true,
                needsReview: false,
              },
            ]),
            conflict_reason: conflictReason,
            decision_reason: conflictReason && `无法确认这条对应：${conflictReason}`,
            reviewed_at: status === "pending_evidence" ? null : T0,
          })),
        )
        .execute();
      return { ...run, mgtvRequests };
    }

    test("a collection rejected only for an unverified finale is a candidate again, and submitted (左宗棠收复新疆)", async () => {
      const { testDb, mgtvRequests, explore } = await setupWithEarlierRequest(
        "season_finale_unverified",
        { "777513": { year: 2020 } },
      );

      await explore();

      expect(mgtvRequests.length).toBeGreaterThan(0);
      const crs = await testDb.readDb
        .selectFrom("change_requests")
        .select(["native_id", "status"])
        .where("namespace", "=", "mgtv")
        .execute();
      expect(crs).toHaveLength(2);
      expect(crs).toEqual(
        expect.arrayContaining([
          { native_id: "777513", status: "rejected" },
          { native_id: "777513", status: "pending_evidence" },
        ]),
      );
      expect(await mgtvOutcome(testDb)).toMatchObject({ status: "submitted", nativeId: "777513" });
    });

    test("the model sees an earlier submission's collection with why it was rejected", async () => {
      // A year the gate does not pass, so the candidate goes to the model instead of the fast path.
      let shown: unknown;
      const invokeModel = (request: ModelInvocationRequest) => {
        shown ??= JSON.parse(request.messages[1]!.content.replace(/^[^\n]*\n/, "")).namespaces;
        return markAllNotFound(request);
      };
      const { testDb, explore } = await setupWithEarlierRequest(
        "evidence_unavailable",
        { "777513": { year: 2023 } },
        invokeModel,
        true,
      );

      await explore();

      expect(shown).toContainEqual({
        namespace: "mgtv",
        candidates: [
          expect.objectContaining({
            canonicalId: "777513",
            sources: ["previous_submission"],
            previouslyRejectedFor: "evidence_unavailable",
          }),
        ],
      });
      // Another year's collection is still not this season: not found, and Mango was checked.
      expect(await mgtvOutcome(testDb)).toEqual(
        expect.objectContaining({ status: "not_found", reason: "no match" }),
      );
      const checks = await testDb.readDb
        .selectFrom("platform_checks")
        .select("platform")
        .where("platform", "=", "mgtv")
        .execute();
      expect(checks).toHaveLength(1);
      expect(
        await testDb.readDb
          .selectFrom("change_requests")
          .select("id")
          .where("status", "!=", "rejected")
          .execute(),
      ).toEqual([]);
    });

    test.each([
      ["a later title_mismatch rejection", "rejected", "title_mismatch"],
      ["a later request still pending", "pending_evidence", null],
      ["a later approved request", "approved", null],
    ] as const)(
      "a retryable rejection is not replayed after %s",
      async (_, status, conflictReason) => {
        const { testDb, mgtvRequests, explore } = await setupWithEarlierRequest(
          "evidence_unavailable",
          { "777513": { year: 2020 } },
          undefined,
          false,
          [{ status, conflictReason }],
        );

        await explore();

        expect(mgtvRequests).toEqual([]);
        expect(await mgtvOutcome(testDb)).toMatchObject({ status: "not_found", unsearched: true });
      },
    );

    test("a collection the agent looked up and the platform does not have makes Mango checked", async () => {
      // Discovery offers nothing; the agent finds a link itself, and Mango answers it is gone.
      const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse =>
        request.messages.some((m) => m.role === "tool")
          ? markAllNotFound(request)
          : {
              content: null,
              toolCalls: [
                {
                  id: "call_get",
                  name: "get_collection",
                  arguments: { namespace: "mgtv", id: "888888" },
                },
              ],
              model: "test-model",
            };
      const { testDb, mgtvRequests, explore } = await setupWithEarlierRequest(
        "year_mismatch",
        { "888888": "delisted" },
        invokeModel,
      );

      await explore();

      expect(mgtvRequests.length).toBeGreaterThan(0);
      const outcome = await mgtvOutcome(testDb);
      expect(outcome).toMatchObject({ status: "not_found", reason: "no match" });
      expect(outcome).not.toHaveProperty("unsearched");
      const checks = await testDb.readDb
        .selectFrom("platform_checks")
        .select("platform")
        .where("platform", "=", "mgtv")
        .execute();
      expect(checks).toHaveLength(1);
    });

    test.each(["media_type_mismatch", "year_mismatch", "title_mismatch"])(
      "a collection rejected for %s is not offered again",
      async (reason) => {
        const { testDb, mgtvRequests, explore } = await setupWithEarlierRequest(reason, {
          "777513": { year: 2020 },
        });

        await explore();

        expect(mgtvRequests).toEqual([]);
        expect(await mgtvOutcome(testDb)).toMatchObject({ status: "not_found", unsearched: true });
        expect(
          await testDb.readDb
            .selectFrom("change_requests")
            .select("id")
            .where("status", "!=", "rejected")
            .execute(),
        ).toEqual([]);
      },
    );

    test("an earlier submission's collection that is gone since can still be marked not found", async () => {
      const { testDb, mgtvRequests, explore } = await setupWithEarlierRequest(
        "season_finale_unverified",
        { "777513": "delisted" },
      );

      await explore();

      // It was looked up, so this is a real check of Mango, recorded as such.
      expect(mgtvRequests.length).toBeGreaterThan(0);
      const outcome = await mgtvOutcome(testDb);
      expect(outcome).toMatchObject({ status: "not_found" });
      expect(outcome).not.toHaveProperty("unsearched");
      const checks = await testDb.readDb
        .selectFrom("platform_checks")
        .select("platform")
        .where("platform", "=", "mgtv")
        .execute();
      expect(checks).toHaveLength(1);
    });
  });

  test("a platform link that fails to resolve for now keeps that platform transient", async () => {
    const { testDb, explore } = await setup({ kan360Rows: [["咒术回战", "2020", "ep1"]] });

    await explore();

    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks.map((c) => c.platform)).not.toContain("bilibili");
    expect(checks).toHaveLength(checkedPlatformCount - 1);
  });

  test("fast path also needs the default mapping to fit the fetched episodes", async () => {
    // Season 2's 23-episode collection passes Step 1 (title, year and count of *a* season match),
    // but mapping season 1's 24 episodes onto it does not fit, so the model decides instead.
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [["咒术回战 第二季", "2023", "45574"]] },
      markAllNotFound,
    );

    await explore();

    expect(outbound.modelRequests).toHaveLength(1);
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual([]);
  });

  test("a negative judgement while a discovery source failed stays transient", async () => {
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [["咒术回战 第二季", "2023", "45574"]], failIqiyiSearch: true },
      markAllNotFound,
    );

    await explore();

    expect(outbound.modelRequests).toHaveLength(1);
    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks.map((c) => c.platform)).not.toContain("bilibili");
  });

  test("fast path: of several fetched candidates, the only one passing the gate is submitted without the model", async () => {
    const { testDb, outbound, explore } = await setup({
      kan360Rows: [
        ["咒术回战", "2020", "34430"],
        ["咒术回战 第二季", "2023", "45574"],
      ],
    });

    await explore();

    expect(outbound.modelRequests).toHaveLength(1);
    expect(openNamespaces(outbound.modelRequests[0]!)).not.toContain("bilibili");
    const crs = await testDb.readDb.selectFrom("change_requests").select("native_id").execute();
    expect(crs).toEqual([{ native_id: "ss34430" }]);
  });

  test("open tools: the agent fetches a collection nobody discovered and submits it", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      const call = (name: string, args: ModelToolCall["arguments"]) => ({
        content: null,
        toolCalls: [{ id: `call_${turn}`, name, arguments: args }],
        model: "test-model",
      });
      if (turn === 0) {
        return call("get_collection", {
          namespace: "bilibili",
          id: "https://www.bilibili.com/bangumi/play/ss34430",
        });
      }
      if (turn === 1) {
        return call("submit_mapping", { namespace: "bilibili", canonicalId: "ss34430" });
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);

    await explore();

    const fetched = JSON.parse(
      outbound.modelRequests[1]!.messages.find((m) => m.role === "tool")!.content,
    ) as Record<string, unknown>;
    expect(fetched).toMatchObject({
      canonicalId: "ss34430",
      featureEpisodeCount: 24,
      passesAutomaticCheckWithDefaultMapping: true,
    });
    // Position, both titles, air date and duration, so extras mixed into the list stand out.
    expect((fetched.episodes as unknown[])[0]).toEqual({
      index: 1,
      title: "1",
      longTitle: "第1话",
      airDate: null,
      durationSeconds: 1435,
    });
    const crs = await testDb.readDb.selectFrom("change_requests").select("native_id").execute();
    expect(crs).toEqual([{ native_id: "ss34430" }]);
    // Session tokens land in today's budget row.
    const budget = await testDb.readDb
      .selectFrom("exploration_daily_budget")
      .select("tokens_used")
      .executeTakeFirstOrThrow();
    expect(Number(budget.tokens_used)).toBe(1050);
  });

  test("get_catalog_season lists each catalog episode, season 0 too; without the list, count and year only", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      if (request.messages.some((m) => m.role === "assistant")) {
        return markAllNotFound(request);
      }
      return {
        content: null,
        toolCalls: [0, 1, 2].map((season) => ({
          id: `call_s${season}`,
          name: "get_catalog_season",
          arguments: { season },
        })),
        model: "test-model",
      };
    };
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);
    await testDb.writeDb
      .updateTable("media")
      .set({
        seasons: JSON.stringify([
          { season: 0, episodeCount: 2, airYear: 2021 },
          { season: 1, episodeCount: 24, airYear: 2020 },
          { season: 2, episodeCount: 23, airYear: 2023 },
        ]),
      })
      .where("id", "=", mediaId)
      .execute();

    await explore();

    const replies = outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
    const [special, first, second] = replies.map((m) => JSON.parse(m.content) as unknown);
    const episodes = [
      { episode: 1, title: "两面宿傩", airDate: "2020-10-03" },
      { episode: 2, title: "为了自己", airDate: null },
    ];
    expect(special).toEqual({ season: 0, episodeCount: 2, airYear: 2021, episodes });
    expect(first).toEqual({ season: 1, episodeCount: 24, airYear: 2020, episodes });
    expect(second).toEqual({ season: 2, episodeCount: 23, airYear: 2023 });
  });

  test("a review agent's lead shows its corrected segments to the model as the candidate's suggested mapping", async () => {
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] });
    // The correction does not fit the collection (it reaches position 25 of 24): no fast path,
    // and the default mapping, which the review rejected, is not submitted instead.
    const suggested = { season: 1, episodeStart: 1, episodeEnd: 24, targetEpisodeStart: 2 };
    const reviewer = await ensureReviewAgentUser(testDb.writeDb);
    await testDb.writeDb
      .insertInto("leads")
      .values({
        target_external_key: "tmdb:tv:95479",
        namespace: "bilibili",
        native_id: "ss34430",
        season: 1,
        segments: JSON.stringify([suggested]),
        reporter_user_id: reviewer,
        reporter_key_id: reviewer,
      })
      .execute();

    await explore();

    const prompt = outbound.modelRequests[0]!.messages.find((m) => m.role === "user")!.content;
    const { namespaces } = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
      namespaces: Array<{ namespace: string; candidates: unknown[] }>;
    };
    expect(namespaces.find((n) => n.namespace === "bilibili")!.candidates).toEqual([
      expect.objectContaining({
        canonicalId: "ss34430",
        passesAutomaticCheckWithDefaultMapping: true,
        suggestedMapping: {
          segments: [suggested],
          passesAutomaticCheck: false,
          variantDescription: null,
        },
      }),
    ]);
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual([]);
  });

  test("get_catalog_season lists at most 80 episodes, says so, and fromEpisode lists the rest", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      if (request.messages.some((m) => m.role === "assistant")) {
        return markAllNotFound(request);
      }
      return {
        content: null,
        toolCalls: [
          { id: "call_a", name: "get_catalog_season", arguments: { season: 3 } },
          { id: "call_b", name: "get_catalog_season", arguments: { season: 3, fromEpisode: 81 } },
        ],
        model: "test-model",
      };
    };
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);
    await testDb.writeDb
      .updateTable("media")
      .set({
        seasons: JSON.stringify([
          { season: 1, episodeCount: 24, airYear: 2020 },
          { season: 3, episodeCount: 100, airYear: 2024 },
        ]),
      })
      .where("id", "=", mediaId)
      .execute();

    await explore();

    const replies = outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
    const [head, rest] = replies.map(
      (m) =>
        JSON.parse(m.content) as {
          episodes: Array<{ episode: number }>;
          episodesTruncated?: unknown;
        },
    );
    expect(head!.episodes.map((e) => e.episode)).toEqual(
      Array.from({ length: 80 }, (_, i) => i + 1),
    );
    expect(head!.episodesTruncated).toEqual({ total: 100, nextFromEpisode: 81 });
    expect(rest!.episodes.map((e) => e.episode)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 81),
    );
    expect(rest!.episodesTruncated).toBeUndefined();
  });

  test("get_collection lists at most 80 positions, says so, and fromPosition lists the rest", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      if (request.messages.some((m) => m.role === "assistant")) {
        return markAllNotFound(request);
      }
      return {
        content: null,
        toolCalls: [
          {
            id: "call_a",
            name: "get_collection",
            arguments: { namespace: "bilibili", id: "ss34500" },
          },
          {
            id: "call_b",
            name: "get_collection",
            arguments: { namespace: "bilibili", id: "ss34500", fromPosition: 81 },
          },
        ],
        model: "test-model",
      };
    };
    const { outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);

    await explore();

    const replies = outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
    const [head, rest] = replies.map(
      (m) =>
        JSON.parse(m.content) as {
          featureEpisodeCount: number;
          episodes: Array<{ index: number }>;
          episodesTruncated?: unknown;
        },
    );
    expect(head!.featureEpisodeCount).toBe(100);
    expect(head!.episodes.map((e) => e.index)).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
    expect(head!.episodesTruncated).toEqual({ total: 100, nextFromPosition: 81 });
    expect(rest!.episodes.map((e) => e.index)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 81),
    );
    expect(rest!.episodesTruncated).toBeUndefined();
    // Both windows, asked in the same turn, come from one fetch of the collection.
    const seasonFetches = outbound.httpRequests.filter((r) => r.url.includes("season_id=34500"));
    expect(seasonFetches).toHaveLength(1);
  });

  test("web tools reach the agent through the session budget when the transport has them", async () => {
    const searched: unknown[] = [];
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      if (turn === 0) {
        const names = request.tools?.map((t) => t.name) ?? [];
        expect(names).toEqual(expect.arrayContaining(["search_web", "fetch_web_page"]));
        // Providers' built-in tools carry these names; a function tool sharing one is a 400 (#341).
        expect(names).not.toContain("web_search");
        expect(names).not.toContain("web_fetch");
        expect(request.webSearch).toBe(true);
        return {
          content: null,
          toolCalls: [
            { id: "call_w", name: "search_web", arguments: { query: "咒术回战 腾讯视频" } },
          ],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const { outbound, explore } = await setup({ kan360Rows: [] }, invokeModel, {}, (name, args) => {
      searched.push({ name, args });
      return "no results";
    });

    await explore();

    expect(searched).toEqual([{ name: "web_search", args: { query: "咒术回战 腾讯视频" } }]);
    const toolReply = outbound.modelRequests[1]!.messages.find((m) => m.role === "tool")!;
    expect(JSON.parse(toolReply.content)).toEqual({ text: "no results" });
  });

  test("an upstream outage while the agent fetches a collection keeps that platform transient", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      if (turn === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_g",
              name: "get_collection",
              arguments: { namespace: "bilibili", id: "https://www.bilibili.com/bangumi/play/ep1" },
            },
          ],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const { testDb, explore } = await setup({ kan360Rows: [] }, invokeModel);

    await explore();

    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks.map((c) => c.platform)).not.toContain("bilibili");
    expect(checks).toHaveLength(checkedPlatformCount - 1);
  });

  test("a failed platform search during the session keeps that platform transient", async () => {
    let iqiyiSearches = 0;
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      if (turn === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_p",
              name: "search_platform",
              arguments: { platform: "iqiyi", keyword: "呪術廻戦" },
            },
          ],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);
    // Discovery's iQIYI search answers; the agent's later one hits an outage.
    const original = outbound.fetchExternal.bind(outbound);
    outbound.fetchExternal = async (request) => {
      if (new URL(request.url).hostname === "search.video.iqiyi.com" && ++iqiyiSearches > 1) {
        return jsonResponse(request.url, {}, 500);
      }
      return original(request);
    };

    await explore();

    expect(iqiyiSearches).toBe(2);
    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks.map((c) => c.platform)).not.toContain("iqiyi");
    expect(checks).toHaveLength(checkedPlatformCount - 1);
  });

  // iQIYI answers 编辑部的故事 with " search key is invalid " every time (#652).
  test.each([
    { retitled: false, iqiyiChecked: false },
    { retitled: true, iqiyiChecked: true },
  ])(
    "a title iQIYI refuses to search for settles the demand; iQIYI counts as checked: $iqiyiChecked",
    async ({ retitled, iqiyiChecked }) => {
      const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse =>
        request.messages.some((m) => m.role === "assistant")
          ? markAllNotFound(request)
          : {
              content: null,
              toolCalls: [
                ...(retitled ? ["呪術廻戦"] : []),
                // Refused again, after the answered one: that does not undo the check.
                "咒术回战",
              ].map((keyword, i) => ({
                id: `call_${i}`,
                name: "search_platform",
                arguments: { platform: "iqiyi", keyword },
              })),
              model: "test-model",
            };
      const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);
      const original = outbound.fetchExternal.bind(outbound);
      outbound.fetchExternal = async (request) => {
        const url = new URL(request.url);
        return url.hostname === "search.video.iqiyi.com" &&
          url.searchParams.get("key") === "咒术回战"
          ? jsonResponse(request.url, { data: " search key is invalid ", code: "A00004" })
          : original(request);
      };

      await explore();

      const replies = outbound.modelRequests[1]!.messages.filter((m) => m.role === "tool");
      expect(JSON.parse(replies.at(-1)!.content)).toMatchObject({ error: "KEYWORD_REFUSED" });
      const checks = await testDb.readDb
        .selectFrom("platform_checks")
        .select("platform")
        .orderBy("platform")
        .execute();
      expect(checks.map((c) => c.platform)).toEqual([
        "bilibili",
        ...(iqiyiChecked ? ["iqiyi"] : []),
        "tencent",
        "youku",
      ]);
      expect((await listDemands(testDb.readDb, { mediaId }))[0]).toMatchObject({
        status: "not_found",
        notFoundCount: 1,
      });
    },
  );

  test.each(["timeout", "503"])(
    "a %s fetching the catalog during submit_mapping leaves no change request",
    async (failure) => {
      const ctx = await setup(
        { kan360Rows: [["咒术回战 第二季", "2023", "45574"]] },
        (request) => {
          if (request.messages.some((m) => m.role === "tool")) return markAllNotFound(request);
          return {
            content: null,
            model: "test-model",
            toolCalls: [
              {
                id: "submit",
                name: "submit_mapping",
                arguments: {
                  namespace: "bilibili",
                  canonicalId: "ss45574",
                  segments: [{ season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1 }],
                },
              },
            ],
          };
        },
        { maxDurationMs: 400 },
      );
      const fetch = ctx.outbound.fetchExternal.bind(ctx.outbound);
      let requested = false;
      let signal: AbortSignal | undefined;
      let release: (() => void) | undefined;
      ctx.outbound.fetchExternal = async (request) => {
        if (new URL(request.url).pathname.endsWith("/tv/95479/season/1")) {
          requested = true;
          signal = request.signal;
          if (failure === "timeout")
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          return jsonResponse(request.url, { episodes: [] }, failure === "503" ? 503 : 200);
        }
        return fetch(request);
      };
      try {
        await ctx.explore();
      } finally {
        release?.();
      }
      expect(requested).toBe(true);
      if (failure === "timeout") expect(signal?.aborted).toBe(true);
      expect(await ctx.testDb.readDb.selectFrom("change_requests").select("id").execute()).toEqual(
        [],
      );
      const checks = await ctx.testDb.readDb
        .selectFrom("platform_checks")
        .select("platform")
        .execute();
      expect(checks.map((c) => c.platform)).not.toContain("bilibili");
    },
  );

  test("near the end of its budget the session gets only conclusion tools and concludes", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      if (request.tools?.some((t) => t.name === "get_catalog_season")) {
        return {
          content: null,
          toolCalls: [{ id: "call_s", name: "get_catalog_season", arguments: { season: 1 } }],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel, {
      maxSteps: 4,
    });

    await explore();

    // Step 2 of 4 leaves 3 steps: wrap-up starts there.
    expect(outbound.modelRequests).toHaveLength(2);
    const last = outbound.modelRequests[1]!;
    expect(last.tools?.map((t) => t.name)).toEqual(["submit_mapping", "mark_not_found"]);
    expect(last.webSearch).toBe(false);
    expect(last.messages.at(-1)).toMatchObject({ role: "user" });
    expect(last.messages.at(-1)!.content).toContain("Stop searching");
    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks).toHaveLength(checkedPlatformCount);
  });

  test("a turn without a tool call is nudged to conclude instead of ending the job as transient", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse =>
      request.messages.at(-1)?.content.includes("You stopped before concluding")
        ? markAllNotFound(request)
        : { content: "I will look further.", toolCalls: [], model: "test-model" };
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel);

    await explore();

    expect(outbound.modelRequests).toHaveLength(2);
    expect(outbound.modelRequests[1]!.tools?.map((t) => t.name)).toEqual([
      "submit_mapping",
      "mark_not_found",
    ]);
    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks).toHaveLength(checkedPlatformCount);
  });

  test("a slow search cannot eat the wrap-up reserve: it is cut off and the session concludes", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      if (request.tools?.some((t) => t.name === "search_web")) {
        return {
          content: null,
          toolCalls: [{ id: "call_w", name: "search_web", arguments: { query: "x" } }],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const slowSearch = () => new Promise<string>((r) => setTimeout(() => r("late"), 3000));
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [] },
      invokeModel,
      { maxDurationMs: 2000 },
      slowSearch as unknown as (name: string, args: Record<string, unknown>) => string,
    );

    await explore();

    const last = outbound.modelRequests.at(-1)!;
    expect(last.tools?.map((t) => t.name)).toEqual(["submit_mapping", "mark_not_found"]);
    const timedOut = last.messages.find((m) => m.role === "tool")!;
    expect(JSON.parse(timedOut.content)).toMatchObject({ error: "TIME_UP" });
    const checks = await testDb.readDb.selectFrom("platform_checks").select("platform").execute();
    expect(checks).toHaveLength(checkedPlatformCount);
  });

  test("a session over its token budget stops and backs off instead of looping", async () => {
    const search = (): ModelInvocationResponse => ({
      content: null,
      toolCalls: [{ id: "call_s", name: "get_catalog_season", arguments: { season: 1 } }],
      model: "test-model",
      usage: { inputTokens: 900, outputTokens: 100 },
    });
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] }, search, {
      maxTaskTokens: 2500,
    });

    await explore();

    expect(outbound.modelRequests).toHaveLength(3);
    const demand = (await listDemands(testDb.readDb, { mediaId }))[0]!;
    expect(demand.status).toBe("not_found");
  });

  test("discovery reads the known Douban subject of the requested season, not another season's", async () => {
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] });
    for (const [subject, season] of [
      ["35000002", 2],
      ["35000001", 1],
    ] as const) {
      const assoc = await testDb.writeDb
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "douban",
          native_id: subject,
          status: "seed_unconfirmed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await testDb.writeDb
        .insertInto("segments")
        .values({
          association_id: assoc.id,
          season: 1,
          episode_start: 1,
          episode_end: null,
          target_episode_start: 1,
          baseline: "tmdb",
        })
        .execute();
      if (season === 2) {
        await testDb.writeDb
          .updateTable("segments")
          .set({ season: 2 })
          .where("association_id", "=", assoc.id)
          .execute();
      }
    }

    await explore();

    const subjects = outbound.httpRequests
      .map((r) => new URL(r.url))
      .filter((u) => u.hostname === "frodo.douban.com" && u.pathname.startsWith("/api/v2/subject/"))
      .map((u) => u.pathname.split("/").pop());
    expect(subjects).toEqual(["35000001"]);
  });

  test.each([1_000_000_002, "gateway"] as const)(
    "after a local token stop, scheduling resumes with budget %s",
    async (limit) => {
      const testDb = await createTestDb();
      handles.push(testDb);
      const media = await testDb.writeDb
        .insertInto("media")
        .values({ type: "movie", baseline: "tmdb", title: "x", year: 2020, seasons: "[]" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await testDb.writeDb
        .insertInto("demands")
        .values({
          media_id: media.id,
          season: null,
          namespace_group: "platform",
          status: "open",
          next_eligible_at: T0,
          last_demanded_at: T0,
        })
        .execute();
      await testDb.writeDb
        .insertInto("exploration_daily_budget")
        .values({
          budget_date: "2026-11-24",
          consumed: 0,
          tokens_used: "1000000001",
          updated_at: T0,
        })
        .execute();
      const config = { dailyBudget: 10, dailyTokenBudget: 1_000_000_001 };

      const spent = await scheduleExplorationJobs(testDb.writeDb, { now: T0, config });
      expect(spent.scheduledCount).toBe(0);

      const room = await scheduleExplorationJobs(testDb.writeDb, {
        now: T0,
        config: { ...config, dailyTokenBudget: limit },
      });
      expect(room.scheduledCount).toBe(1);
    },
  );

  async function confirmBilibiliSeasonOne(testDb: TestDbHandle, mediaId: string) {
    const variant = await testDb.writeDb
      .insertInto("variants")
      .values({ media_id: mediaId, platform: "bilibili", description: "原声", is_default: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    const assoc = await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "bilibili",
        native_id: "ss34430",
        variant_id: variant.id,
        status: "confirmed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("segments")
      .values({
        association_id: assoc.id,
        season: 1,
        episode_start: 1,
        episode_end: 24,
        target_episode_start: 1,
        baseline: "tmdb",
      })
      .execute();
  }

  test.each([
    {
      name: "a conflict no review may approve over is refused outright",
      id: "45574",
      segments: [{ season: 7, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1 }],
      first: { error: "GATE_NON_OVERRIDABLE", code: "segment_season_not_found" },
      requests: 0,
    },
    {
      // Runtimes the evidence check loads (and exploration lacks) may still explain a type mismatch.
      name: "a type mismatch comes back once; resubmitted, the evidence check decides",
      id: "34600",
      segments: [{ season: 1, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 1 }],
      first: { error: "GATE_CONFLICTS", code: "media_type_mismatch" },
      requests: 1,
    },
    {
      name: "the others come back once; resubmitted unchanged, the request goes to review",
      id: "45574",
      segments: [{ season: 1, episodeStart: 1, episodeEnd: 23, targetEpisodeStart: 1 }],
      first: { error: "GATE_CONFLICTS", code: "segment_year_mismatch" },
      requests: 1,
    },
  ])("submit-time gate: $name", async ({ id, segments, first, requests }) => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse =>
      request.messages.some((m) => m.role === "tool")
        ? markAllNotFound(request)
        : {
            content: null,
            toolCalls: [
              {
                id: "call_s",
                name: "submit_mapping",
                arguments: { namespace: "bilibili", canonicalId: `ss${id}`, segments },
              },
            ],
            model: "test-model",
          };
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [["咒术回战", "2020", id]] },
      invokeModel,
      { maxSteps: 6 },
    );

    await explore();

    const reply = outbound.modelRequests[1]!.messages.find(
      (m) => m.role === "tool" && m.toolCallId === "call_s",
    )!;
    const body = JSON.parse(reply.content) as { error: string; conflicts: Array<{ code: string }> };
    expect(body.error).toBe(first.error);
    expect(body.conflicts.map((c) => c.code)).toContain(first.code);
    expect(
      await testDb.readDb
        .selectFrom("change_requests")
        .select("native_id")
        .where("namespace", "=", "bilibili")
        .execute(),
    ).toHaveLength(requests);
  });

  test("a whole (nonLinear) season whose finale cannot be verified goes to review once resubmitted", async () => {
    const replies: Array<{ ok: boolean }> = [];
    const open = [
      { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true },
    ];
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const tools = request.messages.filter((m) => m.role === "tool");
      if (tools.length > 0) replies.push(JSON.parse(tools.at(-1)!.content));
      const call = (name: string, args: ModelToolCall["arguments"]) => ({
        content: null,
        toolCalls: [{ id: `call_${tools.length}`, name, arguments: args }],
        model: "test-model",
      });
      if (tools.length === 0) {
        return call("get_collection", { namespace: "bilibili", id: "ss45574" });
      }
      if (replies.at(-1)?.ok === false || tools.length === 1) {
        return call("submit_mapping", {
          namespace: "bilibili",
          canonicalId: "ss45574",
          segments: open,
        });
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup({ kan360Rows: [] }, invokeModel, {
      maxSteps: 8,
    });
    // A full episode list whose titles the collection's bare numbers (第N话) cannot match.
    const fetch = outbound.fetchExternal.bind(outbound);
    outbound.fetchExternal = async (request) =>
      request.namespace === "tmdb" && new URL(request.url).pathname.endsWith("/tv/95479/season/1")
        ? jsonResponse(request.url, {
            season_number: 1,
            episodes: Array.from({ length: 24 }, (_, i) => ({
              episode_number: i + 1,
              name: i === 23 ? "终章：再会" : `咒术之章 ${i + 1}`,
              air_date: new Date(Date.UTC(2020, 9, 3 + i * 7)).toISOString().slice(0, 10),
            })),
          })
        : fetch(request);

    await explore();

    // The finale check's refusal came back once (as a gate conflict); resubmitted, it is filed.
    const told = outbound.modelRequests
      .at(-1)!
      .messages.filter((m) => m.role === "tool" && m.content.includes("season_finale_unverified"));
    expect(told).toHaveLength(1);
    const crs = await testDb.readDb
      .selectFrom("change_requests")
      .select(["native_id", "status"])
      .execute();
    expect(crs).toEqual([{ native_id: "ss45574", status: "pending_evidence" }]);
  });

  test("a platform whose only collection of the season is a dub gets the dub as a variant, not not_found", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const tools = request.messages.filter((m) => m.role === "tool");
      const others = openNamespaces(request)
        .filter((ns) => ns !== "bilibili")
        .map((namespace, i) => ({
          id: `call_nf_${tools.length}_${i}`,
          name: "mark_not_found",
          arguments: { namespace, reason: "not carried" },
        }));
      if (tools.length === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_dub",
              name: "mark_not_found",
              arguments: {
                namespace: "bilibili",
                rejectedCandidates: [
                  {
                    canonicalId: "ss34431",
                    mismatch: "dub_or_variant",
                    detail: "中配, not original",
                  },
                ],
              },
            },
            ...others,
          ],
          model: "test-model",
        };
      }
      return {
        content: null,
        toolCalls: [
          {
            id: "call_sub",
            name: "submit_mapping",
            arguments: {
              namespace: "bilibili",
              canonicalId: "ss34431",
              variantDescription: "中配",
            },
          },
        ],
        model: "test-model",
      };
    };
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [["咒术回战（中配）", "2020", "34431"]] },
      invokeModel,
      { maxSteps: 6 },
    );

    await explore();

    const sentBack = outbound.modelRequests[1]!.messages.find((m) => m.toolCallId === "call_dub")!;
    expect(JSON.parse(sentBack.content)).toMatchObject({ ok: false, error: "DUB_IS_A_VARIANT" });
    expect(
      await testDb.readDb
        .selectFrom("change_requests")
        .select(["native_id", "variant_description", "set_default_variant"])
        .execute(),
    ).toEqual([{ native_id: "ss34431", variant_description: "中配", set_default_variant: false }]);
  });

  test("a submission refused on a shared collection tells the model which media hold which positions", async () => {
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      if (turn === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_s",
              name: "submit_mapping",
              arguments: { namespace: "bilibili", canonicalId: "ss34430" },
            },
          ],
          model: "test-model",
        };
      }
      return markAllNotFound(request);
    };
    const { testDb, outbound, explore } = await setup(
      { kan360Rows: [["咒术回战", "2020", "34430"]] },
      invokeModel,
      { maxSteps: 4 },
    );
    const other = await testDb.writeDb
      .insertInto("media")
      .values({ type: "tv", title: "咒术回战 总集篇", year: 2021, seasons: JSON.stringify([]) })
      .returning("id")
      .executeTakeFirstOrThrow();
    await confirmBilibiliSeasonOne(testDb, other.id);

    await explore();

    const reply = outbound.modelRequests[1]!.messages.find(
      (m) => m.role === "tool" && m.toolCallId === "call_s",
    )!;
    expect(JSON.parse(reply.content)).toMatchObject({
      ok: false,
      error: "SEGMENT_OVERLAP",
      sharedWith: [{ title: "咒术回战 总集篇", year: 2021, positions: [[1, 24]] }],
    });
  });

  test("a season one platform covers is still explored for the platforms its Douban subject lists (#130)", async () => {
    const { testDb, mediaId, outbound, explore } = await setup({ kan360Rows: [] });
    await confirmBilibiliSeasonOne(testDb, mediaId);
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "douban",
        native_id: "33376700",
        status: "confirmed",
        listed_platforms: ["bilibili", "iqiyi"],
      })
      .execute();

    await explore();

    // Only iQIYI is still wanted; the agent finds nothing there, so the demand waits and retries.
    expect(outbound.modelRequests.map(openNamespaces)).toEqual([["iqiyi"]]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("not_found");
  });

  test("approving one platform does not fulfill a season its Douban subject also lists elsewhere (#130)", async () => {
    const { testDb, mediaId, worker, emitted, explore } = await setup({
      kan360Rows: [["咒术回战", "2020", "34430"]],
    });
    await testDb.writeDb
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: "douban",
        native_id: "33376700",
        status: "confirmed",
        listed_platforms: ["bilibili", "iqiyi"],
      })
      .execute();

    await explore();
    await worker.scheduled(createScheduledController(T0));
    expect((await worker.queue(createQueueBatch(emitted))).completed).toBe(1);

    const statuses = await testDb.readDb
      .selectFrom("change_requests")
      .select(["namespace", "status"])
      .execute();
    expect(statuses).toEqual([{ namespace: "bilibili", status: "approved" }]);
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).not.toBe("fulfilled");
  });

  test("an approved Douban subject stores the platforms its where-to-watch lists (#130)", async () => {
    const { testDb, worker, emitted } = await setup({
      kan360Rows: [],
      doubanBilibili: ["34430"],
    });
    await ensureExplorationAgentUser(testDb.writeDb);
    await createChangeRequest(
      testDb.writeDb,
      {
        submitterUserId: EXPLORATION_AGENT_USER_ID,
        submitterKeyId: null,
        submitterType: "agent",
        taskId: null,
        demandId: null,
        targetExternalKey: "tmdb:tv:95479",
        namespace: "douban",
        nativeId: "33376700",
        variantId: null,
        variantDescription: null,
        setDefaultVariant: false,
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 24, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
        now: T0,
      },
      { adapterRegistry: createDefaultAdapterRegistry(), now: T0 },
    );

    await worker.scheduled(createScheduledController(T0));
    await worker.queue(
      createQueueBatch(emitted.filter((m) => m.jobType === EVIDENCE_CHECK_JOB_TYPE)),
    );

    const douban = await testDb.readDb
      .selectFrom("associations")
      .select(["status", "listed_platforms"])
      .where("namespace", "=", "douban")
      .executeTakeFirstOrThrow();
    expect(douban).toEqual({ status: "confirmed", listed_platforms: ["bilibili"] });
  });

  test("skips platforms that already have a confirmed association for the target season without creating duplicate change requests", async () => {
    const { testDb, mediaId, explore } = await setup({
      kan360Rows: [["咒术回战", "2020", "34430"]],
    });
    await confirmBilibiliSeasonOne(testDb, mediaId);
    await explore();

    const requests = await testDb.readDb.selectFrom("change_requests").selectAll().execute();
    expect(requests.filter((r) => r.namespace === "bilibili")).toHaveLength(0);

    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .executeTakeFirstOrThrow();
    const outcomes = (
      job.result as { platformOutcomes?: Array<{ namespace: string; status: string }> }
    ).platformOutcomes;
    expect(outcomes?.find((o) => o.namespace === "bilibili")?.status).toBe("already_confirmed");
    // What the model session cost.
    expect(job.result).toMatchObject({ steps: 1, tokens: 1050 });
  });

  test("settles a mapping confirmed during candidate lookup as already_confirmed", async () => {
    const { testDb, mediaId, outbound, explore, explorationMessage } = await setup({
      kan360Rows: [["咒术回战", "2020", "34430"]],
    });
    const fetchExternal = outbound.fetchExternal.bind(outbound);
    outbound.fetchExternal = async (request) => {
      if (request.namespace === "bilibili" && request.url.endsWith("season_id=34430")) {
        await confirmBilibiliSeasonOne(testDb, mediaId);
      }
      return fetchExternal(request);
    };

    await explore();
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("id", "=", explorationMessage.jobId)
      .executeTakeFirstOrThrow();
    expect(job.result?.platformOutcomes).toContainEqual(
      expect.objectContaining({ namespace: "bilibili", status: "already_confirmed" }),
    );
    expect(openNamespaces(outbound.modelRequests[0]!)).not.toContain("bilibili");
    expect(await testDb.readDb.selectFrom("change_requests").select("id").execute()).toHaveLength(
      0,
    );
    expect((await listDemands(testDb.readDb, { mediaId }))[0]?.status).toBe("fulfilled");
  });

  test("variety shows: rejects truncated 1..20 linear prefix, accepts whole-season nonLinear, and fast-paths nonLinear review leads", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "现在就出发",
        original_title: "现在就出发",
        year: 2023,
        seasons: JSON.stringify([
          { season: 1, episodeCount: 20, airYear: 2023 },
          { season: 2, episodeCount: 20, airYear: 2024 },
          { season: 3, episodeCount: 47, airYear: 2025 },
        ]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "tv:231620",
      })
      .execute();
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: 3,
        namespace_group: "platform",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    // An older correction suggested a truncated prefix. The fast path must consult the same evidence as the model.
    await ensureReviewAgentUser(testDb.writeDb);
    await testDb.writeDb
      .insertInto("leads")
      .values({
        target_external_key: "tmdb:tv:231620",
        namespace: "tencent",
        native_id: "mzc00200znyfa5u",
        season: 3,
        segments: JSON.stringify([
          { season: 3, episodeStart: 1, episodeEnd: 20, targetEpisodeStart: 1 },
        ]),
        reporter_user_id: "system:review-agent",
        reporter_key_id: "system:review-agent",
        created_at: T0,
      })
      .execute();

    // 47 TMDB episodes (pilot Oct 18, E20 Nov 16, finale E47 Dec 28); Tencent has all ten broadcasts.
    const tmdbSeason3 = Array.from({ length: 47 }, (_, i) => {
      const ep = i + 1;
      const day = Math.floor((i * 71) / 46);
      const airDate = new Date(Date.UTC(2025, 9, 18 + day)).toISOString().slice(0, 10);
      return {
        episode_number: ep,
        name:
          ep === 1 ? "先导片" : ep % 3 === 0 ? "加更版" : `第${Math.ceil(((ep - 1) * 10) / 46)}期`,
        air_date: airDate,
      };
    });
    const tencentBroadcastItems = Array.from({ length: 10 }, (_, i) =>
      (["上", "下"] as const).map((part, pIdx) => {
        const idx = i * 2 + pIdx;
        const airDate = new Date(Date.UTC(2025, 9, 25 + Math.floor((idx * 64) / 19)))
          .toISOString()
          .slice(0, 10);
        return {
          vid: `v_${i + 1}_${pIdx}`,
          title: `第${i + 1}期${part}`,
          c_title_output: `第${i + 1}期${part}`,
          play_title: `第${i + 1}期${part}`,
          is_trailer: "0",
          publish_date: airDate,
        };
      }),
    ).flat();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/231620/season/3")) {
          return jsonResponse(request.url, { season_number: 3, episodes: tmdbSeason3 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/231620")) {
          return jsonResponse(request.url, {
            id: 231620,
            name: "现在就出发",
            original_name: "现在就出发",
            first_air_date: "2023-06-11",
            seasons: [
              { season_number: 1, episode_count: 20, air_date: "2023-06-11" },
              { season_number: 2, episode_count: 20, air_date: "2024-10-26" },
              { season_number: 3, episode_count: 47, air_date: "2025-10-18" },
            ],
            external_ids: {},
          });
        }
        if (request.namespace === "trakt") return jsonResponse(request.url, []);
        if (url.hostname === "api.so.360kan.com") {
          return jsonResponse(request.url, {
            code: 0,
            data: {
              longData: {
                rows: [
                  {
                    titleTxt: "现在就出发 第3季",
                    year: "2025",
                    playlinks: { qq: "https://v.qq.com/x/cover/mzc00200znyfa5u.html" },
                  },
                ],
              },
            },
          });
        }
        if (url.pathname === "/api/v2/search/subjects") {
          return jsonResponse(request.url, { subjects: { items: [] } });
        }
        if (url.hostname === "search.youku.com") {
          return jsonResponse(request.url, { message: "success", pageComponentList: [] });
        }
        if (url.hostname === "search.video.iqiyi.com") {
          return jsonResponse(request.url, { code: "A00000", data: { code: 0, docinfos: [] } });
        }
        if (url.hostname === "pbaccess.video.qq.com") {
          const body = JSON.parse(request.body ?? "{}") as {
            page_params?: { page_id?: string };
          };
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(request.url, {
              ret: 0,
              msg: "",
              data: {
                module_list_datas: [
                  {
                    module_datas: [
                      {
                        item_data_lists: {
                          item_datas: [
                            {
                              item_params: {
                                title: "现在就出发",
                                year: "2025",
                                type: "10",
                                type_name: "综艺",
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            });
          }
          return jsonResponse(request.url, {
            ret: 0,
            msg: "",
            data: {
              module_list_datas: [
                {
                  module_datas: [
                    {
                      module_params: {},
                      item_data_lists: {
                        item_datas: tencentBroadcastItems.map((item_params) => ({ item_params })),
                      },
                    },
                  ],
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
      },
      invokeModel: insistingOnGate((request) => {
        const turn = request.messages.filter((m) => m.role === "assistant").length;
        if (turn === 0) {
          return {
            content: null,
            toolCalls: [
              {
                id: "call_trunc",
                name: "submit_mapping",
                arguments: {
                  namespace: "tencent",
                  canonicalId: "mzc00200znyfa5u",
                  segments: [{ season: 3, episodeStart: 1, episodeEnd: 20, targetEpisodeStart: 1 }],
                },
              },
              ...openNamespaces(request)
                .filter((ns) => ns !== "tencent")
                .map((namespace, i) => ({
                  id: `call_nf_${i}`,
                  name: "mark_not_found",
                  arguments: { namespace, reason: "not carried" },
                })),
            ],
            model: "test-model",
          };
        }
        // Once the truncated prefix is refused (after its gate conflicts came back once).
        const truncation = request.messages.find(
          (m) => m.role === "tool" && m.content.includes("PARTIAL_SEGMENT_SPANS_FULL_SEASON"),
        );
        const resubmitted = request.messages.some((m) =>
          m.toolCalls?.some((c) => c.id.startsWith("call_nl")),
        );
        if (truncation && !resubmitted) {
          expect((JSON.parse(truncation.content) as { error: string }).error).toBe(
            "PARTIAL_SEGMENT_SPANS_FULL_SEASON",
          );
          return {
            content: null,
            toolCalls: [
              {
                id: "call_nl",
                name: "submit_mapping",
                arguments: {
                  namespace: "tencent",
                  canonicalId: "mzc00200znyfa5u",
                  segments: [
                    {
                      season: 3,
                      episodeStart: 1,
                      episodeEnd: null,
                      targetEpisodeStart: 1,
                      nonLinear: true,
                    },
                  ],
                },
              },
            ],
            model: "test-model",
          };
        }
        return markAllNotFound(request);
      }),
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
      },
      now: () => T0,
    });

    await worker.scheduled(createScheduledController(T0));
    const exploreMsg = emitted.find((m) => m.jobType === EXPLORATION_JOB_TYPE)!;
    emitted.length = 0;
    await worker.queue(createQueueBatch([exploreMsg]));

    await worker.scheduled(createScheduledController(T0));
    const evidenceMsgs = emitted.filter((m) => m.jobType === EVIDENCE_CHECK_JOB_TYPE);
    expect(evidenceMsgs).toHaveLength(1);
    await worker.queue(createQueueBatch(evidenceMsgs));

    const firstCr = await testDb.readDb
      .selectFrom("change_requests")
      .select("id")
      .where(
        "task_id",
        "=",
        await deriveExplorationTaskId(exploreMsg.jobId, "tencent", platformCount),
      )
      .executeTakeFirstOrThrow();
    const assoc = await testDb.readDb
      .selectFrom("associations")
      .select(["id", "status", "native_id"])
      .where("media_id", "=", media.id)
      .where("namespace", "=", "tencent")
      .executeTakeFirstOrThrow();
    expect(assoc.status).toBe("confirmed");
    expect(assoc.native_id).toBe("mzc00200znyfa5u");
    const segs = await testDb.readDb
      .selectFrom("segments")
      .select(["season", "episode_start", "episode_end", "target_episode_start", "non_linear"])
      .where("association_id", "=", assoc.id)
      .execute();
    expect(segs).toEqual([
      {
        season: 3,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        non_linear: true,
      },
    ]);

    // And a review-agent nonLinear lead fast-paths directly in prepareTarget without asking the model.
    await testDb.writeDb.deleteFrom("segments").where("association_id", "=", assoc.id).execute();
    await testDb.writeDb
      .deleteFrom("association_revisions")
      .where("association_id", "=", assoc.id)
      .execute();
    await testDb.writeDb.deleteFrom("associations").where("id", "=", assoc.id).execute();
    const t2 = new Date(T0.getTime() + 60_000);
    await testDb.writeDb
      .insertInto("leads")
      .values({
        target_external_key: "tmdb:tv:231620",
        namespace: "tencent",
        native_id: "mzc00200znyfa5u",
        season: 3,
        segments: JSON.stringify([
          {
            season: 3,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            nonLinear: true,
          },
        ]),
        reporter_user_id: "system:review-agent",
        reporter_key_id: "system:review-agent",
        created_at: t2,
      })
      .execute();
    await testDb.writeDb
      .updateTable("demands")
      .set({ status: "open", next_eligible_at: t2 })
      .where("media_id", "=", media.id)
      .where("season", "=", 3)
      .execute();
    const fastPathWorker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound: createFakeOutboundClient({
        fetchExternal: (req) => outbound.fetchExternal(req),
        invokeModel: markAllNotFound,
      }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
      },
      now: () => t2,
    });
    emitted.length = 0;
    await fastPathWorker.scheduled(createScheduledController(t2));
    const exploreMsg2 = emitted.find((m) => m.jobType === EXPLORATION_JOB_TYPE)!;
    emitted.length = 0;
    await fastPathWorker.queue(createQueueBatch([exploreMsg2]));
    const fastCr = await testDb.readDb
      .selectFrom("change_requests")
      .select(["id", "native_id", "segments", "status"])
      .where(
        "task_id",
        "=",
        await deriveExplorationTaskId(exploreMsg2.jobId, "tencent", platformCount),
      )
      .executeTakeFirstOrThrow();
    expect(fastCr.id).not.toBe(firstCr.id);
    expect(fastCr.status).toBe("pending_evidence");
    expect(fastCr.native_id).toBe("mzc00200znyfa5u");
    expect(fastCr.segments).toEqual([
      expect.objectContaining({
        season: 3,
        episodeStart: 1,
        episodeEnd: null,
        targetEpisodeStart: 1,
        nonLinear: true,
      }),
    ]);
  });

  test("allows delayed-release linear prefix 1..12 of 24 when publish_date is after TMDB finale", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "延迟上线分季剧",
        original_title: "延迟上线分季剧",
        year: 2024,
        seasons: JSON.stringify([{ season: 1, episodeCount: 24, airYear: 2024 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "tv:998877",
      })
      .execute();
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: 1,
        namespace_group: "platform",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    // TMDB S1 has 24 episodes airing Jan 1 .. Jun 10, 2024; Tencent licensed Part 1 (1..12) on Jul 15, 2024.
    const tmdbSeason1 = Array.from({ length: 24 }, (_, i) => ({
      episode_number: i + 1,
      name: `Episode ${i + 1}`,
      air_date: new Date(Date.UTC(2024, 0, 1 + i * 7)).toISOString().slice(0, 10),
    }));
    const tencentPart1 = Array.from({ length: 12 }, (_, i) => ({
      vid: `v_part1_${i + 1}`,
      title: String(i + 1),
      c_title_output: String(i + 1),
      play_title: `第${i + 1}集`,
      is_trailer: "0",
      publish_date: "2024-07-15",
    }));

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/998877/season/1")) {
          return jsonResponse(request.url, { season_number: 1, episodes: tmdbSeason1 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/998877")) {
          return jsonResponse(request.url, {
            id: 998877,
            name: "延迟上线分季剧",
            original_name: "延迟上线分季剧",
            first_air_date: "2024-01-01",
            seasons: [{ season_number: 1, episode_count: 24, air_date: "2024-01-01" }],
            external_ids: {},
          });
        }
        if (request.namespace === "trakt") return jsonResponse(request.url, []);
        if (url.hostname === "api.so.360kan.com") {
          return jsonResponse(request.url, {
            code: 0,
            data: {
              longData: {
                rows: [
                  {
                    titleTxt: "延迟上线分季剧 第一季",
                    year: "2024",
                    playlinks: { qq: "https://v.qq.com/x/cover/mzc00200delayed.html" },
                  },
                ],
              },
            },
          });
        }
        if (url.pathname === "/api/v2/search/subjects") {
          return jsonResponse(request.url, { subjects: { items: [] } });
        }
        if (url.hostname === "search.youku.com") {
          return jsonResponse(request.url, { message: "success", pageComponentList: [] });
        }
        if (url.hostname === "search.video.iqiyi.com") {
          return jsonResponse(request.url, { code: "A00000", data: { code: 0, docinfos: [] } });
        }
        if (url.hostname === "pbaccess.video.qq.com") {
          const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(request.url, {
              ret: 0,
              msg: "",
              data: {
                module_list_datas: [
                  {
                    module_datas: [
                      {
                        item_data_lists: {
                          item_datas: [
                            {
                              item_params: {
                                title: "延迟上线分季剧",
                                year: "2024",
                                type: "2",
                                type_name: "电视剧",
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            });
          }
          return jsonResponse(request.url, {
            ret: 0,
            msg: "",
            data: {
              module_list_datas: [
                {
                  module_datas: [
                    {
                      module_params: {},
                      item_data_lists: {
                        item_datas: tencentPart1.map((item_params) => ({ item_params })),
                      },
                    },
                  ],
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
      },
      invokeModel(request) {
        const turn = request.messages.filter((m) => m.role === "assistant").length;
        if (turn === 0) {
          return {
            content: null,
            toolCalls: [
              {
                id: "call_part1",
                name: "submit_mapping",
                arguments: {
                  namespace: "tencent",
                  canonicalId: "mzc00200delayed",
                  segments: [{ season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1 }],
                },
              },
              ...openNamespaces(request)
                .filter((ns) => ns !== "tencent")
                .map((namespace, i) => ({
                  id: `call_nf_${i}`,
                  name: "mark_not_found",
                  arguments: { namespace, reason: "not carried" },
                })),
            ],
            model: "test-model",
          };
        }
        return markAllNotFound(request);
      },
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
      },
      now: () => T0,
    });

    await worker.scheduled(createScheduledController(T0));
    const exploreMsg = emitted.find((m) => m.jobType === EXPLORATION_JOB_TYPE)!;
    emitted.length = 0;
    await worker.queue(createQueueBatch([exploreMsg]));

    await worker.scheduled(createScheduledController(T0));
    const evidenceMsgs = emitted.filter((m) => m.jobType === EVIDENCE_CHECK_JOB_TYPE);
    expect(evidenceMsgs).toHaveLength(1);
    await worker.queue(createQueueBatch(evidenceMsgs));

    const assoc = await testDb.readDb
      .selectFrom("associations")
      .select(["id", "status", "native_id"])
      .where("media_id", "=", media.id)
      .where("namespace", "=", "tencent")
      .executeTakeFirstOrThrow();
    expect(assoc.status).toBe("confirmed");
    expect(assoc.native_id).toBe("mzc00200delayed");
    const segs = await testDb.readDb
      .selectFrom("segments")
      .select(["season", "episode_start", "episode_end", "target_episode_start", "non_linear"])
      .where("association_id", "=", assoc.id)
      .execute();
    expect(segs).toEqual([
      {
        season: 1,
        episode_start: 1,
        episode_end: 12,
        target_episode_start: 1,
        non_linear: false,
      },
    ]);
  });

  test("a season still airing is mapped open-ended, not cut to the episodes aired so far", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: "tmdb",
        title: "连载中的剧",
        original_title: "连载中的剧",
        year: 2026,
        seasons: JSON.stringify([{ season: 1, episodeCount: 26, airYear: 2026 }]),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.writeDb
      .insertInto("associations")
      .values({
        status: "confirmed",
        is_external_id: true,
        media_id: media.id,
        namespace: "tmdb",
        native_id: "tv:998878",
      })
      .execute();
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: 1,
        namespace_group: "platform",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    // TMDB lists 26 episodes; 16 aired before T0, the rest have no date yet. Tencent carries those 16.
    const tmdbSeason1 = Array.from({ length: 26 }, (_, i) => ({
      episode_number: i + 1,
      name: `第${i + 1}集`,
      air_date: i < 16 ? `2026-11-${String(i + 1).padStart(2, "0")}` : null,
    }));
    const tencentAired = Array.from({ length: 16 }, (_, i) => ({
      vid: `v_airing_${i + 1}`,
      title: String(i + 1),
      c_title_output: String(i + 1),
      play_title: `第${i + 1}集`,
      is_trailer: "0",
      publish_date: `2026-11-${String(i + 1).padStart(2, "0")}`,
    }));
    const tencentPage = (item_datas: unknown[], module_params?: object) => ({
      ret: 0,
      msg: "",
      data: {
        module_list_datas: [
          {
            module_datas: [
              { ...(module_params ? { module_params } : {}), item_data_lists: { item_datas } },
            ],
          },
        ],
      },
    });

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/998878/season/1")) {
          return jsonResponse(request.url, { season_number: 1, episodes: tmdbSeason1 });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/998878")) {
          return jsonResponse(request.url, {
            id: 998878,
            name: "连载中的剧",
            original_name: "连载中的剧",
            first_air_date: "2026-11-01",
            seasons: [{ season_number: 1, episode_count: 26, air_date: "2026-11-01" }],
            external_ids: {},
          });
        }
        if (request.namespace === "trakt") return jsonResponse(request.url, []);
        if (url.hostname === "api.so.360kan.com") {
          return jsonResponse(request.url, {
            code: 0,
            data: {
              longData: {
                rows: [
                  {
                    titleTxt: "连载中的剧",
                    year: "2026",
                    playlinks: { qq: "https://v.qq.com/x/cover/mzc002000airing.html" },
                  },
                ],
              },
            },
          });
        }
        if (url.pathname === "/api/v2/search/subjects") {
          return jsonResponse(request.url, { subjects: { items: [] } });
        }
        if (url.hostname === "search.youku.com") {
          return jsonResponse(request.url, { message: "success", pageComponentList: [] });
        }
        if (url.hostname === "search.video.iqiyi.com") {
          return jsonResponse(request.url, { code: "A00000", data: { code: 0, docinfos: [] } });
        }
        if (url.hostname === "pbaccess.video.qq.com") {
          const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
          return jsonResponse(
            request.url,
            body.page_params?.page_id === "detail_page_introduction"
              ? tencentPage([
                  {
                    item_params: {
                      title: "连载中的剧",
                      year: "2026",
                      type: "2",
                      type_name: "电视剧",
                    },
                  },
                ])
              : tencentPage(
                  tencentAired.map((item_params) => ({ item_params })),
                  {},
                ),
          );
        }
        throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
      },
      invokeModel: markAllNotFound,
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
      },
      now: () => T0,
    });

    await worker.scheduled(createScheduledController(T0));
    const exploreMsg = emitted.find((m) => m.jobType === EXPLORATION_JOB_TYPE)!;
    emitted.length = 0;
    await worker.queue(createQueueBatch([exploreMsg]));
    // The fast path submits Tencent; the model only concludes the other platforms.
    expect(openNamespaces(outbound.modelRequests[0]!)).not.toContain("tencent");

    await worker.scheduled(createScheduledController(T0));
    const evidenceMsgs = emitted.filter((m) => m.jobType === EVIDENCE_CHECK_JOB_TYPE);
    expect(evidenceMsgs).toHaveLength(1);
    await worker.queue(createQueueBatch(evidenceMsgs));

    const assoc = await testDb.readDb
      .selectFrom("associations")
      .select(["id", "status"])
      .where("media_id", "=", media.id)
      .where("namespace", "=", "tencent")
      .executeTakeFirstOrThrow();
    expect(assoc.status).toBe("confirmed");
    expect(
      await testDb.readDb
        .selectFrom("segments")
        .select(["season", "episode_start", "episode_end", "target_episode_start", "non_linear"])
        .where("association_id", "=", assoc.id)
        .execute(),
    ).toEqual([
      {
        season: 1,
        episode_start: 1,
        episode_end: null,
        target_episode_start: 1,
        non_linear: false,
      },
    ]);
  });

  /**
   * A TV media (TMDB-based when `tmdbSeason` is given, else Douban-based without a subject) with an
   * open platform demand, a Tencent cover discovery does not find, and a model that plays `script`
   * one call per turn, then marks every open namespace not found.
   */
  async function tencentCase(opts: {
    title: string;
    seasons: Array<{ season: number; episodeCount: number; airYear: number | null }>;
    demandSeason: number;
    tmdbSeason?: Array<{ episode_number: number; air_date: string | null }>;
    cover: { cid: string; year: number; features: number };
    script: Array<[string, ModelToolCall["arguments"]]>;
  }) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const media = await testDb.writeDb
      .insertInto("media")
      .values({
        type: "tv",
        baseline: opts.tmdbSeason ? "tmdb" : "douban",
        title: opts.title,
        original_title: opts.title,
        year: opts.seasons[0]!.airYear,
        seasons: JSON.stringify(opts.seasons),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (opts.tmdbSeason) {
      await testDb.writeDb
        .insertInto("associations")
        .values({
          status: "confirmed",
          is_external_id: true,
          media_id: media.id,
          namespace: "tmdb",
          native_id: "tv:991980",
        })
        .execute();
    }
    await testDb.writeDb
      .insertInto("demands")
      .values({
        media_id: media.id,
        season: opts.demandSeason,
        namespace_group: "platform",
        status: "open",
        next_eligible_at: T0,
        last_demanded_at: T0,
      })
      .execute();

    const items =
      opts.cover.features > 0
        ? Array.from({ length: opts.cover.features }, (_, i) => ({
            vid: `v_${opts.cover.cid}_${i + 1}`,
            title: String(i + 1),
            c_title_output: String(i + 1),
            play_title: `第${i + 1}集`,
            is_trailer: "0",
          }))
        : [{ vid: `v_${opts.cover.cid}_pv`, title: "预告", play_title: "预告片", is_trailer: "1" }];
    const tencentPage = (item_datas: unknown[]) => ({
      ret: 0,
      msg: "",
      data: { module_list_datas: [{ module_datas: [{ item_data_lists: { item_datas } }] }] },
    });
    const invokeModel = (request: ModelInvocationRequest): ModelInvocationResponse => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      const step = opts.script[turn];
      if (!step) return markAllNotFound(request);
      return {
        content: null,
        toolCalls: [{ id: `call_${turn}`, name: step[0], arguments: step[1] }],
        model: "test-model",
      };
    };
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (request.namespace === "tmdb" && url.pathname.endsWith(`/season/${opts.demandSeason}`)) {
          return jsonResponse(request.url, {
            season_number: opts.demandSeason,
            episodes: opts.tmdbSeason,
          });
        }
        if (request.namespace === "tmdb" && url.pathname.endsWith("/tv/991980")) {
          return jsonResponse(request.url, {
            id: 991980,
            name: opts.title,
            original_name: opts.title,
            seasons: opts.seasons.map((s) => ({
              season_number: s.season,
              episode_count: s.episodeCount,
            })),
            external_ids: {},
          });
        }
        if (request.namespace === "trakt") return jsonResponse(request.url, []);
        if (url.hostname === "api.so.360kan.com") {
          return jsonResponse(request.url, { code: 0, data: { longData: { rows: [] } } });
        }
        if (url.pathname === "/api/v2/search/subjects") {
          return jsonResponse(request.url, { subjects: { items: [] } });
        }
        if (url.hostname === "search.youku.com") {
          return jsonResponse(request.url, { message: "success", pageComponentList: [] });
        }
        if (url.hostname === "search.video.iqiyi.com") {
          return jsonResponse(request.url, { code: "A00000", data: { code: 0, docinfos: [] } });
        }
        if (url.hostname === "pbaccess.video.qq.com") {
          const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
          return jsonResponse(
            request.url,
            body.page_params?.page_id === "detail_page_introduction"
              ? tencentPage([
                  {
                    item_params: {
                      title: opts.title,
                      year: String(opts.cover.year),
                      type: "2",
                      type_name: "电视剧",
                    },
                  },
                ])
              : tencentPage(items.map((item_params) => ({ item_params }))),
          );
        }
        throw new Error(`Unexpected outbound request: ${request.namespace} ${request.url}`);
      },
      invokeModel,
    });
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        exploration: { dailyBudget: 10 },
      },
      now: () => T0,
    });
    await worker.scheduled(createScheduledController(T0));
    // A Douban-based media without a subject also gets a catalog job: run the platform one.
    const platformJob = await testDb.readDb
      .selectFrom("background_jobs")
      .select("id")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .where(sql<string>`payload->>'namespaceGroup'`, "=", "platform")
      .executeTakeFirstOrThrow();
    const exploreMsg = emitted.find((m) => m.jobId === platformJob.id)!;
    await worker.queue(createQueueBatch([exploreMsg]));

    /** What the conclusion tool answered at script turn `turn`. */
    const toolResult = (turn: number) =>
      JSON.parse(
        outbound.modelRequests[turn + 1]!.messages.filter((m) => m.role === "tool").at(-1)!.content,
      ) as Record<string, unknown>;
    const changeRequests = await testDb.readDb
      .selectFrom("change_requests")
      .select(["native_id", "segments"])
      .where("namespace", "=", "tencent")
      .execute();
    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("id", "=", exploreMsg.jobId)
      .executeTakeFirstOrThrow();
    const tencentOutcome = (
      job.result as { platformOutcomes: Array<{ namespace: string; status: string }> }
    ).platformOutcomes.find((o) => o.namespace === "tencent");
    return { outbound, toolResult, changeRequests, tencentOutcome };
  }

  const coverUrl = (cid: string) => `https://v.qq.com/x/cover/${cid}.html`;

  test("an airing collection with fewer episodes than the season is submitted open-ended, not marked not found (#198 庶女)", async () => {
    const cid = "mzc00200a8uyri7";
    const { outbound, toolResult, changeRequests } = await tencentCase({
      title: "庶女",
      // Douban-based, no TMDB yet: whether season 1 still airs is unknown.
      seasons: [{ season: 1, episodeCount: 24, airYear: 2026 }],
      demandSeason: 1,
      cover: { cid, year: 2026, features: 15 },
      script: [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        [
          "mark_not_found",
          {
            namespace: "tencent",
            reason: "only 15 feature episodes, fewer than the 24 of the season",
          },
        ],
        [
          "submit_mapping",
          {
            namespace: "tencent",
            canonicalId: cid,
            segments: [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
          },
        ],
      ],
    });
    expect(outbound.modelRequests[0]!.messages[1]!.content).toContain('"lastAiredEpisode": null');
    expect(toolResult(1)).toMatchObject({
      ok: false,
      error: "REQUESTED_SEASON_CANDIDATE_FITS",
      candidates: [cid],
    });
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toEqual([
      {
        native_id: cid,
        segments: [expect.objectContaining({ season: 1, episodeStart: 1, episodeEnd: null })],
      },
    ]);
  });

  test("a collection with no episodes before the premiere is submitted as the season, not marked not found (#198 古乐风华录)", async () => {
    const cid = "mzc002001plkc0p";
    const { toolResult, changeRequests } = await tencentCase({
      title: "古乐风华录",
      seasons: [{ season: 1, episodeCount: 40, airYear: 2026 }],
      demandSeason: 1,
      // Premieres after T0 (2026-11-24): lastAiredEpisode 0.
      tmdbSeason: Array.from({ length: 40 }, (_, i) => ({
        episode_number: i + 1,
        air_date: i < 2 ? "2026-11-29" : null,
      })),
      cover: { cid, year: 2026, features: 0 },
      script: [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        [
          "mark_not_found",
          { namespace: "tencent", reason: "zero feature episodes; scheduled to begin on 11-29" },
        ],
        ["submit_mapping", { namespace: "tencent", canonicalId: cid }],
      ],
    });
    expect(toolResult(1)).toMatchObject({ ok: false, error: "REQUESTED_SEASON_CANDIDATE_FITS" });
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toEqual([
      {
        native_id: cid,
        segments: [expect.objectContaining({ season: 1, episodeStart: 1, episodeEnd: null })],
      },
    ]);
  });

  // 心诉 (iqiyi 2832146796149801, tmdb:tv:279405) and 金枝 (tencent mzc002001bw7ao5,
  // tmdb:tv:287722) badcase (#496): TMDB lists season 1 as one undated placeholder episode, no
  // season year; the platform page holds trailers only.
  const placeholderCase = (
    tmdbSeason: Array<{ episode_number: number; air_date: string | null }>,
    script: (cid: string) => Array<[string, ModelToolCall["arguments"]]>,
  ) => {
    const cid = "mzc002001bw7ao5";
    return tencentCase({
      title: "金枝",
      seasons: [{ season: 1, episodeCount: tmdbSeason.length, airYear: null }],
      demandSeason: 1,
      tmdbSeason,
      cover: { cid, year: 2026, features: 0 },
      script: script(cid),
    });
  };
  const submitOpen = (cid: string): [string, ModelToolCall["arguments"]] => [
    "submit_mapping",
    {
      namespace: "tencent",
      canonicalId: cid,
      segments: [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
    },
  ];
  const submitsOpen = (cid: string): Array<[string, ModelToolCall["arguments"]]> => [
    ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
    submitOpen(cid),
    // The gate's conflicts (no year anywhere, no feature episode yet) go to the review agent.
    submitOpen(cid),
  ];

  test("an open end over an undated placeholder season is submitted for a trailers-only collection (#496 心诉, 金枝)", async () => {
    const { toolResult, changeRequests } = await placeholderCase(
      [{ episode_number: 1, air_date: null }],
      submitsOpen,
    );
    expect(toolResult(1)).toMatchObject({
      ok: false,
      error: "GATE_CONFLICTS",
      conflicts: expect.arrayContaining([expect.objectContaining({ code: "year_missing" })]),
    });
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toEqual([
      {
        native_id: "mzc002001bw7ao5",
        segments: [
          expect.objectContaining({
            season: 1,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
          }),
        ],
      },
    ]);
  });

  // 咸鱼飞升 (mgtv 755817) badcase (#541): the prompt did not say a page with no feature episode is
  // an unreleased season's, so the model refused it itself as recut_or_short.
  test("the prompt has an unreleased season's official page submitted without feature episodes (#541 咸鱼飞升)", async () => {
    const cid = "mzc002001bw7ao5";
    const { outbound, toolResult, changeRequests } = await tencentCase({
      title: "咸鱼飞升",
      seasons: [{ season: 1, episodeCount: 1, airYear: null }],
      demandSeason: 1,
      tmdbSeason: [{ episode_number: 1, air_date: null }],
      cover: { cid, year: 2026, features: 0 },
      script: submitsOpen(cid),
    });
    const system = outbound.modelRequests[0]!.messages[0]!.content;
    expect(system).toMatch(/lookups that do not depend on each other's results in the same turn/);
    expect(system).toMatch(
      /undatedListing or emptySeason[^\n]*featureEpisodeCount 0[^\n]*submit \{ season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 \}/,
    );
    expect(system).toMatch(
      /aired or finished is not covered by a page with featureEpisodeCount 0, and commentary, fan content, or trailers of another work/,
    );
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toHaveLength(1);
  });

  const emptySeasonCase = (season3: { episodeCount: number; airYear: number | null }) => {
    const cid = "mzc002001bw7ao5";
    return tencentCase({
      title: "天宝伏妖录",
      seasons: [
        { season: 1, episodeCount: 13, airYear: 2020 },
        { season: 2, episodeCount: 13, airYear: 2021 },
        { season: 3, ...season3 },
      ],
      demandSeason: 3,
      tmdbSeason: [],
      cover: { cid, year: 2049, features: 0 },
      script: [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        ...[1, 2].map((): [string, ModelToolCall["arguments"]] => [
          "submit_mapping",
          {
            namespace: "tencent",
            canonicalId: cid,
            segments: [{ season: 3, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
          },
        ]),
      ],
    });
  };

  test("an open end over an unreleased empty season is submitted for a page with no feature episode (#539, #541 天宝伏妖录)", async () => {
    const { toolResult, changeRequests } = await emptySeasonCase({
      episodeCount: 0,
      airYear: null,
    });
    expect(toolResult(1)).toMatchObject({ ok: false, error: "GATE_CONFLICTS" });
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toEqual([
      {
        native_id: "mzc002001bw7ao5",
        segments: [expect.objectContaining({ season: 3, episodeStart: 1, episodeEnd: null })],
      },
    ]);
  });

  test.each([
    { name: "dates", season3: { episodeCount: 0, airYear: 2023 } },
    { name: "counts episodes in", season3: { episodeCount: 13, airYear: null } },
  ])(
    "an empty episode list of a season the catalog $name does not excuse a page with no feature episode (#541)",
    async ({ season3 }) => {
      const { toolResult, changeRequests } = await emptySeasonCase(season3);
      expect(toolResult(1)).toMatchObject({ ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION" });
      expect(changeRequests).toEqual([]);
    },
  );

  test("a season with an aired episode is not excused by a trailers-only collection (#496)", async () => {
    // Episode 1 aired before T0: the season has started, so the collection must hold it.
    const { toolResult, changeRequests } = await placeholderCase(
      [
        { episode_number: 1, air_date: "2026-11-20" },
        { episode_number: 2, air_date: null },
      ],
      submitsOpen,
    );
    expect(toolResult(1)).toMatchObject({ ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION" });
    expect(changeRequests).toEqual([]);
  });

  test("an undated placeholder season does not excuse a finite range on a trailers-only collection (#496)", async () => {
    const { toolResult, changeRequests } = await placeholderCase(
      [{ episode_number: 1, air_date: null }],
      (cid) => [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        [
          "submit_mapping",
          {
            namespace: "tencent",
            canonicalId: cid,
            segments: [{ season: 1, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 1 }],
          },
        ],
      ],
    );
    expect(toolResult(1)).toMatchObject({ ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION" });
    expect(changeRequests).toEqual([]);
  });

  test("season 1 is submitted when a newer season exists, and season 2 does not take season 1's collection (#199 青之芦苇)", async () => {
    const cid = "mzc00200aoashi1";
    const seasons = [
      { season: 1, episodeCount: 24, airYear: 2022 },
      { season: 2, episodeCount: 24, airYear: 2026 },
    ];
    const cover = { cid, year: 2022, features: 24 };
    const notSeason2: [string, ModelToolCall["arguments"]] = [
      "mark_not_found",
      { namespace: "tencent", reason: "only the 2022 first season, not the 2026 second season" },
    ];
    const first = await tencentCase({
      title: "青之芦苇",
      seasons,
      demandSeason: 1,
      cover,
      script: [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        notSeason2,
        ["submit_mapping", { namespace: "tencent", canonicalId: cid }],
      ],
    });
    expect(first.toolResult(1)).toMatchObject({ ok: false, candidates: [cid] });
    expect(first.changeRequests).toEqual([
      {
        native_id: cid,
        segments: [expect.objectContaining({ season: 1, episodeStart: 1, episodeEnd: 24 })],
      },
    ]);

    const second = await tencentCase({
      title: "青之芦苇",
      seasons,
      demandSeason: 2,
      cover,
      script: [["get_collection", { namespace: "tencent", id: coverUrl(cid) }], notSeason2],
    });
    expect(second.toolResult(1)).toMatchObject({ ok: true });
    expect(second.changeRequests).toEqual([]);
    expect(second.tencentOutcome?.status).toBe("not_found");
  });

  test("a finished collection of another work, short of the season's episodes, is still rejected (#198)", async () => {
    const cid = "mzc00200shortv1";
    const { toolResult, changeRequests, tencentOutcome } = await tencentCase({
      title: "庶女",
      seasons: [{ season: 1, episodeCount: 24, airYear: 2019 }],
      demandSeason: 1,
      cover: { cid, year: 2019, features: 12 },
      script: [
        ["get_collection", { namespace: "tencent", id: coverUrl(cid) }],
        [
          "submit_mapping",
          {
            namespace: "tencent",
            canonicalId: cid,
            segments: [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
          },
        ],
        ["mark_not_found", { namespace: "tencent", reason: "a 12-episode short version" }],
      ],
    });
    expect(toolResult(1)).toMatchObject({ ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION" });
    expect(toolResult(2)).toMatchObject({ ok: true });
    expect(changeRequests).toEqual([]);
    expect(tencentOutcome?.status).toBe("not_found");
  });
});
