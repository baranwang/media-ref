// Writes the built card into the API as a JSON string, the same way gen/openapi.json reaches it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const html = readFileSync(new URL("../dist/index.html", import.meta.url), "utf8");
const out = new URL("../../../apps/api/src/gen/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("media-card.json", out), `${JSON.stringify(html)}\n`);
