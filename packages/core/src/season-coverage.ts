import { isPlatformNamespace, type Namespace, type SegmentInput } from "@media-ref/client";
import type { CollectionInfo, FeatureEpisode } from "./adapters/types.ts";
import {
  broadcastInstallment,
  episodeHalf,
  episodeInstallment,
  hasVarietyExtraMarker,
  isImmersiveHeadline,
  isTrainingStory,
  isVarietyExtraCollection,
  isVarietyExtraEpisode,
  numberedPart,
  type EpisodeInstallment,
} from "./adapters/variety.ts";
import {
  parseSmallNumeral,
  titleSeasonNumber,
  titleSeasonSuffix,
} from "./duplicate-merge-policy.ts";
import type { CatalogEvidence, EvidenceGateConflict } from "./evidence-gate.ts";
import type { TmdbGateway } from "./tmdb.ts";

export type SeasonEpisode = NonNullable<
  Awaited<ReturnType<TmdbGateway["fetchSeasonEpisodes"]>>
>[number];
type CoverageScope = {
  season: number;
  count: number;
  prefixEnd: number | null;
  targetStart: number;
  targetEnd: number;
  /** Whole-season segments running from episode 1 with no end: the same claim in any numbering. */
  openEnded: boolean;
};

/** An undated finale counts as still to come only this long after the latest broadcast. */
const AIRING_RECENT_BROADCAST_DAYS = 30;

/**
 * The highest episode number aired before `now` while the season is still airing (an undated gap
 * before it still counts, so a collection must reach it); null when it has finished or the
 * catalog cannot tell. Airing needs evidence beyond missing dates: some episode has aired, the last
 * one has not, and either an episode is scheduled for today or later or the latest broadcast is
 * recent (a finished season whose finale merely lacks a date stays finished). 0 when the season
 * has not premiered: its first episode is dated today or later (undated stays unknown).
 */
export function lastAiredEpisode(episodes: readonly SeasonEpisode[], now: Date): number | null {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const today = day(now.getTime());
  const aired = episodes.filter((ep) => ep.airDate !== null && ep.airDate < today);
  const sorted = episodes.toSorted((a, b) => a.episode - b.episode);
  const last = sorted.at(-1);
  if (last && aired.length === 0) {
    const first = sorted[0]!;
    return first.airDate !== null && first.airDate >= today ? 0 : null;
  }
  if (!last || (last.airDate !== null && last.airDate < today)) return null;
  const scheduled = episodes.some((ep) => ep.airDate !== null && ep.airDate >= today);
  const recent =
    aired
      .map((ep) => ep.airDate!)
      .toSorted()
      .at(-1)! >= day(now.getTime() - AIRING_RECENT_BROADCAST_DAYS * 86_400_000);
  return scheduled || recent ? Math.max(...aired.map((ep) => ep.episode)) : null;
}

/** Split but contiguous linear segments describe the same prefix as a single segment. */
export function seasonCoverageScopes(
  catalog: CatalogEvidence,
  namespace: Namespace,
  segments: readonly SegmentInput[],
): CoverageScope[] {
  if (!segments.length || !isPlatformNamespace(namespace)) return [];
  const firstTargets = new Map<number, number>();
  for (const { season, targetEpisodeStart = 1 } of segments) {
    firstTargets.set(season, Math.min(firstTargets.get(season) ?? Infinity, targetEpisodeStart));
  }
  const scopes: CoverageScope[] = [];
  for (const { season, episodeCount: count } of catalog.seasons) {
    const own = segments
      .filter((s) => s.season === season)
      .toSorted((a, b) => (a.episodeStart ?? 1) - (b.episodeStart ?? 1));
    if (!own.length) continue;
    const targetStart = firstTargets.get(season)!;
    let targetEnd = Infinity;
    for (const start of firstTargets.values()) {
      if (start > targetStart) targetEnd = Math.min(targetEnd, start - 1);
    }
    if (own.some((s) => s.nonLinear)) {
      let end = 0;
      for (const s of own) {
        if ((s.episodeStart ?? 1) > end + 1) break;
        end = Math.max(end, s.episodeEnd ?? Infinity);
      }
      if (end === Infinity || (count > 0 && end >= count))
        scopes.push({
          season,
          count,
          prefixEnd: null,
          targetStart,
          targetEnd,
          openEnded: end === Infinity,
        });
      continue;
    }
    if (count <= 0) continue;
    let end = 0;
    for (const s of own) {
      if (
        s.episodeEnd == null ||
        (s.episodeStart ?? 1) !== end + 1 ||
        (s.targetEpisodeStart ?? 1) !== targetStart + end
      ) {
        end = 0;
        break;
      }
      end = s.episodeEnd;
    }
    if (end > 0 && end < count) {
      // A lone prefix starting at position 1 can be contradicted by the rest of the collection.
      if (firstTargets.size > 1 || targetStart > 1)
        targetEnd = Math.min(targetEnd, targetStart + end - 1);
      scopes.push({ season, count, prefixEnd: end, targetStart, targetEnd, openEnded: false });
    }
  }
  return scopes;
}

/**
 * The version a label opens with, before a colon, 第N期 or 收官: Mango TV's 「大神版：学园魅影（下）」,
 * 「大神版第1期：…」, 「大神版收官宴：…」 and 「Plus版：…」 (#469); null when it names none.
 */
function versionPrefix(label: string): string | null {
  return label.match(/^([^\s:：第]{1,6}?版)\s*(?=[:：]|第\s*\d|收官)/u)?.[1] ?? null;
}

/**
 * Whether the collection's title names `version`: 「密室大逃脱6 大神版」 lists its broadcasts as
 * 「大神版：…」, so that prefix says nothing about the episode, while its 「Plus版：…」 is another cut.
 */
function ownVersion(version: string, collectionTitle: string): boolean {
  return collectionTitle.normalize("NFKC").includes(version);
}

/**
 * A label without the collection title it opens with, NFKC-normalized, nor a version prefix the
 * collection's title names (「大神版：」 in 「密室大逃脱6 大神版」; #469). A version the title does not
 * name (「会员版：」, 「Plus版：」) stays: it is another cut, not the broadcast.
 */
function withoutCollectionTitle(label: string, collectionTitle: string): string {
  let text = label.normalize("NFKC").trim();
  const title = collectionTitle.normalize("NFKC").trim();
  if (title && text.startsWith(title)) text = text.slice(title.length).trim();
  const version = versionPrefix(text);
  return version && ownVersion(version, title)
    ? text
        .slice(version.length)
        .replace(/^\s*[:：]\s*/u, "")
        .trim()
    : text;
}

/**
 * The part (上 / 中 / 下) a label opens with: after 「第N期」 (TMDB's 「第10期 下：…」) or alone before a
 * colon, as variety collections label it without the installment (Youku's 「下：…」; #413). "" when
 * the label names none.
 */
function leadingPart(label: string, collectionTitle: string): string {
  const match = withoutCollectionTitle(label, collectionTitle).match(
    /^(?:第\s*\d+\s*[期集话話回]\s*(?:([上中下])|\(([上中下])\))|([上中下])\s*[:：])/u,
  );
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/** The number a label opens with, 第N期 / 第N集 …, once the collection's title is off; null for none. */
function leadingNumber(label: string, collectionTitle: string): number | null {
  const match = withoutCollectionTitle(label, collectionTitle).match(/^第\s*(\d+)\s*[期集话話回]/u);
  return match ? Number(match[1]) : null;
}

/**
 * An episode label's distinctive name, without the collection title, 「第N集」 or a leading part
 * (「第10期 下：」 and a bare 「下：」 alike, #413; `leadingPart` keeps the part apart); null when generic.
 */
export function subtitle(label: string, collectionTitle: string): string | null {
  let text = withoutCollectionTitle(label, collectionTitle);
  text = text
    .replace(
      /^(?:第\s*\d+\s*[期集话話回]\s*(?:[上中下]|\([上中下]\))?|(?:s\d+\s*)?e(?:p(?:isode)?)?\s*\d+|[上中下](?=\s*[:：]))\s*[:：\-\s]*/iu,
      "",
    )
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
  return text.length >= 4 &&
    !/^(?:\d+|\d{4}年\d{1,2}月\d{1,2}日?)$/u.test(text) &&
    !/^(?:part\d*|大结局|收官|seasonfinale|finale)$/u.test(text) &&
    !hasVarietyExtraMarker(text)
    ? text
    : null;
}

/** The most numbered parts, (一)(二)…, any installment before `number` was split into. */
function earlierParts(periods: ReadonlyMap<number, ReadonlySet<string>>, number: number): number {
  let most = 0;
  for (const [earlier, parts] of periods) {
    if (earlier >= number) continue;
    for (const part of parts) {
      for (const half of ["", "上", "中", "下"] as const) {
        most = Math.max(most, numberedPart(part, half) ?? 0);
      }
    }
  }
  return most;
}

/** A platform may still be adding an installment's parts this long after it aired. */
const PARTS_SETTLE_DAYS = 30;

/**
 * Whether the platform has done adding parts to the final installment, aired on `dates` (#391): every
 * part is dated, the latest at least PARTS_SETTLE_DAYS before the check and no earlier than the
 * catalog's latest dated regular episode (a catalog running later says the season is still airing).
 * Platforms split installments unevenly (奔跑吧 第8季 runs 第1期 to (四) and its finale 第12期 to (三)),
 * so only a final installment still being uploaded need run to as many parts as an earlier one.
 */
function partsSettled(
  dates: readonly (string | null | undefined)[],
  catalog: CatalogEvidence,
  catalogLatest: string | null,
): boolean {
  const checkedAt = catalog.checkedAt ? Date.parse(catalog.checkedAt) : NaN;
  if (Number.isNaN(checkedAt) || dates.length === 0 || dates.some((d) => !d)) return false;
  const latest = dates
    .map((d) => d!.slice(0, 10))
    .toSorted()
    .at(-1)!;
  return (
    Date.parse(latest) <= checkedAt - PARTS_SETTLE_DAYS * 86_400_000 &&
    (catalogLatest === null || latest >= catalogLatest.slice(0, 10))
  );
}

/** The calendar day before `date` (YYYY-MM-DD). */
function dayBefore(date: string): string {
  return new Date(Date.parse(date.slice(0, 10)) - 86_400_000).toISOString().slice(0, 10);
}

/** The latest air date among a season's regular (not extra) episodes; null when none is dated. */
function latestRegularAirDate(episodes: readonly SeasonEpisode[], season: number): string | null {
  return (
    episodes
      .filter((ep) => ep.airDate && (!ep.title || season === 0 || !hasVarietyExtraMarker(ep.title)))
      .map((ep) => ep.airDate!.slice(0, 10))
      .toSorted()
      .at(-1) ?? null
  );
}

/**
 * Whether the numbered parts of `half` ("" for the whole installment) run unbroken from (一) to
 * at least two and at least `atLeast`: a lone (一) says more parts follow, and a gap says one is
 * missing.
 */
function numberedPartsComplete(
  parts: ReadonlySet<string>,
  half: "" | "上" | "中" | "下",
  atLeast: number,
): boolean {
  const numbers = new Set<number>();
  for (const part of parts) {
    const number = numberedPart(part, half);
    if (number !== null) numbers.add(number);
  }
  return numbers.size >= Math.max(2, atLeast) && Math.max(...numbers) === numbers.size;
}

/**
 * Whether a platform installment's parts cover the catalog's `part` of it ("" for the whole
 * installment, 上 / 中 / 下, or finer such as 上二). The whole installment covers any part: an
 * unsplit entry, or numbered parts (一)(二)… complete (#315). A half is covered by itself or by its
 * own numbered parts complete (上(一)(二)); the whole by its 上 and 下 halves. A numbered part the
 * catalog lists itself ((三), 上二) is covered only by that part or an unsplit entry: the catalog
 * says how many parts there are, so parts inferred complete from the platform cannot stand in.
 */
function coversCatalogPart(parts: ReadonlySet<string>, part: string, atLeast: number): boolean {
  const isHalf = part === "上" || part === "中" || part === "下";
  if (part !== "" && !isHalf) return parts.has("") || parts.has(part);
  const half = (h: "上" | "中" | "下") => parts.has(h) || numberedPartsComplete(parts, h, atLeast);
  if (parts.has("") || numberedPartsComplete(parts, "", atLeast)) return true;
  if (part === "") return half("上") && half("下");
  return half(part as "上" | "中" | "下");
}

/** Separators between the stories one entry joins: B站's 「狗狗拯救韩丁纳宝宝/失踪的皮纳塔」 (#383). */
const STORY_SEPARATOR = /\s*[/／+＋&＆]\s*/u;

/**
 * A catalog title that is only 「第N集」, maybe with a half, the way TMDB names a variety installment
 * (爸爸去哪儿 S6's 「第9集下」 is Mango TV's 「第9期（下）」; #385). Read so only against a collection
 * labelled 第N期, where 集 and 期 count the same broadcasts.
 */
const CATALOG_INSTALLMENT_PATTERN =
  /^第\s*(\d+)\s*集\s*(?:([上中下])|[（(]\s*([上中下])\s*[)）])?$/u;

function catalogInstallment(title: string, platformLabelled: boolean) {
  const broadcast = broadcastInstallment(title);
  if (broadcast || !platformLabelled) return broadcast;
  const match = title.normalize("NFKC").trim().match(CATALOG_INSTALLMENT_PATTERN);
  const number = Number(match?.[1]);
  return match && Number.isSafeInteger(number) && number > 0
    ? { number, part: match[2] ?? match[3] ?? "" }
    : null;
}

/**
 * A catalog title naming its installment as a chapter, in Chinese numerals or before a name, the
 * way TMDB names 妻子的浪漫旅行 S8: 「第一章：家庭日」 … 「第十二章（下）：爱的存档」 against Mango TV's
 * 「第12期下：…」 (#442). Read so only against a collection labelled 第N期, and only where the dates
 * agree (`looseCatalogInstallments`).
 */
const LOOSE_CATALOG_INSTALLMENT_PATTERN =
  /^第\s*([0-9一二三四五六七八九十]{1,3})\s*[章期集]\s*(?:([上中下])|[（(]\s*([上中下])\s*[)）])?\s*(?=$|[:：\s])/u;

/** How far a platform's entry may air from the catalog's date for the same broadcast. */
const SAME_BROADCAST_DAYS = 7;

/**
 * The installments of catalog episodes titled 第N章 / 第N期 / 第N集 with Chinese numerals or a name
 * after them (LOOSE_CATALOG_INSTALLMENT_PATTERN), which `catalogInstallment` leaves unread (#442).
 * Every such episode must be dated and air within days of a platform entry of the installment it
 * names, so a catalog numbering halves (第1集 … 第24集 against 第1期上 … 第12期下) or another season's
 * collection does not line up by number alone. Empty when any one does not: the titles then decide
 * as before.
 */
function looseCatalogInstallments(
  regular: readonly SeasonEpisode[],
  periodDates: ReadonlyMap<number, readonly (string | null | undefined)[]>,
): Map<number, { number: number; part: string }> {
  const read = new Map<number, { number: number; part: string }>();
  for (const { episode, title, airDate } of regular) {
    if (!title || catalogInstallment(title, true)) continue;
    const match = title.normalize("NFKC").trim().match(LOOSE_CATALOG_INSTALLMENT_PATTERN);
    if (!match) continue;
    const number = parseSmallNumeral(match[1]!);
    if (!number) return new Map();
    const at = airDate ? Date.parse(airDate.slice(0, 10)) : NaN;
    const near = (periodDates.get(number) ?? []).some(
      (date) =>
        !!date && Math.abs(Date.parse(date.slice(0, 10)) - at) <= SAME_BROADCAST_DAYS * 86_400_000,
    );
    if (Number.isNaN(at) || !near) return new Map();
    read.set(episode, { number, part: match[2] ?? match[3] ?? "" });
  }
  return read;
}

/** Characters that tell apart stories otherwise named alike: 上篇 / 下篇, 前篇 / 后篇, (1) / (2). */
const STORY_DISTINGUISHER = /[上中下前后\p{N}一二三四五六七八九十百零〇两]/u;

/**
 * Whether two story names differ in at most one character, as 韩丁纳 / 韩丁那 do (#383). A character
 * that tells stories apart (上 / 下, 前 / 后, a number) is never a typo: 「狗狗拯救恐龙上篇」 is not
 * 「狗狗拯救恐龙下篇」.
 */
function nearlySameStory(a: string, b: string): boolean {
  if (a === b) return true;
  const x = Array.from(a);
  const y = Array.from(b);
  if (x.length !== y.length || x.length < 6) return false;
  const differing = x.flatMap((c, i) => (c === y[i] ? [] : [c, y[i]!]));
  return differing.length <= 2 && !differing.some((c) => STORY_DISTINGUISHER.test(c));
}

/**
 * A catalog title joining both halves of one installment, the way TMDB names 这！就是灌篮 S4:
 * 「第10期：上：朱松玮来袭 最后的战役；第10期：下：曹芳的嘴 米兰的拼与追梦的心」 (#592). Both halves
 * name the same installment, 上 first. Matched after NFKC, which makes ： and ； ASCII.
 */
const JOINED_HALVES_PATTERN =
  /^第\s*(\d+)\s*期\s*:?\s*(上\s*:[^;]+);\s*第\s*\1\s*期\s*:?\s*(下\s*:[^;]+)$/u;

/**
 * Whether every catalog episode joins both halves of the installment of its own number
 * (JOINED_HALVES_PATTERN) and the collection lists them all, the finale included, as two entries
 * (#592): Youku lists 「上：朱松玮来袭 最后的战役」 and 「下：曹芳的嘴 米兰的拼与追梦的心」, among
 * extras. Each pair must be next to each other, 上 then 下, in the catalog's order, both named as the
 * catalog names them (punctuation aside, no typo allowed), each half's name one of its own. An entry
 * whose labels name another part or another installment is not that half, nor is an extra, a clip or
 * preview, or an entry of unknown length or under STUB_MIN_BROADCAST_SECONDS.
 */
function joinedHalvesReachFinale(
  regular: readonly SeasonEpisode[],
  entries: readonly FeatureEpisode[],
  collectionTitle: string,
): boolean {
  if (regular.length < 2 || isVarietyExtraCollection(collectionTitle)) return false;
  const ordered = entries.toSorted((a, b) => a.index - b.index);
  const isHalf = (
    entry: FeatureEpisode | undefined,
    number: number,
    half: "上" | "下",
    name: string,
  ) => {
    if (!entry || isVarietyExtraEpisode(entry)) return false;
    const labels = [entry.title, entry.longTitle].filter((label): label is string => !!label);
    // A clip or preview may carry the half's own name: it is not the broadcast.
    if (
      (entry.durationSeconds ?? 0) < STUB_MIN_BROADCAST_SECONDS ||
      labels.some((label) =>
        PREVIEW_CLIP_PATTERN.test(withoutCollectionTitle(label, collectionTitle)),
      )
    )
      return false;
    return (
      labels.every((label) => {
        const part = leadingPart(label, collectionTitle);
        const installment = leadingNumber(label, collectionTitle);
        return (part === "" || part === half) && (installment ?? number) === number;
      }) &&
      labels.some(
        (label) =>
          leadingPart(label, collectionTitle) === half && subtitle(label, collectionTitle) === name,
      )
    );
  };
  const names = new Set<string>();
  let from = 0;
  for (const { episode, title } of regular) {
    const match = title?.normalize("NFKC").trim().match(JOINED_HALVES_PATTERN);
    if (!match || Number(match[1]) !== episode) return false;
    const upper = subtitle(match[2]!, collectionTitle);
    const lower = subtitle(match[3]!, collectionTitle);
    if (!upper || !lower) return false;
    names.add(`上${upper}`).add(`下${lower}`);
    const at = ordered.findIndex(
      (entry, i) =>
        i >= from &&
        ordered[i + 1]?.index === entry.index + 1 &&
        isHalf(entry, episode, "上", upper) &&
        isHalf(ordered[i + 1], episode, "下", lower),
    );
    if (at < 0) return false;
    from = at + 2;
  }
  return names.size === 2 * regular.length;
}

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null;
};

