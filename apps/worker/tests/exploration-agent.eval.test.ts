import type { Message, MessageBatch } from "@cloudflare/workers-types";
import {
  createDefaultAdapterRegistry,
  createLiveOutboundClient,
  recordDemandForRead,
  type JobQueueMessage,
} from "@media-ref/core";
import { createTestDb } from "@media-ref/db/testing";
import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { createBackgroundWorker } from "../src/index.ts";
import productionCases from "./fixtures/exploration-agent-eval.json" with { type: "json" };
import cases from "./fixtures/review-agent-eval.json" with { type: "json" };

// Exploration agent evaluation: each labeled target (a work's season) is explored through the
// real pipeline, demand → exploration → evidence check → review, against live platforms, TMDB and
// a real model, in a fresh local test database (production is never touched). Labels come from
// the review agent's eval cases (#78): an accepted case, or a rejected one with its correction,
// names the right collection on a platform; a case of another work names one that must not be
// submitted. `exploration-agent-eval.json` adds production cases, each with where its label came
// from. Skipped unless asked for:
//
//   EXPLORATION_AGENT_EVAL=1 TMDB_ACCESS_TOKEN=… bunx vp test --run tests/exploration-agent.eval.test.ts
//
// Optional: REVIEW_AGENT_EVAL_MAGPIE (default http://127.0.0.1:3425), EXPLORATION_AGENT_EVAL_MODEL
// (default group/auto), EXPLORATION_AGENT_EVAL_OUT (a JSON file for the per-platform results),
// EXPLORATION_AGENT_EVAL_ONLY (target keys like tmdb:tv:95479#1).

interface LabeledCase {
  label: "accept" | "reject";
  kind: string;
  targetExternalKey: string;
  namespace: string;
  nativeId: string;
  segments: Array<{ season: number; episodeStart: number }>;
  expectedCorrection?: { season: number };
}

/** A production case: answers and wrong collections per platform, with where they came from. */
interface ProductionCase {
  externalKey: string;
  season: number | null;
  expected?: Record<string, string>;
  partial?: string[];
  forbidden?: Record<string, string[]>;
  source: string;
  note: string;
}

interface Target {
  id: string;
  externalKey: string;
  season: number | null;
  /** Per platform: the collection that is the answer, if known. */
  expected: Record<string, string>;
  /** Platforms whose known answer holds only part of the season: another collection may too. */
  partial: Set<string>;
  /** Per platform: collections of another work, never the answer. */
  forbidden: Record<string, string[]>;
}

interface PlatformResult {
  target: string;
  namespace: string;
  expected: string | null;
  /**
   * hit: the right collection; wrong: another one; miss: none submitted where one is known;
   * unverified: another collection where the known one holds only part of the season.
   */
  score: "hit" | "wrong" | "miss" | "ok" | "unverified";
  status: string | null;
  submitted: string | null;
  crStatus: string | null;
  reason: string | null;
}

/** The fixture's labels grouped by the work's season they speak for. */
function buildTargets(): Target[] {
  const byKey = new Map<string, Target>();
  for (const c of cases as LabeledCase[]) {
    // A wrong-season or shifted case names the right collection (shifted: on wrong positions)
    // for its corrected season; a case of another work names a wrong one for its season.
    const answer =
      c.label === "accept" || c.expectedCorrection !== undefined || c.kind === "shifted";
    const season =
      (c.label === "reject" ? c.expectedCorrection?.season : undefined) ??
      c.segments[0]?.season ??
      null;
    const id = `${c.targetExternalKey}#${season ?? "-"}`;
    const target = byKey.get(id) ?? {
      id,
      externalKey: c.targetExternalKey,
      season: c.targetExternalKey.startsWith("tmdb:movie:") ? null : season,
      expected: {},
      partial: new Set<string>(),
      forbidden: {},
    };
    if (answer) {
      target.expected[c.namespace] = c.nativeId;
      if ((c.segments[0]?.episodeStart ?? 1) > 1) target.partial.add(c.namespace);
    } else (target.forbidden[c.namespace] ??= []).push(c.nativeId);
    byKey.set(id, target);
  }
  for (const c of productionCases as unknown as ProductionCase[]) {
    const id = `${c.externalKey}#${c.season ?? "-"}`;
    const target = byKey.get(id) ?? {
      id,
      externalKey: c.externalKey,
      season: c.season,
      expected: {},
      partial: new Set<string>(),
      forbidden: {},
    };
    Object.assign(target.expected, c.expected);
    for (const namespace of c.partial ?? []) target.partial.add(namespace);
    for (const [namespace, ids] of Object.entries(c.forbidden ?? {})) {
      (target.forbidden[namespace] ??= []).push(...ids);
    }
    byKey.set(id, target);
  }
  return [...byKey.values()];
}

const enabled = Boolean(process.env.EXPLORATION_AGENT_EVAL);
const only = process.env.EXPLORATION_AGENT_EVAL_ONLY?.split(",").map((s) => s.trim());
const selected = buildTargets().filter((t) => !only || only.includes(t.id));
const results: PlatformResult[] = [];

