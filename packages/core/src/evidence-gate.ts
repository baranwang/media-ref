import type {
  CatalogNamespace,
  MediaType,
  Namespace,
  NormalizedSegment,
  SeasonSnapshot,
  SegmentInput,
} from "@media-ref/client";
import type { CollectionInfo, FeatureEpisode } from "./adapters/types.ts";
import { isPlatformNamespace } from "@media-ref/client";
import { episodeInstallment, hasSplitInstallments } from "./adapters/variety.ts";
import { seasonCoverageConflict, subtitle, type SeasonEpisode } from "./season-coverage.ts";

export type EvidenceGateDecision = "pass" | "needs_review";

/** A film runs at least this long; a TV special or an episode usually does not. */
const FILM_MIN_DURATION_SECONDS = 40 * 60;
/**
 * How far an entry may run from the catalog's movie runtime and still be that film: TMDB lists
 * whole minutes, and platforms add or trim logos, credits and title cards. A clip, a trailer or a
 * 花絮 falls well outside this; a 20-minute 美术片 at 21 minutes does not (#260).
 */
const FILM_RUNTIME_TOLERANCE_RATIO = 0.15;
/**
 * The tolerance never drops below this, so a very short film is not held to seconds; nor is it over
 * half the runtime of a film under six minutes (《胆小鬼》, 4分31秒), which any clip would else match
 * (#623), but for the minute a whole-minute listing is rounded by.
 */
const FILM_RUNTIME_TOLERANCE_MIN_SECONDS = 3 * 60;
const FILM_RUNTIME_ROUNDING_SECONDS = 60;
/** How far a platform entry may run from the catalog episode it is mapped to and still be it. */
const EPISODE_RUNTIME_TOLERANCE_RATIO = 0.15;
/**
 * Labels of a TV edit, a recap, a special or a commentary (解说, 速看): still not the film, unless
 * the catalog's film goes by the same label (`namesAnotherCut`). Matched on simplified characters
 * (`foldCjkVariants`).
 */
const NOT_A_FILM_MARKER = /总集|特[别別]篇|tv\s*版|电视版|剧集版|解说|速看/giu;
/** A film split into parts runs over at most this many entries (上 / 中 / 下, (一) … (四)). */
const FILM_MAX_PARTS = 4;
const PART_HALVES: Readonly<Record<number, readonly string[]>> = {
  2: ["上", "下"],
  3: ["上", "中", "下"],
};
const CHINESE_PART_NUMERALS = "一二三四五六七八九十";
/** "…（上）", "大闹天宫 上", "63UP 下集", "上部": a half or third of the film. */
const PART_HALF_PATTERN = /(?:^|[\s（(【:：·_-])([上中下])(?:集|部|篇)?\s*(?:[)）】]|$)/u;
/** "（一）", "(二)": a numbered part. */
const PART_NUMERAL_PATTERN = /[（(]\s*([一二三四五六七八九十])\s*[)）]/u;
/** "1", "01", "第1集", "第1集：56岁采访实录": the entry's episode number. */
const PART_EPISODE_PATTERN = /^(?:0*([1-9]\d*)|第\s*0*([1-9]\d*)\s*集(?=$|[\s:：（(]))/u;
/** One film in several dub or language versions runs over at most this many entries. */
const FILM_MAX_VERSIONS = 3;
/** Versions of one film differ only by logos and title cards: at most this share of the longest. */
const FILM_VERSION_DURATION_SPREAD_RATIO = 0.03;
/**
 * Labels of a dub or language version (中日配音版, 全中文配音版, 普通话版, 原声): longer marks come
 * first, so 中日配音 is read as one mark rather than as 配音.
 */
const DUB_VERSION_MARKER =
  /中日配音|中文配音|日文配音|英文配音|粤语配音|粵語配音|普通话|普通話|国语|國語|粤语|粵語|台配|国配|國配|中配|日配|英配|原声|原聲|原音|原版|日语|日語|英语|英語|韩语|韓語|双语|雙語|中字|配音/gu;
/** "第2集", "第3话", "第1期": an entry that is an episode, not a version. */
const NOT_A_VERSION_MARKER = /第\s*[0-9一二三四五六七八九十]+\s*[集话話期部]/u;

/**
 * Whether an entry runs as long as the film: within the tolerance of the catalog's runtime when
 * the catalog lists one, otherwise at least the length of a film.
 */
function runsAsLongAsTheFilm(
  durationSeconds: number | null | undefined,
  catalogRuntimeMinutes: number | null | undefined,
): boolean {
  if (typeof durationSeconds !== "number" || durationSeconds <= 0) return false;
  if (typeof catalogRuntimeMinutes !== "number" || catalogRuntimeMinutes <= 0) {
    return durationSeconds >= FILM_MIN_DURATION_SECONDS;
  }
  const runtimeSeconds = catalogRuntimeMinutes * 60;
  const tolerance = Math.max(
    runtimeSeconds * FILM_RUNTIME_TOLERANCE_RATIO,
    Math.min(FILM_RUNTIME_TOLERANCE_MIN_SECONDS, runtimeSeconds / 2),
    FILM_RUNTIME_ROUNDING_SECONDS,
  );
  return Math.abs(durationSeconds - runtimeSeconds) <= tolerance;
}

/** The labels of each entry, in order, mark them as the film's successive parts. */
function arePartsOfOneFilm(episodes: readonly FeatureEpisode[]): boolean {
  const labelsOf = (ep: FeatureEpisode) =>
    [ep.title, ep.longTitle].flatMap((l) => (l && l.trim() ? [l.trim()] : []));
  const marks = (pattern: RegExp, read: (m: RegExpMatchArray) => string | number | undefined) =>
    episodes.map((ep) => {
      for (const label of labelsOf(ep)) {
        const match = label.match(pattern);
        const value = match ? read(match) : undefined;
        if (value !== undefined) return value;
      }
      return undefined;
    });
  const inOrder = (
    values: readonly (string | number | undefined)[],
    expected: readonly unknown[],
  ) => values.length === expected.length && values.every((v, i) => v === expected[i]);
  const ordinals = episodes.map((_, i) => i + 1);
  return (
    inOrder(
      marks(PART_HALF_PATTERN, (m) => m[1]),
      PART_HALVES[episodes.length] ?? [],
    ) ||
    inOrder(
      marks(PART_NUMERAL_PATTERN, (m) => CHINESE_PART_NUMERALS.indexOf(m[1]!) + 1),
      ordinals,
    ) ||
    inOrder(
      marks(PART_EPISODE_PATTERN, (m) => Number(m[1] ?? m[2])),
      ordinals,
    )
  );
}

/**
 * Whether the entries are one film in a few dub or language versions (中日配音版 / 全中文配音版,
 * 普通话版 / 原声版): each runs as long as the film on its own, all run within a few percent of one
 * another, and each is labelled with a different version (#316).
 */
function areVersionsOfOneFilm(
  episodes: readonly FeatureEpisode[],
  catalogRuntimeMinutes: number | null | undefined,
): boolean {
  if (episodes.length < 2 || episodes.length > FILM_MAX_VERSIONS) return false;
  const durations: number[] = [];
  for (const ep of episodes) {
    if (!runsAsLongAsTheFilm(ep.durationSeconds, catalogRuntimeMinutes)) return false;
    durations.push(ep.durationSeconds!);
  }
  const longest = Math.max(...durations);
  if (longest - Math.min(...durations) > longest * FILM_VERSION_DURATION_SPREAD_RATIO) return false;
  const versions = new Set<string>();
  for (const ep of episodes) {
    const labels = [ep.title, ep.longTitle].filter((l): l is string => !!l && !!l.trim());
    if (labels.some((label) => NOT_A_VERSION_MARKER.test(label) || PART_HALF_PATTERN.test(label))) {
      return false;
    }
    const marks = new Set(labels.flatMap((label) => label.match(DUB_VERSION_MARKER) ?? []));
    if (marks.size === 0) return false;
    versions.add([...marks].sort().join("+"));
  }
  return versions.size === episodes.length;
}

/** How often each NOT_A_FILM_MARKER stands in a label, whichever script it is written in. */
function notAFilmMarkers(label: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [mark] of foldCjkVariants(label.normalize("NFKC")).matchAll(NOT_A_FILM_MARKER)) {
    const key = mark.toLowerCase().replace(/\s+/gu, "").replace("別", "别");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Whether any label marks another cut or a derivative of the film (NOT_A_FILM_MARKER). A marker one
 * of the catalog's own names carries as often is part of the film's name, not such a mark: the TV
 * film 《逃避虽可耻但有用 新春特别篇》 is 「逃避虽可耻但有用 特别篇」 on 哔哩哔哩 (#574). Any other marker beside it
 * (「… 特别篇 解说」), or one more of the same, still is.
 */
function namesAnotherCut(
  catalog: Pick<CatalogEvidence, "title" | "originalTitle" | "aliases">,
  labels: readonly (string | null | undefined)[],
): boolean {
  const names = [catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])].flatMap((name) =>
    name ? [notAFilmMarkers(name)] : [],
  );
  return labels.some((label) => {
    const marks = label ? notAFilmMarkers(label) : new Map<string, number>();
    return (
      marks.size > 0 &&
      !names.some((own) => [...marks].every(([mark, count]) => count <= (own.get(mark) ?? 0)))
    );
  });
}

/** The one marker a platform may have added to say what form the work has, not which cut it is. */
const SPECIAL_MARKER = /特[别別]篇/gu;
/** How far an entry under a 特别篇 label may run from the catalog's runtime, a minute at least. */
const SPECIAL_RUNTIME_TOLERANCE_RATIO = 0.05;
/** What may not stand before the work's name in the page's title: an extra, a clip, an episode, another edit. */
const NOT_A_FRANCHISE_PREFIX =
  /\d|第[一二三四五六七八九十百]+[季部期集话話回章]|预告|花絮|片段|特辑|幕后|制作|彩蛋|集锦|精彩|番外|剧场版|电影版|真人版|trailer|teaser|preview|making/iu;

/**
 * Whether the platform itself files the collection's one entry under the catalog's own name and adds
 * 特别篇 to a longer label only to say what form it has (#663): TMDB movie:1659389 is 「ONE PIECE
 * HEROINES」, 23 minutes; iQIYI's page 「航海王ONE PIECE HEROINES」 holds one entry of 23:20, titled
 * 「ONE PIECE HEROINES」 and, in full, 「航海王特别篇ONE PIECE HEROINES」. Everything must hold:
 * - the collection holds one feature entry, in the catalog's year, that runs within
 *   SPECIAL_RUNTIME_TOLERANCE_RATIO (a minute at least) of the runtime the catalog lists;
 * - one of the entry's labels is exactly the catalog's original title or an alias. 「九色鹿 特别篇」
 *   alone is not enough: that may be a special of the film;
 * - any other label carries 特别篇 once and no other marker, and reads without it as the page's title
 *   or as such a name;
 * - the page's title is that name, at most after the franchise's (航海王), and neither it nor any
 *   other name of the page carries a marker.
 * The review agent still decides whether it is the same work.
 */
function isSpecialUnderCatalogName(
  catalog: Pick<CatalogEvidence, "originalTitle" | "aliases" | "year" | "runtimeMinutes">,
  collection: CollectionInfo,
): boolean {
  const [only, ...rest] = collection.featureEpisodes;
  if (!only || rest.length > 0 || collection.featureEpisodeCount !== 1) return false;
  if (collection.year === null || collection.year !== catalog.year) return false;
  const seconds = only.durationSeconds;
  const runtimeSeconds = (catalog.runtimeMinutes ?? 0) * 60;
  if (typeof seconds !== "number" || !(seconds > 0) || !(runtimeSeconds > 0)) return false;
  const tolerance = Math.max(
    FILM_RUNTIME_ROUNDING_SECONDS,
    runtimeSeconds * SPECIAL_RUNTIME_TOLERANCE_RATIO,
  );
  if (!(Math.abs(seconds - runtimeSeconds) <= tolerance)) return false;

  const pageNames = [collection.title, collection.originalTitle, ...(collection.aliases ?? [])];
  if (pageNames.some((name) => name && notAFilmMarkers(name).size > 0)) return false;
  const page = normalizeTitleForComparison(collection.title);
  // A name of digits or one letter says nothing: entries are titled 「1」 by their number.
  const names = [catalog.originalTitle, ...(catalog.aliases ?? [])]
    .map((name) => normalizeTitleForComparison(name ?? ""))
    .filter((name) => /\p{L}.*\p{L}/u.test(name));
  const labels = [only.title, only.longTitle].flatMap((label) => (label?.trim() ? [label] : []));
  return names.some(
    (name) =>
      page.endsWith(name) &&
      !NOT_A_FRANCHISE_PREFIX.test(page.slice(0, -name.length)) &&
      labels.some((label) => normalizeTitleForComparison(label) === name) &&
      labels.every((label) => {
        const own = normalizeTitleForComparison(label);
        if (own === name) return true;
        const marks = notAFilmMarkers(label);
        if (marks.size !== 1 || marks.get("特别篇") !== 1) return false;
        const bare = own.replace(SPECIAL_MARKER, "");
        return bare === name || bare === page;
      }),
  );
}

/**
 * Whether a collection is tv only because its platform files it under a genre channel (动漫, 纪录片,
 * 少儿, 国创), while its feature entries are the film, as a film in that channel is listed: a
 * single entry of the film's length, or the film split into a few parts (上 / 中 / 下, (一) (二),
 * episodes 1, 2, 3) that together run as long as the catalog runtime (#289), or the film in a few
 * dub or language versions that each run as long as it (#316). Its media type then
 * says nothing against a movie: the review agent decides, instead of no one. A series, a TV edit,
 * a recap, a commentary or a clip keeps the plain media_type_mismatch. So does a 特别篇, unless the
 * film's own names say so (#574) or the entry goes by the film's name as well (#663).
 */
function isFilmInGenreChannel(catalog: CatalogEvidence, collection: CollectionInfo): boolean {
  const catalogRuntimeMinutes = catalog.runtimeMinutes;
  if (collection.mediaType !== "tv" || collection.mediaTypeFromGenre !== true) return false;
  const episodes = collection.featureEpisodes;
  if (episodes.length === 0 || collection.featureEpisodeCount !== episodes.length) return false;
  if (
    namesAnotherCut(catalog, [
      collection.title,
      ...episodes.flatMap((ep) => [ep.title, ep.longTitle]),
    ]) &&
    !isSpecialUnderCatalogName(catalog, collection)
  ) {
    return false;
  }
  if (episodes.length === 1) {
    return runsAsLongAsTheFilm(episodes[0]!.durationSeconds, catalogRuntimeMinutes);
  }
  if (areVersionsOfOneFilm(episodes, catalogRuntimeMinutes)) return true;
  // Parts are held to the catalog runtime: without one, a short series would pass as well.
  if (episodes.length > FILM_MAX_PARTS) return false;
  if (typeof catalogRuntimeMinutes !== "number" || catalogRuntimeMinutes <= 0) return false;
  let total = 0;
  for (const ep of episodes) {
    if (typeof ep.durationSeconds !== "number" || ep.durationSeconds <= 0) return false;
    total += ep.durationSeconds;
  }
  return runsAsLongAsTheFilm(total, catalogRuntimeMinutes) && arePartsOfOneFilm(episodes);
}

/**
 * Labels of a work that is not one TV episode even when it runs as long as one: a theatrical film,
 * a film edit or a recap of the series. 特别篇 is not one: a TV special is the episode itself.
 */
const NOT_AN_EPISODE_MARKER = /剧场版|劇場版|电影版|電影版|映画版|总集|總集|\bthe\s+movie\b/iu;
/** Without a catalog episode runtime, a season this short is a one-night or two-night special. */
const SPECIAL_SEASON_MAX_EPISODES = 2;

/** 「第一集」, 「第1集」: the entry's own episode number. */
const EPISODE_NUMBER_LABEL = /第\s*(?:0*([1-9]\d*)|([一二三四五六七八九十]))\s*集/u;

/**
 * Whether a movie collection's entries say themselves which episodes of the catalog's work they
 * are, for a catalog that lists no episode runtimes to hold them to (豆瓣's 《神话继续》, three parts
 * of 24 to 32 minutes filed as films, #612): the collection's title carries the catalog's title or
 * an alias, it is of the mapped season's year, no label marks another cut, and the entry at each
 * mapped position is labelled 「第N集」 with exactly the episode it is mapped to. A film, its sequels
 * or a page of another year carries no such labels.
 */
function areLabelledEpisodes(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  season: number,
  episodeByPosition: ReadonlyMap<number, number>,
): boolean {
  const year = catalog.seasons.find((s) => s.season === season)?.airYear ?? catalog.year;
  if (season < 1 || year === null || collection.year !== year) return false;
  const title = normalizeTitleForComparison(collection.title);
  const names = [catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])];
  const named = names.some((name) => {
    const key = normalizeTitleForComparison(name ?? "");
    return key.length >= 2 && title.includes(key);
  });
  const episodes = collection.featureEpisodes;
  if (
    !named ||
    namesAnotherCut(catalog, [
      collection.title,
      collection.originalTitle,
      ...episodes.flatMap((ep) => [ep.title, ep.longTitle]),
    ])
  ) {
    return false;
  }
  return [...episodeByPosition].every(([position, episode]) => {
    const ep = episodes[position - 1]!;
    const numbers = [ep.title, ep.longTitle].flatMap((label) => {
      const mark = label?.match(EPISODE_NUMBER_LABEL);
      return mark ? [mark[1] ? Number(mark[1]) : CHINESE_PART_NUMERALS.indexOf(mark[2]!) + 1] : [];
    });
    return numbers.length > 0 && numbers.every((n) => n === episode);
  });
}

