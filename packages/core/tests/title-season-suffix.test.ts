import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeasonWithTmdb,
  placeTargetCatalogEntryOnTmdb,
  titleSeasonNumber,
  titleSeasonSuffix,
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

describe("a season number at the end of a title (#325, #326)", () => {
  test("splits bare numbers, ordinals, roman numerals and 第N季 off the title", () => {
    expect(titleSeasonSuffix("深夜食堂3")).toEqual({
      base: "深夜食堂",
      season: 3,
      explicit: false,
    });
    expect(titleSeasonSuffix("半妖倾城2")).toEqual({
      base: "半妖倾城",
      season: 2,
      explicit: false,
    });
    expect(titleSeasonSuffix("ライアーゲーム2")).toMatchObject({
      base: "ライアーゲーム",
      season: 2,
    });
    expect(titleSeasonSuffix("古畑任三郎 3rd season")).toEqual({
      base: "古畑任三郎",
      season: 3,
      explicit: true,
    });
    expect(titleSeasonSuffix("某剧Ⅱ")).toMatchObject({ base: "某剧", season: 2, explicit: false });
    expect(titleSeasonSuffix("Example III")).toMatchObject({ base: "Example", season: 3 });
    expect(titleSeasonSuffix("翘胡子猫爸 第二季")).toEqual({
      base: "翘胡子猫爸",
      season: 2,
      explicit: true,
    });
    expect(titleSeasonSuffix("Example Season 4")).toMatchObject({ base: "Example", season: 4 });
  });

  test("a title that is only a number, or ends in a longer one, names no season", () => {
    expect(titleSeasonSuffix("2046")).toBeNull();
    expect(titleSeasonSuffix("1917")).toBeNull();
    expect(titleSeasonSuffix("银翼杀手2049")).toBeNull();
    expect(titleSeasonSuffix("某剧")).toBeNull();
    expect(titleSeasonSuffix(null)).toBeNull();
  });

  test("only a suffix that says 「season」 is a season a title names by itself", () => {
    expect(titleSeasonNumber("古畑任三郎 3rd season")).toBe(3);
    expect(titleSeasonNumber("翘胡子猫爸 第二季")).toBe(2);
    expect(titleSeasonNumber("半妖倾城2")).toBeNull();
    expect(titleSeasonNumber("某剧Ⅱ")).toBeNull();
  });
});

// #325: the parent is the later season's Douban entry and holds the series' TMDB ID; the source
// is the first season, of the same year and count. Both TMDB seasons agree with either entry.
const MAOBA_TMDB: Season[] = [
  { season: 1, episodeCount: 30, airYear: 2023 },
  { season: 2, episodeCount: 30, airYear: 2023 },
];
const BANYAO_TMDB: Season[] = [
  { season: 1, episodeCount: 20, airYear: 2016 },
  { season: 2, episodeCount: 20, airYear: 2016 },
];

describe("a later-season parent whose own season 1 matches TMDB's S1 (#325)", () => {
  test("the parent's own entry moves to the season its title names; the source takes S1", () => {
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("翘胡子猫爸 第一季", 30, 2023),
        entry("翘胡子猫爸 第二季", 30, 2023),
        MAOBA_TMDB,
      ),
    ).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: MAOBA_TMDB,
      targetPlacement: { season: 2, rule: "same_year_and_count" },
    });
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("半妖倾城", 20, 2016),
        entry("半妖倾城2", 20, 2016),
        BANYAO_TMDB,
      ),
    ).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: BANYAO_TMDB,
      targetPlacement: { season: 2, rule: "same_year_and_count" },
    });
    expect(placeTargetCatalogEntryOnTmdb(entry("半妖倾城2", 20, 2016), BANYAO_TMDB)).toEqual({
      season: 2,
      rule: "same_year_and_count",
    });
  });

  test("a parent naming no season keeps its own season 1, as before", () => {
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("半妖倾城 重制", 20, 2016),
        entry("半妖倾城", 20, 2016),
        BANYAO_TMDB,
      ),
    ).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: null,
      targetPlacement: null,
    });
  });

  test("a bare number TMDB's season of that number doesn't confirm is no season", () => {
    // Another year, another count, a count too small, or no such season.
    expect(placeTargetCatalogEntryOnTmdb(entry("半妖倾城2", 20, 2017), BANYAO_TMDB)).toBeNull();
    expect(placeTargetCatalogEntryOnTmdb(entry("半妖倾城2", 40, 2016), BANYAO_TMDB)).toBeNull();
    expect(placeTargetCatalogEntryOnTmdb(entry("半妖倾城3", 20, 2016), BANYAO_TMDB)).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(entry("某剧2", 2, 2016), [
        { season: 1, episodeCount: 2, airYear: 2016 },
        { season: 2, episodeCount: 2, airYear: 2016 },
      ]),
    ).toBeNull();
    // A bare number never takes a split or one-more count, which only 「第N季」 does.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("某剧2", 10, 2016), [
        { season: 1, episodeCount: 10, airYear: 2015 },
        { season: 2, episodeCount: 20, airYear: 2016 },
      ]),
    ).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(entry("某剧 第二季", 10, 2016), [
        { season: 1, episodeCount: 10, airYear: 2015 },
        { season: 2, episodeCount: 20, airYear: 2016 },
      ]),
    ).toMatchObject({ season: 2, rule: "split_episodes" });
    // 「2046」 names no season at all.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("2046", 10, 2004), [
        { season: 46, episodeCount: 10, airYear: 2004 },
      ]),
    ).toBeNull();
  });

  test("the parent's named season in another year or count still leaves the source unplaced", () => {
    const none = { placement: null, seasons: null, targetPlacement: null };
    // TMDB's S2 aired in 2017: the parent's title names no season TMDB confirms, so its own S1
    // stays and the source lands on it, as before (the merge then reports the conflict).
    const otherYear: Season[] = [
      { season: 1, episodeCount: 20, airYear: 2016 },
      { season: 2, episodeCount: 20, airYear: 2017 },
    ];
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("半妖倾城", 20, 2016),
        entry("半妖倾城2", 20, 2016),
        otherYear,
      ),
    ).toEqual({ ...none, placement: { season: 1, rule: "same_year_and_count" } });
    // The source names the very season the parent's own entry takes: never moved beside it.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("翘胡子猫爸 第二季", 30, 2023),
        entry("翘胡子猫爸 第二季", 30, 2023),
        MAOBA_TMDB,
      ),
    ).toEqual(none);
    // Three same-year seasons of that count: the source's season is still not clear.
    expect(
      placeCatalogEntrySeasonWithTmdb(entry("半妖倾城", 20, 2016), entry("半妖倾城2", 20, 2016), [
        ...BANYAO_TMDB,
        { season: 3, episodeCount: 20, airYear: 2016 },
      ]),
    ).toEqual(none);
  });
});
