// Turns a saved get_media + get_catalog_detail result into the MediaItem the MCP App card renders.
// Run: vpx ./scripts/build-card-data.ts src/videos/intro/love-apartment
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { fromProtoMediaDocument } from "@media-ref/client";
import { CatalogDetailSchema, MediaDocumentSchema } from "@media-ref/client/proto";
import { mediaItemFrom } from "@media-ref/ui/lib/media";
import { readFileSync, writeFileSync } from "node:fs";

const base = process.argv[2];
const raw = JSON.parse(readFileSync(`${base}.json`, "utf8"));
const opts = { ignoreUnknownFields: true };
const document = fromProtoMediaDocument(
  fromJson(MediaDocumentSchema, raw.document as JsonValue, opts),
);
const detail = fromJson(CatalogDetailSchema, raw.detail as JsonValue, opts);
const item = mediaItemFrom(document.media.id, document, detail);
if (!item) throw new Error("no media item");
writeFileSync(`${base}.item.json`, `${JSON.stringify(item, null, 2)}\n`);
console.log(`wrote ${base}.item.json`);