/**
 * Whether a movie collection is one episode of the tv catalog that the platform files as a film:
 * a single-episode work or one night of a two-night special (#270). It holds one feature entry, the
 * submission maps that entry to one catalog episode, and the entry runs within 15% of that
 * episode's runtime; when the catalog lists no runtime, the season has at most two episodes, or the
 * entry is shorter than a film and labelled as that episode (`areLabelledEpisodes`, #612). Its
 * media type then says nothing against the episode: the review agent decides. A film, a film edit
 * or a recap of a series, or a movie mapped over a whole season keeps the plain media_type_mismatch.
 */
function isEpisodeFiledAsFilm(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  segments: readonly NormalizedSegment[],
): boolean {
  if (catalog.mediaType !== "tv" || collection.mediaType !== "movie") return false;
  const [only, ...rest] = collection.featureEpisodes;
  if (!only || rest.length > 0 || collection.featureEpisodeCount !== 1) return false;
  const duration = only.durationSeconds;
  if (typeof duration !== "number" || duration <= 0) return false;
  if (
    [collection.title, collection.originalTitle, only.title, only.longTitle].some(
      (label) => label && NOT_AN_EPISODE_MARKER.test(label),
    )
  ) {
    return false;
  }

  const [segment, ...others] = segments;
  if (!segment || others.length > 0 || segment.nonLinear || segment.targetEpisodeStart !== 1) {
    return false;
  }
  const seasonCount =
    catalog.seasons.find((s) => s.season === segment.season)?.episodeCount ??
    (catalog.seasons.length === 0 ? catalog.episodeCount : null) ??
    null;
  // One catalog episode: an explicit one-episode range, or an open range from the season's last.
  const oneEpisode =
    segment.episodeEnd === segment.episodeStart ||
    (segment.episodeEnd === null && seasonCount !== null && segment.episodeStart === seasonCount);
  if (!oneEpisode) return false;

  const runtimeMinutes = catalog.seasonEpisodes?.[segment.season]?.find(
    (ep) => ep.episode === segment.episodeStart,
  )?.runtimeMinutes;
  if (typeof runtimeMinutes === "number" && runtimeMinutes > 0) {
    const runtimeSeconds = runtimeMinutes * 60;
    return Math.abs(duration - runtimeSeconds) <= runtimeSeconds * EPISODE_RUNTIME_TOLERANCE_RATIO;
  }
  if (seasonCount === null || seasonCount <= 0) return false;
  return (
    seasonCount <= SPECIAL_SEASON_MAX_EPISODES ||
    (segment.episodeStart <= seasonCount &&
      duration < FILM_MIN_DURATION_SECONDS &&
      areLabelledEpisodes(
        catalog,
        collection,
        segment.season,
        new Map([[1, segment.episodeStart]]),
      ))
  );
}

/**
 * The languages a version label names, one name for each however it is written (普通话, 国语, 中配).
 * 中字 and 双语 describe subtitles or a mix, and a bare 配音 names no language.
 */
const VERSION_LANGUAGES: readonly (readonly [string, RegExp])[] = [
  ["original", /原声|原音|原版/u],
  ["mandarin", /普通话|国语|中文配音|国配|中配|中日配音/u],
  ["taiwanese dub", /台配/u],
  ["cantonese", /[粤粵]语/u],
  ["japanese", /日语|日文配音|日配|中日配音/u],
  ["english", /英语|英文配音|英配/u],
  ["korean", /[韩韓]语/u],
];

/** The languages an entry's labels name, joined; null when they name none. */
function versionLanguage(episode: FeatureEpisode): string | null {
  const label = foldCjkVariants(`${episode.title ?? ""} ${episode.longTitle ?? ""}`);
  const named = VERSION_LANGUAGES.flatMap(([language, pattern]) =>
    pattern.test(label) ? [language] : [],
  );
  return named.length > 0 ? named.join("+") : null;
}

const DUB_VERSION_LABEL = new RegExp(`(?:${DUB_VERSION_MARKER.source})\\s*版?`, "gu");

/** An entry's labels without their language marks: 「沙丘之子（上）(原声版)」 → 「沙丘之子上」. */
function labelsWithoutLanguage(episode: FeatureEpisode): string {
  return [episode.title, episode.longTitle]
    .map((label) => normalizeTitleForComparison((label ?? "").replace(DUB_VERSION_LABEL, " ")))
    .join("|");
}

/**
 * Whether the entries are one miniseries of `parts` parts in two or three languages, one whole
 * version after the other (《沙丘之子》 on 腾讯视频: 上 / 中 / 下 in 原声版, then the same three in 普通话版)
 * (#575). Every entry names its version's language, one per version and a different one in each;
 * each version's labels number its parts in order; and apart from the language, the entries at one
 * part carry the same labels and run within FILM_VERSION_DURATION_SPREAD_RATIO of one another.
 * Sequels, or two series on one page, differ in those labels or lengths.
 */
function areLanguageVersions(episodes: readonly FeatureEpisode[], parts: number): boolean {
  const count = episodes.length / parts;
  if (parts < 2 || !Number.isInteger(count) || count < 2 || count > FILM_MAX_VERSIONS) return false;
  const versions = Array.from({ length: count }, (_, i) =>
    episodes.slice(i * parts, (i + 1) * parts),
  );
  const languages = versions.map((version) => {
    const named = new Set(version.map(versionLanguage));
    return named.size === 1 ? [...named][0]! : null;
  });
  if (languages.includes(null) || new Set(languages).size !== count) return false;
  if (!versions.every(arePartsOfOneFilm)) return false;
  return versions[0]!.every((_, part) => {
    const entries = versions.map((version) => version[part]!);
    const durations = entries.map((ep) => ep.durationSeconds ?? 0);
    const longest = Math.max(...durations);
    const shortest = Math.min(...durations);
    return (
      new Set(entries.map(labelsWithoutLanguage)).size === 1 &&
      shortest > 0 &&
      longest - shortest <= longest * FILM_VERSION_DURATION_SPREAD_RATIO
    );
  });
}

/** A miniseries a platform files as films runs over at most this many entries (上 / 中 / 下, Teil 1–3). */
const MINISERIES_MAX_PARTS = 6;

/**
 * Whether the segments map one of the collection's language versions and nothing else: one linear
 * segment from a season's first episode to its last, starting where a version does.
 */
function mapsOneLanguageVersion(
  catalog: CatalogEvidence,
  episodes: readonly FeatureEpisode[],
  segments: readonly NormalizedSegment[],
  parts: number,
): boolean {
  const [segment, ...others] = segments;
  if (!segment || others.length > 0 || segment.season < 1 || segment.episodeStart !== 1) {
    return false;
  }
  const count = catalog.seasons.find((s) => s.season === segment.season)?.episodeCount;
  return (
    count === parts &&
    (segment.targetEpisodeStart - 1) % parts === 0 &&
    areLanguageVersions(episodes, parts)
  );
}

