import { describe, expect, test } from "vite-plus/test";
import {
  areMediaSnapshotsCompatibleForAutoMerge,
  heldTmdbSeasonNames,
  placeCatalogEntrySeasonWithTmdb,
  placeTargetCatalogEntryOnTmdb,
  titlesWithoutPlacedSeasonName,
  tmdbSeasonNamePlacement,
  type TmdbSeasonNames,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number | null };
const entry = (title: string, episodeCount: number, airYear: number) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
});
const none = { placement: null, seasons: null, targetPlacement: null };

// tmdb:tv:72311: S1 「军师联盟」 (2017, 42 集), S2 「虎啸龙吟」 (2017, 44 集). The parent is the
// Douban entry of S1, holding the series' TMDB ID.
const JUNSHI_TMDB: Season[] = [
  { season: 0, episodeCount: 2, airYear: 2017 },
  { season: 1, episodeCount: 42, airYear: 2017 },
  { season: 2, episodeCount: 44, airYear: 2017 },
];
const JUNSHI_NAMES: TmdbSeasonNames = {
  names: { 0: "特别篇", 1: "军师联盟", 2: "虎啸龙吟" },
  seriesTitles: ["大军师司马懿之军师联盟", null],
};
const JUNSHI = entry("大军师司马懿之军师联盟", 42, 2017);
const HUXIAO = entry("虎啸龙吟", 44, 2017);

// tmdb:tv:243691: S1 「何百芮的地狱毒白」 (2024, 13), S2 「何百芮的地狱恋曲」 (2026, 12). The parent
// holding it is the Douban entry of S2, which lists itself as season 1.
const HE_TMDB: Season[] = [
  { season: 1, episodeCount: 13, airYear: 2024 },
  { season: 2, episodeCount: 12, airYear: 2026 },
];
const HE_NAMES: TmdbSeasonNames = {
  names: { 1: "何百芮的地狱毒白", 2: "何百芮的地狱恋曲" },
  seriesTitles: ["何百芮的地狱恋曲", "何百芮的地獄戀曲"],
};
const LIANQU = entry("何百芮的地狱恋曲", 12, 2026);
const DUBAI = entry("何百芮的地狱毒白", 13, 2024);

