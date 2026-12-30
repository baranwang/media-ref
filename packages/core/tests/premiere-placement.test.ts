import { describe, expect, test } from "vite-plus/test";
import { DOUBAN_API } from "../src/adapters/douban-api.ts";
import { parseDoubanPremiereDates } from "../src/adapters/douban.ts";
import {
  locateCatalogEntryPremiere,
  withCatalogEntryPremieres,
  type SeriesEpisodeAirDates,
} from "../src/catalog-entry-premiere.ts";
import {
  placeCatalogEntryByPremiere,
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  rebaseCatalogEntrySegments,
  type TmdbSeasonStructure,
} from "../src/duplicate-merge-policy.ts";
import { createFakeOutboundClient } from "../src/outbound.ts";
import type { TmdbGateway } from "../src/tmdb.ts";
import historical from "./fixtures/premiere/historical-cases.json" with { type: "json" };

DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

type Season = { season: number; episodeCount: number; airYear: number | null };
const entry = (title: string, episodeCount: number, airYear: number) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
});
const airDates = (
  seasons: Record<number, [episode: number, airDate: string | null][]>,
): SeriesEpisodeAirDates =>
  new Map(
    Object.entries(seasons).map(([n, list]) => [
      Number(n),
      list.map(([episode, airDate]) => ({ episode, airDate })),
    ]),
  );
const premiere = (season: number, firstEpisode = 1, date = "2021-03-01") => ({
  season,
  firstEpisode,
  premiereDate: date,
  airDate: date,
});

describe("Douban premiere dates", () => {
  test("whole calendar days in pubdate order, once each", () => {
    expect(
      parseDoubanPremiereDates({
        pubdate: [
          "2023-07-14(中国大陆)",
          "2023-08(中国大陆)",
          "2023",
          "2023-02-30(日本)",
          "2024-12-14(中国大陆·探班期)",
          "2023-07-14(美国)",
          42,
        ],
      }),
    ).toEqual(["2023-07-14", "2024-12-14"]);
    expect(parseDoubanPremiereDates({})).toEqual([]);
  });
});

describe("locating a premiere among a series' episodes", () => {
  const series = airDates({
    1: [
      [1, "2020-01-05"],
      [2, "2020-01-12"],
    ],
    2: [
      [1, "2021-03-01"],
      [2, "2021-03-01"],
      [3, "2021-03-08"],
    ],
    3: [[1, null]],
  });

  test("the episode aired that day, or a day either side, the earliest of a double bill", () => {
    expect(locateCatalogEntryPremiere(["2021-03-01"], series)).toMatchObject({
      season: 2,
      firstEpisode: 1,
    });
    expect(locateCatalogEntryPremiere(["2021-02-28"], series)).toMatchObject({
      season: 2,
      firstEpisode: 1,
      premiereDate: "2021-02-28",
      airDate: "2021-03-01",
    });
    expect(locateCatalogEntryPremiere(["2020-01-11"], series)).toMatchObject({
      season: 1,
      firstEpisode: 2,
    });
    expect(locateCatalogEntryPremiere(["2021-03-03"], series)).toBeNull();
  });

  test("the first listed date any episode matches decides", () => {
    expect(locateCatalogEntryPremiere(["2019-06-01", "2020-01-05"], series)).toMatchObject({
      season: 1,
      premiereDate: "2020-01-05",
    });
    expect(locateCatalogEntryPremiere(["2021-03-08", "2020-01-05"], series)).toMatchObject({
      season: 2,
      firstEpisode: 3,
    });
  });

  test("episodes of two seasons on the day place nothing; specials never count", () => {
    const sideBySide = airDates({
      0: [[1, "2021-03-01"]],
      1: [[10, "2021-03-01"]],
      2: [[1, "2021-03-02"]],
    });
    expect(locateCatalogEntryPremiere(["2021-03-01"], sideBySide)).toBeNull();
    expect(
      locateCatalogEntryPremiere(["2021-03-01"], airDates({ 0: [[1, "2021-03-01"]] })),
    ).toBeNull();
  });
});

