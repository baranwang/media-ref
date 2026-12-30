import { defineConfig } from "vite-plus";

const gen = ["@media-ref/client#gen"];

export default defineConfig({
  run: {
    tasks: {
      test: { command: "vp test --run", dependsOn: gen },
      check: { command: "vp check", dependsOn: gen },
    },
  },
  // Many tests run several scenarios against PostgreSQL; on a busy CI runner the default 5 s is not
  // enough, and a timeout there blocks the deploy.
  test: { testTimeout: 20_000 },
});