describe("a season Douban names by its subtitle lands on TMDB's season of that name (#347)", () => {
  test("虎啸龙吟 is TMDB S2 of 军师联盟, not the parent's finished S1 of another count", () => {
    expect(tmdbSeasonNamePlacement(HUXIAO, JUNSHI_TMDB, JUNSHI_NAMES)).toEqual({
      season: 2,
      rule: "same_year_and_count",
    });
    expect(placeCatalogEntrySeasonWithTmdb(HUXIAO, JUNSHI, JUNSHI_TMDB, JUNSHI_NAMES)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: JUNSHI_TMDB,
      targetPlacement: null,
    });
    // TMDB's names unknown: the parent's own S1, one Douban entry of 42 集, is no season still
    // airing for a 44-集 entry, so TMDB's seasons place it by year and count.
    expect(placeCatalogEntrySeasonWithTmdb(HUXIAO, JUNSHI, JUNSHI_TMDB)).toEqual({
      placement: { season: 2, rule: "same_year_and_count" },
      seasons: JUNSHI_TMDB,
      targetPlacement: null,
    });
  });

  test("地狱恋曲 moves to TMDB S2 by its name, and 地狱毒白 takes the S1 it leaves", () => {
    expect(placeTargetCatalogEntryOnTmdb(LIANQU, HE_TMDB, HE_NAMES)).toEqual({
      season: 2,
      rule: "same_year_and_count",
    });
    // Without TMDB's names the title names no season, as before.
    expect(placeTargetCatalogEntryOnTmdb(LIANQU, HE_TMDB)).toBeNull();
    expect(placeCatalogEntrySeasonWithTmdb(DUBAI, LIANQU, HE_TMDB, HE_NAMES)).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: HE_TMDB,
      targetPlacement: { season: 2, rule: "same_year_and_count" },
    });
    expect(placeCatalogEntrySeasonWithTmdb(DUBAI, LIANQU, HE_TMDB)).toEqual(none);
  });

  test("a season name after the series' title, or a title's subtitle, is the season's name", () => {
    const tmdb: Season[] = [
      { season: 1, episodeCount: 30, airYear: 2020 },
      { season: 2, episodeCount: 24, airYear: 2022 },
    ];
    const names = { names: { 1: "某剧", 2: "某剧：风起" }, seriesTitles: ["某剧"] };
    expect(tmdbSeasonNamePlacement(entry("风起", 24, 2022), tmdb, names)).toEqual({
      season: 2,
      rule: "same_year_and_count",
    });
    expect(
      tmdbSeasonNamePlacement(entry("风起", 24, 2022), tmdb, {
        names: { 2: "风起" },
        seriesTitles: [],
      }),
    ).toMatchObject({ season: 2 });
    expect(
      tmdbSeasonNamePlacement(entry("某剧：风起", 24, 2022), tmdb, {
        names: { 2: "风起" },
        seriesTitles: [],
      }),
    ).toMatchObject({ season: 2 });
    // After the series' title with only a space between, the rest is the subtitle.
    expect(
      tmdbSeasonNamePlacement(entry("某剧 风起", 24, 2022), tmdb, {
        names: { 2: "风起" },
        seriesTitles: ["某剧"],
      }),
    ).toMatchObject({ season: 2 });
  });

  test("a subtitle is whole after its delimiter, never its last word alone", () => {
    const tmdb: Season[] = [
      { season: 1, episodeCount: 12, airYear: 2024 },
      { season: 2, episodeCount: 12, airYear: 2024 },
    ];
    const names = { names: { 1: "Another World", 2: "World" }, seriesTitles: ["Example"] };
    expect(tmdbSeasonNamePlacement(entry("Example: Another World", 12, 2024), tmdb, names)).toEqual(
      { season: 1, rule: "same_year_and_count" },
    );
    expect(tmdbSeasonNamePlacement(entry("Example Another World", 12, 2024), tmdb, names)).toEqual({
      season: 1,
      rule: "same_year_and_count",
    });
    // No series title to split at: a bare space is no delimiter, and 「World」 is not the title.
    expect(
      tmdbSeasonNamePlacement(entry("Other Another World", 12, 2024), tmdb, {
        ...names,
        seriesTitles: [],
      }),
    ).toBeNull();
    // Two seasons matching the title's forms, one its whole title and one its subtitle: no guess.
    expect(
      tmdbSeasonNamePlacement(entry("Example: Another World", 12, 2024), tmdb, {
        names: { 1: "Example: Another World", 2: "Another World" },
        seriesTitles: [],
      }),
    ).toBeNull();
  });

  test("the series' last season, still airing, may list fewer episodes than the entry", () => {
    const airing = [JUNSHI_TMDB[1]!, { season: 2, episodeCount: 30, airYear: 2017 }];
    expect(tmdbSeasonNamePlacement(HUXIAO, airing, JUNSHI_NAMES)).toEqual({
      season: 2,
      rule: "airing_same_year",
    });
    // A season with a later one after it is finished: fewer episodes are another count.
    expect(
      tmdbSeasonNamePlacement(
        HUXIAO,
        [...airing, { season: 3, episodeCount: 40, airYear: 2019 }],
        JUNSHI_NAMES,
      ),
    ).toBeNull();
  });
});

