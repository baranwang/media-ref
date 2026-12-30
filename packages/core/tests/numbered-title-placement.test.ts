import { describe, expect, test } from "vite-plus/test";
import {
  firstSeriesSeasonTitle,
  isTitleNumberedSeasonName,
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  titleBeforeBareSeasonNumber,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number | null };
const entry = (
  title: string,
  episodeCount: number,
  airYear: number,
  originalTitle: string | null = null,
) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
  originalTitle,
});

// tmdb:tv:334468: S1 from 2026-08-14, S2–S10 undated.
const SERIES = "觉醒伪神：神明弃我我自为神";
const COUNTS = [127, 139, 120, 152, 192, 192, 193, 213, 193, 200];
const SHENMING: Season[] = COUNTS.map((episodeCount, i) => ({
  season: i + 1,
  episodeCount,
  airYear: i === 0 ? 2026 : null,
}));
// Douban's 39092691: 200 集, from 2026-12-15.
const TENTH = entry(`${SERIES}10`, 200, 2026);
const parent = (over: { seasons?: Season[]; title?: string; confirmedSeries?: boolean } = {}) => ({
  baseline: "tmdb" as const,
  seasons: SHENMING,
  title: SERIES,
  confirmedSeries: true,
  ...over,
});
const placed = { season: 10, rule: "named_season_undated_count" };

describe("a bare number after the parent's own title, on an undated season (#586)", () => {
  test("觉醒伪神：神明弃我我自为神10 is S10 though S2–S9 are undated too", () => {
    expect(placeCatalogEntrySeason(TENTH, parent())).toEqual(placed);
    // As the merge places it: on the parent's TMDB seasons, not on S1 as one still airing.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        TENTH,
        { baseline: "tmdb", seasons: SHENMING, title: SERIES },
        SHENMING,
      ).placement,
    ).toEqual(placed);
    expect(
      placeCatalogEntrySeason(entry(`${SERIES} 10`, 200, 2026, `${SERIES} 10`), parent()),
    ).toEqual(placed);
  });

  test("the series, the title, the count and the years must all agree", () => {
    const season = (e: ReturnType<typeof entry>, over: Parameters<typeof parent>[0] = {}) => {
      const placement = placeCatalogEntrySeason(e, parent(over));
      return placement?.rule === "named_season_undated_count" ? placement.season : null;
    };
    const change = (n: number, by: Partial<Season>) =>
      SHENMING.map((s) => (s.season === n ? { ...s, ...by } : s));
    // An unconfirmed series, or one without a title to compare.
    expect(season(TENTH, { confirmedSeries: false })).toBeNull();
    expect(season(TENTH, { title: "" })).toBeNull();
    // Another title before the number, longer or shorter than the parent's.
    expect(season(entry("觉醒伪神10", 200, 2026))).toBeNull();
    expect(season(entry(`${SERIES}外传10`, 200, 2026))).toBeNull();
    // Another count, the number of another season, or a season TMDB doesn't list.
    expect(season(entry(`${SERIES}10`, 199, 2026))).toBeNull();
    expect(season(entry(`${SERIES}9`, 200, 2026))).toBeNull();
    expect(season(entry(`${SERIES}11`, 200, 2026))).toBeNull();
    // Another season of that count, undated or of the entry's year: S5 and S6 both count 192.
    expect(season(entry(`${SERIES}5`, 192, 2026))).toBeNull();
    expect(season(TENTH, { seasons: change(4, { episodeCount: 200 }) })).toBeNull();
    expect(season(TENTH, { seasons: change(1, { episodeCount: 200 }) })).toBeNull();
    // TMDB dates the season, an earlier one after the entry's year, a later one before it, or none.
    expect(season(TENTH, { seasons: change(10, { airYear: 2025 }) })).toBeNull();
    expect(season(TENTH, { seasons: change(1, { airYear: 2027 }) })).toBeNull();
    expect(
      season(TENTH, { seasons: [...SHENMING, { season: 11, episodeCount: 90, airYear: 2025 }] }),
    ).toBeNull();
    expect(season(TENTH, { seasons: change(1, { airYear: null }) })).toBeNull();
    // An original title naming another season.
    expect(season(entry(`${SERIES}10`, 200, 2026, `${SERIES}9`))).toBeNull();
    expect(season(entry(`${SERIES}10`, 200, 2026, `${SERIES} 第九季`))).toBeNull();
    // Too few episodes to say anything.
    expect(
      season(entry(`${SERIES}10`, 3, 2026), { seasons: change(10, { episodeCount: 3 }) }),
    ).toBeNull();
  });

  test("a number that is the title, or part of it, names no season", () => {
    expect(titleBeforeBareSeasonNumber(`${SERIES}10`)).toEqual({ base: SERIES, season: 10 });
    for (const title of ["1917", "2046", "银翼杀手2049", "某剧S2", "某剧Ⅱ", "某剧 第二季", "某剧1"])
      expect(titleBeforeBareSeasonNumber(title)).toBeNull();
    const seasons = [
      { season: 1, episodeCount: 10, airYear: 2018 },
      { season: 17, episodeCount: 12, airYear: null },
    ];
    expect(
      placeCatalogEntrySeason(entry("1917", 12, 2019), parent({ seasons, title: "19" })),
    ).toBeNull();
  });
});

describe("a title with the number and subtitle of a TMDB season's name (#583)", () => {
  const names = {
    names: {
      0: "特别篇",
      1: "第 1 季",
      4: "第 4 季 夏篇",
      5: "第 4 季 秋冬篇",
      6: "第 5 季 夏篇",
      7: "第 5 季 秋冬篇",
    },
    seriesTitles: ["晚酌的流派", "晩酌の流儀"],
  };
  test("晚酌的流派5：秋・冬篇 is S7 「第 5 季 秋冬篇」 alone", () => {
    expect(isTitleNumberedSeasonName("晚酌的流派5：秋・冬篇", 7, names)).toBe(true);
    expect(isTitleNumberedSeasonName("晚酌的流派5：夏篇", 6, names)).toBe(true);
    for (const n of [1, 4, 5, 6])
      expect(isTitleNumberedSeasonName("晚酌的流派5：秋・冬篇", n, names)).toBe(false);
  });
  test("the number, the subtitle or the series' title alone is not enough", () => {
    for (const title of [
      "晚酌的流派：秋・冬篇",
      "晚酌的流派5",
      "晚酌的流派5：冬篇",
      "晚酌的流派7：秋・冬篇",
      "深夜的流派5：秋・冬篇",
      "银翼杀手2049：秋・冬篇",
    ])
      expect(isTitleNumberedSeasonName(title, 7, names)).toBe(false);
    // Two seasons of one number and subtitle.
    const twice = { ...names, names: { ...names.names, 8: "第 5 季 秋冬篇" } };
    expect(isTitleNumberedSeasonName("晚酌的流派5：秋・冬篇", 7, twice)).toBe(false);
  });
});

test("only 「X1 第N季」 is a season of the first series named X (#584)", () => {
  expect(firstSeriesSeasonTitle("斗罗大陆1 第三季")).toEqual({ base: "斗罗大陆", season: 3 });
  for (const title of [
    "斗罗大陆 第三季",
    "斗罗大陆2 第三季",
    "斗罗大陆11 第三季",
    "斗罗大陆1",
    "斗罗大陆2 绝世唐门 第二季",
    "斗罗大陆1 年番2",
  ])
    expect(firstSeriesSeasonTitle(title)).toBeNull();
});
