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

describe("the first of two Douban seasons TMDB folds into one (#627)", () => {
  const explore = orphanSeasonExploration();

  const weekly = (first: number, last: number, from: string) =>
    Object.fromEntries(
      Array.from({ length: last - first + 1 }, (_, i) => [
        first + i,
        new Date(Date.parse(from) + i * 7 * 86_400_000).toISOString().slice(0, 10),
      ]),
    );
  /** S6's real dates: two on the first night of each half, a holiday special as E13. */
  const S6_DATES = {
    1: "2010-06-24",
    ...weekly(2, 12, "2010-06-24"),
    13: "2010-11-21",
    14: "2011-06-23",
    ...weekly(15, 26, "2011-06-23"),
  };
  const S6: TmdbSeason = { season: 6, count: 26, from: "2010-06-24", dates: S6_DATES };
  const S7: TmdbSeason = { season: 7, count: 26, from: "2012-06-20" };
  const futurama = (s6: TmdbSeason = S6, s7: TmdbSeason[] = [S7]): Pick<Case, "series"> => ({
    series: [
      {
        id: 615,
        name: "飞出个未来",
        originalName: "Futurama",
        imdb: "tt0149460",
        seasons: [
          { season: 0, name: "特别篇", count: 6, from: "2007-11-27" },
          { season: 1, count: 9, from: "1999-03-28" },
          { season: 2, count: 20, from: "1999-11-21" },
          { season: 3, count: 15, from: "2000-11-05" },
          { season: 4, count: 12, from: "2001-12-09" },
          { season: 5, count: 16, from: "2002-11-10" },
          s6,
          ...s7,
          { season: 8, count: 10, from: "2023-07-24" },
          { season: 9, count: 10, from: "2024-07-29" },
          { season: 10, count: 10, from: "2025-09-15" },
          { season: 11, count: 10, from: "2026-08-03" },
        ],
      },
    ],
  });
  const FUTURAMA: Case = {
    entry: {
      doubanId: "10461286",
      title: "飞出个未来 第七季",
      originalTitle: "Futurama Season 7",
      year: 2010,
      episodes: 13,
      pubdate: ["2010-06-24(美国)"],
    },
    parent: {
      baseline: "tmdb",
      entries: [
        { doubanId: "1444534", title: "飞出个未来 第一季", count: 9, season: 1, end: 9 },
        { doubanId: "4238897", title: null, count: null, season: 4, end: 12 },
      ],
    },
    ...futurama(),
    submit: { season: 6 },
  };

  test("飞出个未来 第七季 merges into the parent's S6 E1–13", async () => {
    const result = await explore(FUTURAMA);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 6, episode_start: 1, episode_end: 13, needs_review: false },
    ]);
  });

  test("an entry that isn't exactly the first year's run places nowhere", async () => {
    const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...FUTURAMA.entry, ...over } });
    const dates = (over: Record<number, string>) =>
      futurama({ ...S6, dates: { ...S6_DATES, ...over } });
    const cases: Array<[string, Partial<Case>]> = [
      // E1–12 aired weekly, but the season's run of 2010 has the special as well.
      ["the weekly episodes alone", entry({ episodes: 12 })],
      ["one episode into the next half", entry({ episodes: 14 })],
      ["another premiere date", entry({ pubdate: ["2010-01-10(美国)"] })],
      ["the titles name two seasons", entry({ originalTitle: "Futurama Season 6" })],
      [
        "a lower number than the premiere's season",
        entry({ title: "飞出个未来 第五季", originalTitle: "Futurama Season 5" }),
      ],
      [
        "a part of a season",
        entry({ title: "飞出个未来 第七季 Part 1", originalTitle: undefined }),
      ],
      ["no year break after it", dates(weekly(13, 26, "2010-09-09"))],
      ["a second break about as long", dates({ ...weekly(20, 26, "2011-12-20") })],
      ["an undated episode", futurama({ ...S6, from: null, dates: { 1: "2010-06-24" } })],
      ["TMDB's S7 airs the same year", futurama(S6, [{ ...S7, from: "2010-12-01" }])],
      ["TMDB doesn't date S7", futurama(S6, [{ ...S7, from: null }])],
      ["no media holds the series", { parent: null }],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...FUTURAMA, ...over });
      expect(result.merged, name).toBe(false);
      expect(result.mergedInto, name).toBeNull();
      expect(
        result.segments.every((s) => s.season !== 6),
        name,
      ).toBe(true);
    }
  }, 60_000);

  test("episodes another entry holds, or another series' ID, keep it out", async () => {
    const held = await explore({
      ...FUTURAMA,
      parent: {
        baseline: "tmdb",
        entries: [{ doubanId: "3012345", title: null, count: null, season: 6, start: 10, end: 26 }],
      },
    });
    expect(held.merged).toBe(false);
    const other = await explore({
      ...FUTURAMA,
      entry: { ...FUTURAMA.entry, imdb: "tt9999999" },
    });
    expect(other.merged).toBe(false);
  }, 20_000);
});

