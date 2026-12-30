import { describe, expect, test } from "vite-plus/test";
import type { SegmentInput } from "@media-ref/client";
import type { CatalogEvidence, CollectionInfo } from "../src/index.ts";
import { seasonCoverageConflict } from "../src/season-coverage.ts";

const UNVERIFIED = "season_finale_unverified";
type Entry = CollectionInfo["featureEpisodes"][number];

/** 40 entries, labelled as the platform labels them; lengths and dates as read 2026-12-30. */
const forty = (label: (n: number) => Partial<Entry>, airDate: string | null): Entry[] =>
  Array.from({ length: 40 }, (_, i) => ({
    index: i + 1,
    title: "",
    durationSeconds: i === 1 ? 810 : 780,
    airDate,
    ...label(i + 1),
  }));
const two = (n: number) => String(n).padStart(2, "0");
const collectionOf = (
  namespace: CollectionInfo["namespace"],
  canonicalId: string,
  title: string,
  featureEpisodes: Entry[],
  overrides: Partial<CollectionInfo> = {},
): CollectionInfo => ({
  namespace,
  canonicalId,
  title,
  year: 2025,
  mediaType: "tv",
  featureEpisodeCount: featureEpisodes.length,
  featureEpisodes,
  ...overrides,
});
const youkuTitle = "新大头儿子和小头爸爸——带你看中国";
const bilibiliTitle = "新大头儿子和小头爸爸 带你看中国 第1季";
const tencentTitle = "《新大头儿子和小头爸爸带你看中国》第一季";
const samples = [
  collectionOf(
    "iqiyi",
    "8718439786571801",
    "新大头儿子和小头爸爸——带你看中国 第1季",
    forty(
      (n) => ({
        title: `大头带你看中国 第${n}集`,
        longTitle: `大头带你看中国 第${n}集 故事${n}`,
        airDate: n === 1 ? "2025-01-18" : "2025-01-16",
      }),
      null,
    ),
  ),
  collectionOf(
    "bilibili",
    "ss124948",
    bilibiliTitle,
    forty((n) => ({ title: `${n}`, longTitle: `${bilibiliTitle} ${two(n)}` }), "2025-12-25"),
    { aliases: ["新大头儿子和小头爸爸 带你看中国"] },
  ),
  collectionOf(
    "tencent",
    "mzc00200wu0ylxk",
    tencentTitle,
    forty((n) => ({ title: two(n), longTitle: `${tencentTitle} 第${two(n)}话` }), null),
  ),
  collectionOf(
    "youku",
    "bbbe908c676d4ae59052",
    youkuTitle,
    forty((n) => ({ title: `故事${n}号` }), "2025-04-12"),
  ),
];
const youku = samples[3]!;

/** TMDB tv:88954 S10 「带你看中国」 lists 「第 1 集」 alone. */
const listed = { episode: 1, title: "第 1 集", airDate: "2024-12-20" };
const catalogOf = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
  namespace: "tmdb",
  canonicalId: "tv:88954",
  mediaType: "tv",
  title: "新大头儿子和小头爸爸",
  originalTitle: "新大头儿子和小头爸爸",
  aliases: [],
  year: 2013,
  seasons: [
    { season: 1, airYear: 2013, episodeCount: 52 },
    { season: 9, airYear: 2024, episodeCount: 1 },
    { season: 10, airYear: 2024, episodeCount: 1 },
  ],
  seasonNames: { 1: "第 1 季", 9: "第 9 季", 10: "带你看中国" },
  seasonEpisodes: { 10: [listed] },
  checkedAt: "2026-12-30T21:00:00Z",
  externalIds: { tmdb: "tv:88954" },
  reviewedSeasons: [10],
  finaleReviewedSeasons: [10],
  ...overrides,
});
const wholeSeason: SegmentInput = {
  season: 10,
  episodeStart: 1,
  episodeEnd: null,
  targetEpisodeStart: 1,
  baseline: "tmdb",
  nonLinear: true,
};
const check = (
  collection: CollectionInfo = youku,
  catalog: CatalogEvidence = catalogOf(),
  segments: readonly SegmentInput[] = [wholeSeason],
) => seasonCoverageConflict(catalog, collection, segments)?.code ?? null;
const entriesOf = (featureEpisodes: Entry[], overrides: Partial<CollectionInfo> = {}) => ({
  ...youku,
  featureEpisodes,
  featureEpisodeCount: featureEpisodes.length,
  ...overrides,
});
const changed = (index: number, change: Partial<Entry>) =>
  entriesOf(youku.featureEpisodes.map((ep) => (ep.index === index ? { ...ep, ...change } : ep)));

