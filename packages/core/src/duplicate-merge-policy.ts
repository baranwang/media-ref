// Changing the orphan-season merge, season placement or conflict rules here: raise
// CATALOG_MERGE_RULES_VERSION (catalog-merge-rules-requeue.ts), so catalog demands that fell into
// not_found under the old rules are explored again (#493, AGENTS.md).
import {
  BASELINE_PRIORITY,
  EXTERNAL_ID_NAMESPACES,
  formatExternalKey,
  getNamespaceCapabilities,
  isCatalogNamespace,
  validateVariantSegments,
  type BaselineSource,
  type ExternalIdNamespace,
  type MediaType,
  type NormalizedSegment,
  type SeasonSnapshot,
  type SegmentValidationResult,
} from "@media-ref/client";
import type {
  AssociationNamespaceRow,
  AssociationStatusRow,
  Database,
  Db,
  SeasonSnapshotRow,
} from "@media-ref/db";
import type { Transaction } from "kysely";
import { normalizeTitleForComparison, type CatalogEvidence } from "./evidence-gate.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import type { CatalogEntryPremiere } from "./catalog-entry-premiere.ts";
import type { TmdbMediaFetchResult } from "./tmdb.ts";

type DbExecutor = Transaction<Database>;

const TITLE_YEAR_SUFFIX_REGEX = /(?:\s*[([（【](?:19|20)\d{2}[)\]）】])+\s*$/u;
const TITLE_SEASON_SUFFIX_REGEX =
  /(?:\s*(?:第[一二三四五六七八九十\d]+(?:季|部分?|クール)|年番\s*[一二三四五六七八九十\d]+|Season\s+\d+|Series\s+\d+|Part\s*\.?\s*\d+|S0?\d{1,2}|[（(]\s*[上下]\s*[)）]|[上下][部篇]))+\s*$/iu;

export interface MergeCandidateAssociation {
  id: string;
  namespace: AssociationNamespaceRow;
  nativeId: string;
  variantId: string | null;
  status: AssociationStatusRow;
  locked: boolean;
  segments: NormalizedSegment[];
  /** The collection's own episode count, where known (a Douban/Bangumi entry's 集数). */
  episodeCount?: number | null;
  /** The collection's own title, where known (a Douban entry's 「京剧猫（上）」, #395). */
  title?: string | null;
  /** The association's own review flag, where loaded. */
  needsReview?: boolean;
}

const ASSOCIATION_STATUS_RANK: Record<AssociationStatusRow, number> = {
  delisted: 1,
  seed_unconfirmed: 2,
  confirmed: 3,
};

export function preferSourceAssociation(
  sourceStatus: AssociationStatusRow,
  sourceSegments: readonly NormalizedSegment[],
  targetStatus: AssociationStatusRow,
  targetSegments: readonly NormalizedSegment[],
): boolean {
  return (
    ASSOCIATION_STATUS_RANK[sourceStatus] > ASSOCIATION_STATUS_RANK[targetStatus] ||
    (sourceStatus === targetStatus &&
      sourceStatus !== "delisted" &&
      targetSegments.length === 0 &&
      sourceSegments.length > 0)
  );
}

type VariantMergeAssociation = Omit<MergeCandidateAssociation, "locked">;

/** Shared platform keys keep the target variant, even when promoted from a different source variant. */
export function retainedTargetVariantSegments(
  source: readonly VariantMergeAssociation[],
  target: readonly VariantMergeAssociation[],
  baseline: BaselineSource | null,
  /** Shared keys whose target row keeps its own segments and the source's beside them (#499). */
  joined: ReadonlySet<string> = new Set(),
) {
  const byKey = new Map(source.map((a) => [`${a.namespace}:${a.nativeId}`, a]));
  const groups = new Map<string, Array<{ associationId: string; segments: NormalizedSegment[] }>>();
  const changed = new Set<string>();
  for (const row of target) {
    if (!row.variantId) continue;
    const key = `${row.namespace}:${row.nativeId}`;
    const incoming = byKey.get(key);
    if (incoming && joined.has(key)) {
      changed.add(row.variantId);
      const entries = groups.get(row.variantId) ?? [];
      entries.push({
        associationId: row.id,
        segments: joinedCollectionSegments(row.segments, incoming.segments),
      });
      groups.set(row.variantId, entries);
      continue;
    }
    const retained =
      incoming &&
      preferSourceAssociation(incoming.status, incoming.segments, row.status, row.segments)
        ? incoming
        : row;
    if (retained.status === "delisted") continue;
    if (retained !== row) changed.add(row.variantId);
    const entries = groups.get(row.variantId) ?? [];
    entries.push({ associationId: row.id, segments: retained.segments });
    groups.set(row.variantId, entries);
  }
  for (const variantId of changed) {
    const result = validateVariantSegments(groups.get(variantId)!, { baseline });
    if (!result.valid)
      return { groups, conflict: { variantId, errors: result.errors.map((e) => e.message) } };
  }
  return { groups, conflict: null };
}

/**
 * The segments one platform collection keeps when a merge joins the source's season to the
 * target's in it (#499): both sides' segments, ordered by season and episode.
 */
export function joinedCollectionSegments<
  S extends { season: number; episodeStart: number; targetEpisodeStart: number },
>(existing: readonly S[], incoming: readonly S[]): S[] {
  return [...existing, ...incoming].sort(
    (a, b) =>
      a.season - b.season ||
      a.episodeStart - b.episodeStart ||
      a.targetEpisodeStart - b.targetEpisodeStart,
  );
}

/** A catalog entry a merge leaves on the target: its own (`fromTarget`) or the source's. */
export interface RetainedCatalogEntry {
  id: string;
  segments: readonly NormalizedSegment[];
  fromTarget: boolean;
}

/**
 * `validateVariantSegments` over the catalog entries a merge leaves on the target, except that
 * the target's own segments in another baseline than its own are not compared with segments in
 * its baseline. A season number means nothing across baselines: older Douban-seeded data left
 * later-season entries on a series as their own `season 1 / douban` (「怪奇物语 第五季」 on
 * TMDB-baseline 怪奇物语, #306), and the series' season-1 entry, placed on TMDB S1, is not the same
 * episodes as that. Everything else is compared as before: entries in one baseline, the source's
 * segments left in another baseline (an entry no season placement moved) against all, and a
 * whole-media entry against any other.
 */
export function validateRetainedCatalogEntries(
  entries: readonly RetainedCatalogEntry[],
  options: { baseline: BaselineSource | null; allowHierarchicalScopes?: boolean },
): SegmentValidationResult {
  const { baseline } = options;
  const legacy = (entry: RetainedCatalogEntry, segment: NormalizedSegment) =>
    entry.fromTarget && baseline !== null && segment.baseline !== baseline;
  const validate = (keep: (entry: RetainedCatalogEntry, segment: NormalizedSegment) => boolean) =>
    validateVariantSegments(
      entries
        .filter((e) => e.segments.length === 0 || e.segments.some((s) => keep(e, s)))
        .map((e) => ({ associationId: e.id, segments: e.segments.filter((s) => keep(e, s)) })),
      options,
    );
  if (!entries.some((e) => e.segments.some((s) => legacy(e, s)))) return validate(() => true);
  const errors = [
    validate((e, s) => !legacy(e, s)),
    validate((_, s) => s.baseline !== baseline),
  ].flatMap((result) => (result.valid ? [] : result.errors));
  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

export interface MergeCandidateExternalId {
  id: string;
  namespace: ExternalIdNamespace;
  nativeId: string;
  locked: boolean;
  status: AssociationStatusRow;
}

export interface MergeCandidateMediaSnapshot {
  id: string;
  type: MediaType;
  baseline: BaselineSource | null;
  title: string;
  originalTitle: string | null;
  year: number | null;
  seasons: SeasonSnapshot[];
  mergedIntoMediaId: string | null;
  createdAt: Date;
  externalIds: MergeCandidateExternalId[];
  associations: MergeCandidateAssociation[];
}

export interface AutoMergeCompatibilityOptions {
  extraTitlesA?: readonly (string | null | undefined)[];
  extraTitlesB?: readonly (string | null | undefined)[];
}

export type AutoMergeCompatibilityResult =
  | { compatible: true }
  | { compatible: false; reason: string };

export interface VerifyAutoMergeEligibilityInput {
  mediaIdA: string;
  mediaIdB: string;
  extraTitlesByMediaId?: ReadonlyMap<string, readonly (string | null | undefined)[]>;
  /** Set false when caller already acquired `MEDIA_MERGE` locks in sorted order. */
  acquireMergeLocks?: boolean;
  /**
   * Where a per-season catalog entry's episodes sit in the other media's season, as exploration
   * verified it from TMDB's episode air dates (#241): 牧神记 年番2 is S1 from E53.
   */
  catalogEntryPlacement?: CatalogEntryRange | null;
  /**
   * The season structure TMDB lists for a series, as the caller fetched it. It counts only when the
   * merge target holds that series' TMDB ID, confirmed (see `placeCatalogEntrySeasonWithTmdb`, #262).
   */
  targetTmdbSeasons?: TmdbSeasonStructure | null;
  /**
   * The air dates TMDB lists for one season of a series, as the caller fetched them after an
   * `episode_gap_unverified` refusal (#318). They count only when the merge target holds that
   * series' TMDB ID, confirmed.
   */
  targetSeasonEpisodes?: TmdbSeasonEpisodes | null;
  /**
   * The external ID the caller matched the two media by: the explored media's own ID (from its
   * TMDB series) that the other media holds (#511). An IMDb or TVDB ID the target holds confirmed
   * lets a season its title names place where TMDB counts it in segments (`namedSeasonInSegments`).
   * One the target holds confirmed also lets a film's entry, or a one-season series', outweigh an
   * unconfirmed seed there (`outweighsSeedUnplaced`, #549).
   */
  matchedExternalId?: { namespace: string; nativeId: string } | null;
  /** The approved change request the merge serves, when it is one (#540). */
  approvedCatalogEntry?: ApprovedCatalogEntry | null;
}

/**
 * A catalog entry a change request the review agent approved puts on `mediaId` with explicit
 * segments, while other media, built from that entry, holds it too (#540): where the entry sits is
 * then decided, not to be guessed again from years and counts.
 */
export interface ApprovedCatalogEntry {
  mediaId: string;
  namespace: string;
  nativeId: string;
  segments: readonly NormalizedSegment[];
  /**
   * What each side says of the film, when the review agent approved a film and explained its
   * `year_mismatch` (#594): code then decides whether they are one film (`isApprovedSameFilm`).
   */
  filmIdentity?: ApprovedFilmIdentity | null;
  /** What names the film TMDB lists without a title, read again for the approval (#661). */
  placeholderFilm?: ApprovedPlaceholderFilm | null;
}

/**
 * A film TMDB lists under a placeholder (「?」), as Trakt's entry linked to the same TMDB ID names it
 * (#661). Code reads both when the review agent approves (`fetchApprovalPlaceholderFilm`), never
 * from the model's words; `isApprovedPlaceholderFilm` then decides whether the merge may use it.
 */
export interface ApprovedPlaceholderFilm {
  /** TMDB's entry and, in `externalIds`, every ID the two catalogs give the film. */
  tmdbId: string;
  externalIds: Partial<Record<ExternalIdNamespace, string>>;
  /** Trakt's titles. */
  title: string;
  originalTitle: string | null;
  /** Trakt's year, or TMDB's; null when neither dates the film. */
  year: number | null;
  /** TMDB's own alternative and translated titles that are not placeholders. */
  tmdbTitles: readonly string[];
  /** What the session saw of the request's collection, and TMDB's credits. */
  credits: ApprovedFilmIdentity;
  readAt: string;
}

/** Who made a film and how long it runs, as one catalog lists it. */
export interface FilmCredits {
  directors: readonly string[];
  cast: readonly string[];
  runtimeMinutes: number | null;
}

/** The credits the review agent was shown for the request's collection and its catalog entry. */
export interface ApprovedFilmIdentity {
  collection: FilmCredits;
  catalog: FilmCredits;
}

/** A placement the approved segments decided, and TMDB's seasons where the target takes them. */
export interface ApprovedCatalogEntryPlacement {
  placement: CatalogEntrySeasonPlacement;
  seasons: readonly SeasonSnapshot[] | null;
}

/** A TMDB series' season structure: `nativeId` is its TMDB ID (`tv:17438`). */
export interface TmdbSeasonStructure {
  nativeId: string;
  seasons: readonly SeasonSnapshot[];
  /** TMDB's own season names by season number (`seasons[].name`, #347). */
  seasonNames?: Readonly<Record<number, string>>;
  /** The series' TMDB titles, which a season name may start with (「大军师司马懿之军师联盟」). */
  titles?: readonly (string | null | undefined)[];
  /**
   * Where per-season catalog entries premiered on this series, by the entry's media ID, as
   * `withCatalogEntryPremieres` located them (ADR 0009). Like the seasons, they count only for a
   * target holding the series' TMDB ID, confirmed (`heldEntryPremiere`).
   */
  entryPremieres?: Readonly<Record<string, CatalogEntryPremiere>>;
}

/** The season structure, season names and titles of a series fetched from TMDB. */
export function tmdbSeasonStructure(fetched: TmdbMediaFetchResult): TmdbSeasonStructure {
  return {
    nativeId: fetched.externalIds.tmdb,
    seasons: fetched.snapshot.seasons,
    ...(fetched.seasonNames ? { seasonNames: fetched.seasonNames } : {}),
    titles: [fetched.snapshot.title, fetched.snapshot.originalTitle],
  };
}

/** A held TMDB series' season names and titles, for `tmdbSeasonNamePlacement` (#347). */
export interface TmdbSeasonNames {
  names: Readonly<Record<number, string>>;
  seriesTitles: readonly (string | null | undefined)[];
}

/** A per-season catalog entry (`mediaId`) placed on `season` of the other media from `firstEpisode`. */
export interface CatalogEntryRange {
  mediaId: string;
  season: number;
  firstEpisode: number;
}

export type AutoMergeEligibilityResult =
  | {
      eligible: true;
      sourceMediaId: string;
      targetMediaId: string;
      source: MergeCandidateMediaSnapshot;
      target: MergeCandidateMediaSnapshot;
      matchingExternalIds: Array<{ namespace: ExternalIdNamespace; nativeId: string }>;
      sharedCollections: Array<{ namespace: AssociationNamespaceRow; nativeId: string }>;
      /**
       * The shared platform collections that hold the placed source beside the target, as distinct
       * seasons (#499) or as parts of one season (#510): `mergeMediaInTx` keeps both sides'
       * segments there. Pass them on as `joinedSeasonCollections`.
       */
      joinedCollections: Array<{ namespace: AssociationNamespaceRow; nativeId: string }>;
      /**
       * Whether the pair matched by an IMDb/TVDB ID the target holds (`sharesHeldSeriesExternalId`,
       * #511): pass it on to `mergeMediaInTx` as `sharesSeriesExternalId`, which places alike.
       */
      sharesSeriesExternalId: boolean;
      /**
       * Whether the pair matched by an ID of the TMDB series the target holds (`matchesHeldSeriesId`,
       * #542): pass it on to `mergeMediaInTx`, which places alike.
       */
      matchedSeriesId: boolean;
      /**
       * Where an approved change request put the entry (#540), when that decided: pass it on to
       * `mergeMediaInTx`, which can't tell it from the two media.
       */
      approvedEntryPlacement?: ApprovedCatalogEntryPlacement;
      /**
       * The entry's verified range, or the episode gap it was placed in (#312), for
       * `mergeMediaInTx`'s targetSeason / targetEpisodeStart: pass it on, as the merge doesn't
       * place an entry in a gap by itself.
       */
      catalogEntryRange?: { season: number; firstEpisode: number };
      /** The target season the source's own season 1 lands on, or null when it doesn't move. */
      placedSeason: number | null;
      /**
       * Whether the source's year is not to be compared with the series' years: that season is one
       * TMDB doesn't date yet (`placesOnUndatedNamedSeason`, #576; a bare number, #590), or the
       * placement compared it with the first episode's (`placeNamedArcPart`, #629).
       */
      yearSettled: boolean;
      /**
       * The target's unconfirmed seed catalog entries the source entry contradicts (#317, #549),
       * for `mergeMediaInTx` to delist: pass them on as `displacedSeedAssociationIds`.
       */
      displacedSeedAssociationIds: string[];
    }
  | {
      eligible: false;
      blockReason: string;
      sourceMediaId?: string;
      targetMediaId?: string;
      details: Record<string, unknown>;
    };

function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

interface SeasonPlacementSide {
  baseline: BaselineSource | null;
  seasons: readonly SeasonSnapshot[];
  /**
   * The source's title: a season it names (「第二季」) is needed to place split parts. The target's:
   * a source titled so and a bare number may be its undated season of that number (#586).
   */
  title?: string | null;
  /** The source's original title, which may name the season where its title doesn't (#394). */
  originalTitle?: string | null;
  /**
   * The target's: whether its seasons are those of a series whose identity other evidence already
   * confirms, a TMDB ID the target (or another media) holds confirmed. Only then does an entry
   * whose episode count is still unknown place by the season its title names (#394).
   */
  confirmedSeries?: boolean;
  /**
   * The target's: whether it already holds one of the show's catalog entries mapped whole onto a
   * season split into parts (`holdsCatalogEntryInParts`, #338). The show then counts in parts, so
   * an entry naming no season may take its year's only season split into parts at any count
   * `isSplitEpisodeCount` accepts, not only at a multiple of its own.
   */
  countsInParts?: boolean;
  /**
   * The source's: whether it was matched to the target by an IMDb or TVDB ID the target holds
   * confirmed, beside its TMDB series (`sharesHeldSeriesExternalId`). Only then does a season its
   * title names place at a count TMDB splits into segments short of twice the entry's
   * (`namedSeasonInSegments`, #511).
   */
  sharesSeriesExternalId?: boolean;
  /**
   * The source's: whether it was matched to the target by an ID of the TMDB series the target holds
   * confirmed, its TMDB ID included (`matchesHeldSeriesId`). Only then does a season its title names
   * place where TMDB counts a few episodes more (`namedSeasonNearCount`, #542). When a merge sets it
   * to false, a season TMDB folds two of the show's into doesn't take the first of them either
   * (`isFirstRunOfRenumberedSeason`, #627).
   */
  matchedSeriesId?: boolean;
}

const SMALL_NUMERAL_REGEX = /^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/u;
const CN_DIGITS = "一二三四五六七八九";

/** 1–99 in Arabic or Chinese numerals (「二」「十一」「二十三」); null otherwise. */
export function parseSmallNumeral(raw: string): number | null {
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  const m = SMALL_NUMERAL_REGEX.exec(raw);
  if (!raw || !m) return null;
  const [, tens, ten, ones] = m;
  const digit = (c: string | undefined) => (c ? CN_DIGITS.indexOf(c) + 1 : 0);
  if (!ten) return tens && !ones ? digit(tens) : null;
  return (tens ? digit(tens) : 1) * 10 + digit(ones);
}

/** The season a title names: 「一年一度喜剧大赛 第二季」 → 2, 「Example Season 3」 → 3. */
export function titleSeasonNumber(title: string | null | undefined): number | null {
  if (!title) return null;
  const cn = /第\s*([0-9一二三四五六七八九十]{1,3})\s*季/u.exec(title);
  if (cn) return parseSmallNumeral(cn[1]!);
  const en = /\bseason\s*(\d{1,2})\b/iu.exec(title);
  if (en) return Number(en[1]);
  const suffix = titleSeasonSuffix(title);
  return suffix?.explicit ? suffix.season : null;
}

/**
 * A season number at the end of a title, and the title without it. `explicit` when the suffix
 * says 「season」 itself: 「第三季」, 「Season 3」, 「3rd season」 (古畑任三郎 3rd season). A bare
 * number (「深夜食堂3」, 「半妖倾城2」), 「S2」 or a roman numeral (「Ⅱ」) only may be one: 「1917」
 * and 「2046」 are titles, and a non-sequel may end in a digit too. Such a suffix is trusted only
 * where the catalog season of that number has the entry's air year and episode count (#325, #326).
 */
export interface TitleSeasonSuffix {
  base: string;
  season: number;
  explicit: boolean;
}

const ROMAN_SEASONS: Readonly<Record<string, number>> = {
  Ⅱ: 2,
  Ⅲ: 3,
  Ⅳ: 4,
  Ⅴ: 5,
  Ⅵ: 6,
  Ⅶ: 7,
  Ⅷ: 8,
  Ⅸ: 9,
  Ⅹ: 10,
  II: 2,
  III: 3,
  IV: 4,
};
const romanSeason = (raw: string): number | null => ROMAN_SEASONS[raw] ?? null;

const TITLE_SEASON_SUFFIXES: ReadonlyArray<{
  regex: RegExp;
  explicit: boolean;
  season: (raw: string) => number | null;
}> = [
  {
    regex: /^(.+?)\s*第\s*([0-9一二三四五六七八九十]{1,3})\s*季$/u,
    explicit: true,
    season: parseSmallNumeral,
  },
  { regex: /^(.+?)\s*\bseason\s*(\d{1,2})$/iu, explicit: true, season: Number },
  { regex: /^(.+?)\s*\b(\d{1,2})(?:st|nd|rd|th)\s+season$/iu, explicit: true, season: Number },
  { regex: /^(.*[^\d\s])\s*\bS0?(\d{1,2})$/u, explicit: false, season: Number },
  { regex: /^(.*\S)\s*([ⅡⅢⅣⅤⅥⅦⅧⅨⅩ])$/u, explicit: false, season: romanSeason },
  { regex: /^(.*\S)\s+(II|III|IV)$/u, explicit: false, season: romanSeason },
  { regex: /^(.*[^\d\s])\s*(\d{1,2})$/u, explicit: false, season: Number },
];

export function titleSeasonSuffix(title: string | null | undefined): TitleSeasonSuffix | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  for (const { regex, explicit, season: parse } of TITLE_SEASON_SUFFIXES) {
    const m = regex.exec(trimmed);
    if (!m) continue;
    const season = parse(m[2]!);
    const base = m[1]!.trim();
    if (base && season !== null && season > 0) return { base, season, explicit };
  }
  return null;
}

/**
 * How a catalog entry's own season 1 found its season in the target: the same air year and
 * episode count (#201), the only same-year season while it is still airing (#211), the only
 * same-year season whose count is the entry's split into parts (#225), the same-year season its
 * title names with one episode more than the entry (#291), or with one episode fewer for a later
 * season's entry placed on its own series (#386, `placeOwnCatalogEntryOnTmdbSeries`), the start of
 * the only season of a show its 「年番1」 title names (#317) or its premiere and count prove (#549),
 * or of a season TMDB folds two of the show's into (#627),
 * the season its title names in its air
 * year while its episode count is still unknown, on Douban (#394) or on TMDB, which has only
 * announced the season (#628), on a series other evidence confirms, the
 * season its title names with its episode count while TMDB doesn't date that season yet, on a
 * series other evidence confirms (#436), the season TMDB names as the entry is, with its count, a
 * year off the entry's (#433), the season its title names with its exact count a year off the
 * entry's, on a series other evidence confirms (#497), the segments an approved change request
 * gives the entry (#540), or a season a reviewer named on `MergeMedia` (#211).
 */
export type CatalogEntrySeasonRule =
  | "same_year_and_count"
  | "airing_same_year"
  | "split_episodes"
  | "trailing_extra_episode"
  | "one_episode_fewer"
  | "first_annual_part"
  | "named_season_unknown_count"
  | "named_season_undated_count"
  | "season_name_adjacent_year"
  | "named_season_adjacent_year"
  | "premiere_date"
  | "approved_segments"
  | "requested";

export interface CatalogEntrySeasonPlacement {
  season: number;
  rule: CatalogEntrySeasonRule;
  /**
   * `split_episodes`: the entry's own episode count, to tell segments covering it all apart.
   * `trailing_extra_episode`, `one_episode_fewer`, `first_annual_part`, and `requested` with
   * `episodeOffset`: the entry's count, where an open end stops.
   */
  entryEpisodes?: number;
  /**
   * `requested` only: the target season numbers the entry's episode n as n + episodeOffset, for a
   * 年番 the target numbers on from earlier years in one season (牧神记 年番2 → S1 E53–104, #241).
   */
  episodeOffset?: number;
  /**
   * `approved_segments` only: the linear segments an approved change request maps the entry with,
   * all on `season` (#540). The entry's own episode n is its position n: the source's segments go
   * where these put their episodes, and episodes these leave out (a special TMDB lists in season
   * 0) go nowhere.
   */
  approved?: readonly NormalizedSegment[];
  /**
   * Set when the entry's premiere date placed it (ADR 0009): that date and TMDB's air date of the
   * season's first episode. `rule` then says how its positions line up by the two counts:
   * `premiere_date` one to one, or `split_episodes`, `trailing_extra_episode`, `one_episode_fewer`
   * as those rules map them.
   */
  premiere?: {
    date: string;
    airDate: string;
    /** The premiere came this many days before episode 1: a preview TMDB doesn't list (#475). */
    leadInDays?: number;
  };
}

/** Below this an episode count is too small for a multiple of it to say anything. */
const MIN_SPLIT_ENTRY_EPISODES = 4;

/**
 * Whether a TMDB season's episode count is a catalog entry's count with each episode split into
 * parts: 「一年一度喜剧大赛 第二季」 lists 12 期 on Douban and 23 上/下 parts on TMDB (#225). That is
 * an integer multiple of the entry's count, or anything from about twice it (less one, for one
 * episode left whole) to three times it: Tencent splits each 期 into 上/中/下, some into two parts
 * and some into three (「脱口秀和Ta的朋友们 第二季」, 12 期 on Douban, 26 parts on TMDB, #338). A
 * count short of twice the entry's is not split: 「黑色五叶草 第二季」's 24 集 are not TMDB's 26 (#312).
 */
export function isSplitEpisodeCount(entryCount: number, tmdbCount: number): boolean {
  if (entryCount < MIN_SPLIT_ENTRY_EPISODES || tmdbCount <= entryCount) return false;
  return (
    tmdbCount % entryCount === 0 || (tmdbCount >= 2 * entryCount - 1 && tmdbCount <= 3 * entryCount)
  );
}

/**
 * Whether media holds one of its show's catalog entries mapped whole, non-linear, onto a season of
 * its own baseline: the mapping a `split_episodes` placement writes (#225, #338). Its show is then
 * known to count each of the entry's episodes in parts. The segment must cover its whole season:
 * open-ended, or ending at the season's last episode. A non-linear prefix (one cour's E1–2) says
 * nothing about how the season is counted.
 */
export function holdsCatalogEntryInParts(
  associations: readonly { namespace: string; segments: readonly NormalizedSegment[] }[],
  baseline: BaselineSource | null,
  seasons: readonly SeasonSnapshot[],
): boolean {
  const wholeSeason = (s: NormalizedSegment): boolean => {
    if (s.episodeEnd === null) return true;
    const count = seasons.find((x) => x.season === s.season)?.episodeCount;
    return count !== undefined && count > 0 && s.episodeEnd === count;
  };
  return associations.some(
    (a) =>
      isCatalogNamespace(a.namespace) &&
      a.segments.some(
        (s) =>
          s.baseline === baseline &&
          s.season > 0 &&
          s.nonLinear === true &&
          s.needsReview !== true &&
          s.episodeStart === 1 &&
          s.targetEpisodeStart === 1 &&
          wholeSeason(s),
      ),
  );
}

/**
 * Whether a TMDB season counts one episode more than a catalog entry of the same season: TMDB
 * numbers a season-end Christmas special or finale into the regular season, which Douban lists as
 * an entry of its own (「万物生灵 第二季」, 6 集 on Douban, 7 in TMDB S2 2021, #291). The entry is
 * then that season's E1–E(N); the extra last episode is not the entry's.
 */
export function isTrailingExtraEpisodeCount(entryCount: number, tmdbCount: number): boolean {
  return entryCount >= MIN_SPLIT_ENTRY_EPISODES && tmdbCount === entryCount + 1;
}

/**
 * Whether a TMDB season counts one episode fewer than a catalog entry of the same season: TMDB
 * lists a two-part episode as one where Douban counts two (「干杯酒吧 第九季」, 26 集 on Douban,
 * 25 in TMDB S9 1990, #386). Which of the entry's episodes TMDB folded is unknown.
 */
function isOneEpisodeFewerCount(entryCount: number, tmdbCount: number): boolean {
  return tmdbCount >= MIN_SPLIT_ENTRY_EPISODES && tmdbCount === entryCount - 1;
}

/**
 * Whether a placement makes the entry the season's E1–E(N): an open end stops at its own count.
 * `one_episode_fewer` too: its last episode then runs past the season's count, so the segment
 * stays flagged for review, its positions unverified.
 */
export function boundsOpenEndAtEntryCount(placement: CatalogEntrySeasonPlacement): boolean {
  return (
    placement.rule === "trailing_extra_episode" ||
    placement.rule === "one_episode_fewer" ||
    placement.rule === "first_annual_part"
  );
}

/** 「大主宰 年番1」 (or 「年番一」): the title names the first yearly part of a show. */
function namesFirstAnnualPart(title: string | null | undefined): boolean {
  const m = title ? /年番\s*([一二三四五六七八九十\d]+)\s*$/u.exec(title) : null;
  return m !== null && parseSmallNumeral(m[1]!) === 1;
}

/**
 * The source's own season 1 when the source is media built from one Douban/Bangumi entry and the
 * target has a baseline to move it onto; otherwise null.
 */
function catalogEntryOwnSeason(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): SeasonSnapshot | null {
  if ((source.baseline !== "douban" && source.baseline !== "bangumi") || !target.baseline)
    return null;
  const own = source.seasons.filter((s) => s.season > 0);
  return own.length === 1 && own[0]!.season === 1 ? own[0]! : null;
}

/**
 * A Douban/Bangumi entry calls itself season 1. When media built from one such entry merges into a
 * show, its season-1 positions are one regular season of that show:
 *
 * - the only regular season with the same air year and episode count (「权力的游戏 第三季」 → S3);
 * - failing that, the only regular season with the same air year at all, when TMDB lists fewer
 *   episodes than the entry: a season still airing (「奔跑吧·大湾区篇」, 8 on Douban, 3 aired on
 *   TMDB → 特别篇 S7);
 * - failing that, the same-year regular season the entry's title names, when its count is the
 *   entry's episodes split into parts (「一年一度喜剧大赛 第二季」, 12 期 on Douban, 23 上/下 on
 *   TMDB → S2), or, when the title names no season, the year's only regular season at an exact
 *   multiple of its count (「地球超新鲜」, 10 期 → TMDB S1's 20 上/下, #279), or at any split count
 *   when the target already holds another of the show's entries in parts (「脱口秀和Ta的朋友们」,
 *   10 期 → TMDB S1's 21 上/中/下, #338). Its positions no
 *   longer line up one to one, so the entry covers that whole season without positions;
 * - failing that, the same-year regular season the entry's title names, when TMDB counts one
 *   episode more there (「万物生灵 第二季」, 6 集 → TMDB S2's 7, the last a Christmas special,
 *   #291). The entry is that season's E1–E(N): an open end stops at its own last episode.
 * - failing that, the same-year season the entry's title names, when it is the target's last
 *   regular season and TMDB lists fewer episodes there than the entry: that season still airing
 *   beside an earlier season of the same year (「法警小队 第二季」, 12 集 → TMDB S2's 10 aired so
 *   far, beside S1's 13, both 2026, #371);
 * - failing that, for an entry whose title names a show's 「年番1」, the target's only regular
 *   season, when it started in the entry's year and counts more episodes: TMDB numbers the yearly
 *   parts on in one season (「大主宰 年番1」, 52 集 of 2023 → TMDB S1's 157 of 2023, #317). The
 *   entry is its E1–E(N), as above; the later 年番 follow from E(N+1) (#241).
 *
 * An entry whose episode count is still unknown (0: Douban lists none while a season airs) places
 * only by the season its title names (`namedSeasonUnknownCount`, #394). One whose title names its
 * season while TMDB lists that season's episodes undated places there at exactly its count, on a
 * confirmed series (`namedSeasonUndatedCount`, #436), or while TMDB lists no episode of it at all
 * (`namedSeasonAnnounced`, #628). One whose title names its season, at exactly
 * that season's count while TMDB dates it a year off the entry, places there on a confirmed series
 * when no other season could be it (`namedSeasonAdjacentYear`, #497). One titled as the confirmed
 * series and a bare number places on the undated season of that number, when no other season has
 * its count (`bareNumberedUndatedSeason`, #586).
 *
 * An entry whose title (or original title) names season N explicitly is never placed on another
 * season by its year and count alone (`same_year_and_count` for a single match,
 * `airing_same_year`, #517): 「字母积木 第二季」 (Alphablocks Season 2, 2012, 26 集) is not
 * tv:32037's S3 (2012, 26). The rules that go by the named season decide instead.
 *
 * Two same-year regular seasons at the entry's count go by the season its title (or original
 * title) names explicitly, when that is one of them (「新西游记 第六季」, 2018, 5 集 → tv:70123's S6,
 * though S5 is 2018 at 5 too, #448), or on a confirmed series by a bare trailing number from 2 on
 * (「少年有点酷2」, 2017, 12 集 → tv:136049's S2 beside S1, #457).
 *
 * Season 0 never matches, a show from another year never matches, and two same-year regular
 * seasons that neither the episode count nor the title's season can tell apart place nothing: a
 * wrong season is worse than a flagged one.
 */
