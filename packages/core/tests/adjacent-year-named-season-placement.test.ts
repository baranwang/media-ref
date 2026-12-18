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
    // A neighbouring season in the entry's year, at any count.
    expect(place(THIRD, replace({ season: 4, episodeCount: 24, airYear: 2014 }))).toBeNull();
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
