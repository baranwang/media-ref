import { describe, expect, test } from "vite-plus/test";
import {
  orphanSeasonExploration,
  type Case,
  type TmdbSeason,
  type TmdbSeries,
} from "./orphan-season-exploration.ts";

// Per-season Douban entries the parent's own confirmed link and entries vouch for, where the search,
// the years or a same-title show stood in the way. Entries, seasons and the parents' segments as
// production had them on 2027-01-01.

const refused = (reason: string) => ({ ok: false, error: "IDENTITY_CHECK_FAILED", reason });
type Held = NonNullable<Case["parent"]>["entries"][number];
const held = (doubanId: string, season: number, end: number | null, over: Partial<Held> = {}) => ({
  doubanId,
  title: null,
  count: null,
  season,
  end,
  ...over,
});
/** Explores each case and expects it refused, or its merge blocked, with the entry left alone. */
async function expectOut(
  explore: ReturnType<typeof orphanSeasonExploration>,
  base: Case,
  cases: Array<[string, Partial<Case>, object?]>,
) {
  for (const [name, over, refusal] of cases) {
    const result = await explore({ ...base, ...over });
    if (refusal) expect(result.refusal, name).toMatchObject(refusal);
    expect(result.mergedInto, name).toBeNull();
    expect(result.segments, name).toMatchObject([{ season: 1, episode_start: 1 }]);
  }
}

describe("a season of unknown count its title and premiere both place (#664)", () => {
  const explore = orphanSeasonExploration();
  const COUNTS: Array<[number, string]> = [
    [20, "2018-10-16"],
    [20, "2019-09-29"],
    [14, "2021-01-03"],
    [22, "2021-09-26"],
    [22, "2022-09-25"],
    [10, "2024-02-20"],
    [18, "2025-01-07"],
    [18, "2026-01-06"],
    [18, "2027-01-06"],
  ];
  const SEASONS: TmdbSeason[] = COUNTS.map(([count, from], i) => ({ season: i + 1, count, from }));
  const ROOKIE: Case = {
    entry: {
      doubanId: "38424172",
      title: "菜鸟老警 第九季",
      originalTitle: "The Rookie Season 9",
      year: 2027,
      episodes: 0,
      pubdate: ["2027-01-06(美国)"],
      cast: ["内森·菲利安", "肖恩·阿什莫"],
    },
    parent: {
      baseline: "tmdb",
      entries: COUNTS.slice(0, 8).map(([count], i) => held(String(900 + i), i + 1, count)),
    },
    series: [
      {
        id: 79744,
        name: "菜鸟老警",
        originalName: "The Rookie",
        imdb: "tt7587890",
        seasons: SEASONS,
      },
      // The spin-off, prechecked in the real run.
      {
        id: 322079,
        name: "The Rookie North",
        seasons: [{ season: 1, count: 1, from: "2027-01-05" }],
      },
    ],
    submit: { season: 9 },
    truncated: true,
  };
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...ROOKIE.entry, ...over } });
  const seasons = (list: TmdbSeason[]): Pick<Case, "series"> => ({
    series: [{ ...ROOKIE.series[0], seasons: list }],
  });

  test("菜鸟老警 第九季 merges into the parent's S9 past a search cut short", async () => {
    const result = await explore(ROOKIE);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toMatchObject([{ season: 9, episode_start: 1 }]);
  });

  test("another number, date, year or show, or an occupied season, stays out", async () => {
    await expectOut(explore, ROOKIE, [
      ["the title names S8", entry({ title: "菜鸟老警 第八季" }), { ok: false }],
      ["the original title names S8", entry({ originalTitle: "The Rookie Season 8" })],
      ["a bare number", entry({ title: "菜鸟老警9", originalTitle: "The Rookie" })],
      ["a part of the season", entry({ title: "菜鸟老警 第九季 Part 2" })],
      ["another premiere date", entry({ pubdate: ["2027-03-06(美国)"] })],
      ["a preview days earlier", entry({ pubdate: ["2027-01-01(美国)"] })],
      ["no full date", entry({ pubdate: ["2027(美国)"] }), refused("incomplete_tmdb_search")],
      ["another year", entry({ year: 2026, pubdate: [] }), { ok: false }],
      ["TMDB lists no S9", seasons(SEASONS.slice(0, 8)), { ok: false }],
      [
        "the spin-off",
        entry({ title: "菜鸟老警：北境 第九季", originalTitle: "The Rookie North Season 9" }),
        { ok: false },
      ],
      ["no media holds the series", { parent: null }, { ok: false }],
      ["S9 is taken", { parent: { baseline: "tmdb", entries: [held("1", 9, 18)] } }],
    ]);
  }, 90_000);

  test("a same-title show that could air a ninth season too stays ambiguous", async () => {
    for (const list of [SEASONS, SEASONS.slice(0, 8)])
      await expectOut(explore, ROOKIE, [
        [
          `of ${list.length} seasons`,
          {
            series: [
              ROOKIE.series[0],
              {
                id: 999001,
                name: "菜鸟老警",
                originalName: "The Rookie",
                imdb: "tt9990001",
                seasons: list,
              },
            ],
          },
          refused("ambiguous_tmdb_find"),
        ],
      ]);
  }, 20_000);
});

