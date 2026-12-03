import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import { createApiApp } from "@media-ref/api/app";
import { resolveEpisode, type SegmentInput } from "@media-ref/client";
import {
  bilibiliAdapter,
  createAdapterRegistry,
  createChangeRequest,
  createEvidenceCheckJobHandler,
  ensureExplorationAgentUser,
  LOCK_CONTENTION_ERROR_PREFIX,
  createTier1Adapter,
  rejectChangeRequest,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
  type JobQueueMessage,
  type Tier2Adapter,
} from "@media-ref/core";
import { createFakeOutboundClient, premieredOn } from "./bilibili-premiere.ts";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { sql } from "kysely";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import {
  createRpcClients,
  expectRpcError,
  fromProtoChangeRequestStatus,
  getChangeRequestStateRpc,
  getMediaDocumentRpc,
  issueApiKeyRpc,
  mediaRef,
  signUpAndVerifyUser,
  TEST_BASE_URL,
  toProtoSegmentInput,
} from "./rpc-helpers.ts";

const TEST_AUTH_SECRET = "test-secret-for-evidence-check-integration-tests-0123456789abcdef";

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function makeBilibiliEpisodes(count: number, includeTrailers = true) {
  const episodes: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= count; i += 1) {
    episodes.push({
      id: 341200 + i,
      title: String(i),
      long_title: `第${i}话`,
      badge: i > 1 ? "会员" : "",
      badge_type: 0,
      section_type: 0,
      duration: 1435000,
    });
  }
  if (includeTrailers) {
    episodes.push({
      id: 990001,
      title: "预告",
      long_title: "下集预告",
      badge: "预告",
      badge_type: 1,
      section_type: 0,
      duration: 30000,
    });
    episodes.push({
      id: 990002,
      title: "PV",
      long_title: "正式PV",
      badge: "",
      badge_type: 0,
      section_type: 1,
      duration: 90000,
    });
  }
  return episodes;
}

async function setupVerifiedUserAndKeys(
  app: ReturnType<typeof createApiApp>,
  outbound: ReturnType<typeof createFakeOutboundClient>,
  email: string,
) {
  const { userId, cookie } = await signUpAndVerifyUser(app, outbound, {
    email,
    name: "Tester",
  });
  const submitKey = await issueApiKeyRpc(app, cookie, { name: "Submit Key", canSubmit: true });
  const readKey = await issueApiKeyRpc(app, cookie, { name: "Read Key", canSubmit: false });

  return {
    userId,
    cookie,
    submitKey: submitKey.key,
    readKey: readKey.key,
  };
}

function createScheduledController(scheduledTime: Date): ScheduledController {
  return {
    scheduledTime: scheduledTime.getTime(),
    cron: "* * * * *",
    noRetry() {},
  };
}

function createQueueBatch(bodies: JobQueueMessage[], timestamp: Date = new Date()) {
  const tracked = bodies.map((body, index) => {
    const entry = {
      acked: false,
      retried: false,
      message: {
        id: `msg-${index + 1}-${body.jobId}-gen-${body.leaseGeneration}`,
        timestamp,
        body,
        attempts: 1,
        ack() {
          entry.acked = true;
        },
        retry() {
          entry.retried = true;
        },
      } as Message<JobQueueMessage>,
    };
    return entry;
  });

  const batch: MessageBatch<JobQueueMessage> = {
    queue: "media-ref-jobs",
    messages: tracked.map((entry) => entry.message),
    metadata: { metrics: { backlogCount: tracked.length, backlogBytes: 0 } },
    ackAll() {
      for (const entry of tracked) {
        entry.acked = true;
      }
    },
    retryAll() {
      for (const entry of tracked) {
        entry.retried = true;
      }
    },
  };

  return { batch, tracked };
}

function createDefaultBilibiliAndTmdbStub() {
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    if (request.kind === "catalog" && request.namespace === "tmdb") {
      if (request.url.includes("/tv/95479")) {
        return jsonResponse(request.url, {
          id: 95479,
          name: "咒术回战",
          original_name: "呪術廻戦",
          first_air_date: "2020-10-03",
          seasons: [
            { season_number: 0, episode_count: 5, air_date: "2020-12-26" },
            { season_number: 1, episode_count: 24, air_date: "2020-10-03" },
          ],
          external_ids: {
            imdb_id: "tt12343534",
            tvdb_id: 377543,
          },
        });
      }
      if (request.url.includes("/tv/108545")) {
        return jsonResponse(request.url, {
          id: 108545,
          name: "三体",
          original_name: "三体",
          first_air_date: "2023-01-15",
          seasons: [{ season_number: 1, episode_count: 30, air_date: "2023-01-15" }],
          external_ids: {
            imdb_id: "tt20242042",
            tvdb_id: 400100,
          },
        });
      }
      if (request.url.includes("/movie/550")) {
        return jsonResponse(request.url, {
          id: 550,
          title: "搏击俱乐部",
          original_title: "Fight Club",
          release_date: "1999-10-15",
          external_ids: {
            imdb_id: "tt0137523",
          },
        });
      }
      return jsonResponse(request.url, { status_code: 34, status_message: "Not found" }, 404);
    }

    if (request.kind === "catalog" && request.namespace === "trakt") {
      return jsonResponse(request.url, []);
    }

    if (request.kind === "platform" && request.namespace === "bilibili") {
      if (request.url.includes("ep_id=341208")) {
        return jsonResponse(request.url, {
          code: 0,
          message: "success",
          result: { season_id: 34430, title: "咒术回战" },
        });
      }
      if (request.url.includes("media_id=28229899")) {
        return jsonResponse(request.url, {
          code: 0,
          message: "success",
          result: { media: { media_id: 28229899, season_id: 34430 } },
        });
      }
      if (request.url.includes("season_id=34430")) {
        return jsonResponse(request.url, {
          code: 0,
          message: "success",
          result: {
            season_id: 34430,
            title: "咒术回战",
            jp_title: "呪術廻戦",
            type: 1,
            ...premieredOn("2020-10-03 01:25:00"),
            episodes: makeBilibiliEpisodes(24, true),
            section: [{ title: "PV", episodes: [{ id: 880001, title: "PV1", section_type: 0 }] }],
          },
        });
      }
      if (request.url.includes("season_id=77777")) {
        // Conflicting year (2024 instead of 2020)
        return jsonResponse(request.url, {
          code: 0,
          message: "success",
          result: {
            season_id: 77777,
            title: "咒术回战",
            jp_title: "呪術廻戦",
            type: 1,
            ...premieredOn("2024-07-01 00:00:00"),
            episodes: makeBilibiliEpisodes(24, false),
          },
        });
      }
      if (request.url.includes("season_id=404404")) {
        return jsonResponse(request.url, { code: -404, message: "啥都木有" });
      }
      if (request.url.includes("season_id=43123")) {
        return jsonResponse(request.url, {
          code: 0,
          message: "success",
          result: {
            season_id: 43123,
            title: "三体",
            type: 5,
            ...premieredOn("2023-01-15 21:30:00"),
            episodes: makeBilibiliEpisodes(30, true),
          },
        });
      }
    }

    throw new Error(
      `Unexpected outbound request: ${request.kind}:${request.namespace} ${request.url}`,
    );
  };
}