function queueBatch(body: JobQueueMessage): MessageBatch<JobQueueMessage> {
  const message: Message<JobQueueMessage> = {
    id: `eval-${body.jobId}-${body.leaseGeneration}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {},
    retry() {},
  };
  return {
    queue: "media-ref-jobs",
    messages: [message],
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

function liveOutbound() {
  const origin = process.env.REVIEW_AGENT_EVAL_MAGPIE ?? "http://127.0.0.1:3425";
  return createLiveOutboundClient({
    magpie: {
      apiKey: process.env.REVIEW_AGENT_EVAL_MAGPIE_KEY ?? "local",
      fetcher: { fetch: (url, init) => fetch(url.replace(/^http:\/\/magpie/, origin), init) },
    },
  });
}

async function runTarget(target: Target): Promise<PlatformResult[]> {
  const testDb = await createTestDb();
  try {
    const accessToken = process.env.TMDB_ACCESS_TOKEN;
    const model = process.env.EXPLORATION_AGENT_EVAL_MODEL ?? "group/auto";
    const emitted: JobQueueMessage[] = [];
    const worker = createBackgroundWorker({
      db: testDb.writeDb,
      outbound: liveOutbound(),
      adapterRegistry: createDefaultAdapterRegistry(),
      queue: { send: async (message) => void emitted.push(message) },
      config: {
        enableDailyTmdbSync: false,
        tmdb: { accessToken },
        catalog: { tmdb: { accessToken } },
        exploration: { dailyBudget: 100 },
        explorationAgent: { model },
        reviewAgent: { dailyBudget: 1000, model },
      },
    });
    await recordDemandForRead(testDb.writeDb, {
      rawKey: target.externalKey,
      queryResult: { kind: "not_found", key: target.externalKey },
      ...(target.season !== null ? { season: target.season } : {}),
      namespaceGroup: "platform",
    });

    // Exploration, then the evidence check and review of what it submitted.
    for (let tick = 0; tick < 8; tick += 1) {
      emitted.length = 0;
      await worker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *", noRetry() {} });
      if (emitted.length === 0) break;
      for (const message of emitted) {
        await worker.queue(queueBatch(message));
      }
    }

    const jobs = await testDb.readDb
      .selectFrom("background_jobs")
      .select("result")
      .where("job_type", "=", "exploration")
      .where("status", "=", "completed")
      .execute();
    const outcomes = jobs.flatMap(
      (j) =>
        ((j.result as { platformOutcomes?: Array<Record<string, string>> } | null)
          ?.platformOutcomes ?? []) as Array<Record<string, string>>,
    );
    const requests = await testDb.readDb
      .selectFrom("change_requests")
      .select(["namespace", "native_id", "status"])
      .execute();
    const namespaces = [
      ...new Set([...Object.keys(target.expected), ...Object.keys(target.forbidden)]),
    ];
    return namespaces.map((namespace) => {
      const outcome = outcomes.findLast((o) => o.namespace === namespace) ?? null;
      const cr = requests.find((r) => r.namespace === namespace) ?? null;
      const submitted = cr?.native_id ?? outcome?.nativeId ?? null;
      const expected = target.expected[namespace] ?? null;
      const score: PlatformResult["score"] = expected
        ? submitted === expected
          ? "hit"
          : !submitted
            ? "miss"
            : target.partial.has(namespace)
              ? "unverified"
              : "wrong"
        : submitted && target.forbidden[namespace]?.includes(submitted)
          ? "wrong"
          : "ok";
      return {
        target: target.id,
        namespace,
        expected,
        score,
        status: outcome?.status ?? null,
        submitted,
        crStatus: cr?.status ?? null,
        reason: outcome?.reason ?? null,
      };
    });
  } finally {
    await testDb.cleanup();
  }
}

describe.skipIf(!enabled)("exploration agent evaluation", () => {
  afterAll(() => {
    const out = process.env.EXPLORATION_AGENT_EVAL_OUT;
    if (out) writeFileSync(out, JSON.stringify(results, null, 2));
    const count = (score: PlatformResult["score"]) => results.filter((r) => r.score === score);
    const known = results.filter((r) => r.expected !== null).length;
    console.log(
      [
        `platforms ${results.length} (answer known ${known})`,
        `found the right collection ${count("hit").length}/${known}`,
        `submitted a wrong collection ${count("wrong").length}`,
        `missed a known collection ${count("miss").length}`,
        `another collection where the known one is part of the season ${count("unverified").length}`,
        `wrong ones that went live ${count("wrong").filter((r) => r.crStatus === "approved").length}`,
      ].join("\n"),
    );
  });

  // Each target has its own database, so targets run side by side (vitest's maxConcurrency, 5).
  test.concurrent.each(selected)(
    "$id",
    async (target) => {
      const platformResults = await runTarget(target);
      results.push(...platformResults);
      // The run records every outcome; it only fails on a broken pipeline, not a wrong answer.
      expect(platformResults.length).toBeGreaterThan(0);
    },
    900_000,
  );
});
