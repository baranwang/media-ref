import type { DehydratedState } from "@tanstack/react-query";

import exploration from "./snapshots/exploration.json";
import home from "./snapshots/home.json";
import media from "./snapshots/media.json";
import mediaEmpty from "./snapshots/media-empty.json";

// Query-cache snapshots of the live site's pages, as SitePage expects them.
// The JSON is a plain dehydrate() dump; its shape is checked by the snapshot capture, not by TypeScript.
const asState = (json: unknown) => json as DehydratedState;

export const SNAPSHOT = {
  home: asState(home),
  media: asState(media),
  mediaEmpty: asState(mediaEmpty),
  exploration: asState(exploration),
};

export const MEDIA_PATH = "/media/a462ce92-9e1d-4c5a-8c31-5ad99fe42c22";
