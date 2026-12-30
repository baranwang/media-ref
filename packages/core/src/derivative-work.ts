/**
 * Signs that a platform collection is a derivative work about a title (a fan guide, commentary,
 * recap or reaction compilation), not the title's feature. A platform may still file such shorts
 * as 正片 (Youku's 「带你看《牧神记》」, 610 three-minute 同人 entries), so its own label is not
 * enough to call them the feature (#241).
 */
import type { CollectionInfo, FeatureEpisode } from "./adapters/types.ts";
import { isBroadcastLabel } from "./adapters/variety.ts";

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

/**
 * Words that name an extra cut of a variety show (纯享版: the acts alone, 加更, 精编 …) in a catalog
 * title. Such a cut has a catalog entry of its own, numbered by act or by cut rather than by
 * broadcast, so the show's regular broadcast is not its feature (#327).
 */
const EXTRA_CUT_MARKERS: readonly string[] = [
  "纯享",
  "純享",
  "加更",
  "精编",
  "精編",
  "加长版",
  "加長版",
];

/** Below this share of a catalog episode's runtime, a collection's episodes are not the feature. */
const SHORT_DURATION_RATIO = 0.4;
/** Catalog runtimes under this are short-form shows already: durations say nothing then. */
const MIN_CATALOG_RUNTIME_SECONDS = 10 * 60;

function markersIn(text: string): string[] {
  const lower = text.toLowerCase();
  return DERIVATIVE_MARKERS.filter((marker) => lower.includes(marker));
}

/** One spelling of a label, whichever width and case it is written in. */
const foldLabel = (text: string) => text.normalize("NFKC").toLowerCase().trim();
/** What a season name says of its number alone: 「第 10 季」, 「Season 10」. */
const SEASON_NUMBER_NAME =
  /第\s*[\d零一二三四五六七八九十百]+\s*[季部期]|\bseason\b\s*\d*|\bs\d+\b/gu;

/**
 * The catalog names of the seasons `segments` map, for `derivativeWorkSignal`: 带你看中国, TMDB's name
 * of 新大头儿子和小头爸爸 S10, holds a marker that is the season's own (#621). Only names that hold a
 * marker and say more than it and the season's number count: a season called 「解说」 or
 * 「第 2 季 解说」 would let any commentary pass. None unless every segment is numbered as the catalog
 * numbers its seasons (`baseline` is its namespace) and every mapped season has such a name: the
 * collection's title stands for all of them.
 */
export function mappedSeasonNames(
  catalog: { namespace: string; seasonNames?: Readonly<Record<number, unknown>> | null },
  segments: ReadonlyArray<{ season: number; baseline?: string | null }>,
): string[] {
  if (segments.some((s) => s.baseline !== catalog.namespace)) return [];
  const names = [...new Set(segments.map((s) => s.season))].map((season) => {
    const name = catalog.seasonNames?.[season];
    if (typeof name !== "string") return null;
    const folded = foldLabel(name);
    const own = DERIVATIVE_MARKERS.reduce(
      (rest, marker) => rest.replaceAll(foldLabel(marker), ""),
      folded,
    );
    if (own === folded) return null;
    return own.replace(SEASON_NUMBER_NAME, "").replace(/[^\p{L}]/gu, "").length >= 2 ? name : null;
  });
  return names.every((name) => name !== null) ? names : [];
}

export interface DerivativeWorkSignal {
  code:
    | "derivative_work_title"
    | "derivative_work_episodes"
    | "catalog_extra_cut"
    | "episode_duration_too_short";
  detail: string;
}

/**
 * The first sign that `collection` is a derivative work rather than the catalog entry's feature,
 * or null. Checked in this order:
 * - its title, original title or an alias carries a derivative marker the catalog titles don't. A
 *   marker standing inside one of `seasonNames` (`mappedSeasonNames`), written whole, is the mapped
 *   season's own name; another beside it (「带你看《带你看中国》」, 「带你看中国 解说」) still counts (#621);
 * - most of its feature episodes' titles carry one (a plain collection title over 解说 entries);
 * - the other way round, a catalog title names an extra cut (「一年一度喜剧大赛·纯享版」) that
 *   neither the collection's titles nor most of its episode titles name, while most of its
 *   episodes are broadcast parts (第N期上, 第N期下): the show's regular broadcast, not the cut
 *   (#327). A collection of the cut itself (纯享 in its title, or entries that are single acts)
 *   passes. With `positions`, only the entries mapped count, as below: a plain-titled collection
 *   may file 纯享版 entries after its broadcasts;
 * - `catalogRuntimeSeconds` is known and its feature episodes' median duration is well under it.
 *   With `positions` (the 1-based collection positions a submission maps), only the entries
 *   at those positions count: a Youku variety collection files 「入坑必刷版」「会员版」 cuts between
 *   its full episodes, and their number says nothing about the episodes mapped (#290). Without
 *   positions (a non-linear mapping) but with `mappedEpisodes` (how many catalog episodes it
 *   covers, N), the N longest entries count: a variety collection files 「纯享版」「会员版」「星乐秀」
 *   「加更版」 shorts beside its full episodes under labels no list can keep up with, while a
 *   collection of cuts alone has no N full-length entries to offer, nor one whose catalog episodes
 *   are far shorter than the catalog's (#432). With neither, every feature episode counts.
 */
