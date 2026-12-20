import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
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
const confirmed = (seasons: Season[]) => ({
  baseline: "tmdb" as const,
  seasons,
  confirmedSeries: true,
});

// tmdb:tv:37472 「海底小纵队」 (Octonauts): S3's 20 episodes from 2013-09, aired on into 2014.
const OCTONAUTS: Season[] = [
  { season: 1, episodeCount: 50, airYear: 2010 },
  { season: 2, episodeCount: 22, airYear: 2012 },
  { season: 3, episodeCount: 20, airYear: 2013 },
  { season: 4, episodeCount: 24, airYear: 2015 },
];
// Douban's 「海底小纵队 第三季」 (26952865): The Octonauts Season 3, 20 集 of 2014.
const THIRD = entry("海底小纵队 第三季", 20, 2014, "The Octonauts Season 3");
const placed = { season: 3, rule: "named_season_adjacent_year" };
const replace = (season: Season) => OCTONAUTS.map((s) => (s.season === season.season ? season : s));

describe("a named season a year off at the entry's count (#497)", () => {
  test("海底小纵队 第三季 is S3 of the series the parent holds", () => {
    expect(placeCatalogEntrySeason(THIRD, confirmed(OCTONAUTS))).toEqual(placed);
    // The parent 「海底小纵队」 holds tv:37472 with TMDB's seasons as its own.
    const parent = { baseline: "tmdb" as const, seasons: OCTONAUTS, title: "海底小纵队" };
    expect(placeCatalogEntrySeasonWithTmdb(THIRD, parent, OCTONAUTS)).toEqual({
      placement: placed,
      seasons: null,
      targetPlacement: null,
    });
    // Douban a year before TMDB places the same way; so does the title alone naming it.
    expect(
      placeCatalogEntrySeason(
        THIRD,
        confirmed(replace({ season: 3, episodeCount: 20, airYear: 2015 }).slice(0, 3)),
      ),
    ).toEqual(placed);
    expect(
      placeCatalogEntrySeason(entry("海底小纵队 第三季", 20, 2014), confirmed(OCTONAUTS)),
    ).toEqual(placed);
  });

  test("nothing places on what the title, the count, the years or the series don't confirm", () => {
    const place = (e: ReturnType<typeof entry>, seasons: Season[] = OCTONAUTS) =>
      placeCatalogEntrySeason(e, confirmed(seasons));
    // No explicit season, titles naming different ones, or season 1.
    expect(place(entry("海底小纵队3", 20, 2014))).toBeNull();
    expect(place(entry("海底小纵队 第三季", 20, 2014, "The Octonauts Season 4"))).toBeNull();
    expect(
      place(entry("海底小纵队 第一季", 50, 2011), [{ season: 1, episodeCount: 50, airYear: 2010 }]),
    ).toBeNull();
    // Another count, more or fewer, or one too small to say anything.
    expect(place(entry("海底小纵队 第三季", 21, 2014))).toBeNull();
    expect(place(entry("海底小纵队 第三季", 19, 2014))).toBeNull();
    expect(
      place(
        entry("海底小纵队 第三季", 3, 2014),
        replace({ season: 3, episodeCount: 3, airYear: 2013 }),
      ),
    ).toBeNull();
    // Two years off (an undated season is #436's `named_season_undated_count`).
    expect(place(entry("海底小纵队 第三季", 20, 2015))).toBeNull();
    expect(place(entry("海底小纵队 第三季", 20, 2016))).toBeNull();
    // A neighbouring season in the entry's year, at any count, unless the title and the original
    // title both name the season (#517).
    const thirdByTitle = entry("海底小纵队 第三季", 20, 2014);
    expect(place(thirdByTitle, replace({ season: 4, episodeCount: 24, airYear: 2014 }))).toBeNull();
    expect(place(thirdByTitle, replace({ season: 4, episodeCount: 20, airYear: 2014 }))).toBeNull();
    // Another season at the entry's count within a year of it, or undated.
    expect(place(THIRD, replace({ season: 4, episodeCount: 20, airYear: 2015 }))).toBeNull();
    expect(place(THIRD, replace({ season: 4, episodeCount: 20, airYear: null }))).toBeNull();
    // Seasons out of order: an earlier one after the named season or undated, a later one before.
    expect(place(THIRD, replace({ season: 2, episodeCount: 22, airYear: null }))).toBeNull();
    expect(
      place({ ...THIRD, seasons: [{ season: 1, episodeCount: 20, airYear: 2012 }] }, [
        { season: 1, episodeCount: 50, airYear: 2010 },
        { season: 2, episodeCount: 22, airYear: 2013 },
        { season: 3, episodeCount: 20, airYear: 2011 },
      ]),
    ).toBeNull();
    expect(place(THIRD, replace({ season: 4, episodeCount: 24, airYear: 2012 }))).toBeNull();
    // A season the series doesn't list.
    expect(place(entry("海底小纵队 第五季", 20, 2014))).toBeNull();
    // The series unconfirmed: the title alone is no evidence of it.
    expect(placeCatalogEntrySeason(THIRD, { baseline: "tmdb", seasons: OCTONAUTS })).toBeNull();
  });
});

