// The media detail model and its formatting, shared by the website and the MCP App card.
import {
  fromProtoMediaType,
  isCatalogNamespace,
  isPlatformNamespace,
  type Association,
  type BaselineSource,
  type CatalogNamespace,
  type ExternalId,
  type MediaDocument,
  type MediaType,
  type Namespace,
  type PlatformNamespace,
  type proto,
} from "@media-ref/client";

/** One bar on a coverage track. */
export interface CoverageSegment {
  id: string;
  title: string;
  nativeId: string;
  /** 1-based start episode (or season in all-seasons mode) */
  start: number;
  /** 1-based inclusive end episode (or season in all-seasons mode) */
  end: number;
  targetStart?: number;
  nonLinear?: boolean;
  /** An authority catalog ID is independent of change requests. */
  isExternalId?: boolean;
  status: "confirmed" | "pending" | "muted";
  changeRequestId?: string;
  /** Association that backs this bar (for version history). */
  associationId?: string;
  /** A film's page with only trailers so far: the platform marks the film not released yet. */
  previewOnly?: boolean;
  /**
   * A whole season mapped open-ended while the season is still airing: the bar spans the season,
   * and the platform has put up episodes 1..airedThrough so far; the rest are still to come, not
   * missing (#390).
   */
  airedThrough?: number;
}

export interface PlatformVariantRow {
  id: string;
  namespace: PlatformNamespace;
  variantId: string | null;
  label: string;
  isDefault?: boolean;
  /** Season-keyed coverage segments; key 0 represents whole-movie coverage */
  segmentsBySeason: Record<number, CoverageSegment[]>;
  /** All-seasons summary segments (season ranges) */
  allSeasonSegments?: CoverageSegment[];
}

export interface CatalogDirectoryRow {
  id: string;
  namespace: CatalogNamespace;
  roleLabel: string;
  /** Replaces roleLabel when the all-seasons overview is shown */
  allSeasonsRoleLabel?: string;
  isBaseline?: boolean;
  wholeMediaNativeId?: string;
  wholeMediaLabel?: string;
  /** The directory shows one label. Review needs the evidence state of every whole entry. */
  wholeMediaEntries?: Omit<CoverageSegment, "start" | "end">[];
  segmentsBySeason?: Record<number, CoverageSegment[]>;
  allSeasonSegments?: CoverageSegment[];
  externalUrl?: string;
}

export interface MediaSeasonInfo {
  season: number;
  episodeCount: number;
}

export type MediaCategory = "tv" | "movie" | "anime";

/** Media detail page model: MediaRef coverage (when in the library) + catalog presentation. */
export interface MediaItem {
  /** Route param: the media UUID when in the library, otherwise the catalog key. */
  id: string;
  mediaId: string | null;
  /** Catalog key for presentation lookups and as the change-request target. */
  catalogKey: string;
  type: MediaType;
  category: MediaCategory;
  title: string;
  originalTitle: string | null;
  yearRange: string;
  year: number | null;
  region: string;
  statusLabel: string;
  genres: string[];
  synopsis: string;
  credits: Array<{ role: string; name: string }>;
  posterUrl: string | null;
  backdropUrl: string | null;
  baseline: BaselineSource | null;
  seasons: MediaSeasonInfo[];
  totalEpisodes?: number;
  defaultSeason?: number;
  platformRows: PlatformVariantRow[];
  catalogRows: CatalogDirectoryRow[];
  catalogNote?: string;
  /**
   * Set when the route id is a media id that was merged into another media: the canonical media
   * id, whose record this item shows.
   */
  mergedIntoMediaId?: string;
}

/** "第 1–12 集" / "第 3 集" / "第 5 集起". */
export function formatEpisodeRange(start: number, end: number | null): string {
  if (end === null) return `第 ${start} 集起`;
  return start === end ? `第 ${start} 集` : `第 ${start}–${end} 集`;
}

/**
 * Formats a segment's episode coverage label, indicating when a mapping links a collection
 * without 1:1 per-episode numbering (`nonLinear`).
 */
export function formatSegmentEpisodeLabel(
  start: number,
  end: number | null,
  nonLinear?: boolean,
  wholeSeasonEpisodes?: number,
): string {
  if (!nonLinear) {
    return formatEpisodeRange(start, end);
  }
  const coversWholeSeason =
    start === 1 &&
    (end === null ||
      (wholeSeasonEpisodes !== undefined &&
        wholeSeasonEpisodes > 0 &&
        end === wholeSeasonEpisodes));
  return coversWholeSeason
    ? "整季收录 · 不按集对应"
    : `${formatEpisodeRange(start, end)}（不按集对应）`;
}