/** A platform entry two catalog stories long runs this many times one story's runtime. */
const TWO_STORY_RUNTIME_RATIO = [1.6, 2.4] as const;

const HAN = /\p{Script=Han}/u;

/** Whether most of the names are written in Han characters; null when there are none. */
function mostlyHan(han: readonly boolean[]): boolean | null {
  return han.length ? han.filter(Boolean).length * 2 > han.length : null;
}

/**
 * Whether the catalog names no story the platform could label (#383): it lists only placeholders
 * (第 N 集, Episode N), or names its stories in another script than the platform's labels, as
 * TMDB's English-only Puppy Dog Pals against Bilibili's Chinese entries. A catalog and platform
 * naming stories in the same script, or a platform naming none, leave the titles to decide.
 */
function storiesUnnamedForPlatform(
  catalogNames: readonly string[],
  entryNames: readonly (readonly string[])[],
): boolean {
  const catalogHan = mostlyHan(catalogNames.map((name) => HAN.test(name)));
  if (catalogHan === null) return true;
  // Any label in the catalog's own script (an English title beside a Chinese longTitle) can be
  // compared: titles, not counts, must then find the finale.
  const sameScript = (name: string) =>
    catalogHan ? HAN.test(name) : !HAN.test(name) && /\p{L}/u.test(name);
  if (entryNames.some((names) => names.some(sameScript))) return false;
  const platformHan = mostlyHan(
    entryNames.flatMap((names) => (names.length ? [names.some((name) => HAN.test(name))] : [])),
  );
  return platformHan !== null && platformHan !== catalogHan;
}

/**
 * Whether a collection that airs two catalog stories per entry reaches the finale (#383): TMDB
 * counts each 11-minute story of PAW Patrol as an episode, platforms list the 22-minute broadcast,
 * labelled with the first story only (iQIYI, Youku) or with no name the catalog lists (the catalog
 * has no names in the platform's language). The catalog must be complete and longer than the
 * collection but no more than two stories per entry and one over (a double-length special is one
 * episode in both); its last two episodes one broadcast, aired the same day; and where both list
 * lengths, an entry about twice a story long. Then an entry naming either of the last two stories
 * reaches the finale. Only a catalog naming no story in the platform's script (placeholders, or
 * English stories against Chinese labels) may go without one: it needs both lengths and exactly
 * two stories per entry (one less for a special), so a collection one entry short fails, and a
 * last entry of known length running the stories the earlier ones leave.
 * An entry naming only the penultimate story must itself run about two stories where both lengths
 * are known: a closing entry of that story alone leaves the finale out. A name one character off
 * counts only when it is no nearer another catalog story, and an entry naming another story with
 * the penultimate (「E4/E5」) holds those two, not the finale.
 */
function twoStoryFinale(
  regular: readonly SeasonEpisode[],
  entries: readonly FeatureEpisode[],
  storyNames: (entry: FeatureEpisode) => readonly string[],
  collectionTitle: string,
  storyParts: (entry: FeatureEpisode, name: string) => ReadonlySet<string>,
): boolean {
  const finale = regular.at(-1);
  const penultimate = regular.at(-2);
  const n = entries.length;
  const count = regular.length;
  if (!finale || !penultimate || n < 2 || count <= n || count > 2 * n + 1) return false;
  const story = median(regular.flatMap((ep) => (ep.runtimeMinutes ? [ep.runtimeMinutes] : [])));
  const entry = median(entries.flatMap((ep) => (ep.durationSeconds ? [ep.durationSeconds] : [])));
  const ratio = story && entry ? entry / 60 / story : null;
  if (ratio !== null && (ratio < TWO_STORY_RUNTIME_RATIO[0] || ratio > TWO_STORY_RUNTIME_RATIO[1]))
    return false;
  const day = (ep: SeasonEpisode) => ep.airDate?.slice(0, 10) ?? null;
  const pairDated = day(penultimate) !== null && day(finale) !== null;
  if (pairDated ? day(penultimate) !== day(finale) : ratio === null) return false;
  const storyTitles = regular.map((ep) => subtitle(ep.title ?? "", collectionTitle));
  const ownName = (i: number) => {
    const name = storyTitles.at(i);
    return name && storyTitles.filter((other) => other === name).length === 1 ? name : null;
  };
  // A label one character off one closing story names it only when no other catalog story is as
  // near: 「…上篇」 against a finale 「…下篇」 is the other story, not a typo.
  const catalogNames = storyTitles.filter((name): name is string => name !== null);
  const isNamed = (label: string, name: string) =>
    label === name ||
    (nearlySameStory(name, label) &&
      !catalogNames.some((other) => other !== name && nearlySameStory(other, label)));
  // Lengths where both are known: an entry naming the penultimate story alone must run two.
  // Against the closing pair's own lengths where the catalog lists both: a double-length E5 alone
  // is no E5 + E6.
  const closingPair =
    penultimate.runtimeMinutes && finale.runtimeMinutes
      ? (penultimate.runtimeMinutes + finale.runtimeMinutes) / 2
      : story;
  const twoStoriesLong = (ep: FeatureEpisode) => {
    if (!closingPair || !ep.durationSeconds) return true;
    const own = ep.durationSeconds / 60 / closingPair;
    return own >= TWO_STORY_RUNTIME_RATIO[0] && own <= TWO_STORY_RUNTIME_RATIO[1];
  };
  const penultimateName = ownName(-2);
  const finaleName = ownName(-1);
  // Where both name a part, it must be the same one: 「上：X」 is not 「第2期 下：X」 (#413). A label
  // naming no part may stand for either part: `ownName` already drops a name several catalog
  // episodes share (「上：X」 and 「下：X」), so 「X」 never verifies one of them.
  const naming = (name: string | null, ep: FeatureEpisode, catalogPart: string) =>
    name !== null &&
    storyNames(ep).some((label) => {
      if (!isNamed(label, name)) return false;
      const parts = storyParts(ep, label);
      return catalogPart === "" || parts.has("") || parts.has(catalogPart);
    });
  const finalePart = leadingPart(finale.title ?? "", collectionTitle);
  const penultimatePart = leadingPart(penultimate.title ?? "", collectionTitle);
  // An entry that also names another story (「E4/E5」) holds that one with the penultimate, not
  // the finale: its length says nothing more.
  const namesOther = (ep: FeatureEpisode) =>
    catalogNames.some(
      (name) =>
        name !== penultimateName &&
        name !== finaleName &&
        storyNames(ep).some((label) => isNamed(label, name)),
    );
  if (
    entries.some(
      (ep) =>
        naming(finaleName, ep, finalePart) ||
        (naming(penultimateName, ep, penultimatePart) && twoStoriesLong(ep) && !namesOther(ep)),
    )
  )
    return true;
  // Titles the platform could not use: the counts and lengths alone.
  return (
    storiesUnnamedForPlatform(catalogNames, entries.map(storyNames)) &&
    ratio !== null &&
    (count === 2 * n || count === 2 * n - 1) &&
    closingRunsRemainingStories(entries, regular, story!)
  );
}

/** How far a story's length may stray from the season's for counts alone to place stories. */
const UNIFORM_STORY = 0.2;

/**
 * Whether the platform's last entry runs every catalog story its earlier entries leave (#383),
 * for a collection matched by counts and lengths alone. Counts place stories only where every
 * catalog story runs alike and every earlier entry runs two of them; the last must then run the
 * one or two left: 24 / 24 / 12 minutes over six 12-minute stories leave E6 out, and 1 / 24 / 24
 * over five may be a preview, E1–E2 and E3–E4. A last entry of unknown length proves nothing.
 */
function closingRunsRemainingStories(
  entries: readonly FeatureEpisode[],
  catalog: readonly SeasonEpisode[],
  story: number,
): boolean {
  const count = catalog.length;
  const ordered = entries.toSorted((a, b) => a.index - b.index);
  const closing = ordered.at(-1);
  if (!closing?.durationSeconds) return false;
  // Counts say which stories an entry holds only where every story runs alike: a double-length
  // episode (24 / 12 / … minutes) could stand in for two, so such a season takes titles.
  if (
    catalog.some(
      (ep) => !ep.runtimeMinutes || Math.abs(ep.runtimeMinutes - story) > story * UNIFORM_STORY,
    )
  )
    return false;
  const runs = (ep: FeatureEpisode, k: number) => {
    const own = (ep.durationSeconds ?? 0) / 60 / story;
    return (
      own >= (k * TWO_STORY_RUNTIME_RATIO[0]) / 2 && own <= (k * TWO_STORY_RUNTIME_RATIO[1]) / 2
    );
  };
  // Every earlier entry must itself run two stories: a preview, a single story or an unlisted
  // length leaves counts unable to say which stories the collection holds.
  if (!ordered.slice(0, -1).every((ep) => runs(ep, 2))) return false;
  const remaining = count - 2 * (ordered.length - 1);
  return (remaining === 1 || remaining === 2) && runs(closing, remaining);
}

/**
 * Whether a collection that airs three or more catalog stories per entry reaches the finale (#443):
 * TMDB counts each 7-minute short of 加菲猫和他的朋友们 S3 as an episode (54), Youku lists the
 * 23-minute broadcast of three (18), labelled with its first short only. Counts say how many
 * stories each entry holds: k = catalog count / entries, at least three, and within one of k per
 * entry overall; every catalog story listed with a runtime, all alike. Entry i then holds stories
 * k(i−1)+1 to ki, the last entry the ones left, and each must run its own stories' summed runtime
 * to within less than half the shortest of them, so no length fits a story more or fewer. Names
 * must anchor the placement: a label naming a catalog story must name its entry's first one (any
 * of the last entry's), the last entry must name one of its own, and at least one earlier entry
 * its first. A catalog naming no story in the platform's script proves nothing here; nor does a
 * collection one entry short, of single stories, or whose last entry names a story from before
 * its own.
 *
 * Counts and lengths stand in for the names only where `countsSuffice` (the season finished a year
 * or more before the check and the collection's title names it) and the platform names no story the
 * catalog's names can anchor (#470): Q版猫和老鼠 S2's entries are 「第NN话」 on Tencent, untitled on
 * Bilibili, and iQIYI's names translate the shorts otherwise (「杰瑞·胡德和他的快乐团伙」 for TMDB's
 * 「杰瑞汉和他的欢乐鼠辈们」). The catalog must then hold exactly k stories an entry and name most of them,
 * the platform's names, if any, in the catalog's script, none naming a story outside its own entry's
 * first (or, on the last, before its own): a platform naming its stories only in another script,
 * as Youku's Chinese 加菲猫 against an English-only catalog, could not be checked, so it still proves
 * nothing (#449).
 */
function storiesPerEntryFinale(
  regular: readonly SeasonEpisode[],
  entries: readonly FeatureEpisode[],
  storyNames: (entry: FeatureEpisode) => readonly string[],
  positions: (name: string) => readonly number[],
  catalogNames: readonly (string | null)[],
  countsSuffice: boolean,
): boolean {
  const n = entries.length;
  const count = regular.length;
  if (n < 2) return false;
  const k = Math.round(count / n);
  if (k < 3 || Math.abs(count - k * n) > 1) return false;
  const story = median(regular.flatMap((ep) => (ep.runtimeMinutes ? [ep.runtimeMinutes] : [])));
  if (
    !story ||
    regular.some(
      (ep) => !ep.runtimeMinutes || Math.abs(ep.runtimeMinutes - story) > story * UNIFORM_STORY,
    )
  )
    return false;
  const ordered = entries.toSorted((a, b) => a.index - b.index);
  // Each entry against the stories it holds, not k times the season's typical story: 32 minutes
  // fits E6–E9 at 8 minutes each but leaves out a 7-minute E10.
  const runsOwnStories = (ep: FeatureEpisode, i: number) => {
    const group = regular.slice(k * i, i === n - 1 ? count : k * (i + 1));
    const minutes = group.map((s) => s.runtimeMinutes!);
    const total = minutes.reduce((sum, m) => sum + m, 0);
    return (
      group.length > 0 &&
      !!ep.durationSeconds &&
      Math.abs(ep.durationSeconds / 60 - total) < Math.min(...minutes) / 2
    );
  };
  if (!ordered.every(runsOwnStories)) return false;
  let alignedEarlier = 0;
  let closingNamed = false;
  for (const [i, ep] of ordered.entries()) {
    const first = k * i;
    const last = i === n - 1;
    for (const name of storyNames(ep)) {
      const at = positions(name);
      if (at.length === 0) continue;
      if (last) {
        if (at.some((p) => p < first)) return false;
        closingNamed = true;
      } else if (at.includes(first)) alignedEarlier++;
      else return false;
    }
  }
  if (closingNamed && alignedEarlier > 0) return true;
  // Counts and lengths alone (#470): exactly k stories an entry, most catalog stories named (a name
  // under four characters, 「怯场」, reads as none), and no platform name in a script the catalog's
  // names could not have anchored.
  const named = catalogNames.filter((name): name is string => name !== null);
  return (
    countsSuffice &&
    count === k * n &&
    named.length * 2 > count &&
    !storiesUnnamedForPlatform(named, ordered.map(storyNames))
  );
}

/** Whether no two entries bear the same story name: a repeated one fills another's place. */
function namedApart(
  entries: readonly FeatureEpisode[],
  storyNames: (entry: FeatureEpisode) => readonly string[],
): boolean {
  const names = entries.flatMap((entry) => [...new Set(storyNames(entry))]);
  return new Set(names).size === names.length;
}

/** A season whose last dated broadcast is this old has finished: nothing more is coming. */
const FINISHED_SEASON_DAYS = 365;

/** Whether the season's finale aired at least FINISHED_SEASON_DAYS before the check. */
function finishedLongAgo(finale: SeasonEpisode | undefined, catalog: CatalogEvidence): boolean {
  const checkedAt = catalog.checkedAt ? Date.parse(catalog.checkedAt) : NaN;
  const aired = finale?.airDate ? Date.parse(finale.airDate.slice(0, 10)) : NaN;
  return (
    !Number.isNaN(checkedAt) &&
    !Number.isNaN(aired) &&
    aired <= checkedAt - FINISHED_SEASON_DAYS * 86_400_000
  );
}

/** A platform entry one catalog episode long runs this many times its runtime. */
const ONE_EPISODE_RUNTIME_RATIO = [0.8, 1.25] as const;

/** The fewest of a split episode's halves' share of one catalog episode: no clip or trailer. */
const MIN_HALF_RUNTIME_SHARE = 0.25;

/** How many entries past the catalog's count a collection counted alone may hold (#412). */
const countedExtraEntries = (count: number) => Math.max(2, Math.floor(count / 4));

/** The story a half's stem names, without the 第N集 numbering the halves. */
const halfStory = (stem: string) => stem.replace(/^.*\d+[集期话話回]/u, "");

/**
 * The broadcasts of a collection that splits every episode into halves, each 上 followed by its
 * 下 (iQIYI's 「托马斯和他的朋友们 第21季 第11集 混淆的车厢 上」, 「… 第12集 混淆的车厢 下」; #412), as
 * pairs of halves; null when any entry is no such half, or a pair's names differ once the 第N集
 * numbering the halves is taken off.
 */
function halfPairs(
  entries: readonly FeatureEpisode[],
): (readonly [FeatureEpisode, FeatureEpisode])[] | null {
  if (entries.length === 0 || entries.length % 2 !== 0) return null;
  const pairs: (readonly [FeatureEpisode, FeatureEpisode])[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const first = episodeHalf(entries[i]!);
    const second = episodeHalf(entries[i + 1]!);
    if (first?.half !== "上" || second?.half !== "下") return null;
    const name = halfStory(first.stem);
    if (!name || name !== halfStory(second.stem)) return null;
    pairs.push([entries[i]!, entries[i + 1]!]);
  }
  return pairs;
}

/** A season or part number in a name: 第一季, 第1部, Season 1, Series 1, S01, 1st season. */
const SEASON_MARK_PATTERN =
  /第\s*([0-9一二三四五六七八九十]{1,3})\s*(?:季|部(?!分))|\b(?:season|series)\s*(\d{1,2})\b|\bS(\d{1,2})\b|\b(\d{1,2})(?:st|nd|rd|th)\s+(?:season|series)\b/giu;

/**
 * What is left of a name, its marks taken off, that still speaks of seasons or parts: 第1-3季, 全三季,
 * 3季, 上半季, 最终季, Season Two, Final Season, a range, 「… 上」 set apart at the end. A word of the title
 * itself (「四季小火车」, 「The Four Seasons」, 「掌上」) is no such mark.
 */