export function derivativeWorkSignal(
  catalogTitles: ReadonlyArray<string | null | undefined>,
  collection: Pick<CollectionInfo, "title" | "originalTitle" | "aliases" | "featureEpisodes">,
  catalogRuntimeSeconds: number | null = null,
  positions: ReadonlyArray<number> | null = null,
  mappedEpisodes: number | null = null,
  seasonNames: readonly string[] = [],
): DerivativeWorkSignal | null {
  const catalogMarkers = new Set(
    catalogTitles.flatMap((title) => (typeof title === "string" ? markersIn(title) : [])),
  );
  const ownNames = seasonNames.map(foldLabel).filter((name) => name.length > 0);
  const foreign = (text: string) => {
    const found = markersIn(text).filter((m) => !catalogMarkers.has(m));
    if (found.length === 0 || ownNames.length === 0) return found;
    const rest = ownNames.reduce((left, name) => left.replaceAll(name, "\n"), foldLabel(text));
    return found.filter((m) => rest.includes(foldLabel(m)));
  };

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

  const mapped = (positions ?? []).flatMap((position) => {
    const ep = collection.featureEpisodes[position - 1];
    return ep ? [ep] : [];
  });

  const extraCut = extraCutSignal(catalogTitles, collection, mapped);
  if (extraCut) return extraCut;

  // The mapped entries are the submission itself: one is enough to judge, as a single 速看版
  // mapped to a full episode is as wrong as twelve.
  const longest =
    mapped.length === 0 && mappedEpisodes !== null && mappedEpisodes > 0
      ? longestEntries(collection.featureEpisodes, mappedEpisodes)
      : null;
  const median =
    mapped.length > 0
      ? medianDurationSeconds(mapped, 1)
      : longest
        ? medianDurationSeconds(longest, Math.min(3, mappedEpisodes!))
        : medianDurationSeconds(collection.featureEpisodes);
  const scope =
    mapped.length > 0
      ? "median mapped episode"
      : longest
        ? `median of the ${longest.length} longest episodes`
        : "median episode";
  if (
    catalogRuntimeSeconds !== null &&
    catalogRuntimeSeconds >= MIN_CATALOG_RUNTIME_SECONDS &&
    median !== null &&
    median < catalogRuntimeSeconds * SHORT_DURATION_RATIO
  ) {
    return {
      code: "episode_duration_too_short",
      detail: `${scope} ${Math.round(median)}s against a catalog runtime of ${Math.round(catalogRuntimeSeconds)}s`,
    };
  }
  return null;
}

function extraCutMarkersIn(text: string): string[] {
  return EXTRA_CUT_MARKERS.filter((marker) => text.includes(marker));
}

/**
 * A regular broadcast collection mapped onto a catalog entry for an extra cut of the show (#327).
 * The entries judged are `mapped` (those at the positions a linear mapping names) when there are
 * any, as a plain-titled collection may file the cut after its broadcasts; otherwise every entry.
 */
function extraCutSignal(
  catalogTitles: ReadonlyArray<string | null | undefined>,
  collection: Pick<CollectionInfo, "title" | "originalTitle" | "aliases" | "featureEpisodes">,
  mapped: readonly FeatureEpisode[],
): DerivativeWorkSignal | null {
  const catalogTitle = catalogTitles.find(
    (title): title is string => typeof title === "string" && extraCutMarkersIn(title).length > 0,
  );
  if (catalogTitle === undefined) return null;
  const collectionTitles = [
    collection.title,
    collection.originalTitle ?? null,
    ...(collection.aliases ?? []),
  ];
  if (collectionTitles.some((t) => typeof t === "string" && extraCutMarkersIn(t).length > 0)) {
    return null;
  }
  const episodes = mapped.length > 0 ? mapped : collection.featureEpisodes;
  const scope = mapped.length > 0 ? "mapped episode titles" : "episode titles";
  const labels = (ep: FeatureEpisode) =>
    [ep.title, ep.longTitle].filter((l): l is string => typeof l === "string" && l.length > 0);
  const marked = episodes.filter((ep) => labels(ep).some((l) => extraCutMarkersIn(l).length > 0));
  const broadcast = episodes.filter((ep) => labels(ep).some(isBroadcastLabel));
  if (marked.length * 2 >= episodes.length || broadcast.length * 2 <= episodes.length) return null;
  return {
    code: "catalog_extra_cut",
    detail: `「${catalogTitle}」 has ${extraCutMarkersIn(catalogTitle).join("、")}; 「${collection.title}」 does not, and ${broadcast.length} of ${episodes.length} ${scope} are broadcast parts`,
  };
}