describe("a season TMDB has only announced, counted by Douban already (#628)", () => {
  const explore = orphanSeasonExploration();

  const S1: TmdbSeason = { season: 1, count: 10, from: "2024-11-07" };
  const S2: TmdbSeason = { season: 2, count: 0, from: null };
  const JACKAL: Case = {
    entry: {
      doubanId: "37128129",
      title: "豺狼的日子 第二季",
      originalTitle: "The Day of the Jackal Season 2",
      year: 2027,
      episodes: 10,
      cast: ["埃迪·雷德梅恩", "拉什纳·林奇"],
    },
    parent: {
      baseline: "tmdb",
      entries: [
        { doubanId: "36323224", title: "豺狼的日子 第一季", count: 10, season: 1, end: 10 },
      ],
    },
    series: [
      {
        id: 222766,
        name: "豺狼的日子",
        originalName: "The Day of the Jackal",
        imdb: "tt24053860",
        seasons: [S1, S2],
      },
    ],
    submit: { season: 2 },
  };
  const seasons = (...list: TmdbSeason[]): Pick<Case, "series"> => ({
    series: [{ ...JACKAL.series[0], seasons: list }],
  });
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...JACKAL.entry, ...over } });

  test("豺狼的日子 第二季 merges into the parent's undated, empty S2", async () => {
    const result = await explore(JACKAL);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 2, episode_start: 1, episode_end: 10, needs_review: false },
    ]);
  });

  test("a season TMDB counts otherwise, dates, or doesn't list last is refused", async () => {
    const cases: Array<[string, Partial<Case>]> = [
      ["TMDB counts S2 otherwise", seasons(S1, { ...S2, count: 8 })],
      ["TMDB dates S2 to another year", seasons(S1, { ...S2, count: 8, from: "2026-05-01" })],
      ["TMDB lists a S3", seasons(S1, S2, { season: 3, count: 0, from: null })],
      ["TMDB lists no S2", seasons(S1)],
      ["S1 is of the entry's year", seasons({ ...S1, from: "2027-01-07" }, S2)],
      ["S1 isn't dated", seasons({ ...S1, from: null }, S2)],
      ["S1 is empty as well", seasons({ ...S1, count: 0 }, S2)],
      ["submitted as S1", { submit: { season: 1 } }],
      ["the title names S3", entry({ title: "豺狼的日子 第三季" })],
      ["the original title names S3", entry({ originalTitle: "The Day of the Jackal Season 3" })],
      ["the original title names none", entry({ originalTitle: "The Day of the Jackal" })],
      ["the title names none", entry({ title: "豺狼的日子" })],
      ["a part of the season", entry({ title: "豺狼的日子 第二季 Part.2" })],
      ["an entry of a year gone by", entry({ year: 2025 })],
      ["another show", entry({ title: "豺狼之夜 第二季", originalTitle: "Jackal Night Season 2" })],
      ["no media holds the series", { parent: null }],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...JACKAL, ...over });
      expect(result.refusal, name).toMatchObject({ ok: false });
      expect(result.mergedInto, name).toBeNull();
    }
  }, 90_000);

  test("a same-name show whose next season is open too stays ambiguous", async () => {
    const rival = (list: TmdbSeason[]) =>
      explore({
        ...JACKAL,
        series: [
          ...JACKAL.series,
          { id: 999002, name: "豺狼的日子", originalName: "The Day of the Jackal", seasons: list },
        ],
      });
    const open = await rival([{ season: 1, count: 6, from: "2023-01-01" }, S2]);
    expect(open.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    expect(open.mergedInto).toBeNull();
  });
});

