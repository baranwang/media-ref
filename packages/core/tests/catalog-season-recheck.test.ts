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

// #386: the series' media is itself a later season's Douban entry. It holds the whole series' TMDB
// ID and lists TMDB's seasons, but its own entry still sits on `S1 / douban`, its own baseline.
const CHEERS = {
  baseline: "douban" as const,
  seasons: [
    { season: 0, episodeCount: 3, airYear: 1985 },
    { season: 1, episodeCount: 22, airYear: 1982 },
    { season: 2, episodeCount: 22, airYear: 1983 },
    { season: 3, episodeCount: 25, airYear: 1984 },
    { season: 4, episodeCount: 26, airYear: 1985 },
    { season: 5, episodeCount: 26, airYear: 1986 },
    { season: 6, episodeCount: 25, airYear: 1987 },
    { season: 7, episodeCount: 22, airYear: 1988 },
    { season: 8, episodeCount: 26, airYear: 1989 },
    { season: 9, episodeCount: 25, airYear: 1990 },
    { season: 10, episodeCount: 26, airYear: 1991 },
    { season: 11, episodeCount: 28, airYear: 1992 },
  ],
};
const DEVILS_PLAN = {
  baseline: "douban" as const,
  seasons: [
    { season: 1, episodeCount: 12, airYear: 2023 },
    { season: 2, episodeCount: 12, airYear: 2025 },
    { season: 3, episodeCount: 14, airYear: 2026 },
  ],
};
const heldTmdb = { names: null };