describe("a name alone places nothing that is not that season (#347)", () => {
  test("the same name in another year or count: a film, special or remake", () => {
    // A remake two years later.
    expect(tmdbSeasonNamePlacement(entry("虎啸龙吟", 44, 2019), JUNSHI_TMDB, JUNSHI_NAMES)).toBe(
      null,
    );
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("虎啸龙吟", 44, 2019),
        JUNSHI,
        JUNSHI_TMDB,
        JUNSHI_NAMES,
      ),
    ).toEqual(none);
    // A two-part special or a film of that year.
    for (const count of [1, 2]) {
      expect(
        tmdbSeasonNamePlacement(entry("虎啸龙吟", count, 2017), JUNSHI_TMDB, JUNSHI_NAMES),
      ).toBeNull();
      expect(
        placeCatalogEntrySeasonWithTmdb(
          entry("虎啸龙吟", count, 2017),
          JUNSHI,
          JUNSHI_TMDB,
          JUNSHI_NAMES,
        ),
      ).toEqual(none);
    }
    // A target named like TMDB's S2 in another year stays where it is.
    expect(
      placeTargetCatalogEntryOnTmdb(entry("何百芮的地狱恋曲", 12, 2027), HE_TMDB, HE_NAMES),
    ).toBeNull();
  });

  test("a title only partly a season's name is not that season", () => {
    // 42 集 of 2017 is S1's year and count: only the name is checked here.
    expect(
      tmdbSeasonNamePlacement(entry("军师联盟 精华版", 42, 2017), JUNSHI_TMDB, JUNSHI_NAMES),
    ).toBeNull();
    expect(
      tmdbSeasonNamePlacement(entry("军师联盟精华版", 42, 2017), JUNSHI_TMDB, JUNSHI_NAMES),
    ).toBeNull();
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("军师联盟 精华版", 20, 2017),
        JUNSHI,
        JUNSHI_TMDB,
        JUNSHI_NAMES,
      ),
    ).toEqual(none);
    expect(
      placeTargetCatalogEntryOnTmdb(entry("何百芮的地狱恋曲 精华版", 12, 2026), HE_TMDB, HE_NAMES),
    ).toBeNull();
    // Generic names name no season: 「第 2 季」 is not a subtitle.
    expect(
      tmdbSeasonNamePlacement(entry("第 2 季", 44, 2017), JUNSHI_TMDB, {
        names: { 1: "第 1 季", 2: "第 2 季" },
        seriesTitles: [],
      }),
    ).toBeNull();
  });

  test("TMDB without the season the parent is leaves both entries apart", () => {
    // TMDB lists only S1 so far: 地狱恋曲 is no season of it, and S1 is not beside it.
    const onlyS1 = [HE_TMDB[0]!];
    expect(placeTargetCatalogEntryOnTmdb(LIANQU, onlyS1, HE_NAMES)).toBeNull();
    expect(placeCatalogEntrySeasonWithTmdb(DUBAI, LIANQU, onlyS1, HE_NAMES)).toEqual(none);
    // S2 listed, not yet named or counted.
    const unnamed = [HE_TMDB[0]!, { season: 2, episodeCount: 0, airYear: null }];
    expect(
      placeCatalogEntrySeasonWithTmdb(DUBAI, LIANQU, unnamed, {
        names: { 1: "何百芮的地狱毒白", 2: "第 2 季" },
        seriesTitles: [],
      }),
    ).toEqual(none);
  });

  test("a sequel TMDB lists as a series of its own is no season of the parent's", () => {
    // The parent's TMDB series has only its own season: the sequel's name is none of its seasons.
    const ownSeries = [JUNSHI_TMDB[1]!];
    const names = { names: { 1: "军师联盟" }, seriesTitles: ["大军师司马懿之军师联盟"] };
    expect(tmdbSeasonNamePlacement(HUXIAO, ownSeries, names)).toBeNull();
    expect(placeCatalogEntrySeasonWithTmdb(HUXIAO, JUNSHI, ownSeries, names)).toEqual(none);
    // Names count only from the series whose TMDB ID the target holds, confirmed.
    const structure = {
      nativeId: "tv:72311",
      seasons: JUNSHI_TMDB,
      seasonNames: JUNSHI_NAMES.names,
      titles: JUNSHI_NAMES.seriesTitles,
    };
    expect(
      heldTmdbSeasonNames(
        [{ namespace: "tmdb", nativeId: "tv:72311", status: "confirmed" }],
        structure,
      ),
    ).toEqual(JUNSHI_NAMES);
    expect(
      heldTmdbSeasonNames(
        [{ namespace: "tmdb", nativeId: "tv:99999", status: "confirmed" }],
        structure,
      ),
    ).toBeNull();
    expect(
      heldTmdbSeasonNames(
        [{ namespace: "tmdb", nativeId: "tv:72311", status: "seed_unconfirmed" }],
        structure,
      ),
    ).toBeNull();
  });
});

