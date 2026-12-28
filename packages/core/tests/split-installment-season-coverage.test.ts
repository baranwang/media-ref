import { describe, expect, test } from "vite-plus/test";
import type { SegmentInput } from "@media-ref/client";
import { evaluateEvidenceGate, type CatalogEvidence, type CollectionInfo } from "../src/index.ts";
import { seasonCoverageConflict, type SeasonEpisode } from "../src/season-coverage.ts";
import fixtures from "./fixtures/season-coverage/this-is-dunk.json" with { type: "json" };

const UNVERIFIED = "season_finale_unverified";

/** 这！就是灌篮: Youku's and TMDB's lists (tmdb:tv:112441), read 2026-12-28. */
const youkuS4 = fixtures.youkuS4 as CollectionInfo;
const youkuS6 = fixtures.youkuS6 as CollectionInfo;
const tmdbS4: readonly SeasonEpisode[] = fixtures.tmdbS4;
const tmdbS6: readonly SeasonEpisode[] = fixtures.tmdbS6;
type Entry = CollectionInfo["featureEpisodes"][number];

const seasons = [
  { season: 0, airYear: 2023, episodeCount: 5 },
  { season: 1, airYear: 2018, episodeCount: 12 },
  { season: 2, airYear: 2019, episodeCount: 12 },
  { season: 3, airYear: 2020, episodeCount: 10 },
  { season: 4, airYear: 2021, episodeCount: 10 },
  { season: 5, airYear: 2023, episodeCount: 10 },
  { season: 6, airYear: 2024, episodeCount: 5 },
];
const catalogOf = (
  season: number,
  episodes: readonly SeasonEpisode[],
  overrides: Partial<CatalogEvidence> = {},
): CatalogEvidence => ({
  namespace: "tmdb",
  canonicalId: "tv:112441",
  mediaType: "tv",
  title: "这！就是灌篮",
  originalTitle: "这！就是灌篮",
  aliases: [],
  year: 2018,
  seasons: seasons.map((s) => (s.season === season ? { ...s, episodeCount: episodes.length } : s)),
  seasonEpisodes: { [season]: [...episodes] },
  checkedAt: "2026-12-28T09:36:44Z",
  externalIds: { tmdb: "tv:112441" },
  reviewedSeasons: [season],
  ...overrides,
});
const whole = (season: number) => ({
  season,
  episodeStart: 1,
  episodeEnd: null,
  targetEpisodeStart: 1,
  baseline: "tmdb" as const,
  nonLinear: true,
});
/** The collection with other entries, renumbered from 1. */
const listing = (
  info: CollectionInfo,
  entries: readonly Entry[],
  overrides: Partial<CollectionInfo> = {},
): CollectionInfo => ({
  ...info,
  featureEpisodeCount: entries.length,
  featureEpisodes: entries.map((ep, i) => ({ ...ep, index: i + 1 })),
  ...overrides,
});
const without = (info: CollectionInfo, ...drop: number[]) =>
  listing(
    info,
    info.featureEpisodes.filter((ep) => !drop.includes(ep.index)),
  );
const changed = (info: CollectionInfo, index: number, change: Partial<Entry>) =>
  listing(
    info,
    info.featureEpisodes.map((ep) => (ep.index === index ? { ...ep, ...change } : ep)),
  );

