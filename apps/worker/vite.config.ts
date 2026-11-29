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
      dev: { command: "wrangler dev", dependsOn: gen, cache: false },
      build: { command: "wrangler deploy --dry-run --outdir dist", dependsOn: gen },
      deploy: { command: "wrangler deploy", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: genWithApi },
      check: { command: "vp check", dependsOn: genWithApi },
    },
  },
  plugins: [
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
  ],
});
