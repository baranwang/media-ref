import type { FeatureEpisode } from "./types.ts";

/**
 * Variety collections list every broadcast part ("第1期上", "第1期下", …) next to extras such as
 * 加更, 纯享, 陪看 or 训练室 that platforms still flag as full episodes. Catalogs (TMDB) count only
 * the broadcast parts, so in a collection whose episodes are labelled "第N期…", only those
 * labels are feature episodes. Names vary endlessly, so this whitelists the label shape instead
 * of blacklisting extras.
 */

/** "第1期", "第1期上", "第1期 下", "第1期（上）", "第12期上(一)", then end, space or colon. */
const BROADCAST_LABEL_PATTERN =
  /^第\s*(\d+)\s*期\s*([上中下])?\s*(?:[（(]\s*([上中下一二三四五六七八九十])\s*[)）])?(?=$|[\s:：])/u;

/** Extras whose own label is "第N期：…" but whose other label names the extra (Mango TV). */
const EXTRA_PREFIX_PATTERN =
  /纯享|加更|加长|福利|训练|纪录|沉浸|悄悄话|陪看|夜聊|惩罚|花絮|彩蛋|幕后|直拍|抢先|超前|精编|看点|reaction/iu;

/**
 * A label opening with an extra's name. The name may be split in halves (TMDB's 「特别版上」「特别版下」
 * close 爸爸去哪儿 S6, which Mango TV drops from 一起出发吧 as an extra; #385).
 */