export function placeCatalogEntrySeason(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const only = catalogEntryOwnSeason(source, target);
  if (!only || only.airYear == null) return null;
  if (only.episodeCount <= 0) return namedSeasonUnknownCount(only, source, target);
  // Before the year rules: 「…10」 (2026, 200 集) is not a longer S1 still airing (#586).
  const numbered = bareNumberedUndatedSeason(only, source, target);
  if (numbered) return numbered;
  const sameYear = target.seasons.filter((s) => s.season > 0 && s.airYear === only.airYear);
  const exact = sameYear.filter((s) => s.episodeCount === only.episodeCount);
  const otherThanNamed = namesOtherSeason(source);
  if (exact.length === 1) {
    if (!otherThanNamed(exact[0]!.season))
      return { season: exact[0]!.season, rule: "same_year_and_count" };
  } else if (exact.length > 0) {
    // Same-year seasons the count can't tell apart: the one the title (or original title) names
    // explicitly, when it is among them (「新西游记 第六季」, 2018, 5 集 → tv:70123's S6 beside S5,
    // both 2018 at 5, #448). On a series other evidence confirms, a bare trailing number from 2 on
    // names it too (「少年有点酷2」, 2017, 12 集 → tv:136049's S2 beside S1, both 2017 at 12, #457):
    // that season's year and count match the entry's, the condition a bare suffix needs (#326).
    // One naming none of them may be a season TMDB doesn't date yet (「持械入宋：第九季」, #551).
    const named = sameCountNamedSeason(source, target.confirmedSeries === true, only.episodeCount);
    return exact.some((s) => s.season === named)
      ? { season: named!, rule: "same_year_and_count" }
      : namedSeasonUndatedCount(only, source, target);
  }
  if (
    sameYear.length === 1 &&
    sameYear[0]!.episodeCount < only.episodeCount &&
    !otherThanNamed(sameYear[0]!.season)
  )
    return { season: sameYear[0]!.season, rule: "airing_same_year" };
  const named = titleSeasonNumber(source.title);
  const split = splitSeasonForEntry(only, sameYear, named, target.countsInParts === true);
  if (split)
    return { season: split.season, rule: "split_episodes", entryEpisodes: only.episodeCount };
  const trailing = sameYear.find(
    (s) => s.season === named && isTrailingExtraEpisodeCount(only.episodeCount, s.episodeCount),
  );
  if (trailing)
    return {
      season: trailing.season,
      rule: "trailing_extra_episode",
      entryEpisodes: only.episodeCount,
    };
  const regular = target.seasons.filter((s) => s.season > 0);
  // Several seasons of the entry's year, the one its title names still airing: TMDB lists fewer
  // episodes there than the entry, and it is the series' last regular season (「法警小队 第二季」,
  // 12 集 on Douban, 10 so far in TMDB S2 2026 beside S1's 13 of 2026, #371).
  const airingNamed = sameYear.find(
    (s) =>
      s.season === named &&
      s.episodeCount > 0 &&
      s.episodeCount < only.episodeCount &&
      s.season === Math.max(...regular.map((r) => r.season)),
  );
  if (airingNamed) return { season: airingNamed.season, rule: "airing_same_year" };
  if (
    namesFirstAnnualPart(source.title) &&
    regular.length === 1 &&
    sameYear.length === 1 &&
    sameYear[0]!.episodeCount > only.episodeCount
  )
    return {
      season: sameYear[0]!.season,
      rule: "first_annual_part",
      entryEpisodes: only.episodeCount,
    };
  return (
    namedSeasonUndatedCount(only, source, target) ??
    namedSeasonAnnounced(only, source, target) ??
    namedSeasonAdjacentYear(only, source, target) ??
    namedSeasonInSegments(only, source, target)
  );
}

/**
 * Where an entry goes whose title is the series' own title and a bare number N, while TMDB lists
 * season N undated (#586): 「觉醒伪神：神明弃我我自为神10」 (2026, 200 集) is tv:334468's S10 (200
 * episodes), though S2–S9 are undated too and only S1 (2026, 127) has a year. A bare number is
 * weaker than 「第N季」 (`namedSeasonUndatedCount`), so the title and the count must say more:
 *
 * - the title without its trailing number, from 2 on (not 「S2」 or a roman numeral), is exactly the
 *   title of the target, whose series is confirmed (`confirmedSeries`): 「1917」 is no series' title
 *   and a number, and 「银翼杀手2049」 names no season. Neither title names a season explicitly, nor
 *   does the original title end in another number;
 * - TMDB's season N has no air year and exactly the entry's count, at least four, which no other
 *   regular season has, dated or not;
 * - an earlier season is dated, none of them after the entry's year, and no later one before it.
 *
 * It is the same rule to every reader (`named_season_undated_count`), except that identity needs
 * the caller to compare titles without the number (`titleBeforeBareSeasonNumber`).
 */
function bareNumberedUndatedSeason(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const airYear = only.airYear;
  if (target.confirmedSeries !== true || airYear == null || !target.title) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const numbered = titleBeforeBareSeasonNumber(source.title);
  if (
    !numbered ||
    entryExplicitSeason(source) !== null ||
    entryNamedSeason(source) !== numbered.season ||
    normalizeTitleForComparison(numbered.base) !== normalizeTitleForComparison(target.title)
  )
    return null;
  const regular = target.seasons.filter((s) => s.season > 0);
  const counted = regular.filter((s) => s.episodeCount === only.episodeCount);
  if (counted.length !== 1 || counted[0]!.season !== numbered.season) return null;
  if (counted[0]!.airYear != null) return null;
  const dated = regular.filter((s) => s.airYear != null);
  return dated.some((s) => s.season < numbered.season) &&
    dated.every((s) => (s.season < numbered.season ? s.airYear! <= airYear : s.airYear! >= airYear))
    ? { season: numbered.season, rule: "named_season_undated_count" }
    : null;
}

/**
 * A title ending in a bare Arabic number from 2 on, spaced or not, and the title before it:
 * 「觉醒伪神：神明弃我我自为神10」 → 10. Null for 「S2」, a roman numeral, 「第二季」, and a title that is
 * a number (「1917」) or ends in one of more than two digits (「银翼杀手2049」).
 */
export function titleBeforeBareSeasonNumber(
  title: string | null | undefined,
): { base: string; season: number } | null {
  const suffix = titleSeasonSuffix(title);
  if (!suffix || suffix.explicit || suffix.season < 2) return null;
  if (!/^\s*\d{1,2}$/u.test(title!.trim().slice(suffix.base.length))) return null;
  return normalizeTitleForComparison(suffix.base).length >= 2
    ? { base: suffix.base, season: suffix.season }
    : null;
}

/**
 * A season of the first of several series that share a name, as Douban numbers them: 「斗罗大陆1
 * 第三季」 → 「斗罗大陆」, season 3 (#584). Only the series number 1: 「斗罗大陆2 绝世唐门」 is another
 * work, which has a name of its own on TMDB.
 */
export function firstSeriesSeasonTitle(
  title: string | null | undefined,
): { base: string; season: number } | null {
  const suffix = titleSeasonSuffix(title);
  if (!suffix?.explicit) return null;
  const base = /^(.*[^\d\s.])\s*1$/u.exec(suffix.base)?.[1];
  return base && normalizeTitleForComparison(base).length >= 2
    ? { base, season: suffix.season }
    : null;
}

/**
 * Whether a season is other than the one the entry's title (or original title) names explicitly
 * (#517): 「字母积木 第二季」 (Alphablocks Season 2, 2012, 26 集) is not tv:32037's S3 (2012, 26)
 * beside S2 (2011, 26), though only S3 shares its year and count. False for an entry naming none.
 */
function namesOtherSeason(source: SeasonPlacementSide): (season: number) => boolean {
  const named = entryExplicitSeason(source);
  return (season) => named !== null && season !== named;
}

/**
 * The season an entry's title and original title name explicitly (「第二季」, 「Season 2」), never by
 * a bare trailing number: null when neither names one, or the two name different seasons.
 */
function entryExplicitSeason(source: SeasonPlacementSide): number | null {
  const named = [source.title, source.originalTitle].flatMap((title) => {
    const n = titleSeasonNumber(title);
    return n === null ? [] : [n];
  });
  return named.length > 0 && named.every((n) => n === named[0]) ? named[0]! : null;
}

/**
 * The season that tells same-year seasons of the entry's count apart: the one its title (or
 * original title) names explicitly (#448), or, on a confirmed series and at least four episodes, a
 * bare trailing number or roman numeral from 2 on (`entryNamedSeason`, #457). An explicit season
 * wins over a bare one; null when the titles name different seasons.
 */
function sameCountNamedSeason(
  source: SeasonPlacementSide,
  confirmedSeries: boolean,
  episodeCount: number,
): number | null {
  const explicit = entryExplicitSeason(source);
  if (explicit !== null || !confirmedSeries || episodeCount < MIN_SPLIT_ENTRY_EPISODES)
    return explicit;
  return entryNamedSeason(source);
}

/**
 * Where an entry goes whose title names its season while TMDB lists that season's episodes but no
 * air date for them (#436): 「通灵之王 第二季」 (2023, 9 集) is tv:207799's S2 (9 episodes, none
 * dated) beside S1 (2022, 15). Every other rule needs the season's air year, so this one asks for
 * everything else (`named_season_undated_count`):
 *
 * - the title (or original title) names season N explicitly, from 2 on: a bare trailing number
 *   (「1917」) does not count;
 * - TMDB's season N has no air year, and exactly the entry's episode count, at least four;
 * - every regular season before N is dated, none after the entry's year, and no dated season after
 *   N is before it: the entry's year fits where TMDB puts season N. An earlier season may be
 *   undated too when the nearest dated seasons on both sides of N are of the entry's year, which
 *   leaves N no other (「持械入宋：第十季」, 2026, 100 集: tv:336651's S9 and S10 are undated between
 *   S8 and S11 of 2026, #551);
 * - the target's series is confirmed by other evidence (`confirmedSeries`), as the title alone
 *   names the season.
 *
 * A title naming no season, another count, a season TMDB dates (the year rules decide those), an
 * earlier season of a later year, or an unconfirmed series places nothing.
 */
function namedSeasonUndatedCount(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const airYear = only.airYear;
  if (target.confirmedSeries !== true || airYear == null) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const named = entryExplicitSeason(source);
  if (named === null || named < 2) return null;
  const regular = target.seasons.filter((s) => s.season > 0);
  const season = regular.find((s) => s.season === named);
  if (!season || season.airYear != null || season.episodeCount !== only.episodeCount) return null;
  const earlier = regular.filter((s) => s.season < named);
  const later = regular.filter((s) => s.season > named && s.airYear != null);
  const dated = earlier.filter((s) => s.airYear != null);
  const nearest = (list: readonly SeasonSnapshot[], pick: (...n: number[]) => number) =>
    list.find((s) => s.season === pick(...list.map((l) => l.season)))?.airYear;
  const bracketed = nearest(dated, Math.max) === airYear && nearest(later, Math.min) === airYear;
  return dated.length > 0 &&
    (dated.length === earlier.length || bracketed) &&
    dated.every((s) => s.airYear! <= airYear) &&
    later.every((s) => s.airYear! >= airYear)
    ? { season: named, rule: "named_season_undated_count" }
    : null;
}

/**
 * Where an entry goes whose title names its season, at exactly that season's episode count, while
 * TMDB dates that season a year off the entry (#497): 「海底小纵队 第三季」 (The Octonauts Season 3,
 * 2014, 20 集) is tv:37472's S3 (20 episodes from 2013-09, aired on into 2014). A season that
 * starts late in one year and runs into the next, or reaches China a year after its premiere, is
 * dated by its first episode on TMDB and by its Chinese run on Douban. Every other rule needs the
 * entry's own year, so this one asks for everything else (`named_season_adjacent_year`):
 *
 * - the title and original title name season N explicitly, from 2 on, and never different ones:
 *   a bare trailing number (「1917」) does not count;
 * - TMDB's season N is dated exactly one year before or after the entry, with exactly the entry's
 *   episode count, at least four;
 * - no other regular season is dated in the entry's year, none is undated or within a year of
 *   the entry at its count, and the seasons keep their order: every earlier season is dated no
 *   later than both years, every later dated season no earlier than season N. When the title and
 *   the original title both name season N, a season of the entry's year, at any count, does not
 *   stand in the way (#517): 「字母积木 第二季」 (Alphablocks Season 2, 2012, 26 集) is tv:32037's
 *   S2 (2011, 26), not S3 (2012, 26);
 * - the target's series is confirmed by other evidence (`confirmedSeries`), as the title alone
 *   names the season.
 *
 * A neighbouring season of the entry's year or count, two or more years apart, another count, a
 * bare number or an unconfirmed series places nothing: a same-titled show of another year, or a
 * season the entry's title numbers differently, is left as it is.
 */
function namedSeasonAdjacentYear(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const airYear = only.airYear;
  if (target.confirmedSeries !== true || airYear == null) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const named = entryExplicitSeason(source);
  if (named === null || named < 2) return null;
  const regular = target.seasons.filter((s) => s.season > 0);
  const season = regular.find((s) => s.season === named);
  if (
    !season ||
    season.airYear == null ||
    Math.abs(season.airYear - airYear) !== 1 ||
    season.episodeCount !== only.episodeCount
  )
    return null;
  const seasonYear = season.airYear;
  // Both the title and the original title naming season N say it is N on the show's own
  // numbering, which TMDB follows: a season of the entry's year is then not it, even at its count
  // (#517, 「字母积木 第二季」 / Alphablocks Season 2 beside tv:32037's S3 of its year).
  const namedTwice =
    titleSeasonNumber(source.title) === named && titleSeasonNumber(source.originalTitle) === named;
  const others = regular.filter((s) => s.season !== named);
  const conflicting = others.some((s) => {
    if (s.airYear === airYear) return !namedTwice;
    return (
      s.episodeCount === only.episodeCount &&
      (s.airYear == null || Math.abs(s.airYear - airYear) <= 1)
    );
  });
  const ordered = others.every((s) =>
    s.season < named
      ? s.airYear != null && s.airYear <= Math.min(seasonYear, airYear)
      : s.airYear == null || s.airYear >= seasonYear,
  );
  return !conflicting && ordered ? { season: named, rule: "named_season_adjacent_year" } : null;
}

/**
 * Where an entry goes whose title names its season, of its year, while TMDB counts that season in
 * segments short of twice the entry's episodes (#511): Douban counts 「海绵宝宝」's half-hour
 * episodes, TMDB the 11-minute shorts in them, two to an episode but a 22-minute special whole, so
 * 「海绵宝宝 第五季」 (2007, 20 集) is tv:387's S5 (2007, 36), and 「第十六季」 (2025, 13 集) S16
 * (2025, 22). `isSplitEpisodeCount` wants about twice the count or an exact multiple, which the
 * specials break. This places it whole and non-linear, as `split_episodes` does, only when:
 *
 * - the source was matched to the target by an IMDb or TVDB ID the target holds confirmed, beside
 *   the TMDB series (`sharesSeriesExternalId`): the series is the same by an ID, not by the title;
 * - the title and original title name season N explicitly (no bare trailing number), and TMDB's
 *   season N is dated in the entry's year;
 * - the entry has at least four episodes, and season N from one and a half to twice as many: fewer
 *   is another count of the same episodes (「黑色五叶草 第二季」's 24 against 26, #312), not segments.
 *
 * No shared ID, another year, a bare number, or a count outside that range places nothing here.
 */
function namedSeasonInSegments(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  if (source.sharesSeriesExternalId !== true || only.airYear == null) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const named = entryExplicitSeason(source);
  if (named === null || named < 1) return null;
  const season = target.seasons.find((s) => s.season === named);
  if (!season || season.airYear !== only.airYear) return null;
  const count = season.episodeCount;
  return 2 * count >= 3 * only.episodeCount && count <= 2 * only.episodeCount
    ? { season: named, rule: "split_episodes", entryEpisodes: only.episodeCount }
    : null;
}

/**
 * Whether the external ID the caller matched the pair by (`matchedExternalId`) is an IMDb or TVDB
 * ID the target holds confirmed, on a target whose seasons are a TMDB series it holds confirmed
 * (its baseline is TMDB) and whose fetched seasons (`structure`) are that series': the strong identity a season split into segments needs
 * (`namedSeasonInSegments`, #511). One media holds an external ID at a time, so the source can't
 * hold it too: exploration found it for the source (the series' IDs on TMDB) and the target holding
 * it, or the retry of that alert found it again.
 */
export function sharesHeldSeriesExternalId(
  matched: { namespace: string; nativeId: string } | null | undefined,
  target: {
    baseline: BaselineSource | null;
    externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[];
  },
  structure: TmdbSeasonStructure | null | undefined,
): boolean {
  if (!matched || (matched.namespace !== "imdb" && matched.namespace !== "tvdb")) return false;
  // The seasons the rule reads must be the TMDB series the target holds, confirmed: some other
  // confirmed TMDB ID beside the matched IMDb/TVDB ID is no evidence for these seasons.
  if (heldTmdbSeasons(target.externalIds, structure) === null) return false;
  const held = (namespace: string, nativeId?: string) =>
    target.externalIds.some(
      (e) =>
        e.namespace === namespace &&
        e.status === "confirmed" &&
        (nativeId === undefined || e.nativeId === nativeId),
    );
  return target.baseline === "tmdb" && held("tmdb") && held(matched.namespace, matched.nativeId);
}

/**
 * Whether the external ID the caller matched the pair by is one the target holds confirmed beside,
 * or as, the TMDB series the fetched seasons (`structure`) are (#542). Unlike
 * `sharesHeldSeriesExternalId`, the TMDB ID itself counts, and so does a target in the Douban or
 * Bangumi baseline: the rule reading it checks which season numbers the target uses.
 */
export function matchesHeldSeriesId(
  matched: { namespace: string; nativeId: string } | null | undefined,
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[],
  structure: TmdbSeasonStructure | null | undefined,
): boolean {
  if (!matched || !["tmdb", "imdb", "tvdb"].includes(matched.namespace)) return false;
  return (
    heldTmdbSeasons(externalIds, structure) !== null &&
    externalIds.some(
      (e) =>
        e.namespace === matched.namespace &&
        e.nativeId === matched.nativeId &&
        e.status === "confirmed",
    )
  );
}

/** Specials, a preview, a finale and split double episodes add this many at most (#542). */
const MAX_NEAR_COUNT_EXTRA = 5;

/**
 * Where an entry goes whose title names its season, of its year, while TMDB counts a few episodes
 * more there (#542): TMDB lists previews, finales and hour-long episodes split in two that Douban
 * doesn't count. 「明星大侦探之名侦探学院 第四季」 (2021, 12 期) is tv:114473's S4 (2021, 17),
 * 「查莉成长日记 第三季」 (2012, 21 集) tv:21641's S3 (2012, 23), 「密室大逃脱大神版 第三季」 (2021,
 * 12 期) tv:109096's S3 (2021, 14). Which episodes are the extra ones is unknown, so the entry
 * covers the whole season, non-linear, as `split_episodes` does. Only when:
 *
 * - the pair was matched by an ID of the series the target holds confirmed (`matchedSeriesId`);
 * - the title and original title end in season N, from 2 on, and name no other: not a bare number,
 *   nor a part of a season (「第三季 Part.2」);
 * - TMDB's season N is of the entry's year, and no other regular season of that year has exactly
 *   the entry's count, which would leave the number and the count at odds;
 * - the entry has at least four episodes; season N has at most five more, and less than half as
 *   many again. A wider gap may be two entries' episodes in one TMDB season. One TMDB counts fewer
 *   in is no case of this: those extra episodes would have no place in the season.
 *
 * `placeCatalogEntrySeasonWithTmdb` asks it last, and lets it only on a target whose season N is
 * TMDB's. Another confirmed entry already on season N blocks the merge there as any overlap does.
 */
function namedSeasonNearCount(
  source: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
): CatalogEntrySeasonPlacement | null {
  if (source.matchedSeriesId !== true) return null;
  const only = catalogEntryOwnSeason(source, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.airYear == null || only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const named = entryNamedLaterSeason(source);
  if (named === null) return null;
  const sameYear = tmdbSeasons.filter((s) => s.season > 0 && s.airYear === only.airYear);
  const season = sameYear.find((s) => s.season === named);
  if (!season || sameYear.some((s) => s.episodeCount === only.episodeCount)) return null;
  const extra = season.episodeCount - only.episodeCount;
  return extra > 0 && extra <= MAX_NEAR_COUNT_EXTRA && 2 * extra < only.episodeCount
    ? { season: named, rule: "split_episodes", entryEpisodes: only.episodeCount }
    : null;
}

/** The season N ≥ 2 the titles end in explicitly, naming no other: not 「第三季 Part.2」. */
function entryNamedLaterSeason(source: SeasonPlacementSide): number | null {
  const named = entryExplicitSeason(source);
  if (named === null || named < 2) return null;
  const endsInSeason = [source.title, source.originalTitle].every(
    (t) => titleSeasonNumber(t) === null || titleSeasonSuffix(t)?.explicit === true,
  );
  return endsInSeason ? named : null;
}

/**
 * Where a recorded entry goes on Douban/Bangumi-baseline media holding `tmdbSeasons`' series,
 * confirmed, when its title and its premiere name one season and only the counts disagree (#550).
 * 「雷蒙·斯尼奇的不幸历险 第二季」 (2018, 8 集 on Douban) premiered 2018-03-30, the day tv:65294's S2
 * (2018, 10) E1 aired. The counts are bound as `namedSeasonNearCount` binds them, and place alike:
 * the whole season, non-linear. Every regular season the media lists must be TMDB's, of the same
 * count and year, and season N one of them: its season numbers are then TMDB's. A preview (#475)
 * or a season Douban files under another subject proves nothing.
 */
export function placeRecordedEntryByNamedPremiere(
  entry: SeasonPlacementSide,
  mediaSeasons: readonly SeasonSnapshot[],
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
): CatalogEntrySeasonPlacement | null {
  if (premiere.firstEpisode !== 1 || premiere.leadInDays !== undefined || premiere.imdbConflict)
    return null;
  const regular = mediaSeasons.filter((s) => s.season > 0);
  if (!tmdbSeasonsExtend(regular, tmdbSeasons)) return null;
  const placement = namedSeasonNearCount({ ...entry, matchedSeriesId: true }, tmdbSeasons);
  if (placement?.season !== premiere.season || !regular.some((s) => s.season === premiere.season))
    return null;
  return { ...placement, premiere: { date: premiere.premiereDate, airDate: premiere.airDate } };
}

/**
 * Which episodes of the season its title names a recorded entry is, when it premiered with that
 * season's episode 2 (#626), on media as in `placeRecordedEntryByNamedPremiere`: TMDB opens the
 * season with a special aired earlier that Douban files as a subject of its own. 「超感猎杀 第二季」
 * (2017, 10 集) premiered 2017-05-05 with E2 of tv:61664's S2 (2016, 12), whose E1 is 「圣诞特别篇」
 * (2016-12-23, Douban 26926703) and E12 the finale of 2018-06-08: the entry is E2–11. The season's
 * year and count are the special's and the finale's too, so the air dates alone decide:
 *
 * - `episodes` is TMDB's whole season, and the entry's count, at least four, is exactly the batch
 *   that starts at E2: `BATCH_BREAK_DAYS` or more after E1, no such break inside it, and a dated
 *   episode as long after its last, or none;
 * - E2 aired in the entry's year, and no other regular season of that year has its count.
 *
 * `openerFiledApart` is whether Douban is known to file E1 under another subject: without that the
 * entry may count E1 itself, and the caller must not place it.
 */
export function placeRecordedEntryAfterOpener(
  entry: SeasonPlacementSide,
  mediaSeasons: readonly SeasonSnapshot[],
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
  episodes: SeasonEpisodeAirDates["episodes"],
): {
  season: number;
  episodeStart: number;
  episodeEnd: number;
  openerFiledApart: boolean;
} | null {
  if (premiere.firstEpisode !== 2 || premiere.leadInDays !== undefined) return null;
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.airYear == null || only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  if (entryNamedLaterSeason(entry) !== premiere.season) return null;
  const regular = mediaSeasons.filter((s) => s.season > 0);
  const season = regular.find((s) => s.season === premiere.season);
  if (!season || !tmdbSeasonsExtend(regular, tmdbSeasons)) return null;
  const rival = (s: SeasonSnapshot) =>
    s.season > 0 &&
    s.season !== season.season &&
    s.airYear === only.airYear &&
    s.episodeCount === only.episodeCount;
  if (tmdbSeasons.some(rival)) return null;

  const list = episodes.toSorted((a, b) => a.episode - b.episode);
  if (list.length !== season.episodeCount || list.some((e, i) => e.episode !== i + 1)) return null;
  const episodeEnd = only.episodeCount + 1;
  // E1 to the episode after the entry's last: all dated, breaking only on either side of the run.
  const around = list.slice(0, episodeEnd + 1);
  if (around.length < episodeEnd || around.some((e) => !e.airDate)) return null;
  if (Number(around[1]!.airDate!.slice(0, 4)) !== only.airYear) return null;
  for (let i = 1; i < around.length; i++) {
    const gap = daysBetween(around[i - 1]!.airDate!, around[i]!.airDate!);
    if (gap === null || gap < 0) return null;
    const outside = i === 1 || i === episodeEnd;
    if (gap >= BATCH_BREAK_DAYS !== outside) return null;
  }
  return {
    season: season.season,
    episodeStart: 2,
    episodeEnd,
    openerFiledApart: premiere.imdbConflict !== undefined,
  };
}

/**
 * The season an unreleased entry is that TMDB doesn't list yet (#550), on media holding
 * `tmdbSeasons`' series, confirmed; null when that is not certain. 「鱿鱼游戏：真人挑战赛 第三季」 (0 集,
 * 2027) on media listing tv:204082's S1–S2 is S3, not the S1 it calls itself. Only when its titles
 * end in season N, the media's regular seasons are exactly TMDB's 1 to N - 1, so the title counts
 * as TMDB does, and the entry has no episodes and is of a year after season N - 1's and not past.
 */
export function unlistedNextSeason(
  entry: SeasonPlacementSide,
  mediaSeasons: readonly SeasonSnapshot[],
  tmdbSeasons: readonly SeasonSnapshot[],
  now: Date,
): number | null {
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.episodeCount !== 0 || only.airYear == null) return null;
  const named = entryNamedLaterSeason(entry);
  if (named === null) return null;
  const regular = mediaSeasons.filter((s) => s.season > 0);
  const tmdb = tmdbSeasons.filter((s) => s.season > 0);
  if (regular.length !== tmdb.length || !tmdbSeasonsExtend(regular, tmdb)) return null;
  const last = tmdb.find((s) => s.season === named - 1);
  if (tmdb.length !== named - 1 || tmdb.some((s) => s.season >= named)) return null;
  return last?.airYear != null &&
    only.airYear > last.airYear &&
    only.airYear >= now.getUTCFullYear()
    ? named
    : null;
}

/**
 * The season an entry's title or original title names: 「我合成了全世界第3季」 → 3. A bare number or
 * roman numeral at the end (「喜人奇妙夜3」, `titleSeasonSuffix`) counts from 2 on. Null when
 * neither names one, or the two name different seasons.
 */
function entryNamedSeason(source: SeasonPlacementSide): number | null {
  const named = [source.title, source.originalTitle].flatMap((title) => {
    const explicit = titleSeasonNumber(title);
    if (explicit !== null) return [explicit];
    const suffix = titleSeasonSuffix(title);
    return suffix && suffix.season >= 2 ? [suffix.season] : [];
  });
  return named.length > 0 && named.every((n) => n === named[0]) ? named[0]! : null;
}

/**
 * Where an entry whose episode count is still unknown goes (#394): Douban lists 0 集 for a season
 * that has just started, so no count can match. 「我合成了全世界第3季」 (2026, 0 集) is tv:337644's
 * S3 (2026), though S2 aired in 2026 too: only the season its title (or original title) names
 * tells them apart. That season must be a regular season of the target in the entry's air year, or
 * one TMDB doesn't date yet when it is the series' last regular season and none before it aired
 * after the entry's year. As the title alone names it, the target's series must be confirmed by
 * other evidence (`confirmedSeries`). A title naming no season, another year, or a season the
 * target doesn't list places nothing (`named_season_unknown_count`).
 */
function namedSeasonUnknownCount(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const airYear = only.airYear;
  if (target.confirmedSeries !== true || airYear == null) return null;
  const named = entryNamedSeason(source);
  return named === null ? null : unknownCountSeason(named, airYear, target.seasons);
}

/**
 * Season `named` of `seasons` for an entry of `airYear` whose episode count is unknown: a regular
 * season of that air year, or one not dated yet when it is the last regular season and none
 * before it aired after `airYear` (`named_season_unknown_count`, #394).
 */
function unknownCountSeason(
  named: number,
  airYear: number,
  seasons: readonly SeasonSnapshot[],
): CatalogEntrySeasonPlacement | null {
  if (named < 1) return null;
  const regular = seasons.filter((s) => s.season > 0);
  const season = regular.find((s) => s.season === named);
  if (!season) return null;
  const placed = { season: named, rule: "named_season_unknown_count" as const };
  if (season.airYear != null) return season.airYear === airYear ? placed : null;
  const earlier = regular.filter((s) => s.season < named);
  return named === Math.max(...regular.map((s) => s.season)) &&
    earlier.every((s) => s.airYear != null && s.airYear <= airYear)
    ? placed
    : null;
}

/**
 * Where an entry goes whose title names the season TMDB has only announced: listed last, without a
 * date or a single episode, while Douban already gives the count it expects (#628). 「豺狼的日子
 * 第二季」 (The Day of the Jackal Season 2, 2027, 10 集) is tv:222766's S2 (undated, 0 episodes) after
 * S1 of 2024: no count of TMDB's differs from the entry's, it has none yet, so this is an unknown
 * count too (`named_season_unknown_count`). Only when:
 *
 * - the title, and the original title when there is one, end in the same explicit season N, from 2
 *   on: not a bare number (「X2」), nor a part of a season;
 * - TMDB's season N is the series' last regular one, with no air year and no episode, not even a
 *   placeholder: once TMDB counts any, only the entry's exact count places it
 *   (`namedSeasonUndatedCount`);
 * - every season from 1 to N - 1 is listed with episodes and a year, all before the entry's;
 * - the target's series is confirmed by other evidence (`confirmedSeries`).
 */
