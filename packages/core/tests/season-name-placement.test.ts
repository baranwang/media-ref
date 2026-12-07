import { describe, expect, test } from "vite-plus/test";
import {
  heldTmdbSeasonNames,
  placeCatalogEntrySeasonWithTmdb,
  placeTargetCatalogEntryOnTmdb,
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