describe("placing by the premiere", () => {
  const SEASONS: Season[] = [
    { season: 1, episodeCount: 10, airYear: 2020 },
    { season: 2, episodeCount: 10, airYear: 2021 },
  ];

  test("the counts say how positions line up", () => {
    const place = (episodeCount: number, seasonCount: number) =>
      placeCatalogEntryByPremiere(
        entry("某剧", episodeCount, 2021),
        [{ season: 2, episodeCount: seasonCount, airYear: 2021 }],
        premiere(2),
      );
    const rule = (episodeCount: number, seasonCount: number) => {
      const placed = place(episodeCount, seasonCount);
      return placed && "placement" in placed ? placed.placement.rule : placed;
    };
    expect(place(10, 10)).toEqual({
      placement: {
        season: 2,
        rule: "premiere_date",
        premiere: { date: "2021-03-01", airDate: "2021-03-01" },
      },
    });
    expect(rule(0, 10)).toBe("premiere_date");
    expect(rule(12, 8)).toBe("premiere_date");
    expect(rule(6, 7)).toBe("trailing_extra_episode");
    expect(rule(12, 23)).toBe("split_episodes");
    expect(rule(26, 25)).toBe("one_episode_fewer");
    // Neither the entry's count, one more, nor parts of it.
    expect(rule(12, 18)).toBeNull();
  });

  test("a title naming another season, or Douban filing the season elsewhere, refuses", () => {
    expect(
      placeCatalogEntryByPremiere(entry("某剧 第三季", 10, 2021), SEASONS, premiere(2)),
    ).toEqual({
      refused: {
        reason: "premiere_title_season_conflict",
        details: { season: 2, premiereDate: "2021-03-01", airDate: "2021-03-01", titleSeason: 3 },
      },
    });
    expect(
      placeCatalogEntryByPremiere(entry("某剧", 10, 2021), SEASONS, {
        ...premiere(2),
        imdbConflict: "35000000",
      }),
    ).toMatchObject({ refused: { reason: "premiere_imdb_conflict" } });
    // Two titles naming different seasons contradict the premiere whichever it matches.
    expect(
      placeCatalogEntryByPremiere(
        { ...entry("Example Season 3", 10, 2021), originalTitle: "Example Season 2" },
        SEASONS,
        premiere(2),
      ),
    ).toMatchObject({
      refused: { reason: "premiere_title_season_conflict", details: { titleSeason: 3 } },
    });
    // A bare trailing number is no explicit season: 「深夜食堂3」 premiered on S3 of its own accord.
    expect(
      placeCatalogEntryByPremiere(entry("某剧3", 10, 2021), SEASONS, premiere(2)),
    ).toMatchObject({ placement: { season: 2 } });
  });

  test("the title's season wins over the premiere's only at its exact count, both of the year (#551)", () => {
    // tv:327703, S1–S11 all of 2026: Douban dates 第七季 2026-09-15, the day S8 began.
    const counts = [94, 88, 63, 41, 64, 65, 84, 72, 141, 146, 149];
    const seasons = (change: Partial<Record<number, Partial<Season>>> = {}): Season[] =>
      counts.map((episodeCount, i) => ({
        season: i + 1,
        episodeCount,
        airYear: 2026,
        ...change[i + 1],
      }));
    const title = "护镖人之无敌镖人，开局护送灭世帝女第七季";
    const s7 = entry(title, 84, 2026);
    const onS8 = premiere(8, 1, "2026-09-15");
    // No `premiere` on the placement: a date that didn't match is evidence of nothing.
    expect(placeCatalogEntryByPremiere(s7, seasons(), onS8)).toEqual({
      placement: { season: 7, rule: "same_year_and_count" },
    });
    expect(
      placeCatalogEntryByPremiere(s7, seasons(), { ...onS8, imdbConflict: "38931507" }),
    ).toMatchObject({ placement: { season: 7 } });

    const refusedWith = { refused: { reason: "premiere_title_season_conflict" } };
    const names = (list: Record<number, string>) => ({ names: list, seriesTitles: ["护镖人"] });
    for (const [side, tmdb, date, tmdbNames] of [
      // Counts: near, unknown, too small, or the premiere's season at the entry's too.
      [entry(title, 83, 2026), seasons(), onS8],
      [entry(title, 0, 2026), seasons(), onS8],
      [entry(title, 3, 2026), seasons({ 7: { episodeCount: 3 } }), onS8],
      [s7, seasons({ 8: { episodeCount: 84 } }), onS8],
      [s7, seasons({ 8: { episodeCount: 86 } }), { ...onS8, seasonEpisodes: 84 }],
      // Years: S7 of another, undated, or the premiere's season of another.
      [s7, seasons({ 7: { airYear: 2025 } }), onS8],
      [s7, seasons({ 7: { airYear: null } }), onS8],
      [s7, seasons({ 8: { airYear: 2025 } }), onS8],
      // A season TMDB doesn't list, two titles at odds, or a part of the season.
      [entry("护镖人 第十二季", 84, 2026), seasons(), onS8],
      [{ ...s7, originalTitle: "Escort Season 6" }, seasons(), onS8],
      [entry(`${title} Part 2`, 84, 2026), seasons(), onS8],
      [entry(`${title}（下）`, 84, 2026), seasons(), onS8],
      [{ ...s7, originalTitle: "Escort Part 2" }, seasons(), onS8],
      // The show took this name at S2: its 第七季 may be TMDB's S8.
      [
        entry("护镖人 第六季", 65, 2026),
        seasons(),
        onS8,
        names({ 1: "镖行天下", 2: "护镖人之初", 8: "护镖人之终" }),
      ],
    ] as [typeof s7, Season[], ReturnType<typeof premiere>, ReturnType<typeof names>?][])
      expect(placeCatalogEntryByPremiere(side, tmdb, date, tmdbNames ?? null)).toMatchObject(
        refusedWith,
      );
  });

  test("a later part never starts on episode 1 of the season it names (#548)", () => {
    expect(
      placeCatalogEntryByPremiere(
        entry("石纪元 第三季 Part 2", 11, 2023),
        [{ season: 3, episodeCount: 22, airYear: 2023 }],
        premiere(3, 1, "2023-04-06"),
      ),
    ).toMatchObject({ refused: { reason: "premiere_title_part_conflict", details: { part: 2 } } });
  });

  test("a start past episode 1 is left to the other rules, its title notwithstanding", () => {
    // 「华灯初上 第二季」 is TMDB S1 from E9: the gap rule (#318) places it.
    expect(
      placeCatalogEntryByPremiere(
        entry("华灯初上 第二季", 8, 2021),
        [{ season: 1, episodeCount: 24, airYear: 2021 }],
        premiere(1, 9),
      ),
    ).toBeNull();
  });

  test("it comes before the year and count rules", () => {
    // Douban dates the entry 2020, when TMDB's S1 aired: by year and count alone it is S1.
    const source = entry("某剧", 10, 2020);
    const target = { baseline: "tmdb" as const, seasons: SEASONS, title: "某剧" };
    expect(placeCatalogEntrySeasonWithTmdb(source, target, SEASONS).placement).toEqual({
      season: 1,
      rule: "same_year_and_count",
    });
    // A title naming 「第二季」 is not S1 by year and count alone (#517).
    expect(
      placeCatalogEntrySeasonWithTmdb(entry("某剧 第二季", 10, 2020), target, SEASONS).placement,
    ).toBeNull();
    expect(placeCatalogEntrySeasonWithTmdb(source, target, SEASONS, null, premiere(2))).toEqual({
      placement: {
        season: 2,
        rule: "premiere_date",
        premiere: { date: "2021-03-01", airDate: "2021-03-01" },
      },
      seasons: SEASONS,
      targetPlacement: null,
    });
    // Refused: no other rule may place it either, though one would.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("某剧 第二季", 10, 2021),
        target,
        SEASONS,
        null,
        premiere(1),
      ),
    ).toMatchObject({ placement: null, refused: { reason: "premiere_title_season_conflict" } });
  });

  test("the season the target's own entry moves to is refused", () => {
    // The target is 「某剧 第二季」's own media, holding the series: its entry is TMDB S2 (#272).
    const target = {
      baseline: "douban" as const,
      seasons: [{ season: 1, episodeCount: 10, airYear: 2021 }],
      title: "某剧 第二季",
    };
    expect(
      placeCatalogEntrySeasonWithTmdb(entry("某剧", 10, 2021), target, SEASONS, null, premiere(2)),
    ).toMatchObject({ placement: null, refused: { reason: "premiere_season_held_by_target" } });
  });
});