// tmdb:tv:103397 「守护解放西」 as TMDB lists it: S7 「探案季」 and S8 「传承季」 both of 2026, 10 each.
const GUARD_TMDB: Season[] = [
  { season: 0, episodeCount: 8, airYear: 2023 },
  { season: 1, episodeCount: 10, airYear: 2019 },
  { season: 2, episodeCount: 10, airYear: 2020 },
  { season: 3, episodeCount: 10, airYear: 2022 },
  { season: 4, episodeCount: 10, airYear: 2023 },
  { season: 5, episodeCount: 10, airYear: 2024 },
  { season: 6, episodeCount: 10, airYear: 2025 },
  { season: 7, episodeCount: 10, airYear: 2026 },
  { season: 8, episodeCount: 10, airYear: 2026 },
];
const GUARD_NAMES: TmdbSeasonNames = {
  names: {
    0: "特别篇",
    1: "第 1 季",
    2: "第 2 季",
    3: "第 3 季",
    4: "第 4 季",
    5: "第 5 季",
    6: "第 6 季",
    7: "探案季",
    8: "传承季",
  },
  seriesTitles: ["守护解放西", "守护解放西"],
};
// tmdb:tv:205594 「快乐再出发」: S3 「山海季」 first aired 2025-01-09, 12 episodes.
const HAPPY_TMDB: Season[] = [
  { season: 0, episodeCount: 39, airYear: 2022 },
  { season: 1, episodeCount: 7, airYear: 2022 },
  { season: 2, episodeCount: 12, airYear: 2022 },
  { season: 3, episodeCount: 12, airYear: 2025 },
];
const HAPPY_NAMES: TmdbSeasonNames = {
  names: { 0: "特别篇", 1: "第 1 季", 2: "第 2 季", 3: "山海季" },
  seriesTitles: ["快乐再出发", "快乐再出发"],
};
const HAPPY_PARENT = {
  baseline: "tmdb" as const,
  seasons: HAPPY_TMDB,
  title: "快乐再出发",
};