/**
 * Whether a movie collection is a short tv miniseries the platform files as films, one feature
 * entry per catalog episode (《我们的父辈》: TMDB 3 episodes, 优酷 / 哔哩哔哩 3 films of about 90
 * minutes) (#304). It holds 2 to 6 feature entries; the submission's linear segments map each of
 * them to exactly one catalog episode, and every episode they map to one of them; and each entry
 * runs within 15% of the runtime the catalog lists for its episode. The collection may instead hold
 * the whole miniseries in a few languages (`areLanguageVersions`), of which the submission maps
 * exactly one, in order, over a whole season: the other versions' entries stay unmapped (#575). When
 * the catalog lists no runtime for any mapped episode, the entries must instead be one whole season,
 * each labelled with its episode's number (`areLabelledEpisodes`, #612). A
 * single entry is media_type_single_episode's. A theatrical film or its sequels, a film edit or a recap of a
 * series, a count that differs from the mapped episodes, runtimes for only some of them or an entry
 * out of tolerance keeps the plain media_type_mismatch.
 */
function isMiniseriesFiledAsFilms(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  segments: readonly NormalizedSegment[],
): boolean {
  if (catalog.mediaType !== "tv" || collection.mediaType !== "movie") return false;
  const episodes = collection.featureEpisodes;
  if (
    episodes.length < 2 ||
    episodes.length > MINISERIES_MAX_PARTS * FILM_MAX_VERSIONS ||
    collection.featureEpisodeCount !== episodes.length
  ) {
    return false;
  }
  if (
    [
      collection.title,
      collection.originalTitle,
      ...episodes.flatMap((ep) => [ep.title, ep.longTitle]),
    ].some((label) => label && NOT_AN_EPISODE_MARKER.test(label))
  ) {
    return false;
  }
  if (segments.length === 0 || segments.some((s) => s.nonLinear)) return false;

  // The runtime in seconds of the catalog episode each 1-based platform position is mapped to.
  const runtimeByPosition = new Map<number, number | null>();
  const episodeByPosition = new Map<number, number>();
  const mappedEpisodes = new Set<string>();
  for (const segment of segments) {
    const end =
      segment.episodeEnd ??
      catalog.seasons.find((s) => s.season === segment.season)?.episodeCount ??
      (catalog.seasons.length === 0 ? catalog.episodeCount : null) ??
      null;
    if (end === null || end < segment.episodeStart) return false;
    if (end - segment.episodeStart + 1 > MINISERIES_MAX_PARTS) return false;
    for (let episode = segment.episodeStart; episode <= end; episode++) {
      const position = segment.targetEpisodeStart + episode - segment.episodeStart;
      const key = `${segment.season}:${episode}`;
      if (position < 1 || position > episodes.length) return false;
      if (runtimeByPosition.has(position) || mappedEpisodes.has(key)) return false;
      const runtimeMinutes = catalog.seasonEpisodes?.[segment.season]?.find(
        (ep) => ep.episode === episode,
      )?.runtimeMinutes;
      const listed = typeof runtimeMinutes === "number" && runtimeMinutes > 0;
      runtimeByPosition.set(position, listed ? runtimeMinutes * 60 : null);
      episodeByPosition.set(position, episode);
      mappedEpisodes.add(key);
    }
  }
  const parts = runtimeByPosition.size;
  if ([...runtimeByPosition.values()].every((runtime) => runtime === null)) {
    const season = segments[0]!.season;
    return (
      parts === episodes.length &&
      segments.every((s) => s.season === season) &&
      catalog.seasons.find((s) => s.season === season)?.episodeCount === parts &&
      areLabelledEpisodes(catalog, collection, season, episodeByPosition)
    );
  }
  if (parts > MINISERIES_MAX_PARTS) return false;
  if (parts !== episodes.length && !mapsOneLanguageVersion(catalog, episodes, segments, parts)) {
    return false;
  }
  return [...runtimeByPosition].every(([position, runtimeSeconds]) => {
    const ep = episodes[position - 1]!;
    const duration = ep.durationSeconds;
    return (
      runtimeSeconds !== null &&
      typeof duration === "number" &&
      duration > 0 &&
      Math.abs(duration - runtimeSeconds) <= runtimeSeconds * EPISODE_RUNTIME_TOLERANCE_RATIO
    );
  });
}

/**
 * Whether a tv collection is the catalog's film (a TV film) that the platform files in its plain
 * TV-series channel, not a genre channel (《罪恶之家》 An Inspector Calls 2015: 哔哩哔哩 电视剧, one
 * entry of 86 minutes against TMDB's 88) (#304). It holds one feature entry that runs within the
 * tolerance of the runtime the catalog lists, and no label of a TV edit, a recap, a special or a
 * commentary that the film's own names do not carry (#574). Without a catalog runtime, or with more
 * entries, it keeps the plain media_type_mismatch: a series of the same name, or a TV series against its film, is not the film.
 */
function isFilmInSeriesChannel(catalog: CatalogEvidence, collection: CollectionInfo): boolean {
  const catalogRuntimeMinutes = catalog.runtimeMinutes;
  if (collection.mediaType !== "tv" || collection.mediaTypeFromGenre === true) return false;
  const [only, ...rest] = collection.featureEpisodes;
  if (!only || rest.length > 0 || collection.featureEpisodeCount !== 1) return false;
  if (typeof catalogRuntimeMinutes !== "number" || catalogRuntimeMinutes <= 0) return false;
  if (
    namesAnotherCut(catalog, [
      collection.title,
      collection.originalTitle,
      only.title,
      only.longTitle,
    ])
  ) {
    return false;
  }
  return runsAsLongAsTheFilm(only.durationSeconds, catalogRuntimeMinutes);
}

/** A one-night stage event a catalog lists as one work: 「2026年北京卫视春节联欢晚会」, 「…演唱会」. */
const STAGE_EVENT_NAME = /晚会|春晚|演唱会|音乐会/u;
/** "北京春晚(上)", "上： 肖战…": a part of the event, its own title after the mark. */
const EVENT_PART_PATTERN = /(?:^|[\s（(【])([上中下])(?:集|部|篇)?\s*(?:[)）】:：]|$)/u;
/** Extras a platform lists after the event: cuts of its acts, interviews, footage. */
const EVENT_EXTRA_MARKER = /纯享|群访|采访|花絮|特辑|彩排|幕后/u;

/**
 * Whether a tv collection is the one-night stage event the catalog lists as a movie, cut into parts
 * in the platform's variety channel (《2026年北京卫视春节联欢晚会》, TMDB 252 minutes: 爱奇艺 上 / 中 /
 * 下 of 252 together, 优酷 上 / 下 of 270) (#613). Both names say it is such an event; the page is of
 * the catalog's year and names no other; its first two or three entries are 上 / 下 or 上 / 中 / 下,
 * all of one air date, and together run within the tolerance of the catalog runtime. Whatever
 * follows them must be labelled an extra (纯享, 群访 …). Another year's event, a show over several
 * broadcasts, extras alone, or a page or catalog without the lengths keeps the plain
 * media_type_mismatch; which broadcaster's event it is, the title conflict leaves to the review.
 */
function isStageEventInVarietyChannel(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
): boolean {
  const runtimeMinutes = catalog.runtimeMinutes;
  if (collection.mediaType !== "tv" || collection.mediaTypeFromGenre === true) return false;
  if (typeof runtimeMinutes !== "number" || runtimeMinutes <= 0) return false;
  if (catalog.year === null || collection.year !== catalog.year) return false;
  const entries = collection.featureEpisodes;
  if (collection.featureEpisodeCount !== entries.length) return false;
  const fold = (label: string | null | undefined) =>
    foldCjkVariants((label ?? "").normalize("NFKC"));
  const pageNames = [collection.title, collection.originalTitle, ...(collection.aliases ?? [])].map(
    fold,
  );
  const catalogNames = [catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])].map(fold);
  if (
    !pageNames.some((name) => STAGE_EVENT_NAME.test(name)) ||
    !catalogNames.some((name) => STAGE_EVENT_NAME.test(name))
  ) {
    return false;
  }
  const years = pageNames.flatMap((name) => name.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/gu) ?? []);
  if (years.some((year) => Number(year) !== catalog.year)) return false;

  const labels = entries.map((ep) => [ep.title, ep.longTitle].map(fold));
  const marks = labels.map(
    (own) => own.map((label) => label.match(EVENT_PART_PATTERN)?.[1]).find(Boolean) ?? null,
  );
  const isExtra = labels.map((own) => own.some((label) => EVENT_EXTRA_MARKER.test(label)));
  const firstOther = marks.findIndex((mark, i) => mark === null || isExtra[i]);
  const parts = entries.slice(0, firstOther === -1 ? entries.length : firstOther);
  const expected = PART_HALVES[parts.length];
  if (!expected || !expected.every((mark, i) => marks[i] === mark)) return false;
  if (!isExtra.slice(parts.length).every(Boolean)) return false;
  if (
    namesAnotherCut(catalog, [
      collection.title,
      collection.originalTitle,
      ...parts.flatMap((ep) => [ep.title, ep.longTitle]),
    ])
  ) {
    return false;
  }
  const airDate = parts[0]!.airDate;
  if (!airDate || parts.some((ep) => ep.airDate !== airDate)) return false;
  let total = 0;
  for (const { durationSeconds } of parts) {
    if (typeof durationSeconds !== "number" || durationSeconds <= 0) return false;
    total += durationSeconds;
  }
  return runsAsLongAsTheFilm(total, runtimeMinutes);
}

export interface CatalogEvidence {
  namespace: CatalogNamespace;
  canonicalId: string;
  mediaType: MediaType;
  title: string;
  originalTitle?: string | null;
  aliases?: readonly string[];
  year: number | null;
  seasons: readonly SeasonSnapshot[];
  /**
   * The seasons' own names by number, as TMDB lists them (第 10 季, 带你看中国): a derivative-work marker
   * in a mapped season's name is no sign of one (`mappedSeasonNames`, #621).
   */
  seasonNames?: Readonly<Record<number, string>>;
  /**
   * Seasons that the media's own baseline (Douban, Bangumi) is proven to number as this TMDB catalog
   * does (`alignedCatalogSeasons`, #573), set by the jobs that read the media: a segment counted in
   * that baseline on one of them may be checked against the catalog's episodes. Without it, segments
   * in another baseline are not.
   */
  alignedSeasons?: { baseline: Namespace; seasons: readonly number[] };
  /** Fetched catalog episodes used to verify the last broadcast and part-season ranges. */
  seasonEpisodes?: Readonly<Record<number, readonly SeasonEpisode[]>>;
  /**
   * Air year per episode, by season then episode number. Fetched only for seasons a submitted
   * segment starts partway through; segment year checks fall back to the season premiere year.
   */
  episodeAirYears?: Readonly<Record<number, Readonly<Record<number, number | null>>>>;
  /**
   * Seasons that had not premiered when the check ran (set by the job that knows the time): an
   * open-ended segment of one may map a collection with no episodes yet.
   */
  unairedSeasons?: readonly number[];
  /**
   * When the season episodes were checked (ISO 8601), set by the job that knows the time. A season
   * finished by then may leave out the placeholder episodes TMDB lists at its end (#345); without
   * it they count.
   */
  checkedAt?: string;
  /**
   * Seasons whose baseline catalog lists no episodes (Douban, Bangumi), as the review agent was
   * told (episodesUnavailable): their finale is verified from the collection's installments.
   */
  seasonsWithoutEpisodeList?: readonly number[];
  /**
   * Seasons the review agent fetched with get_catalog_season before concluding. A whole season's
   * finale there may also be verified from the collection's installments against the season's
   * count, when the catalog's episode titles do not name them (第一回 …, a closing 特辑) (#269).
   */
  reviewedSeasons?: readonly number[];
  /**
   * Seasons the review agent fetched whole with get_catalog_season, whose catalog count and episode
   * list are both empty (百家讲坛 tmdb:tv:103389 season 20 「2020」: #495): the catalog names no
   * finale, so a whole-season non-linear mapping has none to verify.
   */
  seasonsListingNoEpisodes?: readonly number[];
  /**
   * Seasons whose finale the review agent says it verified, giving a reason for
   * `season_finale_unverified` after reading a web page in the session. Counts only where the
   * catalog's list stops at the season's first broadcast or first few and so cannot tell (音浪合伙人
   * tmdb:tv:106675 S1, 1 episode of 11: #555; the short drama 昨夜灯暖
   * tmdb:tv:345727 S1, 1 of 64: #580, 聊斋之花烬 tmdb:tv:334773 S1, 1 of 20: #662; 这！就是灌篮 tmdb:tv:112441 S6, 5 of 10: #593). Never set outside a review, so the gate keeps
   * reporting the conflict.
   */
  finaleReviewedSeasons?: readonly number[];
  /** Optional explicit episode count for single-season catalogs (e.g., Douban/Bangumi) or movies. */
  episodeCount?: number | null;
  /**
   * A movie's runtime in minutes as the catalog lists it (TMDB `runtime`, 豆瓣 `durations`, Bangumi
   * 片长), when it does (#328). A fraction where the catalog gives seconds (「4分31秒」, #623).
   */
  runtimeMinutes?: number | null;
  /**
   * External IDs fetched from the catalog during evidence check (e.g., tmdb, imdb, tvdb, trakt).
   * NEVER populated from submission input.
   */
  externalIds: Partial<Record<Namespace, string>>;
}