describe("ADR 0009 measurement: entries from the season-placement issues", () => {
  type Series = { title: string; seasons: Record<string, [number, number | null]> } & {
    episodes: Record<string, [number, string | null][]>;
  };
  const seriesOf = (id: string) => (historical.series as unknown as Record<string, Series>)[id]!;
  const results = historical.cases.map((c) => {
    const series = seriesOf(c.tmdb);
    const located = locateCatalogEntryPremiere(
      c.pubdate,
      airDates(series.episodes as unknown as Record<number, [number, string | null][]>),
    );
    const seasons = Object.entries(series.seasons).map(([n, [episodeCount, airYear]]) => ({
      season: Number(n),
      episodeCount,
      airYear,
    }));
    const byPremiere = located
      ? placeCatalogEntryByPremiere(
          entry(c.title, c.episodes, Number(c.pubdate[0]!.slice(0, 4))),
          seasons,
          located,
        )
      : null;
    return { ...c, located, byPremiere };
  });

  test("never a season other than the one the entry is on", () => {
    for (const r of results) {
      // Where the entry is now (`placed`): what the rules placed and later fixes left.
      if (r.byPremiere && "placement" in r.byPremiere)
        expect([r.title, r.byPremiere.placement.season, 1]).toEqual([
          r.title,
          r.placed!.season,
          r.placed!.firstEpisode,
        ]);
      expect([r.title, Boolean(r.byPremiere && "refused" in r.byPremiere)]).toEqual([
        r.title,
        false,
      ]);
    }
  });

  test("the rest is left to the other rules", () => {
    const left = results.filter((r) => !r.byPremiere).map((r) => r.title);
    expect(left).toEqual([
      "奇葩说 第一季", // TMDB lists two audition episodes first: S1 E3
      "京剧猫（下）", // Douban dates another release
      "新西游记 第六季", // premiered a week before TMDB's S6, on S5 E5
      "猜猜我有多爱你 第一季",
      "大主宰 年番1", // 52 of TMDB S1's 157
      "华灯初上 第二季", // S1 from E9
      "何百芮的地狱毒白",
      "通灵之王 第二季", // TMDB dates no episode
      "万物生灵", // no full date
      "大主宰 年番2",
      "翘胡子猫爸 第一季", // a month only
      "大主宰 年番3",
    ]);
    expect(results.length - left.length).toBe(59);
  });

  test("split, one more and one fewer line up as their rules do", () => {
    const ruleOf = (title: string) => {
      const r = results.find((x) => x.title === title)!;
      return r.byPremiere && "placement" in r.byPremiere ? r.byPremiere.placement.rule : null;
    };
    expect(ruleOf("一年一度喜剧大赛 第二季")).toBe("split_episodes");
    expect(ruleOf("脱口秀和Ta的朋友们 第三季")).toBe("split_episodes");
    expect(ruleOf("万物生灵 第二季")).toBe("trailing_extra_episode");
    expect(ruleOf("干杯酒吧 第九季")).toBe("one_episode_fewer");
    expect(ruleOf("福尔摩斯：基本演绎法 第七季")).toBe("premiere_date");
  });
});

describe("fetching premieres for a merge", () => {
  const STRUCTURE: TmdbSeasonStructure = {
    nativeId: "tv:100",
    seasons: [
      { season: 1, episodeCount: 10, airYear: 2020 },
      { season: 2, episodeCount: 10, airYear: 2021 },
    ],
  };
  const gateway = (imdbFor: (season: number) => string | null) =>
    ({
      async fetchSeasonEpisodes(tvId: string, season: number) {
        expect(tvId).toBe("100");
        return season === 1
          ? [{ episode: 1, title: null, airDate: "2020-01-05" }]
          : [{ episode: 1, title: null, airDate: "2021-03-01" }];
      },
      async fetchEpisodeImdbId(_tvId: string, season: number) {
        return imdbFor(season);
      },
    }) as unknown as TmdbGateway;
  const outbound = (imdbSubject: string | null) =>
    createFakeOutboundClient({
      fetchExternal(request) {
        const respond = (body: unknown) => ({
          status: 200,
          headers: {},
          body: JSON.stringify(body),
          url: request.url,
        });
        const url = new URL(request.url);
        if (url.pathname.endsWith("/subject/30000001"))
          return respond({ title: "某剧 第二季", is_tv: true, pubdate: ["2021-03-01(中国大陆)"] });
        if (url.pathname === "/api/v2/search/subjects" && url.searchParams.get("q") === "tt0000002")
          return respond({
            subjects: { items: imdbSubject ? [{ target_type: "tv", target_id: imdbSubject }] : [] },
          });
        if (url.pathname.endsWith(`/subject/${imdbSubject}/desc`))
          return respond({ html: "<td>IMDb</td><td>tt0000002</td>" });
        throw new Error(`unexpected ${request.url}`);
      },
    });
  const ENTRY = [{ mediaId: "m-1", doubanId: "30000001" }];

  test("keyed by the entry's media, checked against Douban's filing of the season", async () => {
    const placed = await withCatalogEntryPremieres(STRUCTURE, ENTRY, {
      tmdb: gateway(() => "tt0000002"),
      outbound: outbound("30000001"),
    });
    expect(placed?.entryPremieres).toEqual({
      "m-1": { season: 2, firstEpisode: 1, premiereDate: "2021-03-01", airDate: "2021-03-01" },
    });
    const elsewhere = await withCatalogEntryPremieres(STRUCTURE, ENTRY, {
      tmdb: gateway(() => "tt0000002"),
      outbound: outbound("39999999"),
    });
    expect(elsewhere?.entryPremieres?.["m-1"]?.imdbConflict).toBe("39999999");
    const unfiled = await withCatalogEntryPremieres(STRUCTURE, ENTRY, {
      tmdb: gateway(() => null),
      outbound: outbound(null),
    });
    expect(unfiled?.entryPremieres?.["m-1"]?.imdbConflict).toBeUndefined();
  });

  test("a failed fetch leaves the structure as it was", async () => {
    const failing = {
      async fetchSeasonEpisodes() {
        throw new Error("tmdb down");
      },
    } as unknown as TmdbGateway;
    expect(
      await withCatalogEntryPremieres(STRUCTURE, ENTRY, {
        tmdb: failing,
        outbound: outbound(null),
      }),
    ).toBe(STRUCTURE);
    expect(
      await withCatalogEntryPremieres({ ...STRUCTURE, nativeId: "movie:100" }, ENTRY, {
        tmdb: failing,
        outbound: outbound(null),
      }),
    ).toEqual({ ...STRUCTURE, nativeId: "movie:100" });
  });
});

