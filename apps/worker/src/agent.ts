import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createAgentOutbound } from "./agent-outbound.ts";
import { parseWorkerConfig } from "./config.ts";
import type { AgentJobType } from "./agent-jobs.ts";
import { createWorkerDb } from "./invocation.ts";
import { createAgentRunner, logJobEvent } from "./worker.ts";

const env = process.env;
const config = parseWorkerConfig(env);
const jobs = config.dockerAgentJobs;
if (!jobs?.length) throw new Error("Set DOCKER_AGENT_JOBS before starting the agent");
const url = env.DATABASE_URL?.trim();
if (!url) throw new Error("DATABASE_URL is required");
if (!env.TMDB_ACCESS_TOKEN?.trim() && !env.TMDB_API_KEY?.trim()) {
  throw new Error("Set TMDB_ACCESS_TOKEN or TMDB_API_KEY");
}
const outbound = createAgentOutbound(env);
const db = createWorkerDb(url, 10);
const run = createAgentRunner({ db, outbound, config, openDb: () => createWorkerDb(url, 1) });

let stopping = false;
function stop() {
  stopping = true;
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

async function poll(jobType: AgentJobType) {
  while (!stopping) {
    try {
      const result = await run(jobType);
      if (result) {
        console.log({ event: "agent_job", ...result });
        continue;
      }
    } catch (error) {
      logJobEvent(undefined, "error", "agent_poll_failed", null, jobType, error);
    }
    if (!stopping) await sleep(5000);
  }
}

try {
  const concurrency = { exploration: 4, review_agent: 2 };
  const slots = jobs.flatMap((jobType) => Array<AgentJobType>(concurrency[jobType]).fill(jobType));
  await db.selectFrom("background_jobs").select("id").limit(1).execute();
  await writeFile("/tmp/media-ref-agent-ready", "");
  console.log({ event: "agent_started", jobs });
  await Promise.all(slots.map(poll));
} finally {
  await db.destroy();
}
