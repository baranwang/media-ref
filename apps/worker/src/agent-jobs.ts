export type AgentJobType = "exploration" | "review_agent";

export function explorationLimits(
  jobs: readonly AgentJobType[],
  env: Record<string, string | undefined>,
) {
  const batch = env.EXPLORATION_BATCH_SIZE?.trim() || "3";
  const dailyJobs = env.EXPLORATION_DAILY_BUDGET?.trim() || "5000";
  const tokens = env.EXPLORATION_DAILY_TOKEN_BUDGET?.trim() || "400000000";
  if (!/^[1-6]$/.test(batch)) throw new Error("EXPLORATION_BATCH_SIZE must be 1–6");
  if (!/^\d+$/.test(dailyJobs) || !Number.isSafeInteger(Number(dailyJobs))) {
    throw new Error("EXPLORATION_DAILY_BUDGET must be a non-negative integer");
  }
  if (tokens !== "gateway" && (!/^\d+$/.test(tokens) || !Number.isSafeInteger(Number(tokens)))) {
    throw new Error("EXPLORATION_DAILY_TOKEN_BUDGET must be a non-negative integer or gateway");
  }
  return {
    batch: jobs.includes("exploration") ? Number(batch) : Math.min(3, Number(batch)),
    dailyJobs: Number(dailyJobs),
    tokens: tokens === "gateway" ? tokens : Number(tokens),
  };
}

export function agentSlots(jobs: readonly AgentJobType[], raw?: string): AgentJobType[] {
  const exploration = raw?.trim() || "4";
  if (!/^[1-8]$/.test(exploration)) {
    throw new Error("EXPLORATION_CONCURRENCY must be 1–8");
  }
  return jobs.flatMap((job) =>
    Array<AgentJobType>(job === "exploration" ? Number(exploration) : 2).fill(job),
  );
}

export function parseDockerAgentJobs(raw?: string): AgentJobType[] {
  if (!raw?.trim()) return [];
  const jobs: AgentJobType[] = [];
  for (const item of raw.split(",")) {
    const name = item.trim();
    if ((name !== "exploration" && name !== "review_agent") || jobs.includes(name)) {
      throw new Error("DOCKER_AGENT_JOBS accepts exploration and review_agent once each");
    }
    jobs.push(name);
  }
  return jobs;
}
