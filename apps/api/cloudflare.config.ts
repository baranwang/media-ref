import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "media-ref-api",
    compatibilityDate: "2026-11-24",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/worker.ts",
    placement: {
      mode: "smart",
    },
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
    domains: ["api.mediaref.org"],
    env: {
      // Secrets set on the deployed Worker; local dev reads them from .dev.vars. Declare only secrets
      // that exist in production: cf deploy fails on a declared secret the Worker does not have.
      AUTH_SECRET: bindings.secret(),
      PUBLIC_API_KEY: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      TRAKT_CLIENT_ID: bindings.secret(),
      TRAKT_CLIENT_SECRET: bindings.secret(),
      TMDB_ACCESS_TOKEN: bindings.secret(),
      TMDB_API_KEY: bindings.secret(),
      API_BASE_URL: bindings.text("https://api.mediaref.org"),
      WEBSITE_URL: bindings.text("https://mediaref.org"),
      COOKIE_DOMAIN: bindings.text("mediaref.org"),
      TRUSTED_ORIGINS: bindings.text("https://mediaref.org,https://www.mediaref.org"),
      EMAIL_FROM: bindings.text("noreply@mediaref.org"),
      // Bilibili answers HTTP 412 and Youku its CAPTCHA to Cloudflare egress IPs; send them out of
      // greencloud-hk instead.
      OUTBOUND_PROXY_CONFIG: bindings.text(
        JSON.stringify({ bilibili: { mode: "egress" }, youku: { mode: "egress" } }),
      ),
      API_USAGE: bindings.analyticsEngineDataset({
        name: "media_ref_api_usage",
      }),
      HYPERDRIVE_READ: bindings.hyperdrive({
        id: "a41d601604184b8cacfad0efa39920c6",
        dev: {
          connectionString: "postgres://postgres:postgres@127.0.0.1:54329/media_ref_dev",
        },
      }),
      HYPERDRIVE_WRITE: bindings.hyperdrive({
        id: "ec209a2e573947d0bffa6ee0e5b7f4cc",
        dev: {
          connectionString: "postgres://postgres:postgres@127.0.0.1:54329/media_ref_dev",
        },
      }),
      BROWSE_CACHE: bindings.kv({
        id: "a8e4eefc90a2407fb321f0950da3a546",
      }),
      // greencloud-hk-gateway: the HK machine's Caddy, through the greencloud-hk tunnel. It relays
      // outbound HTTPS (x-egress-host) and serves magpie (x-hk-service: magpie).
      HK: bindings.vpcService({
        id: "01a213a3-59c6-7e81-a8b6-ad2102f53bbd",
        dev: {
          remote: true,
        },
      }),
      EMAIL: bindings.sendEmail({
        allowedSenderAddresses: ["noreply@mediaref.org"],
      }),
      ANALYTICS_SQL: bindings.analyticsSql({
        dev: {
          remote: true,
        },
      }),
      RATE_LIMITER_READ_KEY: bindings.rateLimit({
        namespace: "1001",
        simple: {
          limit: 120,
          period: 60,
        },
      }),
      RATE_LIMITER_READ_IP: bindings.rateLimit({
        namespace: "1002",
        simple: {
          limit: 300,
          period: 60,
        },
      }),
      // Auth POSTs (sign-in, sign-up, verification email) per visitor IP: password guessing and
      // mail bombing. Better Auth's own limiter is not on in Workers.
      RATE_LIMITER_AUTH_IP: bindings.rateLimit({
        namespace: "1003",
        simple: {
          limit: 10,
          period: 60,
        },
      }),
    },
  },
});