describe("Douban seasons named as TMDB names the season, merged into the parent (#433)", () => {
  test("守护解放西·传承季 is S8, and its title is the parent's without the season's name", () => {
    const placed = tmdbSeasonNamePlacement(
      entry("守护解放西·传承季", 10, 2026),
      GUARD_TMDB,
      GUARD_NAMES,
    );
    expect(placed).toEqual({ season: 8, rule: "same_year_and_count" });
    expect(
      titlesWithoutPlacedSeasonName(["守护解放西·传承季", "守护解放西7"], 8, GUARD_NAMES),
    ).toEqual(["守护解放西"]);
    expect(
      areMediaSnapshotsCompatibleForAutoMerge(
        {
          type: "tv",
          title: "守护解放西·传承季",
          originalTitle: "守护解放西·传承季",
          year: 2026,
          seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
        },
        { type: "tv", title: "守护解放西", originalTitle: null, year: 2019, seasons: GUARD_TMDB },
        {
          extraTitlesA: titlesWithoutPlacedSeasonName(["守护解放西·传承季"], 8, GUARD_NAMES),
        },
      ),
    ).toEqual({ compatible: true });
  });

  test("a season's name is left out only on that season, in a form that names it", () => {
    // Placed elsewhere, or with no names: the title stays whole.
    expect(titlesWithoutPlacedSeasonName(["守护解放西·传承季"], 7, GUARD_NAMES)).toEqual([]);
    expect(titlesWithoutPlacedSeasonName(["守护解放西·传承季"], null, GUARD_NAMES)).toEqual([]);
    expect(titlesWithoutPlacedSeasonName(["守护解放西·传承季"], 8, null)).toEqual([]);
    // Only part of a season's name, or a title that is the name alone.
    expect(titlesWithoutPlacedSeasonName(["守护解放西·传承季 精华版"], 8, GUARD_NAMES)).toEqual([]);
    expect(titlesWithoutPlacedSeasonName(["传承季"], 8, GUARD_NAMES)).toEqual([]);
    // A generic name names no season to leave out.
    expect(titlesWithoutPlacedSeasonName(["守护解放西·第 6 季"], 6, GUARD_NAMES)).toEqual([]);
  });

  test("快乐再出发·山海季 is S3: the name and count settle it a year off", () => {
    const shanhai = entry("快乐再出发·山海季", 12, 2024);
    expect(tmdbSeasonNamePlacement(shanhai, HAPPY_TMDB, HAPPY_NAMES, true)).toEqual({
      season: 3,
      rule: "season_name_adjacent_year",
    });
    expect(placeCatalogEntrySeasonWithTmdb(shanhai, HAPPY_PARENT, HAPPY_TMDB, HAPPY_NAMES)).toEqual(
      {
        placement: { season: 3, rule: "season_name_adjacent_year" },
        seasons: HAPPY_TMDB,
        targetPlacement: null,
      },
    );
    // A year after TMDB's, as well.
    expect(
      tmdbSeasonNamePlacement(entry("快乐再出发·山海季", 12, 2026), HAPPY_TMDB, HAPPY_NAMES, true),
    ).toMatchObject({ season: 3 });
    expect(
      titlesWithoutPlacedSeasonName(["快乐再出发·山海季", "快乐再出发 第三季"], 3, HAPPY_NAMES),
    ).toEqual(["快乐再出发"]);
  });

  test("a year off still needs the name, the exact count, and an entry merging in", () => {
    const off = (title: string, episodes: number, year: number) =>
      tmdbSeasonNamePlacement(entry(title, episodes, year), HAPPY_TMDB, HAPPY_NAMES, true);
    // Two years or more apart.
    expect(off("快乐再出发·山海季", 12, 2023)).toBeNull();
    expect(off("快乐再出发·山海季", 12, 2027)).toBeNull();
    // Another count, more or fewer: not this season, even as the series' last one airing.
    expect(off("快乐再出发·山海季", 10, 2024)).toBeNull();
    expect(off("快乐再出发·山海季", 14, 2024)).toBeNull();
    // A count too small to say anything.
    expect(
      tmdbSeasonNamePlacement(
        entry("快乐再出发·山海季", 3, 2024),
        [...HAPPY_TMDB.slice(0, 3), { season: 3, episodeCount: 3, airYear: 2025 }],
        HAPPY_NAMES,
        true,
      ),
    ).toBeNull();
    // Only part of the name, or two seasons of that name.
    expect(off("快乐再出发·山海季 精华版", 12, 2024)).toBeNull();
    expect(
      tmdbSeasonNamePlacement(entry("快乐再出发·山海季", 12, 2024), HAPPY_TMDB, {
        ...HAPPY_NAMES,
        names: { ...HAPPY_NAMES.names, 2: "山海季" },
      }),
    ).toBeNull();
    // Without a season name the year rules decide, and they want the same year.
    expect(
      placeCatalogEntrySeasonWithTmdb(
        entry("快乐再出发·山海季", 12, 2024),
        HAPPY_PARENT,
        HAPPY_TMDB,
      ),
    ).toEqual(none);
    // A target's own entry moving by itself keeps to its year.
    expect(
      tmdbSeasonNamePlacement(entry("快乐再出发·山海季", 12, 2024), HAPPY_TMDB, HAPPY_NAMES),
    ).toBeNull();
    expect(
      placeTargetCatalogEntryOnTmdb(entry("快乐再出发·山海季", 12, 2024), HAPPY_TMDB, HAPPY_NAMES),
    ).toBeNull();
  });
});

// tmdb:tv:202396 「晚酌的流派」: TMDB names S4–S7 by Douban's season and its half-year part.
const BANSHAKU_TMDB: Season[] = [
  { season: 0, episodeCount: 1, airYear: 2022 },
  { season: 1, episodeCount: 8, airYear: 2022 },
  { season: 2, episodeCount: 12, airYear: 2023 },
  { season: 3, episodeCount: 12, airYear: 2024 },
  { season: 4, episodeCount: 20, airYear: 2025 },
  { season: 5, episodeCount: 20, airYear: 2025 },
  { season: 6, episodeCount: 10, airYear: 2026 },
  { season: 7, episodeCount: 10, airYear: 2026 },
];
const BANSHAKU_NAMES: TmdbSeasonNames = {
  names: {
    0: "特别篇",
    1: "第 1 季",
    2: "第 2 季",
    3: "第 3 季",
    4: "第 4 季 夏篇",
    5: "第 4 季 秋冬篇",
    6: "第 5 季 夏篇",
    7: "第 5 季 秋冬篇",
  },
  seriesTitles: ["晚酌的流派", "晩酌の流儀"],
};
// The parent is Douban's 「晚酌的流派5：夏篇」 (38509863), listing itself as season 1.
const SUMMER = entry("晚酌的流派5：夏篇", 10, 2026);
const AUTUMN = entry("晚酌的流派5：秋・冬篇", 10, 2026);

