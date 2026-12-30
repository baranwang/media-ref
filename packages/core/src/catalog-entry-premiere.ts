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
import type { SeasonSnapshot } from "@media-ref/client";
import type { Database, Db } from "@media-ref/db";
import type { Transaction } from "kysely";
import { fetchDoubanCollection } from "./adapters/douban.ts";
import { lookupDoubanSubjectByImdb } from "./discovery/candidates.ts";
import {
  BATCH_BREAK_DAYS,
  loadMediaMergeCandidateSnapshotInTx,
  parseMediaSeasonsJson,
  seasonHolderOf,
  titleSeasonNumber,
  type TmdbSeasonStructure,
} from "./duplicate-merge-policy.ts";
import type { OutboundClient } from "./outbound.ts";
import { isPlaceholderEpisode } from "./season-coverage.ts";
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
  /**
   * Set when the premiere matched no episode, but came this many days (2 to
   * `MAX_LEAD_IN_DAYS`) before episode 1 of one season (#475): Douban dates the show from a
   * preview TMDB doesn't list (「忙忙碌碌寻宝藏」's 超前企划 2024-07-24, four days before tv:259700's
   * S1 E1). It places the entry, but is no evidence of identity.
   */
  leadInDays?: number;
  /**
   * TMDB's episode count of that season without the placeholders it lists after a finished
   * season's finale (#464): 「中国好声音2022」 is tv:108210's S11, 15 episodes on TMDB, the last two
   * only 「第 14 集」「第 15 集」 with no air date, so 13. Set only when TMDB lists such placeholders.
   */
  seasonEpisodes?: number;
  /**
   * The Douban entry the series' holder has on that season, titled as Douban lists it now, looked
   * up when the entry's title names the season before or after (#551). It tells whose date is
   * wrong: 「持械入宋：第四季」 premiered on S3's first day, where 「第三季」 already is
   * (`exactNamedSeason`). Read outside the merge's transaction, which checks the mapping again
   * (`heldEntryPremiere`).
   */
  seasonHolder?: { doubanId: string; title: string; originalTitle: string | null };
  /**
   * How many episodes that season's first air batch counts, when a later batch follows it (#549):
   * TMDB numbers 「【我推的孩子】」's three seasons on in tv:203737's S1, 35 episodes, whose E1–11
   * aired weekly from 2023-04-12 and E12 a year later, so 11. Set only for a premiere on episode 1.
   */
  firstBatchEpisodes?: number;
  /**
   * How many episodes that season aired in its first year, when its one long break follows them
   * (#627): tv:615's S6 is two of Douban's seasons, E1–13 of 2010 and E14–26 from 2011-06, so 13.
   * Unlike `firstBatchEpisodes` it reaches past a shorter break (`firstYearRunLength`). Set only
   * for a premiere on episode 1.
   */
  firstYearEpisodes?: number;
}

/**
 * A TMDB series' regular seasons: each episode's number, air date and, when fetched, its name
 * (`title`: null when TMDB names none; absent when not fetched).
 */
export type SeriesEpisodeAirDates = ReadonlyMap<
  number,
  readonly { episode: number; airDate: string | null; title?: string | null }[]
>;

const DAY_MS = 86_400_000;
/** A season whose last dated episode aired this long ago has finished: nothing more is coming. */
const FINISHED_SEASON_DAYS = 365;
/** A premiere and an episode this far apart or closer are one airing, told in two time zones. */
const PREMIERE_TOLERANCE_DAYS = 1;
/** A premiere this many days or fewer before a season's episode 1 may be its preview (#475). */
const MAX_LEAD_IN_DAYS = 7;
/** A series with more regular seasons than this is not read episode by episode. */
export const MAX_PREMIERE_SEASONS = 40;

/**
 * The season and first episode a premiere places an entry on: the episodes that aired within a
 * day of one of its dates, the first date (in the order Douban lists them) that any episode
 * matches deciding. Matches in more than one season place nothing (a daily show, or seasons
 * airing side by side); within one season the earliest episode is the start. Season 0 is never
 * one. With no date matching any episode, a date a few days before one season's episode 1 places
 * the entry there as its preview (`locateLeadInPremiere`, #475). Null when nothing does.
 */
