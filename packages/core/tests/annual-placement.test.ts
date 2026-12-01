import { describe, expect, test } from "vite-plus/test";
import {
  rebaseCatalogEntrySegments,
  requestedCatalogEntrySeason,
} from "../src/duplicate-merge-policy.ts";

// #241: 牧神记 年番2 (Douban, 52 episodes, 2025) is TMDB tv:236534 S1 E53–104 (115 episodes so far).
const year2 = {
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount: 52, airYear: 2025 }],
  title: "牧神记 年番2",
};
const parent = {
  baseline: "tmdb" as const,
  seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
};

describe("a requested placement with a first episode (#241)", () => {
  test("shifts the entry's segments, an open end stopping at its last episode", () => {
    const placed = requestedCatalogEntrySeason(year2, parent, 1, 53);
    expect(placed).toEqual({
      ok: true,
      placement: { season: 1, rule: "requested", episodeOffset: 52, entryEpisodes: 52 },
    });
    const seg = (episodeStart: number, episodeEnd: number | null) => ({
      season: 1,
      episodeStart,
      episodeEnd,
      targetEpisodeStart: 1,
      baseline: "douban" as const,
    });
    expect(
      rebaseCatalogEntrySegments(
        [seg(1, 52), seg(1, null), seg(10, 20)],
        "douban",
        placed.ok ? placed.placement : (null as never),
        "tmdb",
      ),
    ).toEqual([
      { ...seg(53, 104), baseline: "tmdb" },
      { ...seg(53, 104), baseline: "tmdb" },
      { ...seg(62, 72), baseline: "tmdb" },
    ]);
  });

  test("episode 1 is the season's own start; past the season's count is refused", () => {
    expect(requestedCatalogEntrySeason(year2, parent, 1, 1)).toEqual({
      ok: true,
      placement: { season: 1, rule: "requested" },
    });
    expect(requestedCatalogEntrySeason(year2, parent, 1, 116)).toEqual({
      ok: false,
      reason: "episode_start_outside_season",
    });
  });
});
