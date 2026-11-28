// Writes the built card into the API as a JSON string, the same way gen/openapi.json reaches it.
import { readFileSync, writeFileSync } from "node:fs";

const html = readFileSync(new URL("../dist/index.html", import.meta.url), "utf8");
writeFileSync(
  new URL("../../../apps/api/src/gen/media-card.json", import.meta.url),
  `${JSON.stringify(html)}\n`,
);
