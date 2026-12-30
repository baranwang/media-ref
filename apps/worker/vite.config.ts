import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

const VIRTUAL_CLOUDFLARE_WORKERS_ID = "\0virtual:cloudflare-workers-test-shim";

const CLOUDFLARE_WORKERS_SHIM_SOURCE = `
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
export const tracing = { getActiveSpan: () => undefined };
`;

const gen = ["@media-ref/client#gen"];
// Tests drive the API Worker's router, which reads its own generated files.
const genWithApi = [...gen, "@media-ref/api#gen"];

export default defineConfig({
  run: {
    tasks: {
      dev: { command: "vp dev", dependsOn: gen, cache: false },
      build: {
        command: "vp build",
        dependsOn: gen,
        cache: {
          env: [
            "DOCKER_AGENT_JOBS",
            "EXPLORATION_BATCH_SIZE",
            "EXPLORATION_DAILY_BUDGET",
            "EXPLORATION_DAILY_TOKEN_BUDGET",
          ],
        },
      },
      "build-agent": {
        command: "bun build src/agent.ts --target=bun --outfile=dist/agent.js",
        dependsOn: gen,
        cache: { output: ["dist/agent.js"] },
      },
      // --force: overwrite like `wrangler deploy` did; CI has no one to answer a prompt.
      deploy: { command: "vp build && cf deploy --prebuilt --force", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: genWithApi },
      check: { command: "vp check", dependsOn: genWithApi },
    },
  },
  // Tests run in Node with a stand-in for `cloudflare:workers`; builds run in workerd.
  plugins: process.env.VITEST
    ? [
        {
          name: "cloudflare-workers-test-shim",
          resolveId(id) {
            if (id === "cloudflare:workers") {
              return VIRTUAL_CLOUDFLARE_WORKERS_ID;
            }
            return null;
          },
          load(id) {
            if (id === VIRTUAL_CLOUDFLARE_WORKERS_ID) {
              return CLOUDFLARE_WORKERS_SHIM_SOURCE;
            }
            return null;
          },
        },
      ]
    : [cloudflare()],
  // Keep Worker source maps in the build output: cf deploy uploads them for readable stack traces.
  environments: { ssr: { build: { sourcemap: true } } },
  // Many tests run several scenarios against PostgreSQL; on a busy CI runner the default 5 s is not
  // enough, and a timeout there blocks the deploy.
  test: { testTimeout: 20_000 },
});