// tmdb:tv:108210 「中国好声音」 S11 「中国好声音2022」: 15 episodes on TMDB. E1 「刘德华加盟！梁静茹唱情歌」
// aired 2022-08-05, weekly on Fridays to E11 on 2022-10-28 (the dates between abridged here);
// E12 「李荣浩携队员深情合唱」 and E13 「冠军诞生！刘德华金曲串烧引合唱」 are named but undated, E14 and
// E15 only 「第 14 集」「第 15 集」. Douban's 「中国好声音2022」 (35794141): 13 集 from 2022-08-05.
const VOICE_S11: [number, string | null, string | null][] = [
  [1, "2022-08-05", "刘德华加盟！梁静茹唱情歌"],
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n): [number, string | null, string | null] => [
    n,
    new Date(Date.UTC(2022, 7, 5 + 7 * (n - 1))).toISOString().slice(0, 10),
    `第${n}期`,
  ]),
  [11, "2022-10-28", "第11期"],
  [12, null, "李荣浩携队员深情合唱"],
  [13, null, "冠军诞生！刘德华金曲串烧引合唱"],
  [14, null, "第 14 集"],
  [15, null, "第 15 集"],
];
const VOICE_SEASONS: Season[] = [
  { season: 10, episodeCount: 13, airYear: 2021 },
  { season: 11, episodeCount: 15, airYear: 2022 },
];
const VOICE_2022 = entry("中国好声音2022", 13, 2022);
const titledAirDates = (
  seasons: Record<number, [episode: number, airDate: string | null, title: string | null][]>,
): SeriesEpisodeAirDates =>
  new Map(
    Object.entries(seasons).map(([n, list]) => [
      Number(n),
      list.map(([episode, airDate, title]) => ({ episode, airDate, title })),
    ]),
  );
const NOW = Date.parse("2026-12-15T00:00:00Z");

describe("placeholders after a finished season's finale (#464)", () => {
  const locate = (
    s11: [number, string | null, string | null][],
    now = NOW,
    s12: [number, string | null, string | null][] = [],
  ) =>
    locateCatalogEntryPremiere(
      ["2022-08-05"],
      titledAirDates({ 10: [[1, "2021-07-30", "第1期"]], 11: s11, 12: s12 }),
      now,
    );

  test("中国好声音2022 is tv:108210's S11, its 13 集 TMDB's 15 less two placeholders", () => {
    const located = locate(VOICE_S11);
    expect(located).toEqual({
      season: 11,
      firstEpisode: 1,
      premiereDate: "2022-08-05",
      airDate: "2022-08-05",
      seasonEpisodes: 13,
    });
    expect(placeCatalogEntryByPremiere(VOICE_2022, VOICE_SEASONS, located!)).toEqual({
      placement: {
        season: 11,
        rule: "premiere_date",
        premiere: { date: "2022-08-05", airDate: "2022-08-05" },
      },
    });
    // The merge into 「中国好声音」 (a117a3a2, holding tv:108210) places it there too.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        VOICE_2022,
        { baseline: "tmdb", seasons: VOICE_SEASONS, title: "中国好声音" },
        VOICE_SEASONS,
        { names: { 10: "中国好声音2021", 11: "中国好声音2022" }, seriesTitles: ["中国好声音"] },
        located,
      ).placement,
    ).toMatchObject({ season: 11, rule: "premiere_date" });
  });

  test("named or dated episodes at the end are real ones: the count stands", () => {
    const place = (s11: [number, string | null, string | null][], now = NOW) => {
      const located = locate(s11, now);
      return located && placeCatalogEntryByPremiere(VOICE_2022, VOICE_SEASONS, located);
    };
    // Without the placeholders' count, 13 on 15 fits no rule.
    expect(
      placeCatalogEntryByPremiere(VOICE_2022, VOICE_SEASONS, {
        season: 11,
        firstEpisode: 1,
        premiereDate: "2022-08-05",
        airDate: "2022-08-05",
      }),
    ).toBeNull();
    // E14 and E15 named.
    const named = VOICE_S11.map(([n, d, t]): [number, string | null, string | null] =>
      n > 13 ? [n, d, `决赛夜（${n}）`] : [n, d, t],
    );
    expect(locate(named)).not.toHaveProperty("seasonEpisodes");
    expect(place(named)).toBeNull();
    // E14 and E15 dated.
    const dated = VOICE_S11.map(([n, d, t]): [number, string | null, string | null] =>
      n > 13 ? [n, `2022-11-${n}`, t] : [n, d, t],
    );
    expect(place(dated)).toBeNull();
    // The season still airing (its last dated episode under a year ago, no later season): the
    // placeholders may be episodes to come.
    expect(place(VOICE_S11, Date.parse("2022-12-01T00:00:00Z"))).toBeNull();
    // A later season airing since says it has finished.
    expect(
      locate(VOICE_S11, Date.parse("2023-08-01T00:00:00Z"), [[1, "2023-07-28", "第1期"]]),
    ).toMatchObject({ season: 11, seasonEpisodes: 13 });
    // Names TMDB didn't send can't tell a placeholder.
    expect(
      locateCatalogEntryPremiere(
        ["2022-08-05"],
        airDates({ 11: VOICE_S11.map(([n, d]): [number, string | null] => [n, d]) }),
        NOW,
      ),
    ).not.toHaveProperty("seasonEpisodes");
  });

  test("an entry whose count the placeholders don't explain still places nothing", () => {
    const located = locate(VOICE_S11)!;
    // 10 on 13 fits no rule either.
    expect(
      placeCatalogEntryByPremiere(entry("中国好声音2022", 10, 2022), VOICE_SEASONS, located),
    ).toBeNull();
  });
});