const UNREAD_SEASON_PATTERN = new RegExp(
  [
    "第[^季]{1,8}季",
    "[\\d全上中下前后半终本新首末尾]\\s*季",
    "全[一二三四五六七八九十两]+季",
    "[一二三四五六七八九十]\\s*[-~–—至到、&+]\\s*[一二三四五六七八九十]+\\s*季",
    "\\b(?:seasons?|series)\\s+(?:\\d|(?:one|two|three|four|five|six|seven|eight|nine|ten|[ivx]+)\\b)",
    "\\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final|last|new)\\s+(?:season|series)\\b",
    "\\d\\s*[-~–—至到、&+]\\s*\\d",
    "(?:^|[^\\p{L}])[上中下]$",
  ].join("|"),
  "iu",
);

/** Every season a name speaks of, and the name without them; null when one cannot be read. */
function seasonMarks(raw: string): { base: string; seasons: Set<number> } | null {
  const name = raw.normalize("NFKC").trim();
  const seasons = new Set<number>();
  let unread = false;
  const base = name.replace(SEASON_MARK_PATTERN, (_, cn?: string, ...rest: unknown[]) => {
    const digits = rest.slice(0, 3).find((group) => typeof group === "string") as string;
    const number = cn ? parseSmallNumeral(cn) : Number(digits);
    if (number) seasons.add(number);
    else unread = true;
    return " ";
  });
  // A range (第1-3季, Season 1-2) leaves 季 or its other end behind.
  if (unread || UNREAD_SEASON_PATTERN.test(base.trim()) || /[-~–—至到、&+]\s*\d+\s*$/u.test(base))
    return null;
  // A bare trailing number or roman numeral (「恰恰特快车2」, 「Ⅱ」) may name a season too.
  const bare = titleSeasonSuffix(raw.trim())?.season;
  if (bare) seasons.add(bare);
  return { base: base.trim(), seasons };
}

/**
 * Whether a name speaks of no season or part but this one, however it writes them (第二部, Series 2, S2,
 * a bare trailing 2), and of no part of a season or extra cut; false when it cannot be read.
 */
function namesNoOtherSeason(name: string, season: number): boolean {
  const marks = seasonMarks(name);
  return (
    marks !== null &&
    [...marks.seasons].every((named) => named === season) &&
    !namesNoWholeSeason(marks.base)
  );
}

/**
 * Whether the collection's aliases alone name this season (#624): Youku titles 恰恰特快车 S1 with the
 * bare 「恰恰特快车」 and aliases it 「恰恰特快车 第一季」 and 「Chuggington Series 1」. At least one alias must be
 * the collection's own title with this season explicitly (第N季, Season N) and nothing else, and
 * no title or alias may speak of another (`namesNoOtherSeason`). The collection's year, where both are
 * known, must be the season's.
 */
function aliasesNameSeason(info: CollectionInfo, season: number, airYear: number | null): boolean {
  if (info.year && airYear !== null && info.year !== airYear) return false;
  const names = [info.title, info.originalTitle, ...(info.aliases ?? [])].filter(
    (name): name is string => !!name?.trim(),
  );
  return (
    names.every((name) => namesNoOtherSeason(name, season)) &&
    (info.aliases ?? []).some(
      (alias) =>
        titleSeasonNumber(alias) === season &&
        bareName(seasonMarks(alias)?.base ?? "") === bareName(info.title),
    )
  );
}

/** An extra by its label, unless it may be a story named after training (`isTrainingStory`). */
const isExtraButStory = (entry: FeatureEpisode) =>
  isVarietyExtraEpisode(entry) && !isTrainingStory(entry);

/**
 * Whether a collection reaches the finale of a season, one story per catalog episode, whose
 * stories the catalog names only in another script than the platform's labels (#412): TMDB lists
 * 托马斯和他的朋友们 S21 in English only, Youku and iQIYI in Chinese, so no title can find the finale.
 * Counts and lengths stand in only where the collection's title names this season (第21季,
 * 第二十一季), or, the title naming none, its aliases do (`aliasesNameSeason`, #624), the counts are
 * exactly equal and the entries are the whole list, no two named alike; and neither a title naming
 * it nor an alias beside it names another season. Every catalog episode must be named and list a
 * runtime, all alike, and the collection hold at least as many entries as the catalog has episodes
 * (and at most a few more), at least that many each about one episode long; or every entry is half
 * of one, 上 then 下 of the same story, at least as many pairs as the catalog has episodes each
 * running about one together. A collection one entry short, of another season, or of entries
 * running two episodes is no proof.
 */
function countedFinale(
  regular: readonly SeasonEpisode[],
  entries: readonly FeatureEpisode[],
  storyNames: (entry: FeatureEpisode) => readonly string[],
  info: CollectionInfo,
  season: number,
  airYear: number | null,
): boolean {
  const count = regular.length;
  if (count < 2 || isVarietyExtraCollection(info.title)) return false;
  const titled = titleSeasonNumber(info.title);
  if (
    titled === null
      ? !aliasesNameSeason(info, season, airYear) ||
        wholeListing(info, isExtraButStory)?.length !== entries.length ||
        info.featureEpisodeCount !== entries.length ||
        !namedApart(entries, storyNames)
      : titled !== season ||
        !namesNoOtherSeason(info.title, season) ||
        (info.aliases ?? []).some((alias) => (titleSeasonNumber(alias) ?? season) !== season)
  )
    return false;
  const catalogNames = regular.map((ep) => subtitle(ep.title ?? "", info.title));
  if (catalogNames.some((name) => name === null)) return false;
  if (!storiesUnnamedForPlatform(catalogNames as string[], entries.map(storyNames))) return false;
  const story = median(regular.flatMap((ep) => (ep.runtimeMinutes ? [ep.runtimeMinutes] : [])));
  if (
    !story ||
    regular.some(
      (ep) => !ep.runtimeMinutes || Math.abs(ep.runtimeMinutes - story) > story * UNIFORM_STORY,
    )
  )
    return false;
  const oneEpisode = (seconds: number) =>
    seconds / 60 / story >= ONE_EPISODE_RUNTIME_RATIO[0] &&
    seconds / 60 / story <= ONE_EPISODE_RUNTIME_RATIO[1];
  const enough = (n: number, long: number) =>
    n >= count && n <= count + (titled === null ? 0 : countedExtraEntries(count)) && long >= count;
  if (enough(entries.length, entries.filter((ep) => oneEpisode(ep.durationSeconds ?? 0)).length))
    return true;
  const pairs = halfPairs(entries);
  return (
    pairs !== null &&
    pairs.every((pair) =>
      pair.every((ep) => (ep.durationSeconds ?? 0) / 60 / story >= MIN_HALF_RUNTIME_SHARE),
    ) &&
    enough(
      pairs.length,
      pairs.filter(([a, b]) => oneEpisode(a.durationSeconds! + b.durationSeconds!)).length,
    )
  );
}

/** A label of a trailer or a clip rather than an episode, whatever its length. */
const TRAILER_OR_CLIP_PATTERN = /预告|花絮|片段|集锦|幕后|\b(?:trailer|teaser|preview)\b/iu;

/**
 * The collection's entries in order when they are all of its list and all episodes: numbered 1..n
 * without a gap, none an extra, a trailer or a clip; null otherwise.
 */
function wholeListing(
  info: CollectionInfo,
  isExtra: (entry: FeatureEpisode) => boolean = isVarietyExtraEpisode,
): FeatureEpisode[] | null {
  const ordered = info.featureEpisodes.toSorted((a, b) => a.index - b.index);
  return ordered.length > 0 &&
    ordered.every(
      (ep, i) =>
        ep.index === i + 1 &&
        !isExtra(ep) &&
        ![ep.title, ep.longTitle].some((label) => label && TRAILER_OR_CLIP_PATTERN.test(label)),
    )
    ? ordered
    : null;
}

/** Whether an entry labelled 上 is not followed by its 下, or one labelled 下 has no 上 before it. */
function hasLoneHalf(entries: readonly FeatureEpisode[]): boolean {
  const halves = entries.map(episodeHalf);
  const paired = (first: (typeof halves)[number] | undefined, second: typeof first) =>
    first?.half === "上" &&
    second?.half === "下" &&
    halfStory(first.stem) === halfStory(second.stem);
  return halves.some(
    (half, i) =>
      (half?.half === "上" && !paired(half, halves[i + 1])) ||
      (half?.half === "下" && !paired(halves[i - 1], half)),
  );
}

/** A name's letters and digits alone, to tell whether two are written the same. */
const bareName = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");

/**
 * Whether a collection titled with this season splits every catalog episode into an 上 and a 下 of
 * the same name (#522): TMDB names 万物机甲英雄 S1's 13 episodes in Chinese, Youku lists 26 entries,
 * 「失控的机器人（上）」 to 「传奇苏摩来（下）」. Titles decide: the pairs must be the whole list, one for
 * each catalog episode in order, named exactly as it, no two episodes named alike; and lengths
 * must hold, each half no clip and the two together about the episode's runtime. A finale with its
 * 上 alone, a missing or renamed pair, or a half of unknown length is no proof.
 */
function splitTitlesFinale(
  regular: readonly SeasonEpisode[],
  info: CollectionInfo,
  season: number,
): boolean {
  if (
    regular.length < 2 ||
    isVarietyExtraCollection(info.title) ||
    titleSeasonNumber(info.title) !== season
  )
    return false;
  const pairs = halfPairs(wholeListing(info) ?? []);
  if (pairs?.length !== regular.length) return false;
  const names = regular.map((ep) => bareName(withoutCollectionTitle(ep.title ?? "", info.title)));
  if (new Set(names).size !== names.length || names.some((name) => !/\p{L}/u.test(name)))
    return false;
  return pairs.every((pair, i) => {
    const runtime = regular[i]!.runtimeMinutes;
    if (!runtime || bareName(halfStory(episodeHalf(pair[0])!.stem)) !== names[i]) return false;
    const shares = pair.map((ep) => (ep.durationSeconds ?? 0) / 60 / runtime);
    const whole = shares[0]! + shares[1]!;
    return (
      shares.every((share) => share >= MIN_HALF_RUNTIME_SHARE) &&
      whole >= ONE_EPISODE_RUNTIME_RATIO[0] &&
      whole <= ONE_EPISODE_RUNTIME_RATIO[1]
    );
  });
}

/** The longest special counted as several stories (#521): PJ Masks S5's 47 minutes are four of 12. */
const MAX_SPECIAL_STORIES = 4;

/** The largest share of a season's episodes that may be such specials for counts to place the rest. */
const MAX_SPECIAL_SHARE = 0.1;

/** How far the collection's summed runtime may stray from the season's for counts to stand in. */
const WHOLE_SEASON_RUNTIME_SHARE = 0.1;

/** A label that is only the entry's number: Tencent's 「01」, 「第01话」. */
const ENTRY_NUMBER_PATTERN = /^(?:第\s*)?(\d{1,4})\s*[集话話回]?$/u;

/**
 * Whether a collection holds every story of a season whose catalog counts a few specials, several
 * stories long, as one episode each (#521). TMDB lists PJ Masks S5 as 48 stories of 12 minutes and
 * one of 47, platforms the 52 stories; Shimmer and Shine S2 as 36 of 11 minutes and two of 22,
 * platforms the 20 broadcasts of two stories. Each special counts as the whole number of stories
 * it runs, and the entries must hold exactly the season's total, all one story each or all two (a
 * special then filling entries of its own). Counts and lengths alone decide, so everything about
 * them must be known and agree:
 * - the caller requires a season long finished; the collection's title must name it;
 * - every catalog runtime is listed and within UNIFORM_STORY of a story, or of two to
 *   MAX_SPECIAL_STORIES of them, at least one episode and at most MAX_SPECIAL_SHARE being such a
 *   special (a season without any is `countedFinale`'s and `twoStoryFinale`'s);
 * - the entries are the collection's whole list, none an extra, each running its one or two
 *   stories (ONE_EPISODE_RUNTIME_RATIO), together the season's runtime to within
 *   WHOLE_SEASON_RUNTIME_SHARE;
 * - every entry is labelled: with a name no other entry shares, or with only a number, the entry's
 *   own position; and one labelled 上 is followed by its 下;
 * - no platform name could be checked against the catalog's: the catalog names its stories in
 *   another script or not at all, or the platform only numbers its entries. Otherwise titles decide.
 */
function specialsCountedFinale(
  regular: readonly SeasonEpisode[],
  storyNames: (entry: FeatureEpisode) => readonly string[],
  info: CollectionInfo,
  season: number,
): boolean {
  if (isVarietyExtraCollection(info.title) || titleSeasonNumber(info.title) !== season)
    return false;
  const entries = wholeListing(info);
  const story = median(regular.flatMap((ep) => (ep.runtimeMinutes ? [ep.runtimeMinutes] : [])));
  if (!entries || !story || hasLoneHalf(entries)) return false;
  const stories = regular.map(({ runtimeMinutes }) => {
    const held = Math.max(1, Math.round((runtimeMinutes ?? 0) / story));
    return Math.abs((runtimeMinutes ?? 0) - held * story) <= story * UNIFORM_STORY ? held : 0;
  });
  const specials = stories.filter((held) => held > 1);
  if (
    stories.some((held) => held < 1 || held > MAX_SPECIAL_STORIES) ||
    specials.length === 0 ||
    specials.length > regular.length * MAX_SPECIAL_SHARE
  )
    return false;
  const total = stories.reduce((sum, held) => sum + held, 0);
  const perEntry = total / entries.length;
  if ((perEntry !== 1 && perEntry !== 2) || specials.some((held) => held % perEntry !== 0))
    return false;
  const minutes = entries.map((ep) => (ep.durationSeconds ?? 0) / 60);
  const runtime = regular.reduce((sum, ep) => sum + ep.runtimeMinutes!, 0);
  if (
    minutes.some(
      (m) =>
        m < perEntry * story * ONE_EPISODE_RUNTIME_RATIO[0] ||
        m > perEntry * story * ONE_EPISODE_RUNTIME_RATIO[1],
    ) ||
    Math.abs(minutes.reduce((sum, m) => sum + m, 0) - runtime) >
      runtime * WHOLE_SEASON_RUNTIME_SHARE
  )
    return false;
  // A name too short to be told as a story's (「龙舞」) still says the entry is named, and apart.
  const labels = new Map(
    entries.map((ep) => {
      const texts = [ep.title, ep.longTitle].flatMap((label) =>
        label ? [withoutCollectionTitle(label, info.title)] : [],
      );
      const numbers = texts.flatMap((text) => {
        const match = text.match(ENTRY_NUMBER_PATTERN);
        return match ? [Number(match[1])] : [];
      });
      const own = storyNames(ep);
      const short = texts
        .filter((text) => !ENTRY_NUMBER_PATTERN.test(text))
        .map(bareName)
        .filter(Boolean);
      return [ep, { names: own.length > 0 ? own : short, numbers }] as const;
    }),
  );
  const namesOf = (ep: FeatureEpisode) => labels.get(ep)!.names;
  if (
    entries.some((ep) => {
      const { names, numbers } = labels.get(ep)!;
      return names.length + numbers.length === 0 || numbers.some((number) => number !== ep.index);
    }) ||
    !namedApart(entries, namesOf)
  )
    return false;
  const catalogNames = regular
    .map((ep) => subtitle(ep.title ?? "", info.title))
    .filter((name): name is string => name !== null);
  return (
    entries.every((ep) => namesOf(ep).length === 0) ||
    storiesUnnamedForPlatform(catalogNames, entries.map(namesOf))
  );
}

/** How many days a platform may date a broadcast after or before the catalog: its upload next day. */
const DATED_BROADCAST_DAYS = 1;

/**
 * How many days apart a catalog's episodes must air at least for dates alone to place them: no
 * platform day then lies within DATED_BROADCAST_DAYS of two of them.
 */
const DATED_EPISODE_GAP_DAYS = 2 * DATED_BROADCAST_DAYS + 1;

/** How far a day's broadcast may run from the catalog episode's runtime and still be it. */
const DATED_RUNTIME_SHARE = 0.2;

/**
 * How far over the catalog's runtime a broadcast before the finale may run where that runtime is
 * the season's slot rather than a length measured per episode (`listsSlotRuntime`).
 */
const SLOT_RUNTIME_OVERRUN_SHARE = 0.5;
/** The fewest episodes whose equal runtimes read as a slot, not as a coincidence. */
const SLOT_RUNTIME_MIN_EPISODES = 6;

/**
 * Whether the catalog lists one runtime for every episode of the season: the slot the show was
 * filed under. TMDB gives all 12 episodes of 奔跑吧 S7 90 minutes, where Youku's run 96 to 122 (#569).
 */
function listsSlotRuntime(episodes: readonly SeasonEpisode[]): boolean {
  const runtime = episodes[0]?.runtimeMinutes;
  return (
    !!runtime &&
    episodes.length >= SLOT_RUNTIME_MIN_EPISODES &&
    episodes.every((ep) => ep.runtimeMinutes === runtime)
  );
}

/**
 * The least share of a same-day installment's summed runtime each of its catalog parts must run
 * for entries matching its parts neither by label nor one to one to stand for it: above
 * DATED_RUNTIME_SHARE with a margin, so the window never hides a missing part (an 80- and a
 * 15-minute half do not qualify; #469).
 */
const GROUPED_PART_MIN_SHARE = 0.3;

/**
 * A catalog installment opening the season as a preview, 「超前聚会（上）」 or 「先导…」, by its leading
 * name, two characters or more after 超前 / 先导 so that no 「超前彩蛋」 bears it: platforms list it as
 * an extra (Mango TV's 「超前聚会：…」), often a week ahead (#469).
 */
