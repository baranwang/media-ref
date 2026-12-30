import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  placeOwnCatalogEntryOnTmdbSeries,
  placesOnUndatedNamedSeason,
  placeTargetCatalogEntryOnTmdb,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number | null };
// Douban lists 0 集 for a season that has just started (#394).
const entry = (title: string, airYear: number, originalTitle: string | null = null) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount: 0, airYear }],
  title,
  originalTitle,
});

// tv:337644 「我合成了全世界」: S2 and S3 both aired in 2026.
const WORLD: Season[] = [
  { season: 1, episodeCount: 300, airYear: 2025 },
  { season: 2, episodeCount: 320, airYear: 2026 },
  { season: 3, episodeCount: 351, airYear: 2026 },
];
// tv:342276 「全球死考」: S2 and S3 both aired in 2026.
const EXAM: Season[] = [
  { season: 1, episodeCount: 280, airYear: 2025 },
  { season: 2, episodeCount: 300, airYear: 2026 },
  { season: 3, episodeCount: 311, airYear: 2026 },
];
// tv:257161 「喜人奇妙夜」.
const SKETCH: Season[] = [
  { season: 1, episodeCount: 12, airYear: 2024 },
  { season: 2, episodeCount: 12, airYear: 2025 },
  { season: 3, episodeCount: 10, airYear: 2026 },
];
const confirmed = (seasons: Season[]) => ({
  baseline: "tmdb" as const,
  seasons,
  confirmedSeries: true,
});

describe("an entry of unknown episode count placed by the season its title names (#394)", () => {
  test("on a confirmed series, the named season of the entry's year", () => {
    const placed = (season: number) => ({ season, rule: "named_season_unknown_count" });
    expect(placeCatalogEntrySeason(entry("我合成了全世界第3季", 2026), confirmed(WORLD))).toEqual(
      placed(3),
    );
    expect(
      placeCatalogEntrySeason(entry("全球死考：刚下刑场你让我去考试第三季", 2026), confirmed(EXAM)),
    ).toEqual(placed(3));
    // A bare trailing number names the season too, from 2 on.
    expect(placeCatalogEntrySeason(entry("喜人奇妙夜3", 2026), confirmed(SKETCH))).toEqual(
      placed(3),
    );
    // The original title may name it where the title doesn't.
    expect(
      placeCatalogEntrySeason(
        entry("我合成了全世界", 2026, "我合成了全世界 第三季"),
        confirmed(WORLD),
      ),
    ).toEqual(placed(3));
    // A season TMDB doesn't date yet, the series' last, after seasons of no later year.
    const undated = [...SKETCH.slice(0, 2), { season: 3, episodeCount: 0, airYear: null }];
    expect(placeCatalogEntrySeason(entry("喜人奇妙夜3", 2026), confirmed(undated))).toEqual(
      placed(3),
    );
  });

  test("nothing places without a named season, a confirmed series, or the entry's year", () => {
    // Unconfirmed: the title alone is no evidence of the series.
    expect(
      placeCatalogEntrySeason(entry("我合成了全世界第3季", 2026), {
        baseline: "tmdb",
        seasons: WORLD,
      }),
    ).toBeNull();
    // No season named: S2 and S3 of 2026 can't be told apart.
    expect(placeCatalogEntrySeason(entry("我合成了全世界", 2026), confirmed(WORLD))).toBeNull();
    // Another year, or a season the series doesn't list.
    expect(
      placeCatalogEntrySeason(entry("我合成了全世界第3季", 2027), confirmed(WORLD)),
    ).toBeNull();
    expect(
      placeCatalogEntrySeason(entry("我合成了全世界第4季", 2026), confirmed(WORLD)),
    ).toBeNull();
    // Title and original title naming different seasons.
    expect(
      placeCatalogEntrySeason(
        entry("我合成了全世界第3季", 2026, "我合成了全世界 第二季"),
        confirmed(WORLD),
      ),
    ).toBeNull();
    // An undated season that is not the series' last, or after a season of a later year.
    const undatedMiddle = [
      SKETCH[0]!,
      { season: 2, episodeCount: 0, airYear: null },
      { season: 3, episodeCount: 10, airYear: 2026 },
    ];
    expect(
      placeCatalogEntrySeason(entry("喜人奇妙夜2", 2025), confirmed(undatedMiddle)),
    ).toBeNull();
    const undatedAfterLater = [
      ...SKETCH.slice(0, 2),
      { season: 3, episodeCount: 0, airYear: null },
    ];
    expect(
      placeCatalogEntrySeason(entry("喜人奇妙夜3", 2024), confirmed(undatedAfterLater)),
    ).toBeNull();
    // A count the entry does list is placed by count, as before: 340 is not 351.
    expect(
      placeCatalogEntrySeason(
        {
          ...entry("我合成了全世界第3季", 2026),
          seasons: [{ season: 1, episodeCount: 340, airYear: 2026 }],
        },
        confirmed(WORLD),
      ),
    ).toBeNull();
  });

  test("a merge target holding the series' TMDB ID confirms it", () => {
    const parent = { baseline: "tmdb" as const, seasons: WORLD, title: "我合成了全世界" };
    const source = entry("我合成了全世界第3季", 2026);
    expect(placeCatalogEntrySeasonWithTmdb(source, parent, WORLD)).toEqual({
      placement: { season: 3, rule: "named_season_unknown_count" },
      seasons: null,
      targetPlacement: null,
    });
    // TMDB's seasons are given only for a target holding the ID: without them nothing places.
    expect(placeCatalogEntrySeasonWithTmdb(source, parent, null).placement).toBeNull();
    // The target's own seasons predate S3 and S2's final count: TMDB's S3 is added.
    const stale = { ...parent, seasons: [WORLD[0]!, { ...WORLD[1]!, episodeCount: 200 }] };
    expect(placeCatalogEntrySeasonWithTmdb(source, stale, WORLD)).toEqual({
      placement: { season: 3, rule: "named_season_unknown_count" },
      seasons: [WORLD[0]!, { ...WORLD[1]!, episodeCount: 200 }, WORLD[2]!],
      targetPlacement: null,
    });
    // A Douban-baseline target's own seasons are Douban's: only TMDB's count.
    const douban = {
      baseline: "douban" as const,
      seasons: [{ season: 1, episodeCount: 300, airYear: 2025 }],
      title: "我合成了全世界",
    };
    expect(placeCatalogEntrySeason(source, douban)).toBeNull();
    expect(placeCatalogEntrySeasonWithTmdb(source, douban, WORLD).placement).toEqual({
      season: 3,
      rule: "named_season_unknown_count",
    });
  });
});