describe("Bilibili adapter & Evidence Gate Step 1 end-to-end (#10)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle) {
        await handle.cleanup();
      }
    }
  });

  test("canonicalizes Bilibili URLs/IDs on submit, rejects invalid URLs, and auto-approves matching evidence via scheduled + queue", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T18:00:00.000Z");
    const outbound = createFakeOutboundClient({
      fetchExternal: createDefaultBilibiliAndTmdbStub(),
    });

    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });

    const user = await setupVerifiedUserAndKeys(app, outbound, "bili-submitter@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // 1. Invalid Bilibili URLs / IDs are rejected immediately with 400 INVALID_NATIVE_ID
    for (const badInput of [
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "av170001",
      "https://evil.example.com/bangumi/play/ss34430",
      "34430",
    ]) {
      const badErr = await expectRpcError(
        submitRpc.changeRequest.createChangeRequest({
          target: mediaRef("tmdb:tv:95479"),
          namespace: "bilibili",
          nativeId: badInput,
          variantDescription: "原声",
          segments: [
            toProtoSegmentInput({
              season: 1,
              episodeStart: 1,
              episodeEnd: 24,
              targetEpisodeStart: 1,
              baseline: "tmdb",
            }),
          ],
        }),
      );
      expect(badErr.status).toBe(400);
      expect(badErr.code).toBe("INVALID_NATIVE_ID");
    }

    // 2. All valid Bilibili URL/ID forms canonicalize to ss34430 and enter pending_evidence
    const urlVariants = [
      "https://www.bilibili.com/bangumi/play/ss34430",
      "https://m.bilibili.com/bangumi/play/ss34430?from=search",
      "https://www.bilibili.com/bangumi/play/ep341208",
      "https://www.bilibili.com/bangumi/media/md28229899",
      "ss34430",
    ];
    const submittedIds: string[] = [];
    for (const [index, rawInput] of urlVariants.entries()) {
      const res = await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:tv:95479"),
        namespace: "bilibili",
        nativeId: rawInput,
        variantDescription: index === 0 ? "原声" : `原声-${index}`,
        segments: [
          toProtoSegmentInput({
            season: 1,
            episodeStart: 1,
            episodeEnd: 24,
            targetEpisodeStart: 1,
            baseline: "tmdb",
          }),
        ],
      });
      const cr = res.changeRequest!;
      expect(fromProtoChangeRequestStatus(cr.status)).toBe("pending_evidence");
      expect(cr.rawNativeId).toBe(rawInput);
      expect(cr.nativeId).toBe("ss34430");
      submittedIds.push(cr.id);
    }

    // Before background worker runs, media is NOT readable yet
    const preReadErr = await expectRpcError(
      getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479"),
    );
    expect(preReadErr.status).toBe(404);

    // 3. Run Background Worker scheduled -> queue on the first enqueued evidence_check job
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { tmdb: { accessToken: "test-tmdb-token" } },
      now: () => t0,
    });

    await worker.scheduled(createScheduledController(t0));
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    const firstEvidenceMsg = emitted.find(
      (msg) => msg.jobType === "evidence_check" && msg.payload.changeRequestId === submittedIds[0],
    );
    expect(firstEvidenceMsg).toBeDefined();

    const { batch, tracked } = createQueueBatch([firstEvidenceMsg!], t0);
    const summary = await worker.queue(batch);
    expect(summary.completed).toBe(1);
    expect(tracked[0]?.acked).toBe(true);

    // 4. Change request is now auto-approved with recorded evidence and null reviewerUserId
    const crStatusBody = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      submittedIds[0]!,
    );
    expect(crStatusBody.status).toBe("approved");
    expect(crStatusBody.reviewerUserId).toBeNull();
    expect(crStatusBody.decisionReason).toBe("evidence_gate_passed");
    expect(crStatusBody.evidence).toBeTruthy();

    // 5. Media document is now readable via MediaService.GetMedia and usable with resolveEpisode
    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479");
    expect(mediaBody.document.associations).toHaveLength(1);
    expect(mediaBody.document.associations[0]).toMatchObject({
      namespace: "bilibili",
      nativeId: "ss34430",
      status: "confirmed",
    });
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 1, episode: 5 }),
    ).toMatchObject({
      kind: "mapped",
      nativeId: "ss34430",
      targetEpisode: 5,
    });
  });

  test("routes conflicting evidence and platform not_found to needs_review with structured reasons and hides from default read API", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T19:00:00.000Z");
    const outbound = createFakeOutboundClient({
      fetchExternal: createDefaultBilibiliAndTmdbStub(),
    });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });

    const user = await setupVerifiedUserAndKeys(app, outbound, "conflict-tester@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // Strict Protobuf JSON rejects extra unknown fields like externalIds
    const unknownFieldRes = await app.fetch(
      new Request(`${TEST_BASE_URL}/mediaref.v1.ChangeRequestService/CreateChangeRequest`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": user.submitKey },
        body: JSON.stringify({
          target: { tmdb: { type: "MEDIA_TYPE_TV", id: 95479 } },
          namespace: "bilibili",
          nativeId: "ss77777",
          variantDescription: "原声",
          externalIds: { imdb: "tt12343534" },
          segments: [],
        }),
      }),
    );
    expect(unknownFieldRes.status).toBe(400);

    // Submit conflicting year collection (ss77777)
    const conflictSubmitRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss77777",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const conflictCr = conflictSubmitRes.changeRequest!;

    // Submit non-existent Bilibili collection (ss404404 -> code -404)
    const missingSubmitRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss404404",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const missingCr = missingSubmitRes.changeRequest!;

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { tmdb: { accessToken: "test-tmdb-token" } },
      now: () => t0,
    });

    await worker.scheduled(createScheduledController(t0));
    expect(emitted).toHaveLength(2);
    const { batch } = createQueueBatch(emitted, t0);
    const summary = await worker.queue(batch);
    expect(summary.completed).toBe(2);

    // Inspect both change requests
    const conflictInspect = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      conflictCr.id,
    );
    expect(conflictInspect.status).toBe("needs_review");
    expect(conflictInspect.conflictReason).toBe("year_mismatch");
    expect(conflictInspect.decisionReason).toBeTruthy();
    expect(conflictInspect.evidence).toBeTruthy();

    const missingInspect = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      missingCr.id,
    );
    expect(missingInspect.status).toBe("needs_review");
    expect(missingInspect.conflictReason).toBe("collection_not_found");
    expect(missingInspect.evidence).toBeTruthy();

    // Neither conflicting nor missing CR appears in default read API
    const readErr = await expectRpcError(getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479"));
    expect(readErr.status).toBe(404);
  });

  test("retries transient platform and TMDB errors while keeping change request in pending_evidence until recovery", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T20:00:00.000Z");
    let now = t0;
    let biliCalls = 0;
    let tmdbCalls = 0;
    const baseStub = createDefaultBilibiliAndTmdbStub();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        if (request.namespace === "bilibili" && request.url.includes("season_id=43123")) {
          biliCalls += 1;
          if (biliCalls === 1) {
            throw new Error("ETIMEDOUT connecting to api.bilibili.com");
          }
        }
        if (request.namespace === "tmdb" && request.url.includes("/tv/108545")) {
          tmdbCalls += 1;
          if (tmdbCalls === 1) {
            return { status: 503, headers: {}, body: "Upstream 503", url: request.url };
          }
        }
        return baseStub(request);
      },
    });

    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => now,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });

    const user = await setupVerifiedUserAndKeys(app, outbound, "retry-tester@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const submitRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:108545"),
      namespace: "bilibili",
      nativeId: "ss43123",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 30,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const changeRequest = submitRes.changeRequest!;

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
        defaultRetryDelayMs: 30_000,
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => now,
    });

    // Attempt 1: TMDB 503 (or Bilibili timeout) -> rescheduled, CR remains pending_evidence
    await worker.scheduled(createScheduledController(now));
    expect(emitted).toHaveLength(1);
    const attempt1 = await worker.queue(createQueueBatch([emitted.shift()!], now).batch);
    expect(attempt1.rescheduled).toBe(1);

    const afterAttempt1 = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      changeRequest.id,
    );
    expect(afterAttempt1.status).toBe("pending_evidence");

    // Attempt 2 after 30s backoff: second upstream fails transiently -> rescheduled, STILL pending_evidence
    now = new Date(now.getTime() + 30_000);
    await worker.scheduled(createScheduledController(now));
    expect(emitted).toHaveLength(1);
    const attempt2 = await worker.queue(createQueueBatch([emitted.shift()!], now).batch);
    expect(attempt2.rescheduled).toBe(1);

    const afterAttempt2 = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      changeRequest.id,
    );
    expect(afterAttempt2.status).toBe("pending_evidence");

    // Attempt 3 after 30s backoff: both upstream services recover -> auto-approved!
    now = new Date(now.getTime() + 30_000);
    await worker.scheduled(createScheduledController(now));
    expect(emitted).toHaveLength(1);
    const attempt3 = await worker.queue(createQueueBatch([emitted.shift()!], now).batch);
    expect(attempt3.completed).toBe(1);

    const afterAttempt3 = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      changeRequest.id,
    );
    expect(afterAttempt3.status).toBe("approved");

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:108545");
    expect(mediaBody.document.associations[0]?.nativeId).toBe("ss43123");
  });

  async function setupPendingEvidence(now: Date, submittedAt = now) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const outbound = createFakeOutboundClient();
    const demand = await db
      .insertInto("demands")
      .values({
        external_key: "tmdb:movie:550",
        namespace_group: "platform",
        status: "awaiting_review",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const request = await createChangeRequest(
      db,
      {
        submitterUserId: await ensureExplorationAgentUser(db),
        submitterType: "agent",
        targetExternalKey: "tmdb:movie:550",
        namespace: "bilibili",
        nativeId: "ss43123",
        variantDescription: "原声",
        segments: [],
        demandId: demand.id,
        now: submittedAt,
      },
      { adapterRegistry: createAdapterRegistry([bilibiliAdapter]), outbound },
    );
    expect(request.status).toBe("pending_evidence");
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { jobTypes: ["evidence_check", "review_agent"] },
      now: () => now,
    });
    return { db, outbound, demand, request, emitted, worker };
  }

  test("cron replaces a failed evidence job once, using the original dedupe key", async () => {
    const now = new Date("2026-11-24T10:00:00Z");
    const { db, request, emitted, worker } = await setupPendingEvidence(now);
    const dedupeKey = `evidence_check:${request.id}`;
    const failed = await db
      .updateTable("background_jobs")
      .set({ status: "failed" })
      .where("dedupe_key", "=", dedupeKey)
      .returning("id")
      .executeTakeFirstOrThrow();
    await worker.scheduled();
    await worker.scheduled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      jobType: "evidence_check",
      payload: { changeRequestId: request.id },
    });
    expect(emitted[0]!.jobId).not.toBe(failed.id);
    expect(
      await db
        .selectFrom("background_jobs")
        .select("dedupe_key")
        .where("id", "=", emitted[0]!.jobId)
        .executeTakeFirst(),
    ).toEqual({ dedupe_key: dedupeKey });
  });

  test("cron expires a day-old request even with a pending evidence job and its demand backs off", async () => {
    const now = new Date("2026-11-24T10:00:01Z");
    const { db, request, outbound, emitted, worker, demand } = await setupPendingEvidence(
      now,
      new Date("2026-11-23T10:00:00Z"),
    );
    await worker.scheduled();
    expect(emitted.map((job) => job.jobType)).toContain("review_agent");
    await worker.queue(createQueueBatch(emitted, now).batch);
    expect(
      await db
        .selectFrom("change_requests")
        .select(["status", "conflict_reason"])
        .where("id", "=", request.id)
        .executeTakeFirst(),
    ).toEqual({ status: "rejected", conflict_reason: "catalog_not_found" });
    const reopened = await db
      .selectFrom("demands")
      .select(["status", "not_found_count", "next_eligible_at"])
      .where("id", "=", demand.id)
      .executeTakeFirstOrThrow();
    expect(reopened).toMatchObject({ status: "open", not_found_count: 1 });
    expect(reopened.next_eligible_at.getTime()).toBeGreaterThan(now.getTime());
    expect(outbound.modelRequests).toHaveLength(0);
  });

  test("cron stops re-enqueueing after a replacement job also fails and hands off to review agent", async () => {
    const now = new Date("2026-11-24T10:00:00Z");
    const { db, request, outbound, emitted, worker, demand } = await setupPendingEvidence(now);
    const dedupeKey = `evidence_check:${request.id}`;

    // Fail the initial evidence_check job -> cron replaces it once
    await db
      .updateTable("background_jobs")
      .set({ status: "failed", error_message: "youku_captcha_challenge" })
      .where("dedupe_key", "=", dedupeKey)
      .execute();

    await worker.scheduled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.jobType).toBe("evidence_check");

    // Fail the replacement job as well -> next cron stops looping and moves CR to needs_review + review_agent
    await db
      .updateTable("background_jobs")
      .set({ status: "failed", error_message: "youku_captcha_challenge" })
      .where("id", "=", emitted[0]!.jobId)
      .execute();
    emitted.length = 0;

    await worker.scheduled();
    expect(emitted.map((job) => job.jobType)).toEqual(["review_agent"]);

    const inReview = await db
      .selectFrom("change_requests")
      .select(["status", "conflict_reason", "decision_reason"])
      .where("id", "=", request.id)
      .executeTakeFirstOrThrow();
    expect(inReview).toMatchObject({
      status: "needs_review",
      conflict_reason: "evidence_unavailable",
    });
    expect(inReview.decision_reason).toContain("youku_captcha_challenge");

    // Review agent rejects cleanly without burning LLM calls and reopens demand with backoff
    await worker.queue(createQueueBatch(emitted, now).batch);
    expect(
      await db
        .selectFrom("change_requests")
        .select(["status", "conflict_reason"])
        .where("id", "=", request.id)
        .executeTakeFirst(),
    ).toEqual({ status: "rejected", conflict_reason: "evidence_unavailable" });
    const reopened = await db
      .selectFrom("demands")
      .select(["status", "not_found_count", "next_eligible_at"])
      .where("id", "=", demand.id)
      .executeTakeFirstOrThrow();
    expect(reopened).toMatchObject({ status: "open", not_found_count: 1 });
    expect(reopened.next_eligible_at.getTime()).toBeGreaterThan(now.getTime());
    expect(outbound.modelRequests).toHaveLength(0);
  });

  test("failed jobs that only lost a lock wait do not count as evidence failures (#242)", async () => {
    const now = new Date("2026-11-24T10:00:00Z");
    const { db, request, emitted, worker } = await setupPendingEvidence(now);
    const dedupeKey = `evidence_check:${request.id}`;

    // The initial job exhausted its attempts on the decision's lock timeout; so did a replacement,
    // recorded before the worker prefixed the SQLSTATE.
    await db
      .updateTable("background_jobs")
      .set({
        status: "failed",
        error_message: `${LOCK_CONTENTION_ERROR_PREFIX}canceling statement due to lock timeout`,
      })
      .where("dedupe_key", "=", dedupeKey)
      .execute();
    await worker.scheduled();
    expect(emitted.map((job) => job.jobType)).toEqual(["evidence_check"]);
    await db
      .updateTable("background_jobs")
      .set({ status: "failed", error_message: "canceling statement due to lock timeout" })
      .where("id", "=", emitted[0]!.jobId)
      .execute();
    emitted.length = 0;

    // Two failed jobs, but neither says the evidence is unavailable: the cron queues a fresh check.
    await worker.scheduled();
    expect(emitted.map((job) => job.jobType)).toEqual(["evidence_check"]);
    expect(
      await db
        .selectFrom("change_requests")
        .select(["status", "conflict_reason"])
        .where("id", "=", request.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending_evidence", conflict_reason: null });

    // A real failure alongside them still counts, once.
    await db
      .updateTable("background_jobs")
      .set({ status: "failed", error_message: "youku_captcha_challenge" })
      .where("id", "=", emitted[0]!.jobId)
      .execute();
    emitted.length = 0;
    await worker.scheduled();
    expect(emitted.map((job) => job.jobType)).toEqual(["evidence_check"]);
  });

  test("routes Tier 1-only platform submissions to needs_review without an evidence job, then the review agent rejects them", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T21:00:00.000Z");
    const outbound = createFakeOutboundClient({
      fetchExternal: createDefaultBilibiliAndTmdbStub(),
    });

    const tier1Youku = createTier1Adapter({
      namespace: "youku",
      parseInput(raw) {
        const trimmed = raw.trim();
        const urlMatch = trimmed.match(/id_z?([a-f0-9]{20})\.html$/i);
        if (urlMatch) {
          return {
            kind: "show",
            id: urlMatch[1]!.toLowerCase(),
            canonicalId: urlMatch[1]!.toLowerCase(),
          };
        }
        if (/^[a-f0-9]{20}$/i.test(trimmed)) {
          return { kind: "show", id: trimmed.toLowerCase(), canonicalId: trimmed.toLowerCase() };
        }
        return null;
      },
    });
    const registry = createAdapterRegistry([bilibiliAdapter, tier1Youku]);

    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      adapterRegistry: registry,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });

    const user = await setupVerifiedUserAndKeys(app, outbound, "tier1-tester@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // Invalid Youku URL is still rejected by Tier 1 canonicalization
    const badErr = await expectRpcError(
      submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:movie:550"),
        namespace: "youku",
        nativeId: "https://example.com/not-youku",
        variantDescription: "原声",
        segments: [],
      }),
    );
    expect(badErr.status).toBe(400);
    expect(badErr.code).toBe("INVALID_NATIVE_ID");

    // Valid Youku URL canonicalizes AND goes straight to needs_review (no evidence_check job!)
    const okRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:movie:550"),
      namespace: "youku",
      nativeId: "https://list.youku.com/show/id_zcc001f06962411de83b1.html",
      variantDescription: "原声",
      segments: [],
    });
    const okCr = okRes.changeRequest!;
    expect(fromProtoChangeRequestStatus(okCr.status)).toBe("needs_review");
    expect(okCr.nativeId).toBe("cc001f06962411de83b1");
    expect(okCr.rawNativeId).toBe("https://list.youku.com/show/id_zcc001f06962411de83b1.html");
    expect(okCr.decisionReason).toBe("adapter_tier_1_manual_review");

    // No evidence job: the cron queues a review, which rejects it (nothing can verify a Tier 1 ID).
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      adapterRegistry: registry,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      now: () => t0,
    });
    const tick = await worker.scheduled(createScheduledController(t0));
    expect(tick.claimed).toBe(1);
    expect(emitted.map((m) => m.jobType)).toEqual(["review_agent"]);
    await worker.queue(createQueueBatch(emitted, t0).batch);
    const cr = await testDb.readDb
      .selectFrom("change_requests")
      .select(["status", "decision_reason"])
      .where("id", "=", okCr.id)
      .executeTakeFirstOrThrow();
    expect(cr.status).toBe("rejected");
    expect(cr.decision_reason).toContain("adapter_tier_1_manual_review");
  });

  test("auto-approves via consistent platform-fetched shared ID and blocks on mixed match + conflict", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T22:00:00.000Z");
    const outbound = createFakeOutboundClient({
      fetchExternal: createDefaultBilibiliAndTmdbStub(),
    });

    const sharedIdAdapter: Tier2Adapter<"bangumi"> = {
      namespace: "bangumi",
      tier: 2,
      parseInput(raw) {
        const trimmed = raw.trim();
        return /^\d+$/.test(trimmed)
          ? { kind: "subject", id: trimmed, canonicalId: trimmed }
          : null;
      },
      async canonicalize(raw) {
        const parsed = this.parseInput(raw);
        if (!parsed || !parsed.canonicalId) {
          throw new Error("Invalid bangumi ID");
        }
        return parsed.canonicalId;
      },
      async fetchCollection(canonicalId) {
        if (canonicalId === "294993") {
          return {
            status: "found",
            info: {
              namespace: "bangumi",
              canonicalId: "294993",
              title: "Localized Unrelated Title",
              year: 2020,
              mediaType: "tv",
              featureEpisodeCount: 24,
              featureEpisodes: [],
              externalIds: { imdb: "tt12343534" },
            },
          };
        }
        return {
          status: "found",
          info: {
            namespace: "bangumi",
            canonicalId,
            title: "咒术回战",
            year: 2020,
            mediaType: "tv",
            featureEpisodeCount: 24,
            featureEpisodes: [],
            externalIds: { imdb: "tt12343534", tvdb: "999999" },
          },
        };
      },
    };

    const registry = createAdapterRegistry([bilibiliAdapter, sharedIdAdapter]);
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      adapterRegistry: registry,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "shared-id@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const passRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bangumi",
      nativeId: "294993",
      segments: [toProtoSegmentInput({ season: 1, baseline: "tmdb" })],
    });
    const passCr = passRes.changeRequest!;

    const conflictRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bangumi",
      nativeId: "999999",
      segments: [toProtoSegmentInput({ season: 2, baseline: "tmdb" })],
    });
    const conflictCr = conflictRes.changeRequest!;

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      adapterRegistry: registry,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      config: { tmdb: { accessToken: "test-tmdb-token" } },
      now: () => t0,
    });

    await worker.scheduled(createScheduledController(t0));
    expect(emitted).toHaveLength(2);
    await worker.queue(createQueueBatch(emitted, t0).batch);

    const passState = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, passCr.id);
    expect(passState.status).toBe("approved");

    const conflictState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      conflictCr.id,
    );
    expect(conflictState.status).toBe("needs_review");
    expect(conflictState.conflictReason).toBe("shared_id_conflict");
  });

  test("enforces lease generation fencing on evidence_check and routes concurrent segment overlap at auto-approval to needs_review", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-23T23:00:00.000Z");
    let now = t0;
    const baseStub = createDefaultBilibiliAndTmdbStub();

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        if (request.namespace === "bilibili" && request.url.includes("season_id=34431")) {
          // Second matching collection for the same S1 E1-24 range
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 34431,
              title: "咒术回战",
              jp_title: "呪術廻戦",
              type: 1,
              ...premieredOn("2020-10-03 01:25:00"),
              episodes: makeBilibiliEpisodes(24, false),
            },
          });
        }
        return baseStub(request);
      },
    });

    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => now,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "fence-overlap@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // Submit two overlapping Bilibili CRs in the same variant while media is uncreated
    const cr1Res = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34430",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const cr1 = cr1Res.changeRequest!;

    const cr2Res = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34431",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const cr2 = cr2Res.changeRequest!;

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
        leaseDurationMs: 30_000,
        dispatchLeaseDurationMs: 30_000,
        tmdb: { accessToken: "test-tmdb-token" },
      },
      now: () => now,
    });

    // Claim both at T0 (generation 1)
    await worker.scheduled(createScheduledController(now));
    expect(emitted).toHaveLength(2);
    const gen1Messages = emitted.splice(0, emitted.length);

    // Expire leases and re-claim at T0 + 35s (generation 2)
    now = new Date(t0.getTime() + 35_000);
    await worker.scheduled(createScheduledController(now));
    expect(emitted).toHaveLength(2);
    const gen2Messages = emitted.splice(0, emitted.length);
    expect(gen2Messages.every((m) => m.leaseGeneration === 2)).toBe(true);

    // Stale generation 1 delivery is discarded without approving either CR
    const staleSummary = await worker.queue(createQueueBatch(gen1Messages, now).batch);
    expect(staleSummary.discarded).toBe(2);
    const staleReadErr = await expectRpcError(
      getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479"),
    );
    expect(staleReadErr.status).toBe(404);

    // Generation 2 processes CR #1 then CR #2: CR #1 auto-approves, CR #2 hits segment overlap -> needs_review
    const cr1Msg = gen2Messages.find((m) => m.payload.changeRequestId === cr1.id)!;
    const cr2Msg = gen2Messages.find((m) => m.payload.changeRequestId === cr2.id)!;
    const freshSummary = await worker.queue(createQueueBatch([cr1Msg, cr2Msg], now).batch);
    expect(freshSummary.completed).toBe(2);

    const cr1State = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, cr1.id);
    expect(cr1State.status).toBe("approved");

    const cr2State = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, cr2.id);
    expect(cr2State.status).toBe("needs_review");
    expect(cr2State.conflictReason).toBe("segment_overlap");

    // Only one association exists in the confirmed MediaDocument
    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479");
    expect(mediaBody.document.associations).toHaveLength(1);
    expect(mediaBody.document.associations[0]?.nativeId).toBe("ss34430");
  });
});

