import { defineConfig } from "vite-plus";

const gen = ["@media-ref/client#gen"];

export default defineConfig({
  run: {
    tasks: {
      test: { command: "vp test --run", dependsOn: gen },
      check: { command: "vp check", dependsOn: gen },
    },
  },
});
