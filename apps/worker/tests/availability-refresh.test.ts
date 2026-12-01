import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  AVAILABILITY_REFRESH_JOB_TYPE,
  createFakeOutboundClient,
  extractCollectionDisplay,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
} from "@media-ref/core";
import type { AssociationAvailabilityRow } from "@media-ref/db";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";

function jsonResponse(url: string, payload: unknown): ExternalHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function scheduledAt(now: Date): ScheduledController {
  return { scheduledTime: now.getTime(), cron: "* * * * *", noRetry() {} };
}

function queueBatch(bodies: JobQueueMessage[], timestamp: Date): MessageBatch<JobQueueMessage> {
  return {
    queue: "media-ref-jobs",
    messages: bodies.map(
      (body, index) =>
        ({
          id: `msg-${index}-${body.jobId}`,
          timestamp,
          body,
          attempts: 1,
          ack() {},
          retry() {},
        }) as Message<JobQueueMessage>,
    ),
    metadata: { metrics: { backlogCount: bodies.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

/** 奥德赛 on Bilibili after its feature went up, and a Tencent cover still tagged 预告片. */
function platformStub(request: ExternalHttpRequest): ExternalHttpResponse {
  if (request.url.startsWith("https://api.bilibili.com/pgc/view/web/season?season_id=261280")) {
    return jsonResponse(request.url, {
      code: 0,
      message: "success",
      result: {
        season_id: 261280,
        title: "奥德赛",
        type: 2,
        publish: { is_started: 1, is_finish: 1, pub_time_show: "2026年12月01日00:00" },
        episodes: [{ id: 2612801, title: "正片", badge: "会员", badge_type: 0, section_type: 0 }],
      },
    });
  }
  // 复仇者联盟5: no release marker any more, but no feature listed yet either.
  if (request.url.startsWith("https://api.bilibili.com/pgc/view/web/season?season_id=264806")) {
    return jsonResponse(request.url, {
      code: 0,
      message: "success",
      result: {
        season_id: 264806,
        title: "复仇者联盟5：毁灭之日",
        type: 2,
        publish: { is_started: 1, is_finish: 0, pub_time_show: "2026年12月16日00:00" },
        episodes: [],
      },
    });
  }
  if (request.url.startsWith("https://pbaccess.video.qq.com/")) {
    const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
    const items =
      body.page_params?.page_id === "detail_page_introduction"
        ? [{ title: "珠穆朗玛：云中彼岸", year: "2026", type: "1", tag_text: "预告片" }]
        : [{ vid: "tr1", title: "定档预告", is_trailer: "1" }];
    return jsonResponse(request.url, {
      ret: 0,
      msg: "",
      data: {
        module_list_datas: [
          {
            module_datas: [
              {
                module_params: {},
                item_data_lists: { item_datas: items.map((item_params) => ({ item_params })) },
              },
            ],
          },
        ],
      },
    });
  }
  throw new Error(`Unexpected request: ${request.url}`);
}

describe("availability refresh (#240)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.cleanup();
  });

  test("approval evidence sets a film page's availability; TV and catalog evidence leave it alone", () => {
    const evidence = (mediaType: string, collection: Record<string, unknown>) => ({
      checkedAt: "2026-11-30T00:00:00.000Z",
      catalog: { mediaType },
      collection: { namespace: "bilibili", title: "奥德赛", ...collection },
    });
    expect(
      extractCollectionDisplay(evidence("movie", { featureEpisodeCount: null, previewOnly: true })),
    ).toMatchObject({
      availability: "preview_only",
      availability_checked_at: new Date("2026-11-30T00:00:00.000Z"),
    });
    expect(extractCollectionDisplay(evidence("movie", { featureEpisodeCount: 1 }))).toMatchObject({
      availability: "feature",
    });
    // An empty or unreadable list without the platform's mark is not known, never a preview (#151).
    for (const count of [null, 0]) {
      expect(
        extractCollectionDisplay(evidence("movie", { featureEpisodeCount: count })),
      ).toMatchObject({ availability: null });
    }
    expect(
      extractCollectionDisplay(evidence("tv", { featureEpisodeCount: 0, previewOnly: true })),
    ).not.toHaveProperty("availability");
    expect(
      extractCollectionDisplay({
        catalog: { mediaType: "movie" },
        collection: { namespace: "douban", title: "奥德赛" },
      }),
    ).not.toHaveProperty("availability");
  });

  test("re-reads trailer-only film pages daily and recent unknown ones once, turning them to feature", async () => {
    const testDb: TestDbHandle = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const now = new Date("2026-12-01T00:15:00.000Z");
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

    const addPage = async (input: {
      type: "movie" | "tv";
      year: number;
      namespace: "bilibili" | "youku" | "tencent";
      nativeId: string;
      availability: AssociationAvailabilityRow | null;
      checkedAt: Date | null;
    }) => {
      const media = await db
        .insertInto("media")
        .values({ type: input.type, title: input.nativeId, year: input.year })
        .returning("id")
        .executeTakeFirstOrThrow();
      const variant = await db
        .insertInto("variants")
        .values({ media_id: media.id, platform: input.namespace, description: "原声" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const association = await db
        .insertInto("associations")
        .values({
          media_id: media.id,
          namespace: input.namespace,
          native_id: input.nativeId,
          variant_id: variant.id,
          status: "confirmed",
          availability: input.availability,
          availability_checked_at: input.checkedAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return association.id;
    };

    // 奥德赛: shown as trailers only, last read two days ago; its feature is up now.
    const odyssey = await addPage({
      type: "movie",
      year: 2026,
      namespace: "bilibili",
      nativeId: "ss261280",
      availability: "preview_only",
      checkedAt: hoursAgo(48),
    });
    // Shown as trailers only; today's read is inconclusive, so it stays a preview and is read again.
    const inconclusive = await addPage({
      type: "movie",
      year: 2026,
      namespace: "bilibili",
      nativeId: "ss264806",
      availability: "preview_only",
      checkedAt: hoursAgo(48),
    });
    // Read an hour ago: not again today.
    const freshPreview = await addPage({
      type: "movie",
      year: 2026,
      namespace: "youku",
      nativeId: "dedc0dbcef234f7fbe68",
      availability: "preview_only",
      checkedAt: hoursAgo(1),
    });
    // Approved before availability was recorded, this year's film: read once.
    const recentUnknown = await addPage({
      type: "movie",
      year: 2026,
      namespace: "tencent",
      nativeId: "mzc00200tfbe6n8",
      availability: null,
      checkedAt: null,
    });
    // An old film and a series are left as they are shown today.
    const oldFilm = await addPage({
      type: "movie",
      year: 2009,
      namespace: "youku",
      nativeId: "cc161626962411de83b1",
      availability: null,
      checkedAt: null,
    });
    const series = await addPage({
      type: "tv",
      year: 2026,
      namespace: "bilibili",
      nativeId: "ss999999",
      availability: null,
      checkedAt: null,
    });

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound: createFakeOutboundClient({ fetchExternal: platformStub }),
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { enableDailyTmdbSync: false, enableExplorationScheduling: false },
      now: () => now,
    });

    const run = async (at: Date) => {
      await worker.scheduled(scheduledAt(at));
      const refreshes = emitted
        .splice(0)
        .filter((m) => m.jobType === AVAILABILITY_REFRESH_JOB_TYPE);
      if (refreshes.length > 0) await worker.queue(queueBatch(refreshes, at));
      return refreshes.map((m) => (m.payload as { associationId: string }).associationId).sort();
    };

    expect(await run(now)).toEqual([odyssey, inconclusive, recentUnknown].sort());

    const rows = await db
      .selectFrom("associations")
      .select(["id", "availability", "availability_checked_at"])
      .execute();
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(odyssey)).toMatchObject({
      availability: "feature",
      availability_checked_at: now,
    });
    expect(byId.get(recentUnknown)).toMatchObject({
      availability: "preview_only",
      availability_checked_at: now,
    });
    expect(byId.get(inconclusive)).toMatchObject({
      availability: "preview_only",
      availability_checked_at: now,
    });
    expect(byId.get(freshPreview)).toMatchObject({ availability: "preview_only" });
    expect(byId.get(oldFilm)).toMatchObject({ availability: null, availability_checked_at: null });
    expect(byId.get(series)).toMatchObject({ availability: null, availability_checked_at: null });

    // Off the quarter hour nothing is swept; on the next one, nothing is due yet.
    expect(await run(new Date(now.getTime() + 60_000))).toEqual([]);
    expect(await run(new Date(now.getTime() + 15 * 60_000))).toEqual([]);
  });
});