export interface SharedIdMatch {
  namespace: Namespace;
  value: string;
}

export interface SharedIdConflict {
  namespace: Namespace;
  catalogValue: string;
  collectionValue: string;
}

export type Step1ConflictCode =
  | "shared_id_conflict"
  | "media_type_missing"
  | "media_type_mismatch"
  | "media_type_genre_channel"
  | "media_type_single_episode"
  | "media_type_platform_category"
  | "year_missing"
  | "year_mismatch"
  | "title_missing"
  | "title_mismatch"
  | "episode_count_missing"
  | "episode_count_mismatch";

export type Step2ConflictCode =
  | "non_original_default_variant"
  | "segment_season_not_found"
  | "segment_year_missing"
  | "segment_year_mismatch"
  | "segment_episode_count_missing"
  | "segment_season_episode_count_missing"
  | "segment_episode_out_of_range"
  | "segment_episode_count_mismatch"
  | "partial_segment_spans_full_season"
  | "partial_segment_outside_prefix"
  | "season_finale_unverified"
  | "target_episode_start_mismatch"
  | "segment_split_installment_unverified"
  | "segment_split_installment_entries";

export interface EvaluateEvidenceGateStep1Options {
  segments?: readonly NormalizedSegment[];
}

export type Step1FieldCheckStatus = "matched" | "mismatch" | "missing" | "skipped";

/** Gate conflicts the review agent may never approve over (ADR 0003 §1). */
export const NON_OVERRIDABLE_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "shared_id_conflict",
  "media_type_mismatch",
  "segment_episode_out_of_range",
  "segment_season_not_found",
]);

export interface EvidenceGateConflict {
  step: 1 | 2;
  code: string;
  field?: string;
  message: string;
  catalogValue?: unknown;
  collectionValue?: unknown;
}

export interface EvidenceGateStep1Result {
  decision: EvidenceGateDecision;
  matchedBy: "shared_id" | "four_fields" | null;
  matchedSharedIds: readonly SharedIdMatch[];
  conflictingSharedIds: readonly SharedIdConflict[];
  fieldChecks: {
    mediaType: Step1FieldCheckStatus;
    year: Step1FieldCheckStatus;
    title: Step1FieldCheckStatus;
    episodeCount: Step1FieldCheckStatus;
  };
  conflicts: readonly EvidenceGateConflict[];
  reasons: readonly string[];
}

export interface EvidenceGateStep2Context {
  catalog: CatalogEvidence;
  collection: CollectionInfo;
  segments: readonly NormalizedSegment[];
  setDefaultVariant?: boolean;
  variantDescription?: string | null;
  step1: EvidenceGateStep1Result;
}

export interface EvidenceGateStep2Result {
  decision: EvidenceGateDecision;
  skipped?: boolean;
  conflicts: readonly EvidenceGateConflict[];
  reasons: readonly string[];
}

export type EvidenceGateStep2Evaluator = (
  context: EvidenceGateStep2Context,
) => EvidenceGateStep2Result;

export interface EvaluateEvidenceGateInput {
  catalog: CatalogEvidence;
  collection: CollectionInfo;
  segments?: readonly NormalizedSegment[];
  setDefaultVariant?: boolean;
  variantDescription?: string | null;
  evaluateStep2?: EvidenceGateStep2Evaluator;
}

export interface EvidenceGateResult {
  decision: EvidenceGateDecision;
  step1: EvidenceGateStep1Result;
  step2: EvidenceGateStep2Result | null;
  conflicts: readonly EvidenceGateConflict[];
  reasons: readonly string[];
}

/**
 * Curated Traditional Chinese & Japanese Shinjitai -> Simplified Chinese character folding map
 * for deterministic title comparison without external dictionary dependencies.
 */
const CJK_VARIANT_FOLD_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["呪", "咒"],
  ["術", "术"],
  ["迴", "回"],
  ["廻", "回"],
  ["戰", "战"],
  ["戦", "战"],
  ["體", "体"],
  ["進", "进"],
  ["擊", "击"],
  ["滅", "灭"],
  ["蓮", "莲"],
  ["國", "国"],
  ["語", "语"],
  ["動", "动"],
  ["畫", "画"],
  ["劇", "剧"],
  ["場", "场"],
  ["傳", "传"],
  ["記", "记"],
  ["紀", "纪"],
  ["錄", "录"],
  ["愛", "爱"],
  ["戀", "恋"],
  ["夢", "梦"],
  ["風", "风"],
  ["雲", "云"],
  ["龍", "龙"],
  ["劍", "剑"],
  ["殺", "杀"],
  ["獵", "猎"],
  ["師", "师"],
  ["學", "学"],
  ["園", "园"],
  ["館", "馆"],
  ["書", "书"],
  ["時", "时"],
  ["間", "间"],
  ["開", "开"],
  ["關", "关"],
  ["門", "门"],
  ["長", "长"],
  ["無", "无"],
  ["與", "与"],
  ["為", "为"],
  ["這", "这"],
  ["個", "个"],
  ["們", "们"],
  ["來", "来"],
  ["發", "发"],
  ["現", "现"],
  ["實", "实"],
  ["點", "点"],
  ["對", "对"],
  ["從", "从"],
  ["後", "后"],
  ["裡", "里"],
  ["裏", "里"],
  ["機", "机"],
  ["電", "电"],
  ["車", "车"],
  ["馬", "马"],
  ["鳥", "鸟"],
  ["魚", "鱼"],
  ["銀", "银"],
  ["鐵", "铁"],
  ["鋼", "钢"],
  ["鍊", "炼"],
  ["鏈", "链"],
  ["鋸", "锯"],
  ["賊", "贼"],
  ["紅", "红"],
  ["藍", "蓝"],
  ["綠", "绿"],
  ["黃", "黄"],
  ["雙", "双"],
  ["萬", "万"],
  ["億", "亿"],
  ["號", "号"],
  ["歲", "岁"],
  ["極", "极"],
  ["樂", "乐"],
  ["聲", "声"],
  ["聽", "听"],
  ["見", "见"],
  ["親", "亲"],
  ["觀", "观"],
  ["視", "视"],
  ["覺", "觉"],
  ["說", "说"],
  ["話", "话"],
  ["詞", "词"],
  ["詩", "诗"],
  ["試", "试"],
  ["誠", "诚"],
  ["請", "请"],
  ["讀", "读"],
  ["變", "变"],
  ["讓", "让"],
  ["頭", "头"],
  ["題", "题"],
  ["顏", "颜"],
  ["飛", "飞"],
  ["飯", "饭"],
  ["飲", "饮"],
  ["飾", "饰"],
  ["餘", "余"],
  ["驅", "驱"],
  ["驚", "惊"],
  ["驗", "验"],
  ["靈", "灵"],
  ["異", "异"],
  ["聖", "圣"],
  ["俠", "侠"],
  ["偵", "侦"],
  ["華", "华"],
  ["麗", "丽"],
  ["爾", "尔"],
  ["亞", "亚"],
  ["歐", "欧"],
  ["漢", "汉"],
  ["澤", "泽"],
  ["滿", "满"],
  ["溫", "温"],
  ["灣", "湾"],
  ["遊", "游"],
  ["運", "运"],
  ["過", "过"],
  ["還", "还"],
  ["邊", "边"],
  ["達", "达"],
  ["選", "选"],
  ["遺", "遗"],
  ["遠", "远"],
  ["適", "适"],
  ["鄰", "邻"],
  ["醫", "医"],
  ["陽", "阳"],
  ["陰", "阴"],
  ["陸", "陆"],
  ["際", "际"],
  ["隱", "隐"],
  ["難", "难"],
  ["離", "离"],
  ["響", "响"],
  ["頁", "页"],
  ["須", "须"],
  ["領", "领"],
  ["類", "类"],
  ["顧", "顾"],
  ["顯", "显"],
  ["養", "养"],
  ["鮮", "鲜"],
  ["鳴", "鸣"],
  ["齊", "齐"],
  ["齒", "齿"],
  ["櫻", "樱"],
  ["島", "岛"],
  ["廣", "广"],
  ["慶", "庆"],
  ["應", "应"],
  ["懷", "怀"],
  ["戲", "戏"],
  ["戶", "户"],
  ["擁", "拥"],
  ["斷", "断"],
  ["會", "会"],
  ["東", "东"],
  ["業", "业"],
  ["樣", "样"],
  ["權", "权"],
  ["歡", "欢"],
  ["歸", "归"],
  ["氣", "气"],
  ["決", "决"],
  ["沒", "没"],
  ["潔", "洁"],
  ["熱", "热"],
  ["燈", "灯"],
  ["獨", "独"],
  ["獸", "兽"],
  ["環", "环"],
  ["產", "产"],
  ["當", "当"],
  ["監", "监"],
  ["盤", "盘"],
  ["眾", "众"],
  ["睜", "睁"],
  ["稱", "称"],
  ["種", "种"],
  ["積", "积"],
  ["窮", "穷"],
  ["競", "竞"],
  ["筆", "笔"],
  ["節", "节"],
  ["範", "范"],
  ["約", "约"],
  ["級", "级"],
  ["純", "纯"],
  ["紙", "纸"],
  ["紛", "纷"],
  ["細", "细"],
  ["終", "终"],
  ["組", "组"],
  ["結", "结"],
  ["絕", "绝"],
  ["絡", "络"],
  ["給", "给"],
  ["統", "统"],
  ["絲", "丝"],
  ["經", "经"],
  ["綜", "综"],
  ["維", "维"],
  ["網", "网"],
  ["緊", "紧"],
  ["線", "线"],
  ["練", "练"],
  ["編", "编"],
  ["緣", "缘"],
  ["總", "总"],
  ["績", "绩"],
  ["織", "织"],
  ["繞", "绕"],
  ["繪", "绘"],
  ["繼", "继"],
  ["續", "续"],
  ["羅", "罗"],
  ["義", "义"],
  ["習", "习"],
  ["聞", "闻"],
  ["聯", "联"],
  ["聰", "聪"],
  ["職", "职"],
  ["肅", "肃"],
  ["勝", "胜"],
  ["脈", "脉"],
  ["脫", "脱"],
  ["臉", "脸"],
  ["臨", "临"],
  ["臺", "台"],
  ["興", "兴"],
  ["舉", "举"],
  ["舊", "旧"],
  ["艦", "舰"],
  ["艙", "舱"],
  ["艱", "艰"],
  ["藝", "艺"],
  ["莊", "庄"],
  ["葉", "叶"],
  ["蓋", "盖"],
  ["蒼", "苍"],
  ["蘇", "苏"],
  ["蘋", "苹"],
  ["蘭", "兰"],
  ["處", "处"],
  ["虛", "虚"],
  ["蟲", "虫"],
  ["衛", "卫"],
  ["裝", "装"],
  ["補", "补"],
  ["複", "复"],
  ["襲", "袭"],
  ["規", "规"],
  ["覽", "览"],
  ["觸", "触"],
  ["計", "计"],
  ["訂", "订"],
  ["認", "认"],
  ["討", "讨"],
  ["訓", "训"],
  ["議", "议"],
  ["訊", "讯"],
  ["講", "讲"],
  ["許", "许"],
  ["論", "论"],
  ["設", "设"],
  ["訪", "访"],
  ["證", "证"],
  ["評", "评"],
  ["識", "识"],
  ["訴", "诉"],
  ["診", "诊"],
  ["譯", "译"],
  ["誕", "诞"],
  ["該", "该"],
  ["詳", "详"],
  ["誤", "误"],
  ["諸", "诸"],
  ["諾", "诺"],
  ["課", "课"],
  ["誰", "谁"],
  ["調", "调"],
  ["談", "谈"],
  ["謀", "谋"],
  ["謊", "谎"],
  ["謎", "谜"],
  ["謝", "谢"],
  ["謹", "谨"],
  ["譚", "谭"],
  ["譜", "谱"],
  ["護", "护"],
  ["貝", "贝"],
  ["貞", "贞"],
  ["負", "负"],
  ["財", "财"],
  ["貢", "贡"],
  ["貧", "贫"],
  ["貨", "货"],
  ["貫", "贯"],
  ["責", "责"],
  ["貴", "贵"],
  ["買", "买"],
  ["費", "费"],
  ["貼", "贴"],
  ["貿", "贸"],
  ["賀", "贺"],
  ["資", "资"],
  ["賦", "赋"],
  ["質", "质"],
  ["賭", "赌"],
  ["賴", "赖"],
  ["賺", "赚"],
  ["賽", "赛"],
  ["贈", "赠"],
  ["贊", "赞"],
  ["贏", "赢"],
  ["趙", "赵"],
  ["趕", "赶"],
  ["趨", "趋"],
  ["躍", "跃"],
  ["軌", "轨"],
  ["軍", "军"],
  ["軒", "轩"],
  ["軟", "软"],
  ["較", "较"],
  ["載", "载"],
  ["輔", "辅"],
  ["輕", "轻"],
  ["輛", "辆"],
  ["輝", "辉"],
  ["輩", "辈"],
  ["輪", "轮"],
  ["輯", "辑"],
  ["輸", "输"],
  ["轉", "转"],
  ["轟", "轰"],
  ["辦", "办"],
  ["辭", "辞"],
  ["辯", "辩"],
  ["農", "农"],
  ["違", "违"],
  ["連", "连"],
  ["遲", "迟"],
  ["遙", "遥"],
  ["遜", "逊"],
  ["遞", "递"],
  ["邁", "迈"],
  ["邏", "逻"],
  ["鄧", "邓"],
  ["鄭", "郑"],
  ["釋", "释"],
  ["針", "针"],
  ["釣", "钓"],
  ["銅", "铜"],
  ["銘", "铭"],
  ["銳", "锐"],
  ["銷", "销"],
  ["鋒", "锋"],
  ["錯", "错"],
  ["錢", "钱"],
  ["錦", "锦"],
  ["鍵", "键"],
  ["鍾", "钟"],
  ["鎮", "镇"],
  ["鏡", "镜"],
  ["鑑", "鉴"],
  ["閃", "闪"],
  ["閉", "闭"],
  ["閏", "闰"],
  ["閑", "闲"],
  ["閣", "阁"],
  ["閱", "阅"],
  ["闊", "阔"],
  ["闖", "闯"],
  ["陣", "阵"],
  ["陳", "陈"],
  ["隊", "队"],
  ["階", "阶"],
  ["隨", "随"],
  ["險", "险"],
  ["隻", "只"],
  ["雜", "杂"],
  ["雞", "鸡"],
  ["霧", "雾"],
  ["靜", "静"],
  ["頂", "顶"],
  ["項", "项"],
  ["順", "顺"],
  ["頑", "顽"],
  ["頓", "顿"],
  ["預", "预"],
  ["頒", "颁"],
  ["頗", "颇"],
  ["頻", "频"],
  ["額", "额"],
  ["願", "愿"],
  ["飽", "饱"],
  ["餅", "饼"],
  ["馳", "驰"],
  ["駐", "驻"],
  ["駕", "驾"],
  ["駿", "骏"],
  ["騎", "骑"],
  ["騙", "骗"],
  ["騷", "骚"],
  ["驟", "骤"],
  ["魯", "鲁"],
  ["鯨", "鲸"],
  ["鳳", "凤"],
  ["鴨", "鸭"],
  ["鴻", "鸿"],
  ["鵝", "鹅"],
  ["鶴", "鹤"],
  ["鷹", "鹰"],
  ["黨", "党"],
  ["齋", "斋"],
  ["齡", "龄"],
  ["龜", "龟"],
];