// tmdb:tv:109096 「密室大逃脱 大神版」 as TMDB lists it. The parent is Douban's 「密室大逃脱大神版
// 第八季」, 0 集 while it airs, holding the series' TMDB ID and listing itself as season 1.
const ESCAPE: Season[] = [
  { season: 0, episodeCount: 109, airYear: 2021 },
  { season: 1, episodeCount: 13, airYear: 2019 },
  { season: 2, episodeCount: 13, airYear: 2020 },
  { season: 3, episodeCount: 14, airYear: 2021 },
  { season: 4, episodeCount: 15, airYear: 2022 },
  { season: 5, episodeCount: 16, airYear: 2023 },
  { season: 6, episodeCount: 14, airYear: 2024 },
  { season: 7, episodeCount: 14, airYear: 2025 },
  { season: 8, episodeCount: 27, airYear: 2026 },
];
const EIGHTH = entry("密室大逃脱大神版 第八季", 2026);
const counted = (title: string, episodeCount: number, airYear: number) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
});

describe("a target's own entry of unknown episode count moves to the season its title names (#435)", () => {
  test("密室大逃脱大神版 第八季 is S8, and its siblings take S1 and S4 beside it", () => {
    const s8 = { season: 8, rule: "named_season_unknown_count" };
    expect(placeTargetCatalogEntryOnTmdb(EIGHTH, ESCAPE, null, true)).toEqual(s8);
    expect(placeOwnCatalogEntryOnTmdbSeries(EIGHTH, ESCAPE, null, true)).toEqual(s8);
    for (const [title, count, year, season] of [
      ["密室大逃脱大神版 第一季", 13, 2019, 1],
      ["密室大逃脱大神版 第四季", 15, 2022, 4],
    ] as const)
      expect(placeCatalogEntrySeasonWithTmdb(counted(title, count, year), EIGHTH, ESCAPE)).toEqual({
        placement: { season, rule: "same_year_and_count" },
        seasons: ESCAPE,
        targetPlacement: s8,
      });
    // TMDB doesn't date S8 yet: the series' last regular season, after none of a later year.
    const undated = [...ESCAPE.slice(0, 8), { season: 8, episodeCount: 0, airYear: null }];
    expect(placeTargetCatalogEntryOnTmdb(EIGHTH, undated, null, true)).toEqual(s8);
  });

  test("nothing moves without a confirmed series, an explicit season of that year, from 2 on", () => {
    // The caller doesn't vouch for the series (an identity check's candidate, a media whose
    // seasons may be Douban's own).
    expect(placeTargetCatalogEntryOnTmdb(EIGHTH, ESCAPE)).toBeNull();
    expect(placeOwnCatalogEntryOnTmdbSeries(EIGHTH, ESCAPE)).toBeNull();
    // A title naming no season, or only a bare number.
    expect(placeTargetCatalogEntryOnTmdb(entry("密室大逃脱大神版", 2026), ESCAPE, null, true)).toBe(
      null,
    );
    expect(
      placeTargetCatalogEntryOnTmdb(entry("密室大逃脱大神版8", 2026), ESCAPE, null, true),
    ).toBeNull();
    // TMDB's S8 of another year, or a season TMDB doesn't list.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("密室大逃脱大神版 第八季", 2025), ESCAPE, null, true),
    ).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(entry("密室大逃脱大神版 第九季", 2026), ESCAPE, null, true),
    ).toBeNull();
    // An undated S8 that isn't the series' last, or after a season of a later year.
    const undatedMiddle = [
      ...ESCAPE.slice(0, 8),
      { season: 8, episodeCount: 0, airYear: null },
      { season: 9, episodeCount: 0, airYear: 2026 },
    ];
    expect(placeTargetCatalogEntryOnTmdb(EIGHTH, undatedMiddle, null, true)).toBeNull();
    // S8 dated in the entry's year places beside an S7 of a later year; undated, it doesn't.
    expect(
      placeTargetCatalogEntryOnTmdb(
        EIGHTH,
        [...ESCAPE.slice(0, 7), { season: 7, episodeCount: 14, airYear: 2027 }, ESCAPE[8]!],
        null,
        true,
      ),
    ).toEqual({ season: 8, rule: "named_season_unknown_count" });
    expect(
      placeTargetCatalogEntryOnTmdb(
        EIGHTH,
        [
          ...ESCAPE.slice(0, 7),
          { season: 7, episodeCount: 14, airYear: 2027 },
          { season: 8, episodeCount: 0, airYear: null },
        ],
        null,
        true,
      ),
    ).toBeNull();
    // Season 1 is where the entry already is: nothing to move.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("密室大逃脱大神版 第一季", 2019), ESCAPE, null, true),
    ).toBeNull();
    // An original title naming another season leaves the entry where it is.
    expect(
      placeTargetCatalogEntryOnTmdb(
        { ...EIGHTH, originalTitle: "密室大逃脱大神版 第七季" },
        ESCAPE,
        null,
        true,
      ),
    ).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(
        { ...EIGHTH, originalTitle: "密室大逃脱大神版 第八季" },
        ESCAPE,
        null,
        true,
      ),
    ).toEqual({ season: 8, rule: "named_season_unknown_count" });
  });
});