const youkuShowId = /^z?([0-9a-f]{20})$/i;

export function buildExternalUrl(
  namespace: Namespace,
  nativeId: string,
  mediaType: MediaType = "tv",
): string {
  switch (namespace) {
    case "bilibili": {
      if (/^(ss|ep)/i.test(nativeId)) {
        return `https://www.bilibili.com/bangumi/play/${nativeId.toLowerCase()}`;
      }
      if (/^md/i.test(nativeId)) {
        return `https://www.bilibili.com/bangumi/media/${nativeId.toLowerCase()}`;
      }
      return `https://www.bilibili.com/bangumi/play/ss${nativeId}`;
    }
    case "tencent":
      return `https://v.qq.com/x/cover/${nativeId}.html`;
    case "iqiyi": {
      if (/^[av]_/.test(nativeId)) return `https://www.iqiyi.com/${nativeId}.html`;
      if (!/^\d+$/.test(nativeId)) return `https://www.iqiyi.com/a_${nativeId}.html`;
      // iQIYI page slugs are base36 of (id XOR "upiqgl"); movie/episode tvIds end in 00 and live on v_ pages.
      const slug = (BigInt(nativeId) ^ 0x75706971676cn).toString(36);
      return `https://www.iqiyi.com/${nativeId.endsWith("00") ? "v" : "a"}_${slug}.html`;
    }
    case "youku": {
      const show = nativeId.match(youkuShowId);
      if (show) return `https://list.youku.com/show/id_z${show[1]!.toLowerCase()}.html`;
      return `https://v.youku.com/v_show/id_${nativeId}.html`;
    }
    case "mgtv":
      return `https://www.mgtv.com/h/${nativeId}.html`;
    case "tmdb": {
      const m = nativeId.match(/^(tv|movie):(\d+)$/);
      if (m) return `https://www.themoviedb.org/${m[1]}/${m[2]}?language=zh-CN`;
      return `https://www.themoviedb.org/${mediaType}/${nativeId}?language=zh-CN`;
    }
    case "tvdb": {
      const m = nativeId.match(/^(series|movies?|tv|episode|season):(.+)$/i);
      if (m) {
        const prefix = m[1]!.toLowerCase();
        const kind =
          prefix === "movie" || prefix === "movies" ? "movie" : prefix === "tv" ? "series" : prefix;
        return `https://thetvdb.com/dereferrer/${kind}/${m[2]!}`;
      }
      return `https://thetvdb.com/dereferrer/${mediaType === "movie" ? "movie" : "series"}/${nativeId}`;
    }
    case "imdb":
      return `https://www.imdb.com/title/${nativeId}/`;
    case "douban":
      return `https://movie.douban.com/subject/${nativeId}/`;
    case "trakt": {
      const m = nativeId.match(/^(movie|show):(.+)$/i);
      if (m) {
        return `https://trakt.tv/${m[1]!.toLowerCase() === "movie" ? "movies" : "shows"}/${m[2]!}`;
      }
      return `https://trakt.tv/${mediaType === "movie" ? "movies" : "shows"}/${nativeId}`;
    }
    case "bangumi":
      return `https://bgm.tv/subject/${nativeId}`;
  }
}

/** Douban images need a Douban referer; send them through the site's `/img/douban` proxy. */
export function displayImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return /(^|\.)doubanio\.com$/i.test(new URL(url).hostname)
      ? `/img/douban?u=${encodeURIComponent(url)}`
      : url;
  } catch {
    return null;
  }
}

// ---------- Media detail ----------

function seasonEpisodeCount(seasons: MediaSeasonInfo[], season: number): number {
  return seasons.find((s) => s.season === season)?.episodeCount ?? 0;
}

function associationStatus(assoc: Association): CoverageSegment["status"] {
  if (assoc.status === "delisted") return "muted";
  return assoc.status === "seed_unconfirmed" || assoc.unconfirmed || assoc.changeRequestId
    ? "pending"
    : "confirmed";
}

