import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number | null };
const entry = (title: string, episodeCount: number, airYear: number, originalTitle?: string) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
  originalTitle: originalTitle ?? null,
});
const tmdb = (seasons: Season[], confirmedSeries = false) => ({
  baseline: "tmdb" as const,
  seasons,
  confirmedSeries,
});

// tmdb:tv:70123 「新西游记」: S5 (from 2018-09-30) and S6 (from 2018-11-04) both 5 episodes of 2018.
const JOURNEY: Season[] = [
  { season: 0, episodeCount: 15, airYear: 2016 },
  { season: 1, episodeCount: 27, airYear: 2015 },
  { season: 2, episodeCount: 9, airYear: 2016 },
  { season: 3, episodeCount: 10, airYear: 2017 },
  { season: 4, episodeCount: 11, airYear: 2017 },
  { season: 5, episodeCount: 5, airYear: 2018 },
  { season: 6, episodeCount: 5, airYear: 2018 },
  { season: 7, episodeCount: 11, airYear: 2019 },
  { season: 8, episodeCount: 11, airYear: 2020 },
];
// Douban's 「新西游记 第六季」 (신서유기 6, 30364974): 5 集 of 2018.
const SIXTH = entry("新西游记 第六季", 5, 2018, "신서유기 6");

describe("same-year seasons at the entry's count, told apart by the title's season (#448)", () => {
  test("新西游记 第六季 is tv:70123's S6, though S5 is 2018 at 5 too", () => {
    const placed = { season: 6, rule: "same_year_and_count" };
    for (const confirmedSeries of [true, false])
      expect(placeCatalogEntrySeason(SIXTH, tmdb(JOURNEY, confirmedSeries))).toEqual(placed);
    // The parent 「新西游记」 holds tv:70123, its seasons TMDB's.
    expect(
      placeCatalogEntrySeasonWithTmdb(SIXTH, { ...tmdb(JOURNEY), title: "新西游记" }, JOURNEY),
    ).toEqual({ placement: placed, seasons: null, targetPlacement: null });
    // The same entry titled 第五季 is S5; an original title alone naming the season does as well.
    expect(placeCatalogEntrySeason(entry("新西游记 第五季", 5, 2018), tmdb(JOURNEY))).toEqual({
      season: 5,
      rule: "same_year_and_count",
    });
    expect(
      placeCatalogEntrySeason(
        entry("新西游记", 5, 2018, "New Journey to the West Season 6"),
        tmdb(JOURNEY),
      ),
    ).toEqual(placed);
  });

  test("nothing places where the title can't tell the seasons apart", () => {
    const place = (e: ReturnType<typeof entry>) => placeCatalogEntrySeason(e, tmdb(JOURNEY, true));
    // No season named, or only a bare trailing number.
    expect(place(entry("新西游记", 5, 2018))).toBeNull();
    expect(place(entry("新西游记6", 5, 2018))).toBeNull();
    // A named season that isn't one of them: S7 is 2019 at 11.
    expect(place(entry("新西游记 第七季", 5, 2018))).toBeNull();
    // Title and original title naming different seasons.
    expect(place(entry("新西游记 第六季", 5, 2018, "新西游记 第五季"))).toBeNull();
  });
});
