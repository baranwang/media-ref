import { describe, expect, test } from "vite-plus/test";
import {
  annualPartSegmentOnParent,
  parseAnnualPartTitle,
  planAnnualPartOnParent,
} from "../src/annual-part.ts";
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

// #249: at media creation, a 年番 entry joins the one same-titled TMDB series that can hold it.
describe("planning a 年番 on its parent series (#249)", () => {
  const show = {
    baseline: "tmdb" as const,
    title: "牧神记",
    originalTitle: "牧神记",
    seasons: [{ season: 1, episodeCount: 115, airYear: 2024 }],
  };
  const entry = (title: string, extra: { aliases?: string[]; airYear?: number } = {}) => ({
    baseline: "douban" as const,
    title,
    originalTitle: null,
    aliases: extra.aliases ?? [],
    seasons: [{ season: 1, episodeCount: 52, airYear: extra.airYear ?? 2025 }],
  });
  const reason = (e: ReturnType<typeof entry>, parent: typeof show = show) => {
    const plan = planAnnualPartOnParent(e, parent);
    return plan.ok ? null : plan.reason;
  };

  test("年番N runs on from N − 1 parts of its own length", () => {
    expect(parseAnnualPartTitle("牧神记 年番2")).toEqual({ show: "牧神记", part: 2 });
    expect(parseAnnualPartTitle("牧神记年番二")).toEqual({ show: "牧神记", part: 2 });
    expect(parseAnnualPartTitle("牧神记")).toBeNull();
    expect(
      planAnnualPartOnParent(entry("牧神记 年番2", { aliases: ["第53-104集"] }), show),
    ).toEqual({
      ok: true,
      season: 1,
      firstEpisode: 53,
      airYear: 2025,
      placement: { season: 1, rule: "requested", episodeOffset: 52, entryEpisodes: 52 },
    });
    const placed = planAnnualPartOnParent(entry("牧神记 年番2"), show);
    expect(placed.ok ? annualPartSegmentOnParent(52, placed.placement, 115) : null).toEqual({
      episodeStart: 53,
      episodeEnd: 104,
      needsReview: false,
    });
    expect(planAnnualPartOnParent(entry("牧神记 年番1", { airYear: 2024 }), show)).toMatchObject({
      ok: true,
      firstEpisode: 1,
    });
  });

  test("a spin-off, a guide, a range that doesn't fit or an unclear season stay separate", () => {
    // A spin-off names another show.
    expect(reason(entry("牧神记之延康变法 年番1"))).toBe("title_mismatch");
    expect(reason(entry("牧神记之延康变法"))).toBe("not_annual_part");
    // A guide carries a derivative marker the show lacks.
    expect(reason(entry("牧神记 年番2", { aliases: ["带你看牧神记"] }))).toBe("derivative_work");
    // 年番3 would be E105–156 of a season TMDB lists 115 episodes of.
    expect(reason(entry("牧神记 年番3", { airYear: 2026 }))).toBe("range_outside_season");
    // An alias naming another range: the parts are not all the same length.
    expect(reason(entry("牧神记 年番2", { aliases: ["第49-100集"] }))).toBe(
      "alias_range_disagrees",
    );
    // Two regular seasons: which one holds the part would be a guess.
    expect(
      reason(entry("牧神记 年番2"), {
        ...show,
        seasons: [...show.seasons, { season: 2, episodeCount: 52, airYear: 2025 }],
      }),
    ).toBe("parent_not_one_tmdb_season");
  });
});