describe("a part of an arc TMDB numbers on in the season it names after it (#629)", () => {
  const explore = orphanSeasonExploration();

  const SEASONS: TmdbSeason[] = [
    { season: 0, name: "特别篇", count: 7, from: "2017-12-24" },
    { season: 1, name: "幻影之血和战斗潮流篇", count: 26, from: "2012-10-06" },
    { season: 2, name: "星尘斗士篇", count: 48, from: "2014-04-05" },
    { season: 3, name: "不灭钻石篇", count: 39, from: "2016-04-02" },
    { season: 4, name: "黄金之风篇", count: 39, from: "2018-10-06" },
    {
      season: 5,
      name: "石之海篇",
      count: 38,
      from: "2022-01-08",
      dates: Object.fromEntries(
        Array.from({ length: 26 }, (_, i) => [
          13 + i,
          new Date(
            (i < 12 ? Date.parse("2022-10-08") : Date.parse("2023-01-07") - 12 * 7 * 86_400_000) +
              i * 7 * 86_400_000,
          )
            .toISOString()
            .slice(0, 10),
        ]),
      ),
    },
    { season: 6, name: "飙马野郎篇", count: 24, from: "2026-03-19" },
  ];
  const PART_2 = {
    doubanId: "35819151",
    title: null,
    count: 12,
    season: 5,
    start: 13,
    end: 24,
  } as const;
  const JOJO: Case = {
    entry: {
      doubanId: "36056267",
      title: "JOJO的奇妙冒险 石之海 Part.3",
      originalTitle: "ジョジョの奇妙な冒険 ストーンオーシャン 第3クール",
      year: 2022,
      episodes: 14,
      pubdate: ["2022-12-01(日本)"],
    },
    parent: {
      baseline: "tmdb",
      entries: [
        { doubanId: "11498785", title: "JOJO的奇妙冒险", count: 26, season: 1, end: null },
        { doubanId: "25984031", title: null, count: null, season: 2, start: 25, end: 48 },
        { doubanId: "26650051", title: null, count: null, season: 3, end: 39 },
        { doubanId: "27666505", title: null, count: null, season: 4, end: 39 },
        PART_2,
        { doubanId: "36449242", title: null, count: 12, season: 6, end: 12, needsReview: true },
      ],
    },
    series: [
      {
        id: 45790,
        name: "JOJO的奇妙冒险",
        originalName: "ジョジョの奇妙な冒険",
        imdb: "tt2359704",
        seasons: SEASONS,
      },
    ],
    submit: { season: 5 },
  };
  const onS5 = [{ season: 5, episode_start: 25, episode_end: 38, needs_review: false }];
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...JOJO.entry, ...over } });
  const parent = (...entries: NonNullable<Case["parent"]>["entries"]): Pick<Case, "parent"> => ({
    parent: { baseline: "tmdb", entries },
  });
  const seasons = (edit: (s: TmdbSeason) => TmdbSeason): Pick<Case, "series"> => ({
    series: [{ ...JOJO.series[0], seasons: SEASONS.map(edit) }],
  });

  test("石之海 Part.3 merges into the parent's S5 E25–38, search cut short or not", async () => {
    for (const over of [{}, { truncated: true }, { submit: { season: 5, episodeStart: 25 } }]) {
      const result = await explore({ ...JOJO, ...over });
      expect(result.refusal).toBeUndefined();
      expect(result.merged).toBe(true);
      expect(result.segments).toEqual(onS5);
    }
  }, 20_000);

  test("a part aired two years after the arc began goes by its first episode's year", async () => {
    const aired = (year: number): Partial<Case> => ({
      ...entry({ year: 2024, pubdate: [] }),
      ...seasons((s) =>
        s.season === 5
          ? {
              ...s,
              dates: Object.fromEntries(
                Object.entries(s.dates!).map(([n, date]) => [
                  n,
                  Number(n) < 25 ? date : `${year}${date!.slice(4)}`,
                ]),
              ),
            }
          : s,
      ),
    });
    // Submitted, no `year_mismatch`; the merge waits for its alert's retry, which reads the dates.
    const result = await explore({ ...JOJO, ...aired(2024) });
    expect(result.refusal).toBeUndefined();
    expect((await explore({ ...JOJO, ...aired(2023) })).refusal).toBeDefined();
  }, 20_000);

  test("the same-name OVA series doesn't stand in its way", async () => {
    const result = await explore({
      ...JOJO,
      series: [
        ...JOJO.series,
        {
          id: 60862,
          name: "JOJO的奇妙冒险OVA",
          originalName: "ジョジョの奇妙な冒険",
          seasons: [{ season: 1, count: 13, from: "1993-11-19" }],
        },
      ],
    });
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual(onS5);
  });

  test("another arc, part, count or season, or no unique range, is refused", async () => {
    const cases: Array<[string, Partial<Case>]> = [
      ["submitted as a special", { submit: { season: 0 } }],
      ["submitted as another season", { submit: { season: 4 } }],
      ["submitted from another episode", { submit: { season: 5, episodeStart: 13 } }],
      ["an arc TMDB names no season after", entry({ title: "JOJO的奇妙冒险 石之森 Part.3" })],
      ["a spin-off of the arc", entry({ title: "JOJO的奇妙冒险 石之海外传 Part.3" })],
      ["another show's arc of that name", entry({ title: "某某的冒险 石之海 Part.3" })],
      ["no arc in the title", entry({ title: "JOJO的奇妙冒险 Part.3" })],
      ["the arc as a whole", entry({ title: "JOJO的奇妙冒险 石之海" })],
      ["Part.2 again", entry({ title: "JOJO的奇妙冒险 石之海 Part.2", originalTitle: undefined })],
      ["Part.4", entry({ title: "JOJO的奇妙冒险 石之海 Part.4", originalTitle: undefined })],
      ["titles naming two parts", entry({ originalTitle: "ストーンオーシャン 第2クール" })],
      ["one episode fewer", entry({ episodes: 13 })],
      ["one episode more", entry({ episodes: 15 })],
      ["a year before the season", entry({ year: 2021, pubdate: [] })],
      ["a premiere on the season's start", entry({ pubdate: ["2022-01-08(日本)"] })],
      [
        "TMDB names two seasons after the arc",
        seasons((s) => (s.season === 6 ? { ...s, name: "石之海" } : s)),
      ],
      ["TMDB names the season by its number", seasons((s) => ({ ...s, name: undefined }))],
      ["Part.2 isn't mapped", parent()],
      ["Part.2 is flagged", parent({ ...PART_2, needsReview: true })],
      ["Part.2 is a seed", parent({ ...PART_2, status: "seed_unconfirmed" })],
      ["its episodes are held", parent(PART_2, { ...PART_2, doubanId: "1", start: 25, end: 38 })],
      ["some of them are held", parent(PART_2, { ...PART_2, doubanId: "1", start: 38, end: 38 })],
      ["Part.2 is titled as Part.1", parent({ ...PART_2, title: "JOJO的奇妙冒险 石之海 Part.1" })],
      ["no media holds the series", { parent: null }],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...JOJO, ...over });
      expect(result.refusal, name).toMatchObject({ ok: false });
      expect(result.mergedInto, name).toBeNull();
    }
  }, 120_000);
});
