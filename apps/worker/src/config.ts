import {
  EXPLORATION_JOB_TYPE,
  REVIEW_AGENT_JOB_TYPE,
  DEFAULT_AI_MODEL,
  DEFAULT_EXPLORATION_BATCH_SIZE,
  DEFAULT_EXPLORATION_DAILY_BUDGET,
  DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET,
  DEFAULT_EXPLORATION_LEASE_DURATION_MS,
  DEFAULT_EXPLORATION_MAX_DURATION_MS,
  DEFAULT_EXPLORATION_MAX_STEPS,
  DEFAULT_EXPLORATION_MAX_TASK_TOKENS,
  DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
  DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
  DEFAULT_REVIEW_AGENT_MAX_STEPS,
  DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS,
  parseExplorationBackoffSeconds,
} from "@media-ref/core";
import {
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_JOB_BATCH_SIZE,
  DEFAULT_LEASE_DURATION_MS,
  type BackgroundWorkerConfig,
} from "./worker.ts";

export type AgentJobType = typeof EXPLORATION_JOB_TYPE | typeof REVIEW_AGENT_JOB_TYPE;

export function parseDockerAgentJobs(raw?: string): AgentJobType[] {
  if (!raw?.trim()) return [];
  const jobs: AgentJobType[] = [];
  for (const item of raw.split(",")) {
    const name = item.trim();
    if ((name !== EXPLORATION_JOB_TYPE && name !== REVIEW_AGENT_JOB_TYPE) || jobs.includes(name)) {
      throw new Error("DOCKER_AGENT_JOBS accepts exploration and review_agent once each");
    }
    jobs.push(name);
  }
  return jobs;
}

export interface JobSettings {
  DOCKER_AGENT_JOBS?: string;
  AI_MODEL?: string;
  JOB_BATCH_SIZE?: string;
  JOB_LEASE_DURATION_MS?: string;
  EXPLORATION_DAILY_BUDGET?: string;
  EXPLORATION_BATCH_SIZE?: string;
  EXPLORATION_LEASE_DURATION_MS?: string;
  EXPLORATION_BACKOFF_SECONDS?: string;
  EXPLORATION_MAX_STEPS?: string;
  // Also sets the session budget used to size the exploration job lease.
  EXPLORATION_MAX_DURATION_MS?: string;
  EXPLORATION_MAX_TASK_TOKENS?: string;
  EXPLORATION_DAILY_TOKEN_BUDGET?: string;
  // Review agent (ADR 0003): reviews per UTC day ("0" turns it off) and per-review limits.
  REVIEW_AGENT_DAILY_BUDGET?: string;
  REVIEW_AGENT_MAX_STEPS?: string;
  REVIEW_AGENT_MAX_DURATION_MS?: string;
  REVIEW_AGENT_MAX_TASK_TOKENS?: string;
  TMDB_ACCESS_TOKEN?: string;
  TMDB_API_KEY?: string;
  TMDB_API_BASE_URL?: string;
  TMDB_EXPORTS_BASE_URL?: string;
  ENABLE_DAILY_TMDB_EXPORTS_SYNC?: string;
  TVDB_BEARER_TOKEN?: string;
  TVDB_API_BASE_URL?: string;
  DOUBAN_API_BASE_URL?: string;
  BANGUMI_API_BASE_URL?: string;
  IMDB_API_BASE_URL?: string;
  TRAKT_CLIENT_ID?: string;
  TRAKT_API_BASE_URL?: string;
}