/** The `count` entries with the longest known durations (fewer when fewer are known). */
function longestEntries(episodes: readonly FeatureEpisode[], count: number): FeatureEpisode[] {
  return episodes
    .filter((ep) => typeof ep.durationSeconds === "number" && ep.durationSeconds > 0)
    .toSorted((a, b) => b.durationSeconds! - a.durationSeconds!)
    .slice(0, count);
}

/** Median of the known durations, or null when fewer than `minKnown` (three) are known. */
export function medianDurationSeconds(
  episodes: ReadonlyArray<{ durationSeconds?: number | null }>,
  minKnown = 3,
): number | null {
  const known = episodes
    .map((ep) => ep.durationSeconds)
    .filter((d): d is number => typeof d === "number" && d > 0)
    .toSorted((a, b) => a - b);
  if (known.length < Math.max(1, minKnown)) return null;
  const mid = Math.floor(known.length / 2);
  return known.length % 2 === 1 ? known[mid]! : (known[mid - 1]! + known[mid]!) / 2;
}

/** Below this share of the episodes listing a runtime, runtimes that disagree are not evidence. */
const SPARSE_RUNTIME_SHARE = 0.5;
/** Runtimes disagree when the longest is at least this many times the shortest. */
const RUNTIME_SPREAD_RATIO = 2;

type RuntimeListing = { episode: number; runtimeMinutes?: number | null };

/**
 * The runtimes a catalog season lists, in minutes; none when too few episodes list one to trust.
 * TMDB lists 4 for 超级飞侠 S2's 52 episodes, 60, 30, 30 and 60 minutes for a 13-minute cartoon
 * (#568): a few entries that also contradict each other say nothing about the season. The share is
 * taken of the episodes numbered up to the last with a runtime, so a season still airing, whose later
 * episodes have none yet, is judged on those already out.
 */
function usableRuntimes(season: readonly RuntimeListing[]): number[] {
  const listed = (ep: RuntimeListing) =>
    typeof ep.runtimeMinutes === "number" && ep.runtimeMinutes > 0;
  const withRuntime = season.filter(listed);
  const known = withRuntime.map((ep) => ep.runtimeMinutes!);
  const last = Math.max(...withRuntime.map((ep) => ep.episode));
  const through = season.filter((ep) => ep.episode <= last).length;
  const contradicting =
    known.length < through * SPARSE_RUNTIME_SHARE &&
    Math.max(...known) >= Math.min(...known) * RUNTIME_SPREAD_RATIO;
  return contradicting ? [] : known;
}

/**
 * Median runtime in seconds of the episodes that list one (TMDB `runtime`, minutes) in the given
 * catalog seasons, each a list of its episodes in any order and judged on its own (`usableRuntimes`).
 */
export function catalogRuntimeSeconds(
  seasons: ReadonlyArray<readonly RuntimeListing[]>,
): number | null {
  return medianDurationSeconds(
    seasons.flatMap(usableRuntimes).map((minutes) => ({ durationSeconds: minutes * 60 })),
  );
}

/**
 * The 1-based collection positions `segments` map (platform position = `targetEpisodeStart`, one
 * per catalog episode), or null when a segment is non-linear and so names no positions. An open
 * end runs to the season's end (the collection's end when the count is unknown or 0), at most to
 * the collection's end.
 */
export function mappedPositions(
  segments: ReadonlyArray<{
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean | null;
  }>,
  available: number,
  seasonEpisodeCount: (season: number) => number | null,
): number[] | null {
  if (segments.length === 0 || segments.some((s) => s.nonLinear)) return null;
  const positions = new Set<number>();
  for (const s of segments) {
    // A season count of 0 is not yet known (#314): the open end runs to the collection's end.
    const count = seasonEpisodeCount(s.season);
    const end = s.episodeEnd ?? (count !== null && count > 0 ? count : Number.POSITIVE_INFINITY);
    const last = Math.min(available, s.targetEpisodeStart + end - s.episodeStart);
    for (let position = s.targetEpisodeStart; position <= last; position++) {
      positions.add(position);
    }
  }
  return [...positions].toSorted((a, b) => a - b);
}

/**
 * How many catalog episodes `segments` cover, linear or not: an open end runs to the season's end.
 * Null when an open end's season count is unknown (or 0, not yet known: #314), or for no segments.
 */
export function mappedEpisodeCount(
  segments: ReadonlyArray<{ season: number; episodeStart: number; episodeEnd: number | null }>,
  seasonEpisodeCount: (season: number) => number | null,
): number | null {
  if (segments.length === 0) return null;
  let episodes = 0;
  for (const s of segments) {
    const count = seasonEpisodeCount(s.season);
    const end = s.episodeEnd ?? (count !== null && count > 0 ? count : null);
    if (end === null) return null;
    episodes += Math.max(0, end - s.episodeStart + 1);
  }
  return episodes > 0 ? episodes : null;
}
