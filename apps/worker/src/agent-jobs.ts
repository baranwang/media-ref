export type AgentJobType = "exploration" | "review_agent";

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
