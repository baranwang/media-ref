import { describe, expect, test } from "vite-plus/test";
import {
  namedPartSeason,
  placeCatalogEntryByPremiere,
  placeCatalogEntrySeasonWithTmdb,
} from "../src/duplicate-merge-policy.ts";

// #596: 豆瓣 37246676 「亚森·罗宾 第四季」 (Lupin Season 4, 2026, 8 集) is Part 4. tv:96677 lists Part
// 1 and 2 as S1, 「Part 3」 as S2 and 「Part 4」 as S3, and has no season 4.
const TMDB = [
  { season: 0, episodeCount: 2, airYear: 2021 },
  { season: 1, episodeCount: 10, airYear: 2021 },
  { season: 2, episodeCount: 7, airYear: 2023 },
  { season: 3, episodeCount: 8, airYear: 2026 },
];
const NAMES = (names: Record<number, string> = {}) => ({
  names: { 0: "特别篇", 1: "第 1 季", 2: "Part 3", 3: "Part 4", ...names },
  seriesTitles: ["Lupin"],
});
const entry = (
  title = "亚森·罗宾 第四季",
  originalTitle: string | null = "Lupin Season 4",
  episodeCount = 8,
  airYear = 2026,
) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
  originalTitle,
});
const premiere = (season: number, firstEpisode = 1, date = "2026-10-23") => ({
  season,
  firstEpisode,
  premiereDate: date,
  airDate: date,
});

describe("a season named by its part (#596)", () => {
  test.each([
    ["Part 4", entry()],
    ["part 4", entry()],
    ["第 4 部分", entry()],
    ["第四部分", entry()],
    ["Part 4", entry("亚森·罗宾 第四季", null)],
    ["Part 4", entry("亚森·罗宾 第四季", "Lupin")],
  ])("S3 「%s」 is the title's season 4", (name, source) => {
    expect(namedPartSeason(source, TMDB, NAMES({ 3: name }))).toBe(3);
  });

  test.each<[string, Parameters<typeof namedPartSeason>]>([
    ["no names", [entry(), TMDB, null]],
    ["another part's name", [entry(), TMDB, NAMES({ 3: "Part 5" })]],
    ["a name with more in it", [entry(), TMDB, NAMES({ 3: "Part 4: Finale" })]],
    ["two seasons of the name", [entry(), TMDB, NAMES({ 2: "Part 4" })]],
    [
      "a season 4 on TMDB",
      [entry(), [...TMDB, { season: 4, episodeCount: 8, airYear: 2026 }], NAMES()],
    ],
    [
      "an undated season 4 on TMDB",
      [entry(), [...TMDB, { season: 4, episodeCount: 0, airYear: null }], NAMES()],
    ],
    ["another count", [entry(undefined, undefined, 7), TMDB, NAMES()]],
    ["an unknown count", [entry(undefined, undefined, 0), TMDB, NAMES()]],
    ["another year", [entry(undefined, undefined, 8, 2025), TMDB, NAMES()]],
    ["titles naming two seasons", [entry(undefined, "Lupin Season 3"), TMDB, NAMES()]],
    ["a bare number", [entry("亚森·罗宾4", "Lupin 4"), TMDB, NAMES()]],
    ["a part of a season", [entry("亚森·罗宾 第四季 Part 2", null), TMDB, NAMES()]],
  ])("%s places nothing", (_name, args) => {
    expect(namedPartSeason(...args)).toBeNull();
  });

  test("a premiere on that season's first episode places it, one on another season is a conflict", () => {
    expect(placeCatalogEntryByPremiere(entry(), TMDB, premiere(3), NAMES())).toMatchObject({
      placement: { season: 3, rule: "premiere_date" },
    });
    expect(
      placeCatalogEntryByPremiere(entry(), TMDB, premiere(2, 1, "2023-10-05"), NAMES()),
    ).toMatchObject({
      refused: { reason: "premiere_title_season_conflict", details: { titleSeason: 4 } },
    });
    expect(
      placeCatalogEntryByPremiere(entry(), TMDB, premiere(3), NAMES({ 3: "Part 5" })),
    ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
    // Douban files that season's first episode under another subject.
    expect(
      placeCatalogEntryByPremiere(entry(), TMDB, { ...premiere(3), imdbConflict: "1000" }, NAMES()),
    ).toMatchObject({ refused: { reason: "premiere_imdb_conflict" } });
  });

  const target = (seasons = TMDB) => ({ baseline: "tmdb" as const, title: "Lupin", seasons });

  test("without a premiere the part's name places it, on a parent that lists S3 or takes it", () => {
    expect(placeCatalogEntrySeasonWithTmdb(entry(), target(), TMDB, NAMES())).toMatchObject({
      placement: { season: 3, rule: "same_year_and_count" },
      seasons: null,
    });
    expect(
      placeCatalogEntrySeasonWithTmdb(entry(), target(TMDB.slice(0, 3)), TMDB, NAMES()),
    ).toMatchObject({ placement: { season: 3 }, seasons: TMDB });
  });

  test("a premiere further into a season, or a parent listing S3 otherwise, places nothing", () => {
    for (const at of [premiere(2, 3, "2023-10-19"), premiere(3, 2, "2026-10-30")])
      expect(
        placeCatalogEntrySeasonWithTmdb(entry(), target(), TMDB, NAMES(), at).placement,
      ).toBeNull();
    const stale = [...TMDB.slice(0, 3), { season: 3, episodeCount: 5, airYear: 2026 }];
    expect(
      placeCatalogEntrySeasonWithTmdb(entry(), target(stale), TMDB, NAMES()).placement,
    ).toBeNull();
    // Without the series' TMDB ID held, confirmed, there is no TMDB season to go by.
    expect(placeCatalogEntrySeasonWithTmdb(entry(), target(), null).placement).toBeNull();
  });
});
