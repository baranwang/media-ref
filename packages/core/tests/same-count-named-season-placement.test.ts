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
    // No season named.
    expect(place(entry("新西游记", 5, 2018))).toBeNull();
    // A named season that isn't one of them: S7 is 2019 at 11.
    expect(place(entry("新西游记 第七季", 5, 2018))).toBeNull();
    // Title and original title naming different seasons.
    expect(place(entry("新西游记 第六季", 5, 2018, "新西游记 第五季"))).toBeNull();
  });
});

// tmdb:tv:136049 「少年有点酷」: S1 (from 2017-07-03) and S2 (from 2017-08-14) both 12 episodes of 2017.
const COOL: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2017 },
  { season: 2, episodeCount: 12, airYear: 2017 },
];
// Douban's 「少年有点酷2」 (35712853): 12 集 of 2017, no premiere date.
const COOL_2 = entry("少年有点酷2", 12, 2017);

describe("same-year seasons at the entry's count, told apart by a bare trailing number (#457)", () => {
  test("少年有点酷2 is tv:136049's S2 on the confirmed series, though S1 is 2017 at 12 too", () => {
    const placed = { season: 2, rule: "same_year_and_count" };
    expect(placeCatalogEntrySeason(COOL_2, tmdb(COOL, true))).toEqual(placed);
    // The parent 「少年有点酷」 holds tv:136049, confirmed: the merge places it on S2.
    expect(
      placeCatalogEntrySeasonWithTmdb(COOL_2, { ...tmdb(COOL), title: "少年有点酷" }, COOL),
    ).toMatchObject({ placement: placed });
    // A roman numeral, or an original title alone ending in the number, names it as well.
    expect(placeCatalogEntrySeason(entry("少年有点酷Ⅱ", 12, 2017), tmdb(COOL, true))).toEqual(
      placed,
    );
    expect(
      placeCatalogEntrySeason(entry("少年有点酷", 12, 2017, "Cool Boys 2"), tmdb(COOL, true)),
    ).toEqual(placed);
    // So does 「新西游记6」 among tv:70123's S5 and S6.
    expect(placeCatalogEntrySeason(entry("新西游记6", 5, 2018), tmdb(JOURNEY, true))).toEqual({
      season: 6,
      rule: "same_year_and_count",
    });
  });

  test("a bare number places nothing it can't vouch for", () => {
    const place = (e: ReturnType<typeof entry>, seasons = COOL, confirmed = true) =>
      placeCatalogEntrySeason(e, tmdb(seasons, confirmed));
    // A series no other evidence confirms: the number alone may be part of the title.
    expect(place(COOL_2, COOL, false)).toBeNull();
    // The numbered season isn't among the same-year seasons of the entry's count.
    expect(
      place(COOL_2, [
        ...COOL.slice(0, 1),
        { season: 2, episodeCount: 12, airYear: 2018 },
        COOL[0]!,
      ]),
    ).toBeNull();
    expect(place(entry("少年有点酷3", 12, 2017))).toBeNull();
    // A number that is no season: 0 or 1 never tells S1 from S2, nor does a 4-digit title.
    expect(place(entry("少年有点酷1", 12, 2017))).toBeNull();
    expect(place(entry("少年有点酷 2046", 12, 2017))).toBeNull();
    // Title and original title naming different seasons; an explicit season wins over a bare one.
    expect(place(entry("少年有点酷2", 12, 2017, "Cool Boys 3"))).toBeNull();
    expect(place(entry("少年有点酷2", 12, 2017, "少年有点酷 第一季"))).toEqual({
      season: 1,
      rule: "same_year_and_count",
    });
    // Too few episodes for a bare number to count (#326's floor of four).
    expect(
      place(entry("少年有点酷2", 3, 2017), [
        { season: 1, episodeCount: 3, airYear: 2017 },
        { season: 2, episodeCount: 3, airYear: 2017 },
      ]),
    ).toBeNull();
  });
});

// 「少年有点酷」 (Douban 27068918, 75e95f32): Douban baseline, its own seasons only Douban's S1 (2017,
// 12 集), holding tmdb:tv:136049 confirmed, whose seasons are named 「第 1 季」「第 2 季」.
const COOL_PARENT = {
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount: 12, airYear: 2017 }],
  title: "少年有点酷",
  originalTitle: null,
};
const COOL_NAMES = { names: { 1: "第 1 季", 2: "第 2 季" }, seriesTitles: ["少年有点酷"] };

describe("a title naming another TMDB season than the parent's own Douban season list (#462)", () => {
  test("少年有点酷2 merges into 少年有点酷 on tv:136049's S2, not the parent's own S1", () => {
    // Before #462 the parent's own season list placed it on S1, beside the parent's own entry.
    expect(placeCatalogEntrySeason(COOL_2, COOL_PARENT)).toEqual({
      season: 1,
      rule: "same_year_and_count",
    });
    expect(placeCatalogEntrySeasonWithTmdb(COOL_2, COOL_PARENT, COOL, COOL_NAMES)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: COOL,
      targetPlacement: null,
    });
    // An explicit season, or an original title alone ending in the number, does the same.
    for (const source of [
      entry("少年有点酷 第二季", 12, 2017),
      entry("少年有点酷", 12, 2017, "Cool Boys 2"),
    ])
      expect(
        placeCatalogEntrySeasonWithTmdb(source, COOL_PARENT, COOL, COOL_NAMES).placement,
      ).toEqual({ season: 2, rule: "same_year_and_count" });
  });

  test("a title that can't tell TMDB's seasons apart keeps the parent's own placement", () => {
    const place = (source: ReturnType<typeof entry>, seasons = COOL) =>
      placeCatalogEntrySeasonWithTmdb(source, COOL_PARENT, seasons, COOL_NAMES).placement;
    // No season named: TMDB's two seasons of 2017 at 12 stay apart only by the parent's own list.
    expect(place(entry("少年有点酷", 12, 2017))?.season).not.toBe(2);
    // The named season's year or count isn't the entry's on TMDB: no move to S2.
    expect(
      place(COOL_2, [COOL[0]!, { season: 2, episodeCount: 12, airYear: 2018 }])?.season,
    ).not.toBe(2);
    expect(
      place(COOL_2, [COOL[0]!, { season: 2, episodeCount: 10, airYear: 2017 }])?.season,
    ).not.toBe(2);
    expect(place(entry("少年有点酷 第二季", 10, 2017))?.season).not.toBe(2);
    // Too few episodes for a bare number (#326's floor of four).
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("少年有点酷2", 3, 2017),
        { ...COOL_PARENT, seasons: [{ season: 1, episodeCount: 3, airYear: 2017 }] },
        [
          { season: 1, episodeCount: 3, airYear: 2017 },
          { season: 2, episodeCount: 3, airYear: 2017 },
        ],
        COOL_NAMES,
      ).placement?.season,
    ).not.toBe(2);
  });

  test("a parent whose own title names S2 leaves no S2 for 少年有点酷2", () => {
    // The parent is itself Douban's 「少年有点酷2」 entry: its own season 1 is TMDB's S2.
    const parent = { ...COOL_PARENT, title: "少年有点酷 第二季" };
    expect(placeCatalogEntrySeasonWithTmdb(COOL_2, parent, COOL, COOL_NAMES).placement).toBeNull();
  });
});
