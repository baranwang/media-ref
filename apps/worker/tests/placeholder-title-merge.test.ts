import type { Message, MessageBatch, ScheduledController } from "@cloudflare/workers-types";
import {
  createChangeRequest,
  createDefaultAdapterRegistry,
  DOUBAN_API,
  createTmdbGateway,
  runTmdbDailySync,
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

// #661: TMDB titles movie:1855859 「?」. Trakt's movie:1420133 links that TMDB ID and is called
// 「Fantastic Beasts and Where to Find Them 4」, the original title of 豆瓣 26892776. The review agent
// approved the request, and the merge with the standing Douban media failed as missing_titles.
const NOW = new Date("2027-01-01T11:51:00Z");
const adapterRegistry = createDefaultAdapterRegistry();
const ORIGINAL = "Fantastic Beasts and Where to Find Them 4";
const TMDB_CONFIG = { accessToken: "test-tmdb-token", traktClientId: "test-trakt-client" };

interface TraktMovie {
  trakt: number;
  title: string;
  original_title?: string;
  year: number | null;
  tmdb: number | null;
  imdb: string | null;
}
const TRAKT: TraktMovie = {
  trakt: 1420133,
  title: ORIGINAL,
  year: null,
  tmdb: 1855859,
  imdb: null,
};

interface Scenario {
  doubanTitle?: string;
  doubanOriginal?: string;
  doubanYear?: number | null;
  doubanDirectors?: string[];
  tmdbTitle?: string;
  tmdbAliases?: string[];
  tmdbImdb?: string;
  tmdbDate?: string;
  tmdbDirectors?: string[];
  /** Trakt's answer to the TMDB ID search, and its entry when that differs; a number is a status. */
  search?: TraktMovie[] | number;
  entry?: TraktMovie | number;
  /** From the n-th request of that kind on, Trakt answers 503: it was up for the evidence check. */
  searchFailsFrom?: number;
  entryFailsFrom?: number;
  /** IDs the standing Douban media holds. */
  holderIds?: Array<[string, string]>;
  /** IDs a third media holds. */
  thirdIds?: Array<[string, string]>;
  /** The placeholder's media stands already, and the request is onto it. */
  targetStands?: boolean;
  /** The model doesn't look at Trakt, but says what it is called. */
  skipsTrakt?: boolean;
  /** The model also explains a conflict the gate never raised. */
  addsTitleMismatch?: boolean;
}

function stub(s: Scenario) {
  let searches = 0;
  let entries = 0;
  const movie = ({ trakt, tmdb, imdb, ...rest }: TraktMovie) => ({
    ...rest,
    ids: { trakt, tmdb, imdb, slug: `movie-${trakt}` },
  });
  return (request: ExternalHttpRequest): ExternalHttpResponse => {
    const json = (payload: unknown, status = 200): ExternalHttpResponse => ({
      status,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      url: request.url,
    });
    const people = (names: string[]) => names.map((name) => ({ name }));
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/26892776"))
      return json({
        id: "26892776",
        title: s.doubanTitle ?? "神奇动物在哪里4",
        original_title: s.doubanOriginal ?? ORIGINAL,
        year: s.doubanYear === null ? "" : String(s.doubanYear ?? 2027),
        type: "movie",
        subtype: "movie",
        is_tv: false,
        aka: ["霍格沃滋危机"],
        pubdate: [],
        directors: people(s.doubanDirectors ?? ["大卫·叶茨"]),
        actors: [],
      });
    if (pathname.endsWith("/movie/1855859"))
      return json({
        id: 1855859,
        title: s.tmdbTitle ?? "?",
        original_title: s.tmdbTitle ?? "?",
        release_date: s.tmdbDate ?? "",
        runtime: 0,
        external_ids: { imdb_id: s.tmdbImdb ?? null },
        alternative_titles: { titles: (s.tmdbAliases ?? []).map((title) => ({ title })) },
        credits: {
          crew: (s.tmdbDirectors ?? []).map((name) => ({ name, job: "Director" })),
          cast: [],
        },
      });
    if (pathname === "/search/tmdb/1855859") {
      searches += 1;
      if (searches >= (s.searchFailsFrom ?? Infinity)) return json({}, 503);
      const found = s.search ?? [TRAKT];
      return typeof found === "number"
        ? json({}, found)
        : json(found.map((m) => ({ type: "movie", movie: movie(m) })));
    }
    if (pathname === "/movies/1420133") {
      entries += 1;
      if (entries >= (s.entryFailsFrom ?? Infinity)) return json({}, 503);
      const entry = s.entry ?? (Array.isArray(s.search) ? s.search[0] : undefined) ?? TRAKT;
      return typeof entry === "number" ? json({}, entry) : json(movie(entry));
    }
    throw new Error(`Unexpected request: ${request.url}`);
  };
}

/** Looks at the three entries as the production session did, then approves every conflict. */
const approves =
  ({ skipsTrakt, addsTitleMismatch }: Scenario) =>
  (request: ModelInvocationRequest): ModelInvocationResponse => {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const fetches: Array<[string, Record<string, string>]> = [
      ["get_collection", { namespace: "douban", id: "26892776" }],
      ["get_catalog_entry", { source: "tmdb", id: "movie:1855859" }],
    ];
    if (!skipsTrakt) fetches.push(["get_catalog_entry", { source: "trakt", id: "movie:1420133" }]);
    const calls: Array<[string, any]> =
      turn === 0 ? fetches : [["approve", { reasons: reasonsFor(request, addsTitleMismatch) }]];
    return {
      content: null,
      toolCalls: calls.map(([name, args], i) => ({ id: `c_${turn}_${i}`, name, arguments: args })),
      model: "test-model",
      usage: { inputTokens: 100, outputTokens: 10 },
    };
  };

function reasonsFor(request: ModelInvocationRequest, addsTitleMismatch = false) {
  const prompt = String(request.messages.find((m) => m.role === "user")!.content);
  const { conflicts } = JSON.parse(prompt.slice(prompt.indexOf("{"))) as {
    conflicts: Array<{ code: string }>;
  };
  const codes = [...conflicts.map((c) => c.code), ...(addsTitleMismatch ? ["title_mismatch"] : [])];
  return [...new Set(codes)].map((code) => ({
    code,
    reason: `关联 Trakt 条目 movie:1420133 明确关联 TMDB movie:1855859，片名为 ${ORIGINAL}，与豆瓣原名完全一致`,
  }));
}

describe("an approved film TMDB lists under a placeholder title (#661)", () => {
  const handles: TestDbHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) await handles.pop()?.cleanup();
  });

  async function setup(s: Scenario) {
    const testDb = await createTestDb();
    handles.push(testDb);
    const db = testDb.writeDb;
    const media = async (
      values: { title: string; original_title: string; year: number | null; baseline: any },
      ids: Array<[string, string]>,
    ) => {
      const { id } = await db
        .insertInto("media")
        .values({ type: "movie", ...values })
        .returning("id")
        .executeTakeFirstOrThrow();
      for (const [namespace, native_id] of ids)
        await db
          .insertInto("associations")
          .values({
            media_id: id,
            namespace: namespace as "tmdb",
            native_id,
            is_external_id: namespace !== "douban",
            status: "confirmed",
          })
          .execute();
      return id;
    };
    const doubanYear = s.doubanYear === undefined ? 2027 : s.doubanYear;
    const orphanId = await media(
      {
        baseline: "douban",
        title: s.doubanTitle ?? "神奇动物在哪里4",
        original_title: s.doubanOriginal ?? ORIGINAL,
        year: doubanYear,
      },
      [["douban", "26892776"], ...(s.holderIds ?? [])],
    );
    if (s.thirdIds)
      await media(
        { baseline: "tmdb", title: "Fantastic Beasts 4", original_title: "", year: null },
        s.thirdIds,
      );
    const targetId = s.targetStands
      ? await media({ baseline: "tmdb", title: "?", original_title: "?", year: null }, [
          ["tmdb", "movie:1855859"],
        ])
      : null;
    await db
      .insertInto("user")
      .values({
        id: "submitter-661",
        name: "Submitter",
        email: "submitter-661@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const outbound = createFakeOutboundClient({
      fetchExternal: stub(s),
      invokeModel: approves(s),
    });
    return { db, outbound, orphanId, targetId };
  }

  async function review(s: Scenario = {}) {
    const { db, outbound, orphanId, targetId } = await setup(s);
    const cr = await createChangeRequest(
      db,
      {
        submitterUserId: "submitter-661",
        targetExternalKey: "tmdb:movie:1855859",
        namespace: "douban",
        nativeId: "26892776",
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
        tmdb: TMDB_CONFIG,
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
      .select(["status", "evidence"])
      .where("id", "=", cr.id)
      .executeTakeFirstOrThrow();
    const live = await db
      .selectFrom("media")
      .select(["id", "title", "original_title", "year"])
      .where("merged_into_media_id", "is", null)
      .execute();
    const douban = await db
      .selectFrom("associations")
      .select(["media_id", "status"])
      .where("namespace", "=", "douban")
      .execute();
    const reviewAgent = (decided.evidence as Record<string, any>).reviewAgent;
    return { db, outbound, decided, reviewAgent, live, douban, orphanId, targetId };
  }

  const NAMED = { title: "神奇动物在哪里4", original_title: ORIGINAL, year: 2027 };

  test.each<[string, Scenario]>([
    ["the request creates TMDB's media", {}],
    ["TMDB's media stands already", { targetStands: true }],
    ["the model never opened Trakt, which code reads itself", { skipsTrakt: true }],
    ["TMDB's own other title is the entry's", { tmdbAliases: ["神奇动物在哪里4", "?"] }],
    ["Trakt dates it a year off", { search: [{ ...TRAKT, year: 2028 }] }],
    ["both catalogs give one IMDb ID", sameImdb()],
  ])("神奇动物在哪里4 is approved and its records become one: %s", async (_name, scenario) => {
    const { db, decided, reviewAgent, live, douban } = await review(scenario);
    expect(reviewAgent).toMatchObject({
      verdict: "approve",
      fallback: null,
      // What the merge went by stays with the verdict.
      placeholderFilm: {
        tmdbId: "movie:1855859",
        externalIds: { trakt: "movie:1420133" },
        title: ORIGINAL,
      },
    });
    expect(decided.status).toBe("approved");
    // One media, by the entry's name: 「?」 is nothing a client could find.
    expect(live).toEqual([{ id: live[0]!.id, ...NAMED }]);
    expect(douban).toEqual([{ media_id: live[0]!.id, status: "confirmed" }]);
    const tmdb = await db
      .selectFrom("associations")
      .select("media_id")
      .where("namespace", "=", "tmdb")
      .where("status", "=", "confirmed")
      .execute();
    expect(tmdb).toEqual([{ media_id: live[0]!.id }]);
  });

  function sameImdb(): Scenario {
    return { tmdbImdb: "tt6149052", search: [{ ...TRAKT, imdb: "tt6149052" }] };
  }

  test.each<[string, Scenario]>([
    [
      "Trakt's film is the third one",
      { search: [{ ...TRAKT, title: ORIGINAL.replace("4", "3") }] },
    ],
    [
      "Trakt's film is the fifth one",
      { search: [{ ...TRAKT, title: ORIGINAL.replace("4", "5") }] },
    ],
    ["Trakt's film has no number", { search: [{ ...TRAKT, title: ORIGINAL.slice(0, -2) }] }],
    [
      "the entry is the third one",
      { doubanTitle: "神奇动物在哪里3", doubanOriginal: ORIGINAL.replace("4", "3") },
    ],
    ["Trakt's original title is another", { search: [{ ...TRAKT, original_title: "Other" }] }],
    ["Trakt has a placeholder too", { search: [{ ...TRAKT, title: "???" }] }],
    ["Trakt has no such TMDB ID", { search: [] }],
    [
      "the model bridges titles by itself where no catalog names the film",
      { search: [], addsTitleMismatch: true },
    ],
    ["Trakt's search never answers", { search: 503 }],
    ["Trakt's entry links another TMDB ID", { entry: { ...TRAKT, tmdb: 422641 } }],
    ["Trakt's entry links no TMDB ID", { entry: { ...TRAKT, tmdb: null } }],
    ["two Trakt entries link the TMDB ID", { search: [TRAKT, { ...TRAKT, trakt: 1420134 }] }],
    [
      "the two catalogs give different IMDb IDs",
      { tmdbImdb: "tt6149052", search: [{ ...TRAKT, imdb: "tt6149053" }] },
    ],
    [
      "the entry's media holds another IMDb ID",
      { search: [{ ...TRAKT, imdb: "tt6149052" }], holderIds: [["imdb", "tt6149053"]] },
    ],
    ["the entry's media holds another Trakt ID", { holderIds: [["trakt", "movie:99"]] }],
    [
      "another TMDB entry's media holds the IMDb ID",
      {
        search: [{ ...TRAKT, imdb: "tt6149052" }],
        thirdIds: [
          ["tmdb", "movie:422641"],
          ["imdb", "tt6149052"],
        ],
      },
    ],
    ["TMDB's own other title is another film's", { tmdbAliases: ["Fantastic Beasts 5"] }],
    ["the entry is undated", { doubanYear: null }],
    ["the entry came out years ago and neither catalog dates the film", { doubanYear: 2018 }],
    ["Trakt dates it two years off", { search: [{ ...TRAKT, year: 2029 }] }],
    ["another director", { doubanDirectors: ["David Yates"], tmdbDirectors: ["Somebody Else"] }],
  ])("%s: the approval is still refused", async (_name, scenario) => {
    const { decided, reviewAgent, live, douban, orphanId } = await review(scenario);
    expect(decided.status).toBe("rejected");
    expect(reviewAgent).toMatchObject({ verdict: "reject", concluded: "approve" });
    expect(reviewAgent.fallback).toMatch(
      /^approval_failed: SEGMENT_OVERLAP \(merge_blocked: (missing_titles|conflicting_external_id:\w+)\)$/,
    );
    // Rolled back whole: the Douban media stands alone, as before.
    expect(live.some((m) => m.title === "?")).toBe(false);
    expect(douban).toEqual([{ media_id: orphanId, status: "confirmed" }]);
  });

  test("a title TMDB does give is not a placeholder", async () => {
    // The approval's explained title_mismatch bridges it, as before (#445).
    const { reviewAgent, live } = await review({ tmdbTitle: "Untitled Wizarding World Film" });
    expect(reviewAgent.placeholderFilm).toBeUndefined();
    expect(live).toMatchObject([{ title: "Untitled Wizarding World Film", year: null }]);
  });

  // The evidence check's and the session's reads answer; the approval's do not.
  test.each<[string, Scenario]>([
    ["entry", { entryFailsFrom: 2 }],
    ["ID search", { searchFailsFrom: 4 }],
  ])("a Trakt %s that stops answering leaves the request for a later review", async (_n, s) => {
    const { db, decided, live, orphanId } = await review(s);
    expect(decided.status).toBe("needs_review");
    expect(live.map((m) => m.id)).toEqual([orphanId]);
    const jobs = await db
      .selectFrom("background_jobs")
      .select(["status", "error_message"])
      .where("job_type", "=", "review_agent")
      .execute();
    expect(JSON.stringify(jobs)).toContain("catalog_unavailable: placeholder_title");
  });

  test.each<[string, string, Record<string, unknown>]>([
    ["keeps the entry's name while TMDB still has none", "?", { ...NAMED }],
    [
      "takes TMDB's once it has one",
      ORIGINAL,
      { title: ORIGINAL, original_title: ORIGINAL, year: null },
    ],
  ])("the next TMDB refresh %s", async (_name, tmdbTitle, expected) => {
    const { db, live } = await review();
    const answer = stub({ tmdbTitle });
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) => {
        const { pathname } = new URL(request.url);
        if (!pathname.endsWith("/changes")) return answer(request);
        const results = pathname.endsWith("/movie/changes") ? [{ id: 1855859 }] : [];
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ results, page: 1, total_pages: 1, total_results: results.length }),
          url: request.url,
        };
      },
    });
    const result = await runTmdbDailySync(db, outbound, {
      now: new Date(NOW.getTime() + 24 * 3_600_000),
      tmdbGateway: createTmdbGateway(outbound, TMDB_CONFIG),
    });
    expect(JSON.stringify(result)).toMatch(/"refreshedCount":1/);
    expect(
      await db
        .selectFrom("media")
        .select(["title", "original_title", "year"])
        .where("id", "=", live[0]!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(expected);
  });

  test("nothing merges the pair without an approval", async () => {
    const { db, outbound, orphanId, targetId } = await setup({ targetStands: true });
    expect(
      await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: orphanId,
        mediaIdB: targetId!,
        actorUserId: null,
        reason: "test_661",
        outbound,
        tmdbConfig: TMDB_CONFIG,
        now: NOW,
      }),
    ).toMatchObject({ merged: false, blockReason: "missing_titles" });
  });
});
