/**
 * Premiere-date placement (ADR 0009): which season of its TMDB series a per-season Douban entry
 * is, and from which episode, read off the TMDB episode that aired on the entry's premiere date.
 *
 * It only places: it says nothing about whether the entry is that series at all, so it is used
 * only on a series some other evidence already confirms (the merge target holding its TMDB ID,
 * confirmed). The episodes and the entry's dates are fetched here, outside any transaction; the
 * located premiere travels on `TmdbSeasonStructure.entryPremieres` to the placement rules in
 * `duplicate-merge-policy.ts`, which decide in the transaction.
 */
import type { Database, Db } from "@media-ref/db";
import type { Transaction } from "kysely";
import { fetchDoubanCollection } from "./adapters/douban.ts";
import { lookupDoubanSubjectByImdb } from "./discovery/candidates.ts";
import { parseMediaSeasonsJson, type TmdbSeasonStructure } from "./duplicate-merge-policy.ts";
import type { OutboundClient } from "./outbound.ts";
import type { TmdbGateway } from "./tmdb.ts";

/** Where a per-season entry starts on its series, as its premiere date places it. */
export interface CatalogEntryPremiere {
  season: number;
  firstEpisode: number;
  /** The entry's premiere date that matched. */
  premiereDate: string;
  /** TMDB's air date of that episode. */
  airDate: string;
  /**
   * The Douban subject the IMDb ID of that season's first episode on TMDB leads to, when it is
   * another subject than the entry: Douban files the season elsewhere, and nothing places.
   */
  imdbConflict?: string;
}

/** A TMDB series' regular seasons: each episode's number and air date. */
export type SeriesEpisodeAirDates = ReadonlyMap<
  number,
  readonly { episode: number; airDate: string | null }[]
>;

const DAY_MS = 86_400_000;
/** A premiere and an episode this far apart or closer are one airing, told in two time zones. */
const PREMIERE_TOLERANCE_DAYS = 1;
/** A series with more regular seasons than this is not read episode by episode. */
export const MAX_PREMIERE_SEASONS = 40;

/**
 * The season and first episode a premiere places an entry on: the episodes that aired within a
 * day of one of its dates, the first date (in the order Douban lists them) that any episode
 * matches deciding. Matches in more than one season place nothing (a daily show, or seasons
 * airing side by side); within one season the earliest episode is the start. Season 0 is never
 * one. Null when no date matches.
 */
export function locateCatalogEntryPremiere(
  dates: readonly string[],
  episodes: SeriesEpisodeAirDates,
): Omit<CatalogEntryPremiere, "imdbConflict"> | null {
  for (const date of dates) {
    const day = Date.parse(`${date}T00:00:00Z`);
    if (Number.isNaN(day)) continue;
    const hits: { season: number; episode: number; airDate: string }[] = [];
    for (const [season, list] of episodes) {
      if (season <= 0) continue;
      for (const { episode, airDate } of list) {
        const aired = airDate ? Date.parse(`${airDate}T00:00:00Z`) : Number.NaN;
        if (!Number.isNaN(aired) && Math.abs(aired - day) <= PREMIERE_TOLERANCE_DAYS * DAY_MS)
          hits.push({ season, episode, airDate: airDate! });
      }
    }
    if (hits.length === 0) continue;
    if (new Set(hits.map((h) => h.season)).size > 1) return null;
    const first = hits.reduce((a, b) => (b.episode < a.episode ? b : a));
    return {
      season: first.season,
      firstEpisode: first.episode,
      premiereDate: date,
      airDate: first.airDate,
    };
  }
  return null;
}

export interface PremiereDeps {
  tmdb: TmdbGateway;
  outbound: OutboundClient;
  signal?: AbortSignal;
}

/**
 * The episodes of a series' regular seasons (`tvId` is TMDB's number, without `tv:`), one request
 * per season. Null for a series with none, or more than `MAX_PREMIERE_SEASONS`. Throws when a
 * request fails.
 */
export async function fetchSeriesEpisodeAirDates(
  tmdb: TmdbGateway,
  tvId: string,
  seasons: readonly number[],
  signal?: AbortSignal,
): Promise<SeriesEpisodeAirDates | null> {
  const regular = [...new Set(seasons.filter((s) => s > 0))];
  if (regular.length === 0 || regular.length > MAX_PREMIERE_SEASONS) return null;
  const fetched = await Promise.all(regular.map((n) => tmdb.fetchSeasonEpisodes(tvId, n, signal)));
  return new Map(
    regular.map((n, i) => [
      n,
      (fetched[i] ?? []).map(({ episode, airDate }) => ({ episode, airDate })),
    ]),
  );
}

