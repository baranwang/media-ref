import { bindings, defineConfig, triggers } from "cf/config";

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
        // Shared by every job type. EXPLORATION_BATCH_SIZE sets how many explorations start per
        // minute; this only has to keep up with them: 3 a minute for up to 5 minutes each is ~15
        // at once, beside evidence checks, reviews and refreshes. Fewer slots left messages
        // waiting in the queue until their jobs were superseded or ran out of attempts (#284).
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
      // Demands explored per UTC day; EXPLORATION_DAILY_TOKEN_BUDGET still bounds model spend.
      EXPLORATION_DAILY_BUDGET: bindings.text("5000"),
      // Model tokens per UTC day across exploration and review, cache reads included. A demand
      // takes ~66K, so this is a runaway guard (~6000 demands), not the working limit.
      EXPLORATION_DAILY_TOKEN_BUDGET: bindings.text("400000000"),
      // Exploration jobs per cron tick. Each queue message gets its own consumer invocation
      // (maxBatchSize 1 above), so these run in parallel instead of one after another.
      // 3 per minute spreads platform traffic over the day; it caps exploration at ~4300 a day.
      EXPLORATION_BATCH_SIZE: bindings.text("3"),
      // Change requests the review agent reviews with a model per UTC day (ADR 0003). Beyond it they
      // wait for the next day; nothing is left for a person (CONSTITUTION.md).
      REVIEW_AGENT_DAILY_BUDGET: bindings.text("1000"),
      ENABLE_DAILY_TMDB_EXPORTS_SYNC: bindings.text("false"),
      // Agent model: a magpie routing group, through HK (MAGPIE_GATEWAY_KEY secret). Its rules pick
      // the model per session (exploration, TMDB lookup, review) from the system prompt.
      // Without that secret the worker falls back to AI Gateway (AI_GATEWAY_ID) over the AI binding.
      AI_MODEL: bindings.text("group/auto"),
      AI_GATEWAY_ID: bindings.text("gateway"),
      // Bilibili answers HTTP 412 and Youku its CAPTCHA to Cloudflare egress IPs; send them out of
      // greencloud-hk instead.
      OUTBOUND_PROXY_CONFIG: bindings.text(
        '{"bilibili":{"mode":"egress"},"youku":{"mode":"egress"}}',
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
      AI: bindings.ai({}),
    },
  },
});