describe("a named catalog season listing only its first episode (#621)", () => {
  test.each(samples.map((sample) => [sample.namespace, sample] as const))(
    "新大头儿子和小头爸爸——带你看中国 on %s passes with the finale the review verified",
    (_, sample) => {
      expect(check(sample)).toBeNull();
      expect(check(sample, catalogOf({ finaleReviewedSeasons: undefined }))).toBe(UNVERIFIED);
    },
  );

  test("only the whole season in the catalog's numbering may be claimed", () => {
    for (const change of [
      { season: 9 },
      { episodeEnd: 40 },
      { targetEpisodeStart: 2 },
      { baseline: "douban" as const },
    ])
      expect(check(youku, catalogOf(), [{ ...wholeSeason, ...change }])).toBe(UNVERIFIED);
  });

  test("a title that is not exactly the series and the season's name is refused", () => {
    for (const title of [
      "新大头儿子和小头爸爸",
      "带你看中国",
      "新大头儿子和小头爸爸 第10季",
      "新大头儿子和小头爸爸——带你看中国 第2季",
      "新大头儿子和小头爸爸——带你看中国 上半季",
      "新大头儿子和小头爸爸——带你看中国 解说",
      "新大头儿子和小头爸爸——带你看世界",
      "棉花糖和云朵妈妈——带你看中国",
    ])
      expect(check({ ...youku, title }), title).toBe(UNVERIFIED);
    expect(check({ ...youku, aliases: ["新大头儿子和小头爸爸——带你看中国 第2季"] })).toBe(
      UNVERIFIED,
    );
  });

  test("a season name that does not tell the season apart is refused", () => {
    const names = (seasonNames: Record<number, string> | undefined) =>
      check(youku, catalogOf({ seasonNames }));
    expect(names(undefined)).toBe(UNVERIFIED);
    expect(names({ 10: "第 10 季" })).toBe(UNVERIFIED);
    expect(names({ 9: "带你看中国 第一部", 10: "带你看中国" })).toBe(UNVERIFIED);
    expect(
      check(
        { ...youku, title: "新大头儿子和小头爸爸 第10季" },
        catalogOf({ seasonNames: { 10: "第 10 季" } }),
      ),
    ).toBe(UNVERIFIED);
    expect(check(youku, catalogOf({ title: youkuTitle }))).toBe(UNVERIFIED);
  });

  test("a season the catalog lists more of, names a story of, or that is recent is refused", () => {
    const season = (episode: object) => catalogOf({ seasonEpisodes: { 10: [episode as never] } });
    expect(check(youku, season({ ...listed, airDate: "2026-06-20" }))).toBe(UNVERIFIED);
    expect(check(youku, season({ ...listed, airDate: null }))).toBe(UNVERIFIED);
    expect(check(youku, season({ ...listed, title: "特别节目" }))).toBe(UNVERIFIED);
    expect(check(youku, season({ ...listed, runtimeMinutes: 25 }))).toBe(UNVERIFIED);
    expect(check(youku, season({ ...listed, runtimeMinutes: 13 }))).toBeNull();
  });

  test("a short, partly read, still growing or mixed collection is refused", () => {
    const all = youku.featureEpisodes;
    expect(check(entriesOf(all.slice(0, 19)))).toBe(UNVERIFIED);
    expect(check(entriesOf(all.filter((ep) => ep.index !== 20)))).toBe(UNVERIFIED);
    expect(check({ ...youku, featureEpisodeCount: 52 })).toBe(UNVERIFIED);
    expect(check(changed(40, { airDate: "2026-12-20" }))).toBe(UNVERIFIED);
    expect(check(changed(1, { airDate: "2024-11-01" }))).toBe(UNVERIFIED);
    expect(check(changed(40, { durationSeconds: 90 }))).toBe(UNVERIFIED);
    expect(check(changed(40, { durationSeconds: 1500 }))).toBe(UNVERIFIED);
    expect(check(changed(40, { durationSeconds: undefined }))).toBe(UNVERIFIED);
    expect(check(changed(40, { title: "花絮 主创见面" }))).toBe(UNVERIFIED);
    expect(check(changed(40, { title: "故事39号" }))).toBe(UNVERIFIED);
    expect(check(changed(40, { title: "大头带你看中国 第41集" }))).toBe(UNVERIFIED);
  });
});