describe("a catalog title joining both halves of an installment (#592)", () => {
  const check = (
    collection: CollectionInfo = youkuS4,
    episodes: readonly SeasonEpisode[] = tmdbS4,
    segments: readonly SegmentInput[] = [whole(4)],
    overrides: Partial<CatalogEvidence> = {},
  ) =>
    seasonCoverageConflict(catalogOf(4, episodes, overrides), collection, segments)?.code ?? null;
  const retitled = (episode: number, title: string) =>
    tmdbS4.map((ep) => (ep.episode === episode ? { ...ep, title } : ep));

  test("这！就是灌篮 S4: both halves of every installment reach the finale", () => {
    expect(check()).toBeNull();
    const gate = evaluateEvidenceGate({
      catalog: catalogOf(4, tmdbS4),
      collection: youkuS4,
      segments: [{ ...whole(4), needsReview: false }],
    });
    expect(gate.conflicts.map((c) => c.code)).not.toContain(UNVERIFIED);
  });

  test("halves also numbered with their own installment hold", () => {
    const numbered = youkuS4.featureEpisodes.map((ep) =>
      ep.index === 46 || ep.index === 47 ? { ...ep, title: `第10期 ${ep.title}` } : ep,
    );
    expect(check(listing(youkuS4, numbered))).toBeNull();
  });

  test("a missing half or installment is refused", () => {
    expect(check(without(youkuS4, 47))).toBe(UNVERIFIED);
    expect(check(without(youkuS4, 46))).toBe(UNVERIFIED);
    expect(check(without(youkuS4, 46, 47))).toBe(UNVERIFIED);
    expect(check(without(youkuS4, 23))).toBe(UNVERIFIED);
    expect(check(listing(youkuS4, youkuS4.featureEpisodes.slice(0, 46)))).toBe(UNVERIFIED);
  });

  test("a clip or preview carrying a half's name is not that half", () => {
    const { longTitle, title } = youkuS4.featureEpisodes[46]!;
    for (const change of [
      { durationSeconds: 60 },
      { durationSeconds: null },
      { longTitle: "下：总决赛预告片段" },
      { title: `${title} 预告` },
      { longTitle: `${longTitle ?? title} 片段` },
    ])
      expect(check(changed(youkuS4, 47, change))).toBe(UNVERIFIED);
  });

  test("halves of different installments, or named otherwise, are refused", () => {
    const upper9 = youkuS4.featureEpisodes[39]!.title!;
    const lower10 = youkuS4.featureEpisodes[46]!.title!;
    for (const [index, title] of [
      [46, upper9],
      [47, "下：另一场比赛的最后时刻"],
      [47, "下：曹芳的嘴"],
      [47, `上：${lower10.slice(2)}`],
      [47, `第9期 ${lower10}`],
      [47, lower10.slice(2)],
      [47, `加更：${lower10.slice(2)}`],
    ] as const)
      expect(check(changed(youkuS4, index, { title }))).toBe(UNVERIFIED);
    // The catalog's own halves naming two installments, one half twice, or the wrong number.
    for (const title of [
      "第9期：上：朱松玮来袭 最后的战役；第10期：下：曹芳的嘴 米兰的拼与追梦的心",
      "第10期：上：朱松玮来袭 最后的战役；第10期：上：曹芳的嘴 米兰的拼与追梦的心",
      "第11期：上：朱松玮来袭 最后的战役；第11期：下：曹芳的嘴 米兰的拼与追梦的心",
      "第10期：上：朱松玮来袭 最后的战役",
      "第10期：上：大结局；第10期：下：收官",
    ])
      expect(check(youkuS4, retitled(10, title))).toBe(UNVERIFIED);
  });

  test("halves apart, reversed or out of the catalog's order are refused", () => {
    const [upper, lower] = [youkuS4.featureEpisodes[45]!, youkuS4.featureEpisodes[46]!];
    const rest = youkuS4.featureEpisodes.filter((ep) => ep !== upper && ep !== lower);
    expect(check(listing(youkuS4, [...rest, lower, upper]))).toBe(UNVERIFIED);
    expect(check(listing(youkuS4, [upper, ...rest, lower]))).toBe(UNVERIFIED);
    expect(check(listing(youkuS4, [upper, lower, ...rest]))).toBe(UNVERIFIED);
  });

  test("another work, an extra cut, or a season whose finale has not aired is refused", () => {
    expect(check(listing(youkuS6, youkuS6.featureEpisodes))).toBe(UNVERIFIED);
    expect(check({ ...youkuS4, title: "这！就是灌篮 第四季 纯享版" })).toBe(UNVERIFIED);
    expect(check(youkuS4, tmdbS4, [whole(4)], { checkedAt: "2021-10-28T04:00:00Z" })).toBe(
      UNVERIFIED,
    );
    expect(check(youkuS4, tmdbS4.slice(0, 9), [whole(4)], { seasons })).toBe(UNVERIFIED);
  });
});