function namedSeasonAnnounced(
  only: SeasonSnapshot,
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): CatalogEntrySeasonPlacement | null {
  const airYear = only.airYear;
  if (target.confirmedSeries !== true || airYear == null || only.episodeCount <= 0) return null;
  const named = entryNamedLaterSeason(source);
  const titles = [source.title, ...(source.originalTitle?.trim() ? [source.originalTitle] : [])];
  if (named === null || titles.some((t) => titleSeasonNumber(t) !== named)) return null;
  const regular = target.seasons.filter((s) => s.season > 0);
  const season = regular.find((s) => s.season === named);
  if (!season || season.airYear != null || season.episodeCount !== 0) return null;
  const earlier = regular.filter((s) => s.season < named);
  return regular.length === named &&
    earlier.length === named - 1 &&
    earlier.every((s) => s.airYear != null && s.airYear < airYear && s.episodeCount > 0)
    ? { season: named, rule: "named_season_unknown_count" }
    : null;
}

/**
 * Whether an entry of unknown episode count sits on a later season of `seasons` that TMDB lists but
 * doesn't date yet (#576): 「沙丘：预言 第二季」 (2027, 0 集) on tv:90228's S2 (undated, 8 placeholder
 * episodes) after S1 of 2024. TMDB then has no year to compare with the entry's, and the years it
 * does list are those of earlier seasons, which say nothing against it: the year checks pass over
 * the difference. `placement` must be the one that rule made (`named_season_unknown_count`), which
 * wants a confirmed series, its last regular season, and every season before it dated, none after
 * the entry's year. Beyond that rule, the title and original title must end in that season's
 * explicit number, from 2 on (not 「X2」, nor a part of a season), and an earlier season must have
 * aired. `seasons` are the series' as TMDB lists them now. An entry whose count Douban gives already
 * sits there only while TMDB lists no episode of the season (`namedSeasonAnnounced`, #628).
 */
export function placesOnUndatedNamedSeason(
  entry: SeasonPlacementSide,
  placement: CatalogEntrySeasonPlacement | null,
  seasons: readonly SeasonSnapshot[] | null,
): boolean {
  if (placement?.rule !== "named_season_unknown_count" || placement.season < 2 || !seasons)
    return false;
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons });
  if (!only || only.airYear == null) return false;
  if (only.episodeCount > 0)
    return (
      namedSeasonAnnounced(only, entry, { baseline: "tmdb", seasons, confirmedSeries: true })
        ?.season === placement.season
    );
  if (entryExplicitSeason(entry) !== placement.season) return false;
  const titles = [entry.title, entry.originalTitle];
  if (titles.some((t) => titleSeasonNumber(t) !== null && !titleSeasonSuffix(t)?.explicit))
    return false;
  if (!seasons.some((s) => s.season > 0 && s.season < placement.season)) return false;
  const season = seasons.find((s) => s.season === placement.season);
  return (
    season !== undefined &&
    season.airYear == null &&
    unknownCountSeason(placement.season, only.airYear, seasons) !== null
  );
}

/**
 * Whether an entry sits on the undated season that the bare number after the series' own title
 * names (`bareNumberedUndatedSeason`, #586). As for `placesOnUndatedNamedSeason`, the years TMDB
 * lists are those of other seasons and say nothing against the entry's (#590): 「X10」 (2026, 200
 * 集) on S10 (undated, 200) after S1 of 2023.
 */
function placesOnUndatedNumberedSeason(
  entry: SeasonPlacementSide,
  placement: CatalogEntrySeasonPlacement | null,
  seasons: readonly SeasonSnapshot[] | null,
  seriesTitle: string | null | undefined,
): boolean {
  if (placement?.rule !== "named_season_undated_count" || !seasons) return false;
  const series: SeasonPlacementSide = {
    baseline: "tmdb",
    seasons,
    title: seriesTitle,
    confirmedSeries: true,
  };
  const only = catalogEntryOwnSeason(entry, series);
  return (
    only !== null && bareNumberedUndatedSeason(only, entry, series)?.season === placement.season
  );
}

/**
 * The same-year regular season a catalog entry is split into parts on (#225, #279). A season the
 * entry's title names must be that season, at about twice its count or a multiple of it. An entry
 * naming no season lands only on the year's one regular season, at an exact multiple of its count:
 * 「地球超新鲜」 (2025, 10 期) is TMDB S1 (2025, 20 上/下). About twice is not enough there: TMDB
 * may have folded two cours into one season (「咒术回战」, 24 on Douban, 47 in TMDB S1 2020). Nor is
 * a year with several regular seasons, which the count alone can't tell apart. Only a target that
 * already holds another of the show's entries in parts (`countsInParts`) says the show is counted
 * in parts, not in cours: 「脱口秀和Ta的朋友们」 (2024, 10 期) is TMDB S1 (2024, 21 上/中/下) beside
 * 「第三季」's 10 期 on S3's 22 parts (#338).
 */
function splitSeasonForEntry(
  entry: SeasonSnapshot,
  sameYear: readonly SeasonSnapshot[],
  named: number | null,
  countsInParts: boolean,
): SeasonSnapshot | null {
  if (named !== null)
    return (
      sameYear.find(
        (s) => s.season === named && isSplitEpisodeCount(entry.episodeCount, s.episodeCount),
      ) ?? null
    );
  const sole = sameYear.length === 1 ? sameYear[0]! : null;
  return sole &&
    isSplitEpisodeCount(entry.episodeCount, sole.episodeCount) &&
    (countsInParts || sole.episodeCount % entry.episodeCount === 0)
    ? sole
    : null;
}

export function catalogEntrySeasonInTarget(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): number | null {
  return placeCatalogEntrySeason(source, target)?.season ?? null;
}

/**
 * Whether TMDB's season structure agrees with every season the media lists: the same numbers,
 * episode counts and air years. TMDB may list more seasons; it may not contradict one.
 */
function tmdbSeasonsExtend(
  own: readonly SeasonSnapshot[],
  tmdb: readonly SeasonSnapshot[],
): boolean {
  return own.every((s) =>
    tmdb.some(
      (t) =>
        t.season === s.season &&
        t.episodeCount === s.episodeCount &&
        (t.airYear ?? null) === (s.airYear ?? null),
    ),
  );
}

/** Whether a target lists regular seasons 1 to `season`, each as TMDB does. */
function listsTmdbSeasonsThrough(
  target: SeasonPlacementSide,
  season: number,
  tmdb: readonly SeasonSnapshot[],
): boolean {
  const through = target.seasons.filter((s) => s.season > 0 && s.season <= season);
  return new Set(through.map((s) => s.season)).size === season && tmdbSeasonsExtend(through, tmdb);
}

/** Media built from one Douban/Bangumi entry: its baseline's only regular season is that entry's. */
function isOneCatalogEntry(side: SeasonPlacementSide): boolean {
  if (side.baseline !== "douban" && side.baseline !== "bangumi") return false;
  const regular = side.seasons.filter((s) => s.season > 0);
  return regular.length === 1 && regular[0]!.season === 1;
}

// A structural delimiter between a title and its subtitle; a bare space is none (「Example: Another
// World」's subtitle is 「Another World」, not 「World」).
const SUBTITLE_DELIMITER = /\s*(?:[：:·・—–]+|\s-\s)\s*/u;

/**
 * The comparable forms of a TMDB season name: the name, and the name without the series' title in
 * front of it (「大军师司马懿之军师联盟：虎啸龙吟」 → 「虎啸龙吟」). A generic name (「第 2 季」,
 * 「Season 2」, 「特别篇」) names no season by itself, nor does one that numbers its season
 * (`numberedSeasonName` compares those).
 */
function seasonNameKeys(name: string, seriesTitles: readonly string[]): string[] {
  if (titleSeasonNumber(name) !== null || /^(?:specials?|特别篇|特別篇)$/iu.test(name.trim()))
    return [];
  const full = normalizeTitleForComparison(name);
  const keys = new Set([full]);
  for (const series of seriesTitles) {
    if (full.length > series.length && full.startsWith(series)) keys.add(full.slice(series.length));
  }
  return [...keys].filter((k) => k.length >= 2);
}

/**
 * A TMDB season name that numbers its season before a subtitle of its own (#435): 「第 5 季 夏篇」 →
 * season 5, 「夏篇」; 「第 5 季 · 无限流季」 → 5, 「无限流季」; 「Season 2: Summer」 → 2, 「Summer」. The
 * subtitle is compared normalized, punctuation aside, and must be two characters or more and name
 * no season itself. A bare 「第 5 季」 has no subtitle.
 */
function numberedSeasonName(name: string): { season: number; subtitle: string } | null {
  const m =
    /^\s*第\s*([0-9一二三四五六七八九十]{1,3})\s*季(.*)$/u.exec(name) ??
    /^\s*season\s*(\d{1,2})\b(.*)$/iu.exec(name);
  if (!m) return null;
  const season = parseSmallNumeral(m[1]!);
  const rest = m[2]!;
  if (season === null || season < 1 || titleSeasonNumber(rest) !== null) return null;
  const subtitle = normalizeTitleForComparison(rest);
  return subtitle.length >= 2 ? { season, subtitle } : null;
}

/**
 * An entry title that numbers its season before a subtitle, as Douban writes 「晚酌的流派5：夏篇」 or
 * 「某剧 第五季：夏篇」 (#435): the season (an explicit 「第N季」, or a number ending the part before
 * the subtitle's structural delimiter), the subtitle, normalized, and the title before both.
 * 「某剧 第五季 夏篇」 needs no delimiter: the explicit season ends the title's first part.
 */
function numberedEntryTitle(
  title: string,
): { season: number; subtitle: string; base: string } | null {
  const delimiter = SUBTITLE_DELIMITER.exec(title);
  let head: string;
  let rest: string;
  if (delimiter && delimiter.index > 0) {
    head = title.slice(0, delimiter.index);
    rest = title.slice(delimiter.index + delimiter[0].length);
  } else {
    const m = /^(.*?第\s*[0-9一二三四五六七八九十]{1,3}\s*季)\s+(\S.*)$/u.exec(title);
    if (!m) return null;
    head = m[1]!;
    rest = m[2]!;
  }
  const suffix = titleSeasonSuffix(head);
  if (!suffix || titleSeasonNumber(rest) !== null) return null;
  const subtitle = normalizeTitleForComparison(rest);
  return subtitle.length >= 2 ? { season: suffix.season, subtitle, base: suffix.base } : null;
}

/**
 * Whether an entry's title is TMDB's season `name`, and if so what the title says before the
 * season's name:
 *
 * - the title, its whole subtitle after its first structural delimiter (「大军师司马懿：虎啸龙吟」 →
 *   「虎啸龙吟」, 「Example: Another World」 → 「Another World」), or what follows the series' title
 *   it starts with, equal in full to the name or to the name without the series' title before it
 *   (`seasonNameKeys`). Never a last word alone: 「军师联盟 精华版」 is not 「军师联盟」.
 * - for a name numbering its season before its own subtitle (「第 5 季 夏篇」, #435), a title
 *   numbering the same season before the same subtitle (`numberedEntryTitle`): 「晚酌的流派5：夏篇」;
 *   「秋・冬篇」 is 「秋冬篇」. The number alone (「晚酌的流派5」) or the subtitle alone (「夏篇」, which
 *   TMDB's 「第 4 季 夏篇」 has too) is not that season.
 *
 * Returns that leading title ("" when the whole title is the name), or null when it isn't the name.
 */
function seasonNameTitleBase(
  title: string | null | undefined,
  name: string,
  seriesTitles: readonly string[],
): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const numbered = numberedSeasonName(name);
  if (numbered) {
    const entry = numberedEntryTitle(trimmed);
    return entry && entry.season === numbered.season && entry.subtitle === numbered.subtitle
      ? entry.base
      : null;
  }
  const keys = new Set(seasonNameKeys(name, seriesTitles));
  if (keys.size === 0) return null;
  const full = normalizeTitleForComparison(trimmed);
  if (keys.has(full)) return "";
  const delimiter = SUBTITLE_DELIMITER.exec(trimmed);
  if (
    delimiter &&
    delimiter.index > 0 &&
    keys.has(normalizeTitleForComparison(trimmed.slice(delimiter.index + delimiter[0].length)))
  )
    return trimmed.slice(0, delimiter.index);
  for (const series of seriesTitles) {
    if (
      full.length > series.length &&
      full.startsWith(series) &&
      keys.has(full.slice(series.length))
    )
      return series;
  }
  return null;
}

/** A held TMDB series' titles, normalized for comparison. */
function normalizedSeriesTitles(tmdbNames: TmdbSeasonNames): string[] {
  return tmdbNames.seriesTitles.flatMap((t) => {
    const n = t ? normalizeTitleForComparison(t) : "";
    return n ? [n] : [];
  });
}

/**
 * The TMDB season whose own name (`seasons[].name`) is a Douban/Bangumi entry's title or its
 * subtitle (`seasonNameTitleBase`), in the entry's air year (#347). Douban lists some shows one
 * entry per season under the season's subtitle, as TMDB names its seasons: tv:72311's S1 「军师联盟」
 * (2017, 42 集) and S2 「虎啸龙吟」 (2017, 44 集); tv:243691's S1 「何百芮的地狱毒白」 (2024, 13) and
 * S2 「何百芮的地狱恋曲」 (2026, 12); tv:202396's S6 「第 5 季 夏篇」 and S7 「第 5 季 秋冬篇」 (both
 * 2026, 10), Douban's 「晚酌的流派5：夏篇」 and 「晚酌的流派5：秋・冬篇」 (#435). The season must have
 * the entry's episode count, or fewer when it is the series' last regular season, still airing.
 *
 * For an entry merging in (`adjacentYear`), a name that matches settles the season, so its year
 * may be one off the entry's when its count is exactly the entry's, at least four
 * (`season_name_adjacent_year`, #433): Douban dates 「快乐再出发·山海季」 (12 集) 2024 by its
 * trailer, TMDB dates tv:205594's S3 「山海季」 (12) by its first episode, 2025-01. A count that
 * differs then places nothing, nor does anything two years or more apart. A target's own entry,
 * which moves with nothing else merging in to vouch for it, keeps to its year.
 *
 * A name that is only part of the title, two seasons of one name, another year or another count
 * place nothing: a same-titled film, special or remake is not that season.
 */
export function tmdbSeasonNamePlacement(
  entry: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames,
  adjacentYear = false,
): CatalogEntrySeasonPlacement | null {
  if (!isOneCatalogEntry(entry)) return null;
  const only = entry.seasons.find((s) => s.season === 1)!;
  if (only.airYear == null || only.episodeCount <= 0) return null;
  const series = normalizedSeriesTitles(tmdbNames);
  const regular = tmdbSeasons.filter((s) => s.season > 0);
  // Seasons matching any of the title's forms: more than one, by whichever form, places nothing.
  const named = regular.filter((s) => {
    const name = tmdbNames.names[s.season];
    return name !== undefined && seasonNameTitleBase(entry.title, name, series) !== null;
  });
  if (named.length !== 1) return null;
  const season = named[0]!;
  if (season.airYear == null) return null;
  if (season.airYear !== only.airYear)
    return adjacentYear &&
      Math.abs(season.airYear - only.airYear) === 1 &&
      season.episodeCount === only.episodeCount &&
      only.episodeCount >= MIN_SPLIT_ENTRY_EPISODES
      ? { season: season.season, rule: "season_name_adjacent_year" }
      : null;
  if (season.episodeCount === only.episodeCount)
    return { season: season.season, rule: "same_year_and_count" };
  const last = Math.max(...regular.map((s) => s.season));
  return season.season === last && season.episodeCount < only.episodeCount
    ? { season: season.season, rule: "airing_same_year" }
    : null;
}

/**
 * The entry's titles without the TMDB name of the season it was placed on (#433, #435), as
 * `titlesWithoutPlacedSeasonNumber` leaves out a sequel number: 「守护解放西·传承季」 is 「守护解放西」
 * on tv:103397's S8 「传承季」, 「晚酌的流派5：夏篇」 is 「晚酌的流派」 on tv:202396's S6 「第 5 季 夏篇」.
 * Only the placed season's own name is left out, and only in a form `seasonNameTitleBase` matches:
 * a title only partly a season's name, or naming another season, keeps all of it.
 */
export function titlesWithoutPlacedSeasonName(
  titles: readonly (string | null | undefined)[],
  season: number | null,
  tmdbNames: TmdbSeasonNames | null,
): string[] {
  if (season === null || season < 1 || !tmdbNames) return [];
  const name = tmdbNames.names[season];
  if (name === undefined) return [];
  const series = normalizedSeriesTitles(tmdbNames);
  return titles.flatMap((raw) => {
    const base = seasonNameTitleBase(raw, name, series)?.trim();
    return base && normalizeTitleForComparison(base).length >= 2 ? [base] : [];
  });
}

/**
 * Whether a per-season entry's title is the name TMDB gives season `season` of the series, and of no
 * other regular season (#527): the whole name (「奇妙萌可之奇迹公主」, tv:136915's S7), or the series'
 * title, that season's number if any, and the name, joined by 「之」 or punctuation
 * (「星学院3之潘朵拉秘境」, tv:127946's S3 「潘朵拉秘境」). A generic name (「第 2 季」, 「特别篇」), a bare
 * year or number, or a name under four characters without the series' title is no such name.
 */
export function isTitlePlacedSeasonName(
  title: string | null | undefined,
  season: number,
  tmdbNames: TmdbSeasonNames,
): boolean {
  const full = title ? normalizeTitleForComparison(title) : "";
  if (!full) return false;
  const series = normalizedSeriesTitles(tmdbNames);
  const bare = (text: string) => text.replace(/^之/u, "");
  const isNamed = (n: number, name: string) => {
    const keys = seasonNameKeys(name, series).filter((k) => !/^\d+$/u.test(k));
    if (keys.length === 0) return false;
    if (full === normalizeTitleForComparison(name) && full.length >= 4) return true;
    const subtitles = new Set(keys.map(bare).filter((k) => k.length >= 2));
    return series.some((s) => {
      if (s.length < 2 || !full.startsWith(s)) return false;
      const rest = full.slice(s.length);
      if (subtitles.has(bare(rest))) return true;
      const numbered = /^(?:第([0-9一二三四五六七八九十]{1,3})季|(\d{1,2}))(.+)$/u.exec(rest);
      return (
        numbered !== null &&
        parseSmallNumeral(numbered[1] ?? numbered[2]!) === n &&
        subtitles.has(bare(numbered[3]!))
      );
    });
  };
  const named = Object.entries(tmdbNames.names).filter(
    ([n, name]) => Number(n) > 0 && isNamed(Number(n), name),
  );
  return named.length === 1 && Number(named[0]![0]) === season;
}

/**
 * Whether a per-season entry's title is the series' own title with the season number and subtitle
 * that TMDB's name for season `season`, and for no other regular season, carries (#583):
 * 「晚酌的流派5：秋・冬篇」 is tv:202396 「晚酌的流派」's S7 「第 5 季 秋冬篇」. TMDB splits the show's
 * fifth season in two, so the number in the title is not TMDB's (`season`); the season's own name
 * says which one it is. A number or subtitle alone, or another title before them, is no such name.
 */
export function isTitleNumberedSeasonName(
  title: string | null | undefined,
  season: number,
  tmdbNames: TmdbSeasonNames,
): boolean {
  const entry = title ? numberedEntryTitle(title.trim()) : null;
  if (!entry) return false;
  const base = normalizeTitleForComparison(entry.base);
  if (base.length < 2 || !normalizedSeriesTitles(tmdbNames).includes(base)) return false;
  const named = Object.entries(tmdbNames.names).filter(([n, name]) => {
    const numbered = Number(n) > 0 ? numberedSeasonName(name) : null;
    return numbered?.season === entry.season && numbered.subtitle === entry.subtitle;
  });
  return named.length === 1 && Number(named[0]![0]) === season;
}

/** `structure`'s season names when the media's external IDs hold its TMDB ID, confirmed; else null. */
export function heldTmdbSeasonNames(
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[],
  structure: TmdbSeasonStructure | null | undefined,
): TmdbSeasonNames | null {
  if (!structure?.seasonNames || !heldTmdbSeasons(externalIds, structure)) return null;
  return { names: structure.seasonNames, seriesTitles: structure.titles ?? [] };
}

/**
 * The TMDB season a target built from one later season's Douban/Bangumi entry is itself (#272).
 * 「福尔摩斯：基本演绎法 第七季」 holds the whole series' TMDB ID (tv:1415), but its seasons list
 * only its own Douban entry as season 1 (2019, 13 集): TMDB's season 7. The season its title names
 * must have the entry's air year on TMDB, and its episode count or that count split into parts
 * (#279): 「地球超新鲜 第二季」 lists 10 期 of 2026, TMDB's season 2 has 20 上/下 of 2026. So does
 * one episode more on TMDB (#291): 「猜猜我有多爱你 第二季」 lists 26 集 of 2015, TMDB's season 2 has
 * 27. Anything less places nothing.
 *
 * A title ending in a bare number or a roman numeral (「半妖倾城2」, `titleSeasonSuffix`) names
 * that season only when TMDB's season of that number has the entry's air year and exactly its
 * episode count, at least four (#325): 「1917」 or 「2046」 is a title, not a season.
 *
 * An entry whose episode count is still unknown (0 集 while it airs, #435) goes on the season its
 * title names explicitly (「密室大逃脱大神版 第八季」 → tv:109096's S8, 2026), from 2 on, by the rule
 * an incoming entry of unknown count follows (`named_season_unknown_count`, #394): that season in
 * the entry's air year, or not dated yet as the series' last regular season after none of a later
 * year. Only when the caller vouches for the series (`confirmedSeries`): the target holds its TMDB
 * ID, confirmed. A bare trailing number, or no confirmed series, places nothing.
 */
export function placeTargetCatalogEntryOnTmdb(
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null = null,
  confirmedSeries = false,
): CatalogEntrySeasonPlacement | null {
  const only = catalogEntryOwnSeason(target, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.airYear == null) return null;
  // 「第三季 Part 2」 is not its season from episode 1 (`placeNamedSeasonPart`, #548).
  if (entryNamedSeasonPart(target)) return null;
  if (only.episodeCount <= 0) {
    const explicit = titleSeasonNumber(target.title);
    // The original title must not name another season (「某剧 第三季」 / 「某剧 第二季」).
    return confirmedSeries &&
      explicit !== null &&
      explicit >= 2 &&
      entryNamedSeason(target) === explicit
      ? unknownCountSeason(explicit, only.airYear, tmdbSeasons)
      : null;
  }
  const explicit = titleSeasonNumber(target.title);
  const named = explicit ?? titleSeasonSuffix(target.title)?.season ?? null;
  // A title naming no season may still be one season's TMDB name (「何百芮的地狱恋曲」, #347).
  if (!named) return tmdbNames ? tmdbSeasonNamePlacement(target, tmdbSeasons, tmdbNames) : null;
  const tmdb = tmdbSeasons.find((s) => s.season === named);
  if (!tmdb || tmdb.airYear !== only.airYear) return null;
  if (tmdb.episodeCount === only.episodeCount)
    return explicit !== null || only.episodeCount >= MIN_SPLIT_ENTRY_EPISODES
      ? { season: named, rule: "same_year_and_count" }
      : null;
  if (explicit === null) return null;
  if (isSplitEpisodeCount(only.episodeCount, tmdb.episodeCount))
    return { season: named, rule: "split_episodes", entryEpisodes: only.episodeCount };
  return isTrailingExtraEpisodeCount(only.episodeCount, tmdb.episodeCount)
    ? { season: named, rule: "trailing_extra_episode", entryEpisodes: only.episodeCount }
    : null;
}

/**
 * The season of its own TMDB series that media built from one later season's Douban/Bangumi entry
 * is, once it holds that series' TMDB ID (#386). Merges place such a target only when another
 * entry merges in (`placeTargetCatalogEntryOnTmdb`, #272); until then its own entry sits on its
 * series as `season 1`, and the series' real season-1 entry can't merge in beside it. This places
 * it by itself, on the rules of `placeTargetCatalogEntryOnTmdb`, and two more that need the series'
 * ID to be the entry's own:
 *
 * - a season the title names, in the entry's air year, with one episode fewer on TMDB
 *   (`one_episode_fewer`): 「干杯酒吧 第九季」 lists 26 集 of 1990, tv:141's S9 has 25;
 * - for a title naming no season and no TMDB season named as it (`tmdbSeasonNamePlacement`), the
 *   series' only regular season of the entry's air year and episode count (at least four), when
 *   that is not season 1 and TMDB's season 1 aired in another year: 「魔鬼的计谋：死亡重启」 (2026, 14) is
 *   tv:214582's S3 (2026, 14) beside S1 (2023, 12) and S2 (2025, 12). A title ending in a bare
 *   number (「深夜食堂3」) names its season already and places nowhere else.
 *
 * Another year, a count further off (and not the entry's in parts), two seasons of the year and
 * count, or a season 1 of the entry's year place nothing: a namesake is not a later season. An
 * entry of unknown count (0) places only by `placeTargetCatalogEntryOnTmdb`'s rule for it, when the
 * caller vouches that the media holds the series' TMDB ID, confirmed (`confirmedSeries`, #435).
 */
export function placeOwnCatalogEntryOnTmdbSeries(
  entry: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null = null,
  confirmedSeries = false,
): CatalogEntrySeasonPlacement | null {
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.airYear == null || entryNamedSeasonPart(entry)) return null;
  const placed = placeTargetCatalogEntryOnTmdb(entry, tmdbSeasons, tmdbNames, confirmedSeries);
  if (placed || only.episodeCount <= 0) return placed;
  const explicit = titleSeasonNumber(entry.title);
  if (explicit !== null) {
    const tmdb = tmdbSeasons.find((s) => s.season === explicit);
    return tmdb &&
      explicit > 0 &&
      tmdb.airYear === only.airYear &&
      isOneEpisodeFewerCount(only.episodeCount, tmdb.episodeCount)
      ? { season: explicit, rule: "one_episode_fewer", entryEpisodes: only.episodeCount }
      : null;
  }
  if (titleSeasonSuffix(entry.title) !== null || only.episodeCount < MIN_SPLIT_ENTRY_EPISODES)
    return null;
  const first = tmdbSeasons.find((s) => s.season === 1);
  if (!first || first.airYear == null || first.airYear === only.airYear) return null;
  const exact = tmdbSeasons.filter(
    (s) => s.season > 0 && s.airYear === only.airYear && s.episodeCount === only.episodeCount,
  );
  return exact.length === 1 && exact[0]!.season > 1
    ? { season: exact[0]!.season, rule: "same_year_and_count" }
    : null;
}

export type PremierePlacementResult =
  | { placement: CatalogEntrySeasonPlacement }
  | { refused: { reason: string; details: Record<string, unknown> } }
  | null;

/**
 * Where an entry goes by its premiere date (ADR 0009): the season of its TMDB series whose first
 * episode aired on that date. Only a premiere on episode 1 decides here: a start further in is left
 * to the rules that check what comes before it (a 年番's verified range, #241; an episode gap,
 * #312), and so is a premiere Douban dates before TMDB's on another season's episode (「新西游记
 * 第六季」 premiered a week before TMDB's S6, on S5 E5, and its title places it). A premiere on no
 * episode, days before one season's episode 1, is that season's preview (`leadInDays`, #475): its
 * count lines up by `leadInCountRule` alone, never one to one. Otherwise the two counts say how
 * the entry's positions line up on that season: one to one
 * (`premiere_date`) when they agree, the entry's count is unknown, or TMDB lists fewer (still
 * airing); as `trailing_extra_episode` when TMDB counts one more, `split_episodes` when TMDB counts
 * its episodes in parts, `one_episode_fewer` when TMDB counts exactly one fewer. When none of these
 * fits and TMDB numbers several seasons on in the series' only one, `first_annual_part` when the
 * entry is exactly its first air batch (`isFirstBatchOfOnlySeason`, #549). Any other count places
 * nothing here. A count off only by placeholders TMDB lists after a finished season's finale
 * is compared without them (`CatalogEntryPremiere.seasonEpisodes`, #464).
 *
 * Refused, so that nothing places and no other rule is tried, when a season the entry's title or
 * original title names explicitly (「第六季」, not a bare trailing number) is another one, counted
 * from the season the show took its title's name when TMDB's season names show a rename
 * (`renamedSeasonNumber`, #464: 「中国新说唱 第一季」 is S2 「中国新说唱2018」 after 「中国有嘻哈」), or Douban
 * files that season's first episode under another subject (`imdbConflict`). A title's season may
 * well differ from a start further in: TMDB numbers 「华灯初上」's three parts on in one season, so
 * 「第二季」 is S1 from E9. Null when the rule doesn't apply: not one catalog entry, a start past
 * episode 1, a season TMDB doesn't list, or a count that fits none of the above.
 *
 * A title's 「第四季」 is no other season than TMDB's S3 when TMDB has no season 4 and calls S3
 * 「Part 4」, of the entry's year and count (`namedPartSeason`, #596). Nor is one Douban numbers
 * higher because TMDB folds two of its seasons into this one, when the entry is exactly the first
 * year's run of it (`isFirstRunOfRenumberedSeason`, #627).
 *
 * One conflict goes the title's way (`exactNamedSeason`, #551): several seasons of one year, and
 * the season the title names has exactly the entry's count while the premiere's doesn't, or the
 * premiere's is held by the show's own entry of that number (`premiere.seasonHolder`). The date
 * is then Douban's mistake: the entry goes on the named season by year and count, without
 * `premiere`, so nothing reads the date as evidence of where, or what, the entry is.
 *
 * A premiere on episode 1 of the very season a later part names (「第三季 Part 2」) is refused too:
 * the part starts further in (`placeNamedSeasonPart`, #548).
 */
export function placeCatalogEntryByPremiere(
  entry: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
  tmdbNames: TmdbSeasonNames | null = null,
): PremierePlacementResult {
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only) return null;
  if (premiere.firstEpisode !== 1 || premiere.season <= 0) return null;
  const details = {
    season: premiere.season,
    premiereDate: premiere.premiereDate,
    airDate: premiere.airDate,
  };
  // Each season the title or original title names explicitly must be this one: two titles naming
  // different seasons contradict at least one of them. A show renamed at a later season numbers
  // its seasons anew from there, as TMDB's season names show (#464): 「中国新说唱 第一季」 is
  // tv:103863's S2 「中国新说唱2018」, after S1 「中国有嘻哈」.
  const partSeason = namedPartSeason(entry, tmdbSeasons, tmdbNames);
  const firstRun = isFirstRunOfRenumberedSeason(entry, only, tmdbSeasons, premiere);
  const titleSeason = [entry.title, entry.originalTitle].flatMap((t) => {
    const n = titleSeasonNumber(t);
    return n === null ||
      n === premiere.season ||
      partSeason === premiere.season ||
      firstRun ||
      renamedSeasonNumber(t, premiere.season, tmdbSeasons, tmdbNames) === n
      ? []
      : [n];
  })[0];
  if (titleSeason !== undefined) {
    const named = exactNamedSeason(entry, only, tmdbSeasons, premiere, tmdbNames);
    return named !== null
      ? { placement: { season: named, rule: "same_year_and_count" } }
      : {
          refused: {
            reason: "premiere_title_season_conflict",
            details: { ...details, titleSeason },
          },
        };
  }
  const part = entryNamedSeasonPart(entry);
  if (part)
    return {
      refused: { reason: "premiere_title_part_conflict", details: { ...details, part: part.part } },
    };
  if (premiere.imdbConflict)
    return {
      refused: {
        reason: "premiere_imdb_conflict",
        details: { ...details, imdbSubject: premiere.imdbConflict },
      },
    };
  const season = tmdbSeasons.find((s) => s.season === premiere.season);
  if (!season) return null;
  // TMDB may list placeholders after a finished season's finale (「第 14 集」, undated): the count
  // without them lines up the entry's episodes when the whole count doesn't (#464).
  const withoutPlaceholders = premiere.seasonEpisodes;
  // An entry dated from a preview TMDB doesn't list has no positions known to match TMDB's: only
  // `leadInCountRule`'s whole-season mapping, never a one-to-one one, lines it up.
  const countRule = premiere.leadInDays === undefined ? premiereCountRule : leadInCountRule;
  const counted =
    // Before the counts: 13 of 26 episodes would read as the whole season in two parts each.
    (firstRun ? { rule: "first_annual_part" as const, entryEpisodes: only.episodeCount } : null) ??
    countRule(only.episodeCount, season.episodeCount) ??
    (withoutPlaceholders !== undefined &&
    withoutPlaceholders > 0 &&
    withoutPlaceholders < season.episodeCount
      ? countRule(only.episodeCount, withoutPlaceholders)
      : null) ??
    (isFirstBatchOfOnlySeason(entry, only.episodeCount, tmdbSeasons, premiere)
      ? { rule: "first_annual_part" as const, entryEpisodes: only.episodeCount }
      : null);
  if (!counted) return null;
  return {
    placement: {
      season: premiere.season,
      ...counted,
      premiere: {
        date: premiere.premiereDate,
        airDate: premiere.airDate,
        ...(premiere.leadInDays === undefined ? {} : { leadInDays: premiere.leadInDays }),
      },
    },
  };
}