function coverageEntry(assoc: Association, id: string) {
  return {
    id,
    title: assoc.title ?? assoc.nativeId,
    nativeId: assoc.nativeId,
    status: associationStatus(assoc),
    ...(assoc.changeRequestId ? { changeRequestId: assoc.changeRequestId } : {}),
    associationId: assoc.id,
    ...(assoc.availability === "preview_only" ? { previewOnly: true } : {}),
  };
}

/** "整季 · 连载中（已更新至第 18 集）": a whole season still airing, platform partway through (#390). */
export function formatAiringSeasonLabel(airedThrough: number): string {
  return `整季 · 连载中（已更新至第 ${airedThrough} 集）`;
}

/** What a film's bar holds: the feature, or only trailers while the film is not out there (#240). */
export function formatMovieCoverageLabel(segment: Pick<CoverageSegment, "previewOnly">): string {
  return segment.previewOnly ? "预告 · 待上映" : "正片";
}

function segmentsBySeason(
  assoc: Association,
  seasons: MediaSeasonInfo[],
  isMovie: boolean,
  airingSeason: number | null,
): Record<number, CoverageSegment[]> {
  const out: Record<number, CoverageSegment[]> = {};
  const bar = (
    id: string,
    start: number,
    end: number,
    targetStart?: number,
    nonLinear?: boolean,
    airedThrough?: number,
  ): CoverageSegment => ({
    ...coverageEntry(assoc, id),
    start,
    end,
    ...(targetStart !== undefined ? { targetStart } : {}),
    ...(nonLinear ? { nonLinear: true } : {}),
    ...(airedThrough !== undefined ? { airedThrough } : {}),
  });
  // No segments = the association covers the whole media: one full bar per season (key 0 for movies).
  if (assoc.segments.length === 0) {
    if (isMovie || seasons.length === 0) {
      out[0] = [bar(`${assoc.id}-whole`, 1, 1)];
    } else {
      for (const s of seasons) {
        out[s.season] = [bar(`${assoc.id}-s${s.season}`, 1, Math.max(s.episodeCount, 1))];
      }
    }
    return out;
  }
  assoc.segments.forEach((seg, index) => {
    const season = isMovie ? 0 : seg.season;
    const seasonEnd = seasonEpisodeCount(seasons, seg.season);
    // An open-ended run reaches the season's end, but no further than the page's own episodes
    // (a 24-episode Douban entry on a 59-episode TMDB season). Out-of-order pages keep the season.
    const pageEnd =
      assoc.episodeCount && !seg.nonLinear
        ? seg.episodeStart + assoc.episodeCount - Math.max(seg.targetEpisodeStart, 1)
        : Infinity;
    // A whole season mapped open-ended on a season still airing grows with the season: the page
    // holds fewer episodes only because the rest have not aired yet, so the bar spans the season
    // and marks how far the page has got (#390).
    const airing =
      !isMovie &&
      seg.season === airingSeason &&
      seg.episodeEnd === null &&
      seg.episodeStart === 1 &&
      seg.targetEpisodeStart <= 1 &&
      !seg.nonLinear &&
      seasonEnd > 0 &&
      pageEnd < seasonEnd;
    const openEnd = airing ? seasonEnd : Math.min(seasonEnd || Infinity, pageEnd);
    const end =
      seg.episodeEnd ??
      (isMovie
        ? 1
        : Number.isFinite(openEnd)
          ? Math.max(openEnd, seg.episodeStart)
          : seg.episodeStart);
    (out[season] ??= []).push(
      bar(
        `${assoc.id}-${index}`,
        seg.episodeStart,
        end,
        seg.targetEpisodeStart,
        seg.nonLinear,
        airing ? pageEnd : undefined,
      ),
    );
  });
  for (const list of Object.values(out)) list.sort((a, b) => a.start - b.start);
  return out;
}

/** Collapses the seasons an association covers into consecutive season-range bars. */
function seasonRangeSegments(assocs: Association[], seasons: MediaSeasonInfo[]): CoverageSegment[] {
  const bars: CoverageSegment[] = [];
  for (const assoc of assocs) {
    // No segments = the association covers every season.
    const seasonNumbers =
      assoc.segments.length === 0
        ? seasons.map((s) => s.season)
        : assoc.segments.map((s) => s.season);
    const covered = [...new Set(seasonNumbers)].sort((a, b) => a - b);
    let start: number | null = null;
    let prev = 0;
    const flush = () => {
      if (start === null) return;
      bars.push({
        id: `${assoc.id}-s${start}`,
        title: start === prev ? `第 ${start} 季` : `第 ${start}–${prev} 季`,
        nativeId: assoc.nativeId,
        start,
        end: prev,
        status: associationStatus(assoc),
        associationId: assoc.id,
      });
    };
    for (const season of covered) {
      if (start !== null && season === prev + 1) {
        prev = season;
        continue;
      }
      flush();
      start = season;
      prev = season;
    }
    flush();
  }
  return bars.sort((a, b) => a.start - b.start);
}

