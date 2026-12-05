import { describe, expect, test } from "vite-plus/test";
import {
  planCatalogSeasonMove,
  placeRecordedCatalogEntry,
  type RecordedCatalogEntry,
} from "../src/index.ts";

// #309: where a Douban entry recorded on the wrong season of its series belongs, if anywhere.

const entry = (title: string, airYear: number, episodeCount: number): RecordedCatalogEntry => ({
  namespace: "douban",
  title,
  season: { season: 1, episodeCount, airYear },
});

const TMDB_STRANGER = {
  baseline: "tmdb" as const,
  seasons: [
    { season: 0, episodeCount: 8, airYear: 2025 },
    { season: 1, episodeCount: 8, airYear: 2016 },
    { season: 2, episodeCount: 9, airYear: 2017 },
    { season: 3, episodeCount: 8, airYear: 2019 },
    { season: 4, episodeCount: 9, airYear: 2022 },
    { season: 5, episodeCount: 8, airYear: 2025 },
  ],
};
const DOUBAN_SQUID = {
  baseline: "douban" as const,
  seasons: [
    { season: 1, episodeCount: 9, airYear: 2021 },
    { season: 2, episodeCount: 7, airYear: 2024 },
    { season: 3, episodeCount: 6, airYear: 2025 },
  ],
};
const TMDB_SPONGEBOB = {
  baseline: "tmdb" as const,
  seasons: [
    { season: 1, episodeCount: 41, airYear: 1999 },
    { season: 2, episodeCount: 39, airYear: 2000 },
  ],
};
const TMDB_DAJIANG = {
  baseline: "tmdb" as const,
  seasons: [
    { season: 1, episodeCount: 47, airYear: 2018 },
    { season: 2, episodeCount: 39, airYear: 2020 },
  ],
};
const onDoubanS1 = { season: 1, baseline: "douban" as const };

describe("placing a recorded catalog entry on its media's season (#309)", () => {
  test("a later season's entry in another baseline goes to the season its title, year and count name", () => {
    expect(
      placeRecordedCatalogEntry(entry("怪奇物语 第五季", 2025, 8), TMDB_STRANGER, onDoubanS1),
    ).toEqual({ season: 5, rule: "same_year_and_count" });
  });

  test("in the media's own baseline too, when the title names another season (鱿鱼游戏)", () => {
    expect(
      placeRecordedCatalogEntry(entry("鱿鱼游戏 第二季", 2024, 7), DOUBAN_SQUID, onDoubanS1),
    ).toEqual({ season: 2, rule: "same_year_and_count" });
    // The season it names is the one it is on, or it names none: it stays.
    expect(
      placeRecordedCatalogEntry(entry("鱿鱼游戏 第一季", 2021, 9), DOUBAN_SQUID, onDoubanS1),
    ).toBeNull();
    expect(
      placeRecordedCatalogEntry(entry("鱿鱼游戏", 2024, 7), DOUBAN_SQUID, onDoubanS1),
    ).toBeNull();
  });

  test("a season TMDB lists in parts takes the entry whole (海绵宝宝, #225, #279)", () => {
    expect(
      placeRecordedCatalogEntry(entry("海绵宝宝 第二季", 2000, 20), TMDB_SPONGEBOB, onDoubanS1),
    ).toEqual({ season: 2, rule: "split_episodes", entryEpisodes: 20 });
  });

  test("an entry naming no season, in another baseline, takes the only season of its year and count", () => {
    expect(
      placeRecordedCatalogEntry(entry("大江大河2", 2020, 39), TMDB_DAJIANG, onDoubanS1),
    ).toEqual({ season: 2, rule: "same_year_and_count" });
    // A first-season entry is only rebased onto the media's numbering.
    expect(
      placeRecordedCatalogEntry(entry("大江大河", 2018, 47), TMDB_DAJIANG, onDoubanS1),
    ).toEqual({ season: 1, rule: "same_year_and_count" });
    // Two seasons of one year and count: no single season.
    const twins = {
      baseline: "tmdb" as const,
      seasons: [
        { season: 1, episodeCount: 10, airYear: 2020 },
        { season: 2, episodeCount: 10, airYear: 2020 },
      ],
    };
    expect(placeRecordedCatalogEntry(entry("双季剧", 2020, 10), twins, onDoubanS1)).toBeNull();
  });

  test("another show stays: another year, or the named season's count differs (真人版对动画版)", () => {
    // Same name, another year.
    expect(
      placeRecordedCatalogEntry(entry("怪奇物语 第五季", 2019, 8), TMDB_STRANGER, onDoubanS1),
    ).toBeNull();
    // An animated namesake airing the live-action S2's year, with 12 episodes for its 9.
    expect(
      placeRecordedCatalogEntry(entry("怪奇物语 第二季", 2017, 12), TMDB_STRANGER, onDoubanS1),
    ).toBeNull();
    // A season the media doesn't list.
    expect(
      placeRecordedCatalogEntry(entry("怪奇物语 第六季", 2025, 8), TMDB_STRANGER, onDoubanS1),
    ).toBeNull();
    // Naming no season, its year's only season with another count.
    expect(
      placeRecordedCatalogEntry(entry("大江大河 动画版", 2020, 12), TMDB_DAJIANG, onDoubanS1),
    ).toBeNull();
  });

  test("an entry already on its season in the media's baseline stays", () => {
    expect(
      placeRecordedCatalogEntry(entry("怪奇物语 第五季", 2025, 8), TMDB_STRANGER, {
        season: 5,
        baseline: "tmdb",
      }),
    ).toBeNull();
    expect(
      placeRecordedCatalogEntry(entry("大江大河2", 2020, 39), TMDB_DAJIANG, {
        season: 1,
        baseline: "tmdb",
      }),
    ).toBeNull();
  });
});

describe("closing a moved entry's open end", () => {
  const placement = { season: 5, rule: "same_year_and_count" as const };

  test("stops at the entry's last episode", () => {
    expect(
      planCatalogSeasonMove(
        [{ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
        placement,
        8,
        8,
      ),
    ).toEqual({
      ok: true,
      episodeRange: { episodeStart: 1, episodeEnd: 8, targetEpisodeStart: 1 },
    });
  });

  test("keeps the segment's offset into the entry: E1– → entry E3– ends at E6, the entry's E8", () => {
    expect(
      planCatalogSeasonMove(
        [{ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 3 }],
        placement,
        8,
        8,
      ),
    ).toEqual({
      ok: true,
      episodeRange: { episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 3 },
    });
  });
});

describe("expanding a split entry to the whole season", () => {
  const placement = { season: 2, rule: "split_episodes" as const, entryEpisodes: 20 };

  test("a segment from the entry's first episode becomes the whole season, non-linear", () => {
    expect(
      planCatalogSeasonMove(
        [{ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
        placement,
        20,
        39,
      ),
    ).toEqual({
      ok: true,
      episodeRange: { episodeStart: 1, episodeEnd: 39, targetEpisodeStart: 1, nonLinear: true },
    });
  });

  test("a segment offset into the entry covers a part of it and stays", () => {
    expect(
      planCatalogSeasonMove(
        [{ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 3 }],
        placement,
        20,
        39,
      ),
    ).toEqual({ ok: false, reason: "split_entry_partly_mapped" });
  });
});