// tmdb:tv:32037 「字母积木」 (Alphablocks): S1 holds Douban 30257316, S3 Douban 38899799, S2 none.
const ALPHABLOCKS: Season[] = [
  { season: 1, episodeCount: 26, airYear: 2010 },
  { season: 2, episodeCount: 26, airYear: 2011 },
  { season: 3, episodeCount: 26, airYear: 2012 },
];
// Douban's 「字母积木 第二季」 (35307480): Alphablocks Season 2, 26 集 of 2012.
const ALPHABLOCKS2 = entry("字母积木 第二季", 26, 2012, "Alphablocks Season 2");

describe("a named season is not another season of the entry's year and count (#517)", () => {
  test("字母积木 第二季 is S2, a year off, not S3 of its year and count", () => {
    const second = { season: 2, rule: "named_season_adjacent_year" };
    expect(placeCatalogEntrySeason(ALPHABLOCKS2, confirmed(ALPHABLOCKS))).toEqual(second);
    // The parent 「字母积木 第三季」 holds tv:32037 with TMDB's seasons as its own.
    const parent = { baseline: "tmdb" as const, seasons: ALPHABLOCKS, title: "字母积木 第三季" };
    expect(placeCatalogEntrySeasonWithTmdb(ALPHABLOCKS2, parent, ALPHABLOCKS)).toEqual({
      placement: second,
      seasons: null,
      targetPlacement: null,
    });
    // An entry naming no season still goes by its year and count; one naming S3 is S3.
    expect(
      placeCatalogEntrySeason(entry("字母积木", 26, 2012, "Alphablocks"), confirmed(ALPHABLOCKS)),
    ).toEqual({ season: 3, rule: "same_year_and_count" });
    expect(
      placeCatalogEntrySeason(
        entry("字母积木 第三季", 26, 2012, "Alphablocks Season 3"),
        confirmed(ALPHABLOCKS),
      ),
    ).toEqual({ season: 3, rule: "same_year_and_count" });
  });

  test("a named season that doesn't fit places nowhere, never on the season of its year", () => {
    const place = (e: ReturnType<typeof entry>, seasons: Season[] = ALPHABLOCKS) =>
      placeCatalogEntrySeason(e, confirmed(seasons));
    const withSecond = (season: Season) => ALPHABLOCKS.map((s) => (s.season === 2 ? season : s));
    // TMDB's S2 two years off, or at another count.
    expect(
      place(ALPHABLOCKS2, withSecond({ season: 2, episodeCount: 26, airYear: 2010 })),
    ).toBeNull();
    expect(
      place(ALPHABLOCKS2, withSecond({ season: 2, episodeCount: 20, airYear: 2011 })),
    ).toBeNull();
    // Only the title names the season: S3 of its year stands in the way.
    expect(place(entry("字母积木 第二季", 26, 2012))).toBeNull();
    // Another work of the same title: the series unconfirmed, or without the named season.
    expect(
      placeCatalogEntrySeason(ALPHABLOCKS2, { baseline: "tmdb", seasons: ALPHABLOCKS }),
    ).toBeNull();
    expect(place(ALPHABLOCKS2, [ALPHABLOCKS[2]!])).toBeNull();
    // A season still airing in the entry's year is not the season the title names either.
    expect(
      place(ALPHABLOCKS2, [
        { season: 1, episodeCount: 26, airYear: 2010 },
        { season: 2, episodeCount: 26, airYear: 2014 },
        { season: 3, episodeCount: 10, airYear: 2012 },
      ]),
    ).toBeNull();
  });
});