describe("a season TMDB lists but doesn't date yet (#576)", () => {
  // tv:90228 「沙丘：预言」: S2 lists 8 placeholder episodes without a date.
  const DUNE: Season[] = [
    { season: 0, episodeCount: 17, airYear: 2024 },
    { season: 1, episodeCount: 6, airYear: 2024 },
    { season: 2, episodeCount: 8, airYear: null },
  ];
  const dune2 = entry("沙丘：预言 第二季", 2027, "Dune: Prophecy Season 2");
  const check = (source: ReturnType<typeof entry>, seasons: Season[]) =>
    placesOnUndatedNamedSeason(
      source,
      placeCatalogEntrySeason(source, confirmed(seasons)),
      seasons,
    );

  test("holds the unreleased entry its titles name", () => {
    expect(check(dune2, DUNE)).toBe(true);
    // tv:287527 「证言」: S2 lists no episode at all.
    expect(
      check(entry("证言 第二季", 2028, "The Testaments Season 2"), [
        { season: 1, episodeCount: 10, airYear: 2026 },
        { season: 2, episodeCount: 0, airYear: null },
      ]),
    ).toBe(true);
  });

  test("is no season TMDB dates, a first season, a bare number, a part, or another placement", () => {
    const dated = DUNE.map((s) => (s.season === 2 ? { ...s, airYear: 2027 } : s));
    expect(check(dune2, dated)).toBe(false);
    // A stale placement: TMDB now dates the season in another year.
    const placement = placeCatalogEntrySeason(dune2, confirmed(DUNE));
    const later = DUNE.map((s) => (s.season === 2 ? { ...s, airYear: 2029 } : s));
    expect(placesOnUndatedNamedSeason(dune2, placement, later)).toBe(false);
    expect(placesOnUndatedNamedSeason(dune2, placement, null)).toBe(false);
    expect(
      placesOnUndatedNamedSeason(dune2, { season: 2, rule: "same_year_and_count" }, DUNE),
    ).toBe(false);
    expect(
      check(entry("沙丘：预言 第一季", 2027), [{ season: 1, episodeCount: 0, airYear: null }]),
    ).toBe(false);
    expect(check(entry("沙丘：预言2", 2027), DUNE)).toBe(false);
    expect(check(entry("沙丘：预言 第二季 Part 2", 2027), DUNE)).toBe(false);
    // Only specials before it: no earlier season to follow.
    expect(check(dune2, [DUNE[0]!, DUNE[2]!])).toBe(false);
    // The entry's year is before the season that precedes it.
    expect(check(entry("沙丘：预言 第二季", 2023), DUNE)).toBe(false);
  });
});