describe("Evidence Gate Step 2 end-to-end (#11)", () => {
  const handles: TestDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle) {
        await handle.cleanup();
      }
    }
  });

  function createStep2Stub() {
    const baseStub = createDefaultBilibiliAndTmdbStub();
    return (request: ExternalHttpRequest): ExternalHttpResponse => {
      if (request.kind === "catalog" && request.namespace === "tmdb") {
        if (request.url.includes("/tv/95479")) {
          return jsonResponse(request.url, {
            id: 95479,
            name: "咒术回战",
            original_name: "呪術廻戦",
            first_air_date: "2020-10-03",
            seasons: [
              { season_number: 0, episode_count: 5, air_date: "2020-12-26" },
              { season_number: 1, episode_count: 24, air_date: "2020-10-03" },
              { season_number: 2, episode_count: 23, air_date: "2023-07-06" },
            ],
            external_ids: {
              imdb_id: "tt12343534",
              tvdb_id: 377543,
            },
          });
        }
        if (request.url.includes("/tv/200100")) {
          return jsonResponse(request.url, {
            id: 200100,
            name: "连载新番",
            original_name: "連載アニメ",
            first_air_date: "2026-04-01",
            seasons: [{ season_number: 1, episode_count: 24, air_date: "2026-04-01" }],
            external_ids: { imdb_id: "tt20010001" },
          });
        }
        if (request.url.includes("/tv/200200")) {
          return jsonResponse(request.url, {
            id: 200200,
            name: "双季合集剧",
            original_name: "双季合集剧",
            first_air_date: "2022-01-10",
            seasons: [
              { season_number: 1, episode_count: 12, air_date: "2022-01-10" },
              { season_number: 2, episode_count: 12, air_date: "2024-01-10" },
            ],
            external_ids: { imdb_id: "tt20020001" },
          });
        }
        if (request.url.includes("/tv/200300/season/1")) {
          return jsonResponse(request.url, {
            episodes: Array.from({ length: 12 }, (_, i) => ({
              episode_number: i + 1,
              name: i === 11 ? "雪地收官狂欢夜" : `第${i + 1}集`,
              air_date: "2023-03-01",
            })),
          });
        }
        if (request.url.includes("/tv/200300")) {
          return jsonResponse(request.url, {
            id: 200300,
            name: "推理综艺",
            original_name: "推理综艺",
            first_air_date: "2023-03-01",
            seasons: [
              { season_number: 1, episode_count: 12, air_date: "2023-03-01" },
              { season_number: 2, episode_count: 12, air_date: "2024-03-01" },
            ],
            external_ids: { imdb_id: "tt20030001" },
          });
        }
        if (request.url.includes("/tv/95480")) {
          // Jujutsu Kaisen split-season catalog representation: S1 has 47 episodes
          return jsonResponse(request.url, {
            id: 95480,
            name: "咒术回战",
            original_name: "呪術廻戦",
            first_air_date: "2020-10-03",
            seasons: [{ season_number: 1, episode_count: 47, air_date: "2020-10-03" }],
            external_ids: { imdb_id: "tt95480001" },
          });
        }
      }

      if (request.kind === "platform" && request.namespace === "bilibili") {
        if (request.url.includes("season_id=45600")) {
          // S2 collection (2023, 23 eps)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 45600,
              title: "咒术回战 第二季",
              jp_title: "呪術廻戦",
              type: 1,
              ...premieredOn("2023-07-06 23:00:00"),
              episodes: makeBilibiliEpisodes(23, true),
            },
          });
        }
        if (request.url.includes("season_id=45574") || request.url.includes("season_id=45575")) {
          // Split S1 part 2 (2020, 23 eps: eps 25..47)
          const seasonId = request.url.includes("season_id=45575") ? 45575 : 45574;
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: seasonId,
              title: "咒术回战 Part 2",
              jp_title: "呪術廻戦",
              type: 1,
              ...premieredOn("2020-10-03 01:25:00"),
              episodes: makeBilibiliEpisodes(23, true),
            },
          });
        }
        if (request.url.includes("season_id=34432")) {
          // Dubbed variant collection for S1 (2020, 24 eps)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 34432,
              title: "咒术回战（中配）",
              jp_title: "呪術廻戦",
              type: 1,
              ...premieredOn("2020-10-03 01:25:00"),
              episodes: makeBilibiliEpisodes(24, false),
            },
          });
        }
        if (request.url.includes("season_id=80100")) {
          // Ongoing season currently at 10 aired episodes
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80100,
              title: "连载新番",
              jp_title: "連載アニメ",
              type: 1,
              ...premieredOn("2026-04-01 20:00:00"),
              episodes: makeBilibiliEpisodes(10, true),
            },
          });
        }
        if (request.url.includes("season_id=80101")) {
          // Exceeds TMDB S1 episodeCount (26 > 24)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80101,
              title: "连载新番",
              jp_title: "連載アニメ",
              type: 1,
              ...premieredOn("2026-04-01 20:00:00"),
              episodes: makeBilibiliEpisodes(26, false),
            },
          });
        }
        if (request.url.includes("season_id=80200")) {
          // Merged 2-season collection (year matches earliest season S1 = 2022, 24 eps)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80200,
              title: "双季合集剧",
              type: 5,
              ...premieredOn("2022-01-10 20:00:00"),
              episodes: makeBilibiliEpisodes(24, true),
            },
          });
        }
        if (request.url.includes("season_id=80201")) {
          // Wrong year (2024 instead of earliest season S1 = 2022)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80201,
              title: "双季合集剧",
              type: 5,
              ...premieredOn("2024-01-10 20:00:00"),
              episodes: makeBilibiliEpisodes(24, false),
            },
          });
        }
        if (request.url.includes("season_id=80202")) {
          // Same valid metadata as 80200, used to test wrong 2nd-segment targetEpisodeStart
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80202,
              title: "双季合集剧",
              type: 5,
              ...premieredOn("2022-01-10 20:00:00"),
              episodes: makeBilibiliEpisodes(24, false),
            },
          });
        }
        if (request.url.includes("season_id=28281")) {
          // Movie (type: 2 -> movie)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 28281,
              title: "搏击俱乐部",
              alias: "Fight Club",
              type: 2,
              ...premieredOn("1999-10-15 00:00:00"),
              episodes: makeBilibiliEpisodes(1, true),
            },
          });
        }
        if (request.url.includes("season_id=80300") || request.url.includes("season_id=80302")) {
          const complete = request.url.includes("season_id=80300");
          // Non-linear variety show: 30 feature eps vs TMDB 12 eps, year 2023 matches S1
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: complete ? 80300 : 80302,
              title: "推理综艺",
              type: 7,
              ...premieredOn("2023-03-01 12:00:00"),
              episodes: makeBilibiliEpisodes(30, true).map((ep) =>
                complete && ep.title === "30" ? { ...ep, long_title: "雪地收官狂欢夜" } : ep,
              ),
            },
          });
        }
        if (request.url.includes("season_id=80301")) {
          // Non-linear variety show with S2 year (2024)
          return jsonResponse(request.url, {
            code: 0,
            message: "success",
            result: {
              season_id: 80301,
              title: "推理综艺",
              type: 7,
              ...premieredOn("2024-03-01 12:00:00"),
              episodes: makeBilibiliEpisodes(30, false),
            },
          });
        }
      }

      return baseStub(request);
    };
  }

  async function drainEvidenceJobs(
    worker: ReturnType<typeof createBackgroundWorker>,
    emitted: JobQueueMessage[],
    now: Date,
  ) {
    await worker.scheduled(createScheduledController(now));
    // Review agent jobs queued by earlier needs_review requests are not this suite's concern.
    const messages = emitted
      .splice(0, emitted.length)
      .filter((m) => m.jobType === "evidence_check");
    if (messages.length > 0) {
      await worker.queue(createQueueBatch(messages, now).batch);
    }
    return messages.length;
  }

  test("routes wrong season, wrong targetEpisodeStart, and wrong episode count to needs_review", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T01:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-reject@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const submitCr = async (body: {
      targetExternalKey: string;
      namespace: string;
      nativeId: string;
      variantDescription?: string;
      segments: SegmentInput[];
    }) => {
      const res = await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef(body.targetExternalKey),
        namespace: body.namespace,
        nativeId: body.nativeId,
        ...(body.variantDescription !== undefined
          ? { variantDescription: body.variantDescription }
          : {}),
        segments: body.segments.map(toProtoSegmentInput),
      });
      return res.changeRequest!.id;
    };

    // 1. Wrong season: S2 collection (2023, 23 eps) submitted as S1
    const wrongSeasonId = await submitCr({
      targetExternalKey: "tmdb:tv:95479",
      namespace: "bilibili",
      nativeId: "ss45600",
      variantDescription: "原声",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 23, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
    });

    // 2. Wrong targetEpisodeStart: S1 1..24 with targetEpisodeStart=2
    const wrongOffsetId = await submitCr({
      targetExternalKey: "tmdb:tv:95479",
      namespace: "bilibili",
      nativeId: "ss34430",
      variantDescription: "原声",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 24, targetEpisodeStart: 2, baseline: "tmdb" },
      ],
    });

    // 3. Wrong episode count: S1 1..12 on 24-ep collection
    const wrongCountId = await submitCr({
      targetExternalKey: "tmdb:tv:95479",
      namespace: "bilibili",
      nativeId: "ss34430",
      variantDescription: "原声",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
      ],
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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(3);

    const inspectCr = async (id: string) => {
      const cr = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, id);
      return cr as typeof cr & {
        evidence: { gate?: { step1?: { decision: string }; step2?: { decision: string } } };
      };
    };

    const wrongSeason = await inspectCr(wrongSeasonId);
    expect(wrongSeason.status).toBe("needs_review");
    expect(wrongSeason.conflictReason).toBe("segment_year_mismatch");
    expect(wrongSeason.evidence.gate?.step1?.decision).toBe("pass");
    expect(wrongSeason.evidence.gate?.step2?.decision).toBe("needs_review");

    const wrongOffset = await inspectCr(wrongOffsetId);
    expect(wrongOffset.status).toBe("needs_review");
    expect(wrongOffset.conflictReason).toBe("target_episode_start_mismatch");

    const wrongCount = await inspectCr(wrongCountId);
    expect(wrongCount.status).toBe("needs_review");
    expect(wrongCount.conflictReason).toBe("segment_episode_count_mismatch");

    // None of the rejected submissions appear in the default read API
    const mediaErr = await expectRpcError(getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479"));
    expect(mediaErr.status).toBe(404);
  });

  test("auto-approves open-ended ongoing seasons (episodeEnd: null) and routes over-limit counts to needs_review", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T02:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-ongoing@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // 10 aired episodes <= 24 season episodes with episodeEnd: null -> auto-approve
    const okRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:200100"),
      namespace: "bilibili",
      nativeId: "ss80100",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const okCr = okRes.changeRequest!;

    // 26 episodes > 24 season episodes -> needs_review
    const overRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:200100"),
      namespace: "bilibili",
      nativeId: "ss80101",
      variantDescription: "备用",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const overCr = overRes.changeRequest!;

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(2);

    const okState = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, okCr.id);
    expect(okState.status).toBe("approved");

    const overState = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, overCr.id);
    expect(overState.status).toBe("needs_review");

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:200100");
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 1, episode: 10 }),
    ).toMatchObject({ kind: "mapped", nativeId: "ss80100", targetEpisode: 10 });
  });

  test("auto-approves split-season collections (47 eps -> ss34430 1..24 + ss45574 25..47) and resolves S1 E30 to ss45574 E6", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T03:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-split@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const part1Res = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95480"),
      namespace: "bilibili",
      nativeId: "ss34430",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const part1Cr = part1Res.changeRequest!;

    const part2Res = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95480"),
      namespace: "bilibili",
      nativeId: "ss45574",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 25,
          episodeEnd: 47,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const part2Cr = part2Res.changeRequest!;

    // Wrong targetEpisodeStart (25 instead of 1) on part 2 -> needs_review
    const badOffsetRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95480"),
      namespace: "bilibili",
      nativeId: "ss45575",
      variantDescription: "错偏移变体",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 25,
          episodeEnd: 47,
          targetEpisodeStart: 25,
          baseline: "tmdb",
        }),
      ],
    });
    const badOffsetCr = badOffsetRes.changeRequest!;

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(3);

    expect((await getChangeRequestStateRpc(app, { apiKey: user.readKey }, part1Cr.id)).status).toBe(
      "approved",
    );
    expect((await getChangeRequestStateRpc(app, { apiKey: user.readKey }, part2Cr.id)).status).toBe(
      "approved",
    );

    const badOffset = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, badOffsetCr.id);
    expect(badOffset.status).toBe("needs_review");
    expect(badOffset.conflictReason).toBe("target_episode_start_mismatch");

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95480");
    expect(mediaBody.document.associations).toHaveLength(2);
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 1, episode: 5 }),
    ).toMatchObject({ kind: "mapped", nativeId: "ss34430", targetEpisode: 5 });
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 1, episode: 30 }),
    ).toMatchObject({ kind: "mapped", nativeId: "ss45574", targetEpisode: 6 });
  });

  test("verifies multi-season merged collections by summed episode count and earliest season premiere year", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T04:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-merged@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const submitCr = async (body: {
      targetExternalKey: string;
      namespace: string;
      nativeId: string;
      variantDescription?: string;
      segments: SegmentInput[];
    }) => {
      const res = await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef(body.targetExternalKey),
        namespace: body.namespace,
        nativeId: body.nativeId,
        ...(body.variantDescription !== undefined
          ? { variantDescription: body.variantDescription }
          : {}),
        segments: body.segments.map(toProtoSegmentInput),
      });
      return res.changeRequest!.id;
    };

    // Valid merged 2-season collection (year 2022 = S1 premiere year, 12 + 12 = 24 eps)
    const validId = await submitCr({
      targetExternalKey: "tmdb:tv:200200",
      namespace: "bilibili",
      nativeId: "ss80200",
      variantDescription: "原声",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
        { season: 2, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 13, baseline: "tmdb" },
      ],
    });

    // Wrong year (2024 instead of S1's 2022) -> needs_review
    const badYearId = await submitCr({
      targetExternalKey: "tmdb:tv:200200",
      namespace: "bilibili",
      nativeId: "ss80201",
      variantDescription: "错年份变体",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
        { season: 2, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 13, baseline: "tmdb" },
      ],
    });

    // Wrong 2nd segment targetEpisodeStart (14 instead of 13) -> needs_review
    const badSecondOffsetId = await submitCr({
      targetExternalKey: "tmdb:tv:200200",
      namespace: "bilibili",
      nativeId: "ss80202",
      variantDescription: "错偏移变体",
      segments: [
        { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "tmdb" },
        { season: 2, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 14, baseline: "tmdb" },
      ],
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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(3);

    expect((await getChangeRequestStateRpc(app, { apiKey: user.readKey }, validId)).status).toBe(
      "approved",
    );
    expect(await getChangeRequestStateRpc(app, { apiKey: user.readKey }, badYearId)).toMatchObject({
      status: "needs_review",
      conflictReason: "segment_year_mismatch",
    });
    expect(
      await getChangeRequestStateRpc(app, { apiKey: user.readKey }, badSecondOffsetId),
    ).toMatchObject({
      status: "needs_review",
      conflictReason: "target_episode_start_mismatch",
    });

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:200200");
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 2, episode: 3 }),
    ).toMatchObject({ kind: "mapped", nativeId: "ss80200", targetEpisode: 15 });
  });

  test("skips Step 2 for movie change requests and auto-approves", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T05:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-movie@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    const submitRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:movie:550"),
      namespace: "bilibili",
      nativeId: "ss28281",
      variantDescription: "原声",
      segments: [],
    });
    const changeRequest = submitRes.changeRequest!;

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);

    const crBody = (await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      changeRequest.id,
    )) as {
      status: string;
      evidence: { gate?: { step2?: { decision: string; skipped?: boolean } } } | null;
    };
    expect(crBody.status).toBe("approved");
    expect(crBody.evidence?.gate?.step2).toMatchObject({
      decision: "pass",
      skipped: true,
    });

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:movie:550");
    expect(mediaBody.document.media.type).toBe("movie");
    expect(mediaBody.document.associations).toHaveLength(1);
    expect(mediaBody.document.associations[0]?.nativeId).toBe("ss28281");
    // The page lists the feature: shown as such, and read at the evidence check's time (#240).
    expect(mediaBody.document.associations[0]?.availability).toBe("feature");
    const stored = await testDb.readDb
      .selectFrom("associations")
      .select(["availability", "availability_checked_at"])
      .where("native_id", "=", "ss28281")
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({ availability: "feature", availability_checked_at: t0 });
  });

  test("a decision blocked on the request's row lock gives up within its lock timeout and is retried (#224)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T05:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "lock-timeout@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });
    const changeRequest = (
      await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:movie:550"),
        namespace: "bilibili",
        nativeId: "ss28281",
        variantDescription: "原声",
        segments: [],
      })
    ).changeRequest!;

    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound,
      queue: {
        async send(message) {
          emitted.push(message);
        },
      },
      handlers: {
        evidence_check: createEvidenceCheckJobHandler({
          tmdbConfig: { accessToken: "test-tmdb-token" },
          decisionLockTimeoutMs: 200,
        }),
      },
      config: {
        tmdb: { accessToken: "test-tmdb-token" },
        enableDailyTmdbSync: false,
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Another writer holds the request row, as a long merge transaction would.
    let release!: () => void;
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = testDb.writeDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("change_requests")
        .select("id")
        .where("id", "=", changeRequest.id)
        .forUpdate()
        .execute();
      locked();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await isLocked;
    try {
      const startedAt = Date.now();
      expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      release();
      await holder;
    }

    const job = await testDb.readDb
      .selectFrom("background_jobs")
      .select(["status", "error_message"])
      .where("job_type", "=", "evidence_check")
      .executeTakeFirstOrThrow();
    expect(job.status).toBe("pending");
    expect(job.error_message).toMatch(/lock/i);
    expect(job.error_message?.startsWith(LOCK_CONTENTION_ERROR_PREFIX)).toBe(true);
    // Rescheduled contention is a warning, not an alert (#242).
    const warnings = warned.mock.calls.map(([entry]) => (entry as { error: string }).error);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
    warned.mockRestore();
    expect(warnings).toEqual([
      "job_lock_contention_rescheduled (evidence_check @ commit.lock_change_request): Operation failed (55P03)",
    ]);
    expect(
      (
        await testDb.readDb
          .selectFrom("change_requests")
          .select("status")
          .where("id", "=", changeRequest.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("pending_evidence");
  });

  test("backfills an existing media's external IDs only under its media-namespace lock (#192)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T05:00:00.000Z");
    const step2Stub = createStep2Stub();
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) =>
        request.kind === "platform" && request.url.includes("season_id=28282")
          ? step2Stub({ ...request, url: request.url.replace("28282", "28281") })
          : step2Stub(request),
    });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-ns-lock@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });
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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:movie:550"),
      namespace: "bilibili",
      nativeId: "ss28281",
      variantDescription: "原声",
      segments: [],
    });
    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const { media_id: mediaId } = await testDb.writeDb
      .selectFrom("associations")
      .select("media_id")
      .where("namespace", "=", "bilibili")
      .where("native_id", "=", "ss28281")
      .executeTakeFirstOrThrow();
    // The next approval on this existing media has the IMDb ID to backfill.
    await testDb.writeDb
      .deleteFrom("associations")
      .where("media_id", "=", mediaId)
      .where("namespace", "=", "imdb")
      .execute();
    const second = (
      await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:movie:550"),
        namespace: "bilibili",
        nativeId: "ss28282",
        variantDescription: "中配",
        segments: [],
      })
    ).changeRequest!;

    // The seed evidence commit's order: the media-namespace lock, then the catalog's external IDs.
    let drained: Promise<number> | undefined;
    await testDb.writeDb.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(1002, hashtext(${`${mediaId}:bilibili`}))`.execute(
        trx,
      );
      drained = drainEvidenceJobs(worker, emitted, t0);
      for (let i = 0; ; i += 1) {
        const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks
          where locktype = 'advisory' and classid = 1002 and not granted
        `.execute(testDb.readDb);
        if (waiting.rows[0]!.n > 0) break;
        if (i > 200) throw new Error("evidence check never waited on the media-namespace lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Had the approval already written this row, the two would wait on each other: 40P01.
      await trx
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: "imdb",
          native_id: "tt0137523",
          status: "confirmed",
          is_external_id: true,
          source: "sync",
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    });
    expect(await drained).toBe(1);

    const job = await testDb.writeDb
      .selectFrom("background_jobs")
      .select(["status", "attempts", "error_message"])
      .where("job_type", "=", "evidence_check")
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "completed", attempts: 1, error_message: null });
    expect((await getChangeRequestStateRpc(app, { apiKey: user.readKey }, second.id)).status).toBe(
      "approved",
    );
  });

  test.each(["exploration's TMDB write", "a merge"])(
    "locks an existing media's row only after its merge lock and before its external IDs on approval, against %s (#251)",
    async (peer) => {
      const testDb = await createTestDb();
      handles.push(testDb);

      const t0 = new Date("2026-11-24T05:00:00.000Z");
      const step2Stub = createStep2Stub();
      const outbound = createFakeOutboundClient({
        fetchExternal: (request) =>
          request.kind === "platform" && request.url.includes("season_id=28282")
            ? step2Stub({ ...request, url: request.url.replace("28282", "28281") })
            : step2Stub(request),
      });
      const app = createApiApp({
        dbRead: testDb.readDb,
        dbWrite: testDb.writeDb,
        outbound,
        config: {
          baseUrl: TEST_BASE_URL,
          authSecret: TEST_AUTH_SECRET,
          now: () => t0,
          tmdb: { accessToken: "test-tmdb-token" },
        },
      });
      const user = await setupVerifiedUserAndKeys(app, outbound, "step2-media-row@example.com");
      const submitRpc = createRpcClients(app, { apiKey: user.submitKey });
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
          enableExplorationScheduling: false,
        },
        now: () => t0,
      });

      await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:movie:550"),
        namespace: "bilibili",
        nativeId: "ss28281",
        variantDescription: "原声",
        segments: [],
      });
      expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
      const { media_id: mediaId } = await testDb.writeDb
        .selectFrom("associations")
        .select("media_id")
        .where("namespace", "=", "bilibili")
        .where("native_id", "=", "ss28281")
        .executeTakeFirstOrThrow();
      // The next approval on this existing media has the IMDb ID to backfill.
      await testDb.writeDb
        .deleteFrom("associations")
        .where("media_id", "=", mediaId)
        .where("namespace", "=", "imdb")
        .execute();
      const second = (
        await submitRpc.changeRequest.createChangeRequest({
          target: mediaRef("tmdb:movie:550"),
          namespace: "bilibili",
          nativeId: "ss28282",
          variantDescription: "中配",
          segments: [],
        })
      ).changeRequest!;

      const mergeLock = sql`select pg_advisory_xact_lock(1008, hashtext(${mediaId}))`;
      let drained: Promise<number> | undefined;
      await testDb.writeDb.transaction().execute(async (trx) => {
        // Exploration's TMDB write (and tmdb_sync): the media FOR UPDATE, then its external IDs.
        // A merge (mergeMediaInTx, an approval merging this media): its merge lock, then the row.
        if (peer === "a merge") await mergeLock.execute(trx);
        else
          await trx
            .selectFrom("media")
            .select("id")
            .where("id", "=", mediaId)
            .forUpdate()
            .execute();
        drained = drainEvidenceJobs(worker, emitted, t0);
        for (let i = 0; ; i += 1) {
          const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks where not granted
        `.execute(testDb.readDb);
          if (waiting.rows[0]!.n > 0) break;
          if (i > 200) throw new Error("evidence check never waited on the peer");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (peer === "a merge") {
          // An approval holding the row's key-share lock while it waits for the merge lock blocks
          // the merge's upgrade; with a merge of its own that is 40P01.
          await sql`select id from media where id = ${mediaId} for update nowait`.execute(trx);
          return;
        }
        // Had the approval already read these FOR SHARE, the two would wait on each other: 40P01.
        await trx
          .selectFrom("associations")
          .select("id")
          .where("media_id", "=", mediaId)
          .where("is_external_id", "=", true)
          .orderBy("id")
          .forUpdate()
          .execute();
      });
      expect(await drained).toBe(1);

      const job = await testDb.writeDb
        .selectFrom("background_jobs")
        .select(["status", "attempts", "error_message"])
        .where("job_type", "=", "evidence_check")
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(job).toMatchObject({ status: "completed", attempts: 1, error_message: null });
      expect(
        (await getChangeRequestStateRpc(app, { apiKey: user.readKey }, second.id)).status,
      ).toBe("approved");
    },
  );

  test("takes the request's media's merge lock before its job row and request row on commit, as a merge does (#254)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T05:00:00.000Z");
    const step2Stub = createStep2Stub();
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) =>
        request.kind === "platform" && request.url.includes("season_id=28282")
          ? step2Stub({ ...request, url: request.url.replace("28282", "28281") })
          : step2Stub(request),
    });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-merge-fence@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });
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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:movie:550"),
      namespace: "bilibili",
      nativeId: "ss28281",
      variantDescription: "原声",
      segments: [],
    });
    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const second = (
      await submitRpc.changeRequest.createChangeRequest({
        target: mediaRef("tmdb:movie:550"),
        namespace: "bilibili",
        nativeId: "ss28282",
        variantDescription: "中配",
        segments: [],
      })
    ).changeRequest!;
    const { media_id: mediaId } = await testDb.writeDb
      .selectFrom("change_requests")
      .select("media_id")
      .where("id", "=", second.id)
      .executeTakeFirstOrThrow();
    expect(mediaId).not.toBeNull();

    let drained: Promise<number> | undefined;
    await testDb.writeDb.transaction().execute(async (trx) => {
      // A merge of this media (mergeMediaInTx): its merge lock, then the evidence checks' job rows
      // and their requests' rows (fenceMigratedEvidenceChecksInTx).
      await sql`select pg_advisory_xact_lock(1008, hashtext(${mediaId}))`.execute(trx);
      drained = drainEvidenceJobs(worker, emitted, t0);
      for (let i = 0; ; i += 1) {
        const waiting = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks
          where locktype = 'advisory' and classid = 1008 and not granted
            and database = (select oid from pg_database where datname = current_database())
        `.execute(testDb.readDb);
        if (waiting.rows[0]!.n > 0) break;
        if (i > 200) throw new Error("evidence check never waited on the merge lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Had the commit already taken either row, the two would wait on each other: 40P01.
      await sql`
        select id from background_jobs
        where job_type = 'evidence_check' and dedupe_key = ${`evidence_check:${second.id}`}
        for update nowait
      `.execute(trx);
      await sql`select id from change_requests where id = ${second.id} for update nowait`.execute(
        trx,
      );
    });
    expect(await drained).toBe(1);

    const job = await testDb.writeDb
      .selectFrom("background_jobs")
      .select(["status", "attempts", "error_message"])
      .where("job_type", "=", "evidence_check")
      .where("dedupe_key", "=", `evidence_check:${second.id}`)
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "completed", attempts: 1, error_message: null });
    expect((await getChangeRequestStateRpc(app, { apiKey: user.readKey }, second.id)).status).toBe(
      "approved",
    );
  });

  test("routes an external-ID backfill that loses a concurrent insert race to needs_review (#182)", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T05:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-race@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });
    const submitRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:movie:550"),
      namespace: "bilibili",
      nativeId: "ss28281",
      variantDescription: "原声",
      segments: [],
    });
    const changeRequest = submitRes.changeRequest!;

    // Another approval commits the same key between the backfill's read and its insert.
    await sql`
      create function test_lose_backfill_race() returns trigger language plpgsql as $$
      begin
        raise unique_violation using
          message = 'duplicate key value violates unique constraint "associations_media_namespace_native_uidx"',
          constraint = 'associations_media_namespace_native_uidx';
      end $$;
      create trigger test_lose_backfill_race before insert on associations
        for each row when (new.is_external_id) execute function test_lose_backfill_race();
    `.execute(testDb.writeDb);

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);

    const job = await testDb.writeDb
      .selectFrom("background_jobs")
      .select(["status", "attempts", "error_message"])
      .where("job_type", "=", "evidence_check")
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "completed", attempts: 1, error_message: null });

    const crBody = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, changeRequest.id);
    expect(crBody.status).toBe("needs_review");
    expect(crBody.conflictReason).toBe("concurrent_association_write");
    // The savepoint rolled back the whole approval, so no half-written media is left behind.
    expect(
      (await expectRpcError(getMediaDocumentRpc(app, user.readKey, "tmdb:movie:550"))).status,
    ).toBe(404);
    expect(
      await testDb.writeDb
        .selectFrom("background_jobs")
        .select("id")
        .where("job_type", "=", "review_agent")
        .execute(),
    ).toHaveLength(1);
  });

  test("approves a nonLinear season only with its year and a verified final broadcast", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T06:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-nonlinear@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

    // The collection has 30 entries and the catalog has 12; the last broadcast is identifiable.
    const okRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:200300"),
      namespace: "bilibili",
      nativeId: "ss80300",
      variantDescription: "原声",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
        }),
      ],
    });
    const okCr = okRes.changeRequest!;
    const partial = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:200300"),
      namespace: "bilibili",
      nativeId: "ss80302",
      variantDescription: "前半季",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
        }),
      ],
    });

    // Wrong year (2024 collection submitted for S1 2023) with nonLinear: true -> needs_review!
    const badYearRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:200300"),
      namespace: "bilibili",
      nativeId: "ss80301",
      variantDescription: "错年份变体",
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
        }),
      ],
    });
    const badYearCr = badYearRes.changeRequest!;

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(3);
    expect(
      await getChangeRequestStateRpc(app, { apiKey: user.readKey }, partial.changeRequest!.id),
    ).toMatchObject({ status: "needs_review", conflictReason: "season_finale_unverified" });

    const okState = await getChangeRequestStateRpc(app, { apiKey: user.readKey }, okCr.id);
    expect(okState.status).toBe("approved");

    const badYearState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      badYearCr.id,
    );
    expect(badYearState.status).toBe("needs_review");
    expect(badYearState.conflictReason).toBe("segment_year_mismatch");

    const mediaBody = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:200300");
    expect(
      resolveEpisode(mediaBody.document, { namespace: "bilibili", season: 1, episode: 4 }),
    ).toMatchObject({ kind: "collection_only", reason: "non_linear", nativeId: "ss80300" });
  });

  test("routes non-original setDefaultVariant=true to needs_review while promoting neutral first variant and allowing non-default dub", async () => {
    const testDb = await createTestDb();
    handles.push(testDb);

    const t0 = new Date("2026-11-24T07:00:00.000Z");
    const outbound = createFakeOutboundClient({ fetchExternal: createStep2Stub() });
    const app = createApiApp({
      dbRead: testDb.readDb,
      dbWrite: testDb.writeDb,
      outbound,
      config: {
        baseUrl: TEST_BASE_URL,
        authSecret: TEST_AUTH_SECRET,
        now: () => t0,
        tmdb: { accessToken: "test-tmdb-token" },
      },
    });
    const user = await setupVerifiedUserAndKeys(app, outbound, "step2-variant@example.com");
    const submitRpc = createRpcClients(app, { apiKey: user.submitKey });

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
        enableExplorationScheduling: false,
      },
      now: () => t0,
    });

    // 1. Brand-new non-original variant ("中配") explicitly marked setDefaultVariant: true -> needs_review
    const dubDefaultRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34432",
      variantDescription: "中配",
      setDefaultVariant: true,
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const dubDefaultCr = dubDefaultRes.changeRequest!;

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const dubDefaultState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      dubDefaultCr.id,
    );
    expect(dubDefaultState).toMatchObject({
      status: "needs_review",
      conflictReason: "non_original_default_variant",
    });

    // Reject Step 1's blocked request (as review_agent would in production) so later steps can revisit ss34432
    await rejectChangeRequest(testDb.writeDb, {
      changeRequestId: dubDefaultCr.id,
      reviewerUserId: user.userId,
      reason: "Rejected non-original default variant submission",
      allowedStatuses: ["needs_review"],
    });

    // 2. Neutral first variant ("标准版") auto-approves and becomes default
    const neutralRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34430",
      variantDescription: "标准版",
      setDefaultVariant: false,
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const neutralCr = neutralRes.changeRequest!;

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const neutralState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      neutralCr.id,
    );
    expect(neutralState.status).toBe("approved");

    // 3. Adding "中配" with setDefaultVariant: false auto-approves as non-default
    const dubNonDefaultRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34432",
      variantDescription: "中配",
      setDefaultVariant: false,
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const dubNonDefaultCr = dubNonDefaultRes.changeRequest!;

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const dubNonDefaultState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      dubNonDefaultCr.id,
    );
    expect(dubNonDefaultState.status).toBe("approved");

    const mediaAfterDub = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479");
    const neutralVariant = mediaAfterDub.document.variants.find((v) => v.label === "标准版");
    const dubVariant = mediaAfterDub.document.variants.find((v) => v.label === "中配");
    expect(neutralVariant?.isDefault).toBe(true);
    expect(dubVariant?.isDefault).toBe(false);

    // 4a. Submitting a new collection (S2 ss45600) referencing dub variantId with setDefaultVariant: true -> needs_review (non_original_default_variant)
    const newColOverrideRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss45600",
      variantId: dubVariant!.id,
      setDefaultVariant: true,
      segments: [
        toProtoSegmentInput({
          season: 2,
          episodeStart: 1,
          episodeEnd: 23,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const newColOverrideCr = newColOverrideRes.changeRequest!;

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const newColOverrideState = await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      newColOverrideCr.id,
    );
    expect(newColOverrideState).toMatchObject({
      status: "needs_review",
      conflictReason: "non_original_default_variant",
    });

    // 4b. Re-submitting already-confirmed ss34432 with dub variantId and setDefaultVariant: true -> conflict re-check catches Step 2 non_original_default_variant
    const overrideRes = await submitRpc.changeRequest.createChangeRequest({
      target: mediaRef("tmdb:tv:95479"),
      namespace: "bilibili",
      nativeId: "ss34432",
      variantId: dubVariant!.id,
      setDefaultVariant: true,
      segments: [
        toProtoSegmentInput({
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
        }),
      ],
    });
    const overrideCr = overrideRes.changeRequest!;

    expect(await drainEvidenceJobs(worker, emitted, t0)).toBe(1);
    const overrideState = (await getChangeRequestStateRpc(
      app,
      { apiKey: user.readKey },
      overrideCr.id,
    )) as {
      status: string;
      conflictReason: string | null;
      evidence: {
        gate?: {
          decision?: string;
          step2?: { conflicts?: Array<{ code: string }> };
        };
      } | null;
    };
    expect(overrideState).toMatchObject({
      status: "needs_review",
      conflictReason: "new_failed_old_passed",
    });
    expect(overrideState.evidence?.gate?.step2?.conflicts?.[0]?.code).toBe(
      "non_original_default_variant",
    );

    // Default variant remains unchanged ("标准版")
    const mediaFinal = await getMediaDocumentRpc(app, user.readKey, "tmdb:tv:95479");
    expect(mediaFinal.document.variants.find((v) => v.label === "标准版")?.isDefault).toBe(true);
    expect(mediaFinal.document.variants.find((v) => v.label === "中配")?.isDefault).toBe(false);
  });
});