function mergeSeasonMaps(
  maps: Array<Record<number, CoverageSegment[]>>,
): Record<number, CoverageSegment[]> {
  const out: Record<number, CoverageSegment[]> = {};
  for (const map of maps) {
    for (const [season, list] of Object.entries(map)) {
      (out[Number(season)] ??= []).push(...list);
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.start - b.start);
  return out;
}

function buildPlatformRows(
  document: MediaDocument,
  seasons: MediaSeasonInfo[],
  isMovie: boolean,
  airingSeason: number | null,
): PlatformVariantRow[] {
  const variants = new Map(document.variants.map((v) => [v.id, v]));
  const groups = new Map<
    string,
    { namespace: PlatformNamespace; variantId: string | null; assocs: Association[] }
  >();
  for (const assoc of document.associations) {
    if (!isPlatformNamespace(assoc.namespace) || assoc.status === "delisted") continue;
    const groupKey = `${assoc.namespace}:${assoc.variantId ?? ""}`;
    const group = groups.get(groupKey) ?? {
      namespace: assoc.namespace,
      variantId: assoc.variantId,
      assocs: [],
    };
    group.assocs.push(assoc);
    groups.set(groupKey, group);
  }
  const rows = [...groups.entries()].map(([groupKey, group]): PlatformVariantRow => {
    const variant = group.variantId ? variants.get(group.variantId) : undefined;
    return {
      id: groupKey,
      namespace: group.namespace,
      variantId: group.variantId,
      label: variant?.label ?? "默认版本",
      isDefault: variant?.isDefault ?? true,
      segmentsBySeason: mergeSeasonMaps(
        group.assocs.map((a) => segmentsBySeason(a, seasons, isMovie, airingSeason)),
      ),
      allSeasonSegments: seasonRangeSegments(group.assocs, seasons),
    };
  });
  // Default variant first within a platform, platforms in a stable order.
  return rows.sort((a, b) =>
    a.namespace === b.namespace
      ? Number(b.isDefault) - Number(a.isDefault)
      : a.namespace.localeCompare(b.namespace),
  );
}

const CATALOG_ORDER: CatalogNamespace[] = ["tmdb", "tvdb", "imdb", "trakt", "douban", "bangumi"];

function buildCatalogRows(
  document: MediaDocument,
  seasons: MediaSeasonInfo[],
  isMovie: boolean,
  airingSeason: number | null,
): CatalogDirectoryRow[] {
  const externalIdByNamespace = new Map<CatalogNamespace, ExternalId>();
  for (const ext of document.externalIds) {
    if (isCatalogNamespace(ext.namespace)) {
      externalIdByNamespace.set(ext.namespace, ext);
    }
  }

  const byNamespace = new Map<CatalogNamespace, Association[]>();
  for (const assoc of document.associations) {
    if (!isCatalogNamespace(assoc.namespace) || assoc.status === "delisted") continue;
    const list = byNamespace.get(assoc.namespace) ?? [];
    list.push(assoc);
    byNamespace.set(assoc.namespace, list);
  }
  const baseline = document.media.baseline;
  return CATALOG_ORDER.filter((ns) => externalIdByNamespace.has(ns) || byNamespace.has(ns)).map(
    (namespace) => {
      const ext = externalIdByNamespace.get(namespace);
      const assocs = byNamespace.get(namespace) ?? [];
      const wholeAssocs = assocs.filter((a) => a.segments.length === 0);
      const externalMatches = ext ? wholeAssocs.filter((a) => a.nativeId === ext.nativeId) : [];
      const confirmedMatch = externalMatches.find((a) => associationStatus(a) === "confirmed");
      const wholeMediaEntries: NonNullable<CatalogDirectoryRow["wholeMediaEntries"]> = wholeAssocs
        .filter((a) => a !== confirmedMatch)
        .map((a) => coverageEntry(a, `${a.id}-whole`));
      if (ext) {
        wholeMediaEntries.unshift({
          id: `external-id:${namespace}:${ext.nativeId}`,
          nativeId: ext.nativeId,
          title: confirmedMatch?.title ?? ext.nativeId,
          ...(confirmedMatch ? { associationId: confirmedMatch.id } : {}),
          status: "confirmed",
          isExternalId: true,
        });
      }
      const [whole] = wholeMediaEntries;
      const segmented = assocs.filter((a) => a.segments.length > 0);
      const isBaseline = baseline === namespace;
      const entryCount = assocs.length + (ext && externalMatches.length === 0 ? 1 : 0);
      return {
        id: `catalog:${namespace}`,
        namespace,
        isBaseline,
        roleLabel: isBaseline
          ? "基准"
          : whole && segmented.length > 0
            ? "整部 + 季"
            : `${entryCount} 个条目`,
        ...(whole
          ? {
              wholeMediaEntries,
              wholeMediaNativeId: whole.nativeId,
              wholeMediaLabel: `整部 · ${whole.title}`,
            }
          : {}),
        ...(segmented.length > 0
          ? {
              segmentsBySeason: mergeSeasonMaps(
                segmented.map((a) => segmentsBySeason(a, seasons, isMovie, airingSeason)),
              ),
              allSeasonSegments: seasonRangeSegments(segmented, seasons),
            }
          : {}),
      };
    },
  );
}

function yearRangeLabel(
  year: number | null,
  yearEnd: number | null,
  status: string | null,
): string {
  if (year === null) return "";
  if (status === "ongoing") return `${year}–`;
  if (yearEnd !== null && yearEnd !== year) return `${year}–${yearEnd}`;
  return String(year);
}

/**
 * Detail page model. `document` is the MediaRef record (null for titles not in the library yet);
 * `detail` is catalog presentation (null when the catalog lookup failed).
 */
export function mediaItemFrom(
  routeId: string,
  document: MediaDocument | null,
  detail: proto.CatalogDetail | null,
): MediaItem | null {
  const card = detail?.card;
  if (!document && !card) return null;

  const type = document?.media.type ?? fromProtoMediaType(card!.type) ?? "tv";
  const isMovie = type === "movie";
  const snapshot = document?.media.snapshot;
  const seasons: MediaSeasonInfo[] = isMovie
    ? []
    : (snapshot?.seasons ?? detail?.seasons ?? [])
        .filter((s) => s.season > 0)
        .map((s) => ({ season: s.season, episodeCount: s.episodeCount }));
  const year = snapshot?.year ?? card?.year ?? null;
  const tmdb = document?.externalIds.find((id) => id.namespace === "tmdb");
  // The catalog marks a series 连载中 (the page's statusLabel): its last season is the one airing.
  const airingSeason =
    !isMovie && detail?.status === "ongoing" ? (seasons.at(-1)?.season ?? null) : null;
  const catalogKey =
    card?.key ?? (tmdb ? `tmdb:${tmdb.nativeId}` : (document?.media.id ?? routeId));

  return {
    id: routeId,
    mediaId: document?.media.id ?? card?.mediaId ?? null,
    catalogKey,
    type,
    category: card?.isAnime ? "anime" : type,
    title: snapshot?.title ?? card!.title,
    originalTitle: snapshot?.originalTitle ?? card?.originalTitle ?? null,
    yearRange: yearRangeLabel(year, detail?.yearEnd ?? null, detail?.status ?? null),
    year,
    region: detail?.regions.join(" / ") ?? "",
    statusLabel:
      detail?.status === "ongoing" ? "连载中" : detail?.status === "ended" ? "已完结" : "",
    genres: detail?.genres ?? [],
    synopsis: detail?.overview ?? "",
    credits: detail?.credits.map((c) => ({ role: c.role, name: c.name })) ?? [],
    posterUrl: displayImageUrl(card?.posterUrl),
    backdropUrl: displayImageUrl(detail?.backdropUrl),
    baseline: document?.media.baseline ?? null,
    seasons,
    totalEpisodes: seasons.reduce((sum, s) => sum + s.episodeCount, 0) || undefined,
    defaultSeason: seasons.at(-1)?.season,
    platformRows: document ? buildPlatformRows(document, seasons, isMovie, airingSeason) : [],
    catalogRows: document ? buildCatalogRows(document, seasons, isMovie, airingSeason) : [],
  };
}