/**
 * The season an entry's titles name, over a premiere on another season's episode 1 (#551):
 * 「护镖人之无敌镖人，开局护送灭世帝女第七季」 (2026, 84 集) is dated 2026-09-15 on Douban, the day
 * tv:327703's S8 began (72 episodes), though S7 (from 2026-08-25) has its 84. A short drama airs a
 * dozen seasons in one year, and Douban's dates slip between them. Only when:
 *
 * - the title and original title name season N explicitly, never different ones, and end there:
 *   not a part of a season (「第七季 Part 2」);
 * - TMDB dates both season N and the premiere's season in the entry's year;
 * - season N has exactly the entry's count, at least four, and the premiere's season another, also
 *   without TMDB's placeholders (`seasonEpisodes`): the count says N, and not the premiere's. At
 *   one count, the target must say it instead: the premiere's season k is next to N, and the
 *   target's entry there is the same show's 「第k季」 (`CatalogEntryPremiere.seasonHolder`,
 *   `namesHeldSeason`). All of 「持械入宋」's S1–S10 have 100 episodes, and Douban dates 「第四季」 on
 *   tv:336651's S3's first day, where 「第三季」 is: the show's numbers are TMDB's, and this entry
 *   is not k. Whether N is free is for the merge's overlap check;
 * - TMDB's season names show no rename that would make N another season (`renamedSeasonNumber`).
 *
 * Null otherwise, a near count included: the title and the date then contradict each other with
 * nothing to tell which is right.
 */
function exactNamedSeason(
  entry: SeasonPlacementSide,
  only: SeasonSnapshot,
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
  tmdbNames: TmdbSeasonNames | null,
): number | null {
  const named = entryExplicitSeason(entry);
  if (named === null || named < 1 || only.airYear == null) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  const titles = [entry.title, entry.originalTitle];
  const endsInSeason = titles.every(
    (t) => titleSeasonNumber(t) === null || titleSeasonSuffix(t)?.explicit === true,
  );
  if (!endsInSeason || titles.some((t) => titleSeasonPart(t) || titlePart(t))) return null;
  const last = Math.max(...tmdbSeasons.map((s) => s.season));
  if (titles.some((t) => renamedSeasonNumber(t, last, tmdbSeasons, tmdbNames) !== null))
    return null;
  const ofYear = (n: number) =>
    tmdbSeasons.find((s) => s.season === n && s.airYear === only.airYear) ?? null;
  const season = ofYear(named);
  const premiered = ofYear(premiere.season);
  if (season?.episodeCount !== only.episodeCount || premiered === null) return null;
  const otherCount =
    premiered.episodeCount !== only.episodeCount && premiere.seasonEpisodes !== only.episodeCount;
  return otherCount || namesHeldSeason(entry, named, premiere) ? named : null;
}

/**
 * Whether the entry holding the premiere's season k on the target (`premiere.seasonHolder`) is
 * 「第k季」 of the show the entry, naming the season before or after it, is 「第N季」 of (#551).
 */
function namesHeldSeason(
  entry: SeasonPlacementSide,
  named: number,
  premiere: CatalogEntryPremiere,
): boolean {
  const holder = premiere.seasonHolder;
  const own = titleSeasonSuffix(entry.title);
  if (!holder || !own?.explicit || Math.abs(named - premiere.season) !== 1) return false;
  const held = titleSeasonSuffix(holder.title);
  return (
    held?.explicit === true &&
    held.season === premiere.season &&
    (titleSeasonNumber(holder.originalTitle) ?? held.season) === held.season &&
    normalizeTitleForComparison(held.base) === normalizeTitleForComparison(own.base)
  );
}

/**
 * The one entry of `namespace` mapped on season `season` of media holding a TMDB series, when its
 * position is certain (#551): confirmed, unflagged, one linear segment over the whole season in
 * the media's baseline (an open one by the entry's own count), on a season the media lists as TMDB
 * does. Null when another entry is
 * mapped on that season too.
 */
export function seasonHolderOf(
  media: Pick<MergeCandidateMediaSnapshot, "baseline" | "seasons" | "associations">,
  namespace: string,
  season: number,
  tmdbSeasons: readonly SeasonSnapshot[],
): MergeCandidateAssociation | null {
  const listed = media.seasons.find((s) => s.season === season);
  if (!listed || !tmdbSeasonsExtend([listed], tmdbSeasons)) return null;
  const on = media.associations.filter(
    (a) =>
      a.namespace === namespace &&
      a.segments.some((s) => s.season === season && s.baseline === media.baseline),
  );
  const holder = on.length === 1 ? on[0]! : null;
  const segment = holder?.segments.length === 1 ? holder.segments[0]! : null;
  return segment &&
    holder!.status === "confirmed" &&
    holder!.needsReview !== true &&
    !segment.needsReview &&
    !segment.nonLinear &&
    segment.episodeStart === 1 &&
    segment.targetEpisodeStart === 1 &&
    (segment.episodeEnd ?? holder!.episodeCount) === listed.episodeCount
    ? holder
    : null;
}

/**
 * Whether an entry that premiered on the day S1 E1 aired is E1–E(N) of the series' only regular
 * season (#549): TMDB numbers the later seasons on in it, and its first air batch, up to a break of
 * `BATCH_BREAK_DAYS`, counts exactly the entry's episodes. 「【我推的孩子】」 (2023-04-12, 11 集) is
 * tv:203737's S1 E1–11 of 35: E12 aired a year after E11. The break proves where the entry ends, as
 * a 「年番1」 title does (#317). Not for a title naming a later season or part in whatever form, nor
 * an entry too short for its count to say anything.
 */
function isFirstBatchOfOnlySeason(
  entry: SeasonPlacementSide,
  entryCount: number,
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
): boolean {
  const regular = tmdbSeasons.filter((s) => s.season > 0);
  return (
    premiere.leadInDays === undefined &&
    entryCount >= MIN_SPLIT_ENTRY_EPISODES &&
    premiere.firstBatchEpisodes === entryCount &&
    regular.length === 1 &&
    regular[0]!.season === 1 &&
    regular[0]!.episodeCount > entryCount &&
    !namesLaterPart(entry)
  );
}

/**
 * Whether an entry that premiered on the day a season's E1 aired is E1–E(N) of that season though
 * its title numbers it higher (#627): 「飞出个未来 第七季」 (Futurama Season 7, 2010-06-24, 13 集) is
 * tv:615's S6 E1–13. Douban counts the show's half-year seasons, TMDB lists two of them as S6 (26
 * episodes, 13 of 2010 and 13 of 2011). Only when:
 *
 * - the pair was not left unmatched by an ID of the series: a merge says so (`matchedSeriesId`
 *   false); the callers that don't say place on media already holding the series;
 * - both titles end in one explicit season N, above the premiere's season: folding seasons only
 *   ever makes Douban's number the higher one;
 * - the premiere is on episode 1 to the day, no preview, in the entry's year, as the season is;
 * - TMDB's season N, if it lists one, began in a later year: the title can't mean that one;
 * - the entry has at least four episodes, exactly those the season aired in its first year, before
 *   its one long break (`CatalogEntryPremiere.firstYearEpisodes`), and the season goes on after it.
 *
 * Whether those episodes are free on the target is for the merge's overlap check.
 */
function isFirstRunOfRenumberedSeason(
  entry: SeasonPlacementSide,
  only: SeasonSnapshot,
  tmdbSeasons: readonly SeasonSnapshot[],
  premiere: CatalogEntryPremiere,
): boolean {
  if (entry.matchedSeriesId === false || premiere.leadInDays !== undefined) return false;
  const named = entryNamedLaterSeason(entry);
  if (only.airYear == null || named === null || named <= premiere.season) return false;
  const airYear = only.airYear;
  const season = tmdbSeasons.find((s) => s.season === premiere.season);
  const other = tmdbSeasons.find((s) => s.season === named);
  return (
    only.episodeCount >= MIN_SPLIT_ENTRY_EPISODES &&
    premiere.firstYearEpisodes === only.episodeCount &&
    season?.airYear === airYear &&
    season.episodeCount > only.episodeCount &&
    Number(premiere.airDate.slice(0, 4)) === airYear &&
    (!other || (other.airYear != null && other.airYear > airYear))
  );
}

/**
 * How an entry dated from a preview (`CatalogEntryPremiere.leadInDays`, #475) lines up on its
 * season, in place of the usual counts: Douban counts the preview TMDB doesn't list, so none of
 * the entry's positions is known to be TMDB's, and TMDB may list the rest in parts, some 期 not
 * split. 「忙忙碌碌寻宝藏」's 14 期 are 超前企划, 第1–12期 and 收官篇; tv:259700's S1 lists 24: 第1期,
 * 第2–12期 上/下, 收官篇. At least as many episodes as the rest of the entry and at most three parts
 * of each: the whole entry is the whole season, non-linear (`split_episodes`), even when the two
 * counts agree, since TMDB's E1 need not be the entry's preview. An entry of unknown count places
 * nothing.
 */
function leadInCountRule(
  entryCount: number,
  seasonCount: number,
): Pick<CatalogEntrySeasonPlacement, "rule" | "entryEpisodes"> | null {
  const rest = entryCount - 1;
  return rest >= MIN_SPLIT_ENTRY_EPISODES && seasonCount >= rest && seasonCount <= 3 * rest
    ? { rule: "split_episodes", entryEpisodes: entryCount }
    : null;
}

/**
 * The season number `title` names counted from the season its show took that name (#464), when
 * TMDB's season names show the show renamed: the title without its explicit season
 * (「中国新说唱 第一季」 → 「中国新说唱」) begins the name of a season k > 1 (「中国新说唱2018」) and of
 * none before it, and every season before k has a name of its own (「中国有嘻哈」) that doesn't.
 * Season `season` is then the title's season `season - k + 1`. Null when the names show no rename:
 * generic names (「第 2 季」) say nothing, nor does a title naming no season explicitly.
 *
 * A season name numbering its season is compared without the number, whole (`seasonNamedAfter`):
 * tv:98031's S1–S4 are 「奔跑吧兄弟 第N季」 and S5 「奔跑吧 第1季」, so 「奔跑吧 第二季」 is S6, not a
 * season of a show called 「奔跑吧」 since S1 (#554). When season `season`'s own name numbers it
 * under that title (「奔跑吧 第2季」), the two numbers must agree.
 */
function renamedSeasonNumber(
  title: string | null | undefined,
  season: number,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
): number | null {
  const suffix = titleSeasonSuffix(title);
  if (!tmdbNames || !suffix?.explicit) return null;
  const base = normalizeTitleForComparison(suffix.base);
  if (base.length < 2) return null;
  const regular = tmdbSeasons
    .filter((s) => s.season > 0)
    .map((s) => s.season)
    .toSorted((a, b) => a - b);
  const renamedAt = regular.find((n) => seasonNamedAfter(tmdbNames.names[n], base));
  if (renamedAt === undefined || renamedAt <= 1 || renamedAt > season) return null;
  const before = regular.filter((n) => n < renamedAt);
  const namedOtherwise = before.every((n) => {
    const name = tmdbNames.names[n];
    return (
      name !== undefined &&
      (seasonNameKeys(name, []).length > 0 || titleSeasonSuffix(name)?.explicit === true)
    );
  });
  if (before.length !== renamedAt - 1 || !namedOtherwise) return null;
  const number = season - renamedAt + 1;
  const own = titleSeasonSuffix(tmdbNames.names[season]);
  return own?.explicit && own.season !== number && seasonNamedAfter(tmdbNames.names[season], base)
    ? null
    : number;
}

/**
 * The season of a show renamed midway that an entry is by everything TMDB lists of it (#625):
 * 「奔跑吧 第一季」 (2017, 12 集) is tv:98031's S5, whose TMDB name is 「奔跑吧 第1季」 after S1–S4
 * 「奔跑吧兄弟 第N季」. Stricter than `renamedSeasonNumber`, which only explains a number the premiere
 * contradicts: this one lets the submission pass where a search cut short could hide a rival, as
 * the season a title names does on TMDB's own numbering. Only when:
 *
 * - the title ends in an explicit season N, and the original title names no other;
 * - exactly one regular season is named by that very title and number, and the names of the seasons
 *   before it show the rename (`renamedSeasonNumber`);
 * - that season, and no other regular one, has the entry's air year and episode count, at least
 *   four.
 *
 * It says which season, never whether it is this show: use it on a confirmed series only.
 */
export function renamedSeasonOfEntry(
  entry: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
): number | null {
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  const own = titleSeasonSuffix(entry.title);
  if (!tmdbNames || !only || only.airYear == null || !own?.explicit) return null;
  if (only.episodeCount < MIN_SPLIT_ENTRY_EPISODES || entryExplicitSeason(entry) !== own.season)
    return null;
  const base = normalizeTitleForComparison(own.base);
  const regular = tmdbSeasons.filter((s) => s.season > 0);
  const named = regular.filter((s) => {
    const name = titleSeasonSuffix(tmdbNames.names[s.season]);
    return (
      name?.explicit === true &&
      name.season === own.season &&
      normalizeTitleForComparison(name.base) === base
    );
  });
  const counted = regular.filter(
    (s) => s.airYear === only.airYear && s.episodeCount === only.episodeCount,
  );
  const season = named.length === 1 && counted.length === 1 ? named[0]!.season : null;
  return season !== null &&
    counted[0]!.season === season &&
    renamedSeasonNumber(entry.title, season, tmdbSeasons, tmdbNames) === own.season
    ? season
    : null;
}

/**
 * Whether TMDB's season `name` is a season of the show `base` (normalized). A name ending in an
 * explicit season (「奔跑吧兄弟 第1季」) is, without that number, the show's name: `base` itself, or
 * `base` before a year or a punctuated or spaced subtitle, never the start of a longer name
 * (#554). Any other (「中国新说唱2018」) only has to begin with it.
 */
function seasonNamedAfter(name: string | undefined, base: string): boolean {
  if (!name) return false;
  const suffix = titleSeasonSuffix(name);
  if (!suffix?.explicit) return normalizeTitleForComparison(name).startsWith(base);
  const ends = [...suffix.base.matchAll(/[\p{P}\p{S}\s]+|(?:19|20)\d{2}$/gu)].map((m) => m.index);
  return [...ends, suffix.base.length].some(
    (end) => normalizeTitleForComparison(suffix.base.slice(0, end)) === base,
  );
}

/** How an entry of `entryCount` episodes lines up on a season of `seasonCount` it premiered on. */
function premiereCountRule(
  entryCount: number,
  seasonCount: number,
): Pick<CatalogEntrySeasonPlacement, "rule" | "entryEpisodes"> | null {
  if (entryCount <= 0 || seasonCount === entryCount) return { rule: "premiere_date" };
  if (isTrailingExtraEpisodeCount(entryCount, seasonCount))
    return { rule: "trailing_extra_episode", entryEpisodes: entryCount };
  if (isSplitEpisodeCount(entryCount, seasonCount))
    return { rule: "split_episodes", entryEpisodes: entryCount };
  if (isOneEpisodeFewerCount(entryCount, seasonCount))
    return { rule: "one_episode_fewer", entryEpisodes: entryCount };
  return seasonCount < entryCount ? { rule: "premiere_date" } : null;
}

/**
 * `structure`'s premiere for `mediaId`'s entry when the media's external IDs hold its series' TMDB
 * ID, confirmed. Its `seasonHolder`, read before the transaction, stays only while `media` (as
 * stored) still holds that entry on the season (`seasonHolderOf`).
 */
export function heldEntryPremiere(
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[],
  structure: TmdbSeasonStructure | null | undefined,
  mediaId: string,
  media: Parameters<typeof seasonHolderOf>[0] | null = null,
): CatalogEntryPremiere | null {
  const premiere = structure?.entryPremieres?.[mediaId];
  if (!premiere || !heldTmdbSeasons(externalIds, structure)) return null;
  const { seasonHolder, ...located } = premiere;
  return seasonHolder &&
    media &&
    seasonHolderOf(media, "douban", premiere.season, structure!.seasons)?.nativeId ===
      seasonHolder.doubanId
    ? premiere
    : located;
}

export interface TmdbCatalogEntryPlacement {
  placement: CatalogEntrySeasonPlacement | null;
  /** TMDB's seasons, for the target to take; null when it keeps its own. */
  seasons: readonly SeasonSnapshot[] | null;
  /**
   * Where the target's own Douban/Bangumi season 1 moves first, in its own baseline, when the target
   * is itself one later season of the series (#272); null when its segments stay.
   */
  targetPlacement: CatalogEntrySeasonPlacement | null;
  /**
   * Set when the source's premiere places it nowhere, so no other rule may place it either (ADR
   * 0009): why, and the premiere's evidence.
   */
  refused?: { reason: string; details: Record<string, unknown> };
}

/**
 * Places a catalog entry like `placeCatalogEntrySeason`, also on the TMDB season structure of a
 * target that holds a confirmed TMDB ID (#262). Media built from a Douban entry that later took a
 * TMDB ID keeps its own Douban seasons until TMDB sync next rewrites them, which it does only when
 * TMDB reports a change to the series or on a full refresh: 「花样男子」 (tv:17438) lists only its
 * Douban season 1, so 「花样男子2」 (2007, 11 集) finds no season to land on, though TMDB lists S2.
 *
 * The target's own seasons are tried first. TMDB's structure is used when they place nothing and
 * it agrees with every season the target lists, so the target only gains seasons; it then returns
 * those `seasons` for the target to take, as TMDB sync would. So it is, too, when the source's
 * title names another season TMDB lists at its year and count (`namesOtherTmdbSeason`, #462):
 * 「少年有点酷2」 is tv:136049's S2, not the S1 its parent's own Douban season list offers. The same rules apply on it: no
 * season 0, no other year, no count that fits no season.
 *
 * TMDB may contradict the target's seasons only when the target is itself one later season's
 * entry (#272): 「奇葩说 第五季」 lists its 2018 entry as season 1, TMDB's season 5. When the season
 * its title names has its year and count (or that count in parts, #279) on TMDB
 * (`placeTargetCatalogEntryOnTmdb`), its own season
 * 1 moves there (`targetPlacement`), and the source is then placed on TMDB's seasons as above.
 * That comes before the target's own seasons even when TMDB's S1 agrees with them (#325):
 * 「翘胡子猫爸 第二季」 lists 30 集 of 2023 as season 1, as TMDB's S1 and S2 both do, so
 * 「翘胡子猫爸 第一季」 would land on the target's own entry. The source then takes TMDB's other
 * season of that year and count (`placeBesideTargetEntry`).
 *
 * When the target's own seasons contradict TMDB and its entry places nowhere either, the source
 * still places on TMDB's seasons when it fits one by year and count alone, or that count in parts
 * (#291): 「快乐的大人」 lists its 2023 entry's 10 期 as season 1, where TMDB has 12, yet
 * 「快乐的大人 第二季」 (2025, 10) is TMDB's S2 (2025, 10). That season must be none the target
 * lists or its title names, where the target's own entry is, in its own count. The target keeps
 * its own seasons as they are and gains TMDB's others.
 *
 * TMDB's season names (`tmdbNames`) come first (#347): an entry named as one TMDB season is, in its
 * year and count (`tmdbSeasonNamePlacement`), goes there over anything the target's own seasons
 * infer, and a target entry whose title names no season moves to the season named as it is.
 * 「虎啸龙吟」 (2017, 44) is tv:72311's S2 beside the parent's 「军师联盟」 (2017, 42) on S1, and
 * 「何百芮的地狱恋曲」, listing itself as season 1, moves to tv:243691's S2, leaving S1 to
 * 「何百芮的地狱毒白」. Nor is a target that is one Douban/Bangumi entry a season still airing
 * (`airing_same_year`) for a longer entry of its year: its count is the entry's whole count, not
 * the episodes aired so far.
 *
 * The source's premiere on TMDB's seasons (`premiere`, ADR 0009) comes before all of that:
 * `placeCatalogEntryByPremiere` places it, or refuses, and only when it does neither do the rules
 * above decide. A premiere on the season the target's own entry moves to is refused too.
 *
 * Last, when none of these places it, a season its title names a few episodes short of TMDB's count
 * (`namedSeasonNearCount`, #542).
 */
export function placeCatalogEntrySeasonWithTmdb(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
  tmdbNames: TmdbSeasonNames | null = null,
  premiere: CatalogEntryPremiere | null = null,
): TmdbCatalogEntryPlacement {
  const placed = placeByCountsWithTmdb(source, target, tmdbSeasons, tmdbNames, premiere);
  if (placed.placement || placed.refused || !tmdbSeasons) return placed;
  return (
    placeByNearCountWithTmdb(source, target, tmdbSeasons, tmdbNames, premiere) ??
    placeByPartNameWithTmdb(source, target, tmdbSeasons, tmdbNames, premiere) ??
    placed
  );
}

/**
 * The TMDB season a title's 「第N季」 is when TMDB numbers the show's seasons otherwise and names
 * them by its parts (#596): 「亚森·罗宾 第四季」 (Lupin Season 4, 2026, 8 集) is tv:96677's S3
 * 「Part 4」 (2026, 8), as TMDB's S1 holds Part 1 and 2. Only when:
 *
 * - the title and original title name season N, from 2 on, explicitly, never different ones, and
 *   end there: not a part of a season (「第四季 Part 2」);
 * - TMDB lists no regular season N, which would be the one the title names;
 * - exactly one regular season, numbered below N, is called 「Part N」 or 「第N部分」 and nothing more;
 * - that season has exactly the entry's air year and episode count.
 *
 * It says which season, never whether it is this show: use it on a confirmed series only.
 */
export function namedPartSeason(
  entry: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
): number | null {
  const only = catalogEntryOwnSeason(entry, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!tmdbNames || !only || only.airYear == null || only.episodeCount <= 0) return null;
  const named = entryExplicitSeason(entry);
  if (named === null || named < 2) return null;
  const endsInSeason = [entry.title, entry.originalTitle].every(
    (t) => titleSeasonNumber(t) === null || titleSeasonSuffix(t)?.explicit === true,
  );
  if (!endsInSeason) return null;
  const regular = tmdbSeasons.filter((s) => s.season > 0);
  if (regular.some((s) => s.season === named)) return null;
  const parts = regular.filter((s) => partSeasonNumber(tmdbNames.names[s.season]) === named);
  const part = parts.length === 1 ? parts[0]! : null;
  return part &&
    part.season < named &&
    part.airYear === only.airYear &&
    part.episodeCount === only.episodeCount
    ? part.season
    : null;
}

/** The part a season name is, whole: 「Part 4」, 「第 4 部分」, 「第四部分」 → 4. */
function partSeasonNumber(name: string | undefined): number | null {
  const m = /^(?:part\s*(\d{1,2})|第\s*([0-9一二三四五六七八九十]{1,3})\s*部分)$/iu.exec(
    name?.trim() ?? "",
  );
  return m ? parseSmallNumeral(m[1] ?? m[2]!) : null;
}

/**
 * `namedPartSeason` for an entry with no premiere on the series: `placeCatalogEntryByPremiere`
 * places one that premiered with that season's episode 1, and any other speaks against it.
 */
function placeByPartNameWithTmdb(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
  premiere: CatalogEntryPremiere | null,
): TmdbCatalogEntryPlacement | null {
  const season = premiere ? null : namedPartSeason(source, tmdbSeasons, tmdbNames);
  if (season === null) return null;
  return placeOnTmdbNumbering(
    { season, rule: "same_year_and_count" },
    target,
    tmdbSeasons,
    tmdbNames,
  );
}

/**
 * `namedSeasonNearCount` on a target holding `tmdbSeasons`' series, confirmed, where the target's
 * season numbers are TMDB's: it lists that season as TMDB does, or takes TMDB's seasons, which
 * agree with its own once its own entry has moved. An entry named as another TMDB season, or
 * premiering in one, is left alone.
 */
function placeByNearCountWithTmdb(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
  premiere: CatalogEntryPremiere | null,
): TmdbCatalogEntryPlacement | null {
  const placement = namedSeasonNearCount(source, tmdbSeasons);
  if (!placement) return null;
  if (premiere && premiere.season !== placement.season) return null;
  const byName = tmdbNames ? tmdbSeasonNamePlacement(source, tmdbSeasons, tmdbNames, true) : null;
  if (byName && byName.season !== placement.season) return null;
  return placeOnTmdbNumbering(placement, target, tmdbSeasons, tmdbNames);
}

/**
 * `placement` on a target whose season numbers are TMDB's: it lists that season as TMDB does, or
 * takes TMDB's seasons, which agree with its own once its own entry has moved. Null otherwise.
 */
function placeOnTmdbNumbering(
  placement: CatalogEntrySeasonPlacement,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
): TmdbCatalogEntryPlacement | null {
  const listed = target.seasons.find((s) => s.season === placement.season);
  if (listed)
    return tmdbSeasonsExtend([listed], tmdbSeasons)
      ? { placement, seasons: null, targetPlacement: null }
      : null;
  const targetPlacement = targetEntryOnTmdb(target, tmdbSeasons, tmdbNames);
  if (targetPlacement?.season === placement.season) return null;
  const moves = targetPlacement !== null && targetPlacement.season > 1;
  return moves || tmdbSeasonsExtend(target.seasons, tmdbSeasons)
    ? { placement, seasons: tmdbSeasons, targetPlacement: moves ? targetPlacement : null }
    : null;
}

/**
 * The TMDB season a merge target's own later-season entry is (`placeTargetCatalogEntryOnTmdb`,
 * #272), on a series the target holds confirmed. One more case than when the entry stands alone
 * (#543): its title ends in a bare number N from 2 on, no title names another season, and TMDB's
 * season N is the only regular season of the entry's year, with exactly one episode fewer.
 * 「萝莉的时间2」 (2009, 4 集) is tv:46179's S2 (2009, 3 episodes), which leaves S1 (2007, 12) to
 * 「萝莉的时间」. Which episode TMDB leaves out is unknown: the moved segments stay flagged for
 * review (`one_episode_fewer`).
 */
function targetEntryOnTmdb(
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  tmdbNames: TmdbSeasonNames | null,
): CatalogEntrySeasonPlacement | null {
  const placed = placeTargetCatalogEntryOnTmdb(target, tmdbSeasons, tmdbNames, true);
  if (placed) return placed;
  const only = catalogEntryOwnSeason(target, { baseline: "tmdb", seasons: tmdbSeasons });
  const suffix = titleSeasonSuffix(target.title);
  if (!only || only.airYear == null || only.episodeCount < MIN_SPLIT_ENTRY_EPISODES) return null;
  if (!suffix || suffix.explicit || suffix.season < 2 || entryNamedSeason(target) !== suffix.season)
    return null;
  const sameYear = tmdbSeasons.filter((s) => s.season > 0 && s.airYear === only.airYear);
  return sameYear.length === 1 &&
    sameYear[0]!.season === suffix.season &&
    sameYear[0]!.episodeCount === only.episodeCount - 1
    ? { season: suffix.season, rule: "one_episode_fewer", entryEpisodes: only.episodeCount }
    : null;
}

/** What `placeCatalogEntrySeasonWithTmdb` describes, before `namedSeasonNearCount` (#542). */
function placeByCountsWithTmdb(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
  tmdbNames: TmdbSeasonNames | null,
  premiere: CatalogEntryPremiere | null,
): TmdbCatalogEntryPlacement {
  const none = { placement: null, seasons: null, targetPlacement: null };
  // TMDB's seasons are given only for a target holding that series' TMDB ID, confirmed: the
  // series is confirmed, and so is the target's own season list when it is TMDB's (#394).
  const placedOwn = placeCatalogEntrySeason(
    source,
    tmdbSeasons && target.baseline === "tmdb" ? { ...target, confirmedSeries: true } : target,
  );
  if (!tmdbSeasons) return { ...none, placement: placedOwn };
  // A target that is one Douban/Bangumi entry lists that entry's whole count, not the episodes
  // aired so far: a longer same-year entry is not that season still airing (#347). TMDB decides.
  const own =
    placedOwn?.rule === "airing_same_year" && isOneCatalogEntry(target) ? null : placedOwn;
  const extended = tmdbSeasonsExtend(target.seasons, tmdbSeasons);
  // TMDB's seasons are given only for a target holding that series' TMDB ID, confirmed.
  const onTmdb = targetEntryOnTmdb(target, tmdbSeasons, tmdbNames);
  // A later season's entry whose own season 1 TMDB's S1 happens to match in year and count (#325):
  // its own season 1 is not where the source goes.
  const later = onTmdb && onTmdb.season > 1 ? onTmdb : null;
  const targetPlacement = extended ? later : onTmdb;
  const byPremiere = premiere
    ? placeCatalogEntryByPremiere(source, tmdbSeasons, premiere, tmdbNames)
    : null;
  if (byPremiere && "refused" in byPremiere) return { ...none, refused: byPremiere.refused };
  if (byPremiere) {
    const { placement } = byPremiere;
    if (targetPlacement?.season === placement.season)
      return {
        ...none,
        refused: {
          reason: "premiere_season_held_by_target",
          details: { season: placement.season, premiere: placement.premiere },
        },
      };
    if (extended || targetPlacement) return { placement, seasons: tmdbSeasons, targetPlacement };
    const beside = besideTargetOwnSeasons(placement, target, tmdbSeasons);
    if (beside.placement) return beside;
    // Specials or a later season TMDB has since added to don't make the numbers up to this one
    // others than TMDB's (#627).
    if (
      !isOneCatalogEntry(target) &&
      listsTmdbSeasonsThrough(target, placement.season, tmdbSeasons)
    )
      return { ...none, placement };
  }
  // The TMDB season named as the source is, in its year and count (#347), over any other rule.
  const byName = tmdbNames ? tmdbSeasonNamePlacement(source, tmdbSeasons, tmdbNames, true) : null;
  if (
    own &&
    !later &&
    (!byName || byName.season === own.season) &&
    !namesOtherTmdbSeason(source, own.season, tmdbSeasons)
  )
    return { ...none, placement: own };
  if (byName) {
    if (targetPlacement?.season === byName.season) return none;
    if (extended || targetPlacement)
      return { placement: byName, seasons: tmdbSeasons, targetPlacement };
    return byName.rule === "same_year_and_count"
      ? besideTargetOwnSeasons(byName, target, tmdbSeasons)
      : none;
  }
  // On TMDB's seasons the target counts in parts when its own entry moves there split (#338), or
  // when its seasons are TMDB's and it already held an entry in parts.
  const onTmdbTarget = {
    ...target,
    confirmedSeries: true,
    countsInParts: targetPlacement
      ? targetPlacement.rule === "split_episodes"
      : extended && target.countsInParts === true,
  };
  const placement =
    placeCatalogEntrySeason(source, { ...onTmdbTarget, seasons: tmdbSeasons }) ??
    (targetPlacement
      ? placeBesideTargetEntry(source, onTmdbTarget, tmdbSeasons, targetPlacement)
      : null);
  if (!placement) return none;
  // Nor the season the target's own entry moves to: a source naming that season too, among
  // same-year seasons of its count (#448), is the target's own season, not one beside it.
  if (placement.season === targetPlacement?.season) return none;
  // Nor is the TMDB season the target's own entry stays on, at its own count: a longer entry of
  // that year is another season TMDB doesn't list, or another series (#347).
  if (
    placement.rule === "airing_same_year" &&
    isOneCatalogEntry(target) &&
    placement.season === (targetPlacement?.season ?? 1)
  )
    return none;
  if (extended || targetPlacement) return { placement, seasons: tmdbSeasons, targetPlacement };
  // A season the target doesn't list yet, named by an entry of unknown count (#394), one TMDB
  // doesn't date (#436) or dates a year off at the entry's exact count (#497), is as sure as one
  // its year and count name: TMDB sync just hasn't brought it in.
  return placement.rule === "same_year_and_count" ||
    placement.rule === "split_episodes" ||
    placement.rule === "named_season_unknown_count" ||
    placement.rule === "named_season_undated_count" ||
    placement.rule === "named_season_adjacent_year"
    ? besideTargetOwnSeasons(placement, target, tmdbSeasons)
    : none;
}

