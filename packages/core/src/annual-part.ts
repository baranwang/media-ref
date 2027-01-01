/**
 * A Douban/Bangumi 「年番N」 entry is one yearly part of a show TMDB may number on in one season
 * (牧神记 年番2 is TMDB tv:236534 S1 E53–104, #241). When exploration builds media for such an entry
 * and no media holds its keys, it reuses the parent series' media instead of an orphan that would
 * only be merged back later (#249).
 */
import type { BaselineSource, MediaType, SeasonSnapshot } from "@media-ref/client";
import type { Database, Db } from "@media-ref/db";
import type { Transaction } from "kysely";
import { derivativeWorkSignal } from "./derivative-work.ts";
import {
  catalogEntryRuns,
  offsetCatalogEntryEpisodes,
  parseMediaSeasonsJson,
  parseSmallNumeral,
  requestedCatalogEntrySeason,
  type CatalogEntrySeasonPlacement,
  type MergeCandidateMediaSnapshot,
} from "./duplicate-merge-policy.ts";
import { normalizeTitleForComparison } from "./evidence-gate.ts";
import type { TmdbGateway } from "./tmdb.ts";

type DbExecutor = Db | Transaction<Database>;

/** 「牧神记 年番2」 → 「牧神记」: a yearly part's title names the show plus the part (#241). */
export const ANNUAL_PART_SUFFIX = /\s*年番\s*([一二三四五六七八九十\d]+)\s*$/u;

/** The show a 「年番N」 title names and N, or null when the title names no yearly part. */
export function parseAnnualPartTitle(
  title: string | null | undefined,
): { show: string; part: number } | null {
  if (!title) return null;
  const match = ANNUAL_PART_SUFFIX.exec(title);
  if (!match) return null;
  const part = parseSmallNumeral(match[1]!);
  const show = title.slice(0, match.index).trim();
  return part && part >= 1 && show ? { show, part } : null;
}

/** 「第53-104集」 in an alias: the episode range a platform or catalog names for the part. */
const ALIAS_EPISODE_RANGE = /第\s*(\d{1,4})\s*[-–—~～至到]\s*(\d{1,4})\s*集/u;

export interface AnnualPartEntry {
  baseline: BaselineSource | null;
  title: string;
  originalTitle: string | null;
  aliases?: readonly (string | null | undefined)[];
  seasons: readonly SeasonSnapshot[];
}

export interface AnnualPartParentCandidate {
  baseline: BaselineSource | null;
  title: string;
  originalTitle: string | null;
  seasons: readonly SeasonSnapshot[];
}

export type AnnualPartParentPlan =
  | {
      ok: true;
      season: number;
      /** The parent season's episode that the entry's own episode 1 is. */
      firstEpisode: number;
      /** The entry's own year, which TMDB's `firstEpisode` must have first aired in. */
      airYear: number;
      placement: CatalogEntrySeasonPlacement;
    }
  | {
      ok: false;
      reason:
        | "not_annual_part"
        | "parent_not_one_tmdb_season"
        | "title_mismatch"
        | "derivative_work"
        | "alias_range_disagrees"
        | "range_outside_season";
    };

/** The titles a 「年番N」 entry shares with its show: its own, with the part dropped. */
function annualPartShowTitles(entry: AnnualPartEntry): string[] {
  return [entry.title, entry.originalTitle].flatMap((t) => {
    if (!t) return [];
    const parsed = parseAnnualPartTitle(t);
    return [parsed ? parsed.show : t.trim()].filter((s) => s.length > 0);
  });
}

/**
 * Where a 「年番N」 entry sits in a parent series' media, when the parent can only be that series:
 *
 * - the entry is one Douban/Bangumi season with a known count and year, its title 「<show> 年番N」;
 * - the parent has a TMDB baseline and one regular season, so the part can't belong to another;
 * - the parent's title or original title is the entry's with 「年番N」 dropped, and the entry
 *   carries no derivative-work marker the parent lacks (a guide or commentary is not the show);
 * - the entry's episodes run on from N − 1 earlier parts of the same length (年番2 of 52 → E53),
 *   agreeing with an alias that names its range (第53-104集), and all fit the season's known count.
 *
 * A spin-off with its own title (牧神记之延康变法) names another show and never matches. Whether
 * TMDB's first episode aired in the entry's year is checked by the caller, which fetches it.
 */