export function locateCatalogEntryPremiere(
  dates: readonly string[],
  episodes: SeriesEpisodeAirDates,
  now: number = Date.now(),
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
    const seasonEpisodes = seasonEpisodesWithoutPlaceholders(first.season, episodes, now);
    const premiered = first.episode === 1 ? (episodes.get(first.season) ?? []) : [];
    const firstBatchEpisodes = firstBatchLength(premiered);
    const firstYearEpisodes = firstYearRunLength(premiered);
    return {
      season: first.season,
      firstEpisode: first.episode,
      premiereDate: date,
      airDate: first.airDate,
      ...(seasonEpisodes === null ? {} : { seasonEpisodes }),
      ...(firstBatchEpisodes === null ? {} : { firstBatchEpisodes }),
      ...(firstYearEpisodes === null ? {} : { firstYearEpisodes }),
    };
  }
  return locateLeadInPremiere(dates, episodes, now);
}

/**
 * The episodes of a season's first air batch, E1 to the last one before a break of
 * `BATCH_BREAK_DAYS` (#549). Null without such a break, or when an episode up to and including the
 * first one after it is missing, undated or dated before its predecessor.
 */
function firstBatchLength(
  episodes: readonly { episode: number; airDate: string | null }[],
): number | null {
  const list = episodes.toSorted((a, b) => a.episode - b.episode);
  let previous = Number.NaN;
  for (const [i, { episode, airDate }] of list.entries()) {
    const aired = airDate ? Date.parse(`${airDate}T00:00:00Z`) : Number.NaN;
    if (episode !== i + 1 || Number.isNaN(aired) || aired < previous) return null;
    if (aired - previous >= BATCH_BREAK_DAYS * DAY_MS) return i;
    previous = aired;
  }
  return null;
}

/**
 * The episodes of a season's first broadcast run where that run is its first calendar year (#627):
 * E1 to the last episode of E1's year, when the break after it is the season's one long break, at
 * least `BATCH_BREAK_DAYS` and twice any other. Futurama's S6 aired E1–12 weekly to 2010-09-02, a
 * holiday special as E13 on 2010-11-21, 80 days later, and E14 on 2011-06-23, 214 days after that:
 * 13, where `firstBatchLength` stops at the special. A season of several like breaks has no such
 * run. Null as well when an episode is missing, undated or dated before its predecessor.
 */
function firstYearRunLength(
  episodes: readonly { episode: number; airDate: string | null }[],
): number | null {
  const list = episodes.toSorted((a, b) => a.episode - b.episode);
  const days = list.map(({ airDate }) =>
    airDate ? Date.parse(`${airDate}T00:00:00Z`) / DAY_MS : Number.NaN,
  );
  if (list.some((ep, i) => ep.episode !== i + 1) || days.some(Number.isNaN)) return null;
  const year = list[0]?.airDate?.slice(0, 4);
  const end = list.findIndex((ep) => ep.airDate!.slice(0, 4) !== year);
  if (end < 1) return null;
  // `breaks[i]` lies before episode i + 2.
  const breaks = days.slice(1).map((day, i) => day - days[i]!);
  if (breaks.some((b) => b < 0)) return null;
  const after = breaks[end - 1]!;
  const longestOther = Math.max(0, ...breaks.filter((_, i) => i !== end - 1));
  return after >= BATCH_BREAK_DAYS && after >= 2 * longestOther ? end : null;
}

/**
 * The season a premiere matching no episode leads into (#475): Douban may date a show from a
 * preview (超前企划, 先导片) aired days before TMDB's episode 1, and TMDB lists none. Only when no
 * date matched any episode, and then the first date that falls a few days (2 to
 * `MAX_LEAD_IN_DAYS`) before episode 1 of a regular season, and within no season's run (first to
 * last dated episode): a date between two episodes of an airing season is no preview of the next
 * one. Two seasons starting within the window place nothing.
 */