describe("a TMDB season name numbering its season before its subtitle (#435)", () => {
  test("「晚酌的流派5：夏篇」 is 「第 5 季 夏篇」, and 「5：秋・冬篇」 is 「第 5 季 秋冬篇」", () => {
    expect(tmdbSeasonNamePlacement(SUMMER, BANSHAKU_TMDB, BANSHAKU_NAMES)).toEqual({
      season: 6,
      rule: "same_year_and_count",
    });
    expect(tmdbSeasonNamePlacement(AUTUMN, BANSHAKU_TMDB, BANSHAKU_NAMES)).toEqual({
      season: 7,
      rule: "same_year_and_count",
    });
    expect(placeTargetCatalogEntryOnTmdb(SUMMER, BANSHAKU_TMDB, BANSHAKU_NAMES)).toEqual({
      season: 6,
      rule: "same_year_and_count",
    });
    // The parent's own entry moves to S6 first; the sibling then takes S7, though the two seasons
    // share their year and count.
    expect(placeCatalogEntrySeasonWithTmdb(AUTUMN, SUMMER, BANSHAKU_TMDB, BANSHAKU_NAMES)).toEqual({
      placement: { season: 7, rule: "same_year_and_count" },
      seasons: BANSHAKU_TMDB,
      targetPlacement: { season: 6, rule: "same_year_and_count" },
    });
    // Without TMDB's names nothing tells S6 and S7 apart: the sibling's count only matches the
    // parent's own season 1, where the parent's entry already is, and the merge refuses that.
    expect(placeCatalogEntrySeasonWithTmdb(AUTUMN, SUMMER, BANSHAKU_TMDB)).toEqual({
      placement: { season: 1, rule: "same_year_and_count" },
      seasons: null,
      targetPlacement: null,
    });
    // Both titles are 「晚酌的流派」 without their seasons' names.
    expect(titlesWithoutPlacedSeasonName(["晚酌的流派5：秋・冬篇"], 7, BANSHAKU_NAMES)).toEqual([
      "晚酌的流派",
    ]);
    expect(titlesWithoutPlacedSeasonName(["晚酌的流派5：夏篇"], 6, BANSHAKU_NAMES)).toEqual([
      "晚酌的流派",
    ]);
    // An explicit season, with or without a delimiter before the subtitle.
    for (const title of ["晚酌的流派 第五季：夏篇", "晚酌的流派 第5季 夏篇"])
      expect(
        tmdbSeasonNamePlacement(entry(title, 10, 2026), BANSHAKU_TMDB, BANSHAKU_NAMES),
      ).toMatchObject({ season: 6 });
  });

  test("the season number or the subtitle alone is not that season", () => {
    const place = (title: string, episodes = 10, year = 2026) =>
      tmdbSeasonNamePlacement(entry(title, episodes, year), BANSHAKU_TMDB, BANSHAKU_NAMES);
    // The subtitle alone: S4 and S6 are both 夏篇.
    expect(place("夏篇")).toBeNull();
    expect(place("晚酌的流派：夏篇")).toBeNull();
    // The number alone, or the number with another subtitle.
    expect(place("晚酌的流派5")).toBeNull();
    expect(place("晚酌的流派5：冬篇")).toBeNull();
    expect(place("晚酌的流派5：夏篇 特别版")).toBeNull();
    // The number and subtitle of a season of another year and count.
    expect(place("晚酌的流派4：夏篇")).toBeNull();
    // That season's name in another year or count.
    expect(place("晚酌的流派5：夏篇", 10, 2024)).toBeNull();
    expect(place("晚酌的流派5：夏篇", 2)).toBeNull();
    // Two seasons of the same number and subtitle.
    expect(
      tmdbSeasonNamePlacement(SUMMER, BANSHAKU_TMDB, {
        ...BANSHAKU_NAMES,
        names: { ...BANSHAKU_NAMES.names, 7: "第 5 季 夏篇" },
      }),
    ).toBeNull();
    // A bare 「第 5 季」 has no subtitle to match.
    expect(
      tmdbSeasonNamePlacement(SUMMER, BANSHAKU_TMDB, {
        ...BANSHAKU_NAMES,
        names: { ...BANSHAKU_NAMES.names, 6: "第 5 季" },
      }),
    ).toBeNull();
  });
});
