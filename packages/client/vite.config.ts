import { defineConfig } from "vite-plus";

const gen = ["gen"];

export default defineConfig({
  run: {
    tasks: {
      // Protobuf-ES descriptors from the root buf module into src/gen.
      gen: {
        command: "buf generate ../..",
        cache: {
          input: [
            "buf.gen.yaml",
            { pattern: "buf.yaml", base: "workspace" },
            { pattern: "proto/**", base: "workspace" },
            { pattern: "bun.lock", base: "workspace" },
          ],
          output: ["src/gen/**"],
        },
      },
      build: { command: "vp pack", dependsOn: gen },
      dev: { command: "vp pack --watch", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: gen },
      check: { command: "vp check", dependsOn: gen },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/proto.ts"],
    deps: {
      resolveDepSubpath: true,
    },
    dts: {
      generator: "tsgo",
    },
    exports: {
      devExports: true,
      // Website-only RPCs stay inside the workspace: never in dist or the published exports.
      customExports: (exports, { isPublish }) =>
        isPublish ? exports : { ...exports, "./internal": "./src/internal.ts" },
    },
  },
});