describe("a renamed season Douban dates a week before TMDB (#665)", () => {
  const explore = orphanSeasonExploration();
  const named = (season: number, name: string, count: number, from: string) => ({
    season,
    name,
    count,
    from,
  });
  const SEASONS: TmdbSeason[] = [
    named(1, "奔跑吧兄弟 第1季", 15, "2014-10-10"),
    named(2, "奔跑吧兄弟 第2季", 12, "2015-04-17"),
    named(3, "奔跑吧兄弟 第3季", 12, "2015-10-30"),
    named(4, "奔跑吧兄弟 第4季", 12, "2016-04-15"),
    named(5, "奔跑吧  第1季", 12, "2017-04-14"),
    named(6, "奔跑吧 第2季", 12, "2018-04-13"),
    named(7, "奔跑吧 第3季", 12, "2019-04-26"),
    named(8, "奔跑吧 第4季", 12, "2020-05-29"),
    named(9, "奔跑吧 第5季", 13, "2021-04-23"),
  ];
  const ENTRIES = [
    held("25899362", 1, 16, { needsReview: true }),
    held("26710402", 4, 12),
    held("26830085", 5, 12),
    held("30455611", 7, 12),
    held("35209582", 9, 12, { title: "奔跑吧 第五季" }),
  ];
  const SPECIALS: TmdbSeries = {
    id: 239870,
    name: "奔跑吧·特别篇",
    seasons: [
      named(1, "黄河篇 第一季", 6, "2020-12-04"),
      named(2, "黄河篇 第二季", 5, "2021-10-22"),
    ],
  };
  const RUNNING: Case = {
    entry: {
      doubanId: "35023699",
      title: "奔跑吧 第四季",
      year: 2020,
      episodes: 12,
      pubdate: ["2020-05-22(中国大陆)"],
    },
    parent: { baseline: "douban", entries: ENTRIES },
    series: [{ id: 98031, name: "奔跑吧", imdb: "tt4325992", seasons: SEASONS }, SPECIALS],
    submit: { season: 8 },
    truncated: true,
  };
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...RUNNING.entry, ...over } });
  const season = (n: number, over: Partial<TmdbSeason>): Pick<Case, "series"> => ({
    series: [
      {
        ...RUNNING.series[0],
        seasons: SEASONS.map((s) => (s.season === n ? { ...s, ...over } : s)),
      },
    ],
  });

  test("奔跑吧 第四季 merges into the parent's S8 「奔跑吧 第4季」", async () => {
    const result = await explore(RUNNING);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toMatchObject([{ season: 8, episode_start: 1 }]);
  });

  test("another season, name, count or year, or an occupied season, stays out", async () => {
    await expectOut(explore, RUNNING, [
      ["submitted as the old S4", { submit: { season: 4 } }, { ok: false }],
      ["the old name", entry({ title: "奔跑吧兄弟 第四季" }), { ok: false }],
      ["a special", entry({ title: "奔跑吧·特别篇 第四季" }), { ok: false }],
      ["another count", entry({ episodes: 10 }), { ok: false }],
      ["another year", entry({ year: 2019 }), { ok: false }],
      ["more than a week earlier", entry({ pubdate: ["2020-05-15(中国大陆)"] })],
      ["TMDB names S8 by its number", season(8, { name: "第 8 季" }), { ok: false }],
      [
        "two seasons of that year and count",
        season(9, { count: 12, from: "2020-10-23" }),
        refused("incomplete_tmdb_search"),
      ],
      ["no media holds the series", { parent: null }, { ok: false }],
      ["S8 is taken", { parent: { baseline: "douban", entries: [...ENTRIES, held("1", 8, 12)] } }],
      [
        "a same-title show has the same season",
        {
          series: [
            RUNNING.series[0],
            { id: 999001, name: "奔跑吧", seasons: [{ season: 1, count: 12, from: "2020-07-01" }] },
          ],
        },
        refused("ambiguous_tmdb_find"),
      ],
    ]);
  }, 90_000);
});