// tmdb:tv:103863 《中国新说唱》: S1 「中国有嘻哈」 (2017, 12), S2 「中国新说唱2018」 (2018, 13), E1
// 2018-07-14. Douban's 「中国新说唱 第一季」 (27186315): 13 集 from 2018-07-14, the show's first
// season under its new name.
const RAP_SEASONS: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2017 },
  { season: 2, episodeCount: 13, airYear: 2018 },
  { season: 3, episodeCount: 12, airYear: 2019 },
];
const RAP_NAMES = {
  names: { 1: "中国有嘻哈", 2: "中国新说唱2018", 3: "中国新说唱2019" },
  seriesTitles: ["中国新说唱", "The Rap of China"],
};
const RAP_PREMIERE = {
  season: 2,
  firstEpisode: 1,
  premiereDate: "2018-07-14",
  airDate: "2018-07-14",
};

describe("a show renamed at a later season numbers its seasons anew (#464)", () => {
  const RAP_1 = entry("中国新说唱 第一季", 13, 2018);

  test("中国新说唱 第一季 is tv:103863's S2 「中国新说唱2018」, after S1 「中国有嘻哈」", () => {
    expect(placeCatalogEntryByPremiere(RAP_1, RAP_SEASONS, RAP_PREMIERE, RAP_NAMES)).toEqual({
      placement: {
        season: 2,
        rule: "premiere_date",
        premiere: { date: "2018-07-14", airDate: "2018-07-14" },
      },
    });
    // The merge into 「中国有嘻哈」 (740d2e75, holding tv:103863).
    expect(
      placeCatalogEntrySeasonWithTmdb(
        RAP_1,
        { baseline: "tmdb", seasons: RAP_SEASONS, title: "中国有嘻哈" },
        RAP_SEASONS,
        RAP_NAMES,
        RAP_PREMIERE,
      ).placement,
    ).toMatchObject({ season: 2, rule: "premiere_date" });
    // 「第二季」 is S3 by the same count.
    expect(
      placeCatalogEntryByPremiere(
        entry("中国新说唱 第二季", 12, 2019),
        RAP_SEASONS,
        { ...RAP_PREMIERE, season: 3, premiereDate: "2019-07-13", airDate: "2019-07-13" },
        RAP_NAMES,
      ),
    ).toMatchObject({ placement: { season: 3 } });
  });

  test("a title season the names don't explain is still refused", () => {
    const refused = (
      e: ReturnType<typeof entry>,
      names: typeof RAP_NAMES | null,
      seasons = RAP_SEASONS,
    ) => placeCatalogEntryByPremiere(e, seasons, RAP_PREMIERE, names);
    // No season names to show a rename.
    expect(refused(RAP_1, null)).toMatchObject({
      refused: { reason: "premiere_title_season_conflict" },
    });
    // Counted from the rename, S2 is 「第一季」, not 「第三季」.
    expect(refused(entry("中国新说唱 第三季", 13, 2018), RAP_NAMES)).toMatchObject({
      refused: { reason: "premiere_title_season_conflict", details: { titleSeason: 3 } },
    });
    // Generic season names show no rename (「新西游记 第六季」-like titles).
    expect(
      refused(RAP_1, {
        names: { 1: "第 1 季", 2: "中国新说唱2018", 3: "第 3 季" },
        seriesTitles: ["中国新说唱"],
      }),
    ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
    expect(
      refused(entry("新西游记 第五季", 13, 2018), {
        names: { 1: "第 1 季", 2: "第 2 季", 3: "第 3 季" },
        seriesTitles: ["新西游记"],
      }),
    ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
    // The title's name already on S1: no rename, 第一季 is S1.
    expect(
      refused(RAP_1, {
        names: { 1: "中国新说唱2017", 2: "中国新说唱2018", 3: "中国新说唱2019" },
        seriesTitles: ["中国新说唱"],
      }),
    ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
    // Another show's name altogether (a namesake premiering the same day).
    expect(refused(entry("说唱新世代 第一季", 13, 2018), RAP_NAMES)).toMatchObject({
      refused: { reason: "premiere_title_season_conflict" },
    });
  });
});

describe("a show renamed to the start of its old name (#554)", () => {
  // tv:98031: S1–S4 「奔跑吧兄弟 第N季」, S5 on 「奔跑吧 第1季」….
  const SEASONS_98031: Season[] = [
    [15, 2014],
    [12, 2015],
    [12, 2015],
    [12, 2016],
    [12, 2017],
    [12, 2018],
    [12, 2019],
  ].map(([episodeCount, airYear], i) => ({
    season: i + 1,
    episodeCount: episodeCount!,
    airYear: airYear!,
  }));
  const named = (change: Record<number, string> = {}) => ({
    names: {
      1: "奔跑吧兄弟 第1季",
      2: "奔跑吧兄弟 第2季",
      3: "奔跑吧兄弟 第3季",
      4: "奔跑吧兄弟 第4季",
      5: "奔跑吧 第1季",
      6: "奔跑吧 第2季",
      7: "奔跑吧 第3季",
      ...change,
    },
    seriesTitles: ["奔跑吧", "奔跑吧"],
  });
  const place = (title: string, names: ReturnType<typeof named> | null, season = 6) =>
    placeCatalogEntryByPremiere(
      entry(title, 13, 2018),
      SEASONS_98031,
      premiere(season, 1, "2018-04-13"),
      names,
    );
  const refused = { refused: { reason: "premiere_title_season_conflict" } };

  test("奔跑吧 第二季 is S6, counted from S5 「奔跑吧 第1季」", () => {
    expect(place("奔跑吧 第二季", named())).toMatchObject({
      placement: { season: 6, rule: "one_episode_fewer", premiere: { date: "2018-04-13" } },
    });
    // By its old name it is S6 as TMDB counts, by its new one only 第二季.
    expect(place("奔跑吧兄弟 第六季", named())).toMatchObject({ placement: { season: 6 } });
    for (const title of ["奔跑吧 第一季", "奔跑吧 第三季", "奔跑吧兄弟 第二季"])
      expect(place(title, named())).toMatchObject(refused);
  });

  test("names that don't show the rename, or number the season otherwise, are refused", () => {
    const changes: Record<number, string>[] = [
      // The new name on S1 already, bare or before a subtitle: no rename.
      { 1: "奔跑吧 第1季" },
      { 1: "奔跑吧：兄弟 第1季" },
      { 1: "奔跑吧2014 第1季" },
      // An unnumbered name may be this show's too.
      { 1: "奔跑吧兄弟" },
      { 2: "第 2 季" },
      // Counted from S5, S6 is its second; TMDB says third.
      { 6: "奔跑吧 第3季" },
    ];
    for (const change of changes)
      expect(place("奔跑吧 第二季", named(change)), JSON.stringify(change)).toMatchObject(refused);
    expect(place("奔跑吧 第二季", null)).toMatchObject(refused);
  });
});

describe("a premiere on the season the show's own entry of that number holds (#551)", () => {
  // tv:336651 「持械入宋」: S1–S10 of 100 episodes, S9 and S10 undated, each season out in one day.
  const starts: (string | null)[] = [
    "2026-07-29",
    "2026-08-22",
    "2026-09-10",
    "2026-09-16",
    "2026-09-20",
    "2026-09-23",
    "2026-10-04",
    "2026-10-11",
    null,
    null,
    "2026-11-15",
  ];
  const seasons: Season[] = starts.map((date, i) => ({
    season: i + 1,
    episodeCount: i === 10 ? 113 : 100,
    airYear: date ? 2026 : null,
  }));
  const episodes = airDates(
    Object.fromEntries(
      starts.map((date, i) => [
        i + 1,
        Array.from({ length: 100 }, (_, e): [number, string | null] => [e + 1, date]),
      ]),
    ),
  );
  const holderOf = (title: string, originalTitle: string | null = null) => ({
    doubanId: "38650437",
    title,
    originalTitle,
  });
  const at = (date: string) => locateCatalogEntryPremiere([date], episodes)!;

  test("Douban's dates land on the season beside the one the title names", () => {
    expect(at("2026-08-21")).toMatchObject({ season: 2, firstEpisode: 1 });
    expect(at("2026-09-10")).toMatchObject({ season: 3, firstEpisode: 1 });
    expect(at("2026-09-16")).toMatchObject({ season: 4, firstEpisode: 1 });
    // Two days after S7 is on none of its episodes, but five before S8: its preview (#475).
    expect(at("2026-10-06")).toMatchObject({ season: 8, firstEpisode: 1, leadInDays: 5 });
    expect(locateCatalogEntryPremiere(["2026-10-23"], episodes)).toBeNull();
  });

  test.each([
    ["第一季", "2026-08-21", "第二季", 1],
    ["第四季", "2026-09-10", "第三季", 4],
    ["第五季", "2026-09-16", "第四季", 5],
    ["第七季", "2026-10-06", "第八季", 7],
  ])("持械入宋：%s (%s) goes by its title beside 「%s」", (own, date, held, season) => {
    const side = entry(`持械入宋：${own}`, 100, 2026);
    expect(
      placeCatalogEntryByPremiere(side, seasons, {
        ...at(date),
        seasonHolder: holderOf(`持械入宋：${held}`),
      }),
    ).toEqual({ placement: { season, rule: "same_year_and_count" } });
    expect(placeCatalogEntryByPremiere(side, seasons, at(date))).toMatchObject({
      refused: { reason: "premiere_title_season_conflict" },
    });
  });

  test("anything short of that is still refused", () => {
    const s4 = entry("持械入宋：第四季", 100, 2026);
    const onS3 = at("2026-09-10");
    const held = holderOf("持械入宋：第三季");
    const cases: [typeof s4, Season[], ReturnType<typeof holderOf>][] = [
      // The entry there: another number, none, another show, or titles at odds.
      [s4, seasons, holderOf("持械入宋：第二季")],
      [s4, seasons, holderOf("持械入宋")],
      [s4, seasons, holderOf("持械入宋3")],
      [s4, seasons, holderOf("持械入宋：宣和铁骑 第三季")],
      [s4, seasons, holderOf("持械入宋：第三季", "Armed Song Season 2")],
      // The named season two away, of another count or year, or a part of it.
      [entry("持械入宋：第五季", 100, 2026), seasons, held],
      [entry("持械入宋：第四季", 99, 2026), seasons, held],
      [s4, seasons.map((s) => (s.season === 4 ? { ...s, airYear: 2025 } : s)), held],
      [entry("持械入宋：第四季 Part 2", 100, 2026), seasons, held],
    ];
    for (const [side, tmdb, seasonHolder] of cases)
      expect(
        placeCatalogEntryByPremiere(side, tmdb, { ...onS3, seasonHolder }),
        `${side.title} beside ${seasonHolder.title}`,
      ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
  });

  test("a season TMDB doesn't date places by its title between dated ones of the entry's year", () => {
    const target = { baseline: "tmdb" as const, seasons, title: "持械入宋", confirmedSeries: true };
    const place = (n: string, change: Partial<Record<number, Partial<Season>>> = {}, count = 100) =>
      placeCatalogEntrySeason(entry(`持械入宋：${n}`, count, 2026), {
        ...target,
        seasons: seasons.map((s) => ({ ...s, ...change[s.season] })),
      });
    for (const [n, season] of [
      ["第九季", 9],
      ["第十季", 10],
    ] as const)
      expect(place(n)).toEqual({ season, rule: "named_season_undated_count" });
    // Another count; a season TMDB doesn't list; or the years beside S10 leave it open.
    expect(place("第十季", {}, 99)).toBeNull();
    expect(place("第十二季")).toBeNull();
    expect(place("第十季", { 11: { airYear: 2027 } })).toBeNull();
    expect(place("第十季", { 11: { airYear: null } })).toBeNull();
    expect(place("第十季", { 8: { airYear: 2025 } })).toBeNull();
    expect(
      placeCatalogEntrySeason(entry("持械入宋：第十季", 100, 2026), {
        ...target,
        confirmedSeries: false,
      }),
    ).toBeNull();
  });
});

describe("premieres the exploration gate relies on (#463)", () => {
  test("笑有新生2026 (count unknown) is tv:306845's S2 「2026」, whose E1 aired on its premiere", () => {
    expect(
      placeCatalogEntryByPremiere(
        entry("笑有新生2026", 0, 2026),
        [
          { season: 1, episodeCount: 10, airYear: 2025 },
          { season: 2, episodeCount: 6, airYear: 2026 },
        ],
        { season: 2, firstEpisode: 1, premiereDate: "2026-11-07", airDate: "2026-11-07" },
      ),
    ).toMatchObject({ placement: { season: 2, rule: "premiere_date" } });
  });

  test("创造营2020 (10 期) is tv:102964's S3 「创造营2020」, 19 上/下 parts from its premiere", () => {
    expect(
      placeCatalogEntryByPremiere(
        entry("创造营2020", 10, 2020),
        [{ season: 3, episodeCount: 19, airYear: 2020 }],
        { season: 3, firstEpisode: 1, premiereDate: "2020-05-02", airDate: "2020-05-02" },
      ),
    ).toMatchObject({ placement: { season: 3, rule: "split_episodes", entryEpisodes: 10 } });
  });
});

// #475: Douban dates 「忙忙碌碌寻宝藏」 (14 期) from its 超前企划 on 2024-07-24; tv:259700's S1 begins
// with 第1期 on 2024-07-28 and lists 24: 第1期, 第2–12期 上/下, 收官篇.
describe("a premiere days before a season's episode 1 is its preview (#475)", () => {
  const weekly = (start: string, count: number, everyDays = 7) =>
    Array.from({ length: count }, (_, i): [number, string] => [
      i + 1,
      new Date(Date.parse(`${start}T00:00:00Z`) + i * everyDays * 86_400_000)
        .toISOString()
        .slice(0, 10),
    ]);
  const MANG = airDates({ 1: weekly("2024-07-28", 24, 4), 2: weekly("2025-08-01", 12) });
  const MANG_SEASONS: Season[] = [
    { season: 1, episodeCount: 24, airYear: 2024 },
    { season: 2, episodeCount: 12, airYear: 2025 },
  ];

  test("忙忙碌碌寻宝藏 is tv:259700's S1, its 14 期 the whole season", () => {
    const located = locateCatalogEntryPremiere(["2024-07-24"], MANG);
    expect(located).toEqual({
      season: 1,
      firstEpisode: 1,
      premiereDate: "2024-07-24",
      airDate: "2024-07-28",
      leadInDays: 4,
    });
    expect(
      placeCatalogEntryByPremiere(entry("忙忙碌碌寻宝藏", 14, 2024), MANG_SEASONS, located!),
    ).toEqual({
      placement: {
        season: 1,
        rule: "split_episodes",
        entryEpisodes: 14,
        premiere: { date: "2024-07-24", airDate: "2024-07-28", leadInDays: 4 },
      },
    });
  });

  test("more than a week before, within another season's run, or before two seasons: nothing", () => {
    expect(locateCatalogEntryPremiere(["2024-07-20"], MANG)).toBeNull();
    // Between two episodes of S1, five days before a S2 that follows straight on.
    const backToBack = airDates({ 1: weekly("2024-07-03", 4), 2: weekly("2024-07-25", 4) });
    expect(locateCatalogEntryPremiere(["2024-07-20"], backToBack)).toBeNull();
    const twoSeasons = airDates({ 1: weekly("2024-07-28", 4), 2: weekly("2024-07-30", 4) });
    expect(locateCatalogEntryPremiere(["2024-07-24"], twoSeasons)).toBeNull();
    // A date on an episode decides as before: no preview is looked for.
    expect(locateCatalogEntryPremiere(["2024-07-28"], MANG)).not.toHaveProperty("leadInDays");
  });

  test("a preview still refuses a title naming another season, and a count it can't explain", () => {
    const located = locateCatalogEntryPremiere(["2024-07-24"], MANG)!;
    expect(
      placeCatalogEntryByPremiere(entry("忙忙碌碌寻宝藏 第二季", 14, 2024), MANG_SEASONS, located),
    ).toMatchObject({ refused: { reason: "premiere_title_season_conflict" } });
    // 60 episodes are more than three parts of each of the entry's other 13.
    expect(
      placeCatalogEntryByPremiere(
        entry("忙忙碌碌寻宝藏", 14, 2024),
        [{ season: 1, episodeCount: 60, airYear: 2024 }],
        located,
      ),
    ).toBeNull();
    // Without the preview, 14 期 on 24 episodes line up by no rule.
    expect(
      placeCatalogEntryByPremiere(entry("忙忙碌碌寻宝藏", 14, 2024), MANG_SEASONS, {
        ...located,
        leadInDays: undefined,
      }),
    ).toBeNull();
  });

  test("a preview never lines up one to one: equal counts map the whole season, non-linear", () => {
    const located = locateCatalogEntryPremiere(["2024-07-24"], MANG)!;
    const seasons: Season[] = [{ season: 1, episodeCount: 14, airYear: 2024 }];
    const placed = placeCatalogEntryByPremiere(entry("忙忙碌碌寻宝藏", 14, 2024), seasons, located);
    expect(placed).toEqual({
      placement: {
        season: 1,
        rule: "split_episodes",
        entryEpisodes: 14,
        premiere: { date: "2024-07-24", airDate: "2024-07-28", leadInDays: 4 },
      },
    });
    if (!placed || "refused" in placed) throw new Error("expected a placement");
    // TMDB's E1 is not the entry's preview: the entry's E1–14 become the whole season, non-linear.
    const segment = {
      season: 1,
      baseline: "douban" as const,
      episodeStart: 1,
      episodeEnd: 14,
      targetEpisodeStart: 1,
    };
    expect(rebaseCatalogEntrySegments([segment], "douban", placed.placement, "tmdb")).toEqual([
      {
        season: 1,
        baseline: "tmdb",
        episodeStart: 1,
        episodeEnd: null,
        targetEpisodeStart: 1,
        nonLinear: true,
      },
    ]);
    // One fewer (TMDB leaves the preview out) and one more are whole-season too, never linear.
    for (const episodeCount of [13, 15]) {
      expect(
        placeCatalogEntryByPremiere(
          entry("忙忙碌碌寻宝藏", 14, 2024),
          [{ season: 1, episodeCount, airYear: 2024 }],
          located,
        ),
      ).toMatchObject({ placement: { rule: "split_episodes", entryEpisodes: 14 } });
    }
  });

  test("a preview on an entry of unknown or too few episodes places nothing", () => {
    const located = locateCatalogEntryPremiere(["2024-07-24"], MANG)!;
    expect(
      placeCatalogEntryByPremiere(entry("忙忙碌碌寻宝藏", 0, 2024), MANG_SEASONS, located),
    ).toBeNull();
    // 12 episodes on TMDB are fewer than the entry's 13 regular ones: no whole-season mapping.
    expect(
      placeCatalogEntryByPremiere(
        entry("忙忙碌碌寻宝藏", 14, 2024),
        [{ season: 1, episodeCount: 12, airYear: 2024 }],
        located,
      ),
    ).toBeNull();
  });
});

test("the merge's premiere carries the season's count without placeholders (#464)", async () => {
  const tmdb = {
    async fetchSeasonEpisodes(_tvId: string, season: number) {
      return season === 11
        ? VOICE_S11.map(([episode, airDate, title]) => ({ episode, airDate, title }))
        : [{ episode: 1, title: "第1期", airDate: "2021-07-30" }];
    },
    async fetchEpisodeImdbId() {
      return null;
    },
  } as unknown as TmdbGateway;
  const outbound = createFakeOutboundClient({
    fetchExternal(request) {
      if (request.url.includes("/subject/35794141"))
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            title: "中国好声音2022",
            is_tv: true,
            pubdate: ["2022-08-05(中国大陆)"],
          }),
          url: request.url,
        };
      throw new Error(`unexpected ${request.url}`);
    },
  });
  const structure = await withCatalogEntryPremieres(
    { nativeId: "tv:108210", seasons: VOICE_SEASONS },
    [{ mediaId: "ab85ef71", doubanId: "35794141" }],
    { tmdb, outbound },
  );
  expect(structure?.entryPremieres?.ab85ef71).toMatchObject({ season: 11, seasonEpisodes: 13 });
});

describe("the first of two Douban seasons TMDB folds into one (#627)", () => {
  const FUTURAMA = [
    { season: 0, episodeCount: 6, airYear: 2007 },
    { season: 1, episodeCount: 9, airYear: 1999 },
    { season: 2, episodeCount: 20, airYear: 1999 },
    { season: 3, episodeCount: 15, airYear: 2000 },
    { season: 4, episodeCount: 12, airYear: 2001 },
    { season: 5, episodeCount: 16, airYear: 2002 },
    { season: 6, episodeCount: 26, airYear: 2010 },
    { season: 7, episodeCount: 26, airYear: 2012 },
  ];
  // tv:615 S6 as TMDB dates it.
  const S6_DATES = [
    "2010-06-24",
    "2010-06-24",
    "2010-07-01",
    "2010-07-08",
    "2010-07-15",
    "2010-07-22",
    "2010-07-29",
    "2010-08-05",
    "2010-08-12",
    "2010-08-19",
    "2010-08-26",
    "2010-09-02",
    "2010-11-21",
    "2011-06-23",
    "2011-06-23",
    "2011-06-30",
    "2011-07-07",
    "2011-07-14",
    "2011-07-21",
    "2011-07-28",
    "2011-08-04",
    "2011-08-11",
    "2011-08-18",
    "2011-08-25",
    "2011-09-01",
    "2011-09-08",
  ];
  const located = locateCatalogEntryPremiere(
    ["2010-06-24"],
    new Map([[6, S6_DATES.map((airDate, i) => ({ episode: i + 1, airDate }))]]),
  )!;
  const entry = (matchedSeriesId?: boolean) => ({
    baseline: "douban" as const,
    seasons: [{ season: 1, episodeCount: 13, airYear: 2010 }],
    title: "飞出个未来 第七季",
    originalTitle: "Futurama Season 7",
    ...(matchedSeriesId === undefined ? {} : { matchedSeriesId }),
  });
  const placement = {
    season: 6,
    rule: "first_annual_part",
    entryEpisodes: 13,
    premiere: { date: "2010-06-24", airDate: "2010-06-24" },
  };

  test("the first year's run reaches past the holiday special, the first batch doesn't", () => {
    expect(located).toMatchObject({ season: 6, firstBatchEpisodes: 12, firstYearEpisodes: 13 });
  });

  test("飞出个未来 第七季 is S6 E1–13, whatever TMDB has added to the specials since", () => {
    const parent = (specials: number) => ({
      baseline: "tmdb" as const,
      title: "飞出个未来",
      seasons: FUTURAMA.map((s) => (s.season === 0 ? { ...s, episodeCount: specials } : s)),
    });
    for (const specials of [6, 5])
      expect(
        placeCatalogEntrySeasonWithTmdb(entry(true), parent(specials), FUTURAMA, null, located),
      ).toMatchObject({ placement });
    // A parent numbering an earlier season otherwise is not on TMDB's numbers.
    const other = parent(6).seasons.map((s) => (s.season === 5 ? { ...s, episodeCount: 5 } : s));
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry(true),
        { ...parent(6), seasons: other },
        FUTURAMA,
        null,
        located,
      ).placement,
    ).toBeNull();
  });

  test("a merge that matched no ID of the series, or Douban's filing elsewhere, refuses it", () => {
    expect(placeCatalogEntryByPremiere(entry(false), FUTURAMA, located)).toMatchObject({
      refused: { reason: "premiere_title_season_conflict" },
    });
    expect(
      placeCatalogEntryByPremiere(entry(true), FUTURAMA, { ...located, imdbConflict: "1" }),
    ).toMatchObject({ refused: { reason: "premiere_imdb_conflict" } });
  });
});