describe("a catalog season cut off after its first broadcasts (#593)", () => {
  const reviewed = { finaleReviewedSeasons: [6] };
  const check = (
    collection: CollectionInfo = youkuS6,
    overrides: Partial<CatalogEvidence> = {},
    episodes: readonly SeasonEpisode[] = tmdbS6,
    segments: readonly SegmentInput[] = [whole(6)],
  ) =>
    seasonCoverageConflict(
      catalogOf(6, episodes, { ...reviewed, ...overrides }),
      collection,
      segments,
    )?.code ?? null;
  const day = (date: string, add: number) =>
    new Date(Date.parse(date) + add * 86_400_000).toISOString().slice(0, 10);
  /** The catalog listing the first `count` of the ten weekly broadcasts. */
  const listed = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      episode: i + 1,
      title: `第 ${i + 1} 集`,
      airDate: day("2024-08-16", 7 * i),
    }));

  test("这！就是灌篮 S6: the finale the review verified holds for the ten broadcasts", () => {
    expect(check()).toBeNull();
  });

  test("without the review's verification the gate still reports the finale", () => {
    expect(check(youkuS6, { finaleReviewedSeasons: undefined })).toBe(UNVERIFIED);
    expect(check(youkuS6, { finaleReviewedSeasons: [5] })).toBe(UNVERIFIED);
    const gate = evaluateEvidenceGate({
      catalog: catalogOf(6, tmdbS6),
      collection: youkuS6,
      segments: [{ ...whole(6), needsReview: false }],
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.conflicts.map((c) => c.code)).toEqual([UNVERIFIED]);
  });

  test("any mapping but the one whole-season claim is refused", () => {
    for (const change of [{ targetEpisodeStart: 2 }, { baseline: "douban" as const }])
      expect(check(youkuS6, {}, tmdbS6, [{ ...whole(6), ...change }])).toBe(UNVERIFIED);
    const special = { ...whole(0), episodeEnd: 1, nonLinear: false };
    expect(check(youkuS6, {}, tmdbS6, [whole(6), special])).toBe(UNVERIFIED);
  });

  test("a complete catalog, or one nearly so, with an incomplete platform is refused", () => {
    // Ten catalog episodes; the platform stops after eight broadcasts.
    const eight = listing(youkuS6, youkuS6.featureEpisodes.slice(0, 38));
    expect(check(eight, {}, listed(10))).toBe(UNVERIFIED);
    expect(check(youkuS6, {}, listed(10))).toBe(UNVERIFIED);
    expect(check(youkuS6, {}, listed(9))).toBe(UNVERIFIED);
    // The platform holds only what the catalog lists.
    const five = listing(youkuS6, youkuS6.featureEpisodes.slice(0, 26));
    expect(check(five)).toBe(UNVERIFIED);
  });

  test("a catalog that names or misdates its episodes, or lists them otherwise than counted, is refused", () => {
    const other = (episode: number, change: Partial<SeasonEpisode>) =>
      tmdbS6.map((ep) => (ep.episode === episode ? { ...ep, ...change } : ep));
    for (const episodes of [
      other(5, { title: "巅峰对决" }),
      other(5, { title: "第 10 集" }),
      other(5, { title: null }),
      other(5, { airDate: null }),
      other(5, { airDate: "2024-09-14" }),
      other(1, { airDate: "2024-08-11" }),
      other(5, { episode: 6 }),
    ])
      expect(check(youkuS6, {}, episodes)).toBe(UNVERIFIED);
    expect(check(youkuS6, { seasons })).toBeNull();
    const counted = seasons.map((s) => (s.season === 6 ? { ...s, episodeCount: 10 } : s));
    expect(check(youkuS6, { seasons: counted })).toBe(UNVERIFIED);
  });

  test("a season still airing, or finished within the year, is refused", () => {
    expect(check(youkuS6, { checkedAt: "2024-10-20T00:00:00Z" })).toBe(UNVERIFIED);
    expect(check(youkuS6, { checkedAt: "2025-10-01T00:00:00Z" })).toBe(UNVERIFIED);
    expect(check(youkuS6, { checkedAt: undefined })).toBe(UNVERIFIED);
  });

  test("a platform missing a half or a week is refused", () => {
    for (const drop of [[44], [43], [23], [8], [31, 32], [2, 3], [31, 32, 33, 34]])
      expect(check(without(youkuS6, ...drop))).toBe(UNVERIFIED);
    // The last broadcast gone, its extras of a week later left behind.
    expect(check(without(youkuS6, 43, 44))).toBe(UNVERIFIED);
    // A list read only in part.
    expect(check({ ...youkuS6, featureEpisodeCount: null })).toBe(UNVERIFIED);
    expect(check({ ...youkuS6, featureEpisodeCount: 47 })).toBe(UNVERIFIED);
  });

  test("an entry that is neither an extra nor a half of its broadcast is refused", () => {
    for (const change of [
      { title: "巅峰对决！杨鸣率队捍卫家乡荣耀" },
      { title: "上：巅峰对决！杨鸣率队捍卫家乡荣耀" },
      { title: "第9期下：巅峰对决！" },
      { title: "下：巅峰对决精彩看点" },
      { longTitle: "第10期上" },
      { durationSeconds: 600 },
      { durationSeconds: null },
      { airDate: null },
      { airDate: "2024-10-19" },
    ])
      expect(check(changed(youkuS6, 44, change))).toBe(UNVERIFIED);
    expect(check(changed(youkuS6, 44, { title: "第10期下：巅峰对决！" }))).toBeNull();
    expect(check(changed(youkuS6, 45, { title: "最终决战！超燃赛事" }))).toBe(UNVERIFIED);
    // A prologue is one unlabelled entry in the week before.
    expect(check(without(youkuS6, 1))).toBeNull();
    expect(check(changed(youkuS6, 1, { airDate: "2024-07-11" }))).toBe(UNVERIFIED);
    expect(check(changed(youkuS6, 1, { title: "下：村BA奇葩集结！" }))).toBe(UNVERIFIED);
    const twice = [youkuS6.featureEpisodes[0]!, ...youkuS6.featureEpisodes];
    expect(check(listing(youkuS6, twice))).toBe(UNVERIFIED);
  });

  test("entries much shorter than the catalog's runtime are refused", () => {
    const timed = (runtimeMinutes: number) => tmdbS6.map((ep) => ({ ...ep, runtimeMinutes }));
    expect(check(youkuS6, {}, timed(120))).toBeNull();
    expect(check(youkuS6, {}, timed(300))).toBe(UNVERIFIED);
  });

  test("a collection not naming this season, or naming another, part of one or a cut, is refused", () => {
    expect(check({ ...youkuS6, aliases: [] })).toBe(UNVERIFIED);
    expect(check({ ...youkuS6, aliases: ["灌篮6", "这！就是灌篮 第五季"] })).toBe(UNVERIFIED);
    for (const title of ["这！就是灌篮 第五季", "这！就是灌篮6 上半季", "这！就是灌篮6 纯享版"])
      expect(check({ ...youkuS6, title })).toBe(UNVERIFIED);
    const only = [{ season: 6, airYear: 2024, episodeCount: 5 }];
    expect(check({ ...youkuS6, aliases: [] }, { seasons: only })).toBeNull();
  });

  test("a later season the collection may run into is refused", () => {
    const later = (airYear: number | null) => ({
      seasons: [...seasons, { season: 7, airYear, episodeCount: 5 }],
    });
    expect(check(youkuS6, later(2024))).toBe(UNVERIFIED);
    expect(check(youkuS6, later(null))).toBe(UNVERIFIED);
    expect(check(youkuS6, later(2026))).toBeNull();
  });
});