export function planAnnualPartOnParent(
  entry: AnnualPartEntry,
  parent: AnnualPartParentCandidate,
): AnnualPartParentPlan {
  const part = parseAnnualPartTitle(entry.title);
  const own = entry.seasons.filter((s) => s.season > 0);
  const only = own.length === 1 && own[0]!.season === 1 ? own[0]! : null;
  if (
    !part ||
    (entry.baseline !== "douban" && entry.baseline !== "bangumi") ||
    !only ||
    only.episodeCount <= 0 ||
    only.airYear == null
  )
    return { ok: false, reason: "not_annual_part" };

  const regular = parent.seasons.filter((s) => s.season > 0);
  if (parent.baseline !== "tmdb" || regular.length !== 1)
    return { ok: false, reason: "parent_not_one_tmdb_season" };
  const season = regular[0]!;

  const parentTitles = new Set(
    [parent.title, parent.originalTitle].flatMap((t) =>
      t ? [normalizeTitleForComparison(t)] : [],
    ),
  );
  if (!annualPartShowTitles(entry).some((t) => parentTitles.has(normalizeTitleForComparison(t))))
    return { ok: false, reason: "title_mismatch" };
  if (
    derivativeWorkSignal([parent.title, parent.originalTitle], {
      title: entry.title,
      originalTitle: entry.originalTitle,
      aliases: entry.aliases?.filter((a): a is string => typeof a === "string") ?? [],
      featureEpisodes: [],
    })
  )
    return { ok: false, reason: "derivative_work" };

  const firstEpisode = (part.part - 1) * only.episodeCount + 1;
  const lastEpisode = firstEpisode + only.episodeCount - 1;
  for (const alias of entry.aliases ?? []) {
    const range = alias ? ALIAS_EPISODE_RANGE.exec(alias) : null;
    if (range && (Number(range[1]) !== firstEpisode || Number(range[2]) !== lastEpisode))
      return { ok: false, reason: "alias_range_disagrees" };
  }
  if (season.episodeCount <= 0 || lastEpisode > season.episodeCount)
    return { ok: false, reason: "range_outside_season" };

  const placed = requestedCatalogEntrySeason(entry, parent, season.season, firstEpisode);
  if (!placed.ok) return { ok: false, reason: "range_outside_season" };
  return {
    ok: true,
    season: season.season,
    firstEpisode,
    airYear: only.airYear,
    placement: placed.placement,
  };
}

/**
 * Whether the parts `holder` already has on the season agree with `plan` for a later 年番N, and
 * leave its range open (#638): 「遮天 年番3」 is tv:224839's S1 E105–156 beside 「遮天 年番1」 on E1–52,
 * 年番2 merged or not. At least one earlier part must be there, every entry of the catalog on the
 * season confirmed, unflagged and at known positions, and every one before the range on whole
 * parts of the entry's length, in the place its own 「年番N」 title gives it, if any: the parts
 * are then all as long as `plan` counted them.
 */
export function annualPartFollowsHeldParts(
  entry: AnnualPartEntry,
  holder: Pick<MergeCandidateMediaSnapshot, "baseline" | "associations"> & {
    seasons: readonly SeasonSnapshot[];
  },
  plan: { season: number; firstEpisode: number },
): boolean {
  const season = holder.seasons.find((s) => s.season === plan.season);
  const length = entry.seasons.find((s) => s.season === 1)?.episodeCount ?? 0;
  if (!season || length <= 0) return false;
  const runs = catalogEntryRuns(entry, holder, season);
  if (!Array.isArray(runs)) return false;
  const lastEpisode = plan.firstEpisode + length - 1;
  return (
    runs.some((r) => r.end < plan.firstEpisode) &&
    runs.every((run) => {
      const held = holder.associations.find((a) => a.id === run.id)!;
      if (held.status !== "confirmed" || held.needsReview === true) return false;
      if (run.start > lastEpisode) return true;
      const part = parseAnnualPartTitle(held.title)?.part;
      return (
        run.end < plan.firstEpisode &&
        (run.start - 1) % length === 0 &&
        run.end % length === 0 &&
        (part === undefined || (part - 1) * length + 1 === run.start)
      );
    })
  );
}

/**
 * Whether a later 「X 年番N」 fills `range` of a season `holder` numbers its yearly parts on in, as its
 * alias and the entries there say (#667). `planAnnualPartOnParent` counts parts of one length from
 * the start of a series' only season; 「斗破苍穹 年番2」 (53 集) is tv:79481's S5 E53–105, after four
 * other seasons and a 年番1 of 52. All of these must hold:
 *
 * - the holder is on TMDB's numbering and titled X, with no derivative-work marker of the entry's;
 * - an alias names exactly the range (「第53-105集」). Any other alias range is the same one counted
 *   from the show's first episode (「第113-165集」, 60 episodes into S1–S4);
 * - every entry of the catalog on the season is confirmed, unflagged and at known positions;
 * - exactly N − 1 of them lie before the range, end to end from E1 up to it. At least one is
 *   titled 「X 年番M」, and each so titled is the Mth;
 * - none holds an episode of the range, which the season's count covers.
 *
 * Whether the first episode aired in the entry's year is for the caller, which fetches it.
 */