const VARIETY_EXTRA_MARKER_PATTERN =
  /^(?:第\s*\d+\s*[期集]\s*[上中下]?\s*[:：\s]*)?(?:(?:先导片?|纯享版?|加更[版篇]?|加长版|福利篇|陪看|预告片?|花絮|彩蛋|幕后|直拍|抢先版|超前版|精编版|特辑|特别[篇版]|番外篇?|衍生篇)[上中下]?(?=$|[\s:：（(\d])|(?:reaction|prologue|special|bonus|extra|recap)(?:\s+(?:episode|clip))?(?=$|\s*[:(-]))/iu;

/**
 * An add-on named after the installment it goes with, its name running straight on from 第N期 with
 * no half, part or separator between: TMDB's 「第10期大会员衍生未公开特辑」 and 「第3期大会员《为你读书》」
 * close 我是特优声 S1 after 「第10期（下）」 (#392). A broadcast 「第10期（下） 总决赛收官…」 or
 * 「第5期：合伙人整装待发营业啦」 sets its name apart, so it is not one.
 */
const INSTALLMENT_ADDON_PATTERN =
  /^第\s*\d+\s*期(?![\s:：（(上中下]|$)[^\s:：]*?(?:会员|衍生|特辑|未公开|营业|日记|彩排|加更|纯享|花絮|彩蛋|幕后)/u;

/**
 * A recurring add-on series named before a colon: 伦敦合伙人's 「超长营业：…」 and 「合伙人日记：…」 follow
 * each 「第N期：…」 on TMDB (#392).
 */
const ADDON_SERIES_PATTERN = /^[^\s:：第]{0,6}(?:日记|超长营业|加长营业)\s*[:：]/u;

/** A collection is broadcast-structured when at least this many episodes carry such a label. */
const MIN_BROADCAST_LABELS = 2;

function labels(episode: FeatureEpisode): string[] {
  return [episode.title, episode.longTitle].flatMap((l) => (l && l.trim() ? [l.trim()] : []));
}

export function isBroadcastLabel(label: string): boolean {
  return BROADCAST_LABEL_PATTERN.test(label.trim());
}

/** A broadcast installment and its part; a YYYYMMDD publication label is not an installment. */
export function broadcastInstallment(label: string): { number: number; part: string } | null {
  const match = label.trim().match(BROADCAST_LABEL_PATTERN);
  if (!match || /^(?:19|20)\d{6}$/u.test(match[1]!)) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0
    ? { number, part: `${match[2] ?? ""}${match[3] ?? ""}` }
    : null;
}

/** True when a catalog/platform episode title names a prologue, bonus, or extra clip. */
export function hasVarietyExtraMarker(label: string): boolean {
  return (
    VARIETY_EXTRA_MARKER_PATTERN.test(label) ||
    INSTALLMENT_ADDON_PATTERN.test(label) ||
    ADDON_SERIES_PATTERN.test(label)
  );
}

/** "01案：…", "第1案（上）": detective shows (Mango TV) number cases, the unit catalogs count. */
const CASE_LABEL_PATTERN = /^第?\s*(\d{1,3})\s*案(?=$|[\s:：（(])/u;

/** A collection title naming an extra cut of a show (纯享版, 加更, 精编 …) instead of its broadcast. */
export function isVarietyExtraCollection(title: string): boolean {
  return EXTRA_PREFIX_PATTERN.test(title);
}

/** A case's trailing part, "…（上）" or "…(二)". */
const CASE_PART_PATTERN = /[（(]\s*([上中下])?\s*([一二三四五六七八九十])?\s*[)）]\s*$/u;

/**
 * A story arc's trailing numeral, "沉默的三面羊II（上）", "北方慢车谜案Ⅲ": a Mango TV case may run
 * over several arcs, or an arc over several cases, so it is not a part by itself.
 */
const CASE_ARC_PATTERN =
  /(?<![A-Za-z])(I{1,3}|IV|V|Ⅰ|Ⅱ|Ⅲ|Ⅳ|Ⅴ)\s*(?:[（(]\s*[上中下一二三四五六七八九十]+\s*[)）])?\s*$/u;

const CHINESE_NUMERALS = "一二三四五六七八九十";

/**
 * The numbered part a broadcastInstallment part names under `half` ("上" or "" for none): "上二" is
 * part 2 of 上, "三" part 3 of the whole installment; null for any other part.
 */
export function numberedPart(part: string, half: "" | "上" | "中" | "下"): number | null {
  if (part.length !== half.length + 1 || !part.startsWith(half)) return null;
  const number = CHINESE_NUMERALS.indexOf(part.slice(half.length)) + 1;
  return number > 0 ? number : null;
}

/** Labelled as an extra (加更, 纯享, 超前彩蛋, 花絮 …) rather than a broadcast. */
export function isVarietyExtraEpisode(episode: FeatureEpisode): boolean {
  return labels(episode).some(
    (l) => hasVarietyExtraMarker(l) || EXTRA_PREFIX_PATTERN.test(l.split(/[:：\s]/u, 1)[0] ?? ""),
  );
}

/** A headline's opening clause, 「沉浸式感受旋律里的烟火暖意」, then the punctuation that ends it. */
const IMMERSIVE_HEADLINE_PATTERN = /^沉浸式([^\s:：，,。！!？?、～~|｜（(]{4,})[，,。！!？?]/u;

/**
 * Whether an entry `isVarietyExtraEpisode` takes for an extra may instead be a broadcast whose
 * editorial headline merely opens with 「沉浸式」: Youku's 「沉浸式感受旋律里的烟火暖意！陈小春哽咽献唱
 * 粤语版《父亲》」 is the 11th broadcast of 国乐无双 (#622). Its only label must be a sentence, with no
 * name set apart by a colon or space, and name no extra or version (陪看, 纯享 … anywhere, 版 in the
 * opening clause). The words alone prove no broadcast: a caller must check its date and length too.
 */
export function isImmersiveHeadline(episode: FeatureEpisode): boolean {
  const [label, ...others] = labels(episode);
  if (!label || others.some((other) => other !== label) || /[:：\s]/u.test(label)) return false;
  const clause = label.match(IMMERSIVE_HEADLINE_PATTERN)?.[1];
  return (
    !!clause &&
    !clause.includes("版") &&
    !hasVarietyExtraMarker(label) &&
    !EXTRA_PREFIX_PATTERN.test(label.slice("沉浸式".length))
  );
}

/**
 * Whether an entry `isVarietyExtraEpisode` takes for an extra only because its name holds 「训练」 may be a
 * story so named: 「可可的小狗训练」 and the closing 「哈里森的训练时间」 of 恰恰特快车 S1 (#624). 训练室 and 训练营
 * stay extras, as does a name set apart by a colon or space. The words alone prove no episode: a
 * caller must check the collection's count and lengths too.
 */
export function isTrainingStory(episode: FeatureEpisode): boolean {
  const all = labels(episode);
  return (
    all.length > 0 &&
    all.every(
      (label) =>
        !/[:：\s]/u.test(label) &&
        !hasVarietyExtraMarker(label) &&
        !EXTRA_PREFIX_PATTERN.test(label.replace(/训练(?![室营])/gu, "")),
    )
  );
}

export interface EpisodeInstallment {
  number: number;
  /** 上, 中 or 下; "" when the label has none. */
  half: "" | "上" | "中" | "下";
  /** The numbered part, (一) = 1; null when the label has none. */
  part: number | null;
  /** A case's story-arc numeral (I, Ⅱ …), as written; null when the label has none. */
  arc: string | null;
}

/**
 * The broadcast installment an episode belongs to and its part, by its "第N期上(一)" or
 * "N案：…（上）" label; null for extras (加更, 纯享, 超前彩蛋 …) and for episodes without such a label.
 */
export function episodeInstallment(episode: FeatureEpisode): EpisodeInstallment | null {
  if (isVarietyExtraEpisode(episode)) return null;
  for (const label of labels(episode)) {
    const broadcast = broadcastInstallment(label);
    const caseNumber = Number(label.match(CASE_LABEL_PATTERN)?.[1]);
    const number = broadcast?.number ?? caseNumber;
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    const casePart = broadcast ? null : label.match(CASE_PART_PATTERN);
    const marks = broadcast ? broadcast.part : `${casePart?.[1] ?? ""}${casePart?.[2] ?? ""}`;
    const half = /^[上中下]/u.test(marks) ? (marks[0] as "上" | "中" | "下") : "";
    const numeral = marks.slice(half.length);
    return {
      number,
      half,
      part: numeral ? CHINESE_NUMERALS.indexOf(numeral) + 1 : null,
      arc: broadcast ? null : (label.match(CASE_ARC_PATTERN)?.[1] ?? null),
    };
  }
  return null;
}

/** Whether two or more episodes belong to one installment: 第1期(一) and 第1期(二), 01案（上）（下）. */
export function hasSplitInstallments(episodes: readonly FeatureEpisode[]): boolean {
  const seen = new Set<number>();
  for (const episode of episodes) {
    const number = episodeInstallment(episode)?.number;
    if (number === undefined) continue;
    if (seen.has(number)) return true;
    seen.add(number);
  }
  return false;
}

/**
 * An episode split into halves without an installment number of its own: "第1集：危机重重（上）",
 * "危机重重 上", "第2集：危机重重（下）" (Tencent numbers the halves on). The stem is what is left of
 * the label once the 第N集 prefix and the half are taken off.
 */
const SPLIT_HALF_PATTERN =
  /^(?:第\s*\d+\s*集\s*[:：]?\s*)?(.*?)\s*(?:[（(]\s*([上中下])\s*[集篇]?\s*[)）]|(?<=\s|集)([上中下])[集篇]?)$/u;

export interface EpisodeHalf {
  half: "上" | "中" | "下";
  /** The label without its 第N集 prefix and half, spaces removed; "" when nothing is left. */
  stem: string;
}

/**
 * The half an episode of a split installment is, by a "第N集：标题（上）" or "标题 下" label; null
 * for extras, for 第N期 / N案 installments (episodeInstallment reads those) and for unsplit labels.
 */
export function episodeHalf(episode: FeatureEpisode): EpisodeHalf | null {
  if (episodeInstallment(episode) !== null || isVarietyExtraEpisode(episode)) return null;
  for (const label of labels(episode)) {
    const match = label.match(SPLIT_HALF_PATTERN);
    if (!match) continue;
    return {
      half: (match[2] ?? match[3]) as EpisodeHalf["half"],
      stem: match[1]!.replace(/\s+/gu, ""),
    };
  }
  return null;
}

function isBroadcastEpisode(episode: FeatureEpisode): boolean {
  const all = labels(episode);
  return (
    all.some(isBroadcastLabel) &&
    !all.some((l) => EXTRA_PREFIX_PATTERN.test(l.split(/[:：\s]/u, 1)[0] ?? ""))
  );
}

/**
 * Keeps only broadcast parts when the collection is broadcast-structured, renumbering them from 1;
 * any other collection is returned unchanged.
 */
export function selectBroadcastEpisodes(episodes: readonly FeatureEpisode[]): FeatureEpisode[] {
  if (episodes.filter((ep) => labels(ep).some(isBroadcastLabel)).length < MIN_BROADCAST_LABELS) {
    return [...episodes];
  }
  return episodes.filter(isBroadcastEpisode).map((ep, i) => ({ ...ep, index: i + 1 }));
}