const PREVIEW_INSTALLMENT_PATTERN = /^((?:超前|先导)[^\s（(:：]{2,})/u;

/**
 * A preview entry's part right after the preview's name: 「超前聚会上：…」, 「超前聚会（下）」. A part
 * written bare must end there, so 「超前聚会上演…」 names none.
 */
const PREVIEW_PART_PATTERN =
  /^\s*(?:([上中下])(?=$|[\s:：（(])|[（(]\s*([上中下一二三四五六七八九十])\s*[)）])/u;

/** The most entries tried for each part of a preview split on the platform, and combinations of them. */
const PREVIEW_PART_ALTERNATIVES = 4;
const PREVIEW_PART_COMBINATIONS = 64;

/** A clip cut from a preview rather than its broadcast: 「超前聚会彩蛋：片段」 (#469). */
const PREVIEW_CLIP_PATTERN = /彩蛋|片段|花絮|预告|看点|纯享|加更|精编|直拍|幕后|集锦|cut|clip/iu;

/** A catalog title's part marker, （上） … （下） or （一） …, at its end: 「绝叫山庄Ⅰ（上）」. */
const CATALOG_PART_PATTERN = /\s*[（(]\s*[上中下一二三四五六七八九十]\s*[)）]\s*$/u;

/**
 * A part marker anywhere a platform label conventionally writes one: bracketed, 「（上）」 「(二)」
 * 「【下】」; or a bare 上 / 中 / 下 right before a colon or at the label's end, 「大神版上：…」.
 */
const LABEL_PART_PATTERN =
  /[（(【[]\s*([上中下一二三四五六七八九十])\s*[)）】\]]|([上中下])\s*(?=[:：]|$)/gu;

/**
 * The part a platform entry's labels name ("" for none) for a same-day installment's parts (Codex
 * on #469): 「第N期上」, and parts named without an installment number, 「大神版：重播故事（上）」,
 * so an entry naming its part is never matched by length alone. Labels naming different parts
 * give a part no catalog lists ("?"), so an ambiguous entry counts as labelled and matches none.
 */
function entryPartMarker(entry: FeatureEpisode): string {
  const parts = new Set<string>();
  for (const label of [entry.title, entry.longTitle]) {
    const text = label?.normalize("NFKC").trim() ?? "";
    if (!text) continue;
    const numbered = broadcastInstallment(text)?.part;
    if (numbered) {
      parts.add(numbered);
      continue;
    }
    for (const match of text.matchAll(LABEL_PART_PATTERN)) parts.add((match[1] ?? match[2])!);
  }
  if (parts.size > 1) return "?";
  return parts.size ? [...parts][0]! : "";
}

/**
 * The installment a catalog title names as one of its parts: 「绝叫山庄Ⅰ」 for 「绝叫山庄Ⅰ（上）」;
 * null for a title naming no part. Only parts of one installment aired the same day are one
 * broadcast (#469): distinct shorts sharing a date (加菲猫 S3) are not.
 */
function installmentPartStem(title: string | null | undefined): string | null {
  const text = title?.normalize("NFKC").trim() ?? "";
  const stem = text.replace(CATALOG_PART_PATTERN, "");
  return stem && stem !== text ? stem : null;
}

/** Whether an entry is labelled with a version its collection's title does not name (「Plus版：」). */
function otherVersionCut(entry: FeatureEpisode, collectionTitle: string): boolean {
  return [entry.title, entry.longTitle].some((label) => {
    const version = label ? versionPrefix(label.normalize("NFKC").trim()) : null;
    return version !== null && !ownVersion(version, collectionTitle);
  });
}

/**
 * Whether a collection that names neither the catalog's stories nor its installments holds every
 * catalog episode by air date, the finale included (#461): TMDB names 极限挑战 S2's episodes by
 * theme (「欢乐颂」) where iQIYI labels 「第12期(一)」…「第12期(三)」, and names 青春环游记 S5's
 * 「第12期：…」 where Youku gives editorial titles alone; each episode airs the same day on both.
 *
 * Catalog episodes aired the same day as parts of one installment are one broadcast (#469): TMDB
 * lists 密室大逃脱大神版 S8's 「绝叫山庄Ⅰ（上）」 and 「（下）」 on one date, Mango TV airs them as that
 * day's two entries; distinct episodes sharing a date are not placed by dates. Every catalog
 * episode must be dated, each installment at least DATED_EPISODE_GAP_DAYS after the one before,
 * and one day within DATED_BROADCAST_DAYS of it must hold the platform's broadcast of it: its
 * entries (extras such as 精编版 and cuts of a version the collection's title does not name, such as
 * 「Plus版：」 in 「密室大逃脱5 大神版」, left out; the parts (一)(二)(三) of a split installment taken
 * together) running the installment's runtime to within DATED_RUNTIME_SHARE where the catalog lists
 * it and every entry its length (a lone entry before the finale may run up to
 * SLOT_RUNTIME_OVERRUN_SHARE over a runtime the catalog lists for every episode alike, #569), a same-day installment's catalog parts each accounted for by
 * label (where any entry names a part, by labels alone), else by length one to one or by halves
 * too even for the window to hide one. Where a length is missing, a single catalog episode's
 * entries must instead all be labelled one installment and cover it whole (unsplit, or numbered parts unbroken
 * from (一) to at least (二), or 上 and 下), and the finale's parts must have settled
 * (`partsSettled`): an unlabelled entry of unknown length may be a 会员版 or a clip, so it never
 * stands for a broadcast; a same-day installment of unknown length is never placed. A day labelled
 * with an installment must be the one the catalog episode names, or its episode number where it
 * names none (a same-day installment, the number all its episodes name): a collection opening a
 * week early, its 第2期 on the catalog's first date, is another numbering.
 *
 * The installments opening the season as previews (PREVIEW_INSTALLMENT_PATTERN) may go undated:
 * Mango TV lists 「超前聚会」 as an extra (密室大逃脱大神版 S5, S8), at times a week before TMDB's date
 * (S6). Each must still be in the collection, an entry labelled with its name dated no later than
 * the first installment after the previews, and every installment after them must line up by date.
 * Every catalog episode passed over so needs an entry of its own, no clip of it (「超前聚会彩蛋：…」)
 * or cut of another version, running its runtime to within DATED_RUNTIME_SHARE where both lengths
 * are known: an entry naming a part must name the catalog episode's (「超前聚会上：…」 for
 * 「超前聚会（上）」), one naming none stands for a catalog part only by its length, and an unsplit
 * catalog preview may be the platform's parts covering it whole, their lengths taken together.
 * One broadcast before the finale may be headlined like an extra, 「沉浸式感受旋律里的烟火暖意！…」 (#622,
 * `isImmersiveHeadline`): only where no other broadcast is dated within DATED_BROADCAST_DAYS of the
 * catalog episode, and the one entry so headlined there runs its listed runtime to within
 * DATED_RUNTIME_SHARE. A second such episode is a series of extras, not a headline, and refused.
 * A collection missing the finale's day, a season dated weeks or a year apart, or a finale day
 * holding only extras or short cuts does not reach the finale.
 */
function airDatesReachFinale(
  regular: readonly SeasonEpisode[],
  entries: readonly FeatureEpisode[],
  collectionTitle: string,
  finaleSettled: (dates: readonly (string | null | undefined)[]) => boolean,
): boolean {
  if (regular.length < 2) return false;
  const dayMs = 86_400_000;
  const dayOf = (date: string | null | undefined) => (date ? Date.parse(date.slice(0, 10)) : NaN);
  const installments: { episodes: SeasonEpisode[]; at: number }[] = [];
  for (const ep of regular) {
    const at = dayOf(ep.airDate);
    if (Number.isNaN(at)) return false;
    const previous = installments.at(-1);
    const stem = installmentPartStem(ep.title);
    if (
      previous?.at === at &&
      stem !== null &&
      previous.episodes.every((other) => installmentPartStem(other.title) === stem)
    )
      previous.episodes.push(ep);
    else installments.push({ episodes: [ep], at });
  }
  if (
    installments.length < 2 ||
    installments.some(
      (inst, i) => i > 0 && inst.at - installments[i - 1]!.at < DATED_EPISODE_GAP_DAYS * dayMs,
    )
  )
    return false;
  const byDay = new Map<number, FeatureEpisode[]>();
  for (const entry of entries) {
    if (isVarietyExtraEpisode(entry) || otherVersionCut(entry, collectionTitle)) continue;
    const at = dayOf(entry.airDate);
    if (!Number.isNaN(at)) byDay.set(at, [...(byDay.get(at) ?? []), entry]);
  }
  const headlines = entries.filter(
    (entry) => isImmersiveHeadline(entry) && !otherVersionCut(entry, collectionTitle),
  );
  /** Whether the broadcast of `ep` is the lone entry headlined like an extra near its date (#622). */
  const headlinedBroadcast = (ep: SeasonEpisode, at: number) => {
    const near = headlines.filter(
      (entry) => Math.abs(dayOf(entry.airDate) - at) <= DATED_BROADCAST_DAYS * dayMs,
    );
    const plain = [0, -DATED_BROADCAST_DAYS, DATED_BROADCAST_DAYS].some((offset) =>
      byDay.has(at + offset * dayMs),
    );
    return (
      !plain &&
      near.length === 1 &&
      !PREVIEW_CLIP_PATTERN.test(near[0]!.title ?? "") &&
      runsFor(ep.runtimeMinutes, near) === true
    );
  };
  const slotRuntime = listsSlotRuntime(regular);
  /** The installment an entry's labels name; undefined when its labels name different ones. */
  const labelled = (entry: FeatureEpisode): { number: number; part: string } | null | undefined => {
    const named = [entry.title, entry.longTitle].flatMap((label) => {
      const installment = label ? broadcastInstallment(label) : null;
      return installment ? [installment] : [];
    });
    const keys = new Set(named.map(({ number, part }) => `${number}:${part}`));
    return keys.size > 1 ? undefined : (named[0] ?? null);
  };
  /**
   * Whether a day's entries, already running a same-day installment's summed runtime, hold each of
   * its catalog parts (Codex on #469): 80- and 15-minute halves sum to 95, which a lone 80-minute
   * 上 meets within DATED_RUNTIME_SHARE. Where any entry names a part (`entryPartMarker`, with or
   * without 第N期), labels alone decide: the entries must be labelled with exactly the catalog's
   * parts, one each, so two 80-minute 「第N期上」 or 「大神版：重播故事（上）」 never stand for 80- and
   * 70-minute 上 and 下 by length. Where none names a part, the
   * entries must be as many as the parts and pair off with them
   * one to one, each within DATED_RUNTIME_SHARE of its part's runtime; or, for entries matching
   * the parts neither way (one broadcast of the whole), when no part runs under
   * GROUPED_PART_MIN_SHARE of the installment, so a missing part would fall outside the window.
   */
  const partsAccountedFor = (
    episodes: readonly SeasonEpisode[],
    day: readonly FeatureEpisode[],
    runtime: number,
  ) => {
    const catalogParts = episodes.map(
      (ep) =>
        ep.title
          ?.normalize("NFKC")
          .trim()
          .match(CATALOG_PART_PATTERN)?.[0]
          .replace(/[\s（()）]/gu, "") ?? "",
    );
    const entryParts = day.map(entryPartMarker);
    if (entryParts.some((part) => part !== ""))
      return (
        entryParts.every((part) => part !== "") &&
        new Set(entryParts).size === entryParts.length &&
        entryParts.length === catalogParts.length &&
        catalogParts.every((part) => entryParts.includes(part))
      );
    if (day.length === episodes.length) {
      const fits = (ep: SeasonEpisode, entry: FeatureEpisode) =>
        Math.abs(entry.durationSeconds! / 60 - ep.runtimeMinutes!) <=
        ep.runtimeMinutes! * DATED_RUNTIME_SHARE;
      const used = new Set<FeatureEpisode>();
      const pair = (i: number): boolean => {
        if (i === episodes.length) return true;
        for (const entry of day) {
          if (used.has(entry) || !fits(episodes[i]!, entry)) continue;
          used.add(entry);
          if (pair(i + 1)) return true;
          used.delete(entry);
        }
        return false;
      };
      if (pair(0)) return true;
    }
    return episodes.every((ep) => ep.runtimeMinutes! >= runtime * GROUPED_PART_MIN_SHARE);
  };
  /** The installment number a day's entries are labelled with (null for none); false when no broadcast. */
  const broadcastOn = (
    episodes: readonly SeasonEpisode[],
    day: readonly FeatureEpisode[],
    finale: boolean,
  ) => {
    const installments = day.map(labelled);
    if (installments.includes(undefined)) return false;
    const numbers = new Set(installments.flatMap((i) => (i ? [i.number] : [])));
    if (numbers.size > 1) return false;
    const number = numbers.size ? [...numbers][0]! : null;
    const runtime = episodes.every((ep) => ep.runtimeMinutes)
      ? episodes.reduce((sum, ep) => sum + ep.runtimeMinutes!, 0)
      : null;
    if (runtime && day.every((entry) => entry.durationSeconds)) {
      const minutes = day.reduce((sum, entry) => sum + entry.durationSeconds!, 0) / 60;
      const overrun =
        slotRuntime && !finale && episodes.length === 1 && day.length === 1
          ? SLOT_RUNTIME_OVERRUN_SHARE
          : DATED_RUNTIME_SHARE;
      if (minutes < runtime * (1 - DATED_RUNTIME_SHARE) || minutes > runtime * (1 + overrun))
        return false;
      return episodes.length === 1 || partsAccountedFor(episodes, day, runtime) ? number : false;
    }
    if (episodes.length > 1 || number === null || installments.includes(null)) return false;
    const parts = new Set(installments.map((i) => i!.part));
    if (parts.size !== day.length || !coversCatalogPart(parts, "", 0)) return false;
    return !finale || finaleSettled(day.map((entry) => entry.airDate)) ? number : false;
  };
  /** The installment number a day labelled for `episodes` must carry; null when none may. */
  const expectedNumber = (episodes: readonly SeasonEpisode[]) => {
    const named = new Set(
      episodes.map((ep) => (ep.title ? (broadcastInstallment(ep.title)?.number ?? null) : null)),
    );
    if (episodes.length === 1) return [...named][0] ?? episodes[0]!.episode;
    return named.size === 1 ? [...named][0]! : null;
  };
  const previewName = (ep: SeasonEpisode) =>
    ep.title?.normalize("NFKC").trim().match(PREVIEW_INSTALLMENT_PATTERN)?.[1] ?? null;
  let previews = 0;
  while (
    previews < installments.length - 1 &&
    installments[previews]!.episodes.every((ep) => previewName(ep) !== null)
  )
    previews++;
  const firstAfterPreviews = installments[previews]!.at;
  const previewDeadline = firstAfterPreviews + DATED_BROADCAST_DAYS * dayMs;
  /** The part an entry of the preview `name` is labelled with ("" for none); null when it is no broadcast of it. */
  const previewPart = (entry: FeatureEpisode, name: string): string | null => {
    if (!(dayOf(entry.airDate) <= previewDeadline) || otherVersionCut(entry, collectionTitle))
      return null;
    const parts = new Set<string>();
    for (const label of [entry.title, entry.longTitle]) {
      const text = label?.normalize("NFKC") ?? "";
      if (PREVIEW_CLIP_PATTERN.test(text.replaceAll(name, ""))) return null;
      const at = text.indexOf(name);
      if (at < 0) continue;
      const match = text.slice(at + name.length).match(PREVIEW_PART_PATTERN);
      parts.add(match ? (match[1] ?? match[2])! : "");
    }
    return parts.size === 1 ? [...parts][0]! : null;
  };
  /** Whether entries run `minutes` to within DATED_RUNTIME_SHARE; null when a length is unknown. */
  const runsFor = (minutes: number | null | undefined, group: readonly FeatureEpisode[]) => {
    if (!minutes || group.some((entry) => !entry.durationSeconds)) return null;
    const total = group.reduce((sum, entry) => sum + entry.durationSeconds!, 0) / 60;
    return Math.abs(total - minutes) <= minutes * DATED_RUNTIME_SHARE;
  };
  /**
   * The ways the preview `ep` may be listed, best first, among entries not yet `used`: one entry
   * naming its part, or standing for a part it names none of by its length; or, for a preview the
   * catalog does not split, the platform's parts covering it whole, lengths taken together.
   */
  const previewListings = (ep: SeasonEpisode) => {
    const name = previewName(ep)!;
    const part =
      ep.title
        ?.normalize("NFKC")
        .trim()
        .match(CATALOG_PART_PATTERN)?.[0]
        .replace(/[\s（()）]/gu, "") ?? "";
    const candidates = entries.flatMap((entry) => {
      const entryPart = previewPart(entry, name);
      return entryPart === null ? [] : [{ entry, part: entryPart }];
    });
    const distance = (entry: FeatureEpisode) =>
      ep.runtimeMinutes && entry.durationSeconds
        ? Math.abs(entry.durationSeconds / 60 - ep.runtimeMinutes)
        : Infinity;
    const singles = candidates
      .filter((c) => {
        const fits = runsFor(ep.runtimeMinutes, [c.entry]);
        return fits !== false && (c.part === part || (c.part === "" && fits === true));
      })
      .toSorted(
        (a, b) =>
          Number(b.part === part) - Number(a.part === part) ||
          distance(a.entry) - distance(b.entry),
      )
      .map((c) => [c.entry]);
    return (used: ReadonlySet<FeatureEpisode>): FeatureEpisode[][] => {
      const listings = singles.filter(([entry]) => !used.has(entry!));
      if (part !== "") return listings;
      // Each part's entries, a few at most, so a wrong one listed first still leaves the others
      // to try (#469 review: a 20-minute 「超前聚会上」 ahead of the 60-minute one).
      const split = new Map<string, FeatureEpisode[]>();
      for (const c of candidates) {
        if (c.part === "" || used.has(c.entry)) continue;
        const alternatives = split.get(c.part) ?? [];
        if (alternatives.length < PREVIEW_PART_ALTERNATIVES) alternatives.push(c.entry);
        split.set(c.part, alternatives);
      }
      if (!coversCatalogPart(new Set(split.keys()), "", 0)) return listings;
      // The budget bounds generation itself, so many parts cannot build a huge product first.
      let combinations: FeatureEpisode[][] = [[]];
      for (const alternatives of split.values()) {
        const next: FeatureEpisode[][] = [];
        for (const chosen of combinations) {
          for (const entry of alternatives) {
            if (next.length >= PREVIEW_PART_COMBINATIONS) break;
            next.push([...chosen, entry]);
          }
          if (next.length >= PREVIEW_PART_COMBINATIONS) break;
        }
        combinations = next;
      }
      for (const combination of combinations)
        if (runsFor(ep.runtimeMinutes, combination) !== false) listings.push(combination);
      return listings;
    };
  };
  /**
   * Whether each preview passed over has a broadcast of its own in the collection (see above),
   * the entries chosen for all previews together: one fitting two previews goes to whichever
   * leaves the other listed too, not to the one it runs closest to.
   */
  const previewsListed = (previewEpisodes: readonly SeasonEpisode[]) => {
    const listings = previewEpisodes.map(previewListings);
    const used = new Set<FeatureEpisode>();
    const assign = (i: number): boolean => {
      if (i === listings.length) return true;
      for (const listing of listings[i]!(used)) {
        for (const entry of listing) used.add(entry);
        if (assign(i + 1)) return true;
        for (const entry of listing) used.delete(entry);
      }
      return false;
    };
    return assign(0);
  };
  const passedOver: SeasonEpisode[] = [];
  let headlined = 0;
  for (const [i, { episodes, at }] of installments.entries()) {
    let number: number | null | false = false;
    for (const offset of [0, -DATED_BROADCAST_DAYS, DATED_BROADCAST_DAYS]) {
      const day = byDay.get(at + offset * dayMs);
      number = day ? broadcastOn(episodes, day, i === installments.length - 1) : false;
      if (number !== false) break;
    }
    if (number === false) {
      if (i < previews) {
        passedOver.push(...episodes);
        continue;
      }
      if (
        i < installments.length - 1 &&
        episodes.length === 1 &&
        headlinedBroadcast(episodes[0]!, at) &&
        ++headlined === 1
      )
        continue;
      return false;
    }
    if (number !== null && number !== expectedNumber(episodes)) return false;
  }
  return previewsListed(passedOver);
}

function matchesSeasonEpisodes(
  info: CollectionInfo,
  episodes: readonly SeasonEpisode[],
  scope: CoverageScope,
  catalog: CatalogEvidence,
) {
  const byEpisode = [...new Map(episodes.map((ep) => [ep.episode, ep])).values()].sort(
    (a, b) => a.episode - b.episode,
  );
  const completeCatalog =
    scope.count > 0 &&
    byEpisode.length === scope.count &&
    byEpisode.every((ep, i) => ep.episode === i + 1);
  const regular = byEpisode.filter(
    (ep) => !ep.title || scope.season === 0 || !hasVarietyExtraMarker(ep.title),
  );
  const finale = completeCatalog ? regular.at(-1) : undefined;
  const catalogLatest = latestRegularAirDate(byEpisode, scope.season);
  const platformTitles = new Set<string>();
  const periods = new Map<number, Set<string>>();
  const periodDates = new Map<number, (string | null | undefined)[]>();
  const labeledEpisodes = new Map<number, string>();
  let conflictingPartLabels = false;
  const featureEpisodes = info.featureEpisodes.filter(
    (ep) => ep.index >= scope.targetStart && ep.index <= scope.targetEnd,
  );
  for (const ep of featureEpisodes) {
    const labels = [ep.title, ep.longTitle];
    if (scope.season !== 0 && labels.some((label) => label && hasVarietyExtraMarker(label)))
      continue;
    for (const label of labels) {
      if (!label) continue;
      platformTitles.add(label.trim());
      const installment = broadcastInstallment(label);
      if (installment) {
        const part = `${installment.number}:${installment.part}`;
        const previous = labeledEpisodes.get(ep.index);
        if (previous !== undefined && previous !== part) conflictingPartLabels = true;
        labeledEpisodes.set(ep.index, part);
        const parts = periods.get(installment.number) ?? new Set<string>();
        parts.add(installment.part);
        periods.set(installment.number, parts);
        periodDates.set(installment.number, [
          ...(periodDates.get(installment.number) ?? []),
          ep.airDate,
        ]);
      }
    }
  }
  const workNames = new Set(
    [
      catalog.title,
      catalog.originalTitle,
      ...(catalog.aliases ?? []),
      info.title,
      info.originalTitle,
      ...(info.aliases ?? []),
    ].flatMap((name) => (name ? [subtitle(name, "")] : [])),
  );
  const catalogStories = regular.map((ep) => subtitle(ep.title ?? "", info.title));
  /** The catalog positions a story name stands for: its own, else the one story a character off. */
  const catalogPositions = (name: string | null) => {
    if (!name) return [];
    const exact = catalogStories.flatMap((story, i) => (story === name ? [i] : []));
    if (exact.length) return exact;
    const near = catalogStories.flatMap((story, i) =>
      story && nearlySameStory(story, name) ? [i] : [],
    );
    return new Set(near.map((i) => catalogStories[i])).size === 1 ? near : [];
  };
  /**
   * The stories a label joins with / + &: only a label that is no catalog story itself and whose
   * parts name catalog stories one after another, as 「狗狗拯救韩丁纳宝宝/失踪的皮纳塔」 does E44–E45.
   * A story titled 「Truth & Consequences」 is one story, and its 「Consequences」 no later one.
   */
  const joinedStories = (label: string) => {
    const stories = label.split(STORY_SEPARATOR);
    if (stories.length < 2 || catalogPositions(subtitle(label, info.title)).length) return [];
    const positions = stories.map((story) => catalogPositions(subtitle(story, info.title)));
    const consecutive = positions[0]!.some((start) =>
      positions.every((at, k) => at.includes(start + k)),
    );
    return consecutive ? stories : [];
  };
  /** The story names a platform label gives: itself and, joining several, each one. */
  const storyNames = (labels: readonly (string | undefined)[]) =>
    labels
      .flatMap((label) => (label ? [label.trim(), ...joinedStories(label.trim())] : []))
      .map((label) => subtitle(label, info.title))
      .filter((name): name is string => !!name && !workNames.has(name));
  /** Each story name the platform gives, with the parts (上 / 下, "" for none) labelled with it. */
  const titles = new Map<string, Set<string>>();
  for (const label of platformTitles) {
    const part = leadingPart(label, info.title);
    for (const name of storyNames([label])) {
      titles.set(name, (titles.get(name) ?? new Set()).add(part));
    }
  }
  const platformLabelled = labeledEpisodes.size >= 2;
  /**
   * Each catalog story name with its part ("" for none) and episode; null where another episode
   * bears the same name and part, or the same name with or without a part: no title tells them apart.
   */
  const catalogTitles: { name: string; part: string; episode: number | null }[] = [];
  const prefixInstallments = new Set<string>();
  let coversBroadcasts = true;
  let matchedEpisode = 0;
  let finalePeriod: number | null = null;
  const looseInstallments = platformLabelled
    ? looseCatalogInstallments(regular, periodDates)
    : new Map<number, { number: number; part: string }>();
  for (const ep of regular) {
    const title = subtitle(ep.title ?? "", info.title);
    if (title) {
      const part = leadingPart(ep.title ?? "", info.title);
      const clashes = catalogTitles.filter(
        (other) =>
          other.name === title && (other.part === part || other.part === "" || part === ""),
      );
      for (const other of clashes) other.episode = null;
      catalogTitles.push({ name: title, part, episode: clashes.length ? null : ep.episode });
    }
    const installment =
      catalogInstallment(ep.title ?? "", platformLabelled) ?? looseInstallments.get(ep.episode);
    if (!installment) continue;
    const { number, part } = installment;
    const parts = periods.get(number);
    // The finale's numbered parts must run as far as any earlier installment's did while the
    // platform may still be adding them: a collection with (一)(二) of a final installment that
    // aired last week may add (三). Once settled, its own unbroken (一)(二)… suffice (#391).
    const atLeast =
      ep === finale && !partsSettled(periodDates.get(number) ?? [], catalog, catalogLatest)
        ? earlierParts(periods, number)
        : 0;
    const covered = parts !== undefined && coversCatalogPart(parts, part, atLeast);
    const parent = part.charAt(0);
    const coveredByParent = part.length > 1 && parts?.has(parent);
    if (!covered && !coveredByParent) coversBroadcasts = false;
    const key = `${number}:${part}`;
    if (scope.prefixEnd !== null && ep.episode <= scope.prefixEnd) prefixInstallments.add(key);
    if (
      (covered || (coveredByParent && !prefixInstallments.has(`${number}:${parent}`))) &&
      !prefixInstallments.has(key) &&
      !prefixInstallments.has(`${number}:`)
    ) {
      matchedEpisode = Math.max(matchedEpisode, ep.episode);
      if (ep === finale) finalePeriod = number;
    }
  }
  let matchedTitleEpisode = 0;
  for (const { name, part, episode } of catalogTitles) {
    // Where both name a part, it must be the same one: 「上：X」 is not 「第10期 下：X」 (#413). A label
    // naming no part matches only a name the catalog gives one episode: 「X」 against 「上：X」 and
    // 「下：X」 could be either.
    const parts = titles.get(name);
    const partless =
      parts?.has("") && catalogTitles.filter((other) => other.name === name).length === 1;
    if (episode && parts && (part === "" || partless || parts.has(part)))
      matchedTitleEpisode = Math.max(matchedTitleEpisode, episode);
  }
  // Season zero has specials rather than a broadcast finale; the list itself can verify every title.
  const allSpecials =
    scope.season === 0 &&
    completeCatalog &&
    new Set(regular.map((ep) => ep.title)).size === regular.length &&
    regular.every((ep) => ep.title && !/^\d+$/u.test(ep.title) && platformTitles.has(ep.title));
  const titlesHold =
    (labeledEpisodes.size < featureEpisodes.length || coversBroadcasts) &&
    (regular.length === 1 || featureEpisodes.length > 1);
  const titleMatchesFinale = matchedTitleEpisode === finale?.episode && titlesHold;
  const datedParts =
    scope.prefixEnd === null &&
    scope.season > 0 &&
    completeCatalog &&
    regular.length === scope.count &&
    periods.size === scope.count &&
    !conflictingPartLabels &&
    labeledEpisodes.size === featureEpisodes.length &&
    new Set(labeledEpisodes.values()).size === featureEpisodes.length &&
    new Set(regular.map((episode) => episode.airDate)).size === scope.count &&
    !isVarietyExtraCollection(info.title) &&
    partsSettled(periodDates.get(scope.count) ?? [], catalog, catalogLatest) &&
    regular.every(({ episode, title, airDate }) => {
      const parts = periods.get(episode);
      return (
        airDate &&
        !catalogInstallment(title ?? "", true) &&
        parts &&
        !parts.has("") &&
        coversCatalogPart(parts, "", 0) &&
        periodDates.get(episode)?.every((date) => date === airDate)
      );
    });
  // Two stories per entry: whole-season claims only, on a collection not labelled 第N期.
  const twoStories =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    labeledEpisodes.size === 0 &&
    twoStoryFinale(
      regular,
      featureEpisodes.filter((ep) => !isVarietyExtraEpisode(ep)),
      (ep) => storyNames([ep.title, ep.longTitle]),
      info.title,
      (ep, name) =>
        new Set(
          [ep.title, ep.longTitle].flatMap((label) =>
            label && storyNames([label]).includes(name) ? [leadingPart(label, info.title)] : [],
          ),
        ),
    );
  // A finale aired before the check: a season still airing may yet add episodes past the count,
  // and counts and lengths alone cannot tell.
  const finaleAired =
    !!finale?.airDate &&
    !!catalog.checkedAt &&
    finale.airDate.slice(0, 10) < catalog.checkedAt.slice(0, 10);
  // Three or more stories per entry: whole-season claims only, on a collection not labelled 第N期,
  // whose finale has aired (#443).
  const manyStories =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    regular.length === byEpisode.length &&
    finaleAired &&
    labeledEpisodes.size === 0 &&
    storiesPerEntryFinale(
      regular,
      featureEpisodes.filter((ep) => !isVarietyExtraEpisode(ep)),
      (ep) => storyNames([ep.title, ep.longTitle]),
      catalogPositions,
      catalogStories,
      // Counts alone place stories only in a season long finished, on a collection titled with it.
      finishedLongAgo(finale, catalog) && titleSeasonNumber(info.title) === scope.season,
    );
  // One story per entry (or per pair of halves) the catalog names in another script: whole-season
  // claims only, by counts and lengths (#412); or halves named as the catalog's episodes (#522), or
  // one or two stories per entry of a finished season with a few longer specials (#521).
  const byCount =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    regular.length === byEpisode.length &&
    finaleAired &&
    labeledEpisodes.size === 0 &&
    (countedFinale(
      regular,
      // An entry named 「…训练…」 is a story only where the collection holds exactly one entry for each
      // catalog episode, so that each must run one episode's length (#624).
      featureEpisodes
        .filter((ep) =>
          featureEpisodes.length === regular.length
            ? !isExtraButStory(ep)
            : !isVarietyExtraEpisode(ep),
        )
        .toSorted((a, b) => a.index - b.index),
      (ep) => storyNames([ep.title, ep.longTitle]),
      info,
      scope.season,
      catalog.seasons.find((s) => s.season === scope.season)?.airYear ?? null,
    ) ||
      splitTitlesFinale(regular, info, scope.season) ||
      (finishedLongAgo(finale, catalog) &&
        specialsCountedFinale(
          regular,
          (ep) => storyNames([ep.title, ep.longTitle]),
          info,
          scope.season,
        )));
  // A closing broadcast named apart on each side (#469): TMDB's 「收官晚宴」 closes 密室大逃脱大神版 S6,
  // Mango TV's 「大神版收官宴：全员回顾名场面」 the collection. Whole-season claims only, whose titles
  // reach the penultimate episode; the collection's last broadcast (extras and other versions'
  // cuts left out) must then be labelled as closing the season, as the catalog's finale is, air
  // within DATED_BROADCAST_DAYS of it and run its runtime to within DATED_RUNTIME_SHARE.
  const penultimate = regular.at(-2);
  const closing = featureEpisodes
    .filter((ep) => !isVarietyExtraEpisode(ep) && !otherVersionCut(ep, info.title))
    .toSorted((a, b) => a.index - b.index)
    .at(-1);
  const penultimateName = subtitle(penultimate?.title ?? "", info.title);
  const closingParts = closing ? closingBroadcast(closing, featureEpisodes, info.title) : null;
  const closingTitles =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    finaleAired &&
    titlesHold &&
    !!finale &&
    !!penultimate &&
    !!closing &&
    !!closingParts &&
    matchedTitleEpisode === penultimate.episode &&
    SEASON_FINALE_PATTERN.test(finale.title ?? "") &&
    [closing.title, closing.longTitle].some(
      (label) => !!label && SEASON_FINALE_PATTERN.test(label),
    ) &&
    closingParts.every(
      (part) =>
        (penultimateName === null ||
          !storyNames([part.title, part.longTitle]).includes(penultimateName)) &&
        !!finale.airDate &&
        !!part.airDate &&
        Math.abs(Date.parse(part.airDate.slice(0, 10)) - Date.parse(finale.airDate.slice(0, 10))) <=
          DATED_BROADCAST_DAYS * 86_400_000,
    ) &&
    !!finale.runtimeMinutes &&
    closingParts.every((part) => !!part.durationSeconds) &&
    Math.abs(
      closingParts.reduce((sum, part) => sum + part.durationSeconds!, 0) / 60 -
        finale.runtimeMinutes,
    ) <=
      finale.runtimeMinutes * DATED_RUNTIME_SHARE;
  // Every catalog episode, the finale included, aired the same day as a broadcast of the collection:
  // whole-season claims only, on a complete catalog of broadcasts whose finale has aired (#461).
  const byAirDates =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    regular.length === byEpisode.length &&
    finaleAired &&
    !isVarietyExtraCollection(info.title) &&
    airDatesReachFinale(
      regular,
      featureEpisodes,
      info.title,
      // The matcher accepts a platform dating a broadcast a day early, so the finale may settle a day
      // before the catalog's latest date (#465 review).
      (dates) => partsSettled(dates, catalog, catalogLatest && dayBefore(catalogLatest)),
    );
  // Both halves of every installment, which the catalog joins in one title: whole-season claims only,
  // on a complete catalog of broadcasts whose finale has aired (#592).
  const joinedHalves =
    scope.prefixEnd === null &&
    scope.season !== 0 &&
    completeCatalog &&
    regular.length === byEpisode.length &&
    finaleAired &&
    joinedHalvesReachFinale(regular, featureEpisodes, info.title);
  return {
    finale,
    matchedEpisode: Math.max(matchedEpisode, matchedTitleEpisode),
    finalePeriod,
    byCount,
    manyStories,
    datedParts,
    reachesFinale:
      allSpecials ||
      titleMatchesFinale ||
      closingTitles ||
      (coversBroadcasts && finalePeriod !== null) ||
      twoStories ||
      manyStories ||
      byCount ||
      byAirDates ||
      joinedHalves,
  };
}

/** A broadcast that closes the season: an entry after the final installment saying so. */
const SEASON_FINALE_PATTERN = /收官|总决赛|大结局|最终[期集回话篇]/u;

const CHINESE_PART_NUMBERS = "一二三四五六七八九十";

/**
 * The part a closing entry's label names and the name it is a part of: 「收官宴」 and 「上」 for
 * 「收官宴（上）：众人欢聚一堂」, 「收官宴上：…」 or 「上：收官宴」; part "" for a label naming none.
 * Null when the label names a part elsewhere (「收官宴：回顾（上）」), or two, so cannot be read safely.
 */
function closingPart(
  label: string,
  collectionTitle: string,
): { stem: string; part: string } | null {
  const text = withoutCollectionTitle(label, collectionTitle);
  const lead = leadingPart(label, collectionTitle);
  const rest = lead
    ? text.replace(
        /^(第\s*\d+\s*[期集话話回])\s*(?:[上中下]|\(\s*[上中下]\s*\))|^[上中下](?=\s*:)/u,
        "$1",
      )
    : text;
  const heading =
    rest
      .split(":")
      .map((segment) => segment.trim())
      .find(Boolean) ?? "";
  const match = heading.match(/^(.*?)\s*(?:\(\s*([上中下一二三四五六七八九十])\s*\)|([上中下]))$/u);
  const trailing = match ? (match[2] ?? match[3])! : "";
  if (lead && trailing) return null;
  const part = lead || trailing;
  if (!part && /\(\s*[上中下一二三四五六七八九十]\s*\)/u.test(text)) return null;
  const stem = (match ? match[1]! : heading).trim();
  return part && !stem ? null : { stem, part };
}

/**
 * The entries making up the collection's closing broadcast (#469 review): the closing entry alone
 * when its labels name no part; when they do, its parts with the same name, each part once, the
 * closing entry the last of them (下, or the highest of (一)(二)…) and none missing (上 and 下, or
 * (一) up to it), so an upper half is never taken for the whole. Null when they cannot be told.
 */
function closingBroadcast(
  closing: FeatureEpisode,
  entries: readonly FeatureEpisode[],
  collectionTitle: string,
): FeatureEpisode[] | null {
  /** The one part an entry's labels name ("" for none) and their names; null when unclear. */
  const partOf = (entry: FeatureEpisode) => {
    const parsed = [entry.title, entry.longTitle].flatMap((label) =>
      label ? [closingPart(label, collectionTitle)] : [],
    );
    if (parsed.includes(null)) return null;
    const named = parsed.filter((p) => p!.part !== "");
    const parts = new Set(named.map((p) => p!.part));
    if (parts.size > 1) return null;
    return { part: [...parts][0] ?? "", stems: new Set(named.map((p) => p!.stem)) };
  };
  const own = partOf(closing);
  if (!own) return null;
  if (own.part === "") return [closing];
  const parts = new Map<string, FeatureEpisode>();
  for (const entry of entries) {
    if (entry.index > closing.index || isVarietyExtraEpisode(entry)) continue;
    if (otherVersionCut(entry, collectionTitle)) continue;
    const other = partOf(entry);
    if (!other || other.part === "" || ![...other.stems].some((stem) => own.stems.has(stem)))
      continue;
    if (parts.has(other.part)) return null;
    parts.set(other.part, entry);
  }
  const labels = new Set(parts.keys());
  if ([...labels].every((part) => "上中下".includes(part))) {
    if (own.part !== "下" || !labels.has("上")) return null;
  } else {
    const numbers = [...labels].map((part) => CHINESE_PART_NUMBERS.indexOf(part) + 1);
    const highest = Math.max(...numbers);
    if (numbers.includes(0) || highest < 2 || numbers.length !== highest) return null;
    if (CHINESE_PART_NUMBERS.indexOf(own.part) + 1 !== highest) return null;
  }
  return [...parts.values()];
}

/**
 * Whether the labels show every part of an installment: an unsplit entry; with 上/中/下, the 下
 * half, its numbered parts (一)(二)… unbroken up to as many as any earlier installment had; with
 * numbered parts alone, those up to as many as earlier installments had (they show how many a
 * split installment runs to). Once the platform is `settled` (partsSettled), parts unbroken from
 * (一) to at least (二) suffice: installments run to different counts (王牌对王牌 第2季 closes on
 * 第15期(一)(二) after 第2期 ran to (三); #391), but a lone (一) still says more parts follow. Story arcs
 * (Ⅱ, Ⅲ) say nothing about which one is last.
 */
function installmentComplete(
  parts: readonly EpisodeInstallment[],
  earlierParts: number,
  settled: boolean,
): boolean {
  const numbered = (group: readonly EpisodeInstallment[]) => {
    const numbers = new Set(group.map((p) => p.part).filter((n): n is number => n !== null));
    if (numbers.size === 0) return null;
    const highest = Math.max(...numbers);
    return numbers.size === highest ? highest : 0;
  };
  if (parts.some((p) => p.half === "" && p.part === null && p.arc === null)) return true;
  const halves = parts.some((p) => p.half !== "");
  if (!halves && parts.every((p) => p.part === null)) return false; // Arcs alone.
  const last = halves ? parts.filter((p) => p.half === "下") : parts;
  if (last.length === 0) return false;
  const highest = numbered(last);
  if (highest === null) return true;
  if (highest === 0) return false;
  return (highest >= earlierParts && (halves || earlierParts > 0)) || (settled && highest >= 2);
}

/** A collection's broadcast episode and the installment it belongs to. */
type InstallmentEntry = { episode: FeatureEpisode; installment: EpisodeInstallment };

/**
 * The installments of a collection whose episodes are split into halves without installment
 * numbers ("第1集：标题（上）", "标题 下", Tencent's 第1集…第12集 numbering the halves on; #305):
 * an 上 opens the next installment and the 中 and 下 right after it, named alike, belong to it.
 * An unsplit episode between installments at least as long as the shortest half is an installment
 * of its own: Mango TV splits only some of 森林进化论's rounds, so 「猫鼠大战 第一场」 airs whole
 * between 「森林之战 第一场（上）（下）」 and the next (#330). Installments are counted by order, as
 * such labels number each format's rounds apart (森林之战 第一~五场, 猫鼠 第一~二场). A clip well
 * under half a split episode's length (Tencent's 人物志) is left out. Null when the halves do not
 * pair up (a 下 with no 上, an 上 whose 下 is missing before the next one, an unsplit episode
 * between them), or an unsplit episode is of unknown length or shorter than a half yet not a clip,
 * so an episode that may be an extra is never ignored or counted.
 */
function splitInstallments(episodes: readonly FeatureEpisode[]): InstallmentEntry[] | null {
  const halves = episodes.map((episode) => ({ episode, half: episodeHalf(episode) }));
  const durations = halves.flatMap(({ episode, half }) =>
    half && episode.durationSeconds ? [episode.durationSeconds] : [],
  );
  const shortest = durations.length > 0 ? Math.min(...durations) : null;
  const entries: InstallmentEntry[] = [];
  let open: string | null = null;
  let number = 0;
  for (const { episode, half } of halves) {
    if (half === null) {
      if (isVarietyExtraEpisode(episode)) continue;
      const { durationSeconds } = episode;
      if (shortest === null || !durationSeconds) return null;
      if (durationSeconds * 2 < shortest) continue;
      if (open !== null || durationSeconds < shortest) return null;
      number++;
      entries.push({ episode, installment: { number, half: "", part: null, arc: null } });
      continue;
    }
    if (half.half === "上") {
      if (open !== null) return null;
      open = half.stem;
      number++;
    } else {
      if (open === null || (open && half.stem && open !== half.stem)) return null;
      if (half.half === "下") open = null;
    }
    entries.push({ episode, installment: { number, half: half.half, part: null, arc: null } });
  }
  return entries.length > 0 ? entries : null;
}

/**
 * Whether a collection reaches the finale of a season whose catalog lists no episodes (Douban,
 * Bangumi), where the episode count is all that says where the season ends (#259), or whose listed
 * episode titles do not name the installments (TMDB's 第一回 …, a closing 特辑; #269). Its broadcast
 * installments (第N期, N案 on detective shows, or halves 上/下 paired up among whole episodes;
 * #305, #330) must be exactly
 * 1..K, so a collection that stops partway or runs past the count does not reach it, and the first
 * one must have aired in the season's year, so another season of the same length does not either.
 * The count is K, with the last installment whole by its part labels or followed by an entry
 * closing the season (收官篇), so a collection cut off inside it does not reach the finale either;
 * or the catalog counts each half (Douban's 24 for 12 cases × 上/下), and the count is 2K with every
 * installment exactly an 上 and a 下. Extras (加更, 纯享, 彩蛋 …) count for nothing, and a collection
 * that is itself an extra cut (纯享版) never reaches it.
 */
function installmentsReachFinale(
  info: CollectionInfo,
  scope: CoverageScope,
  airYear: number | null,
  settled: (dates: readonly (string | null | undefined)[]) => boolean,
): boolean {
  if (scope.count <= 0 || isVarietyExtraCollection(info.title)) return false;
  const inScope = info.featureEpisodes
    .filter((ep) => ep.index >= scope.targetStart && ep.index <= scope.targetEnd)
    .toSorted((a, b) => a.index - b.index);
  const labelled = inScope.flatMap((episode) => {
    const installment = episodeInstallment(episode);
    return installment ? [{ episode, installment }] : [];
  });
  const entries = labelled.length > 0 ? labelled : splitInstallments(inScope);
  if (entries === null) return false;
  const premieres = new Map<number, string | null>();
  const parts = new Map<number, EpisodeInstallment[]>();
  for (const { episode, installment } of entries) {
    const { number } = installment;
    const dates = [premieres.get(number), episode.airDate].filter((d): d is string => Boolean(d));
    premieres.set(number, dates.toSorted()[0] ?? null);
    parts.set(number, [...(parts.get(number) ?? []), installment]);
  }
  const last = premieres.size;
  for (let number = 1; number <= last; number++) {
    if (!premieres.has(number)) return false;
  }
  const premiere = premieres.get(1);
  if (airYear !== null && premiere && Number(premiere.slice(0, 4)) !== airYear) return false;
  if (last === scope.count) {
    const finalEnd = Math.max(
      ...entries.filter((e) => e.installment.number === last).map((e) => e.episode.index),
    );
    const earlierParts = Math.max(
      0,
      ...[...parts]
        .filter(([number]) => number < last)
        .flatMap(([, list]) => list.map((p) => p.part ?? 0)),
    );
    const closed = inScope.some(
      (ep) =>
        ep.index > finalEnd &&
        !isVarietyExtraEpisode(ep) &&
        [ep.title, ep.longTitle].some((label) => label && SEASON_FINALE_PATTERN.test(label)),
    );
    const finalDates = entries
      .filter((e) => e.installment.number === last)
      .map((e) => e.episode.airDate);
    return closed || installmentComplete(parts.get(last)!, earlierParts, settled(finalDates));
  }
  // Each half counted as an episode: every installment, the last included, is an 上 and a 下.
  return (
    last * 2 === scope.count &&
    [...parts.values()].every(
      (list) =>
        list.length === 2 &&
        list.every((p) => p.part === null) &&
        list.some((p) => p.half === "上") &&
        list.some((p) => p.half === "下"),
    )
  );
}

/**
 * Whether the catalog's whole episode list leaves the season's final installment unnamed, so only
 * the count says where the season ends: the fetched episodes are exactly 1..count (a partial window
 * can hide a later 第102期, and an episode added after the count was taken moves the end), its
 * last regular episode names no installment (第一回 …, a closing 特辑), and none names one past the
 * count. Otherwise the list alone decides whether a collection reaches the finale.
 */
function listLeavesFinaleUnnamed(
  episodes: readonly SeasonEpisode[],
  scope: CoverageScope,
): boolean {
  const fetched = new Set(episodes.map((ep) => ep.episode));
  // Exactly 1..count: an episode past the count (TMDB added one after the snapshot) moves the end.
  if (scope.count <= 0 || fetched.size !== scope.count) return false;
  for (let episode = 1; episode <= scope.count; episode++) {
    if (!fetched.has(episode)) return false;
  }
  const named = episodes
    .filter((ep) => !ep.title || scope.season === 0 || !hasVarietyExtraMarker(ep.title))
    .toSorted((a, b) => a.episode - b.episode)
    .map((ep) => (ep.title ? episodeInstallment({ index: ep.episode, title: ep.title }) : null));
  return named.at(-1) == null && !named.some((n) => n !== null && n.number > scope.count);
}

/** Air dates of the collection's broadcasts in scope (extras left out), earliest first. */
function broadcastDates(info: CollectionInfo, scope: CoverageScope): string[] {
  return info.featureEpisodes
    .filter(
      (ep) =>
        ep.index >= scope.targetStart &&
        ep.index <= scope.targetEnd &&
        ep.airDate &&
        !isVarietyExtraEpisode(ep),
    )
    .map((ep) => ep.airDate!.slice(0, 10))
    .toSorted();
}

/** Whether the collection's first broadcast aired in `airYear`; true when either is unknown. */
function premieresIn(info: CollectionInfo, scope: CoverageScope, airYear: number | null): boolean {
  const premiere = broadcastDates(info, scope)[0];
  return airYear === null || !premiere || Number(premiere.slice(0, 4)) === airYear;
}

/** Whether a broadcast of the collection aired within days of `date`; true when undated. */
function airsWithCollection(info: CollectionInfo, scope: CoverageScope, date: string | null) {
  const dates = broadcastDates(info, scope);
  if (!date || dates.length === 0) return true;
  const at = Date.parse(date.slice(0, 10));
  return dates.some((d) => Math.abs(Date.parse(d) - at) <= SAME_BROADCAST_DAYS * 86_400_000);
}

/** Platform dates this long after a season's last broadcast are when it was put up, not aired. */
const UPLOADED_LATER_DAYS = 90;

/**
 * Whether every dated broadcast of the collection came long after the season's last dated
 * episode (#412): a platform listing an old season dates each entry by its upload (托马斯和他的朋友们
 * S21 aired in 2017, Youku dates it 2024), so its dates say nothing about which season it is.
 * False when either side is undated.
 */
function uploadedAfterSeason(
  info: CollectionInfo,
  scope: CoverageScope,
  episodes: readonly SeasonEpisode[],
): boolean {
  const dates = broadcastDates(info, scope);
  const last = latestRegularAirDate(episodes, scope.season);
  return (
    dates.length > 0 &&
    last !== null &&
    Date.parse(dates[0]!) - Date.parse(last) > UPLOADED_LATER_DAYS * 86_400_000
  );
}

/** A label naming nothing but its episode number, once the collection's title is taken off. */
const NUMBERED_EPISODE_PATTERN = /^第\s*(\d{1,4})\s*集$/u;

/**
 * Whether a collection re-listed long after the season aired numbers its episodes as exactly this
 * whole season (#498): iQIYI re-listed 唐宫燕 (2013, TMDB S1 46 episodes) in 2025 as 「唐宫燕第1集」 …
 * 「唐宫燕第46集」, all dated 2025-05-21. Neither side names its episodes (TMDB 「第 1 集」), so no title
 * reaches the finale, and the upload dates place nothing; the platform's own numbering is the
 * evidence. Kept narrow, because a count alone cannot tell seasons or cuts apart:
 * - a whole-season claim on a regular season the collection cannot be confused with another of:
 *   the catalog has no other regular season, or the collection's title names this one (a title
 *   naming another season always fails);
 * - the catalog lists the whole season, 1..count, every episode dated and none an extra, its
 *   finale aired at least FINISHED_SEASON_DAYS before the check, so no more episodes are coming;
 * - the collection, within the segment's range, has exactly `count` entries, none an extra, each
 *   labelled only 第N集 (bar the collection's title) with one number, together 1..count: a partial
 *   cut (豆瓣's 30-episode version), a longer or shorter version, or a gap or duplicate fails;
 * - where the catalog gives runtimes, each entry runs one episode's (ONE_EPISODE_RUNTIME_RATIO).
 * The caller further requires every platform date to come long after the season
 * (`uploadedAfterSeason`), so this only replaces dates that say nothing, never dates that disagree.
 */
function numberedThroughFinale(
  info: CollectionInfo,
  scope: CoverageScope,
  episodes: readonly SeasonEpisode[],
  catalog: CatalogEvidence,
): boolean {
  const { season, count } = scope;
  if (scope.prefixEnd !== null || season <= 0 || count < 2 || isVarietyExtraCollection(info.title))
    return false;
  const regularSeasons = catalog.seasons.filter((s) => s.season > 0);
  const onlySeason = regularSeasons.length === 1 && regularSeasons[0]!.season === season;
  const named = titleSeasonNumber(info.title);
  // A title naming another season contradicts the claim, even when the catalog has one season.
  if (named !== null ? named !== season : !onlySeason) return false;
  const sorted = episodes.toSorted((a, b) => a.episode - b.episode);
  if (
    sorted.length !== count ||
    sorted.some(
      (ep, i) =>
        ep.episode !== i + 1 || !ep.airDate || (!!ep.title && hasVarietyExtraMarker(ep.title)),
    ) ||
    !finishedLongAgo(sorted.at(-1), catalog)
  )
    return false;
  const entries = info.featureEpisodes.filter(
    (ep) => ep.index >= scope.targetStart && ep.index <= scope.targetEnd,
  );
  if (entries.length !== count) return false;
  const numbers = new Set<number>();
  for (const ep of entries) {
    if (isVarietyExtraEpisode(ep)) return false;
    const labelled = new Set(
      [ep.title, ep.longTitle].flatMap((label) => {
        const match =
          label && withoutCollectionTitle(label, info.title).match(NUMBERED_EPISODE_PATTERN);
        return match ? [Number(match[1])] : [];
      }),
    );
    if (labelled.size !== 1) return false;
    numbers.add([...labelled][0]!);
  }
  if (numbers.size !== count || [...numbers].some((n) => n < 1 || n > count)) return false;
  const runtime = median(sorted.flatMap((ep) => (ep.runtimeMinutes ? [ep.runtimeMinutes] : [])));
  return (
    runtime === null ||
    entries.every((ep) => {
      const ratio = (ep.durationSeconds ?? 0) / 60 / runtime;
      return ratio >= ONE_EPISODE_RUNTIME_RATIO[0] && ratio <= ONE_EPISODE_RUNTIME_RATIO[1];
    })
  );
}

/** An episode TMDB lists with nothing but its number: no air date, no name beyond 第 N 集 / Episode N. */
export function isPlaceholderEpisode(ep: SeasonEpisode): boolean {
  if (ep.airDate !== null) return false;
  const title = (ep.title ?? "").normalize("NFKC").trim();
  return title === "" || /^(?:第\s*\d+\s*集|(?:episode|ep?)\s*\.?\s*\d+)$/iu.test(title);
}

/**
 * The season's episodes without the placeholders TMDB lists after its last broadcast, when the
 * season had finished by `catalog.checkedAt`: its last dated episode aired at least a year before,
 * or a later season premiered in an earlier year (#345). The list must be the whole season, 1..count,
 * and end in such placeholders after a dated episode, which becomes the finale. Otherwise null: the
 * count stands, as for a season still airing whose placeholders are episodes to come.
 */
function withoutTrailingPlaceholders(
  catalog: CatalogEvidence,
  season: number,
  count: number,
  episodes: readonly SeasonEpisode[],
): SeasonEpisode[] | null {
  const checkedAt = catalog.checkedAt ? Date.parse(catalog.checkedAt) : NaN;
  if (Number.isNaN(checkedAt) || count <= 0 || episodes.length !== count) return null;
  const sorted = episodes.toSorted((a, b) => a.episode - b.episode);
  if (sorted.some((ep, i) => ep.episode !== i + 1)) return null;
  let end = count;
  while (end > 0 && isPlaceholderEpisode(sorted[end - 1]!)) end--;
  const finale = sorted[end - 1];
  if (end === count || !finale?.airDate) return null;
  const finishedLongAgo =
    Date.parse(finale.airDate.slice(0, 10)) <= checkedAt - FINISHED_SEASON_DAYS * 86_400_000;
  const checkedYear = new Date(checkedAt).getUTCFullYear();
  const nextSeasonAired =
    season > 0 &&
    catalog.seasons.some((s) => s.season > season && s.airYear !== null && s.airYear < checkedYear);
  return finishedLongAgo || nextSeasonAired ? sorted.slice(0, end) : null;
}

/** Fewest broadcasts that show a season went on after the one episode its catalog lists. */
const STUB_MIN_BROADCASTS = 6;

/** Shortest entry, in seconds, that is a broadcast of such a season and no clip. */
const STUB_MIN_BROADCAST_SECONDS = 20 * 60;

/** Least share of the catalog episode's runtime an entry runs: a special cut into parts runs less. */
const STUB_MIN_RUNTIME_SHARE = 0.5;

/** The widest usual gap between two broadcasts, in days: a weekly show, give or take a day. */
const STUB_MAX_USUAL_GAP_DAYS = 8;

/** A collection title naming a part of a season (上半季, 下部, 第二部分, Part 2). */
const SEASON_PART_TITLE_PATTERN =
  /[上下前后]半|[上中下][季部篇辑]|第\s*[\d一二三四五六七八九十]+\s*(?:部|篇|辑|章)|[（(]\s*[上中下]\s*[)）]|\b(?:part|vol(?:ume)?)\b/iu;

/**
 * The season of a mapping that is one segment covering a whole regular season non-linearly from
 * episode 1 at position 1, open-ended, in the catalog's own numbering (or, with `anyBaseline`, in
 * another's); null for any other.
 */
function wholeSeasonClaim(
  segments: readonly SegmentInput[],
  catalog: CatalogEvidence,
  anyBaseline = false,
): number | null {
  const [segment] = segments;
  return segment &&
    segments.length === 1 &&
    segment.season > 0 &&
    segment.nonLinear &&
    (segment.episodeStart ?? 1) === 1 &&
    (segment.targetEpisodeStart ?? 1) === 1 &&
    segment.episodeEnd == null &&
    (anyBaseline || segment.baseline === catalog.namespace)
    ? segment.season
    : null;
}

/** The season a title names, a bare trailing number (「音浪合伙人2」) included; null for none. */
const namedSeason = (title: string) =>
  titleSeasonNumber(title) ?? titleSeasonSuffix(title)?.season ?? null;

/** Whether a collection's title names an extra cut, a clip or a part of a season. */
const namesNoWholeSeason = (title: string) =>
  isVarietyExtraCollection(title) ||
  TRAILER_OR_CLIP_PATTERN.test(title) ||
  SEASON_PART_TITLE_PATTERN.test(title);

/**
 * Whether the catalog lists only the first broadcast of a season that long finished, and the
 * collection carries on from it (#555): TMDB holds 音浪合伙人 S1 as 「第一期 2019-9-14」 alone, Youku
 * its 11 weekly broadcasts of 2019-09-14 … 2019-11-30. Such a list neither proves nor denies where
 * the season ends, and nothing here does: this only says the count of 1 is no evidence against the
 * collection. Whether its last entry is the finale is the review agent's to verify elsewhere
 * (`finaleReviewedSeasons`). Everything must hold:
 * - the only segment maps the whole regular season non-linearly from episode 1, open-ended, in the
 *   catalog's own numbering;
 * - the catalog counts and lists exactly one episode, a dated regular one that aired at least
 *   FINISHED_SEASON_DAYS before the check;
 * - the season cannot be confused with another: it is the catalog's only regular one or the
 *   collection's title names it, and the title names no other season, part of one or extra cut;
 * - the collection was read whole, holds at least STUB_MIN_BROADCASTS entries, none an extra, a
 *   trailer, a clip or another version's cut, each running at least STUB_MIN_BROADCAST_SECONDS and
 *   STUB_MIN_RUNTIME_SHARE of the catalog episode's runtime where listed; an entry labelled with
 *   its number (第N期, 第N集) sits at that position;
 * - the first aired within DATED_BROADCAST_DAYS of the catalog's episode, each later one on a later
 *   day, at a steady pace (daily to weekly) but for one skipped broadcast (音浪合伙人 on National
 *   Day), and the last at least FINISHED_SEASON_DAYS before the check.
 */
function continuesStubSeason(
  info: CollectionInfo,
  segments: readonly SegmentInput[],
  catalog: CatalogEvidence,
): boolean {
  const season = wholeSeasonClaim(segments, catalog);
  if (season === null) return false;
  const regularSeasons = catalog.seasons.filter((s) => s.season > 0);
  const listed = catalog.seasonEpisodes?.[season] ?? [];
  const [only] = listed;
  if (
    regularSeasons.find((s) => s.season === season)?.episodeCount !== 1 ||
    listed.length !== 1 ||
    only?.episode !== 1 ||
    !only.airDate ||
    (only.title && hasVarietyExtraMarker(only.title)) ||
    !finishedLongAgo(only, catalog)
  )
    return false;
  // A bare trailing number (「音浪合伙人2」) may name a season too: here that is enough to refuse.
  const named = namedSeason(info.title);
  if (
    (named !== null ? named !== season : regularSeasons.length !== 1) ||
    namesNoWholeSeason(info.title)
  )
    return false;
  const entries = wholeListing(info);
  if (
    !entries ||
    entries.length < STUB_MIN_BROADCASTS ||
    info.featureEpisodeCount !== entries.length ||
    entries.some((ep) => {
      if (otherVersionCut(ep, info.title)) return true;
      const seconds = ep.durationSeconds ?? 0;
      return (
        seconds < STUB_MIN_BROADCAST_SECONDS ||
        seconds < (only.runtimeMinutes ?? 0) * 60 * STUB_MIN_RUNTIME_SHARE ||
        [ep.title, ep.longTitle].some((label) => {
          if (!label) return false;
          const name = withoutCollectionTitle(label, info.title);
          // 第20190914期 is dated, not numbered (`broadcastInstallment`).
          const number = name.match(/^第\s*(?!(?:19|20)\d{6}\s*期)(\d+)\s*[集期]/u)?.[1];
          return PREVIEW_CLIP_PATTERN.test(name) || (!!number && Number(number) !== ep.index);
        })
      );
    })
  )
    return false;
  const dayMs = 86_400_000;
  const days = entries.map((ep) =>
    ep.airDate ? Date.parse(ep.airDate.slice(0, 10)) / dayMs : Number.NaN,
  );
  if (days.some(Number.isNaN)) return false;
  const gaps = days.slice(1).map((day, i) => day - days[i]!);
  const usual = median(gaps)!;
  const skipped = gaps.filter((gap) => gap > usual + 1);
  return (
    Math.abs(days[0]! - Date.parse(only.airDate.slice(0, 10)) / dayMs) <= DATED_BROADCAST_DAYS &&
    usual <= STUB_MAX_USUAL_GAP_DAYS &&
    gaps.every((gap) => gap >= 1 && gap <= 2 * usual + 1) &&
    skipped.length <= 1 &&
    days.at(-1)! <= Date.parse(catalog.checkedAt!) / dayMs - FINISHED_SEASON_DAYS
  );
}

/** A title giving nothing but the episode's own number: 「第 3 集」, 「Episode 3」. */
const BARE_EPISODE_TITLE_PATTERN = /^(?:第\s*(\d+)\s*集|episode\s*(\d+))$/iu;

/** Fewest entries of a short drama (短剧) released whole: fewer may be a special cut into parts. */
const SHORT_DRAMA_MIN_ENTRIES = 20;

/** Longest entry of a short drama, and longest runtime its catalog may list, in seconds. */
const SHORT_DRAMA_MAX_SECONDS = 5 * 60;

/** Days a whole release must have stood without another entry before it counts as complete. */
const SHORT_DRAMA_SETTLED_DAYS = 7;

/** The same limits for a drama of longer entries or a named first episode (`isSamePremiere`). */
const LONGER_SHORT_DRAMA_MAX_SECONDS = 10 * 60;
const LONGER_SHORT_DRAMA_SETTLED_DAYS = 30;

/**
 * What an episode's name may not say where it is to be a drama's opening episode: another position
 * in the run, a special, or the whole drama in one.
 */
const NOT_AN_OPENING_NAME =
  /\p{N}|第\s*[零一二三四五六七八九十百两]+|[上中下前后]\s*[集部篇]|全集|合集|完整|特[别別]|特典|番外|总集|總集|先导|大结局|大結局|结局|結局|完结|完結|收官|最终|最終|终[章集回]|終[章集回]|\b(?:episodes?|ep|parts?|chapter|vol(?:ume)?|finale?|ending|the\s+end|special|sp|ova|extra|bonus|recap|prologue|epilogue|complete|full|movie|compilation)\b/iu;

/**
 * Whether `episode`'s title is a name of its own that an opening episode may bear (「Four
 * Lifetimes」), not the name of the series, which TMDB gives a release of the whole work in one.
 */
function namesOpeningEpisode(title: string, catalog: CatalogEvidence): boolean {
  const name = title.normalize("NFKC").trim();
  const own = bareLabel(name);
  return (
    /\p{L}{2}/u.test(own) &&
    !NOT_AN_OPENING_NAME.test(name) &&
    !TRAILER_OR_CLIP_PATTERN.test(name) &&
    !PREVIEW_CLIP_PATTERN.test(name) &&
    !hasVarietyExtraMarker(name) &&
    ![catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])].some(
      (series) => series && bareLabel(series) === own,
    )
  );
}

