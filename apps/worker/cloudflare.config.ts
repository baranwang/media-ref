import { bindings, defineConfig, triggers } from "cf/config";
import { explorationLimits, parseDockerAgentJobs } from "./src/agent-jobs.ts";

const dockerJobs = parseDockerAgentJobs(process.env.DOCKER_AGENT_JOBS);
const limits = explorationLimits(dockerJobs, process.env);

export default defineConfig({
  worker: {
    name: "media-ref-worker",
    compatibilityDate: "2026-11-24",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/index.ts",
    // Queue and cron only. workers.dev is public by default, and certificate-log
    // scrapers request that URL. The runtime then throws
    // "Handler does not export a fetch() function." Version URLs stay enabled
    // after workers.dev is turned off unless previewUrls is set explicitly.
    workersDev: false,
    previewUrls: false,
    observability: {
      logs: {
        enabled: true,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
      },
      issues: {
        enabled: true,
      },
    },
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
      triggers.queue({
        // One message per invocation: a batch runs its messages one after another within one
        // 15-minute wall clock, and an exploration job may take its full 5-minute budget.
        maxBatchSize: 1,
        maxBatchTimeout: 5,
        // Leave room for evidence checks and refreshes when exploration falls back to the queue (#284).
        maxConcurrency: 30,
        name: "media-ref-jobs",
      }),
    ],
    env: {
      // Secrets set on the deployed Worker; local dev reads them from .dev.vars. Declare only secrets
      // that exist in production: cf deploy fails on a declared secret the Worker does not have.
      MAGPIE_GATEWAY_KEY: bindings.secret(),
      TMDB_ACCESS_TOKEN: bindings.secret(),
      TMDB_API_KEY: bindings.secret(),
      TRAKT_CLIENT_ID: bindings.secret(),
      EXPLORATION_DAILY_BUDGET: bindings.text(String(limits.dailyJobs)),
      EXPLORATION_DAILY_TOKEN_BUDGET: bindings.text(String(limits.tokens)),
      EXPLORATION_BATCH_SIZE: bindings.text(String(limits.batch)),
      // Change requests the review agent reviews with a model per UTC day (ADR 0003). Beyond it they
      // wait for the next day; nothing is left for a person (CONSTITUTION.md).
      REVIEW_AGENT_DAILY_BUDGET: bindings.text("1000"),
      DOCKER_AGENT_JOBS: bindings.text(dockerJobs.join(",")),
      ENABLE_DAILY_TMDB_EXPORTS_SYNC: bindings.text("false"),
      // Bilibili answers HTTP 412 and Youku its CAPTCHA to Cloudflare egress IPs; send them out of
      // greencloud-hk instead.
      OUTBOUND_PROXY_CONFIG: bindings.text(
        JSON.stringify({ bilibili: { mode: "egress" }, youku: { mode: "egress" } }),
      ),
      HYPERDRIVE_WRITE: bindings.hyperdrive({
        id: "ec209a2e573947d0bffa6ee0e5b7f4cc",
        dev: {
          connectionString: "postgres://postgres:postgres@127.0.0.1:54329/media_ref_dev",
        },
      }),
      // greencloud-hk-gateway: the HK machine's Caddy, through the greencloud-hk tunnel. It relays
      // outbound HTTPS (x-egress-host) and serves magpie (x-hk-service: magpie).
      HK: bindings.vpcService({
        id: "01a213a3-59c6-7e81-a8b6-ad2102f53bbd",
        dev: {
          remote: true,
        },
      }),
      JOBS_QUEUE: bindings.queue({
        name: "media-ref-jobs",
      }),
    },
  },
});
