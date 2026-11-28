import { defineConfig } from "vite-plus";

// Everything here reads src/gen (OpenAPI + MCP App card) and @media-ref/client's generated descriptors.
const gen = ["gen", "@media-ref/client#gen"];

export default defineConfig({
  run: {
    tasks: {
      gen: {
        command: "buf generate ../..",
        dependsOn: ["@media-ref/mcp-app#gen"],
        cache: {
          input: [
            "buf.gen.yaml",
            { pattern: "buf.yaml", base: "workspace" },
            { pattern: "proto/**", base: "workspace" },
          ],
          output: ["src/gen/openapi.json"],
        },
      },
      dev: { command: "wrangler dev", dependsOn: gen, cache: false },
      build: { command: "wrangler deploy --dry-run --outdir dist", dependsOn: gen },
      deploy: { command: "wrangler deploy", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: gen },
      check: { command: "vp check", dependsOn: gen },
    },
  },
});