/**
 * Whether a short drama's collection is, beyond doubt, the one whose first episode the catalog lists
 * (#662), for a drama that looks less like one than 昨夜灯暖 (#580): 聊斋之花烬, whose 20 entries run
 * 5:10 to 9:53 and whose lone TMDB episode, 2026-09-11, is named 「Four Lifetimes」. It is the
 * catalog's season 1; the collection bears exactly the catalog's title and the season's year;
 * the release is dated the very day of the catalog's episode; and that episode, where its runtime is
 * listed, runs as long as the collection's first entry.
 */
function isSamePremiere(
  info: CollectionInfo,
  catalog: CatalogEvidence,
  season: number,
  first: SeasonEpisode,
  entry: FeatureEpisode,
): boolean {
  const title = bareLabel(info.title);
  const airYear = catalog.seasons.find((s) => s.season === season)?.airYear ?? null;
  const seconds = entry.durationSeconds ?? 0;
  const runtime = (first.runtimeMinutes ?? 0) * 60;
  return (
    season === 1 &&
    title !== "" &&
    [catalog.title, catalog.originalTitle].some((own) => own && bareLabel(own) === title) &&
    airYear !== null &&
    info.year === airYear &&
    !!first.airDate &&
    entry.airDate?.slice(0, 10) === first.airDate.slice(0, 10) &&
    (runtime <= 0 ||
      Math.abs(runtime - seconds) <= Math.max(60, seconds * NAMED_SEASON_LENGTH_SPREAD))
  );
}