/**
 * Whether the source's title names a season other than `ownSeason` that TMDB lists in the entry's
 * air year at exactly its episode count (#462): 「少年有点酷2」 (2017, 12 集) merging into
 * 「少年有点酷」, whose own Douban seasons list only S1 (2017, 12), is tv:136049's S2 (2017, 12), not
 * the S1 its parent's own season list places it on. The season is the one its title (or original
 * title) names explicitly, or by a bare trailing number from 2 on (`sameCountNamedSeason`, #457):
 * TMDB's seasons are those of the series the target holds, confirmed. TMDB's seasons then decide.
 */
function namesOtherTmdbSeason(
  source: SeasonPlacementSide,
  ownSeason: number,
  tmdbSeasons: readonly SeasonSnapshot[],
): boolean {
  const only = catalogEntryOwnSeason(source, { baseline: "tmdb", seasons: tmdbSeasons });
  if (!only || only.airYear == null || only.episodeCount <= 0) return false;
  const named = sameCountNamedSeason(source, true, only.episodeCount);
  if (named === null || named === ownSeason) return false;
  const tmdb = tmdbSeasons.find((s) => s.season === named && s.season > 0);
  return tmdb?.airYear === only.airYear && tmdb.episodeCount === only.episodeCount;
}

/**
 * The source's season on TMDB once the target's own entry holds `targetPlacement`'s season, when
 * TMDB's seasons alone can't tell the two apart: 「半妖倾城」 and 「半妖倾城2」 both list 20 集 of
 * 2016, as TMDB's S1 and S2 do (#325). The source is then the other same-year season, by the same
 * rules. A source whose title names a season must land on that one, never on the target's.
 */
function placeBesideTargetEntry(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
  targetPlacement: CatalogEntrySeasonPlacement,
): CatalogEntrySeasonPlacement | null {
  const named = titleSeasonNumber(source.title) ?? titleSeasonSuffix(source.title)?.season ?? null;
  if (named === targetPlacement.season) return null;
  const placement = placeCatalogEntrySeason(source, {
    ...target,
    seasons: tmdbSeasons.filter((s) => s.season !== targetPlacement.season),
  });
  return placement && (named === null || placement.season === named) ? placement : null;
}

/**
 * A placement on TMDB's seasons beside a target whose own seasons TMDB contradicts (#291): only on
 * a season the target neither lists nor names, the target's own seasons kept over TMDB's.
 */
function besideTargetOwnSeasons(
  placement: CatalogEntrySeasonPlacement,
  target: SeasonPlacementSide,
  tmdbSeasons: readonly SeasonSnapshot[],
): TmdbCatalogEntryPlacement {
  const none = { placement: null, seasons: null, targetPlacement: null };
  const listed = new Set(target.seasons.map((s) => s.season));
  const named = titleSeasonNumber(target.title);
  // A target naming a season it doesn't list is itself a later season, one TMDB doesn't confirm.
  if ((named !== null && !listed.has(named)) || listed.has(placement.season)) return none;
  const seasons = [...target.seasons, ...tmdbSeasons.filter((t) => !listed.has(t.season))].sort(
    (a, b) => a.season - b.season,
  );
  return { placement, seasons, targetPlacement: null };
}

/** A merge target as `ownEntryOnHeldSeries` reads it. */
export interface HeldSeriesEntrySide {
  baseline: BaselineSource | null;
  seasons: readonly SeasonSnapshot[];
  associations: readonly {
    namespace: string;
    status: AssociationStatusRow;
    needsReview?: boolean;
    segments: readonly NormalizedSegment[];
  }[];
}

/**
 * The later season of the TMDB series it holds that media built from one Douban/Bangumi entry
 * already maps that entry to, confirmed, in TMDB's numbering (#543), though the media still lists
 * the entry as its own season 1. 「奔跑吧 第十季」 (2026, 12 期) holds tv:98031, whose S14 (2026, 12)
 * it is: TMDB counts the four seasons of 「奔跑吧兄弟」 before it, so the title's number doesn't say
 * so, but its own entry's approved segment does (S14, TMDB baseline), beside platform collections
 * still on S1 in the Douban baseline.
 *
 * `placement` moves the media onto TMDB's numbering as a whole (`moveTargetOntoHeldSeries`): its own
 * season 1 to that season, its TMDB-baseline segments as they are. It is given only when that leaves
 * nothing in doubt, and null otherwise: the entry is the media's only one, mapped by one unflagged
 * linear segment from episode 1; TMDB's season has exactly the entry's year and episode count; and
 * every other segment is on the media's own season 1 or on a TMDB season of the series, with no
 * association covering the whole media. Null altogether when no such mapping exists.
 */
export function ownEntryOnHeldSeries(
  side: HeldSeriesEntrySide,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
): { season: number; placement: CatalogEntrySeasonPlacement | null } | null {
  if (!tmdbSeasons || !isOneCatalogEntry(side)) return null;
  const active = side.associations.filter((a) => a.status !== "delisted");
  const entries = active.filter((a) => a.namespace === side.baseline && a.status === "confirmed");
  const anchor = entries
    .flatMap((a) => a.segments)
    .find((s) => s.baseline === "tmdb" && s.season > 1 && !s.needsReview);
  if (!anchor) return null;
  const own = side.seasons.find((s) => s.season === 1)!;
  const tmdb = tmdbSeasons.find((s) => s.season === anchor.season);
  const proven =
    entries.length === 1 &&
    entries[0]!.needsReview !== true &&
    entries[0]!.segments.length === 1 &&
    !anchor.nonLinear &&
    anchor.episodeStart === 1 &&
    anchor.targetEpisodeStart === 1 &&
    (anchor.episodeEnd === null || anchor.episodeEnd === own.episodeCount) &&
    own.airYear != null &&
    own.episodeCount > 0 &&
    tmdb?.airYear === own.airYear &&
    tmdb.episodeCount === own.episodeCount &&
    active.every(
      (a) =>
        a.segments.length > 0 &&
        a.segments.every((s) =>
          s.baseline === "tmdb"
            ? tmdbSeasons.some((t) => t.season === s.season)
            : s.baseline === side.baseline && s.season === 1,
        ),
    );
  return {
    season: anchor.season,
    placement: proven ? { season: anchor.season, rule: "same_year_and_count" } : null,
  };
}

/**
 * Whether a source is media built from one catalog entry: only for such a source does the merge
 * move its target onto TMDB's numbering (`ownEntryOnHeldSeries`).
 */
export function isCatalogEntrySource(
  source: { baseline: BaselineSource | null; seasons: readonly SeasonSnapshot[] },
  target: { baseline: BaselineSource | null; seasons: readonly SeasonSnapshot[] },
): boolean {
  return catalogEntryOwnSeason(source, target) !== null;
}

/** The target moved whole onto TMDB's numbering and baseline by `ownEntryOnHeldSeries` (#543). */
function moveTargetOntoHeldSeries(
  target: MergeCandidateMediaSnapshot,
  placement: CatalogEntrySeasonPlacement,
  tmdbSeasons: readonly SeasonSnapshot[],
): MergeCandidateMediaSnapshot {
  return {
    ...target,
    baseline: "tmdb",
    seasons: [...tmdbSeasons],
    associations: target.associations.map((a) => ({
      ...a,
      segments: rebaseCatalogEntrySegments(a.segments, target.baseline!, placement, "tmdb"),
    })),
  };
}

/**
 * Where an approved change request's segments put the source's own entry on the target (#540), or
 * null when they don't decide it and the other rules must: 「9号秘事 第三季」 (2016, 6 集) is S3 E1–5
 * of its parent at positions 2–6, its first position the Christmas special TMDB lists in season 0;
 * 「精灵宝可梦XY&Z」 (2015, 47 集) is S19 E1–47 of 「宝可梦」, where TMDB counts 49. It applies when:
 *
 * - the target is the media the request is for, and not itself media of one entry, whose season 1
 *   may be any season of the series;
 * - the source is media of this one entry, confirmed, its own segment mapping season 1 one to one
 *   from episode 1: the entry's positions are then the source's episodes;
 * - the segments are linear and all on one regular season in the target's baseline, which TMDB
 *   lists for the series the target holds, confirmed, and the target lists too or takes from TMDB
 *   (`seasons`). A non-linear segment gives no positions to move the source's collections by;
 * - that season is within a year of the entry, where both are dated: a special ahead of a season
 *   dates the entry a year early.
 */
function approvedCatalogEntryPlacement(
  source: MergeCandidateMediaSnapshot,
  target: MergeCandidateMediaSnapshot,
  approved: ApprovedCatalogEntry,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
): ApprovedCatalogEntryPlacement | null {
  if (!tmdbSeasons || target.id !== approved.mediaId || isOneCatalogEntry(target)) return null;
  const own = catalogEntryOwnSeason(source, target);
  if (!own || source.baseline !== approved.namespace) return null;
  const entries = source.associations.filter((a) => a.namespace === approved.namespace);
  const entry = entries[0];
  const mapped = entry?.segments[0];
  if (
    entries.length !== 1 ||
    entry!.nativeId !== approved.nativeId ||
    entry!.status !== "confirmed" ||
    entry!.segments.length !== 1 ||
    mapped!.season !== 1 ||
    mapped!.baseline !== source.baseline ||
    mapped!.nonLinear ||
    mapped!.episodeStart !== 1 ||
    mapped!.targetEpisodeStart !== 1
  )
    return null;
  const { segments } = approved;
  const season = segments[0]?.season ?? 0;
  if (
    season < 1 ||
    !segments.every(
      (s) =>
        s.season === season && s.baseline === target.baseline && !s.nonLinear && !s.needsReview,
    )
  )
    return null;
  const onTmdb = tmdbSeasons.find((s) => s.season === season);
  if (!onTmdb) return null;
  if (onTmdb.airYear != null && own.airYear != null && Math.abs(onTmdb.airYear - own.airYear) > 1)
    return null;
  const listed = target.seasons.some((s) => s.season === season);
  if (!listed && !tmdbSeasonsExtend(target.seasons, tmdbSeasons)) return null;
  const seasons = listed ? null : tmdbSeasons;
  return {
    placement: {
      season,
      rule: "approved_segments",
      approved: segments,
      ...(own.episodeCount > 0 ? { entryEpisodes: own.episodeCount } : {}),
    },
    seasons,
  };
}

/**
 * Whether the rules' own placement lines the entry up as the approved segments do. Not when the
 * rules only know that TMDB counts one episode fewer (`one_episode_fewer`) and the segments stop
 * short of the entry's last: they say which one it is (「奔跑吧 第二季」's 13th, a gala, #554).
 */
function agreesWithApproved(
  placement: CatalogEntrySeasonPlacement | null,
  approved: CatalogEntrySeasonPlacement,
): boolean {
  if (placement?.season !== approved.season) return false;
  const only = approved.approved?.length === 1 ? approved.approved[0]! : null;
  return (
    placement.rule !== "split_episodes" &&
    (placement.rule !== "one_episode_fewer" || only?.episodeEnd === null) &&
    only?.targetEpisodeStart === 1 &&
    only.episodeStart === 1 + (placement.episodeOffset ?? 0)
  );
}

/** `structure`'s seasons when the media's external IDs hold its TMDB ID, confirmed; else null. */
export function heldTmdbSeasons(
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[],
  structure: TmdbSeasonStructure | null | undefined,
): readonly SeasonSnapshot[] | null {
  if (!structure) return null;
  const held = externalIds.some(
    (ext) =>
      ext.namespace === "tmdb" && ext.status === "confirmed" && ext.nativeId === structure.nativeId,
  );
  return held ? structure.seasons : null;
}

/** `fetched` when the media's external IDs hold its series' TMDB ID, confirmed; else null. */
function heldTmdbSeasonEpisodes(
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[],
  fetched: TmdbSeasonEpisodes | null | undefined,
): SeasonEpisodeAirDates | null {
  if (!fetched) return null;
  return heldTmdbSeasons(externalIds, { nativeId: fetched.nativeId, seasons: [] }) ? fetched : null;
}

/**
 * The entry's titles without a bare sequel number that names the season it was placed on: Douban
 * calls 花样男子 season 2 「花样男子2」 (#262). 「第二季」「Season 2」 are already left out when titles
 * are compared; a number is left out only when it is the placed season, from season 2 on.
 */
export function titlesWithoutPlacedSeasonNumber(
  titles: readonly (string | null | undefined)[],
  season: number | null,
): string[] {
  if (season === null || season < 2) return [];
  return titles.flatMap((raw) => {
    const suffix = titleSeasonSuffix(raw);
    return suffix && !suffix.explicit && suffix.season === season ? [suffix.base] : [];
  });
}

const TITLE_BARE_YEAR_SUFFIX = /^(.*[^\d\s])\s*((?:19|20)\d{2})$/u;

/** A title ending in a bare year, and the title without it: 「创造营2020」 → 「创造营」, 2020. */
function titleBareYearSuffix(
  title: string | null | undefined,
): { base: string; year: number } | null {
  const m = TITLE_BARE_YEAR_SUFFIX.exec(title?.trim() ?? "");
  if (!m) return null;
  const base = m[1]!.trim();
  return normalizeTitleForComparison(base).length >= 2 ? { base, year: Number(m[2]) } : null;
}

/**
 * The entry's titles without a bare year that is the air year of the season it was placed on
 * (#472): Douban names a yearly season 「创造营2020」 (tv:102964's S3, 2020) or 「笑有新生2026」
 * (tv:306845's S2, 2026), as it names a sequel 「花样男子2」. Any other year stays: 「银翼杀手2049」
 * is a title.
 */
export function titlesWithoutPlacedSeasonYear(
  titles: readonly (string | null | undefined)[],
  airYear: number | null | undefined,
): string[] {
  if (airYear == null) return [];
  return titles.flatMap((raw) => {
    const suffix = titleBareYearSuffix(raw);
    return suffix?.year === airYear ? [suffix.base] : [];
  });
}

/**
 * The titles of a target holding its TMDB series, confirmed, without a bare season number or year
 * that names one of the series' regular seasons: such a media is named after one season, as the
 * holder of tv:102964 is 「创造营2019」 (S2, 2019, #472) and the holder of tv:259700 is
 * 「忙忙碌碌寻宝藏2」 (S2, #475). Only once the source is placed on the series: its own name then
 * meets the series' name, not that season's.
 */
export function titlesWithoutHeldSeasonMarker(
  titles: readonly (string | null | undefined)[],
  heldSeasons: readonly SeasonSnapshot[] | null,
): string[] {
  const regular = heldSeasons?.filter((s) => s.season > 0) ?? [];
  if (regular.length < 2) return [];
  return titles.flatMap((raw) => {
    const byYear = titleBareYearSuffix(raw);
    if (byYear && regular.some((s) => s.airYear === byYear.year)) return [byYear.base];
    const bySeason = titleSeasonSuffix(raw);
    return bySeason &&
      !bySeason.explicit &&
      bySeason.season >= 2 &&
      regular.some((s) => s.season === bySeason.season) &&
      normalizeTitleForComparison(bySeason.base).length >= 2
      ? [bySeason.base]
      : [];
  });
}

export type RequestedCatalogEntrySeasonResult =
  | { ok: true; placement: CatalogEntrySeasonPlacement }
  | {
      ok: false;
      reason:
        | "source_not_catalog_entry_season"
        | "season_not_in_target"
        | "episode_start_outside_season";
    };

/**
 * A season a reviewer confirmed for the source's own season 1 (#211). It must already be in the
 * target's season structure, and the source must be media built from one Douban/Bangumi entry.
 * `firstEpisode` is the target season's episode that the entry's episode 1 is (#241); it must lie
 * within the season's known episode count.
 */
export function requestedCatalogEntrySeason(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
  season: number,
  firstEpisode: number | null = null,
): RequestedCatalogEntrySeasonResult {
  const own = catalogEntryOwnSeason(source, target);
  if (!own) {
    return { ok: false, reason: "source_not_catalog_entry_season" };
  }
  const targetSeason = target.seasons.find((s) => s.season === season);
  if (!targetSeason) {
    return { ok: false, reason: "season_not_in_target" };
  }
  if (firstEpisode === null || firstEpisode === 1) {
    return { ok: true, placement: { season, rule: "requested" } };
  }
  if (targetSeason.episodeCount > 0 && firstEpisode > targetSeason.episodeCount) {
    return { ok: false, reason: "episode_start_outside_season" };
  }
  return {
    ok: true,
    placement: {
      season,
      rule: "requested",
      episodeOffset: firstEpisode - 1,
      ...(own.episodeCount > 0 ? { entryEpisodes: own.episodeCount } : {}),
    },
  };
}

/**
 * Where the entry's episodes land with an `episodeOffset` placement: shifted by the offset, an open
 * end stopping at the entry's last episode (the next 年番 starts after it). Flagged for review when
 * the range runs past the target season's known count or stays open.
 */
export function offsetCatalogEntryEpisodes(
  segment: { episodeStart: number; episodeEnd: number | null; needsReview?: boolean },
  placement: CatalogEntrySeasonPlacement,
  targetSeasonEpisodes: number | null,
): { episodeStart: number; episodeEnd: number | null; needsReview: boolean } {
  const offset = placement.episodeOffset ?? 0;
  const end = segment.episodeEnd ?? placement.entryEpisodes ?? null;
  const episodeEnd = end === null ? null : end + offset;
  const fits =
    episodeEnd !== null && targetSeasonEpisodes !== null && episodeEnd <= targetSeasonEpisodes;
  return {
    episodeStart: segment.episodeStart + offset,
    episodeEnd,
    needsReview: Boolean(segment.needsReview) || !fits,
  };
}

/**
 * Where a target's own Douban/Bangumi entry stops when a later 年番 is numbered on in its season
 * (#249): 「牧神记 年番1」 mapped S1 E1–open on 牧神记 claims every TMDB episode, so 年番2 at E53 can
 * never land beside it. Its own episode count bounds it: E1–52. Returns the bounded end, or null
 * when the segment is not such an open end or its own episodes would still reach the placed entry.
 */
export function boundedTargetCatalogEntryEnd(
  segment: {
    season: number;
    baseline: BaselineSource;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean;
  },
  episodeCount: number | null | undefined,
  placement: CatalogEntrySeasonPlacement | null,
  targetBaseline: BaselineSource | null,
): number | null {
  const offset = placement?.episodeOffset ?? 0;
  if (
    offset <= 0 ||
    segment.season !== placement!.season ||
    segment.baseline !== targetBaseline ||
    segment.episodeEnd !== null
  )
    return null;
  const end = catalogEntrySegmentEnd(segment, episodeCount);
  return end !== null && end <= offset ? end : null;
}

/**
 * The last episode a catalog entry's segment covers, in media coordinates: its own end, or for an
 * open end, where the entry's own episode count runs out. Null when that isn't known: a
 * non-linear segment, or an open end of an entry without a count.
 */
function catalogEntrySegmentEnd(
  segment: {
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean;
  },
  episodeCount: number | null | undefined,
): number | null {
  if (segment.nonLinear) return null;
  if (segment.episodeEnd !== null) return segment.episodeEnd;
  if (!episodeCount || episodeCount < segment.targetEpisodeStart) return null;
  return segment.episodeStart + episodeCount - segment.targetEpisodeStart;
}

export type CatalogEntryEpisodeGapResult =
  | {
      ok: true;
      season: number;
      firstEpisode: number;
      /**
       * The entry is of a later year than its season, the year TMDB dates `firstEpisode` in: the
       * series' own start says nothing against it (#639).
       */
      laterYear?: true;
    }
  | { ok: false; reason: string; details: Record<string, unknown> };

/**
 * Where a later season's catalog entry sits in one long season of the target, between the
 * entries already mapped there (#312). TMDB numbers 「师兄啊师兄」 on through all its seasons in one
 * S1 (2023, 169 集); its Douban 第一季 maps E1–13 there and its 年番1–3 E40–169, so 「师兄啊师兄
 * 第二季」 (2023, 26 集) is the 26 episodes left between them, E14–39. An open-ended entry first
 * stops at its own episode count, as before a 年番 (#249): 「冰之城墙」's 第一季 (15 集) maps S1
 * E1–open, so 「冰之城墙 第2季」 (13 集) is S1 E16–28.
 *
 * Only an entry whose title names a later season (第二季 on) that the target doesn't list is
 * placed, on the target's only regular season of its air year, which must count more episodes
 * than the entry. The episodes no entry of its namespace maps there must leave exactly one gap of
 * the entry's count (or, at the season's end, of one more: TMDB counts a trailing special, #291),
 * and exactly the seasons before the one its title names must lie before that gap: one entry
 * before 第二季. Null when the rule doesn't apply; a refusal says why it places nowhere.
 *
 * A later season not in the library yet leaves the gap longer than the entry (#318): TMDB numbers
 * 「华灯初上」's three parts of 8 on in S1 (24 集); with 第一季 at E1–8 and 第三季 not merged, 第二季
 * finds E9–24. When that is the only gap, it runs to the season's end, and exactly the seasons
 * before the one the title names lie before it, the entry is placed at its start, E9–16, but only
 * as TMDB's air dates confirm it (`episodes`, the season's episodes): its first episode aired in
 * the entry's year, as a new batch after the one before it (`BATCH_BREAK_DAYS` later or more), and
 * the episode after its last, where TMDB dates it, starts another batch. Without the dates it
 * refuses with `episode_gap_unverified`, for the caller to fetch them and ask again.
 *
 * On a series the pair was matched by an ID of (`matchedSeriesId`), two more cases rest on the
 * title's number and TMDB's dates together (`placeInDatedGap`, #639): several gaps of the entry's
 * count, and an entry of a later year than the target's only regular season began in.
 */
export function placeCatalogEntryInEpisodeGap(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide & {
    associations: readonly (Pick<
      MergeCandidateAssociation,
      "id" | "namespace" | "segments" | "episodeCount"
    > &
      Partial<Pick<MergeCandidateAssociation, "title" | "status" | "needsReview">>)[];
  },
  episodes: SeasonEpisodeAirDates | null = null,
  /** Where the entry premiered on the series, when that is located (ADR 0009). */
  premiere: CatalogEntryPremiere | null = null,
): CatalogEntryEpisodeGapResult | null {
  const own = catalogEntryOwnSeason(source, target);
  const part = titleSeasonPart(source.title) ?? titleSeasonPart(source.originalTitle);
  if (part?.part === 2)
    return placeSecondPartInEpisodeGap(own, part.base, source, target, episodes);
  const named = titleSeasonNumber(source.title);
  if (!own || own.episodeCount <= 0 || own.airYear == null || named === null || named < 2)
    return null;
  if (target.seasons.some((s) => s.season === named)) return null;
  const sameYear = target.seasons.filter((s) => s.season > 0 && s.airYear === own.airYear);
  // A show TMDB numbers on for years keeps the year it began in: 「完美世界 第六季」 is of 2025, its
  // S1 of 2021 (#639).
  const regular = target.seasons.filter((s) => s.season > 0);
  const only = source.matchedSeriesId === true && regular.length === 1 ? regular[0]! : null;
  const laterYear = only?.airYear != null && only.airYear < own.airYear;
  const season = sameYear.length === 1 ? sameYear[0]! : laterYear ? only : null;
  if (!season || season.episodeCount <= own.episodeCount) return null;
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    reason,
    details: {
      titleSeason: named,
      entryEpisodes: own.episodeCount,
      entryAirYear: own.airYear,
      season: season.season,
      seasonEpisodes: season.episodeCount,
      ...extra,
    },
  });

  const mapped = catalogEntryRuns(source, target, season);
  if (!Array.isArray(mapped)) return refuse(mapped.reason, { associationId: mapped.associationId });
  const runs = mapped;
  if (runs.length === 0) return null;

  const gaps: Array<{ start: number; end: number }> = [];
  let next = 1;
  for (const run of runs) {
    if (run.start > next) gaps.push({ start: next, end: run.start - 1 });
    next = Math.max(next, run.end + 1);
  }
  if (next <= season.episodeCount) gaps.push({ start: next, end: season.episodeCount });
  const fits = gaps.filter((g) => {
    const length = g.end - g.start + 1;
    return (
      length === own.episodeCount ||
      (g.end === season.episodeCount && isTrailingExtraEpisodeCount(own.episodeCount, length))
    );
  });
  if (laterYear || (fits.length > 1 && source.matchedSeriesId === true))
    return placeInDatedGap(source, target, { named, own, season, runs, gaps, fits }, refuse, {
      episodes,
      premiere,
    });
  // The only gap, at the season's end and longer than the entry: a later season isn't mapped yet
  // (#318). A gap between two entries that the entry doesn't fill is a count that disagrees.
  const single = fits.length === 0 && gaps.length === 1 ? gaps[0]! : null;
  const longer =
    single && single.end === season.episodeCount && single.end - single.start + 1 > own.episodeCount
      ? single
      : null;
  if (fits.length !== 1 && !longer) return refuse("no_unique_episode_gap", { gaps });
  const gap = longer ?? fits[0]!;
  const before = new Set(runs.filter((r) => r.end < gap.start).map((r) => r.id));
  const straddling = runs.some((r) => before.has(r.id) && r.start > gap.end);
  if (before.size !== named - 1 || straddling)
    return refuse("episode_gap_order_mismatch", { gap, entriesBefore: before.size });
  if (longer) {
    if (!episodes || episodes.season !== season.season)
      return refuse("episode_gap_unverified", { gap });
    const dates = gapStartAirDates(episodes.episodes, gap.start, own.episodeCount);
    if (!startsAirBatch(dates, own.airYear))
      return refuse("episode_gap_air_dates_mismatch", { gap, airDates: dates });
  }
  return { ok: true, season: season.season, firstEpisode: gap.start };
}

type GapTarget = Parameters<typeof placeCatalogEntryInEpisodeGap>[1];
type CatalogEntryRun = { id: string; start: number; end: number };
type EpisodeGap = { start: number; end: number };

/**
 * The one gap of the entry's count that both its title's season number and TMDB's dates point to
 * (#639). TMDB numbers 「完美世界」 on in S1 (2021, 338 集); with 第一, 三, 四, 五, 七季 mapped, E27–78
 * and E235–286 are open, 52 each: 第二季 (2021) is the first, 第六季 (2025) the second. All of these
 * must hold:
 *
 * - the original title names no other season, and every entry on the season is confirmed and
 *   unflagged, on episodes of its own: the order is counted by them;
 * - exactly the seasons before the one the title names lie before the gap, each a mapped entry or
 *   an earlier gap of the entry's own count, a season not merged yet. An earlier gap of another
 *   count could be any number of seasons, so nothing is placed after it;
 * - TMDB dates the gap's first episode in the entry's year (`episodes`, else
 *   `episode_gap_unverified`, for the caller to fetch them and ask again). It need not start a
 *   batch: a weekly show runs on from one season to the next without a break;
 * - a premiere, when it is located on the series, is less than `BATCH_BREAK_DAYS` from that date.
 *   Not the same day: Douban's 第六季 premiered 2025-10-03, TMDB's E235 is of 2025-10-09.
 */
function placeInDatedGap(
  source: SeasonPlacementSide,
  target: GapTarget,
  found: {
    named: number;
    own: SeasonSnapshot;
    season: SeasonSnapshot;
    runs: readonly CatalogEntryRun[];
    gaps: readonly EpisodeGap[];
    fits: readonly EpisodeGap[];
  },
  refuse: (
    reason: string,
    extra?: Record<string, unknown>,
  ) => Extract<CatalogEntryEpisodeGapResult, { ok: false }>,
  evidence: { episodes: SeasonEpisodeAirDates | null; premiere: CatalogEntryPremiere | null },
): CatalogEntryEpisodeGapResult {
  const { named, own, season, runs, gaps, fits } = found;
  if ((titleSeasonNumber(source.originalTitle) ?? named) !== named)
    return refuse("title_season_conflict");
  const unproven = target.associations.find(
    (a) =>
      runs.some((r) => r.id === a.id) &&
      (a.status === "seed_unconfirmed" || a.needsReview === true),
  );
  if (unproven)
    return refuse("unconfirmed_catalog_entry_positions", { associationId: unproven.id });
  // Entries sharing episodes leave no order to count seasons by.
  if (runs.some((r, i) => runs.slice(0, i).some((other) => other.end >= r.start)))
    return refuse("episode_gap_order_mismatch", { gaps });
  if (fits.length === 0) return refuse("no_unique_episode_gap", { gaps });
  const gap = fits.find((fit) => {
    const before = new Set(runs.filter((r) => r.end < fit.start).map((r) => r.id));
    const open = gaps.filter((g) => g.end < fit.start);
    return (
      before.size + open.length === named - 1 &&
      open.every((g) => g.end - g.start + 1 === own.episodeCount) &&
      !runs.some((r) => before.has(r.id) && r.start > fit.end)
    );
  });
  if (!gap) return refuse("episode_gap_order_mismatch", { gaps });
  const { episodes, premiere } = evidence;
  if (episodes?.season !== season.season) return refuse("episode_gap_unverified", { gap });
  const airDate = episodes.episodes.find((e) => e.episode === gap.start)?.airDate ?? null;
  if (!airDate || Number(airDate.slice(0, 4)) !== own.airYear)
    return refuse("episode_gap_air_dates_mismatch", { gap, airDate });
  if (premiere) {
    const apart = daysBetween(premiere.premiereDate, airDate);
    if (apart === null || Math.abs(apart) >= BATCH_BREAK_DAYS)
      return refuse("episode_gap_premiere_mismatch", {
        gap,
        airDate,
        premiereDate: premiere.premiereDate,
      });
  }
  return {
    ok: true,
    season: season.season,
    firstEpisode: gap.start,
    ...(own.airYear !== season.airYear ? { laterYear: true as const } : {}),
  };
}

/**
 * Each of the target's entries in the source's namespace mapped on `season`, as runs in the
 * target's numbering sorted by start; or why their positions aren't known: an entry covering the
 * whole media, or a segment whose end isn't known or runs past the season. A non-linear segment
 * with an explicit end still occupies its range (#409): 「京剧猫（上）」 mapped S1 E1–20 non-linear
 * holds E1–20, though its own episodes don't line up 1:1 there. With an open end it doesn't.
 */
export function catalogEntryRuns(
  source: Pick<SeasonPlacementSide, "baseline">,
  target: GapTarget,
  season: SeasonSnapshot,
): CatalogEntryRun[] | { reason: string; associationId: string } {
  const runs: CatalogEntryRun[] = [];
  for (const a of target.associations) {
    if (a.namespace !== source.baseline) continue;
    if (a.segments.length === 0)
      return { reason: "whole_media_catalog_entry", associationId: a.id };
    for (const s of a.segments) {
      if (s.season !== season.season || s.baseline !== target.baseline) continue;
      const end = s.needsReview
        ? null
        : s.nonLinear
          ? s.episodeEnd
          : catalogEntrySegmentEnd(s, a.episodeCount);
      if (end === null || end > season.episodeCount)
        return { reason: "unknown_catalog_entry_positions", associationId: a.id };
      runs.push({ id: a.id, start: s.episodeStart, end });
    }
  }
  return runs.sort((a, b) => a.start - b.start);
}

