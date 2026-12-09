import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number };
const entry = (title: string, episodeCount: number, airYear: number) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
});

// 「法警小队」 tv:290856 (#371): both seasons aired in 2026; S2 still airing, 10 of Douban's 12 listed.
const MARSHALS: Season[] = [
  { season: 1, episodeCount: 13, airYear: 2026 },
  { season: 2, episodeCount: 10, airYear: 2026 },
];
const target = { baseline: "douban" as const, seasons: MARSHALS, title: "法警小队" };

describe("a later season still airing beside an earlier season of the same year (#371)", () => {
  test("the season the title names takes the longer entry", () => {
    expect(placeCatalogEntrySeason(entry("法警小队 第二季", 12, 2026), target)).toEqual({
      season: 2,
      rule: "airing_same_year",
    });
    expect(
      placeCatalogEntrySeasonWithTmdb(entry("法警小队 第二季", 12, 2026), target, null).placement,
    ).toEqual({ season: 2, rule: "airing_same_year" });
  });

  test("an earlier season, a title naming no season, or another year places nothing", () => {
    // S1 is not the last season: its count is final, so 14 集 is not S1 still airing.
    expect(placeCatalogEntrySeason(entry("法警小队 第一季", 14, 2026), target)).toBeNull();
    expect(placeCatalogEntrySeason(entry("法警小队", 12, 2026), target)).toBeNull();
    expect(placeCatalogEntrySeason(entry("法警小队 第二季", 12, 2025), target)).toBeNull();
    // A named season that lists more episodes than the entry is no airing season.
    expect(placeCatalogEntrySeason(entry("法警小队 第二季", 8, 2026), target)).toBeNull();
  });
});