/**
 * Whether the catalog lists only the first episode of a short drama that the platform released
 * whole in one day (#580): TMDB holds 昨夜灯暖 S1 as 「第 1 集」, 2026-12-12, alone, iQIYI its 64
 * entries of one to four minutes, all put up that day. As for a lone first broadcast
 * (`continuesStubSeason`), this only says the count of 1 is no evidence against the collection;
 * that its last entry closes the drama (the page's 「共64集」) is the review agent's to verify
 * (`finaleReviewedSeasons`). Everything must hold:
 * - the only segment maps the whole of the catalog's only regular season non-linearly from episode
 *   1, open-ended. Media counted by Douban may claim it so in Douban's numbering: with one season,
 *   that reads the same in either;
 * - the catalog counts and lists exactly one episode, dated, bearing nothing but its number, and of
 *   a short drama's length where its runtime is listed;
 * - the collection's title names no other season, part of one or extra cut;
 * - the collection was read whole and holds at least SHORT_DRAMA_MIN_ENTRIES entries, each titled
 *   with its own position alone (第N集) and running at most SHORT_DRAMA_MAX_SECONDS;
 * - all of them went up on one day, within DATED_BROADCAST_DAYS of the catalog's episode and at
 *   least SHORT_DRAMA_SETTLED_DAYS before the check: a drama still being added to has later dates.
 *
 * Entries may run up to LONGER_SHORT_DRAMA_MAX_SECONDS, and the catalog's episode may have a name
 * (`namesOpeningEpisode`), where the two are shown to be one premiere (`isSamePremiere`) and the
 * release has stood LONGER_SHORT_DRAMA_SETTLED_DAYS (#662).
 */