export function annualPartFillsHeldGap(
  entry: AnnualPartEntry,
  holder: Pick<
    MergeCandidateMediaSnapshot,
    "baseline" | "title" | "originalTitle" | "associations"
  > & { seasons: readonly SeasonSnapshot[] },
  range: { season: number; firstEpisode: number },
): boolean {
  const own = parseAnnualPartTitle(entry.title);
  const counted = entry.seasons.filter((s) => s.season > 0);
  const length = counted.length === 1 && counted[0]!.season === 1 ? counted[0]!.episodeCount : 0;
  const season = holder.seasons.find((s) => s.season === range.season);
  if (!own || own.part < 2 || length < 4 || holder.baseline !== "tmdb") return false;
  if (!season || season.season < 1) return false;
  if ((parseAnnualPartTitle(entry.originalTitle)?.part ?? own.part) !== own.part) return false;
  const show = normalizeTitleForComparison(own.show);
  const holderTitles = [holder.title, holder.originalTitle];
  if (!holderTitles.some((t) => t && normalizeTitleForComparison(t) === show)) return false;
  const aliases = entry.aliases?.filter((a): a is string => typeof a === "string") ?? [];
  if (
    derivativeWorkSignal(holderTitles, {
      title: entry.title,
      originalTitle: entry.originalTitle,
      aliases,
      featureEpisodes: [],
    })
  )
    return false;

  const { firstEpisode } = range;
  const lastEpisode = firstEpisode + length - 1;
  if (lastEpisode > season.episodeCount) return false;
  const before = holder.seasons
    .filter((s) => s.season > 0 && s.season < season.season)
    .reduce((sum, s) => sum + s.episodeCount, 0);
  const named = aliases.flatMap((alias) => {
    const match = ALIAS_EPISODE_RANGE.exec(alias);
    return match ? [{ start: Number(match[1]), end: Number(match[2]) }] : [];
  });
  const isRange = (r: { start: number; end: number }, offset: number) =>
    r.start === firstEpisode + offset && r.end === lastEpisode + offset;
  if (!named.some((r) => isRange(r, 0))) return false;
  if (!named.every((r) => isRange(r, 0) || isRange(r, before))) return false;

  const runs = catalogEntryRuns(entry, holder, season);
  if (!Array.isArray(runs)) return false;
  const heldOf = (id: string) => holder.associations.find((a) => a.id === id)!;
  if (
    runs.some((run) => {
      const held = heldOf(run.id);
      return held.status !== "confirmed" || held.needsReview === true;
    })
  )
    return false;
  const earlier = runs.filter((r) => r.start < firstEpisode);
  if (earlier.length !== own.part - 1) return false;
  if (runs.some((r) => r.start >= firstEpisode && r.start <= lastEpisode)) return false;
  let next = 1;
  let titled = 0;
  for (const [i, run] of earlier.entries()) {
    if (run.start !== next) return false;
    next = run.end + 1;
    const title = heldOf(run.id).title;
    const part = parseAnnualPartTitle(title);
    if (!part) {
      // An untitled entry says nothing; one of another name is no earlier part of this show.
      if (title?.trim()) return false;
      continue;
    }
    if (part.part !== i + 1 || normalizeTitleForComparison(part.show) !== show) return false;
    titled += 1;
  }
  return titled > 0 && next === firstEpisode;
}

/**
 * The entry's own season-1 run on the parent's season under `placement`: E1–52 of 年番2 as S1
 * E53–104 in the parent's coordinates, flagged when it runs past the season's known count.
 */
export function annualPartSegmentOnParent(
  entryEpisodes: number,
  placement: CatalogEntrySeasonPlacement,
  parentSeasonEpisodes: number | null,
) {
  return offsetCatalogEntryEpisodes(
    { episodeStart: 1, episodeEnd: entryEpisodes },
    placement,
    parentSeasonEpisodes,
  );
}

export interface AnnualPartCatalog {
  mediaType: MediaType;
  baseline: BaselineSource | null;
  snapshot: {
    title: string;
    originalTitle: string | null;
    seasons: readonly SeasonSnapshot[];
  };
  aliases?: readonly string[];
  externalIds?: Partial<Record<string, string>>;
}

export interface AnnualPartParentMatch {
  mediaId: string;
  /** The parent's confirmed TMDB ID, as it was when TMDB's air date was checked. */
  tmdbNativeId: string;
  season: number;
  firstEpisode: number;
}

function annualPartEntry(catalog: AnnualPartCatalog): AnnualPartEntry {
  return {
    baseline: catalog.baseline,
    title: catalog.snapshot.title,
    originalTitle: catalog.snapshot.originalTitle,
    aliases: catalog.aliases ?? [],
    seasons: catalog.snapshot.seasons,
  };
}

