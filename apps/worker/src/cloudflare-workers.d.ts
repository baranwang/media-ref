// Minimal typing for the workerd built-in module; the project does not load the global
// @cloudflare/workers-types ambient declarations (they clash with Node types).
declare module "cloudflare:workers" {
  import type { Tracing } from "@cloudflare/workers-types";

  export const tracing: Tracing;
}