function completesStubShortDrama(
  info: CollectionInfo,
  segments: readonly SegmentInput[],
  catalog: CatalogEvidence,
): boolean {
  const regularSeasons = catalog.seasons.filter((s) => s.season > 0);
  const [only] = regularSeasons;
  if (regularSeasons.length !== 1 || only?.episodeCount !== 1) return false;
  if (wholeSeasonClaim(segments, catalog, true) !== only.season) return false;
  const listed = catalog.seasonEpisodes?.[only.season] ?? [];
  const [first] = listed;
  const title = first?.title?.normalize("NFKC").trim().match(BARE_EPISODE_TITLE_PATTERN);
  if (
    listed.length !== 1 ||
    first?.episode !== 1 ||
    !first.airDate ||
    (title
      ? Number(title[1] ?? title[2]) !== 1
      : !first.title || !namesOpeningEpisode(first.title, catalog)) ||
    (first.runtimeMinutes ?? 0) * 60 > LONGER_SHORT_DRAMA_MAX_SECONDS
  )
    return false;
  const names = [info.title, ...(info.aliases ?? [])];
  if (
    names.some(
      (name) => (namedSeason(name) ?? only.season) !== only.season || namesNoWholeSeason(name),
    )
  )
    return false;
  const entries = wholeListing(info);
  if (
    !entries ||
    entries.length < SHORT_DRAMA_MIN_ENTRIES ||
    info.featureEpisodeCount !== entries.length ||
    entries.some((ep) => {
      const seconds = ep.durationSeconds ?? 0;
      return (
        seconds <= 0 ||
        seconds > LONGER_SHORT_DRAMA_MAX_SECONDS ||
        !ep.title ||
        [ep.title, ep.longTitle].some((label) => {
          if (!label) return false;
          const name = withoutCollectionTitle(label.normalize("NFKC").trim(), info.title);
          return Number(name.trim().match(BARE_EPISODE_TITLE_PATTERN)?.[1]) !== ep.index;
        })
      );
    })
  )
    return false;
  const longer =
    !title ||
    (first.runtimeMinutes ?? 0) * 60 > SHORT_DRAMA_MAX_SECONDS ||
    entries.some((ep) => ep.durationSeconds! > SHORT_DRAMA_MAX_SECONDS);
  if (longer && !isSamePremiere(info, catalog, only.season, first, entries[0]!)) return false;
  const released = entries[0]!.airDate?.slice(0, 10);
  if (!released || entries.some((ep) => ep.airDate?.slice(0, 10) !== released)) return false;
  const day = (date: string) => Date.parse(date.slice(0, 10)) / 86_400_000;
  const checkedAt = catalog.checkedAt ? day(catalog.checkedAt) : Number.NaN;
  return (
    Math.abs(day(released) - day(first.airDate)) <= DATED_BROADCAST_DAYS &&
    day(released) <=
      checkedAt - (longer ? LONGER_SHORT_DRAMA_SETTLED_DAYS : SHORT_DRAMA_SETTLED_DAYS)
  );
}

/** Fewest entries of a named season released whole (`completesStubNamedSeason`). */
const NAMED_SEASON_MIN_ENTRIES = 20;

/** Shortest entry of such a season, in seconds, and how far each may run from the usual length. */
const NAMED_SEASON_MIN_SECONDS = 5 * 60;
const NAMED_SEASON_LENGTH_SPREAD = 0.25;

/** Days such a collection must have stood without another entry. */
const NAMED_SEASON_SETTLED_DAYS = 30;

/** A season name giving its number alone: 「第 10 季」, 「Season 10」. */
const NUMBERED_SEASON_NAME_PATTERN =
  /^(?:第[\d零一二三四五六七八九十百]+[季部期]|season\d+|s\d+)$/u;

/** A label's letters and digits alone, in one spelling. */
const bareLabel = (label: string) =>
  label
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

/** The position an entry's label gives itself: 「大头带你看中国 第39集」, 「… 第1季 39」, 「39」. */
const labelledPosition = (label: string) => {
  const text = label.normalize("NFKC").trim();
  const number = text.match(/第\s*(\d+)\s*[集话話回]/u)?.[1] ?? text.match(/(?:^|\s)(\d+)$/u)?.[1];
  return number ? Number(number) : null;
};

/**
 * Whether the catalog lists only the first episode of a long finished season that has a name of
 * its own, and the collection is titled with that name (#621): TMDB holds 新大头儿子和小头爸爸 S10
 * 「带你看中国」 as 「第 1 集」, 2024-12-20, alone, each platform its 40 stories of 13 minutes, put up
 * whole months later. As for a lone first broadcast (`continuesStubSeason`), this only says the
 * count of 1 is no evidence against the collection; that its last entry closes the season is the
 * review agent's to verify (`finaleReviewedSeasons`). Everything must hold:
 * - the only segment maps the whole regular season non-linearly from episode 1, open-ended, in the
 *   catalog's own numbering;
 * - the catalog counts and lists exactly one episode, bearing nothing but its number, that aired at
 *   least FINISHED_SEASON_DAYS before the check;
 * - the season's name says more than a number, and no other season's name holds it or is held in it;
 * - the collection's title, and each alias, is a title of the series followed by that name, with at
 *   most the number of this season or 1 (「…带你看中国 第1季」: the name's own first) after it;
 * - the collection was read whole and holds at least NAMED_SEASON_MIN_ENTRIES entries, none an
 *   extra, a trailer, a clip or another version's cut, each labelled with no other position than
 *   its own, running at least NAMED_SEASON_MIN_SECONDS and about as long as the others and as the
 *   catalog's episode where listed; no two share a story name;
 * - no entry is dated before the catalog's episode or within NAMED_SEASON_SETTLED_DAYS of the check.
 *   Platforms put such a season up at any time, so the dates prove nothing more.
 */