const CJK_VARIANT_FOLD_MAP = new Map<string, string>(CJK_VARIANT_FOLD_PAIRS);

function foldCjkVariants(value: string): string {
  let out = "";
  for (const ch of value) {
    out += CJK_VARIANT_FOLD_MAP.get(ch) ?? ch;
  }
  return out;
}

const TRAILING_BRACKET_QUALIFIER =
  /\s*(?:\([^)]{1,24}\)|\[[^\]]{1,24}\]|（[^）]{1,24}）|【[^】]{1,24}】)\s*$/u;

const TRAILING_SEASON_QUALIFIER =
  /\s*(?:第[0-9一二三四五六七八九十百]+[季部期篇]|最[终終]季|season\s*\d+|part\s*\d+|s\d{1,2})\s*$/iu;

/** A trailing year is a qualifier only when it is the item's own year: 「银翼杀手2049」 is a title. */
function trailingYearPattern(year: number | null): RegExp | null {
  return year === null ? null : new RegExp(`\\s*(?<!\\d)${year}\\s*$`, "u");
}

export function stripTrailingQualifiers(raw: string, year: number | null): string {
  const trailingYear = trailingYearPattern(year);
  let current = raw.trim();
  for (let i = 0; i < 4; i += 1) {
    const withoutBracket = current.replace(TRAILING_BRACKET_QUALIFIER, "").trim();
    if (withoutBracket !== current && withoutBracket.length >= 2) {
      current = withoutBracket;
      continue;
    }
    let withoutSeason = current.replace(TRAILING_SEASON_QUALIFIER, "").trim();
    if (withoutSeason === current && trailingYear) {
      withoutSeason = current.replace(trailingYear, "").trim();
    }
    if (withoutSeason !== current && withoutSeason.length >= 2) {
      current = withoutSeason;
      continue;
    }
    break;
  }
  return current;
}

export function normalizeTitleForComparison(raw: string): string {
  const nfkc = raw.normalize("NFKC").toLowerCase();
  const folded = foldCjkVariants(nfkc);
  return folded.replace(/[\p{P}\p{S}\s]+/gu, "");
}

export function collectNormalizedTitleCandidates(
  primary: string | null | undefined,
  original: string | null | undefined,
  aliases: readonly string[] | undefined,
  year: number | null,
): Set<string> {
  const result = new Set<string>();
  const rawList: string[] = [];
  if (primary && primary.trim().length > 0) {
    rawList.push(primary);
  }
  if (original && original.trim().length > 0) {
    rawList.push(original);
  }
  if (aliases) {
    for (const alias of aliases) {
      if (alias && alias.trim().length > 0) {
        rawList.push(alias);
      }
    }
  }

  for (const raw of rawList) {
    const normalized = normalizeTitleForComparison(raw);
    if (normalized.length > 0) {
      result.add(normalized);
    }

    const stripped = stripTrailingQualifiers(raw, year);
    if (stripped !== raw) {
      const normalizedStripped = normalizeTitleForComparison(stripped);
      if (normalizedStripped.length >= 2) {
        result.add(normalizedStripped);
      }
    }
  }

  return result;
}

function normalizeIdValue(value: string): string {
  return value.trim().toLowerCase();
}

function collectCatalogFetchedIds(catalog: CatalogEvidence): Map<Namespace, string> {
  const ids = new Map<Namespace, string>();
  if (catalog.canonicalId.trim().length > 0) {
    ids.set(catalog.namespace, catalog.canonicalId.trim());
  }
  for (const [ns, rawVal] of Object.entries(catalog.externalIds)) {
    if (typeof rawVal === "string" && rawVal.trim().length > 0) {
      ids.set(ns as Namespace, rawVal.trim());
    }
  }
  return ids;
}

function collectCollectionFetchedIds(
  collection: CollectionInfo,
  catalogNamespace: CatalogNamespace,
): Map<Namespace, string> {
  const ids = new Map<Namespace, string>();
  if (collection.namespace !== catalogNamespace && collection.canonicalId.trim().length > 0) {
    ids.set(collection.namespace, collection.canonicalId.trim());
  }
  if (collection.externalIds) {
    for (const [ns, rawVal] of Object.entries(collection.externalIds)) {
      if (typeof rawVal === "string" && rawVal.trim().length > 0) {
        ids.set(ns as Namespace, rawVal.trim());
      }
    }
  }
  return ids;
}

/** Air year of the segment's first episode, else the season premiere year. */
export function segmentStartYear(
  catalog: CatalogEvidence,
  segment: Pick<NormalizedSegment, "season" | "episodeStart">,
): number | null {
  const airDate = catalog.seasonEpisodes?.[segment.season]?.find(
    (e) => e.episode === segment.episodeStart,
  )?.airDate;
  const year =
    (airDate ? Number(airDate.slice(0, 4)) : null) ??
    catalog.episodeAirYears?.[segment.season]?.[segment.episodeStart] ??
    catalog.seasons.find((s) => s.season === segment.season)?.airYear ??
    null;
  return year !== null && Number.isInteger(year) ? year : null;
}

function collectCatalogCandidateYears(
  catalog: CatalogEvidence,
  segments?: readonly NormalizedSegment[],
): Set<number> {
  const years = new Set<number>();
  if (catalog.year !== null && Number.isInteger(catalog.year)) {
    years.add(catalog.year);
  }
  for (const segment of segments ?? []) {
    const year = segmentStartYear(catalog, segment);
    if (year !== null) {
      years.add(year);
    }
  }
  const includeSpecials = Boolean(segments?.some((s) => s.season === 0));
  if (catalog.mediaType === "tv") {
    for (const season of catalog.seasons) {
      if (
        (season.season >= 1 || (includeSpecials && season.season === 0)) &&
        season.airYear !== null &&
        Number.isInteger(season.airYear)
      ) {
        years.add(season.airYear);
      }
    }
  }
  return years;
}

function collectCatalogCandidateEpisodeCounts(catalog: CatalogEvidence): Set<number> {
  const counts = new Set<number>();

  if (catalog.mediaType === "movie") {
    const expected =
      catalog.episodeCount !== undefined && catalog.episodeCount !== null
        ? catalog.episodeCount
        : 1;
    if (Number.isInteger(expected) && expected > 0) {
      counts.add(expected);
    }
    return counts;
  }

  if (
    catalog.episodeCount !== undefined &&
    catalog.episodeCount !== null &&
    Number.isInteger(catalog.episodeCount) &&
    catalog.episodeCount > 0
  ) {
    counts.add(catalog.episodeCount);
  }

  const regularSeasons = catalog.seasons
    .filter((s) => s.season >= 1 && Number.isInteger(s.episodeCount) && s.episodeCount > 0)
    .toSorted((a, b) => a.season - b.season);

  for (let i = 0; i < regularSeasons.length; i += 1) {
    let runningSum = 0;
    for (let j = i; j < regularSeasons.length; j += 1) {
      runningSum += regularSeasons[j]!.episodeCount;
      counts.add(runningSum);
    }
  }

  return counts;
}

