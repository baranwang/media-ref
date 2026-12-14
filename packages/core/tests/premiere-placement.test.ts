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
  placeCatalogEntrySeasonWithTmdb,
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
    // Douban dates 「第二季」 2020, when TMDB's S1 aired: by year and count alone it is S1.
    const source = entry("某剧 第二季", 10, 2020);
    const target = { baseline: "tmdb" as const, seasons: SEASONS, title: "某剧" };
    expect(placeCatalogEntrySeasonWithTmdb(source, target, SEASONS).placement).toEqual({
      season: 1,
      rule: "same_year_and_count",
    });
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
        if (request.url.includes("/subject/30000001"))
          return respond({ title: "某剧 第二季", is_tv: true, pubdate: ["2021-03-01(中国大陆)"] });
        if (request.url.includes("/movie/imdb/"))
          return respond(
            imdbSubject
              ? { id: `https://api.douban.com/movie/${imdbSubject}` }
              : { msg: "movie_not_found", code: 5000 },
          );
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