function locateLeadInPremiere(
  dates: readonly string[],
  episodes: SeriesEpisodeAirDates,
  now: number,
): Omit<CatalogEntryPremiere, "imdbConflict"> | null {
  const runs: { season: number; first: number; last: number; firstAirDate: string | null }[] = [];
  for (const [season, list] of episodes) {
    if (season <= 0) continue;
    const dated = list.flatMap(({ airDate }) => {
      const aired = airDate ? Date.parse(`${airDate}T00:00:00Z`) : Number.NaN;
      return Number.isNaN(aired) ? [] : [aired];
    });
    if (dated.length === 0) continue;
    const e1 = list.find((e) => e.episode === 1);
    runs.push({
      season,
      first: Math.min(...dated),
      last: Math.max(...dated),
      firstAirDate: e1?.airDate ?? null,
    });
  }
  for (const date of dates) {
    const day = Date.parse(`${date}T00:00:00Z`);
    if (Number.isNaN(day)) continue;
    if (runs.some((r) => r.first <= day && day <= r.last)) continue;
    const led = runs.filter((r) => {
      if (!r.firstAirDate) return false;
      const aired = Date.parse(`${r.firstAirDate}T00:00:00Z`);
      // Episode 1 must open the season's run: nothing of it aired before.
      return (
        aired === r.first &&
        aired - day > PREMIERE_TOLERANCE_DAYS * DAY_MS &&
        aired - day <= MAX_LEAD_IN_DAYS * DAY_MS
      );
    });
    if (led.length > 1) return null;
    if (led.length === 0) continue;
    const { season, first, firstAirDate } = led[0]!;
    const seasonEpisodes = seasonEpisodesWithoutPlaceholders(season, episodes, now);
    return {
      season,
      firstEpisode: 1,
      premiereDate: date,
      airDate: firstAirDate!,
      leadInDays: Math.round((first - day) / DAY_MS),
      ...(seasonEpisodes === null ? {} : { seasonEpisodes }),
    };
  }
  return null;
}

/**
 * How many episodes season `season` of a series counts without the placeholders TMDB lists after
 * its finale (#464), by #345's judgement (`isPlaceholderEpisode`): an episode with no air date and
 * no name beyond its number (「第 14 集」, 「Episode 14」). Only for a season that has finished: its
 * last dated episode aired at least a year before `now`, or a later regular season has aired since.
 * The list must be the whole season, 1..count, its names fetched. Episodes TMDB names or dates are
 * real ones, even undated (「中国好声音2022」's E12–13), and stay. Null when no placeholder ends the
 * season, nothing dated precedes them, or the season may still be airing: its count then stands.
 */
function seasonEpisodesWithoutPlaceholders(
  season: number,
  episodes: SeriesEpisodeAirDates,
  now: number,
): number | null {
  const list = (episodes.get(season) ?? []).toSorted((a, b) => a.episode - b.episode);
  if (list.length === 0 || list.some((ep, i) => ep.episode !== i + 1)) return null;
  // An episode whose name wasn't fetched may be a real one.
  const placeholder = (ep: (typeof list)[number]) =>
    ep.title !== undefined &&
    isPlaceholderEpisode({ episode: ep.episode, title: ep.title, airDate: ep.airDate });
  let end = list.length;
  while (end > 0 && placeholder(list[end - 1]!)) end--;
  if (end === list.length || end === 0) return null;
  const dated = list.flatMap((ep) => (ep.airDate ? [Date.parse(`${ep.airDate}T00:00:00Z`)] : []));
  const last = Math.max(...dated.filter((d) => !Number.isNaN(d)));
  if (!Number.isFinite(last)) return null;
  const finishedLongAgo = last <= now - FINISHED_SEASON_DAYS * DAY_MS;
  const laterSeasonAired = [...episodes].some(
    ([n, later]) =>
      n > season &&
      later.some((ep) => {
        const aired = ep.airDate ? Date.parse(`${ep.airDate}T00:00:00Z`) : Number.NaN;
        return aired > last && aired <= now;
      }),
  );
  return finishedLongAgo || laterSeasonAired ? end : null;
}

export interface PremiereDeps {
  tmdb: TmdbGateway;
  outbound: OutboundClient;
  signal?: AbortSignal;
  /** For the entry the series' holder has on the premiere's season (`seasonHolder`, #551). */
  db?: Db | Transaction<Database>;
}