export function evaluateEvidenceGateStep1(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  options?: EvaluateEvidenceGateStep1Options,
): EvidenceGateStep1Result {
  const catalogIds = collectCatalogFetchedIds(catalog);
  const collectionIds = collectCollectionFetchedIds(collection, catalog.namespace);

  const matchedSharedIds: SharedIdMatch[] = [];
  const conflictingSharedIds: SharedIdConflict[] = [];

  for (const [namespace, catalogVal] of catalogIds.entries()) {
    const collectionVal = collectionIds.get(namespace);
    if (collectionVal === undefined) {
      continue;
    }

    if (normalizeIdValue(catalogVal) === normalizeIdValue(collectionVal)) {
      matchedSharedIds.push({ namespace, value: catalogVal });
    } else {
      conflictingSharedIds.push({
        namespace,
        catalogValue: catalogVal,
        collectionValue: collectionVal,
      });
    }
  }

  if (conflictingSharedIds.length > 0) {
    const conflicts: EvidenceGateConflict[] = conflictingSharedIds.map((conflict) => ({
      step: 1,
      code: "shared_id_conflict",
      field: `externalIds.${conflict.namespace}`,
      message: `Shared external ID conflict for ${conflict.namespace}: catalog=${conflict.catalogValue}, collection=${conflict.collectionValue}`,
      catalogValue: conflict.catalogValue,
      collectionValue: conflict.collectionValue,
    }));

    return {
      decision: "needs_review",
      matchedBy: null,
      matchedSharedIds,
      conflictingSharedIds,
      fieldChecks: {
        mediaType: "skipped",
        year: "skipped",
        title: "skipped",
        episodeCount: "skipped",
      },
      conflicts,
      reasons: conflicts.map((c) => c.message),
    };
  }

  if (matchedSharedIds.length > 0) {
    return {
      decision: "pass",
      matchedBy: "shared_id",
      matchedSharedIds,
      conflictingSharedIds: [],
      fieldChecks: {
        mediaType: "skipped",
        year: "skipped",
        title: "skipped",
        episodeCount: "skipped",
      },
      conflicts: [],
      reasons: [],
    };
  }

  // No shared IDs fetched on both sides: every checked field must match (episode count only without segments).
  const conflicts: EvidenceGateConflict[] = [];

  // 1. mediaType
  let mediaTypeStatus: Step1FieldCheckStatus;
  const segments = options?.segments ?? [];
  if (collection.mediaType === null) {
    mediaTypeStatus = "missing";
    conflicts.push({
      step: 1,
      code: "media_type_missing",
      field: "mediaType",
      message: `Collection ${collection.namespace}:${collection.canonicalId} is missing mediaType`,
      catalogValue: catalog.mediaType,
      collectionValue: null,
    });
  } else if (collection.mediaType !== catalog.mediaType) {
    mediaTypeStatus = "mismatch";
    const values = { catalogValue: catalog.mediaType, collectionValue: collection.mediaType };
    if (catalog.mediaType === "movie" && isFilmInGenreChannel(catalog, collection)) {
      conflicts.push({
        step: 1,
        code: "media_type_genre_channel",
        field: "mediaType",
        message: `Media type unverified: catalog=movie; ${collection.namespace}:${collection.canonicalId} is tv only by its genre channel and holds the film's length in one entry, in its parts or in each of a few dub versions. Check it is the whole film, not a series, a TV edit or a recap, and that each version is this film rather than a sequel. If a label says 特别篇, check it is this work and not another special of the franchise.`,
        ...values,
      });
    } else if (isEpisodeFiledAsFilm(catalog, collection, segments)) {
      conflicts.push({
        step: 1,
        code: "media_type_single_episode",
        field: "mediaType",
        message: `Media type unverified: catalog=tv; ${collection.namespace}:${collection.canonicalId} is a movie of one entry, mapped to one catalog episode it runs as long as or is labelled as. Check it is that episode (a single-episode work or one night of a special), not a theatrical film, a film edit or a recap.`,
        ...values,
      });
    } else if (isMiniseriesFiledAsFilms(catalog, collection, segments)) {
      conflicts.push({
        step: 1,
        code: "media_type_platform_category",
        field: "mediaType",
        message: `Media type unverified: catalog=tv; ${collection.namespace}:${collection.canonicalId} is a movie of ${collection.featureEpisodes.length} entries, each mapped to one catalog episode it runs as long as (or, where the catalog lists no runtimes, is labelled as), or the whole miniseries in several labelled languages with one of them mapped. Check it is the miniseries filed as films, one entry per episode, not a theatrical film, its sequels, a film edit or a recap, and that the mapped entries are in the submitted variant's language.`,
        ...values,
      });
    } else if (catalog.mediaType === "movie" && isFilmInSeriesChannel(catalog, collection)) {
      conflicts.push({
        step: 1,
        code: "media_type_platform_category",
        field: "mediaType",
        message: `Media type unverified: catalog=movie; ${collection.namespace}:${collection.canonicalId} is tv in a series channel and holds one entry of the film's runtime. Check it is the film (a TV film), not a series, a TV edit or a recap.`,
        ...values,
      });
    } else if (catalog.mediaType === "movie" && isStageEventInVarietyChannel(catalog, collection)) {
      conflicts.push({
        step: 1,
        code: "media_type_platform_category",
        field: "mediaType",
        message: `Media type unverified: catalog=movie; ${collection.namespace}:${collection.canonicalId} is tv in a variety channel and holds a one-night stage event in parts that together run the catalog's runtime, any other entries labelled as extras. Check it is this event: the same broadcaster or performer and the same year, whole, not a selection of its acts.`,
        ...values,
      });
    } else {
      conflicts.push({
        step: 1,
        code: "media_type_mismatch",
        field: "mediaType",
        message: `Media type mismatch: catalog=${catalog.mediaType}, collection=${collection.mediaType}`,
        ...values,
      });
    }
  } else {
    mediaTypeStatus = "matched";
  }

  // 2. year
  let yearStatus: Step1FieldCheckStatus;
  const catalogYears = collectCatalogCandidateYears(catalog, segments);
  if (collection.year === null || catalogYears.size === 0) {
    yearStatus = "missing";
    conflicts.push({
      step: 1,
      code: "year_missing",
      field: "year",
      message: `Missing release year for comparison: catalogYears=[${[...catalogYears].join(",")}], collectionYear=${collection.year}`,
      catalogValue: [...catalogYears],
      collectionValue: collection.year,
    });
  } else if (!catalogYears.has(collection.year)) {
    yearStatus = "mismatch";
    conflicts.push({
      step: 1,
      code: "year_mismatch",
      field: "year",
      message: `Year mismatch: catalogYears=[${[...catalogYears].join(",")}], collectionYear=${collection.year}`,
      catalogValue: [...catalogYears],
      collectionValue: collection.year,
    });
  } else {
    yearStatus = "matched";
  }

  // 3. title
  let titleStatus: Step1FieldCheckStatus;
  const catalogTitles = collectNormalizedTitleCandidates(
    catalog.title,
    catalog.originalTitle,
    catalog.aliases,
    catalog.year,
  );
  const collectionTitles = collectNormalizedTitleCandidates(
    collection.title,
    collection.originalTitle,
    collection.aliases,
    collection.year,
  );

  if (catalogTitles.size === 0 || collectionTitles.size === 0) {
    titleStatus = "missing";
    conflicts.push({
      step: 1,
      code: "title_missing",
      field: "title",
      message: "Missing title on catalog or collection",
      catalogValue: catalog.title,
      collectionValue: collection.title,
    });
  } else {
    let matchedTitle = false;
    for (const candidate of collectionTitles) {
      if (catalogTitles.has(candidate)) {
        matchedTitle = true;
        break;
      }
    }
    // 「爱情公寓4」 for season 4: the catalog title plus the one submitted season's number. 第N季 is
    // already stripped as a qualifier. A catalog title ending in a digit is skipped: 「X 2」+3 ≠ 「X 23」.
    const seasons = new Set(segments.map((s) => s.season));
    const [season] = seasons;
    if (!matchedTitle && seasons.size === 1 && season !== undefined && season >= 2) {
      matchedTitle = [...catalogTitles].some(
        (title) => !/\d$/u.test(title) && collectionTitles.has(`${title}${season}`),
      );
    }
    if (matchedTitle) {
      titleStatus = "matched";
    } else {
      titleStatus = "mismatch";
      conflicts.push({
        step: 1,
        code: "title_mismatch",
        field: "title",
        message: `Title mismatch: catalog="${catalog.title}", collection="${collection.title}"`,
        catalogValue: catalog.title,
        collectionValue: collection.title,
      });
    }
  }

  // 4. episodeCount. With segments it is a parameter of the mapping (how far it reaches), which
  // Step 2 checks against the segments; it says nothing about which title the collection is.
  let episodeCountStatus: Step1FieldCheckStatus;
  if (catalog.mediaType === "tv" && segments.length > 0) {
    episodeCountStatus = "skipped";
  } else {
    const catalogEpisodeCounts = collectCatalogCandidateEpisodeCounts(catalog);
    if (
      collection.featureEpisodeCount === null ||
      !Number.isInteger(collection.featureEpisodeCount) ||
      collection.featureEpisodeCount <= 0 ||
      catalogEpisodeCounts.size === 0
    ) {
      episodeCountStatus = "missing";
      conflicts.push({
        step: 1,
        code: "episode_count_missing",
        field: "episodeCount",
        message: `Missing episode count for comparison: catalogCounts=[${[...catalogEpisodeCounts].join(",")}], collectionCount=${collection.featureEpisodeCount}`,
        catalogValue: [...catalogEpisodeCounts],
        collectionValue: collection.featureEpisodeCount,
      });
    } else if (!catalogEpisodeCounts.has(collection.featureEpisodeCount)) {
      episodeCountStatus = "mismatch";
      conflicts.push({
        step: 1,
        code: "episode_count_mismatch",
        field: "episodeCount",
        message: `Episode count mismatch: catalogCounts=[${[...catalogEpisodeCounts].join(",")}], collectionCount=${collection.featureEpisodeCount}`,
        catalogValue: [...catalogEpisodeCounts],
        collectionValue: collection.featureEpisodeCount,
      });
    } else {
      episodeCountStatus = "matched";
    }
  }

  const allMatched = conflicts.length === 0;
  return {
    decision: allMatched ? "pass" : "needs_review",
    matchedBy: allMatched ? "four_fields" : null,
    matchedSharedIds: [],
    conflictingSharedIds: [],
    fieldChecks: {
      mediaType: mediaTypeStatus,
      year: yearStatus,
      title: titleStatus,
      episodeCount: episodeCountStatus,
    },
    conflicts,
    reasons: conflicts.map((c) => c.message),
  };
}

const EXPLICIT_DUB_VARIANT_PATTERN =
  /(?:中配|国配|台配|粤配|港配|英配|日配|韩配|法配|德配|俄配|西配|配音|译制|吹替|\bdub(?:bed|bing)?\b|\bvoice[\s-]?over\b)/iu;

const NON_ORIGINAL_CUT_VARIANT_PATTERN =
  /(?:导演剪辑|导剪|删减|精编|解说|重剪|速看|\bdirector'?s?\s+cut\b|\bextended\s+cut\b|\babridged\b|\bcommentary\b|\brecut\b)/iu;

const EXPLICIT_ORIGINAL_VARIANT_PATTERN = /(?:原声|原版|原音|\boriginal\b)/iu;

const LANGUAGE_DUB_HINT_PATTERN =
  /(?:粤语|国语|普通话|台语|闽南语|中文版|华语版|\bcantonese\b|\bmandarin\b)/iu;

const VARIANT_EXTRA_FOLD_MAP = new Map<string, string>([
  ["粵", "粤"],
  ["導", "导"],
  ["刪", "删"],
  ["減", "减"],
  ["閩", "闽"],
  ["韓", "韩"],
  ["製", "制"],
]);

function normalizeVariantDescriptionForCheck(raw: string): string {
  const nfkc = raw.normalize("NFKC").toLowerCase();
  const baseFolded = foldCjkVariants(nfkc);
  let out = "";
  for (const ch of baseFolded) {
    out += VARIANT_EXTRA_FOLD_MAP.get(ch) ?? ch;
  }
  return out.trim();
}

/** The language a dub marker names, for the markers whose language a title's script can show. */
const DUB_MARKER_LANGUAGE = new Map<string, "ja" | "ko">([
  ["日配", "ja"],
  ["韩配", "ko"],
]);

/**
 * The work's original language as its original title's script shows it: kana is Japanese, hangul
 * Korean. Null when the script does not tell (kanji alone, Latin) or there is no original title.
 */
function originalTitleLanguage(originalTitle: string | null | undefined): "ja" | "ko" | null {
  if (!originalTitle) return null;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(originalTitle)) return "ja";
  if (/\p{Script=Hangul}/u.test(originalTitle)) return "ko";
  return null;
}

/**
 * The dub or recut marker in a collection's title ("中文配音", "精编版"), or null; a marker the
 * work's own title or aliases carry (我是配音演员) names the work, not a version of it, and a dub
 * marker in the work's original language (日配 on ちいかわ) names the original audio (#480).
 */
function nonOriginalTitleMarker(title: string, catalog: CatalogEvidence): string | null {
  const normalized = normalizeVariantDescriptionForCheck(title);
  const markers = [
    ...normalized.matchAll(new RegExp(EXPLICIT_DUB_VARIANT_PATTERN.source, "giu")),
    ...normalized.matchAll(new RegExp(NON_ORIGINAL_CUT_VARIANT_PATTERN.source, "giu")),
  ].map((m) => m[0]);
  const workTitles = [catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])];
  const original = originalTitleLanguage(catalog.originalTitle);
  return (
    markers.find(
      (marker) =>
        !(original !== null && DUB_MARKER_LANGUAGE.get(marker) === original) &&
        !workTitles.some((t) => t && normalizeVariantDescriptionForCheck(t).includes(marker)),
    ) ?? null
  );
}

export function isNonOriginalVariantDescription(description: string | null | undefined): boolean {
  if (!description) {
    return false;
  }
  const normalized = normalizeVariantDescriptionForCheck(description);
  if (normalized.length === 0) {
    return false;
  }

  if (EXPLICIT_DUB_VARIANT_PATTERN.test(normalized)) {
    return true;
  }
  if (NON_ORIGINAL_CUT_VARIANT_PATTERN.test(normalized)) {
    return true;
  }
  if (EXPLICIT_ORIGINAL_VARIANT_PATTERN.test(normalized)) {
    return false;
  }
  return LANGUAGE_DUB_HINT_PATTERN.test(normalized);
}

