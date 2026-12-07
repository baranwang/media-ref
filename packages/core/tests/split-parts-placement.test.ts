import { describe, expect, test } from "vite-plus/test";
import {
  holdsCatalogEntryInParts,
  isSplitEpisodeCount,
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  placeTargetCatalogEntryOnTmdb,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number };
const own = (episodeCount: number, airYear: number): Season[] => [
  { season: 1, episodeCount, airYear },
];
const entry = (title: string, episodeCount: number, airYear: number) => ({
  baseline: "douban" as const,
  seasons: own(episodeCount, airYear),
  title,
});
const split = (season: number, entryEpisodes: number) => ({
  season,
  rule: "split_episodes" as const,
  entryEpisodes,
});

// 「脱口秀和Ta的朋友们」 tv:261471 (#338): Tencent splits each 期 into 上/中/下, two or three parts,
// so TMDB counts 2–3 times Douban's 期. Season 0's 225 extras are left out.
const TALK_TMDB: Season[] = [
  { season: 1, episodeCount: 21, airYear: 2024 },
  { season: 2, episodeCount: 26, airYear: 2025 },
  { season: 3, episodeCount: 22, airYear: 2026 },
];
// The parent: 「第三季」's Douban entry 37817070 (10 期, 2026), holding the series' TMDB ID.
const TALK_S3 = entry("脱口秀和Ta的朋友们 第三季", 10, 2026);
const TALK_S2 = entry("脱口秀和Ta的朋友们 第二季", 12, 2025);
// The first season's Douban title names no season.
const TALK_S1 = entry("脱口秀和Ta的朋友们", 10, 2024);

describe("variety seasons TMDB splits into two or three parts per 期 (#338)", () => {
  test("a count from about twice the entry's to three times it is split; less is not", () => {
    expect(isSplitEpisodeCount(10, 21)).toBe(true);
    expect(isSplitEpisodeCount(10, 22)).toBe(true);
    expect(isSplitEpisodeCount(12, 26)).toBe(true);
    expect(isSplitEpisodeCount(10, 30)).toBe(true);
    expect(isSplitEpisodeCount(10, 19)).toBe(true);
    expect(isSplitEpisodeCount(10, 40)).toBe(true);
    // Short of twice: 「黑色五叶草 第二季」 (#312), 「种地吧」's 50 期 against 91.
    expect(isSplitEpisodeCount(24, 26)).toBe(false);
    expect(isSplitEpisodeCount(50, 91)).toBe(false);
    expect(isSplitEpisodeCount(10, 18)).toBe(false);
    // More than three times and no multiple.
    expect(isSplitEpisodeCount(10, 31)).toBe(false);
  });

  test("the parent's own 第三季 entry moves onto TMDB S3's 22 parts", () => {
    expect(placeTargetCatalogEntryOnTmdb(TALK_S3, TALK_TMDB)).toEqual(split(3, 10));
    // Another year, or a count short of twice, places nothing.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("脱口秀和Ta的朋友们 第三季", 10, 2025), TALK_TMDB),
    ).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(entry("脱口秀和Ta的朋友们 第三季", 12, 2026), TALK_TMDB),
    ).toBeNull();
  });

  test("第二季 lands on S2 and the unnamed first season on S1 beside the parent's entry on S3", () => {
    expect(placeCatalogEntrySeasonWithTmdb(TALK_S2, TALK_S3, TALK_TMDB)).toEqual({
      placement: split(2, 12),
      seasons: TALK_TMDB,
      targetPlacement: split(3, 10),
    });
    expect(placeCatalogEntrySeasonWithTmdb(TALK_S1, TALK_S3, TALK_TMDB)).toEqual({
      placement: split(1, 10),
      seasons: TALK_TMDB,
      targetPlacement: split(3, 10),
    });
  });

  test("once the parent holds TMDB's seasons and an entry in parts, the first season still lands", () => {
    const parent = { baseline: "douban" as const, seasons: TALK_TMDB, title: TALK_S3.title };
    expect(
      placeCatalogEntrySeasonWithTmdb(TALK_S1, { ...parent, countsInParts: true }, TALK_TMDB),
    ).toEqual({ placement: split(1, 10), seasons: null, targetPlacement: null });
    // Without an entry in parts, an entry naming no season needs an exact multiple, as before.
    expect(placeCatalogEntrySeasonWithTmdb(TALK_S1, parent, TALK_TMDB)).toEqual({
      placement: null,
      seasons: null,
      targetPlacement: null,
    });
  });

  test("an entry naming no season still needs a multiple when nothing shows the show is in parts", () => {
    // 「咒术回战」: 24 on Douban, two cours folded into TMDB S1's 47 (2020).
    expect(
      placeCatalogEntrySeason(entry("咒术回战", 24, 2020), {
        baseline: "tmdb",
        seasons: [
          { season: 1, episodeCount: 47, airYear: 2020 },
          { season: 2, episodeCount: 23, airYear: 2023 },
        ],
      }),
    ).toBeNull();
    // Beside a parent whose own entry TMDB counts one to one, nothing says the show is in parts.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("咒术回战", 24, 2020),
        entry("咒术回战 第二季", 23, 2023),
        [
          { season: 1, episodeCount: 47, airYear: 2020 },
          { season: 2, episodeCount: 23, airYear: 2023 },
        ],
      ),
    ).toEqual({ placement: null, seasons: null, targetPlacement: null });
    // Even in parts, a year with two regular seasons the count can't tell apart places nothing.
    expect(
      placeCatalogEntrySeason(TALK_S1, {
        baseline: "douban",
        seasons: [...TALK_TMDB, { season: 4, episodeCount: 21, airYear: 2024 }],
        countsInParts: true,
      }),
    ).toBeNull();
  });

  test("only a catalog entry mapped whole and non-linear in the media's baseline is one in parts", () => {
    const seasons = [{ season: 3, episodeCount: 22, airYear: 2026 }];
    const seg = {
      season: 3,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "douban" as const,
      nonLinear: true,
      needsReview: false,
    };
    expect(
      holdsCatalogEntryInParts([{ namespace: "douban", segments: [seg] }], "douban", seasons),
    ).toBe(true);
    // A platform collection, another baseline, a linear map, a part flagged for review.
    expect(
      holdsCatalogEntryInParts([{ namespace: "tencent", segments: [seg] }], "douban", seasons),
    ).toBe(false);
    expect(
      holdsCatalogEntryInParts([{ namespace: "douban", segments: [seg] }], "tmdb", seasons),
    ).toBe(false);
    expect(
      holdsCatalogEntryInParts(
        [{ namespace: "douban", segments: [{ ...seg, nonLinear: false }] }],
        "douban",
        seasons,
      ),
    ).toBe(false);
    expect(
      holdsCatalogEntryInParts(
        [{ namespace: "douban", segments: [{ ...seg, needsReview: true }] }],
        "douban",
        seasons,
      ),
    ).toBe(false);
    // A finite end covering the whole season counts; a non-linear prefix of it does not (#340).
    expect(
      holdsCatalogEntryInParts(
        [{ namespace: "douban", segments: [{ ...seg, episodeEnd: 22 }] }],
        "douban",
        seasons,
      ),
    ).toBe(true);
    expect(
      holdsCatalogEntryInParts(
        [{ namespace: "douban", segments: [{ ...seg, episodeEnd: 2 }] }],
        "douban",
        seasons,
      ),
    ).toBe(false);
  });
});
