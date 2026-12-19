import { describe, expect, test } from "vite-plus/test";
import {
  joinsSeasonsOfOneCollection,
  placeCatalogEntrySeason,
  placementCollectionJoin,
  sharesHeldSeriesExternalId,
} from "../src/duplicate-merge-policy.ts";

// #511: tmdb:tv:387 「海绵宝宝」 counts its 11-minute shorts; Douban the half-hour episodes. Only
// the seasons the issue reports are listed.
const SPONGEBOB = [
  { season: 5, episodeCount: 36, airYear: 2007 },
  { season: 6, episodeCount: 47, airYear: 2008 },
  { season: 9, episodeCount: 47, airYear: 2012 },
  { season: 15, episodeCount: 24, airYear: 2024 },
  { season: 16, episodeCount: 22, airYear: 2025 },
];
const target = { baseline: "tmdb" as const, seasons: SPONGEBOB, confirmedSeries: true };
const entry = (title: string, episodeCount: number, airYear: number, shared = true) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
  originalTitle: title,
  sharesSeriesExternalId: shared,
});

describe("a named season TMDB counts in segments (#511)", () => {
  test.each([
    ["海绵宝宝 第五季", 20, 2007, 5],
    ["海绵宝宝 第六季", 26, 2008, 6],
    ["海绵宝宝 第九季", 26, 2012, 9],
    ["海绵宝宝 第十五季", 13, 2024, 15],
    ["海绵宝宝 第十六季", 13, 2025, 16],
  ])("%s (%i 集, %i) is S%i, whole and non-linear", (title, episodes, year, season) => {
    expect(placeCatalogEntrySeason(entry(title, episodes, year), target)).toEqual({
      season,
      rule: "split_episodes",
      entryEpisodes: episodes,
    });
  });

  test.each([
    // Illustrative cases around 「海绵宝宝 第五季」 (S5: 2007, 36).
    ["without a matched IMDb/TVDB ID", entry("海绵宝宝 第五季", 20, 2007, false)],
    ["of another year", entry("海绵宝宝 第五季", 20, 2006)],
    ["under one and a half times the count", entry("海绵宝宝 第五季", 25, 2007)],
    ["named by a bare number", entry("海绵宝宝5", 20, 2007)],
    ["of fewer than four episodes", entry("海绵宝宝 第十六季", 3, 2025)],
  ])("places nothing %s", (_, source) => {
    expect(placeCatalogEntrySeason(source, target)).toBeNull();
  });

  test("only an IMDb or TVDB match the target holds confirmed, beside its TMDB series, counts", () => {
    const holder = {
      baseline: "tmdb" as const,
      externalIds: [
        { namespace: "tmdb", nativeId: "tv:387", status: "confirmed" as const },
        { namespace: "imdb", nativeId: "tt0206512", status: "confirmed" as const },
      ],
    };
    const imdb = { namespace: "imdb", nativeId: "tt0206512" };
    const series = { nativeId: "tv:387", seasons: [] };
    expect(sharesHeldSeriesExternalId(imdb, holder, series)).toBe(true);
    expect(
      sharesHeldSeriesExternalId({ namespace: "tmdb", nativeId: "tv:387" }, holder, series),
    ).toBe(false);
    expect(sharesHeldSeriesExternalId({ ...imdb, nativeId: "tt0000001" }, holder, series)).toBe(
      false,
    );
    expect(sharesHeldSeriesExternalId(null, holder, series)).toBe(false);
    expect(sharesHeldSeriesExternalId(imdb, { ...holder, baseline: "douban" }, series)).toBe(false);
    expect(
      sharesHeldSeriesExternalId(
        imdb,
        {
          ...holder,
          externalIds: holder.externalIds.map((e) =>
            e.namespace === "imdb" ? { ...e, status: "seed_unconfirmed" as const } : e,
          ),
        },
        series,
      ),
    ).toBe(false);
    // Codex P1 on #513: seasons fetched for another TMDB series than the one the target holds, or
    // none fetched, are no evidence for a season split into segments.
    expect(sharesHeldSeriesExternalId(imdb, holder, { nativeId: "tv:999", seasons: [] })).toBe(
      false,
    );
    expect(sharesHeldSeriesExternalId(imdb, holder, null)).toBe(false);
  });
});

// #510: one season's episodes split between parent and orphan in one platform collection.
const seg = (season: number, start: number, end: number | null, position: number) => ({
  season,
  episodeStart: start,
  episodeEnd: end,
  targetEpisodeStart: position,
  baseline: "tmdb" as const,
  nonLinear: false,
  needsReview: false,
});

describe("one season's parts in one platform collection (#510)", () => {
  // 笑有新生 S2 (2026, 6) on bilibili ss349039: the parent E1–5 at 1–5, the orphan E6 at 6.
  const XIAO = [
    { season: 1, episodeCount: 10, airYear: 2025 },
    { season: 2, episodeCount: 6, airYear: 2026 },
  ];
  // 我推的歌 S1 (2026, 7) on Youku: the parent E1–3 at 1, 4, 7, the orphan E4–5 at 10, 13.
  const WO = [{ season: 1, episodeCount: 7, airYear: 2026 }];
  const parentWo = [seg(1, 1, 1, 1), seg(1, 2, 2, 4), seg(1, 3, 3, 7)];

  test("joins disjoint parts ordered alike in episodes and positions", () => {
    expect(joinsSeasonsOfOneCollection([seg(2, 6, 6, 6)], [seg(2, 1, 5, 1)], 2, "tmdb", XIAO)).toBe(
      true,
    );
    expect(
      joinsSeasonsOfOneCollection([seg(1, 4, 4, 10), seg(1, 5, 5, 13)], parentWo, 1, "tmdb", WO),
    ).toBe(true);
    // A season still airing joins only parts of its own season.
    expect(
      joinsSeasonsOfOneCollection([seg(1, 4, 5, 10)], parentWo, 1, "tmdb", WO, "same_season"),
    ).toBe(true);
  });

  test.each([
    // Illustrative: the orphan's E3 overlaps the parent's E3 at another position.
    ["an episode on both sides", [seg(1, 3, 3, 10)], parentWo],
    // Illustrative: the orphan's later episodes sit before the parent's.
    ["positions against the episodes", [seg(1, 4, 4, 1)], [seg(1, 1, 3, 4)]],
    // Illustrative: an open end runs to the season's last episode, over the orphan's.
    ["an open end over the other part", [seg(1, 6, 6, 20)], [seg(1, 1, null, 1)]],
  ])("blocks %s", (_, incoming, existing) => {
    expect(joinsSeasonsOfOneCollection(incoming, existing, 1, "tmdb", WO)).toBe(false);
  });

  test("a season still airing never joins beside another season", () => {
    expect(
      joinsSeasonsOfOneCollection(
        [seg(2, 1, 6, 11)],
        [seg(1, 1, 10, 1)],
        2,
        "tmdb",
        XIAO,
        "same_season",
      ),
    ).toBe(false);
    expect(
      joinsSeasonsOfOneCollection([seg(2, 1, 6, 11)], [seg(1, 1, 10, 1)], 2, "tmdb", XIAO),
    ).toBe(true);
  });

  test("the placement decides how a collection may join", () => {
    expect(placementCollectionJoin({ season: 2, rule: "same_year_and_count" })).toBe("seasons");
    expect(placementCollectionJoin({ season: 1, rule: "airing_same_year" })).toBe("same_season");
    expect(placementCollectionJoin({ season: 1, rule: "requested" })).toBeNull();
    expect(placementCollectionJoin(null)).toBeNull();
  });
});
