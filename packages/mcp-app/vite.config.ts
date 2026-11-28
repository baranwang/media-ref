import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import { defineConfig } from "vite-plus";

// One self-contained HTML file: MCP hosts render it in a sandboxed iframe that loads nothing else.
const gen = ["@media-ref/client#gen"];

export default defineConfig({
  run: {
    tasks: {
      // The built card, as a JSON string, into apps/api/src/gen/media-card.json.
      gen: { command: ["vp build", "vpx scripts/to-json.ts"], dependsOn: gen },
      dev: { command: "vp dev", dependsOn: gen, cache: false },
      test: { command: "vp test --run", dependsOn: gen },
    },
  },
  plugins: [react(), tailwindcss(), viteSingleFile()],
});