describe("a later season's entry on its own series' season 1 (#386)", () => {
  test("the season its title names, with one episode fewer on TMDB (干杯酒吧 第九季)", () => {
    expect(
      placeRecordedCatalogEntry(
        entry("干杯酒吧 第九季", 1990, 26),
        { ...CHEERS, tmdb: heldTmdb },
        onDoubanS1,
      ),
    ).toEqual({ season: 9, rule: "one_episode_fewer", entryEpisodes: 26 });
    // One more on TMDB, as before (#291).
    expect(
      placeRecordedCatalogEntry(entry("干杯酒吧 第九季", 1990, 24), CHEERS, onDoubanS1),
    ).toEqual({ season: 9, rule: "trailing_extra_episode", entryEpisodes: 24 });
  });

  test("a named season of another year, or two episodes off, stays", () => {
    expect(
      placeRecordedCatalogEntry(
        entry("干杯酒吧 第九季", 1991, 26),
        { ...CHEERS, tmdb: heldTmdb },
        onDoubanS1,
      ),
    ).toBeNull();
    expect(
      placeRecordedCatalogEntry(
        entry("干杯酒吧 第九季", 1990, 27),
        { ...CHEERS, tmdb: heldTmdb },
        onDoubanS1,
      ),
    ).toBeNull();
    expect(
      placeRecordedCatalogEntry(
        entry("干杯酒吧 第九季", 1990, 23),
        { ...CHEERS, tmdb: heldTmdb },
        onDoubanS1,
      ),
    ).toBeNull();
  });

  test("a subtitle naming no season: the series' only season of its year and count (魔鬼的计谋：死亡重启)", () => {
    expect(
      placeRecordedCatalogEntry(
        entry("魔鬼的计谋：死亡重启", 2026, 14),
        { ...DEVILS_PLAN, tmdb: heldTmdb },
        onDoubanS1,
      ),
    ).toEqual({ season: 3, rule: "same_year_and_count" });
    // Without the series' TMDB ID its seasons may be Douban's own: only a title tells them apart.
    expect(
      placeRecordedCatalogEntry(entry("魔鬼的计谋：死亡重启", 2026, 14), DEVILS_PLAN, onDoubanS1),
    ).toBeNull();
  });

  test("a namesake, the season-1 entry itself, or a season 1 of the entry's year stays", () => {
    const held = { ...DEVILS_PLAN, tmdb: heldTmdb };
    // Another show of the same name: another year and count.
    expect(placeRecordedCatalogEntry(entry("魔鬼的计谋", 2019, 10), held, onDoubanS1)).toBeNull();
    // The season it is on has its year and count.
    expect(placeRecordedCatalogEntry(entry("魔鬼的计谋", 2023, 12), held, onDoubanS1)).toBeNull();
    // S1 of the entry's year: a later season of that year is no stronger a reading than S1.
    const sameYear = {
      baseline: "douban" as const,
      seasons: [
        { season: 1, episodeCount: 10, airYear: 2026 },
        { season: 2, episodeCount: 14, airYear: 2026 },
      ],
      tmdb: heldTmdb,
    };
    expect(placeRecordedCatalogEntry(entry("同年两季", 2026, 14), sameYear, onDoubanS1)).toBeNull();
    // Two seasons of its year and count.
    const twins = {
      baseline: "douban" as const,
      seasons: [
        { season: 1, episodeCount: 12, airYear: 2023 },
        { season: 2, episodeCount: 14, airYear: 2026 },
        { season: 3, episodeCount: 14, airYear: 2026 },
      ],
      tmdb: heldTmdb,
    };
    expect(placeRecordedCatalogEntry(entry("双季", 2026, 14), twins, onDoubanS1)).toBeNull();
  });

  test("a TMDB season named as the entry places it where year and count can't (#347)", () => {
    const strategists = {
      baseline: "douban" as const,
      seasons: [
        { season: 1, episodeCount: 42, airYear: 2017 },
        { season: 2, episodeCount: 44, airYear: 2017 },
      ],
    };
    const names = {
      names: { 1: "军师联盟", 2: "虎啸龙吟" },
      seriesTitles: ["大军师司马懿之军师联盟"],
    };
    expect(
      placeRecordedCatalogEntry(
        entry("大军师司马懿：虎啸龙吟", 2017, 44),
        { ...strategists, tmdb: { names } },
        onDoubanS1,
      ),
    ).toEqual({ season: 2, rule: "same_year_and_count" });
    // Without the names, S1 of the entry's year leaves it where it is.
    expect(
      placeRecordedCatalogEntry(
        entry("大军师司马懿：虎啸龙吟", 2017, 44),
        { ...strategists, tmdb: heldTmdb },
        onDoubanS1,
      ),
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

describe("one episode fewer on the season (#386)", () => {
  test("keeps positions; an open end stops at the entry's last episode, past the season's count", () => {
    expect(
      planCatalogSeasonMove(
        [{ episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
        { season: 9, rule: "one_episode_fewer", entryEpisodes: 26 },
        26,
        25,
      ),
    ).toEqual({
      ok: true,
      episodeRange: { episodeStart: 1, episodeEnd: 26, targetEpisodeStart: 1 },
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

// tmdb:tv:109096 「密室大逃脱 大神版」 and tv:202396 「晚酌的流派」, as TMDB lists them (#435).
const ESCAPE_SEASONS = [
  { season: 1, episodeCount: 13, airYear: 2019 },
  { season: 4, episodeCount: 15, airYear: 2022 },
  { season: 7, episodeCount: 14, airYear: 2025 },
  { season: 8, episodeCount: 27, airYear: 2026 },
];
const BANSHAKU_SEASONS = [
  { season: 1, episodeCount: 8, airYear: 2022 },
  { season: 4, episodeCount: 20, airYear: 2025 },
  { season: 5, episodeCount: 20, airYear: 2025 },
  { season: 6, episodeCount: 10, airYear: 2026 },
  { season: 7, episodeCount: 10, airYear: 2026 },
];
const BANSHAKU_NAMES = {
  names: { 4: "第 4 季 夏篇", 5: "第 4 季 秋冬篇", 6: "第 5 季 夏篇", 7: "第 5 季 秋冬篇" },
  seriesTitles: ["晚酌的流派"],
};

describe("a series' later-season entry the recheck moves off its season 1 (#435)", () => {
  test("an entry of unknown count goes to its named season, only on the series the media holds", () => {
    const media = (tmdb: { names: null } | null) => ({
      baseline: "douban" as const,
      seasons: ESCAPE_SEASONS,
      tmdb,
    });
    const eighth = entry("密室大逃脱大神版 第八季", 2026, 0);
    const current = { season: 1, baseline: "douban" as const };
    expect(placeRecordedCatalogEntry(eighth, media({ names: null }), current)).toEqual({
      season: 8,
      rule: "named_season_unknown_count",
    });
    expect(placeRecordedCatalogEntry(eighth, media(null), current)).toBeNull();
    expect(
      placeRecordedCatalogEntry(
        entry("密室大逃脱大神版 第八季", 2025, 0),
        media({ names: null }),
        current,
      ),
    ).toBeNull();
  });

  test("「晚酌的流派5：夏篇」 goes to TMDB's 「第 5 季 夏篇」, not the 夏篇 of season 4", () => {
    const media = {
      baseline: "douban" as const,
      seasons: BANSHAKU_SEASONS,
      tmdb: { names: BANSHAKU_NAMES },
    };
    const current = { season: 1, baseline: "douban" as const };
    expect(placeRecordedCatalogEntry(entry("晚酌的流派5：夏篇", 2026, 10), media, current)).toEqual(
      {
        season: 6,
        rule: "same_year_and_count",
      },
    );
    expect(
      placeRecordedCatalogEntry(entry("晚酌的流派：夏篇", 2026, 10), media, current),
    ).toBeNull();
  });
});