/**
 * Where `dates` place Douban entry `doubanId` on a series (`locateCatalogEntryPremiere`), checked
 * against Douban's own filing: Douban files a later season's subject under the IMDb ID of its
 * first episode, so when TMDB's first episode of the located season leads to another subject,
 * the premiere is marked `imdbConflict`. No IMDb ID, no subject for it, or a failed lookup leave
 * the premiere as it is.
 */
export async function findCatalogEntryPremiere(
  entry: { doubanId: string; dates: readonly string[] },
  series: { tvId: string; episodes: SeriesEpisodeAirDates },
  deps: PremiereDeps,
): Promise<CatalogEntryPremiere | null> {
  const located = locateCatalogEntryPremiere(entry.dates, series.episodes);
  if (!located) return null;
  try {
    const imdbId = await deps.tmdb.fetchEpisodeImdbId(series.tvId, located.season, 1, deps.signal);
    const subject = imdbId ? await lookupDoubanSubjectByImdb(imdbId, deps.outbound) : null;
    if (subject && subject !== entry.doubanId) return { ...located, imdbConflict: subject };
  } catch {
    // Unknown is not a conflict.
  }
  return located;
}

/**
 * `structure` with the premieres of `entries` (media built from one Douban entry each) on its
 * series, keyed by media ID in `entryPremieres`. An entry Douban gives no full date for, or that
 * no episode matches, gets none; a failed fetch leaves the structure as it was, so the placement
 * rules decide as before. Movies and anything but a `tv:` series are left alone.
 */
export async function withCatalogEntryPremieres(
  structure: TmdbSeasonStructure | null,
  entries: readonly { mediaId: string; doubanId: string }[],
  deps: PremiereDeps,
): Promise<TmdbSeasonStructure | null> {
  const tvId = structure ? /^tv:([1-9]\d*)$/.exec(structure.nativeId)?.[1] : undefined;
  if (!structure || !tvId || entries.length === 0) return structure;
  const premieres: Record<string, CatalogEntryPremiere> = {};
  try {
    let episodes: SeriesEpisodeAirDates | null | undefined;
    for (const { mediaId, doubanId } of entries) {
      const fetched = await fetchDoubanCollection(doubanId, deps.outbound);
      const dates = fetched.status === "found" ? (fetched.info.premiereDates ?? []) : [];
      if (dates.length === 0) continue;
      episodes ??= await fetchSeriesEpisodeAirDates(
        deps.tmdb,
        tvId,
        structure.seasons.map((s) => s.season),
        deps.signal,
      );
      if (!episodes) break;
      const premiere = await findCatalogEntryPremiere(
        { doubanId, dates },
        { tvId, episodes },
        deps,
      );
      if (premiere) premieres[mediaId] = premiere;
    }
  } catch {
    return structure;
  }
  return Object.keys(premieres).length > 0
    ? { ...structure, entryPremieres: { ...structure.entryPremieres, ...premieres } }
    : structure;
}

/**
 * The Douban entry of TV media built from that one entry (Douban baseline, one regular season, one
 * Douban association not delisted), for `withCatalogEntryPremieres`; null for any other media.
 */
export async function premiereEntryOf(
  db: Db | Transaction<Database>,
  mediaId: string,
): Promise<{ mediaId: string; doubanId: string } | null> {
  const media = await db
    .selectFrom("media")
    .select(["type", "baseline", "seasons", "merged_into_media_id"])
    .where("id", "=", mediaId)
    .executeTakeFirst();
  if (!media || media.type !== "tv" || media.baseline !== "douban") return null;
  if (media.merged_into_media_id !== null) return null;
  const regular = parseMediaSeasonsJson(media.seasons).filter((s) => s.season > 0);
  if (regular.length !== 1 || regular[0]!.season !== 1) return null;
  const entries = await db
    .selectFrom("associations")
    .select("native_id")
    .where("media_id", "=", mediaId)
    .where("namespace", "=", "douban")
    .where("is_external_id", "=", false)
    .where("status", "!=", "delisted")
    .execute();
  return entries.length === 1 ? { mediaId, doubanId: entries[0]!.native_id } : null;
}
