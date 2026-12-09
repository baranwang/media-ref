import { cloudflare } from "@cloudflare/vite-plugin";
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
      dev: { command: "vp dev", dependsOn: gen, cache: false },
      build: { command: "vp build", dependsOn: gen },
      // --force: overwrite like `wrangler deploy` did; CI has no one to answer a prompt.
      deploy: { command: "vp build && cf deploy --prebuilt --force", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: gen },
      check: { command: "vp check", dependsOn: gen },
    },
  },
  // Tests call the Worker in Node (README), not in workerd.
  plugins: process.env.VITEST ? [] : [cloudflare()],
  // Keep Worker source maps in the build output: cf deploy uploads them for readable stack traces.
  environments: { ssr: { build: { sourcemap: true } } },
});