function checkSegmentEpisodeBounds(
  seg: NormalizedSegment,
  seasonSnapshot: SeasonSnapshot,
  conflicts: EvidenceGateConflict[],
): boolean {
  if (seg.episodeStart > seasonSnapshot.episodeCount) {
    conflicts.push({
      step: 2,
      code: "segment_episode_out_of_range",
      field: "segments.episodeStart",
      message: `Segment episodeStart (${seg.episodeStart}) exceeds season ${seg.season} episodeCount (${seasonSnapshot.episodeCount})`,
      catalogValue: seasonSnapshot.episodeCount,
      collectionValue: seg.episodeStart,
    });
    return false;
  }
  if (seg.episodeEnd !== null && seg.episodeEnd > seasonSnapshot.episodeCount) {
    conflicts.push({
      step: 2,
      code: "segment_episode_out_of_range",
      field: "segments.episodeEnd",
      message: `Segment episodeEnd (${seg.episodeEnd}) exceeds season ${seg.season} episodeCount (${seasonSnapshot.episodeCount})`,
      catalogValue: seasonSnapshot.episodeCount,
      collectionValue: seg.episodeEnd,
    });
    return false;
  }
  return true;
}

/** A platform entry that is not a catalog episode: 特别篇, 番外, 中章, an MV, 「10.5」 between 10 and 11. */
const EXTRA_ENTRY_PATTERN =
  /特别篇|特別篇|番外|中章|终章|終章|先导|先導|加更|总集篇|總集篇|花絮|彩蛋|预告|特辑|纯享|(?<![a-z])(?:sp|mv|pv|ova|oad)(?![a-z])|^\d+\.5$/iu;

/** Catalog episode numbers a label names: 「001」, 「第1集」, 「EP01 …」, 「01-02」 (two in one entry). */
function labelEpisodes(label: string, collectionTitle: string): [number, number] | null {
  let text = label.normalize("NFKC").trim();
  const title = collectionTitle.normalize("NFKC").trim();
  if (title && text.startsWith(title)) text = text.slice(title.length).trim();
  const match = text.match(
    /^(?:第\s*)?(?:e(?:p(?:isode)?)?\s*)?(\d{1,4})(?:\s*[-~～—]\s*(\d{1,4}))?\s*[集话話回]?(?=$|[\s:：])/iu,
  );
  if (!match) return null;
  const first = Number(match[1]);
  const last = Number(match[2] ?? match[1]);
  return first <= last ? [first, last] : null;
}

function entryLabels(entry: FeatureEpisode): string[] {
  return [entry.title, entry.longTitle].filter((l): l is string => Boolean(l?.trim()));
}

/**
 * Extras between feature episodes (灵笼's 中章, an 特别篇) take platform positions no segment maps, so
 * the positions skip and the collection holds more entries than the mapped episodes. That is
 * verified, not assumed, when each segment's first and last entries name its catalog episodes (by
 * number or title) and every unmapped entry names an extra, is a short clip, or comes after the
 * season's last episode under a later number while the catalog has a next season (银魂's list
 * running on into season 2).
 */
function unmappedPositionsAreExtras(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  segments: readonly NormalizedSegment[],
  seasonMap: ReadonlyMap<number, SeasonSnapshot>,
): boolean {
  const entries = collection.featureEpisodes;
  if (
    !isPlatformNamespace(collection.namespace) ||
    entries.length !== collection.featureEpisodeCount
  )
    return false;
  const names = (entry: FeatureEpisode | undefined, seg: NormalizedSegment, episode: number) => {
    if (!entry) return false;
    const labels = entryLabels(entry);
    if (
      labels.some((l) => {
        const range = labelEpisodes(l, collection.title);
        return range !== null && range[0] <= episode && episode <= range[1];
      })
    )
      return true;
    if (seg.baseline !== catalog.namespace) return false;
    const catalogEpisodes = catalog.seasonEpisodes?.[seg.season] ?? [];
    const name = subtitle(
      catalogEpisodes.find((ep) => ep.episode === episode)?.title ?? "",
      collection.title,
    );
    return (
      name !== null &&
      catalogEpisodes.filter((ep) => subtitle(ep.title ?? "", collection.title) === name).length ===
        1 &&
      labels.some((l) => subtitle(l, collection.title) === name)
    );
  };

  const mapped = new Set<number>();
  let previous: { season: number; episode: number; position: number; count: number } | null = null;
  for (const seg of segments) {
    const count = seasonMap.get(seg.season)?.episodeCount ?? 0;
    if (!Number.isInteger(count) || count <= 0) return false;
    const end =
      seg.episodeEnd ?? Math.min(count, seg.episodeStart + entries.length - seg.targetEpisodeStart);
    const endPosition = seg.targetEpisodeStart + end - seg.episodeStart;
    if (
      end < seg.episodeStart ||
      endPosition > entries.length ||
      (previous !== null &&
        (seg.targetEpisodeStart <= previous.position ||
          (seg.season === previous.season && seg.episodeStart <= previous.episode)))
    )
      return false;
    if (
      !names(entries[seg.targetEpisodeStart - 1], seg, seg.episodeStart) ||
      !names(entries[endPosition - 1], seg, end)
    )
      return false;
    for (let p = seg.targetEpisodeStart; p <= endPosition; p += 1) mapped.add(p);
    previous = { season: seg.season, episode: end, position: endPosition, count };
  }
  const last = previous;
  if (last === null) return false;

  const durations = entries
    .filter((e, i) => mapped.has(i + 1) && (e.durationSeconds ?? 0) > 0)
    .map((e) => e.durationSeconds!)
    .toSorted((a, b) => a - b);
  const median = durations[Math.floor(durations.length / 2)];
  return entries.every((entry, i) => {
    if (mapped.has(i + 1)) return true;
    const labels = entryLabels(entry);
    const duration = entry.durationSeconds ?? 0;
    return (
      labels.some((l) => EXTRA_ENTRY_PATTERN.test(l.normalize("NFKC").trim())) ||
      (median !== undefined && duration > 0 && duration < median / 2) ||
      (i + 1 > last.position &&
        last.episode === last.count &&
        seasonMap.has(last.season + 1) &&
        labels.some((l) => (labelEpisodes(l, collection.title)?.[0] ?? 0) > last.count))
    );
  });
}

function mappedInstallments(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  allSegments: readonly SegmentInput[],
) {
  const segments = allSegments.filter((s) => !s.nonLinear);
  const seasonMap = new Map(catalog.seasons.map((s) => [s.season, s]));
  const byPosition = new Map(collection.featureEpisodes.map((ep) => [ep.index, ep]));
  type Mapped = { entry: FeatureEpisode; season: number; episode: number; baseline: Namespace };
  // Keyed by season too: a merged collection whose numbering restarts each season repeats 第1期.
  const installments = new Map<string, { number: number; group: Mapped[] }>();
  const mappedPerSeason = new Map<number, Set<number>>();
  for (const seg of segments) {
    const count = seasonMap.get(seg.season)?.episodeCount ?? 0;
    if (!Number.isInteger(count) || count <= 0) continue;
    const end = Math.min(seg.episodeEnd ?? count, count);
    const start = seg.episodeStart ?? 1;
    for (let episode = start; episode <= end; episode += 1) {
      const entry = byPosition.get((seg.targetEpisodeStart ?? 1) + episode - start);
      if (!entry) break;
      if (seg.baseline === catalog.namespace) {
        const mapped = mappedPerSeason.get(seg.season) ?? new Set<number>();
        mapped.add(episode);
        mappedPerSeason.set(seg.season, mapped);
      }
      const number = episodeInstallment(entry)?.number;
      if (number === undefined) continue;
      const key = `${seg.baseline}:${seg.season}:${number}`;
      const bucket = installments.get(key) ?? { number, group: [] };
      bucket.group.push({ entry, season: seg.season, episode, baseline: seg.baseline });
      installments.set(key, bucket);
    }
  }
  const splits = [...installments.values()].filter(({ group }) => group.length >= 2);
  return { splits, mappedPerSeason, seasonMap };
}

/** Whether a season counted in `baseline` is the catalog's season of that number. */
function countedAsCatalog(
  catalog: CatalogEvidence,
  { baseline, season }: { baseline: Namespace; season: number },
): boolean {
  const aligned = catalog.alignedSeasons;
  return (
    baseline === catalog.namespace ||
    (aligned?.baseline === baseline && aligned.seasons.includes(season))
  );
}

export function mappedSplitSeasons(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  segments: readonly SegmentInput[],
): Set<number> {
  if (
    !isPlatformNamespace(collection.namespace) ||
    !hasSplitInstallments(collection.featureEpisodes)
  )
    return new Set();
  const { splits } = mappedInstallments(catalog, collection, segments);
  return new Set(
    splits.flatMap(({ group }) => (countedAsCatalog(catalog, group[0]!) ? [group[0]!.season] : [])),
  );
}

/**
 * Conflicts of the installments a platform splits into parts that linear segments map to separate
 * catalog episodes: `segment_split_installment_entries` where the catalog does not list those parts
 * as episodes, `segment_split_installment_unverified` where its episodes cannot tell. The episodes
 * are the catalog's for a segment in its own numbering, or in a baseline proven to number the season
 * alike (`alignedSeasons`, #573); there the parts must also air on their episodes' dates, since
 * 「第2期上」 is a title in every season.
 */
export function splitInstallmentConflicts(
  catalog: CatalogEvidence,
  collection: CollectionInfo,
  segments: readonly SegmentInput[],
): EvidenceGateConflict[] {
  if (!isPlatformNamespace(collection.namespace)) return [];
  const { splits, mappedPerSeason, seasonMap } = mappedInstallments(catalog, collection, segments);
  let mismatch: EvidenceGateConflict | null = null;
  let unverified: EvidenceGateConflict | null = null;
  for (const { number, group } of splits) {
    if (mismatch && unverified) break;
    const catalogEpisodes = group.map((mapped) =>
      countedAsCatalog(catalog, mapped)
        ? catalog.seasonEpisodes?.[mapped.season]?.find((ep) => ep.episode === mapped.episode)
        : undefined,
    );
    const known = catalogEpisodes.filter((ep): ep is SeasonEpisode => ep !== undefined);
    let catalogListsParts: boolean;
    if (known.length === group.length) {
      const dates = new Set(known.map((ep) => ep.airDate));
      catalogListsParts =
        known.every(
          (ep) =>
            episodeInstallment({ index: ep.episode, title: ep.title ?? undefined })?.number ===
            number,
        ) ||
        (dates.size === 1 && !dates.has(null)) ||
        group.every(
          ({ entry }, i) => Boolean(entry.airDate) && entry.airDate === known[i]!.airDate,
        );
    } else if (
      group[0]!.baseline === catalog.namespace &&
      catalog.namespace !== "tmdb" &&
      !catalog.seasonEpisodes?.[group[0]!.season]?.length
    ) {
      catalogListsParts = group.every(
        ({ season }) => mappedPerSeason.get(season)?.size === seasonMap.get(season)?.episodeCount,
      );
    } else {
      const missing = group.flatMap(({ season, episode }, index) =>
        catalogEpisodes[index] ? [] : [`S${season}E${episode}`],
      );
      unverified ??= {
        step: 2,
        code: "segment_split_installment_unverified",
        field: "segments",
        message: `Missing catalog episodes ${missing.join(", ")} for the parts of installment ${number}`,
        catalogValue: missing,
        collectionValue: group.map(
          ({ entry }) => entry.title || entry.longTitle || `#${entry.index}`,
        ),
      };
      continue;
    }
    const labels = group.map(({ entry }) => entry.title || entry.longTitle || `#${entry.index}`);
    const episodes = group.map(({ season, episode }) => `S${season}E${episode}`);
    if (
      catalogListsParts &&
      group[0]!.baseline !== catalog.namespace &&
      !group.every(({ entry }, i) => entry.airDate && entry.airDate === known[i]!.airDate)
    ) {
      unverified ??= {
        step: 2,
        code: "segment_split_installment_unverified",
        field: "segments",
        message: `Parts of installment ${number}, counted in ${group[0]!.baseline}, do not air on the dates of catalog episodes ${episodes.join(", ")}`,
        catalogValue: episodes,
        collectionValue: labels,
      };
      continue;
    }
    if (catalogListsParts || mismatch) continue;
    mismatch = {
      step: 2,
      code: "segment_split_installment_entries",
      field: "segments",
      message: `Platform entries ${labels.join(", ")} are parts of installment ${number}, but linear segments map them to separate catalog episodes ${episodes.join(", ")}; map the season non-linearly`,
      catalogValue: episodes,
      collectionValue: labels,
    };
  }
  return [mismatch, unverified].filter((conflict) => conflict !== null);
}