/**
 * A title naming one of two parts Douban splits a season into: 「京剧猫（上）」 → part 1 of
 * 「京剧猫」, 「京剧猫（下）」 → part 2 (#395). Also 「上部」/「下部」 and 「上篇」/「下篇」.
 */
export function titleSeasonPart(
  title: string | null | undefined,
): { base: string; part: 1 | 2 } | null {
  const m = title
    ? /^(.*\S)\s*(?:[（(]\s*([上下])\s*[)）]|([上下])[部篇])$/u.exec(title.trim())
    : null;
  if (!m) return null;
  const base = m[1]!.trim();
  return base ? { base, part: (m[2] ?? m[3]) === "上" ? 1 : 2 } : null;
}

/**
 * Where the second part of a season Douban splits in two goes, when TMDB numbers both parts on in
 * one season (#395). 「京剧猫（上）」 (2015, 20 集) maps tv:89104's S1 E1–20; 「京剧猫（下）」 (2016,
 * 40 集) is E21–60 of that same 60-episode season, which began in 2015.
 *
 * The target must already hold the first part (the same title with 「（上）」「上部」「上篇」) in
 * the source's namespace, mapped on one of its seasons at known positions. The second part goes in
 * the gap right after the first part's last episode, which must be exactly its count long (or, at
 * the season's end, one more: TMDB counts a trailing special, #291). Its air year must lie between
 * the season's first year and the year TMDB dates the gap's first episode: those dates, when given,
 * must put that episode in the entry's year. A season that began in an earlier year than the entry
 * waits on them (`episode_gap_unverified`), for the caller to fetch them and ask again. Null when
 * the target holds no first part; a refusal says why the part places nowhere.
 */
function placeSecondPartInEpisodeGap(
  own: SeasonSnapshot | null,
  base: string,
  source: SeasonPlacementSide,
  target: GapTarget,
  episodes: SeasonEpisodeAirDates | null,
): CatalogEntryEpisodeGapResult | null {
  if (!own || own.episodeCount <= 0 || own.airYear == null) return null;
  const key = normalizeTitleForComparison(base);
  const firstParts = target.associations.filter((a) => {
    // A seed's place is still unconfirmed: it can't anchor another entry's.
    if (a.namespace !== source.baseline || a.status === "seed_unconfirmed") return false;
    const part = titleSeasonPart(a.title);
    return part?.part === 1 && normalizeTitleForComparison(part.base) === key;
  });
  if (firstParts.length !== 1) return null;
  const first = firstParts[0]!;
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    reason,
    details: {
      firstPartAssociationId: first.id,
      entryEpisodes: own.episodeCount,
      entryAirYear: own.airYear,
      ...extra,
    },
  });
  const onSeasons = first.segments.filter((s) => s.baseline === target.baseline && s.season > 0);
  const season =
    onSeasons.length === 1 && first.segments.length === 1
      ? target.seasons.find((s) => s.season === onSeasons[0]!.season)
      : undefined;
  if (!season) return refuse("unknown_catalog_entry_positions", { associationId: first.id });
  const mapped = catalogEntryRuns(source, target, season);
  if (!Array.isArray(mapped))
    return refuse(mapped.reason, { season: season.season, associationId: mapped.associationId });
  const firstEnd = mapped.find((r) => r.id === first.id)!.end;
  const start = firstEnd + 1;
  const next = mapped.filter((r) => r.end >= start).map((r) => r.start);
  const end = Math.min(season.episodeCount, ...next.map((n) => n - 1));
  const gap = { start, end };
  const length = end - start + 1;
  const seasonDetails = { season: season.season, seasonEpisodes: season.episodeCount, gap };
  if (
    length !== own.episodeCount &&
    !(end === season.episodeCount && isTrailingExtraEpisodeCount(own.episodeCount, length))
  )
    return refuse("part_episode_gap_mismatch", seasonDetails);
  if (season.airYear == null || own.airYear < season.airYear)
    return refuse("part_air_year_mismatch", { ...seasonDetails, seasonAirYear: season.airYear });
  if (episodes && episodes.season === season.season) {
    const airDate = episodes.episodes.find((e) => e.episode === start)?.airDate ?? null;
    if (!airDate || Number(airDate.slice(0, 4)) !== own.airYear)
      return refuse("episode_gap_air_dates_mismatch", { ...seasonDetails, airDate });
  } else if (own.airYear !== season.airYear) {
    return refuse("episode_gap_unverified", seasonDetails);
  }
  return { ok: true, season: season.season, firstEpisode: start };
}

const TITLE_PART_SUFFIX =
  /^(.*\S)\s*(?:\bpart\s*\.?\s*(\d{1,2})|第\s*([0-9一二三四五六七八九十]{1,3})\s*(?:部分|クール))$/iu;

/** A title ending in a numbered part: 「X Part 2」, 「X Part.2」, 「X 第二部分」, 「X 第2クール」. */
function titlePart(title: string | null | undefined): { base: string; part: number } | null {
  const m = TITLE_PART_SUFFIX.exec(title?.trim() ?? "");
  const part = m ? parseSmallNumeral(m[2] ?? m[3]!) : null;
  return part ? { base: m![1]!.trim(), part } : null;
}

/** 「石纪元 第三季 Part 2」 → part 2 of season 3 of 「石纪元」: a part right after an explicit season. */
function titleNamedSeasonPart(
  title: string | null | undefined,
): { base: string; season: number; part: number } | null {
  const numbered = titlePart(title);
  const suffix = numbered && titleSeasonSuffix(numbered.base);
  return suffix?.explicit
    ? { base: suffix.base, season: suffix.season, part: numbered!.part }
    : null;
}

/**
 * The later part (from 2 on) of a season an entry's title or original title names (#548).
 * `conflict` when the other title names another season or part.
 */
export function entryNamedSeasonPart(
  entry: Pick<SeasonPlacementSide, "title" | "originalTitle">,
): { base: string; season: number; part: number; conflict: boolean } | null {
  const titles = [entry.title, entry.originalTitle];
  const named = titles.map(titleNamedSeasonPart).find((p) => p !== null);
  if (!named) return null;
  const conflict = titles.some(
    (t) =>
      (titleSeasonNumber(t) ?? named.season) !== named.season ||
      (titlePart(t)?.part ?? named.part) !== named.part,
  );
  return named.part >= 2 || conflict ? { ...named, conflict } : null;
}

/** Whether a title is the start of the season `part` belongs to: the season itself, or its Part 1. */
function namesSeasonStart(
  title: string | null | undefined,
  part: { base: string; season: number },
): boolean {
  const same = (base: string, season: number) =>
    season === part.season &&
    normalizeTitleForComparison(base) === normalizeTitleForComparison(part.base);
  const named = titleNamedSeasonPart(title);
  if (named) return named.part === 1 && same(named.base, named.season);
  const suffix = titleSeasonSuffix(title);
  if (suffix) return suffix.explicit && same(suffix.base, suffix.season);
  // A show's first season often goes without its number: 「间谍过家家」 before 「第一季 Part.2」.
  return !!title && titleSeasonNumber(title) === null && same(title, 1);
}

/**
 * Where a later part of a season goes whose title says so, when TMDB numbers the parts on in one
 * season (#548): 「石纪元 第三季 Part 2」 (2023, 11 集, from 2023-10-12) is tv:86031's S3 E12–22 after
 * 「石纪元 第三季」 on E1–11, and 「石纪元 第四季 Part 3」 (2026, 13 集, from 2026-04-02) S4 E25–37,
 * whether or not Part 2 is mapped on E13–24 yet. Null when the titles name no such part; for one
 * that does, this decides alone, and a refusal says why: any other rule would put a half on its
 * whole season (11 集 of S3's 22 look like an entry in parts).
 *
 * All of these must hold:
 *
 * - the source was matched by an ID of the TMDB series the target holds, confirmed
 *   (`matchedSeriesId`), and the target lists the season its title names as TMDB does; titles
 *   naming two seasons or two parts place nothing;
 * - every entry of its namespace on that season is confirmed, unflagged, at known positions, and
 *   the season itself (「石纪元 第三季」, or its Part 1) is one of them, from episode 1;
 * - part N has at most N - 1 entries before it. With all of them mapped they reach right up to its
 *   first episode; with fewer, they leave episodes open for the missing ones. Entries whose titles
 *   name a part of the season lie in order around it;
 * - its first episode is the one that aired on its premiere (`premiere`, ADR 0009), in the entry's
 *   year. A premiere anywhere else refuses. Without one, only the end of an unbroken run of all the
 *   earlier parts is a start, in the season's own year or, later, the year TMDB dates that episode
 *   (`episodes`, else `episode_gap_unverified`, for the caller to fetch them and ask again);
 * - its count is exactly what is free from there to the next entry or the season's end. When more
 *   is free, a later part isn't mapped yet: only with a premiere, and TMDB's air dates showing a
 *   batch of its own (`startsAirBatch`) that a later, dated one follows (`episodes`, as above).
 *
 * `premiere.imdbConflict` says nothing here: Douban files the season's first episode under the
 * entry this part follows.
 */
export function placeNamedSeasonPart(
  source: SeasonPlacementSide,
  target: GapTarget,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
  premiere: CatalogEntryPremiere | null = null,
  episodes: SeasonEpisodeAirDates | null = null,
): CatalogEntryEpisodeGapResult | null {
  const own = catalogEntryOwnSeason(source, target);
  const part = entryNamedSeasonPart(source);
  if (!own || !part) return null;
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    reason,
    details: {
      season: part.season,
      part: part.part,
      entryEpisodes: own.episodeCount,
      entryAirYear: own.airYear ?? null,
      ...extra,
    },
  });
  if (part.conflict) return refuse("part_title_conflict");
  if (source.matchedSeriesId !== true || !tmdbSeasons) return refuse("part_series_unconfirmed");
  if (own.episodeCount <= 0 || own.airYear == null) return refuse("part_entry_incomplete");
  const season = target.seasons.find((s) => s.season === part.season && s.season > 0);
  if (!season || season.airYear == null || !tmdbSeasonsExtend([season], tmdbSeasons))
    return refuse("part_season_not_in_target");
  const runs = catalogEntryRuns(source, target, season);
  if (!Array.isArray(runs)) return refuse(runs.reason, { associationId: runs.associationId });
  const entries = new Map(target.associations.map((a) => [a.id, a]));
  const unconfirmed = runs.find((r) => entries.get(r.id)?.status === "seed_unconfirmed");
  if (unconfirmed) return refuse("part_season_unconfirmed", { associationId: unconfirmed.id });
  // Flagged as a whole when its content no longer matches (`invalidation.ts`), its segments not.
  const flagged = runs.find((r) => entries.get(r.id)?.needsReview === true);
  if (flagged) return refuse("part_season_needs_review", { associationId: flagged.id });

  // The episodes from the season's first on that entries cover without a break.
  let covered = 0;
  for (const run of runs) if (run.start <= covered + 1) covered = Math.max(covered, run.end);
  if (premiere && (premiere.season !== part.season || premiere.firstEpisode <= 1))
    return refuse("part_premiere_mismatch", {
      premiereDate: premiere.premiereDate,
      premiere: { season: premiere.season, episode: premiere.firstEpisode },
    });
  const start = premiere?.firstEpisode ?? covered + 1;

  const before = runs.filter((r) => r.end < start);
  const after = runs.filter((r) => r.end >= start);
  const anchored = before.some(
    (r) => r.start === 1 && namesSeasonStart(entries.get(r.id)?.title, part),
  );
  if (!anchored) return refuse("part_season_start_missing", { firstEpisode: start });
  const earlier = new Set(before.map((r) => r.id)).size;
  const unbroken = covered >= start - 1;
  const inOrder = runs.every((r) => {
    const other = titleNamedSeasonPart(entries.get(r.id)?.title);
    if (!other || other.season !== part.season) return true;
    return other.part < part.part ? r.end < start : other.part > part.part && r.start > start;
  });
  if (!inOrder || earlier > part.part - 1 || (earlier === part.part - 1) !== unbroken)
    return refuse("part_order_mismatch", { firstEpisode: start, entriesBefore: earlier });

  const end = Math.min(season.episodeCount, ...after.map((r) => r.start - 1));
  const free = end - start + 1;
  const gap = { start, end };
  if (free < own.episodeCount || (free > own.episodeCount && !premiere))
    return refuse("part_episode_gap_mismatch", { seasonEpisodes: season.episodeCount, gap });
  const dated = episodes?.season === season.season ? episodes.episodes : null;
  if (premiere) {
    const years = [premiere.premiereDate, premiere.airDate].map((d) => Number(d.slice(0, 4)));
    if (!years.includes(own.airYear))
      return refuse("part_air_year_mismatch", { gap, airDate: premiere.airDate });
    if (free > own.episodeCount) {
      if (!dated) return refuse("episode_gap_unverified", { gap });
      const dates = gapStartAirDates(dated, start, own.episodeCount);
      if (!dates.next || !startsAirBatch(dates, own.airYear))
        return refuse("episode_gap_air_dates_mismatch", { gap, airDates: dates });
    }
  } else if (own.airYear < season.airYear) {
    return refuse("part_air_year_mismatch", { gap, seasonAirYear: season.airYear });
  } else if (dated) {
    const airDate = dated.find((e) => e.episode === start)?.airDate ?? null;
    if (!airDate || Number(airDate.slice(0, 4)) !== own.airYear)
      return refuse("episode_gap_air_dates_mismatch", { gap, airDate });
  } else if (own.airYear !== season.airYear) {
    return refuse("episode_gap_unverified", { gap });
  }
  return { ok: true, season: season.season, firstEpisode: start };
}

/** A normalized arc or season name without the 篇 TMDB ends some with: 「石之海篇」 is 「石之海」. */
function withoutArcSuffix(name: string): string {
  const bare = name.replace(/[篇编編]$/u, "");
  return bare.length >= 2 ? bare : name;
}

/**
 * The regular seasons whose TMDB name is the arc `title` names after the series' own title, and
 * that series title: 「JOJO的奇妙冒险 石之海」 → tv:45790's S5 「石之海篇」 (#629). The whole rest of the
 * title must be the name, a trailing 篇 aside; a generic or numbered name is no arc.
 */
function arcSeasonsOfTitle(
  title: string,
  tmdbNames: TmdbSeasonNames,
): { seriesTitle: string; seasons: number[] } | null {
  const full = normalizeTitleForComparison(title);
  const series = normalizedSeriesTitles(tmdbNames);
  for (const raw of tmdbNames.seriesTitles) {
    const seriesTitle = raw ? normalizeTitleForComparison(raw) : "";
    if (seriesTitle.length < 2 || !full.startsWith(seriesTitle)) continue;
    const arc = full.slice(seriesTitle.length);
    if (arc.length < 2) continue;
    const seasons = Object.entries(tmdbNames.names).flatMap(([n, name]) =>
      Number(n) > 0 &&
      seasonNameKeys(name, series).some((k) => withoutArcSuffix(k) === withoutArcSuffix(arc))
        ? [Number(n)]
        : [],
    );
    if (seasons.length > 0) return { seriesTitle: raw!, seasons };
  }
  return null;
}

/**
 * The series' title in an entry's titles that name a numbered part of the arc TMDB calls season
 * `season`, and no other (#629): 「JOJO的奇妙冒险 石之海 Part.3」 is 「JOJO的奇妙冒险」 once placed on
 * tv:45790's S5 「石之海篇」, as `titlesWithoutPlacedSeasonName` leaves out a whole season's name.
 */
export function titlesWithoutPlacedArcPart(
  titles: readonly (string | null | undefined)[],
  season: number | null,
  tmdbNames: TmdbSeasonNames | null,
): string[] {
  if (season === null || !tmdbNames) return [];
  return titles.flatMap((title) => {
    const part = titlePart(title);
    const arc = part && arcSeasonsOfTitle(part.base, tmdbNames);
    return arc?.seasons.length === 1 && arc.seasons[0] === season ? [arc.seriesTitle] : [];
  });
}

/**
 * Where a later part of an arc goes whose TMDB season carries the arc's name and numbers all its
 * parts on (#629): 「JOJO的奇妙冒险 石之海 Part.3」 (2022, 14 集) is tv:45790's S5 「石之海篇」 (38 集)
 * E25–38, after Part.2 on E13–24, with Part 1 not mapped yet. Its title names no season number, so
 * `placeNamedSeasonPart` says nothing of it. Null when the title is no such part, or its arc names
 * no regular season or two of them, or one no longer than the entry; for one that is, this decides
 * alone, and a refusal says why. All of these must hold:
 *
 * - the source was matched by an ID of the TMDB series the target holds, confirmed
 *   (`matchedSeriesId`), the target lists that season as TMDB does, and the original title names no
 *   other part;
 * - every entry of its namespace on that season is confirmed, unflagged, at known positions;
 * - the episodes they leave open have exactly one gap of the entry's count, every other being
 *   shorter; it isn't the season's start, and an entry ends right before it;
 * - what lies before the gap, entries and shorter gaps alike, is exactly the parts before this one
 *   (Part 1's gap E1–12 and Part.2 before Part.3), and an entry titled as a part is in its place;
 * - a premiere, when it is located (`premiere`, ADR 0009), is the gap's first episode;
 * - the entry's year is the season's, or later, the year TMDB dates the gap's first episode
 *   (`episodes`, else `episode_gap_unverified`, for the caller to fetch them and ask again).
 *   Douban dates Part.3 by its early release on streaming (2022-12-01), TMDB E25 by its broadcast
 *   (2023-01-07): in the season's own year the unique range decides.
 */
export function placeNamedArcPart(
  source: SeasonPlacementSide,
  target: GapTarget,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
  tmdbNames: TmdbSeasonNames | null,
  premiere: CatalogEntryPremiere | null = null,
  episodes: SeasonEpisodeAirDates | null = null,
): CatalogEntryEpisodeGapResult | null {
  const own = catalogEntryOwnSeason(source, target);
  const named = titlePart(source.title);
  if (!own || !named || named.part < 2 || !tmdbSeasons || !tmdbNames) return null;
  if (
    [named.base, titlePart(source.originalTitle)?.base].some((t) => titleSeasonNumber(t) !== null)
  )
    return null;
  const arc = arcSeasonsOfTitle(named.base, tmdbNames);
  if (arc?.seasons.length !== 1) return null;
  const listed = tmdbSeasons.find((s) => s.season === arc.seasons[0]);
  if (!listed || own.episodeCount <= 0 || listed.episodeCount <= own.episodeCount) return null;
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    reason,
    details: {
      season: listed.season,
      part: named.part,
      entryEpisodes: own.episodeCount,
      entryAirYear: own.airYear ?? null,
      ...extra,
    },
  });
  if ((titlePart(source.originalTitle)?.part ?? named.part) !== named.part)
    return refuse("part_title_conflict");
  if (source.matchedSeriesId !== true) return refuse("part_series_unconfirmed");
  if (own.airYear == null) return refuse("part_entry_incomplete");
  const season = target.seasons.find((s) => s.season === listed.season);
  if (!season || season.airYear == null || !tmdbSeasonsExtend([season], tmdbSeasons))
    return refuse("part_season_not_in_target");
  const runs = catalogEntryRuns(source, target, season);
  if (!Array.isArray(runs)) return refuse(runs.reason, { associationId: runs.associationId });
  const entries = new Map(target.associations.map((a) => [a.id, a]));
  const unconfirmed = runs.find((r) => entries.get(r.id)?.status === "seed_unconfirmed");
  if (unconfirmed) return refuse("part_season_unconfirmed", { associationId: unconfirmed.id });
  const flagged = runs.find((r) => entries.get(r.id)?.needsReview === true);
  if (flagged) return refuse("part_season_needs_review", { associationId: flagged.id });

  // The season in order: each entry's run, and the episodes left open between them.
  const pieces: Array<{ id: string | null; start: number; end: number }> = [];
  let next = 1;
  for (const run of [...runs, null]) {
    const start = run?.start ?? season.episodeCount + 1;
    if (start > next) pieces.push({ id: null, start: next, end: start - 1 });
    // Runs sharing episodes leave no order to count parts by.
    if (start < next) return refuse("part_order_mismatch", { episode: start });
    if (run) pieces.push(run);
    next = (run?.end ?? season.episodeCount) + 1;
  }
  const gaps = pieces.filter((p) => p.id === null);
  const wide = gaps.filter((g) => g.end - g.start + 1 >= own.episodeCount);
  const gap = wide[0];
  if (wide.length !== 1 || !gap || gap.end - gap.start + 1 !== own.episodeCount)
    return refuse("no_unique_episode_gap", {
      seasonEpisodes: season.episodeCount,
      gaps: gaps.map(({ start, end }) => ({ start, end })),
    });
  const range = { start: gap.start, end: gap.end };
  const position = pieces.indexOf(gap);
  const inPlace = pieces.every((p, i) => {
    const other = p.id === null ? null : titlePart(entries.get(p.id)?.title);
    return !other || other.part === i + 1;
  });
  if (position !== named.part - 1 || pieces[position - 1]!.id === null || !inPlace)
    return refuse("part_order_mismatch", { gap: range, piecesBefore: position });
  if (premiere && (premiere.season !== season.season || premiere.firstEpisode !== gap.start))
    return refuse("part_premiere_mismatch", {
      gap: range,
      premiereDate: premiere.premiereDate,
      premiere: { season: premiere.season, episode: premiere.firstEpisode },
    });
  if (own.airYear < season.airYear)
    return refuse("part_air_year_mismatch", { gap: range, seasonAirYear: season.airYear });
  if (own.airYear !== season.airYear) {
    if (episodes?.season !== season.season) return refuse("episode_gap_unverified", { gap: range });
    const airDate = episodes.episodes.find((e) => e.episode === gap.start)?.airDate ?? null;
    if (!airDate || Number(airDate.slice(0, 4)) !== own.airYear)
      return refuse("episode_gap_air_dates_mismatch", { gap: range, airDate });
  }
  return { ok: true, season: season.season, firstEpisode: gap.start };
}

/** A TMDB season's episodes with their air dates (`YYYY-MM-DD`), as the caller fetched them. */
export interface SeasonEpisodeAirDates {
  season: number;
  episodes: readonly { episode: number; airDate: string | null }[];
}

/** TMDB's episodes of one season of the series with TMDB ID `nativeId` (`tv:130330`). */
export interface TmdbSeasonEpisodes extends SeasonEpisodeAirDates {
  nativeId: string;
}

/**
 * Two episodes this many days apart or more aired in different batches: a streaming part released
 * at once, or a broadcast cour after a break (「华灯初上」 E8 2021-11-27, E9 2021-12-30). Weekly
 * episodes of one batch are 7 days apart, with a skipped week or two at most.
 */
export const BATCH_BREAK_DAYS = 28;

interface GapStartAirDates {
  /** The last episode before the gap. */
  previous: string | null;
  first: string | null;
  last: string | null;
  /** The episode after the entry's last, where TMDB dates it. */
  next: string | null;
}

function gapStartAirDates(
  episodes: SeasonEpisodeAirDates["episodes"],
  firstEpisode: number,
  count: number,
): GapStartAirDates {
  const date = (n: number) => episodes.find((e) => e.episode === n)?.airDate ?? null;
  const lastEpisode = firstEpisode + count - 1;
  return {
    previous: date(firstEpisode - 1),
    first: date(firstEpisode),
    last: date(lastEpisode),
    next: date(lastEpisode + 1),
  };
}

function daysBetween(from: string, to: string): number | null {
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? null : (b - a) / 86_400_000;
}

/** Whether the entry's run starts a new batch in its own year and the next run starts another. */
function startsAirBatch(dates: GapStartAirDates, airYear: number): boolean {
  const { previous, first, last, next } = dates;
  if (!previous || !first || Number(first.slice(0, 4)) !== airYear) return false;
  const breakBefore = daysBetween(previous, first);
  if (breakBefore === null || breakBefore < BATCH_BREAK_DAYS) return false;
  // An episode after the entry that TMDB dates must start a batch of its own; an undated one
  // (not scheduled yet) says nothing.
  if (!next) return true;
  const breakAfter = last ? daysBetween(last, next) : null;
  return breakAfter !== null && breakAfter >= BATCH_BREAK_DAYS;
}

/**
 * The evidence that a catalog entry whose title names a season of the target is not that season
 * by any rule: the season has the entry's air year but another episode count the rules don't
 * accept (#312). 「黑色五叶草 第二季」 lists 24 集 of 2026, TMDB's S2 of 2026 26: whether TMDB adds
 * two episodes after Douban's 24 or numbers them otherwise, the count doesn't say. Null otherwise.
 */
export function namedSeasonCountMismatch(
  source: SeasonPlacementSide,
  target: SeasonPlacementSide,
): Record<string, unknown> | null {
  const own = catalogEntryOwnSeason(source, target);
  const named = titleSeasonNumber(source.title);
  if (!own || own.airYear == null || named === null) return null;
  const season = target.seasons.find((s) => s.season === named);
  if (!season || season.airYear !== own.airYear || season.episodeCount === own.episodeCount)
    return null;
  return {
    titleSeason: named,
    entryEpisodes: own.episodeCount,
    entryAirYear: own.airYear,
    seasonEpisodes: season.episodeCount,
  };
}

/**
 * Whether a segment on the entry's own season 1 covers all of it: from episode 1 to its last
 * episode or an open end. Only such a segment covers a whole season the entry is split into.
 */
export function coversWholeCatalogEntrySeason(
  segment: { episodeStart: number; episodeEnd: number | null },
  placement: CatalogEntrySeasonPlacement,
): boolean {
  return (
    segment.episodeStart === 1 &&
    (segment.episodeEnd === null ||
      (placement.entryEpisodes !== undefined && segment.episodeEnd >= placement.entryEpisodes))
  );
}

/**
 * Moves the source's own-baseline season-1 segments onto the placed season of the target's
 * baseline. A `split_episodes` placement has no one-to-one positions: a segment covering the
 * whole entry becomes the whole season, non-linear; a segment covering part of it (E7–12 of 12)
 * can't say which parts it covers, so it keeps its range, non-linear, and is flagged for review
 * rather than growing to the whole season.
 */
export function rebaseCatalogEntrySegments<
  S extends {
    season: number;
    baseline: BaselineSource;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean;
    needsReview?: boolean;
  },
>(
  segments: readonly S[],
  sourceBaseline: BaselineSource,
  placement: CatalogEntrySeasonPlacement,
  targetBaseline: BaselineSource,
): S[] {
  if (placement.approved) {
    const { approved } = placement;
    return segments.flatMap((s) =>
      s.season === 1 && s.baseline === sourceBaseline
        ? approvedEpisodes(s, placement, approved).map((moved) => ({
            ...s,
            ...moved,
            baseline: targetBaseline,
          }))
        : [s],
    );
  }
  return segments.map((s) => {
    if (s.season !== 1 || s.baseline !== sourceBaseline) return s;
    const moved = { ...s, season: placement.season, baseline: targetBaseline };
    if (placement.episodeOffset) {
      const shifted = offsetCatalogEntryEpisodes(s, placement, null);
      // A change request's segments carry no review flag of their own: the evidence check decides.
      return { ...moved, episodeStart: shifted.episodeStart, episodeEnd: shifted.episodeEnd };
    }
    if (boundsOpenEndAtEntryCount(placement))
      return { ...moved, episodeEnd: s.episodeEnd ?? placement.entryEpisodes ?? null };
    if (placement.rule !== "split_episodes") return moved;
    return coversWholeCatalogEntrySeason(s, placement)
      ? { ...moved, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true }
      : { ...moved, nonLinear: true, needsReview: true };
  });
}

/**
 * One segment of the source's own season 1 where the approved segments put its episodes (#540): its
 * part in each of them, at the positions it had. With S3 E1–5 approved at the entry's position 2,
 * a collection's S1 E1–3 at position 1 is S3 E1–2 at position 2. A non-linear segment has no
 * positions to cut: one covering the whole entry covers the approved range; a partial one keeps its
 * start and is flagged.
 */
function approvedEpisodes(
  segment: {
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear?: boolean;
  },
  placement: CatalogEntrySeasonPlacement,
  approved: readonly NormalizedSegment[],
): Array<{
  season: number;
  episodeStart: number;
  episodeEnd: number | null;
  targetEpisodeStart: number;
  needsReview?: boolean;
}> {
  if (segment.nonLinear && coversWholeCatalogEntrySeason(segment, placement)) {
    const open = approved.some((a) => a.episodeEnd === null);
    return [
      {
        season: placement.season,
        episodeStart: Math.min(...approved.map((a) => a.episodeStart)),
        episodeEnd: open ? null : Math.max(...approved.map((a) => a.episodeEnd!)),
        targetEpisodeStart: segment.targetEpisodeStart,
      },
    ];
  }
  const last = segment.episodeEnd ?? Number.POSITIVE_INFINITY;
  return approved.flatMap((a) => {
    const from = a.targetEpisodeStart;
    const to =
      a.episodeEnd === null ? Number.POSITIVE_INFINITY : from + a.episodeEnd - a.episodeStart;
    const start = Math.max(segment.episodeStart, from);
    const end = Math.min(last, to);
    if (end < start) return [];
    return [
      {
        season: placement.season,
        episodeStart: a.episodeStart + start - from,
        episodeEnd: end === Number.POSITIVE_INFINITY ? null : a.episodeStart + end - from,
        targetEpisodeStart: segment.nonLinear
          ? segment.targetEpisodeStart
          : segment.targetEpisodeStart + start - segment.episodeStart,
        ...(segment.nonLinear ? { needsReview: true } : {}),
      },
    ];
  });
}

export function parseMediaSeasonsJson(raw: unknown): SeasonSnapshot[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        arr = parsed;
      }
    } catch {
      return [];
    }
  }

  const seasons: SeasonSnapshot[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const row = item as Partial<SeasonSnapshotRow>;
    if (typeof row.season === "number" && typeof row.episodeCount === "number") {
      seasons.push({
        season: row.season,
        episodeCount: row.episodeCount,
        airYear: row.airYear ?? null,
      });
    }
  }
  return seasons;
}

export function collectionPositionsOverlap(
  a: readonly NormalizedSegment[],
  b: readonly NormalizedSegment[],
): boolean {
  if (a.length === 0 || b.length === 0) return true; // Whole collection.
  // An open end proves its start, but non-linear or flagged segments prove no episode positions.
  const end = (s: NormalizedSegment) =>
    s.targetEpisodeStart + (s.episodeEnd ?? s.episodeStart) - s.episodeStart;
  return a.some(
    (left) =>
      !left.nonLinear &&
      !left.needsReview &&
      b.some(
        (right) =>
          !right.nonLinear &&
          !right.needsReview &&
          left.targetEpisodeStart <= end(right) &&
          right.targetEpisodeStart <= end(left),
      ),
  );
}

/**
 * Whether one platform collection's segments from two media are parts of one series that the
 * collection lists in order, so that positions that don't overlap say the two are neighbouring
 * parts, not two works. Called with the source's segments already rebased onto the target season
 * it was placed on (`season`), in the target's baseline.
 *
 * - Distinct seasons (#499), when the placement says the source is a distinct season (`join` is
 *   `"seasons"`): Tencent keeps 「魔道祖师」 S1–S3 in one collection (k4mutekomtrdbux), positions
 *   1–15 S1, 16–23 S2, 24–35 S3, so the orphan 「第二季」 holds 16–23 and its parent 「第一季」 1–15.
 *   An earlier season's last position comes before a later season's first.
 * - One season split between them (#510), with either join: bilibili ss349039 lists 「笑有新生」 S2,
 *   whose parent holds E1–5 at positions 1–5 and the orphan 「笑有新生2026」 E6 at 6; Youku lists
 *   「我推的歌」 with the parent's E1–3 at 1, 4, 7 and the orphan's E4–5 at 10, 13. Each segment of one
 *   side then lies wholly before or wholly after each segment of the other, in both episodes and
 *   positions: no episode on both sides, no position order against the episode order.
 *
 * It holds only when:
 *
 * - both sides have segments, all linear, none flagged for review, in the target's baseline, on a
 *   regular season: positions are proven;
 * - every incoming segment is on `season`; existing ones on other seasons only with `"seasons"`;
 * - every segment's positions are known (an open end runs to its season's episode count in
 *   `seasons`), and each pair of the two sides' segments is ordered as above.
 */
