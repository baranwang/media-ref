/**
 * Signs that a platform collection is a derivative work about a title (a fan guide, commentary,
 * recap or reaction compilation), not the title's feature. A platform may still file such shorts
 * as 正片 (Youku's 「带你看《牧神记》」, 610 three-minute 同人 entries), so its own label is not
 * enough to call them the feature (#241).
 */
import type { CollectionInfo, FeatureEpisode } from "./adapters/types.ts";

/**
 * Words that name a derivative work in a collection or episode title. A marker the catalog's own
 * title also carries (a documentary called 「……解说」) does not count.
 */
const DERIVATIVE_MARKERS: readonly string[] = [
  "同人",
  "导看",
  "導看",
  "带你看",
  "帶你看",
  "解说",
  "解說",
  "二创",
  "二創",
  "混剪",
  "速看",
  "一口气看完",
  "一口氣看完",
  "reaction",
];

/** Below this share of a catalog episode's runtime, a collection's episodes are not the feature. */
const SHORT_DURATION_RATIO = 0.4;
/** Catalog runtimes under this are short-form shows already: durations say nothing then. */
const MIN_CATALOG_RUNTIME_SECONDS = 10 * 60;

function markersIn(text: string): string[] {
  const lower = text.toLowerCase();
  return DERIVATIVE_MARKERS.filter((marker) => lower.includes(marker));
}

export interface DerivativeWorkSignal {
  code: "derivative_work_title" | "derivative_work_episodes" | "episode_duration_too_short";
  detail: string;
}

/**
 * The first sign that `collection` is a derivative work rather than the catalog entry's feature,
 * or null. Checked in this order:
 * - its title, original title or an alias carries a derivative marker the catalog titles don't;
 * - most of its feature episodes' titles carry one (a plain collection title over 解说 entries);
 * - `catalogRuntimeSeconds` is known and its feature episodes' median duration is well under it.
 */
export function derivativeWorkSignal(
  catalogTitles: ReadonlyArray<string | null | undefined>,
  collection: Pick<CollectionInfo, "title" | "originalTitle" | "aliases" | "featureEpisodes">,
  catalogRuntimeSeconds: number | null = null,
): DerivativeWorkSignal | null {
  const catalogMarkers = new Set(
    catalogTitles.flatMap((title) => (typeof title === "string" ? markersIn(title) : [])),
  );
  const foreign = (text: string) => markersIn(text).filter((m) => !catalogMarkers.has(m));

  const titles = [
    collection.title,
    collection.originalTitle ?? null,
    ...(collection.aliases ?? []),
  ];
  for (const title of titles) {
    if (typeof title !== "string") continue;
    const found = foreign(title);
    if (found.length > 0) {
      return { code: "derivative_work_title", detail: `「${title}」 has ${found.join("、")}` };
    }
  }

  const episodeText = (ep: FeatureEpisode) => [ep.title, ep.longTitle].filter(Boolean).join(" ");
  const marked = collection.featureEpisodes.filter((ep) => foreign(episodeText(ep)).length > 0);
  if (
    collection.featureEpisodes.length > 0 &&
    marked.length * 2 > collection.featureEpisodes.length
  ) {
    return {
      code: "derivative_work_episodes",
      detail: `${marked.length} of ${collection.featureEpisodes.length} episode titles carry ${foreign(episodeText(marked[0]!)).join("、")}`,
    };
  }

  const median = medianDurationSeconds(collection.featureEpisodes);
  if (
    catalogRuntimeSeconds !== null &&
    catalogRuntimeSeconds >= MIN_CATALOG_RUNTIME_SECONDS &&
    median !== null &&
    median < catalogRuntimeSeconds * SHORT_DURATION_RATIO
  ) {
    return {
      code: "episode_duration_too_short",
      detail: `median episode ${Math.round(median)}s against a catalog runtime of ${Math.round(catalogRuntimeSeconds)}s`,
    };
  }
  return null;
}

/** Median of the known durations, or null when fewer than three are known. */
export function medianDurationSeconds(
  episodes: ReadonlyArray<{ durationSeconds?: number | null }>,
): number | null {
  const known = episodes
    .map((ep) => ep.durationSeconds)
    .filter((d): d is number => typeof d === "number" && d > 0)
    .toSorted((a, b) => a - b);
  if (known.length < 3) return null;
  const mid = Math.floor(known.length / 2);
  return known.length % 2 === 1 ? known[mid]! : (known[mid - 1]! + known[mid]!) / 2;
}

/** Median runtime in seconds of catalog episodes that list one (TMDB `runtime`, minutes). */
export function catalogRuntimeSeconds(
  episodes: ReadonlyArray<{ runtimeMinutes?: number | null }>,
): number | null {
  return medianDurationSeconds(
    episodes.map((ep) => ({
      durationSeconds: typeof ep.runtimeMinutes === "number" ? ep.runtimeMinutes * 60 : null,
    })),
  );
}
