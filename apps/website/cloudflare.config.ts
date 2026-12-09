import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "media-ref-website",
    compatibilityDate: "2026-11-24",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    // No Smart Placement: pages are served from the visitor's data center (src/server.ts); the API
    // Worker keeps its placement next to the database.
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
    domains: ["mediaref.org", "www.mediaref.org"],
    env: {
      // Public reads go to the API Worker's InternalApi entrypoint (no API key; visitor IP forwarded).
      API: bindings.worker({
        worker: "media-ref-api",
        exportName: "InternalApi",
      }),
      // Its id keys the HTML cache in src/server.ts, so a deploy never serves pages naming old assets.
      CF_VERSION_METADATA: bindings.versionMetadata(),
    },
  },
});