export function joinsSeasonsOfOneCollection(
  incoming: readonly NormalizedSegment[],
  existing: readonly NormalizedSegment[],
  season: number,
  baseline: BaselineSource | null,
  seasons: readonly SeasonSnapshot[],
  join: CollectionJoin = "seasons",
): boolean {
  if (baseline === null || season < 1 || incoming.length === 0 || existing.length === 0)
    return false;
  const proven = (s: NormalizedSegment) =>
    !s.nonLinear && !s.needsReview && s.baseline === baseline && s.season > 0;
  if (!incoming.every((s) => proven(s) && s.season === season)) return false;
  if (!existing.every((s) => proven(s) && (join === "seasons" || s.season === season)))
    return false;
  const span = (s: NormalizedSegment) => {
    const count = seasons.find((x) => x.season === s.season)?.episodeCount ?? 0;
    const end = s.episodeEnd ?? (count > 0 ? count : null);
    if (end === null || end < s.episodeStart) return null;
    return {
      season: s.season,
      start: s.episodeStart,
      end,
      from: s.targetEpisodeStart,
      to: s.targetEpisodeStart + end - s.episodeStart,
    };
  };
  type Span = NonNullable<ReturnType<typeof span>>;
  // Same season: one wholly before the other, in episodes and positions alike (#510).
  const before = (a: Span, b: Span) => a.end < b.start && a.to < b.from;
  const ordered = (a: Span, b: Span) =>
    a.season === b.season
      ? before(a, b) || before(b, a)
      : a.season < b.season
        ? a.to < b.from
        : b.to < a.from;
  const incomingSpans = incoming.map(span);
  const existingSpans = existing.map(span);
  return incomingSpans.every(
    (a) => a !== null && existingSpans.every((b) => b !== null && ordered(a, b)),
  );
}

/**
 * How one platform collection may hold a placed source beside its target
 * (`joinsSeasonsOfOneCollection`): `"seasons"` as a distinct season of the target's series (#499),
 * or beside the target's own segments of the same season (#510); `"same_season"` only beside the
 * target's segments of that season (#510).
 */
export type CollectionJoin = "seasons" | "same_season";

/**
 * How the placement lets one collection hold the source beside the target, by its rule alone
 * (`CollectionJoin`). A rule that fixes which season the source is gives `"seasons"`. A season
 * still airing (`airing_same_year`) or a 年番's first part says the source is that season, but not
 * that it is no other: `"same_season"`. A reviewer's or verified range's season (`requested`, which
 * a 年番 numbered on in one season uses) or an episode offset says neither: null.
 */
export function placementCollectionJoin(
  placement: CatalogEntrySeasonPlacement | null,
): CollectionJoin | null {
  if (placement === null || placement.episodeOffset || placement.rule === "requested") return null;
  return placement.rule === "airing_same_year" || placement.rule === "first_annual_part"
    ? "same_season"
    : "seasons";
}

/** A merge's target as `collectionJoinOnHeldSeries` reads it. */
export interface CollectionJoinTarget {
  baseline: BaselineSource | null;
  title: string;
  originalTitle: string | null;
  /** The seasons it lists itself, before the merge. */
  ownSeasons: readonly SeasonSnapshot[];
  /** The seasons the merge leaves it with: its own, or TMDB's when the placement adopts them. */
  seasons: readonly SeasonSnapshot[];
  /** The TMDB season its own entry moves to first (#272); null when its segments stay. */
  entryPlacement: CatalogEntrySeasonPlacement | null;
  externalIds: readonly { namespace: string; nativeId: string; status: AssociationStatusRow }[];
}

/**
 * How a merge's placement lets one platform collection hold the source beside the target
 * (`placementCollectionJoin`, #499, #510): only when the target's seasons are those of a TMDB series
 * it holds confirmed. Null otherwise. Either its baseline is TMDB, or its baseline is Douban or
 * Bangumi and its seasons are proven to be TMDB's (`listsHeldTmdbSeasons`, #524).
 */
export function collectionJoinOnHeldSeries(
  placement: CatalogEntrySeasonPlacement | null,
  target: CollectionJoinTarget,
  tmdb: TmdbSeasonStructure | null | undefined,
): CollectionJoin | null {
  const join = placementCollectionJoin(placement);
  if (join === null) return null;
  const proven =
    target.baseline === "tmdb"
      ? target.externalIds.some((e) => e.namespace === "tmdb" && e.status === "confirmed")
      : listsHeldTmdbSeasons(target, heldTmdbSeasons(target.externalIds, tmdb));
  return proven ? join : null;
}

/**
 * Whether a Douban/Bangumi-baseline target numbers its seasons as the TMDB series it holds does
 * (#524). Media built from a Douban entry keeps that baseline once it takes its TMDB ID, unless
 * the entry is a later season and moves there (#386): TMDB sync and merges rewrite its season list,
 * never its baseline. 「魔道祖师 第一季」 (tv:80732) lists only its own S1 (2018, 15), TMDB's S1, and
 * after 「第二季」 merges in, all of TMDB's seasons, still in the Douban baseline.
 *
 * `tmdbSeasons` are that series' as just fetched, null when the target doesn't hold it confirmed.
 * Every regular season the merge leaves the target with must be one of them, of the same episode
 * count and air year. Its segments then sit on TMDB's seasons too: a sync that changes a
 * season's count or year flags the segments on it, which `joinsSeasonsOfOneCollection` refuses.
 *
 * A target that is still one entry calls itself season 1 whatever season it is, so that season's
 * count and year must be known and its title must not contradict that (an entry named 「第二季」 that
 * TMDB's S1 happens to match), and a title naming no season must leave no other TMDB season of the
 * same year and count it could be. When its entry moves to a later season first (#272), that season
 * must have exactly its year and count.
 */
function listsHeldTmdbSeasons(
  target: CollectionJoinTarget,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
): boolean {
  if (!tmdbSeasons || (target.baseline !== "douban" && target.baseline !== "bangumi")) return false;
  const regular = target.seasons.filter((s) => s.season > 0);
  if (regular.length === 0 || !tmdbSeasonsExtend(regular, tmdbSeasons)) return false;
  const { entryPlacement } = target;
  if (entryPlacement) return entryPlacement.rule === "same_year_and_count";
  if (!isOneCatalogEntry({ baseline: target.baseline, seasons: target.ownSeasons })) return true;
  const own = target.ownSeasons.find((s) => s.season === 1)!;
  if (own.episodeCount <= 0 || own.airYear == null) return false;
  const named = [target.title, target.originalTitle].flatMap((title) => {
    const n = titleSeasonNumber(title) ?? titleSeasonSuffix(title)?.season ?? null;
    return n === null ? [] : [n];
  });
  if (named.length > 0) return named.every((n) => n === 1);
  return !tmdbSeasons.some(
    (s) => s.season > 1 && s.airYear === own.airYear && s.episodeCount === own.episodeCount,
  );
}

/** What says how a media numbers its seasons: its baseline and season list, and the series it holds. */
export type MediaNumbering = Pick<
  CollectionJoinTarget,
  "baseline" | "title" | "originalTitle" | "externalIds"
> & { seasons: readonly SeasonSnapshot[] };

/**
 * The seasons a Douban/Bangumi-baseline media numbers as the TMDB series it holds confirmed, for the
 * evidence gate to check its segments on them against TMDB's episodes (#573: 《五十公里桃花坞6》 keeps its
 * Douban baseline and lists TMDB's S1 to S6). The whole list must agree (`listsHeldTmdbSeasons`); of
 * it, only regular seasons with a known count and year count as proven. Undefined when none does.
 */
export function alignedCatalogSeasons(
  media: MediaNumbering | null | undefined,
  catalog: Pick<CatalogEvidence, "namespace" | "canonicalId" | "seasons">,
): CatalogEvidence["alignedSeasons"] {
  if (!media?.baseline || catalog.namespace !== "tmdb") return undefined;
  const held = heldTmdbSeasons(media.externalIds, {
    nativeId: catalog.canonicalId,
    seasons: catalog.seasons,
  });
  const target = { ...media, ownSeasons: media.seasons, entryPlacement: null };
  if (!listsHeldTmdbSeasons(target, held)) return undefined;
  const seasons = media.seasons.flatMap((s) =>
    s.season > 0 && s.episodeCount > 0 && s.airYear != null ? [s.season] : [],
  );
  return seasons.length > 0 ? { baseline: media.baseline, seasons } : undefined;
}