describe("an unaired season with one title after the parent's earlier ones (#666)", () => {
  const explore = orphanSeasonExploration();
  const SEASONS: TmdbSeason[] = [
    { season: 1, count: 26, from: "2024-08-15" },
    { season: 2, count: 27, from: "2025-10-16" },
    { season: 3, count: 1, from: null },
  ];
  const S1 = held("35639781", 1, null, { title: "剑来 第一季", count: 26 });
  const S2 = held("37220896", 2, null, { title: "剑来 第二季", count: 27 });
  const LIVE_ACTION: TmdbSeries = {
    id: 290684,
    name: "剑来",
    seasons: [{ season: 1, name: "笼中雀", count: 1, from: null }],
  };
  const SWORD: Case = {
    entry: {
      doubanId: "37480122",
      title: "剑来 第三季",
      year: 2027,
      episodes: 0,
      aka: ["剑来3", "The Swords 3"],
      genres: ["动作", "动画", "奇幻", "古装"],
    },
    parent: { baseline: "tmdb", entries: [S1, S2] },
    series: [
      { id: 259537, name: "剑来", imdb: "tt33132245", genres: [16, 10759], seasons: SEASONS },
      LIVE_ACTION,
    ],
    submit: { season: 3 },
  };
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...SWORD.entry, ...over } });
  const parent = (...entries: Held[]): Pick<Case, "parent"> => ({
    parent: { baseline: "tmdb", entries },
  });
  const series = (over: Partial<TmdbSeries>, ...rivals: TmdbSeries[]): Pick<Case, "series"> => ({
    series: [{ ...SWORD.series[0], ...over }, ...rivals],
  });

  test("剑来 第三季 merges into the parent's undated S3, search cut short or not", async () => {
    for (const truncated of [false, true]) {
      const result = await explore({ ...SWORD, truncated });
      expect(result.refusal).toBeUndefined();
      expect(result.merged).toBe(true);
      expect(result.segments).toMatchObject([{ season: 3, episode_start: 1 }]);
    }
  }, 20_000);

  test("without every earlier season there under the same title it stays out", async () => {
    const year = refused("year_mismatch");
    await expectOut(explore, SWORD, [
      ["S2 isn't mapped", parent(S1), year],
      ["S1 isn't mapped", parent(S2), year],
      ["S2 is flagged", parent(S1, { ...S2, needsReview: true }), year],
      ["S2 is a seed", parent(S1, { ...S2, status: "seed_unconfirmed" }), year],
      ["S2 has no title", parent(S1, { ...S2, title: null }), year],
      ["S2 is another show's", parent(S1, { ...S2, title: "剑来外传 第二季" }), year],
      ["S2 is numbered otherwise", parent(S1, { ...S2, title: "剑来 第四季" }), year],
      ["S3 is taken", parent(S1, S2, held("1", 3, null, { title: "剑来 第三季" })), year],
      ["the entry is live action", entry({ genres: ["剧情", "奇幻"] }), year],
      ["Douban gives no genre", entry({ genres: [] }), year],
      ["TMDB gives no genre", series({ genres: [] }), year],
      ["the series is live action", series({ genres: [10759] }), year],
      ["a near title", entry({ title: "剑来：风雪夜 第三季", aka: [] }), { ok: false }],
      ["TMDB lists no S3", series({ seasons: SEASONS.slice(0, 2) }), { ok: false }],
      ["no media holds the series", { parent: null }, { ok: false }],
    ]);
  }, 120_000);

  test("a same-title show that has aired, or lists more, stays ambiguous", async () => {
    const rival = (seasons: TmdbSeason[]) => series({}, { id: 999001, name: "剑来", seasons });
    const ambiguous = refused("ambiguous_tmdb_find");
    await expectOut(explore, SWORD, [
      ["aired two seasons", rival(SEASONS.slice(0, 2)), ambiguous],
      ["aired one long ago", rival([{ season: 1, count: 30, from: "2010-01-01" }]), ambiguous],
      ["undated but counted", rival([{ season: 1, count: 24, from: null }]), ambiguous],
      ["lists an S3", rival(SEASONS.map((s) => ({ ...s, count: 1, from: null }))), ambiguous],
    ]);
  }, 40_000);
});

