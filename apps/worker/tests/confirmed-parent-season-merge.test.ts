import { describe, expect, test } from "vite-plus/test";
import {
  orphanSeasonExploration,
  type Case,
  type TmdbSeason,
} from "./orphan-season-exploration.ts";

// Per-season Douban entries whose season on the parent's confirmed TMDB series has another number,
// count or name than Douban's: catalog exploration submits them and merges them into the parent.
// Entries, seasons, dates and the parents' own segments as Douban, TMDB and production had them on
// 2026-12-30.

const notPlaceable = { ok: false, error: "SEASON_NOT_PLACEABLE" };
const refused = (reason: string) => ({ ok: false, error: "IDENTITY_CHECK_FAILED", reason });

describe("a season of a show TMDB numbers on through a rename (#625)", () => {
  const explore = orphanSeasonExploration();

  const RUNNING_SEASONS: TmdbSeason[] = [
    { season: 0, name: "特别篇", count: 117, from: "2015-01-01" },
    { season: 1, name: "奔跑吧兄弟 第1季", count: 15, from: "2014-10-10" },
    { season: 2, name: "奔跑吧兄弟 第2季", count: 12, from: "2015-04-17" },
    { season: 3, name: "奔跑吧兄弟 第3季", count: 12, from: "2015-10-30" },
    { season: 4, name: "奔跑吧兄弟 第4季", count: 12, from: "2016-04-15" },
    { season: 5, name: "奔跑吧  第1季", count: 12, from: "2017-04-14" },
    { season: 6, name: "奔跑吧 第2季", count: 12, from: "2018-04-13" },
    { season: 7, name: "奔跑吧 第3季", count: 12, from: "2019-04-26" },
    { season: 8, name: "奔跑吧 第4季", count: 12, from: "2020-05-29" },
    { season: 9, name: "奔跑吧 第5季", count: 13, from: "2021-04-23" },
    { season: 10, name: "奔跑吧 第6季", count: 12, from: "2022-05-13" },
    { season: 11, name: "奔跑吧 第7季", count: 12, from: "2023-04-21" },
    { season: 12, name: "奔跑吧 第8季", count: 12, from: "2024-04-26" },
    { season: 13, name: "奔跑吧 第9季", count: 13, from: "2025-04-25" },
    { season: 14, name: "奔跑吧 第10季", count: 12, from: "2026-04-24" },
  ];
  const RUNNING: Case = {
    entry: {
      doubanId: "26830085",
      title: "奔跑吧 第一季",
      year: 2017,
      episodes: 12,
      pubdate: ["2017-04-14(中国大陆)"],
    },
    parent: {
      baseline: "douban",
      entries: [
        { doubanId: "25899362", title: null, count: null, season: 1, end: 16, needsReview: true },
        { doubanId: "26279203", title: null, count: null, season: 2, end: 12 },
        { doubanId: "26438888", title: null, count: null, season: 3, end: 12 },
        { doubanId: "26710402", title: null, count: null, season: 4, end: 12 },
        {
          doubanId: "38363866",
          title: "奔跑吧 第十季",
          count: 12,
          season: 14,
          end: null,
          baseline: "tmdb",
          needsReview: true,
        },
      ],
    },
    series: [{ id: 98031, name: "奔跑吧", imdb: "tt4325992", seasons: RUNNING_SEASONS }],
    submit: { season: 5 },
    truncated: true,
  };
  const season5 = (over: Partial<TmdbSeason>): Pick<Case, "series"> => ({
    series: [
      {
        ...RUNNING.series[0],
        seasons: RUNNING_SEASONS.map((s) => (s.season === 5 ? { ...s, ...over } : s)),
      },
    ],
  });

  test("奔跑吧 第一季 merges into the parent's S5 「奔跑吧 第1季」 past a search cut short", async () => {
    const result = await explore(RUNNING);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 5, episode_start: 1, episode_end: 12, needs_review: false },
    ]);
  });

  test("S1, S0, another name, year or count, or no parent, is still refused", async () => {
    const cases: Array<[string, Partial<Case>, object]> = [
      ["submitted as S1", { submit: { season: 1 } }, notPlaceable],
      ["submitted as a special", { submit: { season: 0 } }, notPlaceable],
      ["TMDB names S5 by its number", season5({ name: "第 5 季" }), notPlaceable],
      ["TMDB names S5 for another season", season5({ name: "奔跑吧 第3季" }), notPlaceable],
      [
        "TMDB names S5 for another show",
        season5({ name: "奔跑吧少年 第1季" }),
        // The rename is then read off S6 「奔跑吧 第2季」, which S5 comes before.
        notPlaceable,
      ],
      ["S5 is of another year", season5({ from: "2016-12-30" }), notPlaceable],
      ["S5 counts one episode more", season5({ count: 13 }), refused("incomplete_tmdb_search")],
      ["no media holds the series", { parent: null }, notPlaceable],
      [
        "Douban gives no full date",
        { entry: { ...RUNNING.entry, pubdate: ["2017(中国大陆)"] } },
        notPlaceable,
      ],
    ];
    for (const [name, over, refusal] of cases) {
      const result = await explore({ ...RUNNING, ...over });
      expect(result.refusal, name).toMatchObject(refusal);
      expect(result.mergedInto, name).toBeNull();
    }
  }, 60_000);

  test("a same-title show with a season of the entry's year and count stays ambiguous", async () => {
    const result = await explore({
      ...RUNNING,
      series: [
        ...RUNNING.series,
        { id: 999001, name: "奔跑吧", seasons: [{ season: 1, count: 12, from: "2017-07-01" }] },
      ],
    });
    expect(result.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    expect(result.mergedInto).toBeNull();
    // One of another year is another show.
    const other = await explore({
      ...RUNNING,
      series: [
        ...RUNNING.series,
        { id: 999001, name: "奔跑吧", seasons: [{ season: 1, count: 12, from: "2021-07-01" }] },
      ],
    });
    expect(other.merged).toBe(true);
  });
});