/**
 * Active TV media whose title or original title is the entry's show title, each with its one
 * confirmed TMDB ID (null when it has none). Exact titles only: a near title is not this show.
 */
async function loadAnnualPartParentCandidates(
  db: DbExecutor,
  catalog: AnnualPartCatalog,
  lockId: string | null = null,
) {
  const titles = [...new Set(annualPartShowTitles(annualPartEntry(catalog)))];
  if (titles.length === 0) return [];
  const rows = await db
    .selectFrom("media")
    .select(["id", "type", "baseline", "title", "original_title", "seasons"])
    .where("merged_into_media_id", "is", null)
    .where("type", "=", "tv")
    .where((eb) => eb.or([eb("title", "in", titles), eb("original_title", "in", titles)]))
    .orderBy("id")
    .execute();
  const result = [];
  for (const row of rows) {
    const locked =
      lockId === row.id
        ? await db
            .selectFrom("media")
            .select(["id", "type", "baseline", "title", "original_title", "seasons"])
            .where("id", "=", row.id)
            .where("merged_into_media_id", "is", null)
            .forUpdate()
            .executeTakeFirst()
        : row;
    if (!locked) continue;
    const tmdb = await db
      .selectFrom("associations")
      .select("native_id")
      .where("media_id", "=", locked.id)
      .where("is_external_id", "=", true)
      .where("namespace", "=", "tmdb")
      .where("status", "=", "confirmed")
      .execute();
    result.push({
      row: locked,
      tmdbNativeId: tmdb.length === 1 ? tmdb[0]!.native_id : null,
      plan: planAnnualPartOnParent(annualPartEntry(catalog), {
        baseline: locked.baseline,
        title: locked.title,
        originalTitle: locked.original_title,
        seasons: parseMediaSeasonsJson(locked.seasons),
      }),
    });
  }
  return result;
}

/**
 * The parent series a newly verified 「年番N」 catalog entry belongs to, or null to build its own
 * media as before. Conservative: an entry with external IDs of its own is identified by them; more
 * than one same-titled show, a parent without one confirmed TMDB ID, a plan that fails, or TMDB not
 * listing the range's first episode as first aired in the entry's year all leave it alone. Runs
 * before the creating transaction, which rechecks the match under lock.
 */
export async function findAnnualPartParent(
  db: DbExecutor,
  catalog: AnnualPartCatalog,
  tmdbGateway: Pick<TmdbGateway, "fetchSeasonEpisodes">,
  signal?: AbortSignal,
): Promise<AnnualPartParentMatch | null> {
  if (
    catalog.mediaType !== "tv" ||
    Object.values(catalog.externalIds ?? {}).some(Boolean) ||
    !parseAnnualPartTitle(catalog.snapshot.title)
  )
    return null;
  const candidates = await loadAnnualPartParentCandidates(db, catalog);
  if (candidates.length !== 1) return null;
  const [{ row, tmdbNativeId, plan }] = candidates as [(typeof candidates)[number]];
  const tmdbId = tmdbNativeId?.startsWith("tv:") ? tmdbNativeId.slice(3) : null;
  if (!plan.ok || !tmdbId) return null;
  const episodes = await tmdbGateway.fetchSeasonEpisodes(tmdbId, plan.season, signal);
  const first = episodes?.find((e) => e.episode === plan.firstEpisode);
  if (!first?.airDate || Number(first.airDate.slice(0, 4)) !== plan.airYear) return null;
  return {
    mediaId: row.id,
    tmdbNativeId: tmdbNativeId!,
    season: plan.season,
    firstEpisode: plan.firstEpisode,
  };
}

/**
 * Locks the parent `findAnnualPartParent` chose and checks it still is the only match, holds the
 * same TMDB ID and places the entry on the same range. Returns the parent's row and placement, or
 * null to build the entry's own media as before.
 */
export async function lockAnnualPartParentInTx(
  trx: Transaction<Database>,
  catalog: AnnualPartCatalog,
  match: AnnualPartParentMatch,
): Promise<{
  id: string;
  type: MediaType;
  baseline: BaselineSource | null;
  seasons: unknown;
  placement: CatalogEntrySeasonPlacement;
} | null> {
  const candidates = await loadAnnualPartParentCandidates(trx, catalog, match.mediaId);
  const only = candidates.length === 1 ? candidates[0]! : null;
  if (
    !only ||
    only.row.id !== match.mediaId ||
    only.tmdbNativeId !== match.tmdbNativeId ||
    !only.plan.ok ||
    only.plan.season !== match.season ||
    only.plan.firstEpisode !== match.firstEpisode
  )
    return null;
  return {
    id: only.row.id,
    type: only.row.type,
    baseline: only.row.baseline,
    seasons: only.row.seasons,
    placement: only.plan.placement,
  };
}