function completesStubNamedSeason(
  info: CollectionInfo,
  segments: readonly SegmentInput[],
  catalog: CatalogEvidence,
): boolean {
  const season = wholeSeasonClaim(segments, catalog);
  if (season === null) return false;
  const regularSeasons = catalog.seasons.filter((s) => s.season > 0);
  const listed = catalog.seasonEpisodes?.[season] ?? [];
  const [only] = listed;
  const bareTitle = only?.title?.normalize("NFKC").trim().match(BARE_EPISODE_TITLE_PATTERN);
  if (
    regularSeasons.find((s) => s.season === season)?.episodeCount !== 1 ||
    listed.length !== 1 ||
    only?.episode !== 1 ||
    !only.airDate ||
    Number(bareTitle?.[1] ?? bareTitle?.[2]) !== 1 ||
    !finishedLongAgo(only, catalog)
  )
    return false;
  const name = bareLabel(catalog.seasonNames?.[season] ?? "");
  if (name.length < 2 || !/\p{L}{2}/u.test(name) || NUMBERED_SEASON_NAME_PATTERN.test(name))
    return false;
  const series = [catalog.title, catalog.originalTitle, ...(catalog.aliases ?? [])]
    .flatMap((title) => (title ? [bareLabel(title)] : []))
    .filter(Boolean);
  // A series title standing in for the season's name tells it from no other season.
  if (series.some((title) => title.includes(name))) return false;
  const others = Object.entries(catalog.seasonNames ?? {}).filter(([n]) => Number(n) !== season);
  if (
    others.some(([, other]) => {
      const own = bareLabel(other);
      return own !== "" && (own.includes(name) || name.includes(own));
    })
  )
    return false;
  const titlesSeason = (label: string) => {
    const title = bareLabel(label);
    return series.some((own) => {
      if (!title.startsWith(own + name)) return false;
      const rest = title.slice(own.length + name.length);
      const number = titleSeasonNumber(rest);
      return (
        rest === "" ||
        (/^第[\d一二三四五六七八九十]+季$/u.test(rest) && (number === 1 || number === season))
      );
    });
  };
  if (![info.title, ...(info.aliases ?? [])].every(titlesSeason)) return false;
  const entries = wholeListing(info);
  if (
    !entries ||
    entries.length < NAMED_SEASON_MIN_ENTRIES ||
    info.featureEpisodeCount !== entries.length
  )
    return false;
  const usual = median(entries.map((ep) => ep.durationSeconds ?? 0))!;
  const near = (seconds: number, length: number) =>
    Math.abs(seconds - length) <= length * NAMED_SEASON_LENGTH_SPREAD;
  if (only.runtimeMinutes && !near(usual, only.runtimeMinutes * 60)) return false;
  const day = (date: string) => Date.parse(date.slice(0, 10)) / 86_400_000;
  const premiere = day(only.airDate);
  const settled = day(catalog.checkedAt!) - NAMED_SEASON_SETTLED_DAYS;
  const stories = new Set<string>();
  return entries.every((ep) => {
    const seconds = ep.durationSeconds ?? 0;
    const labels = [ep.title, ep.longTitle].flatMap((label) =>
      label ? [withoutCollectionTitle(label, info.title)] : [],
    );
    const story = labels.map(bareLabel).join("\n");
    if (labels.length === 0 || stories.has(story)) return false;
    stories.add(story);
    return (
      seconds >= NAMED_SEASON_MIN_SECONDS &&
      near(seconds, usual) &&
      !otherVersionCut(ep, info.title) &&
      labels.every(
        (label) =>
          !PREVIEW_CLIP_PATTERN.test(label) && (labelledPosition(label) ?? ep.index) === ep.index,
      ) &&
      (!ep.airDate || (day(ep.airDate) >= premiere - 1 && day(ep.airDate) <= settled))
    );
  });
}

/** The days between two broadcasts of a weekly show: a missing week never fits. */
const WEEKLY_GAP_DAYS = [6, 8] as const;

/** A season runs at least this many times the broadcasts a truncated catalog lists of it. */
const TRUNCATED_MIN_BROADCASTS_RATIO = 1.5;

/**
 * Whether the catalog lists only the first broadcasts of a season that long finished, and the
 * collection carries on from them (#593): TMDB holds 这！就是灌篮 S6 as 「第 1 集」 … 「第 5 集」,
 * 2024-08-16 … 09-13, Youku its ten weekly broadcasts to 10-18, each as 「上：…」 and 「下：…」 among
 * extras. As for a lone first broadcast (`continuesStubSeason`), this only says the catalog's last
 * episode is no finale; whether the collection's is, the review agent verifies elsewhere
 * (`finaleReviewedSeasons`). Everything must hold:
 * - the mapping is one whole-season claim (`wholeSeasonClaim`);
 * - the catalog counts and lists exactly episodes 1..count, two or more, each dated and titled with
 *   its own number alone: a catalog naming its episodes can be compared by title;
 * - the collection's title or aliases name this season and none names another, or it is the only
 *   regular one; none names part of a season or an extra cut; and no later season may have started
 *   by the collection's last broadcast (one of unknown year may have);
 * - the collection was read whole and dates every entry in order. Beside extras labelled so and at
 *   most one entry in the week before the season (an unlabelled prologue), it holds only pairs of
 *   an 上 and the 下 right after it, aired the same day, each at least STUB_MIN_BROADCAST_SECONDS
 *   long and together STUB_MIN_RUNTIME_SHARE of the catalog episode's runtime where listed; a pair
 *   numbered (第N期上) bears its own place in the run;
 * - the pairs run weekly with no week missing, the first on exactly the catalog's dates, to at
 *   least STUB_MIN_BROADCASTS and TRUNCATED_MIN_BROADCASTS_RATIO times the catalog's count;
 * - the last aired at least FINISHED_SEASON_DAYS before the check, and no extra six days or more
 *   after it, which would go with a broadcast the collection lacks.
 */
function continuesTruncatedSeason(
  info: CollectionInfo,
  segments: readonly SegmentInput[],
  catalog: CatalogEvidence,
): boolean {
  const season = wholeSeasonClaim(segments, catalog);
  if (season === null) return false;
  const regularSeasons = catalog.seasons.filter((s) => s.season > 0);
  const count = regularSeasons.find((s) => s.season === season)?.episodeCount ?? 0;
  const listed = (catalog.seasonEpisodes?.[season] ?? []).toSorted((a, b) => a.episode - b.episode);
  if (
    count < 2 ||
    listed.length !== count ||
    listed.some((ep, i) => {
      const title = ep.title?.normalize("NFKC").trim().match(BARE_EPISODE_TITLE_PATTERN);
      return ep.episode !== i + 1 || !ep.airDate || Number(title?.[1] ?? title?.[2]) !== i + 1;
    })
  )
    return false;
  const names = [info.title, ...(info.aliases ?? [])];
  const named = names.map(namedSeason).filter((n) => n !== null);
  if (
    (named.length > 0 ? named.some((n) => n !== season) : regularSeasons.length !== 1) ||
    names.some(namesNoWholeSeason)
  )
    return false;
  const entries = info.featureEpisodes.toSorted((a, b) => a.index - b.index);
  const dayOf = (date: string | null | undefined) =>
    date ? Date.parse(date.slice(0, 10)) / 86_400_000 : Number.NaN;
  const days = entries.map((ep) => dayOf(ep.airDate));
  if (
    info.featureEpisodeCount !== entries.length ||
    entries.some((ep, i) => ep.index !== i + 1) ||
    days.some((day, i) => Number.isNaN(day) || (i > 0 && day < days[i - 1]!))
  )
    return false;
  /** Whether an entry is the `half` of the season's `number`-th broadcast, and no clip of it. */
  const isHalf = (ep: FeatureEpisode | undefined, half: "上" | "下", number: number) =>
    !!ep &&
    !isVarietyExtraEpisode(ep) &&
    (ep.durationSeconds ?? 0) >= STUB_MIN_BROADCAST_SECONDS &&
    leadingPart(ep.title ?? "", info.title) === half &&
    [ep.title, ep.longTitle].every(
      (label) =>
        !label ||
        (["", half].includes(leadingPart(label, info.title)) &&
          (leadingNumber(label, info.title) ?? number) === number &&
          !PREVIEW_CLIP_PATTERN.test(label)),
    );
  const premiere = dayOf(listed[0]!.airDate);
  const broadcasts: number[] = [];
  let prologues = 0;
  for (let i = 0; i < entries.length; i++) {
    const ep = entries[i]!;
    if (isVarietyExtraEpisode(ep)) continue;
    const day = days[i]!;
    if (day < premiere) {
      const unlabelled = [ep.title, ep.longTitle].every(
        (label) =>
          !label ||
          (leadingPart(label, info.title) === "" && leadingNumber(label, info.title) === null),
      );
      if (!unlabelled || day < premiere - 7 || ++prologues > 1) return false;
      continue;
    }
    const lower = entries[i + 1];
    const number = broadcasts.length + 1;
    if (!isHalf(ep, "上", number) || !isHalf(lower, "下", number) || days[i + 1] !== day)
      return false;
    const runtime = listed[number - 1]?.runtimeMinutes ?? 0;
    if (ep.durationSeconds! + lower!.durationSeconds! < runtime * 60 * STUB_MIN_RUNTIME_SHARE)
      return false;
    broadcasts.push(day);
    i++;
  }
  const last = broadcasts.at(-1);
  if (
    last === undefined ||
    broadcasts.length < Math.max(STUB_MIN_BROADCASTS, count * TRUNCATED_MIN_BROADCASTS_RATIO) ||
    listed.some((ep, i) => dayOf(ep.airDate) !== broadcasts[i]) ||
    broadcasts.some((day, i) => {
      const gap = i > 0 ? day - broadcasts[i - 1]! : WEEKLY_GAP_DAYS[0];
      return gap < WEEKLY_GAP_DAYS[0] || gap > WEEKLY_GAP_DAYS[1];
    }) ||
    days.at(-1)! >= last + WEEKLY_GAP_DAYS[0]
  )
    return false;
  const lastYear = new Date(last * 86_400_000).getUTCFullYear();
  const checkedAt = catalog.checkedAt ? Date.parse(catalog.checkedAt) / 86_400_000 : Number.NaN;
  return (
    last <= checkedAt - FINISHED_SEASON_DAYS &&
    !regularSeasons.some((s) => s.season > season && (s.airYear === null || s.airYear <= lastYear))
  );
}

/**
 * Whether the collection holds more broadcasts in scope than the one episode its catalog season
 * lists (#557). That episode is then the season's first broadcast, not its finale, so matching it
 * (「第1期」 on both sides) reaches no finale. Installments count by their number, so the parts of
 * one are one broadcast; so are entries naming only their part (上：… and 下：…), each part once,
 * which first complete an installment lacking that part (第1期上：… and 下：…).
 * Extras, trailers, clips and other versions' cuts count for nothing.
 */
function runsPastLoneEpisode(info: CollectionInfo, scope: CoverageScope): boolean {
  let unlabelled = 0;
  const installments = new Map<number, Set<string>>();
  const loneParts = new Map<string, number>();
  for (const entry of info.featureEpisodes) {
    if (
      entry.index < scope.targetStart ||
      entry.index > scope.targetEnd ||
      isVarietyExtraEpisode(entry) ||
      otherVersionCut(entry, info.title) ||
      [entry.title, entry.longTitle].some((label) => label && TRAILER_OR_CLIP_PATTERN.test(label))
    )
      continue;
    const installment = episodeInstallment(entry);
    const part = entryPartMarker(entry);
    if (installment)
      installments.set(
        installment.number,
        (installments.get(installment.number) ?? new Set()).add(part),
      );
    else if (part === "") unlabelled++;
    else loneParts.set(part, (loneParts.get(part) ?? 0) + 1);
  }
  const beyondInstallments = [...loneParts].map(
    ([part, count]) =>
      count - [...installments.values()].filter((own) => !own.has("") && !own.has(part)).length,
  );
  return unlabelled + installments.size + Math.max(0, ...beyondInstallments) > 1;
}

/** Whether the collection's broadcast installments in scope are exactly 第1期..第`count`期. */
function installmentsRunTo(info: CollectionInfo, scope: CoverageScope, count: number): boolean {
  const numbers = new Set(
    info.featureEpisodes
      .filter((ep) => ep.index >= scope.targetStart && ep.index <= scope.targetEnd)
      .flatMap((ep) => {
        const installment = episodeInstallment(ep);
        return installment ? [installment.number] : [];
      }),
  );
  return numbers.size === count && Math.max(...numbers) === count;
}

export function seasonCoverageConflict(
  catalog: CatalogEvidence,
  info: CollectionInfo,
  segments: readonly SegmentInput[],
): Pick<EvidenceGateConflict, "code" | "message"> | null {
  for (let scope of seasonCoverageScopes(catalog, info.namespace, segments)) {
    // A season the catalog counts and lists no episode in has no finale to reach (#495).
    if (scope.count <= 0 && catalog.seasonsListingNoEpisodes?.includes(scope.season)) continue;
    // Its first broadcast (#555, a short drama's #580, #662, a named season's #621) or first few (#593) alone do not say where the season ends either;
    // the review agent, which read elsewhere that the collection's last entry closes it, does.
    if (
      catalog.finaleReviewedSeasons?.includes(scope.season) &&
      (continuesStubSeason(info, segments, catalog) ||
        completesStubShortDrama(info, segments, catalog) ||
        completesStubNamedSeason(info, segments, catalog) ||
        continuesTruncatedSeason(info, segments, catalog))
    )
      continue;
    const sameBaseline = segments.every(
      (s) => s.season !== scope.season || s.baseline === catalog.namespace,
    );
    // Segments counted in another baseline (Douban-counted media that confirmed a TMDB ID) still
    // claim this whole season when they run open from episode 1: that reads the same in any
    // numbering, so the catalog's episodes and count can verify its finale (#269). An explicit
    // end counted elsewhere says nothing about this catalog's season.
    const counted = sameBaseline || (scope.prefixEnd === null && scope.openEnded);
    let episodes = counted ? (catalog.seasonEpisodes?.[scope.season] ?? []) : [];
    // A finished season ends at its last broadcast, not at TMDB's placeholders after it (#345),
    // unless the collection's installments run exactly to the count with them: then TMDB left the
    // titles and dates of broadcasts out, as it does for 王牌对王牌 S2's last three (#391).
    const aired = withoutTrailingPlaceholders(catalog, scope.season, scope.count, episodes);
    if (aired && !installmentsRunTo(info, scope, scope.count)) {
      episodes = aired;
      scope = { ...scope, count: aired.length };
    }
    const {
      finale,
      matchedEpisode,
      finalePeriod,
      reachesFinale,
      byCount,
      manyStories,
      datedParts,
    } = matchesSeasonEpisodes(info, episodes, scope, catalog);
    if (scope.prefixEnd === null) {
      const airYear = catalog.seasons.find((s) => s.season === scope.season)?.airYear ?? null;
      // The season number came from another numbering, so the collection must show it is this
      // season: its broadcast (not an extra cut such as 纯享版) premiering in the season's year,
      // and a finale found in the episode list airing within days of the collection's entry, so
      // another season with the same installments is not taken for it.
      // A collection counted against the season (#412), or matched to it three stories or more an
      // entry with its title naming the season (#443), is this season; dates the platform gave it
      // long after the season aired are uploads, so they need not match.
      // A collection so dated whose own 第N集 numbers run exactly 1..count of the season's only
      // candidate (#498) is this season through its finale too: `relisted` stands in for both the
      // season and the finale, and only where the platform's dates say nothing.
      const afterSeason = uploadedAfterSeason(info, scope, episodes);
      const relisted = afterSeason && numberedThroughFinale(info, scope, episodes, catalog);
      const uploaded =
        ((byCount || (manyStories && titleSeasonNumber(info.title) === scope.season)) &&
          afterSeason) ||
        relisted;
      const sameSeason =
        sameBaseline ||
        (!isVarietyExtraCollection(info.title) && (premieresIn(info, scope, airYear) || uploaded));
      const byList =
        (sameBaseline && datedParts) ||
        relisted ||
        (reachesFinale &&
          (sameBaseline || airsWithCollection(info, scope, finale?.airDate ?? null) || uploaded));
      // Installments against the count, only where the review saw the season: listed without
      // episodes, or with a whole episode list that does not say which installment ends it
      // (第一回, 特辑). A list that names its finale's installment, or that the review saw only
      // part of, decides alone. A list's dated finale must air within days of the collection's
      // entry, as for byList, so another season of the same year and count is not taken for it
      // (#277); an undated one leaves the count alone to decide.
      const byInstallments =
        counted &&
        ((episodes.length === 0 && catalog.seasonsWithoutEpisodeList?.includes(scope.season)) ||
          (catalog.reviewedSeasons?.includes(scope.season) &&
            listLeavesFinaleUnnamed(episodes, scope) &&
            airsWithCollection(info, scope, finale?.airDate ?? null))) &&
        installmentsReachFinale(info, scope, airYear, (dates) =>
          partsSettled(dates, catalog, latestRegularAirDate(episodes, scope.season)),
        );
      // One listed episode closes the season only where the collection holds that broadcast alone.
      const pastLoneEpisode =
        scope.openEnded &&
        scope.season > 0 &&
        scope.count === 1 &&
        runsPastLoneEpisode(info, scope);
      if (!sameSeason || pastLoneEpisode || (!byList && !byInstallments))
        return {
          code: "season_finale_unverified",
          message: `${info.canonicalId} has no verified coverage through season ${scope.season}'s final broadcast. Submit only the verified episode range.`,
        };
    } else if (reachesFinale && finale && finale.episode > scope.prefixEnd) {
      return {
        code: "partial_segment_spans_full_season",
        message: `${info.canonicalId} matches season ${scope.season} episode ${finale.episode}${finalePeriod === null ? "" : ` (第${finalePeriod}期)`}, beyond 1..${scope.prefixEnd}. If the collection covers the complete season with different episode numbering, use a whole-season nonLinear segment.`,
      };
    } else if (matchedEpisode > scope.prefixEnd) {
      return {
        code: "partial_segment_outside_prefix",
        message: `${info.canonicalId} reaches season ${scope.season} episode ${matchedEpisode}, beyond 1..${scope.prefixEnd}. Submit the verified finite range, using nonLinear when numbering differs.`,
      };
    }
  }
  return null;
}