export function parseOptionalString(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseWorkerConfig(env: JobSettings): BackgroundWorkerConfig {
  const model = {
    model: parseOptionalString(env.AI_MODEL) ?? DEFAULT_AI_MODEL,
  };
  const tmdb = {
    accessToken: env.TMDB_ACCESS_TOKEN,
    apiKey: env.TMDB_API_KEY,
    apiBaseUrl: env.TMDB_API_BASE_URL,
    traktClientId: env.TRAKT_CLIENT_ID,
    traktApiBaseUrl: env.TRAKT_API_BASE_URL,
    // The catalog gateway falls back to this, so it bounds every catalog request too.
    timeoutMs: DEFAULT_CATALOG_TIMEOUT_MS,
  };
  return {
    dockerAgentJobs: parseDockerAgentJobs(env.DOCKER_AGENT_JOBS),
    batchSize: parsePositiveInt(env.JOB_BATCH_SIZE, DEFAULT_JOB_BATCH_SIZE),
    leaseDurationMs: parsePositiveInt(env.JOB_LEASE_DURATION_MS, DEFAULT_LEASE_DURATION_MS),
    enableDailyTmdbExportsSync: env.ENABLE_DAILY_TMDB_EXPORTS_SYNC !== "false",
    tmdbExportsBaseUrl: parseOptionalString(env.TMDB_EXPORTS_BASE_URL),
    exploration: {
      dailyBudget: parseNonNegativeInt(
        env.EXPLORATION_DAILY_BUDGET,
        DEFAULT_EXPLORATION_DAILY_BUDGET,
      ),
      dailyTokenBudget: parseNonNegativeInt(
        env.EXPLORATION_DAILY_TOKEN_BUDGET,
        DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET,
      ),
      batchSize: parsePositiveInt(env.EXPLORATION_BATCH_SIZE, DEFAULT_EXPLORATION_BATCH_SIZE),
      leaseDurationMs: parsePositiveInt(
        env.EXPLORATION_LEASE_DURATION_MS,
        DEFAULT_EXPLORATION_LEASE_DURATION_MS,
      ),
      notFoundBackoffSeconds: parseExplorationBackoffSeconds(
        env.EXPLORATION_BACKOFF_SECONDS,
        DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
      ),
    },
    explorationAgent: {
      ...model,
      maxSteps: parsePositiveInt(env.EXPLORATION_MAX_STEPS, DEFAULT_EXPLORATION_MAX_STEPS),
      maxDurationMs: parsePositiveInt(
        env.EXPLORATION_MAX_DURATION_MS,
        DEFAULT_EXPLORATION_MAX_DURATION_MS,
      ),
      maxTaskTokens: parsePositiveInt(
        env.EXPLORATION_MAX_TASK_TOKENS,
        DEFAULT_EXPLORATION_MAX_TASK_TOKENS,
      ),
    },
    reviewAgent: {
      ...model,
      dailyBudget: parseNonNegativeInt(env.REVIEW_AGENT_DAILY_BUDGET, 0),
      maxSteps: parsePositiveInt(env.REVIEW_AGENT_MAX_STEPS, DEFAULT_REVIEW_AGENT_MAX_STEPS),
      maxDurationMs: parsePositiveInt(
        env.REVIEW_AGENT_MAX_DURATION_MS,
        DEFAULT_REVIEW_AGENT_MAX_DURATION_MS,
      ),
      maxTaskTokens: parsePositiveInt(
        env.REVIEW_AGENT_MAX_TASK_TOKENS,
        DEFAULT_REVIEW_AGENT_MAX_TASK_TOKENS,
      ),
    },
    tmdb,
    catalog: {
      tmdb,
      tvdbBearerToken: parseOptionalString(env.TVDB_BEARER_TOKEN),
      tvdbApiBaseUrl: parseOptionalString(env.TVDB_API_BASE_URL),
      doubanApiBaseUrl: parseOptionalString(env.DOUBAN_API_BASE_URL),
      bangumiApiBaseUrl: parseOptionalString(env.BANGUMI_API_BASE_URL),
      imdbApiBaseUrl: parseOptionalString(env.IMDB_API_BASE_URL),
      traktClientId: parseOptionalString(env.TRAKT_CLIENT_ID),
      traktApiBaseUrl: parseOptionalString(env.TRAKT_API_BASE_URL),
    },
  };
}