describe("a 年番 in a later season, between the parts beside it (#667)", () => {
  const explore = orphanSeasonExploration();
  const SEASONS: TmdbSeason[] = [
    { season: 1, count: 12, from: "2017-01-07" },
    { season: 2, count: 12, from: "2018-03-31" },
    { season: 3, count: 12, from: "2019-09-29" },
    { season: 4, count: 24, from: "2021-03-21" },
    { season: 5, count: 219, from: "2022-07-31", dates: { 53: "2023-07-16" } },
  ];
  const YEAR_1 = held("35560094", 5, 52, { title: "斗破苍穹 年番1" });
  const YEAR_3 = held("36890032", 5, 157, { start: 106 });
  const EARLIER = [
    held("26884429", 1, 12, { title: "斗破苍穹 第一季" }),
    held("34851198", 4, 24, { title: "斗破苍穹 第四季" }),
  ];
  const ENGLISH = "Battle Through the Heavens";
  const same = (id: number, ...seasons: TmdbSeason[]): TmdbSeries => ({
    id,
    name: "斗破苍穹",
    aliases: [ENGLISH],
    seasons,
  });
  const LIVE_ACTION = same(81500, { season: 1, count: 45, from: "2018-09-03" });
  const RETURN: TmdbSeries = {
    ...same(241007, { season: 1, count: 34, from: "2023-12-08" }),
    name: "斗破苍穹之少年归来",
    aliases: ["斗破苍穹", ENGLISH],
  };
  const FIGHTS: Case = {
    entry: {
      doubanId: "36886931",
      title: "斗破苍穹 年番2",
      year: 2023,
      episodes: 53,
      pubdate: ["2023-07-16(中国大陆)"],
      aka: ["斗破苍穹年番 第53-105集", ENGLISH],
    },
    parent: { baseline: "tmdb", entries: [...EARLIER, YEAR_1, YEAR_3] },
    series: [{ ...same(79481, ...SEASONS), imdb: "tt12409194" }, LIVE_ACTION, RETURN],
    submit: { season: 5, episodeStart: 53 },
  };
  const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...FIGHTS.entry, ...over } });
  const parent = (...entries: Held[]): Pick<Case, "parent"> => ({
    parent: { baseline: "tmdb", entries },
  });
  const rival = (...seasons: TmdbSeason[]): Pick<Case, "series"> => ({
    series: [FIGHTS.series[0], { ...same(999001, ...seasons), imdb: "tt9990001" }],
  });

  test("斗破苍穹 年番2 merges into the parent's S5 E53–105", async () => {
    const counted = entry({ aka: [...FIGHTS.entry.aka!, "斗破苍穹 第113-165集"] });
    for (const over of [{}, { truncated: true }, counted]) {
      const result = await explore({ ...FIGHTS, ...over });
      expect(result.refusal).toBeUndefined();
      expect(result.merged).toBe(true);
      expect(result.segments).toEqual([
        { season: 5, episode_start: 53, episode_end: 105, needs_review: false },
      ]);
    }
  }, 30_000);

  test("without the parts before it, its alias or a free range it stays out", async () => {
    await expectOut(
      explore,
      FIGHTS,
      [
        ["年番1 isn't mapped", parent(YEAR_3)],
        ["年番1 is flagged", parent({ ...YEAR_1, needsReview: true })],
        ["年番1 is a seed", parent({ ...YEAR_1, status: "seed_unconfirmed" })],
        ["年番1 has no title", parent({ ...YEAR_1, title: null })],
        ["年番1 is another show's", parent({ ...YEAR_1, title: "斗破苍穹外传 年番1" })],
        ["年番1 stops short of it", parent({ ...YEAR_1, end: 50 })],
        ["年番1 runs into it", parent({ ...YEAR_1, end: 54 })],
        ["its episodes are held", parent(YEAR_1, { ...YEAR_3, start: 100 })],
        ["no alias names a range", entry({ aka: [ENGLISH] })],
        ["an alias names another", entry({ aka: [...FIGHTS.entry.aka!, "第60-112集"] })],
        ["the title is 年番3", entry({ title: "斗破苍穹 年番3" })],
        ["another count", entry({ episodes: 52 })],
        ["another year", entry({ year: 2024 }), { error: "EPISODE_RANGE_NOT_PLACEABLE" }],
        ["a spin-off", entry({ title: "斗破苍穹之缘起 年番2" })],
        ["no media holds the series", { parent: null }],
      ].map(
        ([name, over, refusal]) =>
          [name, over, refusal ?? refused("ambiguous_tmdb_find")] as [
            string,
            Partial<Case>,
            object,
          ],
      ),
    );
  }, 120_000);

  test("a same-title show that could hold it stays ambiguous", async () => {
    const ambiguous = refused("ambiguous_tmdb_find");
    await expectOut(explore, FIGHTS, [
      ["numbered on alike", rival(...SEASONS), ambiguous],
      [
        "a season of its year and count",
        rival({ season: 2, count: 53, from: "2023-07-16" }),
        ambiguous,
      ],
      [
        "a season a few episodes off",
        rival({ season: 1, count: 50, from: "2023-07-16" }),
        ambiguous,
      ],
      [
        "split in two cours",
        rival(
          { season: 1, count: 26, from: "2023-07-16" },
          { season: 2, count: 27, from: "2024-01-14" },
        ),
        ambiguous,
      ],
      ["undated", rival({ season: 1, count: 60, from: null }), ambiguous],
    ]);
  }, 40_000);
});
