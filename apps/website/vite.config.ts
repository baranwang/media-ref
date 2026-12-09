import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { paraglideVitePlugin } from "@inlang/paraglide-js";

import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { fumadocsMdx } from "fumadocs-mdx/vite";

import api from "../api/cloudflare.config.ts";

const gen = ["@media-ref/client#gen"];

const config = defineConfig(({ command }) => ({
  run: {
    tasks: {
      // .cloudflare/types. src/routeTree.gen.ts has no generator of its own: the TanStack Start
      // plugin writes it during `build` and `dev`, so the root `gen` script builds the site.
      gen: "cf workers types",
      // `dev` also runs the API Worker (auxiliaryWorkers below), which needs the API's generated files.
      dev: {
        command: "vp dev --port 3000",
        dependsOn: [...gen, "@media-ref/api#gen"],
        cache: false,
      },
      build: { command: "vp build", dependsOn: gen },
      test: { command: "vp test --run", dependsOn: gen },
      deploy: {
        command:
          "VITE_API_BASE_URL=${VITE_API_BASE_URL:-https://api.mediaref.org} vp run build && cf deploy --prebuilt --force",
        cache: false,
      },
    },
  },
  // Keep Worker source maps in the build output: cf deploy uploads them for readable stack traces.
  environments: { ssr: { build: { sourcemap: true } } },
  resolve: { tsconfigPaths: true },
  plugins: [
    fumadocsMdx(),
    paraglideVitePlugin({
      project: "./project.inlang",
      outdir: "./src/paraglide",
      strategy: ["url", "baseLocale"],
    }),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      // Dev only: run the API Worker next to the site so the `API` service binding resolves locally.
      auxiliaryWorkers:
        command === "serve"
          ? [
              {
                config: {
                  ...api.worker,
                  entrypoint: fileURLToPath(new URL("../api/src/worker.ts", import.meta.url)),
                },
              },
            ]
          : [],
    }),
    tailwindcss(),
    tanstackStart({
      router: {
        quoteStyle: "double",
        semicolons: true,
      },
    }),
    viteReact(),
  ],
}));

export default config;