/**
 * The episodes of a series' regular seasons (`tvId` is TMDB's number, without `tv:`), their names
 * included for telling placeholders apart (#464), one request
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
      (fetched[i] ?? []).map(({ episode, airDate, title }) => ({ episode, airDate, title })),
    ]),
  );
}

/**
 * Where `dates` place Douban entry `doubanId` on a series (`locateCatalogEntryPremiere`), checked
 * against Douban's own filing: Douban files a later season's subject under the IMDb ID of its
 * first episode, so when TMDB's first episode of the located season leads to another subject,
 * the premiere is marked `imdbConflict`. No IMDb ID, no subject for it, or a failed lookup leave
 * the premiere as it is. With `deps.db` and the entry's `titles`, it carries `seasonHolder` too.
 */
export async function findCatalogEntryPremiere(
  entry: {
    doubanId: string;
    dates: readonly string[];
    titles?: readonly (string | null | undefined)[];
  },
  series: { tvId: string; episodes: SeriesEpisodeAirDates; seasons?: readonly SeasonSnapshot[] },
  deps: PremiereDeps,
): Promise<CatalogEntryPremiere | null> {
  const found = locateCatalogEntryPremiere(entry.dates, series.episodes);
  if (!found) return null;
  const seasonHolder = await findSeasonHolder(entry, series, found, deps);
  const located = { ...found, ...(seasonHolder ? { seasonHolder } : {}) };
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
 * `CatalogEntryPremiere.seasonHolder` for a premiere on episode 1 of the season before or after
 * the one the entry's title names; null when unknown, or when the show's own numbers may be one off
 * TMDB's instead of the date being wrong. An entry named season N dated on k would then be one of a
 * run, each 「第s季」 dated on s + (k - N). So the holder's own dates must not land there, or else
 * those of the entry holding that season, and so on: 「持械入宋：第五季」 is dated on S4 and
 * 「第四季」 on S3, but 「第三季」 on no season at all, so the numbers are TMDB's. An entry without a
 * full date, or no entry on the next season of the run, leaves it open; so does a run back to
 * season 1, whose entry would be dated on none.
 */
async function findSeasonHolder(
  entry: { titles?: readonly (string | null | undefined)[] },
  series: { tvId: string; episodes: SeriesEpisodeAirDates; seasons?: readonly SeasonSnapshot[] },
  located: Omit<CatalogEntryPremiere, "imdbConflict">,
  { db, outbound }: PremiereDeps,
): Promise<CatalogEntryPremiere["seasonHolder"] | null> {
  const { seasons } = series;
  const named = entry.titles
    ?.map(titleSeasonNumber)
    .find((n) => n !== null && Math.abs(n - located.season) === 1);
  if (!db || !seasons || named == null || located.firstEpisode !== 1) return null;
  const shift = located.season - named;
  try {
    const held = await db
      .selectFrom("associations as a")
      .innerJoin("media as m", "m.id", "a.media_id")
      .select("m.id")
      .where("a.namespace", "=", "tmdb")
      .where("a.native_id", "=", `tv:${series.tvId}`)
      .where("a.is_external_id", "=", true)
      .where("a.status", "=", "confirmed")
      .where("m.merged_into_media_id", "is", null)
      .executeTakeFirst();
    const media = held ? await loadMediaMergeCandidateSnapshotInTx(db, held.id) : null;
    if (!media) return null;
    let first: NonNullable<CatalogEntryPremiere["seasonHolder"]> | null = null;
    for (let season = located.season; ; season += shift) {
      const holder = seasonHolderOf(media, "douban", season, seasons);
      if (!holder) return null;
      // Production's associations mostly have no stored title: Douban's own is asked for.
      const fetched = await fetchDoubanCollection(holder.nativeId, outbound);
      if (fetched.status !== "found") return null;
      const { title, originalTitle, premiereDates = [] } = fetched.info;
      if (!title || titleSeasonNumber(title) !== season || premiereDates.length === 0) return null;
      first ??= { doubanId: holder.nativeId, title, originalTitle: originalTitle ?? null };
      const dated = locateCatalogEntryPremiere(premiereDates, series.episodes)?.season;
      if (dated === season) return first;
      if (season + shift < 1) return null;
      if (dated !== season + shift) return first;
    }
  } catch {
    // Unknown: the title and the date stay in conflict.
    return null;
  }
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
        {
          doubanId,
          dates,
          titles:
            fetched.status === "found" ? [fetched.info.title, fetched.info.originalTitle] : [],
        },
        { tvId, episodes, seasons: structure.seasons },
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