function collectExpandedNormalizedTitles(
  titles: readonly (string | null | undefined)[],
): Set<string> {
  const result = new Set<string>();
  for (const raw of titles) {
    if (!raw) {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const variants = [
      trimmed,
      trimmed.replace(TITLE_YEAR_SUFFIX_REGEX, "").trim(),
      trimmed.replace(TITLE_SEASON_SUFFIX_REGEX, "").trim(),
      trimmed.replace(TITLE_YEAR_SUFFIX_REGEX, "").replace(TITLE_SEASON_SUFFIX_REGEX, "").trim(),
    ];
    for (const v of variants) {
      const normalized = normalizeTitleForComparison(v);
      if (normalized) {
        result.add(normalized);
      }
    }
  }
  return result;
}

function collectRepresentativeYears(
  year: number | null,
  seasons: readonly SeasonSnapshot[],
): number[] {
  const years = new Set<number>();
  if (year !== null) {
    years.add(year);
  }
  for (const s of seasons) {
    if (s.airYear !== null && s.airYear !== undefined) {
      years.add(s.airYear);
    }
  }
  return [...years];
}

function areYearsCompatible(
  a: Pick<MergeCandidateMediaSnapshot, "year" | "seasons">,
  b: Pick<MergeCandidateMediaSnapshot, "year" | "seasons">,
): boolean {
  const yearsA = collectRepresentativeYears(a.year, a.seasons);
  const yearsB = collectRepresentativeYears(b.year, b.seasons);
  if (yearsA.length === 0 || yearsB.length === 0) {
    return true;
  }
  for (const ya of yearsA) {
    for (const yb of yearsB) {
      if (Math.abs(ya - yb) <= 1) {
        return true;
      }
    }
  }
  return false;
}

/** The most two catalogs may differ on an approved film's year (`isApprovedSameFilm`). */
const MAX_APPROVED_FILM_YEAR_GAP = 2;
/** Runtimes this many minutes apart or closer are one cut's, rounded differently. */
const SAME_FILM_RUNTIME_MINUTES = 3;

/**
 * Whether an approved request joins two records of one film whose years are up to two apart (#594):
 * 豆瓣 26101916 「伦敦夜生活」 dates The World Ten Times Over by its US release (1965), TMDB
 * movie:260305 by its British one (1963). The review agent must have approved the film and explained
 * the `year_mismatch` (`filmIdentity`); code still wants, beyond every other merge check:
 *
 * - two films, one the request's media, the other holding the request's entry, confirmed;
 * - the same original title, both given: a translated title alone is not enough;
 * - credits that agree (`filmCreditsAgree`).
 *
 * Every other merge keeps the ±1 year (`areYearsCompatible`): only an approval passes `approved`.
 */
export function isApprovedSameFilm(
  source: MergeCandidateMediaSnapshot,
  target: MergeCandidateMediaSnapshot,
  approved: ApprovedCatalogEntry | null | undefined,
): boolean {
  if (!approved?.filmIdentity || source.type !== "movie" || target.type !== "movie") return false;
  const holder = [source, target].find((m) => m.id !== approved.mediaId);
  if (!holder || ![source.id, target.id].includes(approved.mediaId)) return false;
  const holdsEntry = holder.associations.some(
    (a) =>
      a.namespace === approved.namespace &&
      a.nativeId === approved.nativeId &&
      a.status === "confirmed",
  );
  if (!holdsEntry || source.year === null || target.year === null) return false;
  if (Math.abs(source.year - target.year) > MAX_APPROVED_FILM_YEAR_GAP) return false;
  const [a, b] = [source, target].map((m) => normalizeTitleForComparison(m.originalTitle ?? ""));
  return !!a && a === b && filmCreditsAgree(approved.filmIdentity);
}

/**
 * Whether two catalogs credit one film. Names compare only within a script: Douban writes 「沃尔夫·
 * 里拉」 where TMDB has 「Wolf Rilla」, which says nothing either way. Directors, or casts, that can
 * be compared and share nobody are another film's, and so is a runtime over a tenth off (a short
 * its director later remade as a feature). Then a shared director or two shared actors confirm it.
 * With fewer names comparable, both must still credit someone, for the review agent to have
 * compared, and list the same runtime to within `SAME_FILM_RUNTIME_MINUTES`.
 */
function filmCreditsAgree(credits: ApprovedFilmIdentity): boolean {
  const { directors, cast, runtimeGap, contradict } = compareFilmCredits(credits);
  if (contradict) return false;
  if ((directors ?? 0) >= 1 || (cast ?? 0) >= 2) return true;
  const credited = [credits.collection, credits.catalog].every(
    (c) => c.directors.length + c.cast.length > 0,
  );
  return credited && runtimeGap !== null && runtimeGap <= SAME_FILM_RUNTIME_MINUTES;
}

/** The names two catalogs share for a film, their runtimes' gap, and whether these rule it out. */
function compareFilmCredits({ collection, catalog }: ApprovedFilmIdentity) {
  const directors = sharedNames(collection.directors, catalog.directors);
  const cast = sharedNames(collection.cast, catalog.cast);
  const [a, b] = [collection.runtimeMinutes, catalog.runtimeMinutes];
  // One side's seconds against the other's whole minutes (4分31秒, 4分钟) differ by rounding (#623).
  const rounded =
    a !== null && b !== null && Number.isInteger(a) !== Number.isInteger(b) && Math.abs(a - b) < 1;
  const runtimeGap = a === null || b === null ? null : rounded ? 0 : Math.abs(a - b);
  const contradict =
    directors === 0 || cast === 0 || (runtimeGap !== null && runtimeGap > Math.max(a!, b!) / 10);
  return { directors, cast, runtimeGap, contradict };
}

/** Whether a title says anything: 「?」, which TMDB gives a film it has no name for yet, doesn't. */
export function isUsableTitle(title: string | null | undefined): title is string {
  return !!title && normalizeTitleForComparison(title) !== "";
}

/**
 * Whether an approved request joins a film TMDB lists under a placeholder to the record of its
 * entry (#661): 豆瓣 26892776 「神奇动物在哪里4」 is tmdb:movie:1855859, titled 「?」 there, and Trakt's
 * movie:1420133, which links that TMDB ID, has the entry's original title. Code wants, beyond every
 * other merge check:
 *
 * - two films: the request's media, without a usable title and holding that TMDB ID confirmed, and
 *   the one holding the request's entry, confirmed;
 * - Trakt's original title (its title when it lists none) equal to the entry's as a whole, number
 *   included: 「… 3」 and 「… 5」 are other films;
 * - one of TMDB's own other titles equal to the entry's, when TMDB lists any;
 * - no ID on either media that differs from the catalogs';
 * - the entry's year within one of the catalogs', or, when neither dates the film, not past: a film
 *   TMDB has no name or date for is not out yet. An undated entry has only a title to go by;
 * - credits that don't rule it out.
 */
export function isApprovedPlaceholderFilm(
  source: MergeCandidateMediaSnapshot,
  target: MergeCandidateMediaSnapshot,
  approved: ApprovedCatalogEntry | null | undefined,
): boolean {
  const film = approved?.placeholderFilm;
  if (!film || source.type !== "movie" || target.type !== "movie") return false;
  const untitled = [source, target].find((m) => m.id === approved.mediaId);
  const holder = [source, target].find((m) => m.id !== approved.mediaId);
  if (!untitled || !holder) return false;
  if (isUsableTitle(untitled.title) || isUsableTitle(untitled.originalTitle)) return false;
  const holdsTmdb = untitled.externalIds.some(
    (e) => e.namespace === "tmdb" && e.nativeId === film.tmdbId && e.status === "confirmed",
  );
  const holdsEntry = holder.associations.some(
    (a) =>
      a.namespace === approved.namespace &&
      a.nativeId === approved.nativeId &&
      a.status === "confirmed",
  );
  if (!holdsTmdb || !holdsEntry) return false;
  const otherId = [...untitled.externalIds, ...holder.externalIds].some((e) => {
    const nativeId = film.externalIds[e.namespace];
    return nativeId !== undefined && nativeId !== e.nativeId;
  });
  if (otherId || compareFilmCredits(film.credits).contradict) return false;

  if (holder.year === null) return false;
  const years = [film.year, untitled.year].filter((y) => y !== null);
  if (years.some((y) => Math.abs(y - holder.year!) > 1)) return false;
  if (years.length === 0 && holder.year < new Date(film.readAt).getUTCFullYear()) return false;

  const original = (title: string, originalTitle: string | null) =>
    normalizeTitleForComparison(isUsableTitle(originalTitle) ? originalTitle : title);
  const name = original(holder.title, holder.originalTitle);
  if (!name || name !== original(film.title, film.originalTitle)) return false;
  const entryTitles = [holder.title, holder.originalTitle ?? ""].map(normalizeTitleForComparison);
  const tmdbTitles = film.tmdbTitles.filter(isUsableTitle).map(normalizeTitleForComparison);
  return tmdbTitles.length === 0 || tmdbTitles.some((t) => entryTitles.includes(t));
}

/** Whether a third media holds, confirmed, an ID the catalogs give an approved film (#661). */
async function placeholderFilmClaimedElsewhereInTx(
  trx: DbExecutor,
  film: ApprovedPlaceholderFilm,
  pair: readonly string[],
): Promise<boolean> {
  for (const namespace of EXTERNAL_ID_NAMESPACES) {
    const nativeId = film.externalIds[namespace];
    if (!nativeId) continue;
    const claims = await trx
      .selectFrom("associations")
      .select("media_id")
      .where("is_external_id", "=", true)
      .where("status", "=", "confirmed")
      .where("namespace", "=", namespace)
      .where("native_id", "=", nativeId)
      .execute();
    for (const claim of claims) {
      const mediaId = await resolveCanonicalMediaIdInTx(trx, claim.media_id);
      if (!mediaId || !pair.includes(mediaId)) return true;
    }
  }
  return false;
}

/** How many names two lists share, or null when no name of one is in a script the other uses. */
function sharedNames(a: readonly string[], b: readonly string[]): number | null {
  const keys = (names: readonly string[]) =>
    new Set(
      names
        .map((n) =>
          n
            .normalize("NFKC")
            .toLowerCase()
            .replace(/[\p{P}\p{S}\s]/gu, ""),
        )
        .filter((n) => n.length >= 2),
    );
  const script = (name: string) =>
    /\p{Script=Han}/u.test(name) ? "han" : /\p{Script=Latin}/u.test(name) ? "latin" : "other";
  const [left, right] = [keys(a), keys(b)];
  const scripts = new Set([...right].map(script));
  if (![...left].some((n) => scripts.has(script(n)))) return null;
  return [...left].filter((n) => right.has(n)).length;
}

/** Checks type, year (±1 including season air years), and normalized title overlap. */
export function areMediaSnapshotsCompatibleForAutoMerge(
  a: Pick<MergeCandidateMediaSnapshot, "type" | "title" | "originalTitle" | "year" | "seasons">,
  b: Pick<MergeCandidateMediaSnapshot, "type" | "title" | "originalTitle" | "year" | "seasons">,
  options: AutoMergeCompatibilityOptions = {},
): AutoMergeCompatibilityResult {
  if (a.type !== b.type) {
    return { compatible: false, reason: "type_mismatch" };
  }

  if (!areYearsCompatible(a, b)) {
    return { compatible: false, reason: "year_mismatch" };
  }

  const titlesA = collectExpandedNormalizedTitles([
    a.title,
    a.originalTitle,
    ...(options.extraTitlesA ?? []),
  ]);
  const titlesB = collectExpandedNormalizedTitles([
    b.title,
    b.originalTitle,
    ...(options.extraTitlesB ?? []),
  ]);

  if (titlesA.size === 0 || titlesB.size === 0) {
    return { compatible: false, reason: "missing_titles" };
  }

  for (const norm of titlesA) {
    if (titlesB.has(norm)) {
      return { compatible: true };
    }
  }

  return { compatible: false, reason: "title_mismatch" };
}

/**
 * Verifies whether a fetched catalog target independently describes `snap` (matching `type`,
 * year within ±1, non-conflicting IDs, and either title/alias overlap or ownership of the fetched
 * source key). Cross-references can locate candidates but cannot corroborate themselves.
 */
export function doesCatalogTargetMatchMediaSnapshot(
  snap: Pick<
    MergeCandidateMediaSnapshot,
    "type" | "title" | "originalTitle" | "year" | "seasons" | "externalIds"
  >,
  ownExtraTitles: readonly (string | null | undefined)[],
  catalogTarget: {
    canonicalKey?: string;
    type: MediaType;
    snapshot: {
      title: string;
      originalTitle: string | null;
      year: number | null;
      seasons: readonly SeasonSnapshot[];
    };
    externalIds?: Partial<Record<ExternalIdNamespace, string>>;
    aliases?: readonly (string | null | undefined)[];
  },
): boolean {
  if (snap.type !== catalogTarget.type) {
    return false;
  }

  if (
    !areYearsCompatible(snap, {
      year: catalogTarget.snapshot.year,
      seasons: [...catalogTarget.snapshot.seasons],
    })
  ) {
    return false;
  }

  const targetExternalIds = catalogTarget.externalIds ?? {};
  let ownsSourceKey = false;
  for (const ext of snap.externalIds) {
    const catalogVal = targetExternalIds[ext.namespace];
    if (!catalogVal) {
      continue;
    }
    if (catalogVal !== ext.nativeId) {
      return false;
    }
    if (ext.status === "confirmed" && formatExternalKey(ext) === catalogTarget.canonicalKey)
      ownsSourceKey = true;
  }

  const titleCompat = areMediaSnapshotsCompatibleForAutoMerge(
    snap,
    {
      type: catalogTarget.type,
      title: catalogTarget.snapshot.title,
      originalTitle: catalogTarget.snapshot.originalTitle,
      year: catalogTarget.snapshot.year,
      seasons: [...catalogTarget.snapshot.seasons],
    },
    {
      extraTitlesA: ownExtraTitles,
      extraTitlesB: catalogTarget.aliases ?? [],
    },
  );

  return titleCompat.compatible || ownsSourceKey;
}

function hasConfirmedTmdb(snapshot: MergeCandidateMediaSnapshot): boolean {
  return snapshot.externalIds.some((ext) => ext.namespace === "tmdb" && ext.status === "confirmed");
}

function getBaselinePriorityScore(baseline: BaselineSource | null): number {
  if (!baseline) {
    return 0;
  }
  const idx = BASELINE_PRIORITY.indexOf(baseline);
  return idx >= 0 ? BASELINE_PRIORITY.length - idx : 0;
}

/** Picks canonical merge target: TMDB > higher baseline priority > earlier created_at > smaller ID. */
export function selectCanonicalMergeTarget(
  a: MergeCandidateMediaSnapshot,
  b: MergeCandidateMediaSnapshot,
): { target: MergeCandidateMediaSnapshot; source: MergeCandidateMediaSnapshot } {
  const aTmdb = hasConfirmedTmdb(a) ? 1 : 0;
  const bTmdb = hasConfirmedTmdb(b) ? 1 : 0;
  if (aTmdb !== bTmdb) {
    return aTmdb > bTmdb ? { target: a, source: b } : { target: b, source: a };
  }

  const aPriority = getBaselinePriorityScore(a.baseline);
  const bPriority = getBaselinePriorityScore(b.baseline);
  if (aPriority !== bPriority) {
    return aPriority > bPriority ? { target: a, source: b } : { target: b, source: a };
  }

  const aCreated = a.createdAt.getTime();
  const bCreated = b.createdAt.getTime();
  if (aCreated !== bCreated) {
    return aCreated < bCreated ? { target: a, source: b } : { target: b, source: a };
  }

  return a.id < b.id ? { target: a, source: b } : { target: b, source: a };
}

/** Follows `merged_into_media_id` to the media a redirect ends at; null on a missing row or a cycle. */
export async function resolveCanonicalMediaIdInTx(
  trx: Db | DbExecutor,
  mediaId: string,
): Promise<string | null> {
  let currentId = mediaId;
  const visited = new Set<string>();
  for (let hop = 0; hop < 10; hop += 1) {
    if (visited.has(currentId)) {
      return null;
    }
    visited.add(currentId);
    const row = await trx
      .selectFrom("media")
      .select(["id", "merged_into_media_id"])
      .where("id", "=", currentId)
      .executeTakeFirst();
    if (!row) {
      return null;
    }
    if (!row.merged_into_media_id || row.merged_into_media_id === row.id) {
      return row.id;
    }
    currentId = row.merged_into_media_id;
  }
  return null;
}

export async function loadMediaMergeCandidateSnapshotInTx(
  trx: Db | DbExecutor,
  mediaId: string,
): Promise<MergeCandidateMediaSnapshot | null> {
  const row = await trx
    .selectFrom("media")
    .select([
      "id",
      "type",
      "baseline",
      "title",
      "original_title",
      "year",
      "seasons",
      "merged_into_media_id",
      "created_at",
    ])
    .where("id", "=", mediaId)
    .executeTakeFirst();

  if (!row) {
    return null;
  }

  const [extRows, assocRows] = await Promise.all([
    trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select(["id", "namespace", "native_id", "locked", "status"])
      .where("media_id", "=", row.id)
      .where("status", "!=", "delisted")
      .$narrowType<{ namespace: ExternalIdNamespace }>()
      .execute(),
    trx
      .selectFrom("associations")
      .where("is_external_id", "=", false)
      .select([
        "id",
        "namespace",
        "native_id",
        "variant_id",
        "status",
        "locked",
        "needs_review",
        "episode_count",
        "title",
      ])
      .where("media_id", "=", row.id)
      .where("status", "in", ["confirmed", "seed_unconfirmed"])
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .execute(),
  ]);

  const assocIds = assocRows.map((a) => a.id);
  const segRows =
    assocIds.length > 0
      ? await trx
          .selectFrom("segments")
          .select([
            "association_id",
            "season",
            "episode_start",
            "episode_end",
            "target_episode_start",
            "baseline",
            "non_linear",
            "needs_review",
          ])
          .where("association_id", "in", assocIds)
          .orderBy("season", "asc")
          .orderBy("episode_start", "asc")
          .orderBy("id", "asc")
          .execute()
      : [];

  const segmentsByAssoc = new Map<string, NormalizedSegment[]>();
  for (const seg of segRows) {
    const list = segmentsByAssoc.get(seg.association_id) ?? [];
    list.push({
      season: seg.season,
      episodeStart: seg.episode_start,
      episodeEnd: seg.episode_end,
      targetEpisodeStart: seg.target_episode_start,
      baseline: seg.baseline,
      nonLinear: Boolean(seg.non_linear),
      needsReview: Boolean(seg.needs_review),
    });
    segmentsByAssoc.set(seg.association_id, list);
  }

  return {
    id: row.id,
    type: row.type,
    baseline: row.baseline,
    title: row.title,
    originalTitle: row.original_title,
    year: row.year,
    seasons: parseMediaSeasonsJson(row.seasons),
    mergedIntoMediaId: row.merged_into_media_id,
    createdAt: toDate(row.created_at),
    externalIds: extRows.map((ext) => ({
      id: ext.id,
      namespace: ext.namespace,
      nativeId: ext.native_id,
      locked: Boolean(ext.locked),
      status: ext.status,
    })),
    associations: assocRows.map((assoc) => ({
      id: assoc.id,
      namespace: assoc.namespace,
      nativeId: assoc.native_id,
      variantId: assoc.variant_id,
      status: assoc.status,
      locked: Boolean(assoc.locked),
      segments: segmentsByAssoc.get(assoc.id) ?? [],
      episodeCount: assoc.episode_count,
      title: assoc.title,
      needsReview: Boolean(assoc.needs_review),
    })),
  };
}

/** Overlaps within one platform variant of the media, which moving its segments may bring (#543). */
function variantConflict(media: MergeCandidateMediaSnapshot): {
  conflict: { variantId: string; errors: string[] } | null;
} {
  const variants = new Set(media.associations.flatMap((a) => (a.variantId ? [a.variantId] : [])));
  for (const variantId of variants) {
    const result = validateVariantSegments(
      media.associations
        .filter((a) => a.variantId === variantId && a.status !== "delisted")
        .map((a) => ({ associationId: a.id, segments: a.segments })),
      { baseline: media.baseline },
    );
    if (!result.valid)
      return { conflict: { variantId, errors: result.errors.map((e) => e.message) } };
  }
  return { conflict: null };
}

/**
 * What of the source approved segments would leave without a place on the target (#540): an
 * association or an unresolved change request outside the entry's own season 1, on no approved
 * episode, or covering the whole media, which on the target would read as the whole series.
 */
async function approvedSegmentsLeaveUnmappedInTx(
  trx: DbExecutor,
  source: MergeCandidateMediaSnapshot,
  placement: CatalogEntrySeasonPlacement,
  targetBaseline: BaselineSource,
): Promise<Record<string, unknown> | null> {
  const baseline = source.baseline!;
  const unmapped = (segments: readonly NormalizedSegment[]) =>
    !segments.every((s) => s.season === 1 && s.baseline === baseline) ||
    rebaseCatalogEntrySegments(segments, baseline, placement, targetBaseline).length === 0;
  const association = source.associations.find((a) => unmapped(a.segments));
  if (association) return { namespace: association.namespace, nativeId: association.nativeId };
  const requests = await trx
    .selectFrom("change_requests")
    .select(["id", "segments"])
    .where("media_id", "=", source.id)
    .where("status", "in", ["pending_evidence", "needs_review"])
    .execute();
  const request = requests.find(
    (r) => (r.segments ?? []).length > 0 && unmapped(r.segments as NormalizedSegment[]),
  );
  return request ? { changeRequestId: request.id } : null;
}

/** Whether the external ID the caller matched the pair by is one the target holds confirmed. */
function holdsMatchedExternalId(
  matched: { namespace: string; nativeId: string } | null | undefined,
  target: Pick<MergeCandidateMediaSnapshot, "externalIds">,
): boolean {
  return (
    !!matched &&
    ["tmdb", "imdb", "tvdb"].includes(matched.namespace) &&
    target.externalIds.some(
      (e) =>
        e.namespace === matched.namespace &&
        e.nativeId === matched.nativeId &&
        e.status === "confirmed",
    )
  );
}

/**
 * Whether a source entry no rule placed on a season may still outweigh the target's unconfirmed
 * seed (#549), given that the pair matched by an external ID the target holds confirmed: there is
 * only one place it can go.
 *
 * - A film has no seasons: 「疯狂的麦克斯：狂暴女神」 34996127 against the seed 26635029, another film
 *   of the series.
 * - A series listing one regular season, on the target and on TMDB (`tmdbSeasons`), is that season
 *   to media of one entry on its own season 1: 「法医秦明之玩偶」 (30 集), which TMDB lists as an
 *   undated S1 of one episode. The season must not say otherwise. Dated another year, the entry
 *   may be a season TMDB doesn't list yet; longer than the entry, it may number several entries on
 *   (「【我推的孩子】」, 11 集 of TMDB's 35), the seed one of them; only its premiere places that one
 *   (`isFirstBatchOfOnlySeason`). So may a title naming a later
 *   season, in whatever form (「第二季」, 「Part 2」, 「年番2」), or a second part (「（下）」).
 */
function outweighsSeedUnplaced(
  source: MergeCandidateMediaSnapshot,
  target: MergeCandidateMediaSnapshot,
  tmdbSeasons: readonly SeasonSnapshot[] | null,
): boolean {
  if (source.type !== target.type) return false;
  if (source.type === "movie") return true;
  const own = catalogEntryOwnSeason(source, target);
  const entries = source.associations.filter((a) => a.namespace === source.baseline);
  if (
    !own ||
    entries.length !== 1 ||
    entries[0]!.segments.length === 0 ||
    entries[0]!.segments.some((s) => s.season !== 1)
  )
    return false;
  if (namesLaterPart(source)) return false;
  const fits = (seasons: readonly SeasonSnapshot[]) => {
    const regular = seasons.filter((s) => s.season > 0);
    const only = regular.length === 1 ? regular[0]! : null;
    if (only?.season !== 1 || only.episodeCount > own.episodeCount) return false;
    const year = only.airYear ?? target.year;
    return year === null || year === own.airYear;
  };
  return tmdbSeasons !== null && fits(target.seasons) && fits(tmdbSeasons);
}

/**
 * Whether a title names a later season in whatever form (「第二季」, 「Part 2」, 「年番2」, 「X2」), or a
 * second part (「（下）」).
 */
function namesLaterPart(side: Pick<SeasonPlacementSide, "title" | "originalTitle">): boolean {
  return [side.title, side.originalTitle].some(
    (title) =>
      (titleSeasonNumber(title) ?? titleSeasonSuffix(title)?.season ?? 1) !== 1 ||
      titleSeasonPart(title)?.part === 2,
  );
}

/**
 * Verifies identity-chain, snapshot compatibility, lock safety, and exclusive catalog bounds
 * before automatically merging duplicate media inside a transaction.
 */
export async function verifyAutoMergeEligibilityInTx(
  trx: DbExecutor,
  input: VerifyAutoMergeEligibilityInput,
): Promise<AutoMergeEligibilityResult> {
  const canonicalA = await resolveCanonicalMediaIdInTx(trx, input.mediaIdA);
  const canonicalB = await resolveCanonicalMediaIdInTx(trx, input.mediaIdB);

  if (!canonicalA || !canonicalB) {
    return {
      eligible: false,
      blockReason: "media_not_found",
      details: { canonicalA, canonicalB },
    };
  }

  if (canonicalA === canonicalB) {
    return {
      eligible: false,
      blockReason: "already_same_media",
      sourceMediaId: canonicalA,
      targetMediaId: canonicalB,
      details: { canonicalMediaId: canonicalA },
    };
  }

  if (input.acquireMergeLocks !== false) {
    for (const id of [canonicalA, canonicalB].sort()) {
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, id);
    }
  }

  const [snapA, snapB] = await Promise.all([
    loadMediaMergeCandidateSnapshotInTx(trx, canonicalA),
    loadMediaMergeCandidateSnapshotInTx(trx, canonicalB),
  ]);

  if (!snapA || !snapB) {
    return {
      eligible: false,
      blockReason: "media_not_found",
      details: { canonicalA, canonicalB },
    };
  }

  if (snapA.mergedIntoMediaId !== null || snapB.mergedIntoMediaId !== null) {
    return {
      eligible: false,
      blockReason: "media_already_merged",
      details: {
        aMergedInto: snapA.mergedIntoMediaId,
        bMergedInto: snapB.mergedIntoMediaId,
      },
    };
  }

  const picked = selectCanonicalMergeTarget(snapA, snapB);
  let target = picked.target;
  // The target's own entry is confirmed on a later season of the series it holds: the whole target
  // moves onto TMDB's numbering first, or stays out of any placement on it (#543).
  const heldSeasonsOfTarget = heldTmdbSeasons(target.externalIds, input.targetTmdbSeasons);
  const heldEntry = isCatalogEntrySource(picked.source, target)
    ? ownEntryOnHeldSeries(target, heldSeasonsOfTarget)
    : null;
  if (heldEntry?.placement)
    target = moveTargetOntoHeldSeries(target, heldEntry.placement, heldSeasonsOfTarget!);
  // A verified episode range is the entry's placement; it applies only with the entry as source.
  const range = input.catalogEntryPlacement ?? null;
  let placement: CatalogEntrySeasonPlacement | null;
  // The episode gap a later season fits in the target's long season (#312), when it places there.
  let gapRange: { season: number; firstEpisode: number } | null = null;
  // Whether that is an arc's part (#629), its year checked against the season's or its first episode's.
  let onArcPart = false;
  // Whether it is a gap of a season that began in an earlier year, whose first episode TMDB dates
  // in the entry's (#639).
  let onLaterYearGap = false;
  // Why the source's own entry placed on no season, when a rule says so: the catalog conflict
  // that follows reports it.
  let unplaced: { reason: string; details: Record<string, unknown> } | null = null;
  // Where the target's own entry moves first, on TMDB, when it is a later season (#272).
  let targetEntryPlacement: CatalogEntrySeasonPlacement | null = heldEntry?.placement ?? null;
  let approvedEntryPlacement: ApprovedCatalogEntryPlacement | null = null;
  // The season names of the TMDB series the target holds, confirmed (#347).
  const tmdbNames = heldTmdbSeasonNames(target.externalIds, input.targetTmdbSeasons);
  // The pair matched by an IMDb/TVDB ID the target holds (#511): mergeMediaInTx places alike.
  const sharesSeriesExternalId = sharesHeldSeriesExternalId(
    input.matchedExternalId,
    target,
    input.targetTmdbSeasons,
  );
  const matchedSeriesId = matchesHeldSeriesId(
    input.matchedExternalId,
    target.externalIds,
    input.targetTmdbSeasons,
  );
  if (range) {
    const requested =
      picked.source.id === range.mediaId
        ? requestedCatalogEntrySeason(picked.source, target, range.season, range.firstEpisode)
        : null;
    if (!requested?.ok) {
      return {
        eligible: false,
        blockReason: "catalog_entry_range_not_placeable",
        sourceMediaId: picked.source.id,
        targetMediaId: target.id,
        details: { ...range, reason: requested ? requested.reason : "entry_is_merge_target" },
      };
    }
    placement = requested.placement;
  } else {
    // mergeMediaInTx applies the same rebase, so the checks below see the positions it will write.
    const placed = placeCatalogEntrySeasonWithTmdb(
      { ...picked.source, sharesSeriesExternalId, matchedSeriesId },
      {
        ...target,
        countsInParts: holdsCatalogEntryInParts(
          target.associations,
          target.baseline,
          target.seasons,
        ),
      },
      heldTmdbSeasons(target.externalIds, input.targetTmdbSeasons),
      tmdbNames,
      heldEntryPremiere(
        target.externalIds,
        input.targetTmdbSeasons,
        picked.source.id,
        picked.target,
      ),
    );
    if (placed.refused)
      return {
        eligible: false,
        blockReason: placed.refused.reason,
        sourceMediaId: picked.source.id,
        targetMediaId: target.id,
        details: placed.refused.details,
      };
    placement = placed.placement;
    // A request the review agent approved already says where the entry goes (#540). A premiere
    // refused above still stops the merge: it contradicts the entry's own title or subject.
    const approved = input.approvedCatalogEntry
      ? approvedCatalogEntryPlacement(
          picked.source,
          target,
          input.approvedCatalogEntry,
          heldSeasonsOfTarget,
        )
      : null;
    if (approved && !agreesWithApproved(placement, approved.placement)) {
      approvedEntryPlacement = approved;
      placement = approved.placement;
    }
    // A later part of the season its title names, by number (「第三季 Part 2」, #548) or by TMDB's
    // name for it (「石之海 Part.3」, #629), goes where that season has room for it, or nowhere:
    // another rule would read its count as the whole season's.
    const partInput = [{ ...picked.source, matchedSeriesId }, target, heldSeasonsOfTarget] as const;
    const partPremiere = heldEntryPremiere(
      target.externalIds,
      input.targetTmdbSeasons,
      picked.source.id,
    );
    const partEpisodes = heldTmdbSeasonEpisodes(target.externalIds, input.targetSeasonEpisodes);
    const numberedPart = approved
      ? null
      : placeNamedSeasonPart(...partInput, partPremiere, partEpisodes);
    const arcPart =
      approved || numberedPart
        ? null
        : placeNamedArcPart(...partInput, tmdbNames, partPremiere, partEpisodes);
    const part = numberedPart ?? arcPart;
    if (part) {
      const requested = part.ok
        ? requestedCatalogEntrySeason(picked.source, target, part.season, part.firstEpisode)
        : null;
      if (!part.ok || !requested?.ok)
        return {
          eligible: false,
          blockReason: part.ok ? "part_season_not_in_target" : part.reason,
          sourceMediaId: picked.source.id,
          targetMediaId: target.id,
          details: part.ok ? { ...part } : part.details,
        };
      placement = requested.placement;
      gapRange = { season: part.season, firstEpisode: part.firstEpisode };
      onArcPart = arcPart?.ok === true;
    }
    const placedSeasons = part ? null : placed.seasons;
    const seasons = approvedEntryPlacement ? approvedEntryPlacement.seasons : placedSeasons;
    // The merge gives the target TMDB's seasons too: check against them (#262), with the target's
    // own entry already moved onto the TMDB season it is (#272).
    const targetPlacement = approvedEntryPlacement || part ? null : placed.targetPlacement;
    targetEntryPlacement = targetPlacement ?? targetEntryPlacement;
    if (seasons)
      target = {
        ...target,
        seasons: [...seasons],
        associations: targetPlacement
          ? target.associations.map((a) => ({
              ...a,
              segments: rebaseCatalogEntrySegments(
                a.segments,
                target.baseline!,
                targetPlacement,
                target.baseline!,
              ),
            }))
          : target.associations,
      };
    // A later season TMDB numbers on in one long season goes in the one gap its count fits
    // (#312), placed like a verified range: mergeMediaInTx gets it as targetSeason/EpisodeStart.
    // A second part (「（下）」) whose first part the target holds goes right after it, even when
    // another season happens to match its year and count (#395): that anchor decides first.
    const secondPart =
      (titleSeasonPart(picked.source.title) ?? titleSeasonPart(picked.source.originalTitle))
        ?.part === 2;
    if (!approved && !part && !placement?.premiere && (placement === null || secondPart)) {
      const gap = placeCatalogEntryInEpisodeGap(
        { ...picked.source, matchedSeriesId },
        target,
        partEpisodes,
        partPremiere,
      );
      if (gap && placement !== null) placement = null;
      if (gap?.ok) {
        const requested = requestedCatalogEntrySeason(
          picked.source,
          target,
          gap.season,
          gap.firstEpisode,
        );
        if (requested.ok) {
          placement = requested.placement;
          gapRange = { season: gap.season, firstEpisode: gap.firstEpisode };
          onLaterYearGap = gap.laterYear === true;
        } else if (secondPart) {
          unplaced = { reason: requested.reason, details: { ...gap } };
        }
      } else if (gap) {
        unplaced = { reason: gap.reason, details: gap.details };
      }
      // A second part the target anchors goes after its first part or nowhere: a refusal blocks
      // the merge even where the entry's own coordinates happen not to conflict.
      if (secondPart && gap && unplaced) {
        return {
          eligible: false,
          blockReason: unplaced.reason,
          sourceMediaId: picked.source.id,
          targetMediaId: target.id,
          details: unplaced.details,
        };
      }
    }
  }
  if (placement === null && !unplaced) {
    const mismatch = namedSeasonCountMismatch(picked.source, target);
    if (mismatch) unplaced = { reason: "named_season_count_mismatch", details: mismatch };
  }
  // Its own entry is on a later season, yet its segments can't all be moved there: whatever lands
  // beside them would share numbers that mean different episodes (#543).
  if (
    heldEntry &&
    !heldEntry.placement &&
    placement !== null &&
    targetEntryPlacement?.season !== heldEntry.season
  )
    return {
      eligible: false,
      blockReason: "target_entry_season_unproven",
      sourceMediaId: picked.source.id,
      targetMediaId: target.id,
      details: { targetEntrySeason: heldEntry.season, season: placement.season },
    };
  if (heldEntry?.placement) {
    // The target moves only for a source placed beside its entry: an unplaced one says nothing.
    if (placement === null)
      return {
        eligible: false,
        blockReason: unplaced?.reason ?? "season_not_in_held_series",
        sourceMediaId: picked.source.id,
        targetMediaId: target.id,
        details: { targetEntrySeason: heldEntry.season, ...unplaced?.details },
      };
    const { conflict } = variantConflict(target);
    if (conflict)
      return {
        eligible: false,
        blockReason: `conflicting_variant:${conflict.variantId}`,
        sourceMediaId: picked.source.id,
        targetMediaId: target.id,
        details: conflict,
      };
  }
  if (approvedEntryPlacement?.placement.approved) {
    const unmapped = await approvedSegmentsLeaveUnmappedInTx(
      trx,
      picked.source,
      approvedEntryPlacement.placement,
      target.baseline!,
    );
    if (unmapped)
      return {
        eligible: false,
        blockReason: "approved_segments_leave_unmapped",
        sourceMediaId: picked.source.id,
        targetMediaId: target.id,
        details: unmapped,
      };
  }
  // The target's own entry, open-ended on the season the 年番 is numbered on in, stops at its own
  // last episode (#249): mergeMediaInTx writes the same bound.
  if (placement?.episodeOffset)
    target = {
      ...target,
      associations: target.associations.map((a) =>
        isCatalogNamespace(a.namespace)
          ? {
              ...a,
              segments: a.segments.map((s) => {
                const end = boundedTargetCatalogEntryEnd(
                  s,
                  a.episodeCount,
                  placement,
                  target.baseline,
                );
                return end === null ? s : { ...s, episodeEnd: end };
              }),
            }
          : a,
      ),
    };
  const source =
    placement === null
      ? picked.source
      : {
          ...picked.source,
          associations: picked.source.associations.map((a) => ({
            ...a,
            segments: rebaseCatalogEntrySegments(
              a.segments,
              picked.source.baseline!,
              placement,
              target.baseline!,
            ),
          })),
        };

  if (source.type !== target.type) {
    return {
      eligible: false,
      blockReason: "type_mismatch",
      sourceMediaId: source.id,
      targetMediaId: target.id,
      details: { sourceType: source.type, targetType: target.type },
    };
  }

  // Reject conflicting external IDs (e.g., two different TMDB/IMDb/TVDB/Trakt IDs) or locked conflicts.
  const targetExtByNs = new Map<ExternalIdNamespace, MergeCandidateExternalId>(
    target.externalIds.map((ext) => [ext.namespace, ext]),
  );
  const matchingExternalIds: Array<{ namespace: ExternalIdNamespace; nativeId: string }> = [];

  for (const ns of EXTERNAL_ID_NAMESPACES) {
    const srcExt = source.externalIds.find((e) => e.namespace === ns);
    const tgtExt = targetExtByNs.get(ns);
    if (!srcExt || !tgtExt) {
      continue;
    }
    if (srcExt.nativeId === tgtExt.nativeId) {
      matchingExternalIds.push({ namespace: ns, nativeId: srcExt.nativeId });
      continue;
    }
    const reasonPrefix =
      srcExt.locked || tgtExt.locked ? "locked_external_id_conflict" : "conflicting_external_id";
    return {
      eligible: false,
      blockReason: `${reasonPrefix}:${ns}`,
      sourceMediaId: source.id,
      targetMediaId: target.id,
      details: {
        namespace: ns,
        sourceNativeId: srcExt.nativeId,
        targetNativeId: tgtExt.nativeId,
        sourceLocked: srcExt.locked,
        targetLocked: tgtExt.locked,
      },
    };
  }

  if (source.type === "tv" && source.baseline !== null && source.baseline === target.baseline) {
    // A placed entry's own season 1 is the target's season `placement.season`, not its season 1,
    // even when both use the Douban baseline (#225): the placement already matched its count.
    const conflict = source.seasons.find(
      (s) =>
        s.episodeCount > 0 &&
        (placement === null || s.season !== 1) &&
        target.seasons.some(
          (t) => t.season === s.season && t.episodeCount > 0 && t.episodeCount !== s.episodeCount,
        ),
    );
    if (conflict)
      return {
        eligible: false,
        blockReason: "season_episode_count_mismatch",
        details: { season: conflict.season, baseline: source.baseline },
      };
    // The same count in another year is another season: 「奇葩说 第四季」 (2017, 24 期) is not the
    // season 1 that 「奇葩说 第五季」 (2018, 24 期) lists for itself (#272). A show from another
    // year altogether is left to the year check below.
    const otherYear =
      areYearsCompatible(source, target) &&
      source.seasons.find(
        (s) =>
          s.airYear != null &&
          (placement === null || s.season !== 1) &&
          target.seasons.some(
            (t) => t.season === s.season && t.airYear != null && t.airYear !== s.airYear,
          ),
      );
    if (otherYear)
      return {
        eligible: false,
        blockReason: "season_air_year_mismatch",
        details: { season: otherYear.season, baseline: source.baseline },
      };
  }

  const locked = await trx
    .selectFrom("associations")
    .select("id")
    .where("media_id", "in", [source.id, target.id])
    .where("locked", "=", true)
    .executeTakeFirst();
  if (locked)
    return {
      eligible: false,
      blockReason: "locked_association",
      details: { associationId: locked.id },
    };

  const sharedCollections: Array<{ namespace: AssociationNamespaceRow; nativeId: string }> = [];
  // Platform collections holding the placed source beside the target: distinct seasons (#499),
  // or one season's parts (#510).
  const joinedCollections: Array<{ namespace: AssociationNamespaceRow; nativeId: string }> = [];
  const targetAssocByKey = new Map(
    target.associations.map((a) => [`${a.namespace}:${a.nativeId}`, a]),
  );
  const collectionJoin = collectionJoinOnHeldSeries(
    placement,
    { ...target, ownSeasons: picked.target.seasons, entryPlacement: targetEntryPlacement },
    input.targetTmdbSeasons,
  );
  for (const incoming of source.associations) {
    const existing = targetAssocByKey.get(`${incoming.namespace}:${incoming.nativeId}`);
    if (!existing) continue;
    // One collection listing the series' seasons one after another (魔道祖师 S1–S3 on Tencent), or
    // one season's episodes in order (笑有新生 S2 on bilibili): the placed source's segments join
    // the target's in it, each at its own positions.
    if (
      collectionJoin !== null &&
      !isCatalogNamespace(incoming.namespace) &&
      // Confirmed on both sides: joining never lends one side's confirmation to the other's
      // unconfirmed or flagged positions.
      incoming.status === "confirmed" &&
      existing.status === "confirmed" &&
      incoming.needsReview !== true &&
      existing.needsReview !== true &&
      joinsSeasonsOfOneCollection(
        incoming.segments,
        existing.segments,
        placement!.season,
        target.baseline,
        target.seasons,
        collectionJoin,
      )
    ) {
      joinedCollections.push({ namespace: incoming.namespace, nativeId: incoming.nativeId });
      sharedCollections.push({ namespace: incoming.namespace, nativeId: incoming.nativeId });
      continue;
    }
    if (!collectionPositionsOverlap(incoming.segments, existing.segments)) {
      return {
        eligible: false,
        blockReason: "disjoint_collection_positions",
        details: { namespace: incoming.namespace, nativeId: incoming.nativeId },
      };
    }
    if (
      incoming.status === "confirmed" &&
      existing.status === "confirmed" &&
      ((incoming.segments.length === 0) !== (existing.segments.length === 0) ||
        incoming.segments.some(
          (s) =>
            !existing.segments.some(
              (t) =>
                s.season === t.season &&
                s.episodeStart === t.episodeStart &&
                s.episodeEnd === t.episodeEnd &&
                s.targetEpisodeStart === t.targetEpisodeStart &&
                s.nonLinear === t.nonLinear,
            ),
        ))
    ) {
      return {
        eligible: false,
        blockReason: "conflicting_confirmed_segments",
        details: { namespace: incoming.namespace, nativeId: incoming.nativeId },
      };
    }
    sharedCollections.push({ namespace: incoming.namespace, nativeId: incoming.nativeId });
  }

  const catalogNamespaces = new Set(
    [...source.associations, ...target.associations]
      .filter((a) => isCatalogNamespace(a.namespace))
      .map((a) => a.namespace),
  );

  const displacedSeedAssociationIds: string[] = [];
  const outweighsUnplaced =
    placement === null &&
    unplaced === null &&
    holdsMatchedExternalId(input.matchedExternalId, target) &&
    outweighsSeedUnplaced(source, target, heldSeasonsOfTarget);
  for (const catalogNs of catalogNamespaces) {
    const tgtAssocs = target.associations.filter((a) => a.namespace === catalogNs);
    const srcAssocs = source.associations.filter((a) => a.namespace === catalogNs);
    const retained = new Map(tgtAssocs.map((a) => [a.nativeId, a]));
    for (const incoming of srcAssocs) {
      const existing = retained.get(incoming.nativeId);
      if (
        !existing ||
        preferSourceAssociation(
          incoming.status,
          incoming.segments,
          existing.status,
          existing.segments,
        )
      ) {
        retained.set(incoming.nativeId, incoming);
      }
    }
    const entries = [...retained.values()].map((a) => ({
      ...a,
      fromTarget: tgtAssocs.includes(a),
    }));
    const options = {
      baseline: target.baseline,
      allowHierarchicalScopes: getNamespaceCapabilities(catalogNs).allowHierarchicalScopes,
    };
    let validation = validateRetainedCatalogEntries(entries, options);

    // An unconfirmed seed on the target that the placed, confirmed source entry contradicts does
    // not hold the merge back (#317): the seed import put 「大主宰」 (2019, 2D) on the 2023 3D
    // series as S1 E1–open, over every 年番 TMDB numbers on there. Unconfirmed, it is evidence
    // the placed entry outweighs, and the merge delists it. A confirmed entry still blocks, and so
    // does a seed when the entry is left in its own coordinates, which say nothing of positions,
    // unless an external ID matched the pair and it has only one place to go (#549).
    if (!validation.valid && (placement !== null || outweighsUnplaced)) {
      const incoming = entries.filter(
        (e) => !e.fromTarget && e.status === "confirmed" && (placement !== null || !e.needsReview),
      );
      const sourceKeys = new Set(srcAssocs.map((a) => a.nativeId));
      const seeds = entries.filter(
        (e) =>
          e.fromTarget &&
          e.status === "seed_unconfirmed" &&
          !e.locked &&
          !sourceKeys.has(e.nativeId) &&
          incoming.some((i) => !validateRetainedCatalogEntries([e, i], options).valid),
      );
      const rest = entries.filter((e) => !seeds.includes(e));
      const without = seeds.length > 0 ? validateRetainedCatalogEntries(rest, options) : null;
      if (without?.valid) {
        validation = without;
        displacedSeedAssociationIds.push(...seeds.map((s) => s.id));
      }
    }

    if (!validation.valid) {
      // An entry left on its own season 1 because no season took it: say why none did (#312).
      return {
        eligible: false,
        blockReason: unplaced?.reason ?? `conflicting_catalog_association:${catalogNs}`,
        sourceMediaId: source.id,
        targetMediaId: target.id,
        details: {
          namespace: catalogNs,
          errors: validation.errors.map((e) => e.message),
          ...unplaced?.details,
        },
      };
    }
  }

  const sourcePlatform = source.associations.filter((a) => a.variantId !== null);
  if (sourcePlatform.length > 0) {
    // A promoted delisted row retains its old variant but none of its old segments.
    const dormant = await trx
      .selectFrom("associations")
      .select(["id", "namespace", "native_id as nativeId", "variant_id as variantId", "status"])
      .where("media_id", "=", target.id)
      .where("status", "=", "delisted")
      .where("variant_id", "is not", null)
      .where(
        "native_id",
        "in",
        sourcePlatform.map((a) => a.nativeId),
      )
      .execute();
    const { conflict } = retainedTargetVariantSegments(
      sourcePlatform,
      [...target.associations, ...dormant.map((a) => ({ ...a, segments: [] }))],
      target.baseline,
      new Set(joinedCollections.map((c) => `${c.namespace}:${c.nativeId}`)),
    );
    if (conflict) {
      return {
        eligible: false,
        blockReason: `conflicting_variant:${conflict.variantId}`,
        sourceMediaId: source.id,
        targetMediaId: target.id,
        details: conflict,
      };
    }
  }

  // Check snapshot title + year compatibility (including caller-supplied catalog/TMDB aliases).
  const heldSeasons = heldTmdbSeasons(target.externalIds, input.targetTmdbSeasons);
  const extraTitlesSource = [
    ...(input.extraTitlesByMediaId?.get(source.id) ?? []),
    ...titlesWithoutPlacedSeasonNumber(
      [source.title, source.originalTitle],
      placement?.season ?? null,
    ),
    // 「创造营2020」 is 「创造营」 once placed on TMDB's S3, which aired in 2020 (#472).
    ...titlesWithoutPlacedSeasonYear(
      [source.title, source.originalTitle],
      placement ? heldSeasons?.find((s) => s.season === placement!.season)?.airYear : null,
    ),
    // 「守护解放西·传承季」 is 「守护解放西」 once placed on TMDB's S8 「传承季」 (#433).
    ...titlesWithoutPlacedSeasonName(
      [source.title, source.originalTitle],
      placement?.season ?? null,
      tmdbNames,
    ),
    // 「JOJO的奇妙冒险 石之海 Part.3」 is 「JOJO的奇妙冒险」 once placed in its S5 「石之海篇」 (#629).
    ...titlesWithoutPlacedArcPart(
      [source.title, source.originalTitle],
      placement?.season ?? null,
      tmdbNames,
    ),
  ];
  // 「半妖倾城2」 is 「半妖倾城」 once its own entry is placed on TMDB's S2 (#325), and
  // 「晚酌的流派5：夏篇」 is 「晚酌的流派」 on TMDB's S6 「第 5 季 夏篇」 (#435).
  const extraTitlesTarget = [
    ...(input.extraTitlesByMediaId?.get(target.id) ?? []),
    ...titlesWithoutPlacedSeasonNumber(
      [target.title, target.originalTitle],
      targetEntryPlacement?.season ?? null,
    ),
    // 「创造营2019」 and 「忙忙碌碌寻宝藏2」 hold their whole series (#472, #475).
    ...(placement
      ? titlesWithoutHeldSeasonMarker([target.title, target.originalTitle], heldSeasons)
      : []),
    ...titlesWithoutPlacedSeasonName(
      [target.title, target.originalTitle],
      targetEntryPlacement?.season ?? null,
      tmdbNames,
    ),
  ];
  // A verified range already matched the entry's year to its first episode's air year: a later
  // 年番 (2026) of a show that started in 2024 is not another show for its year (#241). Nor is an
  // unreleased season TMDB doesn't date yet, on the series the pair was matched by (#576, #590).
  // An arc's part was placed by its own year too, however long after the arc began (#629), and so
  // was a later season in a gap of a season numbered on across years (#639).
  const yearSettled =
    onArcPart ||
    onLaterYearGap ||
    (matchedSeriesId &&
      (placesOnUndatedNamedSeason(picked.source, placement, heldSeasons) ||
        placesOnUndatedNumberedSeason(picked.source, placement, heldSeasons, target.title)));
  const compatibility = areMediaSnapshotsCompatibleForAutoMerge(
    range || yearSettled ? { ...source, year: null, seasons: [] } : source,
    target,
    { extraTitlesA: extraTitlesSource, extraTitlesB: extraTitlesTarget },
  );

  // An approved film's two dates (#594). Its original titles are equal, so titles agree too.
  const yearsExplained =
    !compatibility.compatible &&
    compatibility.reason === "year_mismatch" &&
    isApprovedSameFilm(source, target, input.approvedCatalogEntry);

  // An approved film TMDB has no title for yet, named by the Trakt entry of its TMDB ID (#661).
  const placeholderNamed =
    !compatibility.compatible &&
    compatibility.reason === "missing_titles" &&
    isApprovedPlaceholderFilm(source, target, input.approvedCatalogEntry) &&
    !(await placeholderFilmClaimedElsewhereInTx(trx, input.approvedCatalogEntry!.placeholderFilm!, [
      source.id,
      target.id,
    ]));

  if (!compatibility.compatible && !yearsExplained && !placeholderNamed) {
    return {
      eligible: false,
      blockReason: compatibility.reason,
      sourceMediaId: source.id,
      targetMediaId: target.id,
      details: {
        sourceTitle: source.title,
        sourceOriginalTitle: source.originalTitle,
        sourceYear: source.year,
        targetTitle: target.title,
        targetOriginalTitle: target.originalTitle,
        targetYear: target.year,
      },
    };
  }

  return {
    eligible: true,
    sourceMediaId: source.id,
    targetMediaId: target.id,
    source,
    target,
    matchingExternalIds,
    sharedCollections,
    joinedCollections,
    sharesSeriesExternalId,
    matchedSeriesId,
    ...(approvedEntryPlacement ? { approvedEntryPlacement } : {}),
    placedSeason: placement?.season ?? null,
    yearSettled,
    displacedSeedAssociationIds,
    ...(range
      ? { catalogEntryRange: { season: range.season, firstEpisode: range.firstEpisode } }
      : gapRange
        ? { catalogEntryRange: gapRange }
        : {}),
  };
}

/**
 * Finds an existing active canonical media matching a newly prefetched catalog target
 * by confirmed whole-media external IDs, never by an unverified catalog seed.
 */
export async function findReusableMediaForPrefetchedCatalogInTx(
  trx: DbExecutor,
  input: {
    canonicalKey?: string;
    type: MediaType;
    snapshot: {
      title: string;
      originalTitle: string | null;
      year: number | null;
      seasons: readonly SeasonSnapshot[];
    };
    externalIds: Partial<Record<ExternalIdNamespace, string>>;
    aliases?: readonly (string | null | undefined)[];
  },
  /** Media-namespace locks the caller takes on the reused media, taken here before its row. */
  lockNamespaces: readonly string[] = [],
): Promise<{
  id: string;
  type: MediaType;
  baseline: BaselineSource | null;
  title: string;
  original_title: string | null;
  year: number | null;
  seasons: SeasonSnapshotRow[];
  merged_into_media_id: string | null;
} | null> {
  const candidates = new Set<string>();

  for (const extNs of EXTERNAL_ID_NAMESPACES) {
    const extNativeId = input.externalIds[extNs];
    if (!extNativeId) {
      continue;
    }
    const ext = await trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select("media_id")
      .where("namespace", "=", extNs)
      .where("native_id", "=", extNativeId)
      .where("status", "=", "confirmed")
      .executeTakeFirst();
    if (ext) {
      const canonical = await resolveCanonicalMediaIdInTx(trx, ext.media_id);
      if (canonical) candidates.add(canonical);
    }
  }

  // The merge locks, then the namespace locks, then the rows (see ADVISORY_LOCK_CLASSES): the
  // caller may merge this media with another holder of the catalog's IDs and then writes its
  // associations, and a row locked first would block a transaction holding a lock this caller
  // then waits for (#251).
  const sorted = [...candidates].sort();
  for (const candidate of sorted) {
    await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, candidate);
  }
  for (const candidate of sorted) {
    for (const ns of new Set(lockNamespaces)) {
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE, `${candidate}:${ns}`);
    }
  }
  for (const candidate of candidates) {
    const row = await trx
      .selectFrom("media")
      .select([
        "id",
        "type",
        "baseline",
        "title",
        "original_title",
        "year",
        "seasons",
        "merged_into_media_id",
      ])
      .where("id", "=", candidate)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.merged_into_media_id !== null || row.type !== input.type) {
      continue;
    }

    const rowExtRows = await trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select(["namespace", "native_id", "status"])
      .where("media_id", "=", row.id)
      .where("status", "!=", "delisted")
      .$narrowType<{ namespace: ExternalIdNamespace }>()
      .execute();

    const matches = doesCatalogTargetMatchMediaSnapshot(
      {
        type: row.type,
        title: row.title,
        originalTitle: row.original_title,
        year: row.year,
        seasons: parseMediaSeasonsJson(row.seasons),
        externalIds: rowExtRows.map((ext) => ({
          id: "",
          namespace: ext.namespace,
          nativeId: ext.native_id,
          locked: false,
          status: ext.status,
        })),
      },
      [],
      input,
    );
    if (matches) {
      return row;
    }
  }

  return null;
}
