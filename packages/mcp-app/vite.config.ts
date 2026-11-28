import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import { defineConfig } from "vite-plus";

// One self-contained HTML file: MCP hosts render it in a sandboxed iframe that loads nothing else.
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
});
