import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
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