export function evaluateEvidenceGateStep2(
  context: EvidenceGateStep2Context,
): EvidenceGateStep2Result {
  const conflicts: EvidenceGateConflict[] = [];

  // 0. Non-original variant explicitly marked as default -> route to human review
  if (context.setDefaultVariant && isNonOriginalVariantDescription(context.variantDescription)) {
    conflicts.push({
      step: 2,
      code: "non_original_default_variant",
      field: "variantDescription",
      message: `Non-original variant "${context.variantDescription}" cannot be auto-approved as default variant`,
      collectionValue: context.variantDescription ?? null,
    });
  }

  // 0b. A collection whose own title marks a dub or a recut, submitted as the original audio: the
  // description alone let 「降世神通 第二季 中文配音」 go live as 原声.
  const marker = nonOriginalTitleMarker(context.collection.title, context.catalog);
  if (marker && !isNonOriginalVariantDescription(context.variantDescription)) {
    conflicts.push({
      step: 2,
      code: "non_original_collection_title",
      field: "title",
      message: `Collection "${context.collection.title}" is marked "${marker}" but is submitted as the original`,
      collectionValue: context.collection.title,
    });
  }

  // Movies skip segment verification in Step 2
  if (context.catalog.mediaType === "movie") {
    return {
      decision: conflicts.length === 0 ? "pass" : "needs_review",
      skipped: true,
      conflicts,
      reasons: conflicts.map((c) => c.message),
    };
  }

  // Whole-media TV association (segments.length === 0)
  if (context.segments.length === 0) {
    if (
      context.step1.matchedBy !== "shared_id" &&
      context.catalog.year !== null &&
      Number.isInteger(context.catalog.year) &&
      context.collection.year !== null &&
      Number.isInteger(context.collection.year) &&
      context.collection.year !== context.catalog.year
    ) {
      conflicts.push({
        step: 2,
        code: "segment_year_mismatch",
        field: "year",
        message: `Whole-media TV collection year (${context.collection.year}) does not match media premiere year (${context.catalog.year})`,
        catalogValue: context.catalog.year,
        collectionValue: context.collection.year,
      });
    }

    return {
      decision: conflicts.length === 0 ? "pass" : "needs_review",
      skipped: false,
      conflicts,
      reasons: conflicts.map((c) => c.message),
    };
  }

  const seasonMap = new Map<number, SeasonSnapshot>();
  for (const season of context.catalog.seasons) {
    seasonMap.set(season.season, season);
  }

  // 1. Ensure every segment refers to an existing season in the catalog snapshot
  const missingSeasons = new Set<number>();
  for (const seg of context.segments) {
    if (!seasonMap.has(seg.season) && !missingSeasons.has(seg.season)) {
      missingSeasons.add(seg.season);
      conflicts.push({
        step: 2,
        code: "segment_season_not_found",
        field: "segments.season",
        message: `Season ${seg.season} does not exist in catalog snapshot for ${context.catalog.namespace}:${context.catalog.canonicalId}`,
        catalogValue: context.catalog.seasons.map((s) => s.season),
        collectionValue: seg.season,
      });
    }
  }

  // 2. Year check against the air year of the earliest segment's first episode
  const regularSeasonNumbers = context.segments.map((s) => s.season).filter((s) => s >= 1);
  const earliestSeasonNumber =
    regularSeasonNumbers.length > 0
      ? Math.min(...regularSeasonNumbers)
      : Math.min(...context.segments.map((s) => s.season));
  const earliestSeason = seasonMap.get(earliestSeasonNumber);
  const earliestEpisode = Math.min(
    ...context.segments.filter((s) => s.season === earliestSeasonNumber).map((s) => s.episodeStart),
  );
  const earliestLabel = `season ${earliestSeasonNumber} episode ${earliestEpisode}`;

  if (earliestSeason) {
    const expectedYear = segmentStartYear(context.catalog, {
      season: earliestSeasonNumber,
      episodeStart: earliestEpisode,
    });
    if (expectedYear === null) {
      conflicts.push({
        step: 2,
        code: "segment_year_missing",
        field: "year",
        message: `Catalog ${earliestLabel} is missing air year`,
        catalogValue: null,
        collectionValue: context.collection.year,
      });
    } else if (context.collection.year === null || !Number.isInteger(context.collection.year)) {
      conflicts.push({
        step: 2,
        code: "segment_year_missing",
        field: "year",
        message: `Collection ${context.collection.namespace}:${context.collection.canonicalId} is missing release year`,
        catalogValue: expectedYear,
        collectionValue: context.collection.year,
      });
    } else if (context.collection.year !== expectedYear) {
      conflicts.push({
        step: 2,
        code: "segment_year_mismatch",
        field: "year",
        message: `Collection year (${context.collection.year}) does not match ${earliestLabel} air year (${expectedYear})`,
        catalogValue: expectedYear,
        collectionValue: context.collection.year,
      });
    }
  }

  // 3. Validate baseline episode bounds for non-linear segments too when season length is known
  for (const seg of context.segments) {
    if (!seg.nonLinear) {
      continue;
    }
    const seasonSnapshot = seasonMap.get(seg.season);
    if (
      seasonSnapshot &&
      Number.isInteger(seasonSnapshot.episodeCount) &&
      seasonSnapshot.episodeCount > 0
    ) {
      checkSegmentEpisodeBounds(seg, seasonSnapshot, conflicts);
    }
  }

  if (
    isPlatformNamespace(context.collection.namespace) &&
    context.segments.some((s) => s.nonLinear) &&
    context.collection.featureEpisodes.length === 0
  ) {
    conflicts.push({
      step: 2,
      code: "segment_episode_count_missing",
      field: "featureEpisodes",
      message: `${context.collection.canonicalId} has no fetched feature episodes.`,
    });
  } else {
    const coverage = seasonCoverageConflict(context.catalog, context.collection, context.segments);
    if (coverage) conflicts.push({ step: 2, field: "segments", ...coverage });
  }

  // Non-linear segments have no one-to-one episode mapping.
  const linearSegments = context.segments.filter((s) => !s.nonLinear);
  if (linearSegments.length === 0) {
    return {
      decision: conflicts.length === 0 ? "pass" : "needs_review",
      skipped: false,
      conflicts,
      reasons: conflicts.map((c) => c.message),
    };
  }

  // 4. Linear segment checks: featureEpisodeCount & targetEpisodeStart alignment. 0 is a count (an
  // empty collection); null is unknown (e.g. a chaptered cid) and never approves.
  const featureEpisodeCount = context.collection.featureEpisodeCount;
  if (
    featureEpisodeCount === null ||
    !Number.isInteger(featureEpisodeCount) ||
    featureEpisodeCount < 0
  ) {
    conflicts.push({
      step: 2,
      code: "segment_episode_count_missing",
      field: "featureEpisodeCount",
      message: `Collection ${context.collection.namespace}:${context.collection.canonicalId} is missing featureEpisodeCount for linear segment verification`,
      catalogValue: null,
      collectionValue: featureEpisodeCount,
    });
    return {
      decision: "needs_review",
      skipped: false,
      conflicts,
      reasons: conflicts.map((c) => c.message),
    };
  }

  const sortedSegments = linearSegments.toSorted((a, b) =>
    a.season !== b.season ? a.season - b.season : a.episodeStart - b.episodeStart,
  );

  const extrasExplainPositions = unmappedPositionsAreExtras(
    context.catalog,
    context.collection,
    sortedSegments,
    seasonMap,
  );
  let canVerifyTotals = !extrasExplainPositions;
  let expectedTargetStart = 1;
  let totalMinCovered = 0;
  let totalMaxCovered = 0;
  let hasOpenEnded = false;

  for (let i = 0; i < sortedSegments.length; i += 1) {
    const seg = sortedSegments[i]!;
    const isLast = i === sortedSegments.length - 1;
    const seasonSnapshot = seasonMap.get(seg.season);

    if (!seasonSnapshot) {
      canVerifyTotals = false;
      continue;
    }

    if (!Number.isInteger(seasonSnapshot.episodeCount) || seasonSnapshot.episodeCount <= 0) {
      canVerifyTotals = false;
      conflicts.push({
        step: 2,
        code: "segment_season_episode_count_missing",
        field: "segments.episodeCount",
        message: `Catalog season ${seg.season} has unknown episodeCount (${seasonSnapshot.episodeCount})`,
        catalogValue: seasonSnapshot.episodeCount,
        collectionValue: featureEpisodeCount,
      });
      continue;
    }

    if (!checkSegmentEpisodeBounds(seg, seasonSnapshot, conflicts)) {
      canVerifyTotals = false;
      continue;
    }

    const effectiveEnd = seg.episodeEnd ?? seasonSnapshot.episodeCount;
    const maxSpan = effectiveEnd - seg.episodeStart + 1;

    if (seg.targetEpisodeStart !== expectedTargetStart && !extrasExplainPositions) {
      conflicts.push({
        step: 2,
        code: "target_episode_start_mismatch",
        field: "segments.targetEpisodeStart",
        message: `Segment S${seg.season} E${seg.episodeStart}..${seg.episodeEnd ?? ""} has targetEpisodeStart=${seg.targetEpisodeStart}, expected ${expectedTargetStart}`,
        catalogValue: expectedTargetStart,
        collectionValue: seg.targetEpisodeStart,
      });
    }

    totalMaxCovered += maxSpan;
    if (seg.episodeEnd === null) {
      hasOpenEnded = true;
      // An open end covers what the platform has so far: none of a season not yet premiered.
      const unaired = context.catalog.unairedSeasons?.includes(seg.season) ?? false;
      totalMinCovered += isLast ? (unaired ? 0 : 1) : maxSpan;
    } else {
      totalMinCovered += maxSpan;
    }

    expectedTargetStart += maxSpan;
  }

  conflicts.push(...splitInstallmentConflicts(context.catalog, context.collection, sortedSegments));

  if (canVerifyTotals) {
    if (hasOpenEnded) {
      if (featureEpisodeCount < totalMinCovered || featureEpisodeCount > totalMaxCovered) {
        conflicts.push({
          step: 2,
          code: "segment_episode_count_mismatch",
          field: "featureEpisodeCount",
          message: `Collection featureEpisodeCount (${featureEpisodeCount}) is outside allowed open-ended segment range [${totalMinCovered}..${totalMaxCovered}]`,
          catalogValue: { min: totalMinCovered, max: totalMaxCovered },
          collectionValue: featureEpisodeCount,
        });
      }
    } else if (featureEpisodeCount !== totalMaxCovered) {
      conflicts.push({
        step: 2,
        code: "segment_episode_count_mismatch",
        field: "featureEpisodeCount",
        message: `Collection featureEpisodeCount (${featureEpisodeCount}) does not match total segment episodes (${totalMaxCovered})`,
        catalogValue: totalMaxCovered,
        collectionValue: featureEpisodeCount,
      });
    }
  }

  return {
    decision: conflicts.length === 0 ? "pass" : "needs_review",
    skipped: false,
    conflicts,
    reasons: conflicts.map((c) => c.message),
  };
}

export function evaluateEvidenceGate(input: EvaluateEvidenceGateInput): EvidenceGateResult {
  const step1 = evaluateEvidenceGateStep1(input.catalog, input.collection, {
    segments: input.segments,
  });

  // Step 2 runs even when Step 1 fails so reviewers see every conflict at once (ADR 0003 section 5)
  const step2Evaluator = input.evaluateStep2 ?? evaluateEvidenceGateStep2;
  const step2 = step2Evaluator({
    catalog: input.catalog,
    collection: input.collection,
    segments: input.segments ?? [],
    setDefaultVariant: input.setDefaultVariant,
    variantDescription: input.variantDescription,
    step1,
  });

  const conflicts = [...step1.conflicts, ...step2.conflicts];
  const reasons = [...step1.reasons, ...step2.reasons];

  return {
    decision: step1.decision === "pass" ? step2.decision : "needs_review",
    step1,
    step2,
    conflicts,
    reasons,
  };
}
