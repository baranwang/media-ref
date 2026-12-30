import { describe, expect, test } from "vite-plus/test";
import {
  orphanSeasonExploration,
  type Case,
  type TmdbSeason,
  type TmdbSeries,
} from "./orphan-season-exploration.ts";

// Per-season Douban entries whose titles number their season otherwise than TMDB does, or whose
// season is too short to prove anything (#583, #584, #585, #586): catalog exploration submits them
// on the TMDB series the parent holds, confirmed, and merges them into it.

describe("orphan seasons titled or counted unlike their TMDB season", () => {
  const explore = orphanSeasonExploration();

  const refused = (reason: string) => ({ ok: false, error: "IDENTITY_CHECK_FAILED", reason });

  // #583: TMDB splits the show's fifth season into S6 and S7; the season's name keeps the number.
  const WANZHUO: Case = {
    entry: {
      doubanId: "38509862",
      title: "晚酌的流派5：秋・冬篇",
      originalTitle: "晩酌の流儀5 ~ 秋・冬編~",
      year: 2026,
      episodes: 10,
      pubdate: ["2026-10-02(日本)"],
    },
    parent: {
      baseline: "douban",
      entries: [
        { doubanId: "35911746", title: "晚酌的流派", count: 8, season: 1, end: 8 },
        { doubanId: "38509863", title: null, count: null, season: 6, end: 10 },
      ],
    },
    series: [
      {
        id: 202396,
        name: "晚酌的流派",
        originalName: "晩酌の流儀",
        imdb: "tt21200262",
        seasons: [
          { season: 0, name: "特别篇", count: 1, from: "2022-12-31" },
          { season: 1, count: 8, from: "2022-07-01" },
          { season: 2, count: 12, from: "2023-07-01" },
          { season: 3, count: 12, from: "2024-07-01" },
          { season: 4, name: "第 4 季 夏篇", count: 20, from: "2025-07-04" },
          { season: 5, name: "第 4 季 秋冬篇", count: 20, from: "2025-10-03" },
          { season: 6, name: "第 5 季 夏篇", count: 10, from: "2026-07-03" },
          { season: 7, name: "第 5 季 秋冬篇", count: 10, from: "2026-10-03" },
        ],
      },
    ],
    submit: { season: 7 },
  };

  test("晚酌的流派5：秋・冬篇 merges into the parent's S7 「第 5 季 秋冬篇」 (#583)", async () => {
    const result = await explore(WANZHUO);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 7, episode_start: 1, episode_end: 10, needs_review: false },
    ]);
  });

  test("a season name of another number, or another count or title, matches no title (#583)", async () => {
    const [series] = WANZHUO.series;
    // TMDB names S7 without the number: 「5」 in the title is not explained.
    const unnumbered = await explore({
      ...WANZHUO,
      series: [
        {
          ...series,
          seasons: series.seasons.map((s) => (s.season === 7 ? { ...s, name: "第 7 季" } : s)),
        },
      ],
    });
    expect(unnumbered.refusal).toMatchObject(refused("title_mismatch"));
    // The premiere still places it, but S7 counts one episode more than the entry.
    const counted = await explore({
      ...WANZHUO,
      series: [
        {
          ...series,
          seasons: series.seasons.map((s) => (s.season === 7 ? { ...s, count: 11 } : s)),
        },
      ],
    });
    expect(counted.refusal).toMatchObject(refused("title_mismatch"));
    const other = await explore({
      ...WANZHUO,
      entry: { ...WANZHUO.entry, title: "深夜的流派5：秋・冬篇", originalTitle: undefined },
    });
    expect(other.refusal).toMatchObject(refused("title_mismatch"));
    for (const r of [unnumbered, counted, other]) expect(r.mergedInto).toBeNull();
  });

  // #584: the 2018 animation runs on in one TMDB season; its third Douban season is E79–130.
  const DOULUO: Case = {
    entry: {
      doubanId: "34927904",
      title: "斗罗大陆1 第三季",
      year: 2019,
      episodes: 52,
      pubdate: ["2019-11-23(中国大陆)"],
    },
    parent: {
      baseline: "tmdb",
      entries: [
        { doubanId: "27040807", title: "斗罗大陆1 第一季", count: 26, season: 1, end: null },
      ],
    },
    series: [
      {
        id: 76572,
        name: "斗罗大陆",
        imdb: "tt8948436",
        seasons: [
          { season: 0, name: "特别篇", count: 2, from: "2023-01-01" },
          {
            season: 1,
            count: 264,
            from: "2018-01-13",
            dates: { 78: "2019-11-16", 79: "2019-11-23", 80: "2019-11-30" },
          },
        ],
      },
      { id: 112202, name: "斗罗大陆", seasons: [{ season: 1, count: 40, from: "2021-02-05" }] },
      {
        id: 340522,
        name: "斗罗大陆Ⅲ龙王传说",
        seasons: [{ season: 1, count: 52, from: "2026-06-01" }],
      },
    ],
    submit: { season: 1, episodeStart: 79 },
    // 「斗罗大陆」 finds more than the ten shows a search returns.
    truncated: true,
  };

  test("斗罗大陆1 第三季 merges into the parent's S1 from E79 (#584)", async () => {
    const result = await explore(DOULUO);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 1, episode_start: 79, episode_end: 130, needs_review: false },
    ]);
  });

  test("without the parent, its earlier part or the entry's premiere on E79 the title differs (#584)", async () => {
    const [series, ...rivals] = DOULUO.series;
    const [first] = DOULUO.parent!.entries;
    const parent = (over: Partial<typeof first>) => ({
      ...DOULUO.parent!,
      entries: [{ ...first!, ...over }],
    });
    const cases: Array<[string, Partial<Case>]> = [
      ["no media holds the series", { parent: null }],
      ["the parent holds no 「斗罗大陆1」", { parent: parent({ title: "斗罗大陆" }) }],
      ["its earlier part is flagged", { parent: parent({ needsReview: true }) }],
      ["a later part is no earlier one", { parent: parent({ title: "斗罗大陆1 第四季" }) }],
      [
        "it premiered weeks after E79",
        { entry: { ...DOULUO.entry, pubdate: ["2019-12-28(中国大陆)"] } },
      ],
      ["Douban gives no full date", { entry: { ...DOULUO.entry, pubdate: ["2019(中国大陆)"] } }],
      [
        "the range runs past the season",
        {
          series: [
            {
              ...series,
              seasons: series.seasons.map((s) => (s.season === 1 ? { ...s, count: 120 } : s)),
            },
            ...rivals,
          ],
        },
      ],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...DOULUO, ...over });
      expect(result.refusal, name).toMatchObject(refused("title_mismatch"));
      expect(result.mergedInto, name).toBeNull();
    }
  }, 30_000);

  test("龙王传说, 绝世唐门 and the live-action series are other works (#584)", async () => {
    const range = {
      season: 1,
      count: 264,
      from: "2018-01-13",
      dates: { 79: "2019-11-23" },
    };
    for (const name of ["斗罗大陆Ⅲ龙王传说", "斗罗大陆Ⅱ绝世唐门"]) {
      const result = await explore({
        ...DOULUO,
        series: [{ id: 340522, name, seasons: [range] }],
      });
      expect(result.refusal, name).toMatchObject(refused("title_mismatch"));
      expect(result.mergedInto, name).toBeNull();
    }
    // The live action is named 「斗罗大陆」 alone; its holder has no 「斗罗大陆1 第N季」.
    const live = await explore({
      ...DOULUO,
      parent: {
        baseline: "tmdb",
        entries: [{ doubanId: "30482003", title: "斗罗大陆", count: 40, season: 1, end: null }],
      },
      series: [{ id: 112202, name: "斗罗大陆", seasons: [range] }],
    });
    expect(live.refusal).toMatchObject(refused("title_mismatch"));
    expect(live.mergedInto).toBeNull();
  });

  // #585: three episodes a season; the Swedish series shares both titles.
  const SWEDISH: TmdbSeries = {
    id: 31766,
    name: "维兰德（瑞典版）",
    originalName: "Wallander",
    aliases: ["维兰德"],
    seasons: [
      { season: 1, count: 13, from: "2005-01-14" },
      { season: 2, count: 13, from: "2009-01-09" },
      { season: 3, count: 6, from: "2013-01-09" },
    ],
  };
  const WALLANDER: Case = {
    entry: {
      doubanId: "4229274",
      title: "维兰德 第二季",
      originalTitle: "Wallander Season 2",
      year: 2010,
      episodes: 3,
      pubdate: ["2010-01-03"],
    },
    parent: {
      baseline: "douban",
      entries: [{ doubanId: "3310987", title: null, count: null, season: 1, end: 3 }],
    },
    series: [
      {
        id: 7263,
        name: "维兰德",
        originalName: "Wallander",
        imdb: "tt1178618",
        seasons: [
          { season: 0, name: "特别篇", count: 6, from: "2008-11-23" },
          { season: 1, count: 3, from: "2008-11-30" },
          { season: 2, count: 3, from: "2010-01-03" },
          { season: 3, count: 3, from: "2012-07-08" },
          { season: 4, count: 3, from: "2016-05-22" },
        ],
      },
      SWEDISH,
      {
        id: 91545,
        name: "青年维兰德",
        originalName: "Young Wallander",
        seasons: [
          { season: 1, count: 6, from: "2020-09-03" },
          { season: 2, count: 6, from: "2022-02-17" },
        ],
      },
    ],
    submit: { season: 2 },
  };

  test("维兰德 第二季 merges into tv:7263's S2 past the Swedish series (#585)", async () => {
    const result = await explore(WALLANDER);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 2, episode_start: 1, episode_end: 3, needs_review: false },
    ]);
  });

  test("a rival its named season doesn't clearly rule out keeps the short season ambiguous (#585)", async () => {
    const [series] = WALLANDER.series;
    const rival = (n: number, by: Partial<TmdbSeason>): Partial<Case> => ({
      series: [
        series,
        { ...SWEDISH, seasons: SWEDISH.seasons.map((s) => (s.season === n ? { ...s, ...by } : s)) },
      ],
    });
    const cases: Array<[string, Partial<Case>]> = [
      ["the same year and count", rival(2, { count: 3, from: "2010-01-09" })],
      ["the same count a year off", rival(2, { count: 3 })],
      ["the same year at another count", rival(2, { from: "2010-01-09" })],
      ["a year off, at twice the count", rival(2, { count: 6 })],
      ["an undated season", rival(3, { from: null })],
      ["a season of the count in the entry's year", rival(3, { count: 3, from: "2010-06-01" })],
      [
        "no season of that number",
        {
          series: [
            series,
            { ...SWEDISH, seasons: [SWEDISH.seasons[0]!, { ...SWEDISH.seasons[1]!, season: 3 }] },
          ],
        },
      ],
      ["no media holds the series", { parent: null }],
      [
        "neither title names the season",
        { entry: { ...WALLANDER.entry, title: "维兰德", originalTitle: "Wallander" } },
      ],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...WALLANDER, ...over });
      expect(result.refusal, name).toMatchObject(refused("ambiguous_tmdb_find"));
      expect(result.mergedInto, name).toBeNull();
    }
    const cut = await explore({ ...WALLANDER, truncated: true });
    expect(cut.refusal).toMatchObject(refused("incomplete_tmdb_search"));
  }, 30_000);

  // #586: TMDB lists ten seasons and dates only the first.
  const SHENMING: Case = {
    entry: {
      doubanId: "39092691",
      title: "觉醒伪神：神明弃我我自为神10",
      year: 2026,
      episodes: 200,
      pubdate: ["2026-12-15(中国大陆)"],
    },
    parent: { baseline: "tmdb", entries: [] },
    series: [
      {
        id: 334468,
        name: "觉醒伪神：神明弃我我自为神",
        seasons: [127, 139, 120, 152, 192, 192, 193, 213, 193, 200].map((count, i) => ({
          season: i + 1,
          count,
          from: i === 0 ? "2026-08-14" : null,
          // A short drama: every episode is out the first day.
          ...(i === 0
            ? {
                dates: Object.fromEntries(
                  Array.from({ length: 127 }, (_, e) => [e + 1, "2026-08-14"]),
                ),
              }
            : {}),
        })),
      },
    ],
    submit: { season: 10 },
  };

  test("觉醒伪神：神明弃我我自为神10 merges into the parent's undated S10 (#586)", async () => {
    const result = await explore(SHENMING);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 10, episode_start: 1, episode_end: 200, needs_review: false },
    ]);
  });

  test("another count, title or season, or no parent, places the number nowhere (#586)", async () => {
    const notPlaceable = { ok: false, error: "SEASON_NOT_PLACEABLE" };
    const entry = (over: Partial<Case["entry"]>) => ({ entry: { ...SHENMING.entry, ...over } });
    const cases: Array<[string, Partial<Case>]> = [
      ["another count", entry({ episodes: 199 })],
      ["another title", entry({ title: "觉醒伪神10" })],
      ["another season", { submit: { season: 8 } }],
      [
        "two seasons of the count",
        {
          ...entry({ title: "觉醒伪神：神明弃我我自为神5", episodes: 192 }),
          submit: { season: 5 },
        },
      ],
      ["no media holds the series", { parent: null }],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...SHENMING, ...over });
      expect(result.refusal, name).toMatchObject(notPlaceable);
      expect(result.mergedInto, name).toBeNull();
    }
  });

  test("a same-title series of any year makes the undated season ambiguous (#586)", async () => {
    const [series] = SHENMING.series;
    const result = await explore({
      ...SHENMING,
      series: [
        series,
        { id: 999001, name: series.name, seasons: [{ season: 1, count: 80, from: "2024-01-01" }] },
      ],
    });
    expect(result.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    expect(result.mergedInto).toBeNull();

    // Unless its IMDb ID isn't the entry's: it is another work then.
    const other = await explore({
      ...SHENMING,
      entry: { ...SHENMING.entry, imdb: "tt30000001" },
      series: [
        series,
        {
          id: 999001,
          name: series.name,
          imdb: "tt30000002",
          seasons: [{ season: 1, count: 80, from: "2024-01-01" }],
        },
      ],
    });
    expect(other.refusal).toBeUndefined();
    expect(other.merged).toBe(true);
  });

  test("years after the dated season, the number needs another title or name to match (#590)", async () => {
    const [series] = SHENMING.series;
    const seasons = series.seasons.map((s) =>
      s.season === 1 ? { ...s, from: "2023-08-14", dates: undefined } : s,
    );
    const years: Case = { ...SHENMING, series: [{ ...series, seasons }] };
    const alone = await explore(years);
    expect(alone.refusal).toMatchObject(refused("year_mismatch"));
    expect(alone.mergedInto).toBeNull();

    // The numbered title TMDB lists as an alias is the same title again, no second one.
    const repeated = await explore({
      ...years,
      entry: { ...years.entry, originalTitle: "觉醒伪神：神明弃我我自为神 10" },
      series: [{ ...series, seasons, aliases: ["觉醒伪神：神明弃我我自为神10"] }],
    });
    expect(repeated.refusal).toMatchObject(refused("year_mismatch"));
    expect(repeated.mergedInto).toBeNull();

    const titled: Case = {
      ...years,
      entry: { ...years.entry, originalTitle: "Forsaken by the Gods" },
      series: [{ ...series, seasons, originalName: "Forsaken by the Gods" }],
    };
    const result = await explore(titled);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 10, episode_start: 1, episode_end: 200, needs_review: false },
    ]);

    // A same-title series is still a rival, and another count still names no season.
    const rival = await explore({
      ...titled,
      series: [
        titled.series[0],
        { id: 999001, name: series.name, seasons: [{ season: 1, count: 80, from: "2024-01-01" }] },
      ],
    });
    expect(rival.refusal).toMatchObject(refused("ambiguous_tmdb_find"));
    const counted = await explore({ ...titled, entry: { ...titled.entry, episodes: 199 } });
    expect(counted.refusal).toMatchObject({ ok: false, error: "SEASON_NOT_PLACEABLE" });
    expect(counted.mergedInto).toBeNull();
  });
});
