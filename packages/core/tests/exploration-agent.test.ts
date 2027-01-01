import { describe, expect, test } from "vite-plus/test";
import type { CollectionInfo } from "../src/adapters/index.ts";
import { checkSegmentsFitCollection, openAiringEnd } from "../src/exploration-agent.ts";
import { positionMisfit } from "../src/review-agent.ts";
import { runQueryTool, type ToolContext } from "../src/exploration-tools.ts";
import {
  lastAiredEpisode,
  seasonCoverageConflict,
  subtitle,
  type SeasonEpisode,
} from "../src/season-coverage.ts";
import type { NormalizedSegment, SegmentInput } from "@media-ref/client";
import { createAdapterRegistry } from "../src/adapters/index.ts";
import { DOUBAN_API } from "../src/adapters/douban-api.ts";
import { bilibiliAdapter } from "../src/adapters/bilibili.ts";
import { tencentAdapter } from "../src/adapters/tencent.ts";
import { youkuAdapter } from "../src/adapters/youku.ts";
import { createFakeOutboundClient } from "../src/outbound.ts";
import doubanWholeSeasons from "./fixtures/variety/douban-whole-seasons.json" with { type: "json" };
import doubanBaselineTmdbSeasons from "./fixtures/variety/douban-baseline-tmdb-seasons.json" with { type: "json" };
import splitPartTmdbSeasons from "./fixtures/variety/split-part-tmdb-seasons.json" with { type: "json" };
import placeholderTailTmdbSeason from "./fixtures/variety/placeholder-tail-tmdb-season.json" with { type: "json" };
import unevenPartsTmdbSeasons from "./fixtures/variety/uneven-parts-tmdb-seasons.json" with { type: "json" };
import catalogExtrasTmdbSeasons from "./fixtures/variety/catalog-extras-tmdb-seasons.json" with { type: "json" };
import finaleLabelCollections from "./fixtures/variety/finale-label-collections.json" with { type: "json" };

const collection = (episodes: number): CollectionInfo => ({
  namespace: "bilibili",
  canonicalId: "ss1",
  title: "t",
  year: 2020,
  mediaType: "tv",
  featureEpisodeCount: episodes,
  featureEpisodes: Array.from({ length: episodes }, (_, i) => ({ index: i + 1 })),
});
const seasonOf24 = (season: number) => (season === 1 ? 24 : null);

describe("openAiringEnd", () => {
  // 罗小黑战记 on Bilibili: three extras split season 1, which has aired episode 45 so far.
  const split = (end: number | null): SegmentInput[] => [
    { season: 1, episodeStart: 1, episodeEnd: 10, targetEpisodeStart: 1, baseline: "tmdb" },
    { season: 1, episodeStart: 29, episodeEnd: end, targetEpisodeStart: 32, baseline: "tmdb" },
    { season: 1, episodeStart: 11, episodeEnd: 24, targetEpisodeStart: 12, baseline: "tmdb" },
  ];

  test("opens the last segment of a season still airing when it stops at the aired count", () => {
    expect(openAiringEnd(split(45), { season: 1, aired: 45 })).toEqual(split(null));
  });

  test("keeps a segment that stops before the aired count, another season and a finished one", () => {
    expect(openAiringEnd(split(40), { season: 1, aired: 45 })).toEqual(split(40));
    expect(openAiringEnd(split(45), { season: 2, aired: 45 })).toEqual(split(45));
    expect(openAiringEnd(split(45), null)).toEqual(split(45));
  });
});

describe("checkSegmentsFitCollection", () => {
  const seg = (episodeEnd: number | null, targetEpisodeStart = 1) => ({
    season: 1,
    episodeStart: 1,
    episodeEnd,
    targetEpisodeStart,
    baseline: "tmdb" as const,
  });

  test("an open-ended segment covers the whole baseline season", () => {
    expect(checkSegmentsFitCollection([seg(null)], collection(1), seasonOf24)).toMatch(
      /episode 24/,
    );
    expect(checkSegmentsFitCollection([seg(null)], collection(24), seasonOf24)).toBeNull();
  });

  test("an open end on a season still airing needs only the episodes aired so far", () => {
    // 两京十五日: 16 of 26 episodes out on the platform while the season is airing.
    const aired16 = (season: number) => (season === 1 ? 16 : null);
    expect(checkSegmentsFitCollection([seg(null)], collection(16), seasonOf24, aired16)).toBeNull();
    expect(checkSegmentsFitCollection([seg(null)], collection(15), seasonOf24, aired16)).toMatch(
      /episode 16/,
    );
    expect(
      checkSegmentsFitCollection(
        [{ ...seg(null), season: 2 }],
        collection(16),
        seasonOf24,
        aired16,
      ),
    ).toMatch(/episodeEnd is required/);
  });

  test("lastAiredEpisode reports a season only while its last episode has not aired", () => {
    const now = new Date("2026-11-27T12:00:00Z");
    const ep = (episode: number, airDate: string | null) => ({ episode, title: null, airDate });
    expect(
      lastAiredEpisode([ep(1, "2026-11-01"), ep(2, "2026-11-26"), ep(3, "2026-11-27")], now),
    ).toBe(2);
    expect(lastAiredEpisode([ep(2, null), ep(1, "2026-11-01")], now)).toBe(1);
    expect(lastAiredEpisode([ep(1, "2026-11-01"), ep(2, "2026-11-26")], now)).toBeNull();
    expect(lastAiredEpisode([], now)).toBeNull();
    // Missing dates alone are no evidence of airing.
    expect(lastAiredEpisode([ep(1, null), ep(2, null)], now)).toBeNull();
    expect(lastAiredEpisode([ep(1, "2025-01-01"), ep(2, null)], now)).toBeNull();
    // An old broadcast with the rest scheduled ahead is still airing (a mid-season break).
    expect(lastAiredEpisode([ep(1, "2025-01-01"), ep(2, "2027-01-01")], now)).toBe(1);
    // An undated gap before an aired episode: the collection must still reach E3.
    expect(
      lastAiredEpisode(
        [ep(1, "2026-11-01"), ep(2, null), ep(3, "2026-11-20"), ep(4, "2026-12-01")],
        now,
      ),
    ).toBe(3);
    // Not premiered: the first episode is dated today or later. An undated first episode is unknown.
    expect(lastAiredEpisode([ep(1, "2026-11-28"), ep(2, "2026-11-29")], now)).toBe(0);
    expect(lastAiredEpisode([ep(1, "2026-11-27"), ep(2, "2026-11-28")], now)).toBe(0);
    expect(lastAiredEpisode([ep(1, null), ep(2, "2026-12-01")], now)).toBeNull();
  });

  test("an open end of a season not yet premiered fits an empty collection; a finished one does not", () => {
    const notPremiered = (season: number) => (season === 1 ? 0 : null);
    expect(
      checkSegmentsFitCollection([seg(null)], collection(0), seasonOf24, notPremiered),
    ).toBeNull();
    expect(checkSegmentsFitCollection([seg(null)], collection(0), seasonOf24)).toMatch(
      /reaches collection episode 24, but ss1 has 0/,
    );
    // A finite range still claims positions the collection must hold.
    expect(checkSegmentsFitCollection([seg(3)], collection(0), seasonOf24, notPremiered)).toMatch(
      /reaches collection episode 3/,
    );
    // Episodes already where the unaired season would start belong to another season.
    expect(
      checkSegmentsFitCollection([seg(null)], collection(10), seasonOf24, notPremiered),
    ).toMatch(/has not aired episode 1, but ss1 already has 10 feature episodes from position 1/);
    // A finished season at positions 1–24 and the next, unaired season after it.
    const season2 = (season: number) => (season === 2 ? 0 : null);
    const both = (season: number) => (season === 1 || season === 2 ? 24 : null);
    expect(
      checkSegmentsFitCollection(
        [seg(24), { ...seg(null), season: 2, targetEpisodeStart: 25 }],
        collection(24),
        both,
        season2,
      ),
    ).toBeNull();
  });

  test("positionMisfit lets an unaired open end sit after the collection, never on its positions", () => {
    const seasons = [
      { season: 1, episodeCount: 12, airYear: 2026 },
      { season: 2, episodeCount: 10, airYear: 2026 },
    ];
    const open2 = (targetEpisodeStart: number) => ({
      season: 2,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart,
      baseline: "tmdb" as const,
      nonLinear: false,
      needsReview: false,
    });
    const s1 = { ...open2(1), season: 1, episodeEnd: 12 };
    expect(positionMisfit([open2(1)], collection(0), seasons, { 2: 0 })).toBeNull();
    expect(positionMisfit([s1, open2(13)], collection(12), seasons, { 2: 0 })).toBeNull();
    // On S1's positions: overlaps, as before the change.
    expect(positionMisfit([s1, open2(1)], collection(12), seasons, { 2: 0 })).toBe(
      "segments overlap on platform positions",
    );
    // Two unaired open ends cannot both start at the same next position.
    expect(
      positionMisfit(
        [open2(13), { ...open2(13), season: 3 }],
        collection(12),
        [...seasons, { season: 3, episodeCount: 8, airYear: 2027 }],
        { 2: 0, 3: 0 },
      ),
    ).toBe("segments overlap on platform positions");
    // Premiere day: TMDB says nothing aired yet but the platform has episode 1 — fits as before.
    expect(positionMisfit([open2(1)], collection(1), seasons, { 2: 0 })).toBeNull();
  });

  test("positionMisfit reads a Douban season count of 0 as unknown, not as no episodes (#314)", () => {
    // 崇祯皇帝 on iQIYI / Youku: Douban S1 records 0 episodes; the collection lists 8.
    const seasons = [{ season: 1, episodeCount: 0, airYear: 2026 }];
    const open = (targetEpisodeStart: number, episodeStart = 1) => ({
      season: 1,
      episodeStart,
      episodeEnd: null,
      targetEpisodeStart,
      baseline: "douban" as const,
      nonLinear: false,
      needsReview: false,
    });
    expect(positionMisfit([open(1)], collection(8), seasons)).toBeNull();
    expect(positionMisfit([open(1)], collection(16), seasons)).toBeNull();
    // As with no count at all.
    expect(positionMisfit([open(1)], collection(8), [])).toBeNull();
    // Still refused: a range past the collection's end, overlapping segments, an empty collection.
    expect(positionMisfit([{ ...open(1), episodeEnd: 10 }], collection(8), seasons)).not.toBeNull();
    expect(
      positionMisfit([{ ...open(1), episodeEnd: 5 }, open(3, 6)], collection(8), seasons),
    ).toBe("segments overlap on platform positions");
    expect(positionMisfit([open(1)], collection(0), seasons)).not.toBeNull();
  });

  // 金枝 (tencent mzc002001bw7ao5, tmdb:tv:287722) and 心诉 (iqiyi 2832146796149801,
  // tmdb:tv:279405): TMDB lists season 1 as one undated placeholder episode (undatedListing), and
  // the platform's page has trailers only, no feature episode yet (#496).
  const placeholderSeasons = [{ season: 1, episodeCount: 1, airYear: null }];
  const placeholderOpen: NormalizedSegment = {
    season: 1,
    episodeStart: 1,
    episodeEnd: null,
    targetEpisodeStart: 1,
    baseline: "tmdb",
    nonLinear: false,
    needsReview: false,
  };
  const placeholderOf = (season: number) => (season === 1 ? 1 : null);
  const listsPlaceholders = (season: number) => season === 1;

  test("an open end from episode 1 over an undated placeholder season fits an empty collection (#496)", () => {
    expect(
      checkSegmentsFitCollection(
        [placeholderOpen],
        collection(0),
        placeholderOf,
        () => null,
        listsPlaceholders,
      ),
    ).toBeNull();
    expect(
      positionMisfit([placeholderOpen], collection(0), placeholderSeasons, {}, new Set([1])),
    ).toBeNull();
    // Without the placeholder verdict it is still refused, as before.
    expect(checkSegmentsFitCollection([placeholderOpen], collection(0), placeholderOf)).toMatch(
      /reaches collection episode 1, but ss1 has 0/,
    );
    expect(positionMisfit([placeholderOpen], collection(0), placeholderSeasons)).toBe(
      "episodeEnd must not be before episodeStart",
    );
  });

  test("an undated placeholder season does not excuse other segments or a collection with episodes (#496)", () => {
    const misfit = (segment: typeof placeholderOpen, available = 0) => ({
      explore: checkSegmentsFitCollection(
        [segment],
        collection(available),
        placeholderOf,
        () => null,
        listsPlaceholders,
      ),
      review: positionMisfit(
        [segment],
        collection(available),
        placeholderSeasons,
        {},
        new Set([1]),
      ),
    });
    // A finite range, a later start, a later position, a non-linear map, another season.
    for (const segment of [
      { ...placeholderOpen, episodeEnd: 1 },
      { ...placeholderOpen, targetEpisodeStart: 2 },
      { ...placeholderOpen, nonLinear: true },
    ]) {
      const { explore, review } = misfit(segment);
      expect(explore).not.toBeNull();
      expect(review).not.toBeNull();
    }
    expect(
      checkSegmentsFitCollection(
        [{ ...placeholderOpen, season: 2 }],
        collection(0),
        (season) => (season === 2 ? 12 : null),
        () => null,
        listsPlaceholders,
      ),
    ).not.toBeNull();
    expect(
      positionMisfit(
        [{ ...placeholderOpen, season: 2 }],
        collection(0),
        [...placeholderSeasons, { season: 2, episodeCount: 12, airYear: 2024 }],
        {},
        new Set([1]),
      ),
    ).not.toBeNull();
    // Feature episodes already out run against the collection as before: the open end covers the
    // placeholder count at least.
    expect(misfit(placeholderOpen, 3)).toEqual({ explore: null, review: null });
    expect(
      checkSegmentsFitCollection(
        [placeholderOpen],
        collection(0),
        (season) => (season === 1 ? 12 : null),
        () => null,
        () => false,
      ),
    ).toMatch(/reaches collection episode 12/);
  });

  test("an open end over an unreleased empty season fits an empty collection, and only that (#539 天宝伏妖录)", () => {
    // TMDB tv:105644 names season 3 but counts and lists no episode in it; bilibili ss39704 has none.
    const seasons = [
      { season: 1, episodeCount: 13, airYear: 2020 },
      { season: 2, episodeCount: 13, airYear: 2021 },
      { season: 3, episodeCount: 0, airYear: null },
    ];
    const open3 = { ...placeholderOpen, season: 3 };
    const both = (segment: NormalizedSegment, available = 0, unreleased = [3]) => [
      positionMisfit([segment], collection(available), seasons, {}, new Set(unreleased)),
      checkSegmentsFitCollection(
        [segment],
        collection(available),
        (season) => seasons.find((s) => s.season === season)?.episodeCount ?? null,
        () => null,
        (season) => unreleased.includes(season),
      ),
    ];
    expect(both(open3)).toEqual([null, null]);
    // Not known as unreleased: refused as before.
    expect(both(open3, 0, [])).toEqual([
      "episodeEnd must not be before episodeStart",
      "episodeEnd is required: season 3 has no known episode count",
    ]);
    for (const segment of [
      { ...open3, episodeEnd: 13 },
      { ...open3, episodeStart: 2 },
      { ...open3, targetEpisodeStart: 2 },
      { ...open3, nonLinear: true },
      // The finished season 2.
      { ...open3, season: 2 },
    ]) {
      for (const misfit of both(segment)) expect(misfit).not.toBeNull();
    }
    // Feature episodes already out: a range past the collection's end is still refused.
    for (const misfit of both({ ...open3, episodeEnd: 5 }, 3)) expect(misfit).not.toBeNull();
  });

  test("an open end with an unknown season length is refused", () => {
    expect(
      checkSegmentsFitCollection([{ ...seg(null), season: 2 }], collection(24), seasonOf24),
    ).toMatch(/episodeEnd is required/);
  });

  test("explicit ranges must fit after the target offset", () => {
    expect(checkSegmentsFitCollection([seg(12, 13)], collection(24), seasonOf24)).toBeNull();
    expect(checkSegmentsFitCollection([seg(12, 14)], collection(24), seasonOf24)).toMatch(
      /episode 25/,
    );
  });

  test("nonLinear segments link full-season collections with divergent episode counts", () => {
    const seasonOf47 = (season: number) => (season === 3 ? 47 : null);
    expect(
      checkSegmentsFitCollection([{ ...seg(null), nonLinear: true }], collection(20), () => 0),
    ).toBeNull();
    // 20 broadcast parts on Tencent covering a 47-entry TMDB season (e.g. 现在就出发 S3).
    expect(
      checkSegmentsFitCollection(
        [
          {
            season: 3,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
        collection(20),
        seasonOf47,
      ),
    ).toBeNull();
    expect(
      checkSegmentsFitCollection(
        [
          {
            season: 3,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
        collection(0),
        seasonOf47,
      ),
    ).toMatch(/0 fetched feature episodes/);
    expect(
      checkSegmentsFitCollection(
        [
          {
            season: 3,
            episodeStart: 1,
            episodeEnd: 50,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
        collection(20),
        seasonOf47,
      ),
    ).toMatch(/exceeds season 3 length 47/);
    expect(
      checkSegmentsFitCollection(
        [
          {
            season: 1,
            episodeStart: 25,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
        collection(20),
        seasonOf24,
      ),
    ).toMatch(/episodeStart 25 exceeds season 1 length 24/);
  });
});

function isoDay(baseMs: number, addDays: number): string {
  return new Date(baseMs + addDays * 86_400_000).toISOString().slice(0, 10);
}

describe("season coverage", () => {
  function coverage(
    segments: SegmentInput[],
    info: CollectionInfo,
    count: (season: number) => number | null,
    episodes: SeasonEpisode[],
  ) {
    const season = segments[0]!.season;
    return seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: "tv:1",
        title: info.title,
        year: info.year,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season, episodeCount: count(season)!, airYear: info.year }],
        seasonEpisodes: { [season]: episodes },
      },
      info,
      segments,
    );
  }
  const seg = (season: number, episodeEnd: number) => [
    {
      season,
      episodeStart: 1,
      episodeEnd,
      targetEpisodeStart: 1,
      baseline: "tmdb" as const,
    },
  ];
  const base24 = Date.parse("2024-01-01T00:00:00Z");
  const catalog24 = Array.from({ length: 24 }, (_, i) => ({
    episode: i + 1,
    title: `Episode ${i + 1}`,
    airDate: isoDay(base24, i * 7), // Jan 1 .. Jun 10 (E12 = Mar 18, E24 = Jun 10)
  }));

  test("allows delayed batch and staggered linear prefixes (e.g. episodes 1..12 of 24 published after finale)", () => {
    const batchDelayed: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "cid_batch",
      title: "Split Drama Part 1",
      year: 2024,
      mediaType: "tv",
      featureEpisodeCount: 12,
      featureEpisodes: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        title: String(i + 1),
        airDate: "2024-07-15",
      })),
    };
    expect(coverage(seg(1, 12), batchDelayed, seasonOf24, catalog24)).toBeNull();

    const weeklyDelayed: CollectionInfo = {
      ...batchDelayed,
      canonicalId: "cid_weekly_delayed",
      featureEpisodes: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        title: String(i + 1),
        airDate: isoDay(Date.parse("2024-04-01T00:00:00Z"), i * 7), // Apr 1 .. Jun 17
      })),
    };
    expect(coverage(seg(1, 12), weeklyDelayed, seasonOf24, catalog24)).toBeNull();

    const singleLateReupload: CollectionInfo = {
      ...batchDelayed,
      canonicalId: "cid_reupload",
      featureEpisodes: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        title: String(i + 1),
        airDate: i === 11 ? "2024-06-15" : isoDay(base24, i * 7),
      })),
    };
    expect(coverage(seg(1, 12), singleLateReupload, seasonOf24, catalog24)).toBeNull();
  });

  test("allows a genuine split variety Part 1 even when published late", () => {
    const varietyCatalog20 = Array.from({ length: 20 }, (_, i) => ({
      episode: i + 1,
      title: `第${Math.floor(i / 2) + 1}期${i % 2 === 0 ? "上" : "下"}`,
      airDate: isoDay(base24, i * 4),
    }));
    const delayedPart1: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "cid_part1",
      title: "综艺 Part 1",
      year: 2024,
      mediaType: "tv",
      featureEpisodeCount: 10,
      featureEpisodes: Array.from({ length: 10 }, (_, i) => ({
        index: i + 1,
        title: `第${Math.floor(i / 2) + 1}期${i % 2 === 0 ? "上" : "下"}`,
        airDate: "2024-08-01",
      })),
    };
    expect(coverage(seg(1, 10), delayedPart1, () => 20, varietyCatalog20)).toBeNull();

    // Even without 第N期 labels in TMDB, delayed Part 1 dates track prefix span, not full season.
    const genericCatalog20 = varietyCatalog20.map((ep, i) => ({
      ...ep,
      title: i === 0 ? "先导片" : `Episode ${ep.episode}`,
    }));
    const weeklyDelayedPart1: CollectionInfo = {
      ...delayedPart1,
      featureEpisodes: delayedPart1.featureEpisodes.map((ep, i) => ({
        ...ep,
        airDate: isoDay(Date.parse("2024-03-01T00:00:00Z"), i * 4),
      })),
    };
    expect(coverage(seg(1, 10), weeklyDelayedPart1, () => 20, genericCatalog20)).toBeNull();
  });

  test("recognizes a verified final installment or subtitle and never treats a publication schedule as finale evidence", () => {
    const seasonOf47 = (s: number) => (s === 3 ? 47 : null);
    const tencent20NoDates: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "mzc00200znyfa5u",
      title: "现在就出发 第3季",
      year: 2025,
      mediaType: "tv",
      featureEpisodeCount: 20,
      featureEpisodes: Array.from({ length: 10 }, (_, p) =>
        (["上", "下"] as const).map((part, idx) => ({
          index: p * 2 + idx + 1,
          title: `第${p + 1}期${part}`,
        })),
      ).flat(),
    };
    const catalogWithPeriods = Array.from({ length: 47 }, (_, i) => ({
      episode: i + 1,
      title: i === 0 ? "先导片" : `第${Math.min(10, Math.floor((i * 10) / 46) + 1)}期`,
      airDate: null,
    }));
    expect(coverage(seg(3, 20), tencent20NoDates, seasonOf47, catalogWithPeriods)).toMatchObject({
      code: "partial_segment_spans_full_season",
      message: expect.stringContaining("第10期"),
    });

    // Subtitle match past episodeEnd without broadcast period overlap.
    const tencentWithSubtitles: CollectionInfo = {
      ...tencent20NoDates,
      featureEpisodes: tencent20NoDates.featureEpisodes.map((ep, i) => ({
        ...ep,
        title: i === 19 ? "第10期下：雪地收官狂欢夜" : `Episode ${i + 1}`,
      })),
    };
    const catalogWithSubtitles = Array.from({ length: 47 }, (_, i) => ({
      episode: i + 1,
      title: i === 46 ? "雪地收官狂欢夜" : `Episode ${i + 1}`,
      airDate: null,
    }));
    expect(
      coverage(seg(3, 20), tencentWithSubtitles, seasonOf47, catalogWithSubtitles),
    ).toMatchObject({
      code: "partial_segment_spans_full_season",
      message: expect.stringContaining("season 3 episode 47"),
    });

    // The same publication schedule could belong to a slower or delayed release of just Part 1.
    const base25 = Date.parse("2025-10-18T00:00:00Z");
    const genericCatalog47 = Array.from({ length: 47 }, (_, i) => ({
      episode: i + 1,
      title: i === 0 ? "先导片" : `Episode ${i + 1}`,
      airDate: isoDay(base25, Math.floor((i * 71) / 46)),
    }));
    const simulcast20: CollectionInfo = {
      ...tencent20NoDates,
      featureEpisodes: tencent20NoDates.featureEpisodes.map((ep, i) => ({
        ...ep,
        airDate: isoDay(base25, 7 + Math.floor((i * 64) / 19)),
      })),
    };
    expect(coverage(seg(3, 20), simulcast20, seasonOf47, genericCatalog47)).toBeNull();

    const delayedFullSeason20: CollectionInfo = {
      ...tencent20NoDates,
      featureEpisodes: tencent20NoDates.featureEpisodes.map((ep, i) => ({
        ...ep,
        airDate: isoDay(Date.parse("2025-11-18T00:00:00Z"), Math.floor((i * 71) / 19)),
      })),
    };
    expect(coverage(seg(3, 20), delayedFullSeason20, seasonOf47, genericCatalog47)).toBeNull();
  });
  test("distinguishes intermediate broadcasts and subtitles from a verified finale", () => {
    const titles = [
      "第1期上",
      "第1期下",
      "第2期上",
      "第2期下：中途聚会之夜",
      "第3期上",
      "第3期下：雪地收官狂欢夜",
      "第3期加更",
    ];
    const episodes = titles.map((title, i) => ({ episode: i + 1, title, airDate: null }));
    const part1 = {
      ...collection(2),
      featureEpisodes: [
        { index: 1, title: "第1期" },
        { index: 2, title: "第2期" },
      ],
    };
    const prefix = seg(1, 2);
    expect(coverage(prefix, part1, () => 7, episodes)?.code).toBe("partial_segment_outside_prefix");
    const whole = [{ ...prefix[0]!, episodeEnd: null, nonLinear: true }];
    expect(coverage(whole, part1, () => 7, episodes)?.code).toBe("season_finale_unverified");
    const middle = {
      ...part1,
      featureEpisodes: [
        { index: 1, title: "1" },
        { index: 2, longTitle: "中途聚会之夜" },
      ],
    };
    expect(coverage(prefix, middle, () => 7, episodes)?.code).toBe(
      "partial_segment_outside_prefix",
    );
    const all = {
      ...part1,
      featureEpisodes: [
        ...part1.featureEpisodes,
        { index: 3, title: "第3期上" },
        { index: 4, title: "第3期下：雪地收官狂欢夜" },
      ],
    };
    expect(coverage(whole, all, () => 7, episodes)).toBeNull();
    expect(coverage(seg(1, 5), all, () => 7, episodes)?.code).toBe(
      "partial_segment_spans_full_season",
    );
    expect(
      coverage(
        [
          { ...prefix[0]!, episodeEnd: 1 },
          { ...prefix[0]!, episodeStart: 2, targetEpisodeStart: 2 },
        ],
        all,
        () => 7,
        episodes,
      )?.code,
    ).toBe("partial_segment_spans_full_season");
    expect(
      coverage(
        whole,
        { ...all, featureEpisodes: all.featureEpisodes.slice(0, 3) },
        () => 7,
        episodes,
      )?.code,
    ).toBe("season_finale_unverified");
  });

  test("a split prefix at an offset only uses the platform positions it claims", () => {
    const first = { ...seg(2, 1)[0]!, targetEpisodeStart: 2 };
    const second = { ...first, episodeStart: 2, episodeEnd: 2, targetEpisodeStart: 3 };
    const episodes = ["第1期上", "第1期下", "第2期"].map((title, i) => ({
      episode: i + 1,
      title,
      airDate: null,
    }));
    const check = (position3: string) =>
      coverage(
        [second, first],
        {
          ...collection(4),
          featureEpisodes: ["第2期", "第1期", position3, "第2期"].map((title, i) => ({
            index: i + 1,
            title,
          })),
        },
        () => 3,
        episodes,
      );
    expect(check("3")).toBeNull();
    expect(check("第2期")?.code).toBe("partial_segment_spans_full_season");
  });

  test("a split final installment requires its last part", () => {
    const episodes = ["第1期", "第2期下（一）", "第2期下（二）"].map((title, i) => ({
      episode: i + 1,
      title,
      airDate: null,
    }));
    const info = {
      ...collection(2),
      featureEpisodes: episodes.slice(0, 2).map((e) => ({ index: e.episode, title: e.title })),
    };
    const whole = [{ ...seg(1, 2)[0]!, nonLinear: true, episodeEnd: null }];
    expect(coverage(whole, info, () => 3, episodes)?.code).toBe("season_finale_unverified");
    const combined = {
      ...info,
      featureEpisodes: [info.featureEpisodes[0]!, { index: 2, title: "第2期下" }],
    };
    expect(coverage(whole, combined, () => 3, episodes)).toBeNull();
    expect(coverage(seg(1, 2), combined, () => 3, episodes)?.code).toBe(
      "partial_segment_spans_full_season",
    );
    // The same combined label already in the catalog prefix cannot prove a later subpart.
    const withCombinedInPrefix = [
      episodes[0]!,
      { ...episodes[1]!, title: "第2期下" },
      episodes[2]!,
    ];
    expect(coverage(seg(1, 2), combined, () => 3, withCombinedInPrefix)).toBeNull();
    expect(
      coverage(
        whole,
        {
          ...info,
          featureEpisodes: [...info.featureEpisodes, { index: 3, title: episodes[2]!.title }],
        },
        () => 3,
        episodes,
      ),
    ).toBeNull();
  });

  test("date labels, bare numbers and repeated show titles cannot identify a finale", () => {
    for (const title of [
      "第20241124期",
      "２０２４１１２４",
      "Episode 06",
      "S01E06",
      "综艺2049",
      "第6集：综艺2049",
      "2024年11月24日",
    ]) {
      const episodes = Array.from({ length: 6 }, (_, i) => ({
        episode: i + 1,
        title: i === 5 ? title : `第${i + 1}集`,
        airDate: "2024-11-24",
      }));
      const info = {
        ...collection(2),
        title: "综艺2049",
        featureEpisodes: [
          { index: 1, title: "1" },
          { index: 2, title },
        ],
      };
      expect(coverage(seg(1, 2), info, () => 6, episodes)).toBeNull();
      expect(
        coverage([{ ...seg(1, 2)[0]!, nonLinear: true, episodeEnd: null }], info, () => 6, episodes)
          ?.code,
      ).toBe("season_finale_unverified");
    }
  });
  test("a substantive finale is distinct from a preview, a repeated period, and an ordinary episode titled Special Delivery", () => {
    const episodes = ["第1期", "第2期", "第2期"].map((title, i) => ({
      episode: i + 1,
      title,
      airDate: null,
    }));
    const info = {
      ...collection(2),
      featureEpisodes: [
        { index: 1, title: "第1期" },
        { index: 2, title: "第2期" },
      ],
    };
    const prefix = seg(1, 2);
    expect(coverage(prefix, info, () => 3, episodes)).toBeNull();
    const withPreview = {
      ...info,
      featureEpisodes: [
        ...info.featureEpisodes,
        { index: 3, title: "第3期", longTitle: "第3期：预告片" },
      ],
    };
    const three = [...episodes.slice(0, 2), { ...episodes[2]!, title: "第3期" }];
    expect(coverage(prefix, withPreview, () => 3, three)).toBeNull();
    expect(
      coverage(prefix, info, () => 3, [
        ...three.slice(0, 2),
        { ...three[2]!, title: "Special Delivery" },
      ]),
    ).toBeNull();
  });
});

// #259: Douban lists no episodes, only the season's count. The five collections are the issue's
// samples as the platforms list them; each covers its season through the finale.
describe("season coverage on a catalog without an episode list (#259)", () => {
  type Sample = (typeof doubanWholeSeasons)[keyof typeof doubanWholeSeasons];
  const collectionOf = (key: string, sample: Sample, keep = (_index: number) => true) => {
    const [namespace, canonicalId] = key.split(":") as ["mgtv" | "iqiyi", string];
    const episodes = sample.episodes
      .map(([title, longTitle, airDate]) => ({ title, longTitle, airDate }))
      .filter((_, i) => keep(i + 1))
      .map((ep, i) => ({ index: i + 1, ...ep }));
    return {
      namespace,
      canonicalId,
      title: sample.title,
      year: sample.year,
      mediaType: "tv",
      featureEpisodeCount: episodes.length,
      featureEpisodes: episodes,
    } satisfies CollectionInfo;
  };
  const wholeSeason: SegmentInput[] = [
    {
      season: 1,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "douban",
      nonLinear: true,
    },
  ];
  const coverage = (
    sample: Pick<Sample, "episodeCount" | "airYear">,
    info: CollectionInfo,
    { listless = true, segments = wholeSeason } = {},
  ) =>
    seasonCoverageConflict(
      {
        namespace: "douban",
        canonicalId: "1",
        title: info.title,
        year: sample.airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season: 1, episodeCount: sample.episodeCount, airYear: sample.airYear }],
        seasonEpisodes: { 1: [] },
        ...(listless ? { seasonsWithoutEpisodeList: [1] } : {}),
      },
      info,
      segments,
    )?.code ?? null;
  const samples = Object.entries(doubanWholeSeasons);

  test.each(samples)("%s reaches the season's finale", (key, sample) => {
    expect(coverage(sample, collectionOf(key, sample))).toBeNull();
  });

  test.each(samples)(
    "%s is still unverified unless the review saw the catalog list no episodes",
    (key, sample) => {
      expect(coverage(sample, collectionOf(key, sample), { listless: false })).toBe(
        "season_finale_unverified",
      );
    },
  );

  test.each(samples)(
    "%s stopping before its last installment is not the whole season",
    (key, sample) => {
      const lastInstallment = new RegExp(
        `^(?:第${sample.episodeCount}期|${sample.episodeCount}案)`,
      );
      // Positions before the last installment's first part, as a collection still airing lists them.
      const firstOfLast = sample.episodes.findIndex(([title, longTitle]) =>
        lastInstallment.test(title.startsWith("第") ? title : longTitle),
      );
      expect(firstOfLast).toBeGreaterThan(0);
      const info = collectionOf(key, sample, (index) => index <= firstOfLast);
      expect(coverage(sample, info)).toBe("season_finale_unverified");
    },
  );

  const band = doubanWholeSeasons["iqiyi:247730001"];
  const bandInfo = collectionOf("iqiyi:247730001", band);

  test("a season of another length or another year is not this season", () => {
    expect(coverage({ ...band, episodeCount: 14 }, bandInfo)).toBe("season_finale_unverified");
    expect(coverage({ ...band, episodeCount: 16 }, bandInfo)).toBe("season_finale_unverified");
    expect(coverage({ ...band, airYear: 2019 }, bandInfo)).toBe("season_finale_unverified");
  });

  test("a 纯享版 or 加更 collection never reaches the finale", () => {
    expect(coverage(band, { ...bandInfo, title: "乐队的夏天第2季 纯享版" })).toBe(
      "season_finale_unverified",
    );
    const extras = {
      ...bandInfo,
      featureEpisodes: Array.from({ length: 15 }, (_, i) => ({
        index: i + 1,
        title: `第${i + 1}期加更`,
        longTitle: `第${i + 1}期加更：乐队后台故事`,
      })),
    };
    expect(coverage(band, extras)).toBe("season_finale_unverified");
    const pure = {
      ...extras,
      featureEpisodes: extras.featureEpisodes.map((ep) => ({
        ...ep,
        title: `第${ep.index}期`,
        longTitle: `纯享：第${ep.index}期舞台`,
      })),
    };
    expect(coverage(band, pure)).toBe("season_finale_unverified");
  });

  test("a gap in the installments is not the whole season", () => {
    const gap = collectionOf(
      "iqiyi:247730001",
      band,
      (index) => !band.episodes[index - 1]![0].startsWith("第8期"),
    );
    expect(coverage(band, gap)).toBe("season_finale_unverified");
  });

  // Positions up to and including the entry labelled `label`.
  const cutAfter = (key: keyof typeof doubanWholeSeasons, label: string) => {
    const sample = doubanWholeSeasons[key];
    const at = sample.episodes.findIndex(([, longTitle]) => longTitle!.startsWith(label));
    expect(at).toBeGreaterThanOrEqual(0);
    return coverage(
      sample,
      collectionOf(key, sample, (index) => index <= at + 1),
    );
  };

  test.each([
    ["iqiyi:247730001", "第15期上(一)"],
    ["iqiyi:247730001", "第15期上(三)"],
    ["mgtv:613741", "12案：城市暗影（上）"],
    ["mgtv:613741", "12案：城市暗影（中）"],
    ["mgtv:331915", "12案：北方慢车谜案Ⅱ"],
    ["iqiyi:4509475583688401", "第12期上(四)"],
    ["iqiyi:203779401", "第12期(二)"],
  ] as const)("%s cut off after %s has not reached the finale", (key, label) => {
    expect(cutAfter(key, label)).toBe("season_finale_unverified");
  });

  test.each([
    ["iqiyi:247730001", "第15期下"],
    ["mgtv:613741", "12案：城市暗影（下）"],
    ["mgtv:331915", "收官篇"],
    ["iqiyi:4509475583688401", "第12期下"],
    ["iqiyi:203779401", "第12期(三)"],
  ] as const)("%s through %s has reached the finale", (key, label) => {
    expect(cutAfter(key, label)).toBeNull();
  });

  test("a last installment split into more numbered parts than shown is not whole", () => {
    const split = (last: number) => ({
      ...bandInfo,
      featureEpisodes: Array.from({ length: 15 }, (_, i) => i + 1)
        .flatMap((number) =>
          Array.from({ length: number === 15 ? last : 3 }, (_, part) => ({
            index: 0,
            title: `第${number}期(${"一二三"[part]})`,
          })),
        )
        .map((ep, i) => ({ ...ep, index: i + 1 })),
    });
    expect(coverage(band, split(3))).toBeNull();
    expect(coverage(band, split(2))).toBe("season_finale_unverified");
  });

  test("segments counted in another catalog's episodes are not checked against this count", () => {
    const tmdbCounted: SegmentInput[] = [
      {
        season: 1,
        episodeStart: 1,
        episodeEnd: 15,
        targetEpisodeStart: 1,
        baseline: "tmdb",
        nonLinear: true,
      },
    ];
    expect(coverage(band, bandInfo, { segments: tmdbCounted })).toBe("season_finale_unverified");
  });

  test("a whole season open from episode 1 reads the same in another catalog's numbering (#269)", () => {
    const tmdbCounted = [{ ...wholeSeason[0]!, baseline: "tmdb" as const }];
    expect(coverage(band, bandInfo, { segments: tmdbCounted })).toBeNull();
    expect(coverage({ ...band, airYear: 2019 }, bandInfo, { segments: tmdbCounted })).toBe(
      "season_finale_unverified",
    );
  });
});

// #305: Douban lists no episodes, and the platform splits each episode into halves without an
// installment number of its own (左宗棠收复新疆, 6 集 on Douban), or numbers its cases while Douban
// counts each half (明星大侦探 第六季, 24 集 = 12 案 × 上/下). Shaped on the issue's samples.
describe("season coverage of halves on a catalog without an episode list (#305)", () => {
  type Episode = Omit<CollectionInfo["featureEpisodes"][number], "index">;
  const coverage = (
    count: number,
    airYear: number,
    featureEpisodes: CollectionInfo["featureEpisodes"],
    title = "t",
  ) =>
    seasonCoverageConflict(
      {
        namespace: "douban",
        canonicalId: "1",
        title,
        year: airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season: 1, episodeCount: count, airYear }],
        seasonEpisodes: { 1: [] },
        seasonsWithoutEpisodeList: [1],
      },
      {
        namespace: "mgtv",
        canonicalId: "1",
        title,
        year: airYear,
        mediaType: "tv",
        featureEpisodeCount: featureEpisodes.length,
        featureEpisodes,
      },
      [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "douban",
          nonLinear: true,
        },
      ],
    )?.code ?? null;
  const indexed = (episodes: readonly Episode[]) =>
    episodes.map((ep, i) => ({ ...ep, index: i + 1 }));

  const names = ["危机重重", "大战前夕", "铁马冰河", "黄沙百战", "金瓯无缺", "天风海雨"];
  const halves = (
    label: (name: string, half: string, episode: number, position: number) => string,
  ) =>
    indexed(
      names.flatMap((name, i) =>
        ["上", "下"].map((half, h) => ({
          title: label(name, half, i + 1, i * 2 + h + 1),
          durationSeconds: 1600,
          airDate: `2025-08-${String(4 + i * 3).padStart(2, "0")}`,
        })),
      ),
    );
  const mgtv = halves((name, half, episode) => `第${episode}集：${name}（${half}）`);
  const youku = halves((name, half) => `${name} ${half}`);
  const tencent = indexed([
    ...halves((name, half, _, position) => `第${position}集：${name}（${half}）`),
    { title: "左宗棠人物志", durationSeconds: 90, airDate: "2025-08-22" },
    { title: "刘锦棠人物志", durationSeconds: 75, airDate: "2025-08-22" },
  ]);

  test.each([
    ["mgtv", mgtv],
    ["tencent", tencent],
    ["youku", youku],
  ])("左宗棠收复新疆 on %s, each episode in halves, reaches the finale", (_, episodes) => {
    expect(coverage(6, 2025, episodes)).toBeNull();
  });

  test("halves stopping at the last episode's 上 are not the whole season", () => {
    for (const episodes of [mgtv, tencent, youku]) {
      const cut = episodes.filter((ep) => !/天风海雨\s*（?下/u.test(ep.title!));
      expect(cut).toHaveLength(episodes.length - 1);
      expect(coverage(6, 2025, indexed(cut))).toBe("season_finale_unverified");
    }
  });

  test("a missing half before the last is not the whole season", () => {
    const gap = mgtv.filter((ep) => ep.title !== "第3集：铁马冰河（下）");
    expect(coverage(6, 2025, indexed(gap))).toBe("season_finale_unverified");
    const lone = mgtv.filter((ep) => ep.title !== "第3集：铁马冰河（上）");
    expect(coverage(6, 2025, indexed(lone))).toBe("season_finale_unverified");
  });

  test("more episodes than the count, split or not, are not this season", () => {
    const seventh = { durationSeconds: 1600, airDate: "2025-08-24" };
    const more = indexed([
      ...mgtv,
      { ...seventh, title: "第7集：西域长歌（上）" },
      { ...seventh, title: "第7集：西域长歌（下）" },
    ]);
    expect(coverage(6, 2025, more)).toBe("season_finale_unverified");
    const unsplit = indexed([...mgtv, { ...seventh, title: "第7集：西域长歌" }]);
    expect(coverage(6, 2025, unsplit)).toBe("season_finale_unverified");
    const unknownLength = indexed([...mgtv, { title: "西域长歌" }]);
    expect(coverage(6, 2025, unknownLength)).toBe("season_finale_unverified");
  });

  test("a count neither the episodes nor their halves is not this season", () => {
    for (const count of [5, 7, 11, 13]) {
      expect(coverage(count, 2025, mgtv)).toBe("season_finale_unverified");
    }
    // Douban counting the halves: 12 for 6 episodes × 上/下.
    expect(coverage(12, 2025, mgtv)).toBeNull();
  });

  test("another year's season split the same way is not this one", () => {
    expect(coverage(6, 2024, mgtv)).toBe("season_finale_unverified");
  });

  test("a 纯享版 or 加更 collection of halves never reaches the finale", () => {
    expect(coverage(6, 2025, mgtv, "左宗棠收复新疆 纯享版")).toBe("season_finale_unverified");
    const extras = indexed(mgtv.map((ep) => ({ ...ep, title: `加更：${ep.title}` })));
    expect(coverage(6, 2025, extras)).toBe("season_finale_unverified");
  });

  const cases = [
    "夜半酒店Ⅰ",
    "夜半酒店Ⅱ",
    "恐怖童谣",
    "宇宙最强综艺",
    "破冰",
    "幽灵剧场",
    "人类观察",
    "黑白天使",
    "致命游戏",
    "恐怖病栋",
    "芒城风云I",
    "芒城风云II",
  ];
  const detective = (caseCount = 12, last = ["上", "下"]): CollectionInfo["featureEpisodes"] =>
    indexed([
      { title: "超前彩蛋", airDate: "2020-12-17" },
      ...cases.slice(0, caseCount).flatMap((name, i) =>
        (i === caseCount - 1 ? last : ["上", "下"]).map((half) => ({
          title: `${String(i + 1).padStart(2, "0")}案：${name}（${half}）`,
          airDate: i === 0 ? "2020-12-24" : `2021-0${1 + Math.floor(i / 5)}-0${1 + (i % 5)}`,
        })),
      ),
      { title: "特别企划：侦探团聚会", airDate: "2021-03-12" },
      { title: "收官大会", airDate: "2021-03-18" },
    ]);

  test("明星大侦探 第六季, 12 cases × 上/下 counted 24 on Douban, reaches the finale", () => {
    expect(coverage(24, 2020, detective())).toBeNull();
    expect(coverage(12, 2020, detective())).toBeNull();
  });

  test("cases counted by halves still need the last case's 下, the count and the year", () => {
    expect(coverage(24, 2020, detective(12, ["上"]))).toBe("season_finale_unverified");
    expect(coverage(22, 2020, detective())).toBe("season_finale_unverified");
    expect(coverage(26, 2020, detective())).toBe("season_finale_unverified");
    expect(coverage(24, 2020, detective(11))).toBe("season_finale_unverified");
    expect(coverage(24, 2019, detective())).toBe("season_finale_unverified");
    expect(coverage(24, 2020, detective(), "明星大侦探 第六季 纯享版")).toBe(
      "season_finale_unverified",
    );
  });

  test("11 cases and a 收官晚宴 in three parts are not a season of 12 (大侦探 第七季)", () => {
    const seventh = indexed([
      ...detective(11).filter((ep) => /案/u.test(ep.title!)),
      ...["上", "中", "下"].map((half) => ({
        title: `收官晚宴（${half}）`,
        airDate: "2021-03-18",
      })),
    ]);
    expect(coverage(12, 2020, seventh)).toBe("season_finale_unverified");
    expect(coverage(24, 2020, seventh)).toBe("season_finale_unverified");
  });

  test("a case split 上/中/下 is not two halves", () => {
    const thirds = detective(12, ["上", "中", "下"]);
    expect(coverage(12, 2020, thirds)).toBeNull();
    expect(coverage(24, 2020, thirds)).toBe("season_finale_unverified");
  });

  // #330: Mango TV 559304 森林进化论 (Douban 36406437, 12 集) as the platform lists it: some rounds
  // in halves, the others whole, then 森林收官茶话会. 11 rounds and the finale make 12.
  const forest = indexed(
    (
      [
        ["森林之战 第一场（上）", 3831, "2023-07-14"],
        ["森林之战 第一场（下）", 4115, "2023-07-14"],
        ["猫鼠大战 第一场", 7814, "2023-07-24"],
        ["领地之争 第一场", 7735, "2023-08-01"],
        ["决战农场 第一场", 5287, "2023-08-07"],
        ["森林之战 第二场", 8019, "2023-08-14"],
        ["猫鼠游戏 第二场", 7816, "2023-08-21"],
        ["领地之争 第二场", 7280, "2023-08-28"],
        ["森林之战 第三场", 8959, "2023-09-05"],
        ["决战农场 第二场", 5346, "2023-09-11"],
        ["森林之战 第四场（上）", 4933, "2023-09-18"],
        ["森林之战 第四场（下）", 6775, "2023-09-18"],
        ["森林之战 第五场（上）", 5375, "2023-09-26"],
        ["森林之战 第五场（下）", 6400, "2023-09-26"],
        ["森林收官茶话会", 5813, "2023-10-01"],
      ] as const
    ).map(([longTitle, durationSeconds, airDate], i) => ({
      title: String(i + 1),
      longTitle,
      durationSeconds,
      airDate,
    })),
  );

  test("森林进化论, whole rounds among split ones, reaches the finale (#330)", () => {
    expect(coverage(12, 2023, forest, "森林进化论")).toBeNull();
  });

  test("whole rounds still need every installment, the count, the year and a broadcast cut", () => {
    // Stopping after the eighth round, with no 收官 entry.
    expect(coverage(12, 2023, indexed(forest.slice(0, 9)), "森林进化论")).toBe(
      "season_finale_unverified",
    );
    // Cut inside the last split round.
    expect(coverage(12, 2023, indexed(forest.slice(0, 13)), "森林进化论")).toBe(
      "season_finale_unverified",
    );
    for (const count of [11, 13, 24]) {
      expect(coverage(count, 2023, forest, "森林进化论")).toBe("season_finale_unverified");
    }
    expect(coverage(12, 2024, forest, "森林进化论")).toBe("season_finale_unverified");
    expect(coverage(12, 2023, forest, "森林进化论 纯享版")).toBe("season_finale_unverified");
    const extras = indexed(forest.map((ep) => ({ ...ep, longTitle: `加更：${ep.longTitle}` })));
    expect(coverage(12, 2023, extras, "森林进化论")).toBe("season_finale_unverified");
  });

  test("a whole entry is no installment when its length is unknown or under a half, or inside one", () => {
    const at = (index: number, change: Partial<(typeof forest)[number]>) =>
      indexed(forest.map((ep) => (ep.index === index ? { ...ep, ...change } : ep)));
    expect(coverage(12, 2023, at(3, { durationSeconds: undefined }), "森林进化论")).toBe(
      "season_finale_unverified",
    );
    expect(coverage(12, 2023, at(3, { durationSeconds: 3000 }), "森林进化论")).toBe(
      "season_finale_unverified",
    );
    // A whole entry between an 上 and its 下.
    const inside = indexed([forest[0]!, forest[2]!, forest[1]!, ...forest.slice(3)]);
    expect(coverage(12, 2023, inside, "森林进化论")).toBe("season_finale_unverified");
  });
});

// #269: media counted in Douban's numbering that later confirmed a TMDB ID. The review sees the
// TMDB season, while the whole-season segment is counted in Douban's. The six collections and
// TMDB seasons are the issue's samples as the platforms and TMDB list them.
describe("season coverage of a Douban-counted whole season on a TMDB catalog (#269)", () => {
  type Sample = (typeof doubanBaselineTmdbSeasons)[keyof typeof doubanBaselineTmdbSeasons];
  const samples = Object.entries(doubanBaselineTmdbSeasons);
  const infoOf = (key: string, sample: Sample, keep = (_index: number) => true) => {
    const [namespace, canonicalId] = key.split(":") as ["tencent" | "iqiyi" | "mgtv", string];
    const episodes = sample.episodes
      .map(([title, longTitle, airDate]) => ({ title, longTitle, airDate }))
      .filter((_, i) => keep(i + 1))
      .map((ep, i) => ({ index: i + 1, ...ep }));
    return {
      namespace,
      canonicalId,
      title: sample.title,
      year: sample.year,
      mediaType: "tv",
      featureEpisodeCount: episodes.length,
      featureEpisodes: episodes,
    } satisfies CollectionInfo;
  };
  const wholeSeason = (season: number, baseline: "douban" | "tmdb" = "douban"): SegmentInput[] => [
    { season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, baseline, nonLinear: true },
  ];
  const coverage = (
    sample: Pick<Sample, "tmdb" | "season" | "airYear" | "catalogEpisodes" | "title">,
    info: CollectionInfo,
    segments = wholeSeason(sample.season),
    { reviewed = true } = {},
  ) =>
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: sample.tmdb.slice("tmdb:".length),
        title: sample.title,
        year: sample.airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [
          {
            season: sample.season,
            episodeCount: sample.catalogEpisodes.length,
            airYear: sample.airYear,
          },
        ],
        seasonEpisodes: {
          [sample.season]: sample.catalogEpisodes.map(([episode, title, airDate]) => ({
            episode: episode as number,
            title: title as string,
            airDate: airDate as string,
          })),
        },
        ...(reviewed ? { reviewedSeasons: [sample.season] } : {}),
      },
      info,
      segments,
    )?.code ?? null;

  test.each(samples)("%s reaches the TMDB season's finale", (key, sample) => {
    const info = infoOf(key, sample);
    expect(coverage(sample, info)).toBeNull();
    // Nothing else in the review's approval check stands in the way.
    const seasons = [
      {
        season: sample.season,
        episodeCount: sample.catalogEpisodes.length,
        airYear: sample.airYear,
      },
    ];
    expect(
      positionMisfit(
        wholeSeason(sample.season).map((s) => ({
          ...s,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          nonLinear: true,
          needsReview: false,
        })),
        info,
        seasons,
      ),
    ).toBeNull();
  });

  test.each(samples)("%s counted in TMDB's numbering reaches it as before", (key, sample) => {
    expect(coverage(sample, infoOf(key, sample), wholeSeason(sample.season, "tmdb"))).toBeNull();
  });

  // TMDB's titles name the installments (第10期下) or the finale (收官篇) for four of them; 你好，种地少年
  // S2 titles its episodes 第一回 …, and 欢乐喜剧人 S1 ends on a 特辑 the platform files as 第13期.
  // Those two are verified from the installments against TMDB's count, which only the review does.
  test.each(samples)(
    "%s before review needs the episode list to name its finale",
    (key, sample) => {
      const byInstallments = ["iqiyi:6378522008829701", "iqiyi:202670901"].includes(key);
      expect(coverage(sample, infoOf(key, sample), undefined, { reviewed: false })).toBe(
        byInstallments ? "season_finale_unverified" : null,
      );
    },
  );

  test.each(samples)(
    "%s stopping partway through the season is not the whole season",
    (key, sample) => {
      const half = Math.ceil(sample.episodes.length / 2);
      expect(
        coverage(
          sample,
          infoOf(key, sample, (index) => index <= half),
        ),
      ).toBe("season_finale_unverified");
    },
  );

  test.each(samples)("%s without its last entry is not the whole season", (key, sample) => {
    const info = infoOf(key, sample, (index) => index < sample.episodes.length);
    expect(coverage(sample, info)).toBe("season_finale_unverified");
  });

  const earth = doubanBaselineTmdbSeasons["tencent:mzc002005etgzma"];
  const earthInfo = infoOf("tencent:mzc002005etgzma", earth);
  const singer = doubanBaselineTmdbSeasons["tencent:mzc00200gbbpsuk"];

  test("a collection of another season with the same installments is not this season", () => {
    // 魔力歌先生 (2026-03) and 地球超新鲜 S2 (2026-06) both run 第1–10期上/下.
    expect(coverage(singer, earthInfo)).toBe("season_finale_unverified");
    // The same season's list a year off: another season of the same show.
    const lastYear = {
      ...earthInfo,
      featureEpisodes: earthInfo.featureEpisodes.map((ep) => ({
        ...ep,
        airDate: ep.airDate.replace(/^2026/, "2025"),
      })),
    };
    expect(coverage(earth, lastYear)).toBe("season_finale_unverified");
  });

  test("a collection of trailers and extras never reaches the finale", () => {
    const extras = (label: string) => ({
      ...earthInfo,
      featureEpisodes: earthInfo.featureEpisodes.map((ep) => ({
        ...ep,
        title: `${label}：${ep.title}`,
        longTitle: `${label}：${ep.longTitle}`,
      })),
    });
    expect(coverage(earth, extras("预告"))).toBe("season_finale_unverified");
    expect(coverage(earth, extras("花絮"))).toBe("season_finale_unverified");
    expect(coverage(earth, { ...earthInfo, title: "地球超新鲜 第2季 纯享版" })).toBe(
      "season_finale_unverified",
    );
  });

  test("a Douban-counted range with an explicit end is still not checked against TMDB's count", () => {
    const bounded: SegmentInput[] = [
      {
        season: earth.season,
        episodeStart: 1,
        episodeEnd: 20,
        targetEpisodeStart: 1,
        baseline: "douban",
        nonLinear: true,
      },
    ];
    expect(coverage(earth, earthInfo, bounded)).toBe("season_finale_unverified");
  });

  test("an episode list naming a later final installment is not overruled by the count", () => {
    // TMDB lists 10 episodes, the last one 第12期; the collection holds 第1–10期 only.
    const dates = Array.from({ length: 10 }, (_, i) =>
      new Date(Date.UTC(2026, 5, 27 + i * 7)).toISOString().slice(0, 10),
    );
    const sample = {
      tmdb: "tmdb:tv:1",
      season: 1,
      airYear: 2026,
      title: "某综艺",
      catalogEpisodes: dates.map((airDate, i) => [i + 1, `第${i === 9 ? 12 : i + 1}期`, airDate]),
    };
    const info: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "mzc1",
      title: "某综艺",
      year: 2026,
      mediaType: "tv",
      featureEpisodeCount: 10,
      featureEpisodes: dates.map((airDate, i) => ({
        index: i + 1,
        title: `第${i + 1}期`,
        longTitle: `第${i + 1}期：节目`,
        airDate,
      })),
    };
    for (const baseline of ["douban", "tmdb"] as const) {
      for (const reviewed of [false, true]) {
        expect(coverage(sample, info, wholeSeason(1, baseline), { reviewed })).toBe(
          "season_finale_unverified",
        );
      }
    }
  });

  test("only a whole episode list can leave the finale to the count", () => {
    // TMDB lists 100 episodes: the first 80 name no installment, the last one 第102期. The review
    // fetched only the first window of 80; the collection holds 第1–100期.
    const dates = Array.from({ length: 100 }, (_, i) =>
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    );
    const listed = dates.map((airDate, i) => [
      i + 1,
      i === 99 ? "第102期" : i < 80 ? `节目片段 ${"一二三四五六七八九十"[i % 10]}` : `第${i + 1}期`,
      airDate,
    ]);
    const sample = { tmdb: "tmdb:tv:1", season: 1, airYear: 2026, title: "某综艺" };
    const info: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "mzc1",
      title: "某综艺",
      year: 2026,
      mediaType: "tv",
      featureEpisodeCount: 100,
      featureEpisodes: dates.map((airDate, i) => ({
        index: i + 1,
        title: `第${i + 1}期`,
        longTitle: `第${i + 1}期：节目`,
        airDate,
      })),
    };
    // coverage() takes the season's count from the episodes it is given; pin it at 100.
    const check = (catalogEpisodes: typeof listed) =>
      seasonCoverageConflict(
        {
          namespace: "tmdb",
          canonicalId: "tv:1",
          title: sample.title,
          year: 2026,
          mediaType: "tv",
          externalIds: {},
          seasons: [{ season: 1, episodeCount: 100, airYear: 2026 }],
          seasonEpisodes: {
            1: catalogEpisodes.map(([episode, title, airDate]) => ({
              episode: episode as number,
              title: title as string,
              airDate: airDate as string,
            })),
          },
          reviewedSeasons: [1],
        },
        info,
        wholeSeason(1),
      )?.code ?? null;
    expect(check(listed)).toBe("season_finale_unverified");
    expect(check(listed.slice(0, 80))).toBe("season_finale_unverified");
    // The same whole list ending on an unnamed broadcast leaves the finale to the count.
    const unnamed = listed.map(([episode, title, airDate]) => [
      episode,
      episode === 100 ? "总决赛之夜" : title,
      airDate,
    ]);
    expect(check(unnamed)).toBeNull();
    expect(check(unnamed.slice(0, 80))).toBe("season_finale_unverified");
  });

  test("an episode added after the count was taken is not left to the count", () => {
    // The snapshot counts 10; the live list the review fetched has 11, none naming an
    // installment. The collection holds 第1–10期, which no longer ends the season.
    const dates = Array.from({ length: 11 }, (_, i) =>
      new Date(Date.UTC(2026, 5, 27 + i * 7)).toISOString().slice(0, 10),
    );
    const info: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "mzc1",
      title: "某综艺",
      year: 2026,
      mediaType: "tv",
      featureEpisodeCount: 10,
      featureEpisodes: dates.slice(0, 10).map((airDate, i) => ({
        index: i + 1,
        title: `第${i + 1}期`,
        longTitle: `第${i + 1}期：节目`,
        airDate,
      })),
    };
    const check = (listed: number) =>
      seasonCoverageConflict(
        {
          namespace: "tmdb",
          canonicalId: "tv:1",
          title: "某综艺",
          year: 2026,
          mediaType: "tv",
          externalIds: {},
          seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
          seasonEpisodes: {
            1: dates
              .slice(0, listed)
              .map((airDate, i) => ({ episode: i + 1, title: `旅程 ${i + 1} 站`, airDate })),
          },
          reviewedSeasons: [1],
        },
        info,
        wholeSeason(1),
      )?.code ?? null;
    expect(check(10)).toBeNull();
    expect(check(11)).toBe("season_finale_unverified");
  });

  test("a season of the same year and count airing months apart is not left to the count", () => {
    // TMDB lists 10 episodes naming no installment, aired 2026-01..03; the collection's 第1–10期
    // aired 2026-07..09, another season of the same show (#277).
    const weekly = (month: number, day: number) =>
      Array.from({ length: 10 }, (_, i) =>
        new Date(Date.UTC(2026, month, day + i * 7)).toISOString().slice(0, 10),
      );
    const info: CollectionInfo = {
      namespace: "tencent",
      canonicalId: "mzc1",
      title: "某综艺",
      year: 2026,
      mediaType: "tv",
      featureEpisodeCount: 10,
      featureEpisodes: weekly(6, 4).map((airDate, i) => ({
        index: i + 1,
        title: `第${i + 1}期`,
        longTitle: `第${i + 1}期：节目`,
        airDate,
      })),
    };
    const check = (airDates: readonly (string | null)[], baseline: "douban" | "tmdb") =>
      seasonCoverageConflict(
        {
          namespace: "tmdb",
          canonicalId: "tv:1",
          title: "某综艺",
          year: 2026,
          mediaType: "tv",
          externalIds: {},
          seasons: [{ season: 1, episodeCount: 10, airYear: 2026 }],
          seasonEpisodes: {
            1: airDates.map((airDate, i) => ({
              episode: i + 1,
              title: `旅程 ${i + 1} 站`,
              airDate,
            })),
          },
          reviewedSeasons: [1],
        },
        info,
        wholeSeason(1, baseline),
      )?.code ?? null;
    for (const baseline of ["douban", "tmdb"] as const) {
      expect(check(weekly(0, 3), baseline)).toBe("season_finale_unverified");
      // The same list aired with the collection, or undated, still leaves the finale to the count.
      expect(check(weekly(6, 4), baseline)).toBeNull();
      expect(
        check(
          Array.from({ length: 10 }, () => null),
          baseline,
        ),
      ).toBeNull();
    }
  });
});

// #315: iQIYI splits an installment into numbered parts, 第N期(一)(二)(三) or 第N期上(一)(二), finer
// than TMDB's 第N期 or 第N期上 / 下. The four collections and TMDB seasons are the issue's samples as
// iQIYI and TMDB list them; each covers its season through the finale.
describe("season coverage of installments split into numbered parts (#315)", () => {
  type Sample = (typeof splitPartTmdbSeasons)[keyof typeof splitPartTmdbSeasons];
  const samples = Object.entries(splitPartTmdbSeasons);
  const infoOf = (key: string, sample: Sample, keep = (_title: string) => true): CollectionInfo => {
    const episodes = sample.episodes
      .filter(([title]) => keep(title))
      .map(([title, longTitle, airDate], i) => ({ index: i + 1, title, longTitle, airDate }));
    return {
      namespace: "iqiyi",
      canonicalId: key.slice("iqiyi:".length),
      title: sample.title,
      year: sample.year,
      mediaType: "tv",
      featureEpisodeCount: episodes.length,
      featureEpisodes: episodes,
    };
  };
  const segmentsOf = (
    sample: Sample,
    baseline: "douban" | "tmdb",
    end: number | null = null,
  ): SegmentInput[] => [
    {
      season: sample.season,
      episodeStart: 1,
      episodeEnd: end,
      targetEpisodeStart: 1,
      baseline,
      nonLinear: true,
    },
  ];
  const coverage = (
    sample: Sample,
    info: CollectionInfo,
    segments: SegmentInput[],
    { reviewed = true } = {},
  ) =>
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: sample.tmdb.slice("tmdb:".length),
        title: sample.media,
        year: sample.airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [
          {
            season: sample.season,
            episodeCount: sample.catalogEpisodes.length,
            airYear: sample.airYear,
          },
        ],
        seasonEpisodes: {
          [sample.season]: sample.catalogEpisodes.map(([episode, title, airDate]) => ({
            episode: episode as number,
            title: title as string,
            airDate: airDate as string,
          })),
        },
        ...(reviewed ? { reviewedSeasons: [sample.season] } : {}),
      },
      info,
      segments,
    )?.code ?? null;
  const installment = (title: string) => Number(title.match(/^第(\d+)期/u)?.[1]);
  const lastOf = (sample: Sample) => Math.max(...sample.episodes.map(([t]) => installment(t)));

  test.each(samples)("%s whole season reaches the TMDB finale", (key, sample) => {
    const info = infoOf(key, sample);
    for (const baseline of ["douban", "tmdb"] as const) {
      expect(coverage(sample, info, segmentsOf(sample, baseline))).toBeNull();
    }
    // The review's correction may also name the season's end in TMDB's own numbering.
    expect(
      coverage(sample, info, segmentsOf(sample, "tmdb", sample.catalogEpisodes.length)),
    ).toBeNull();
  });

  // 你好，种地少年 S1's TMDB titles (第一回 …) name no installment: only the count, which the review
  // checks, says where the season ends. The others name their final installment.
  test.each(samples)("%s before review needs the list to name its finale", (key, sample) => {
    const byInstallments = key === "iqiyi:3582171863747401";
    expect(
      coverage(sample, infoOf(key, sample), segmentsOf(sample, "douban"), { reviewed: false }),
    ).toBe(byInstallments ? "season_finale_unverified" : null);
  });

  test.each(samples)("%s missing an installment is not the whole season", (key, sample) => {
    const info = infoOf(key, sample, (title) => installment(title) !== 7);
    expect(coverage(sample, info, segmentsOf(sample, "douban"))).toBe("season_finale_unverified");
  });

  test.each(samples)(
    "%s stopping before the last installment is not the whole season",
    (key, sample) => {
      const last = lastOf(sample);
      const info = infoOf(key, sample, (title) => installment(title) !== last);
      expect(coverage(sample, info, segmentsOf(sample, "douban"))).toBe("season_finale_unverified");
    },
  );

  test.each(samples)(
    "%s with only part (一) of the last installment is not the whole season",
    (key, sample) => {
      const last = lastOf(sample);
      const first = sample.episodes.find(([title]) => installment(title) === last)![0];
      expect(first).toMatch(/[(（]一[)）]$/u);
      const info = infoOf(key, sample, (title) => installment(title) !== last || title === first);
      for (const baseline of ["douban", "tmdb"] as const) {
        expect(coverage(sample, info, segmentsOf(sample, baseline))).toBe(
          "season_finale_unverified",
        );
      }
    },
  );

  test.each(samples)("%s premiering in another year is not this season", (key, sample) => {
    const info = infoOf(key, sample);
    const shifted = {
      ...info,
      featureEpisodes: info.featureEpisodes.map((ep) => ({
        ...ep,
        airDate: ep.airDate?.replace(/^\d{4}/u, (year) => String(Number(year) - 1)),
      })),
    };
    expect(coverage(sample, shifted, segmentsOf(sample, "douban"))).toBe(
      "season_finale_unverified",
    );
  });

  test("a final installment with a part missing or still to come is not covered", () => {
    const band = splitPartTmdbSeasons["iqiyi:239388601"];
    // 第12期(一)(三): part (二) is missing.
    const skipped = infoOf("iqiyi:239388601", band, (title) => title !== "第12期(二)");
    expect(coverage(band, skipped, segmentsOf(band, "tmdb"))).toBe("season_finale_unverified");
    // 第12期(一)(二) where earlier installments ran to (三): (三) may not be up yet.
    const cut = infoOf("iqiyi:239388601", band, (title) => title !== "第12期(三)");
    expect(coverage(band, cut, segmentsOf(band, "tmdb"))).toBe("season_finale_unverified");
  });

  test("numbered parts the catalog lists itself must each be covered", () => {
    // The catalog lists 第2期(三); the platform's unbroken (一)(二) does not stand in for it.
    const listed = ["第1期(一)", "第1期(二)", "第2期(一)", "第2期(二)", "第2期(三)"];
    const check = (platform: readonly string[]) =>
      seasonCoverageConflict(
        {
          namespace: "tmdb",
          canonicalId: "tv:1",
          title: "某综艺",
          year: 2026,
          mediaType: "tv",
          externalIds: {},
          seasons: [{ season: 1, episodeCount: listed.length, airYear: 2026 }],
          seasonEpisodes: {
            1: listed.map((title, i) => ({ episode: i + 1, title, airDate: "2026-07-04" })),
          },
          reviewedSeasons: [1],
        },
        {
          namespace: "iqiyi",
          canonicalId: "1",
          title: "某综艺",
          year: 2026,
          mediaType: "tv",
          featureEpisodeCount: platform.length,
          featureEpisodes: platform.map((title, i) => ({
            index: i + 1,
            title,
            airDate: "2026-07-04",
          })),
        },
        [
          {
            season: 1,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
      )?.code ?? null;
    expect(check(listed.slice(0, 4))).toBe("season_finale_unverified");
    expect(check(listed)).toBeNull();
  });
});

// #345: TMDB lists 王牌对王牌 S7 with 27 episodes, but only 1..12 aired (2022-02-25 .. 05-14); 13..27
// are placeholders (第 N 集, no date). iQIYI's collection splits each of 第1期..第12期 into (一)(二).
// The season and collection are a6a247b3's, as TMDB and iQIYI list them.
describe("season coverage past TMDB's trailing placeholder episodes (#345)", () => {
  const sample = placeholderTailTmdbSeason["iqiyi:4722049533329101"];
  type CatalogRow = [number, string | null, string | null];
  const sampleCatalog = sample.catalogEpisodes as CatalogRow[];
  const shiftYear = (date: string | null, years: number) =>
    date?.replace(/^\d{4}/u, (year) => String(Number(year) + years)) ?? null;
  const infoOf = ({
    keep = (_label: string): boolean => true,
    title = sample.title,
    years = 0,
  } = {}): CollectionInfo => {
    const episodes = sample.episodes
      .filter(([label]) => keep(label!))
      .map(([label, longTitle, airDate], i) => ({
        index: i + 1,
        title: label!,
        longTitle: longTitle!,
        airDate: shiftYear(airDate!, years)!,
      }));
    return {
      namespace: "iqiyi",
      canonicalId: "4722049533329101",
      title,
      year: sample.year + years,
      mediaType: "tv",
      featureEpisodeCount: episodes.length,
      featureEpisodes: episodes,
    };
  };
  const wholeSeason = (episodeEnd: number | null = null): SegmentInput[] => [
    {
      season: sample.season,
      episodeStart: 1,
      episodeEnd,
      targetEpisodeStart: 1,
      baseline: "tmdb",
      nonLinear: true,
    },
  ];
  const coverage = (
    info: CollectionInfo,
    segments: SegmentInput[],
    {
      checkedAt = "2026-12-02T06:10:00Z" as string | null,
      laterSeasons = [{ season: 8, airYear: 2023, episodeCount: 41 }],
      catalogEpisodes = sampleCatalog,
    } = {},
  ) =>
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: sample.tmdb.slice("tmdb:".length),
        title: sample.media,
        year: 2016,
        mediaType: "tv",
        externalIds: {},
        seasons: [
          { season: sample.season, episodeCount: catalogEpisodes.length, airYear: sample.airYear },
          ...laterSeasons,
        ],
        seasonEpisodes: {
          [sample.season]: catalogEpisodes.map(([episode, title, airDate]) => ({
            episode,
            title,
            airDate,
          })),
        },
        reviewedSeasons: [sample.season],
        ...(checkedAt ? { checkedAt } : {}),
      },
      info,
      segments,
    )?.code ?? null;
  const period = (label: string) => Number(label.match(/^第(\d+)期/u)?.[1]);

  test("the whole season reaches its last broadcast, not the placeholders after it", () => {
    expect(sampleCatalog).toHaveLength(27);
    expect(sampleCatalog[12]).toEqual([13, "第 13 集", null]);
    expect(coverage(infoOf(), wholeSeason())).toBeNull();
    expect(coverage(infoOf(), wholeSeason(27))).toBeNull();
  });

  test("a season finished less than a year ago counts once the next season has premiered", () => {
    // Checked 2023-03: S7's finale is ten months old, and S8 premiered in 2022 (an earlier year).
    const checkedAt = "2023-03-01T00:00:00Z";
    const next2022 = [{ season: 8, airYear: 2022, episodeCount: 41 }];
    expect(coverage(infoOf(), wholeSeason(), { checkedAt, laterSeasons: next2022 })).toBeNull();
    // S8 listed for this year may not have premiered yet: the placeholders may still be to come.
    expect(coverage(infoOf(), wholeSeason(), { checkedAt })).toBe("season_finale_unverified");
  });

  test("without knowing when it was checked, the placeholders count", () => {
    expect(coverage(infoOf(), wholeSeason(), { checkedAt: null })).toBe("season_finale_unverified");
  });

  test("a collection missing a dated installment before the placeholders is not the season", () => {
    // Through 第11期 only.
    const info = infoOf({ keep: (label) => period(label) <= 11 });
    expect(coverage(info, wholeSeason())).toBe("season_finale_unverified");
    // 第12期 with only part (一).
    const cut = infoOf({ keep: (label) => label !== "第12期(二)" });
    expect(coverage(cut, wholeSeason())).toBe("season_finale_unverified");
  });

  test("a season still airing keeps its placeholders as episodes to come", () => {
    // Checked a week after 第12期 with no later season: 13..27 may still air.
    expect(
      coverage(infoOf(), wholeSeason(), { checkedAt: "2022-05-21T00:00:00Z", laterSeasons: [] }),
    ).toBe("season_finale_unverified");
  });

  test("an undated episode with a name of its own is not a placeholder", () => {
    const catalogEpisodes = sampleCatalog.map(([episode, title, airDate]): CatalogRow =>
      episode === 27 ? [episode, "年度收官特辑", airDate] : [episode, title, airDate],
    );
    expect(coverage(infoOf(), wholeSeason(), { catalogEpisodes })).toBe("season_finale_unverified");
  });

  test("another season's collection or an extra cut is not this season", () => {
    // The same twelve installments premiering a year earlier: another season.
    expect(coverage(infoOf({ years: -1 }), wholeSeason())).toBe("season_finale_unverified");
    expect(coverage(infoOf({ title: "王牌对王牌第7季 纯享版" }), wholeSeason())).toBe(
      "season_finale_unverified",
    );
  });
});

// #383: PAW Patrol (tmdb:tv:57532) and Puppy Dog Pals (tmdb:tv:72089) count each 11–12 minute story
// as an episode; iQIYI, Bilibili and Youku list the 22-minute broadcast of two stories. Titles,
// counts and lengths are the reviewed tickets' (dd60d384, f54e44da, 09e7fd23, d6762695); the
// middle stories' names, which double-length specials fill one entry alone, and the air dates TMDB
// lists for S4 are made up in the same shape.
describe("season coverage of two catalog stories per platform entry (#383)", () => {
  type Story = { title: string; runtime: number };
  const wholeSeason = (season: number): SegmentInput[] => [
    {
      season,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "tmdb",
      nonLinear: true,
    },
  ];
  /** Catalog episodes from stories, a broadcast slot of two (or one double-length) a week. */
  const slots = (stories: readonly Story[]) => {
    const result: number[][] = [];
    for (let i = 0; i < stories.length; i++) {
      const alone = (j: number) => j >= stories.length || stories[j]!.runtime > 15;
      if (alone(i) || alone(i + 1)) result.push([i]);
      else result.push([i, ++i]);
    }
    return result;
  };
  const seasonOf = (stories: readonly Story[], premiere: string, { runtimes = true } = {}) =>
    slots(stories).flatMap((slot, k) =>
      slot.map((i) => ({
        episode: i + 1,
        title: stories[i]!.title,
        airDate: new Date(Date.parse(premiere) + k * 7 * 86_400_000).toISOString().slice(0, 10),
        ...(runtimes ? { runtimeMinutes: stories[i]!.runtime } : {}),
      })),
    );
  const coverage = (
    tmdbId: string,
    season: number,
    airYear: number,
    episodes: SeasonEpisode[],
    info: CollectionInfo,
  ) =>
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: `tv:${tmdbId}`,
        title: "汪汪队立大功",
        year: 2013,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season, episodeCount: episodes.length, airYear }],
        seasonEpisodes: { [season]: episodes },
        reviewedSeasons: [season],
      },
      info,
      wholeSeason(season),
    )?.code ?? null;
  const collectionOf = (
    namespace: CollectionInfo["namespace"],
    canonicalId: string,
    title: string,
    labels: readonly string[],
    durationSeconds: number,
  ): CollectionInfo => ({
    namespace,
    canonicalId,
    title,
    year: 2018,
    mediaType: "tv",
    featureEpisodeCount: labels.length,
    featureEpisodes: labels.map((label, i) => ({
      index: i + 1,
      title: label,
      durationSeconds,
      airDate: "2018-06-01",
    })),
  });

  // PAW Patrol S4: 45 episodes of 12 minutes, seven of them double-length specials (E41 Sea Patrol:
  // Pups Save Puplantis among them); E42–E45 close it.
  const specials = new Set([3, 6, 9, 12, 15, 18, 41]);
  const named: Record<number, string> = {
    41: "海洋巡逻队：狗狗拯救海底城堡",
    42: "狗狗拯救法兰索瓦企鹅",
    43: "丹尼的河马得救了",
    44: "狗狗拯救韩丁那宝宝",
    45: "失踪的皮纳塔",
  };
  const s4Stories: Story[] = Array.from({ length: 45 }, (_, i) => ({
    title: named[i + 1] ?? `狗狗出动救援任务${i + 1}`,
    runtime: specials.has(i + 1) ? 24 : 12,
  }));
  const s4 = seasonOf(s4Stories, "2017-01-06");
  const s4Slots = slots(s4Stories);
  // iQIYI 218014601: 26 entries of 22:12 named after their first story, 韩丁纳 for TMDB's 韩丁那,
  // the Sea Patrol special last.
  const iqiyiLabels = [
    ...s4Slots.filter((slot) => slot[0] !== 40).map((slot) => s4Stories[slot[0]!]!.title),
    "海洋巡逻队 海底城堡救援任务",
  ].map((label) => label.replace("韩丁那", "韩丁纳"));
  // Bilibili ss120765: both stories in the label, 「狗狗拯救韩丁纳宝宝/失踪的皮纳塔」.
  const bilibiliLabels = s4Slots.map((slot) =>
    slot.map((i) => s4Stories[i]!.title.replace("韩丁那", "韩丁纳")).join("/"),
  );

  test("PAW Patrol S4 on iQIYI and Bilibili reaches the finale", () => {
    expect(s4Slots).toHaveLength(26);
    expect(iqiyiLabels.slice(-2)).toEqual(["狗狗拯救韩丁纳宝宝", "海洋巡逻队 海底城堡救援任务"]);
    expect(bilibiliLabels[24]).toBe("狗狗拯救法兰索瓦企鹅/丹尼的河马得救了");
    expect(bilibiliLabels[25]).toBe("狗狗拯救韩丁纳宝宝/失踪的皮纳塔");
    const iqiyi = collectionOf("iqiyi", "218014601", "汪汪队立大功 第4季", iqiyiLabels, 1332);
    const bilibili = collectionOf("bilibili", "ss120765", "汪汪队立大功", bilibiliLabels, 1332);
    expect(coverage("57532", 4, 2017, s4, iqiyi)).toBeNull();
    expect(coverage("57532", 4, 2017, s4, bilibili)).toBeNull();
  });

  test.each([
    ["／", "狗狗拯救韩丁纳宝宝／失踪的皮纳塔"],
    ["+", "狗狗拯救韩丁纳宝宝 + 失踪的皮纳塔"],
    ["&", "狗狗拯救韩丁纳宝宝 & 失踪的皮纳塔"],
  ])("a label joining both stories with %s names the finale", (_separator, label) => {
    // 12-minute entries: only the label can say the last one holds the finale.
    const labels = [...bilibiliLabels.slice(0, -1), label];
    expect(
      coverage("57532", 4, 2017, s4, collectionOf("bilibili", "ss1", "汪汪队立大功", labels, 720)),
    ).toBeNull();
  });

  test("PAW Patrol S4 without the closing entry, or of single stories, does not", () => {
    const short = iqiyiLabels.filter((label) => label !== "狗狗拯救韩丁纳宝宝");
    expect(
      coverage("57532", 4, 2017, s4, collectionOf("iqiyi", "1", "汪汪队立大功", short, 1332)),
    ).toBe("season_finale_unverified");
    // Entries one story long: twice the stories would be needed.
    expect(
      coverage("57532", 4, 2017, s4, collectionOf("iqiyi", "1", "汪汪队立大功", iqiyiLabels, 720)),
    ).toBe("season_finale_unverified");
    // The last two stories on different days are no single broadcast.
    const apart = s4.map((ep) => (ep.episode === 45 ? { ...ep, airDate: "2017-12-30" } : ep));
    expect(
      coverage(
        "57532",
        4,
        2017,
        apart,
        collectionOf("iqiyi", "1", "汪汪队立大功", iqiyiLabels, 1332),
      ),
    ).toBe("season_finale_unverified");
  });

  // PAW Patrol S6: 47 episodes, E46 疯狂旅游团 and E47 来去美术馆睡一晚 both aired 2020-03-13; Youku
  // feaea748ea7c4f6d89e2 lists 24 entries of about 22 minutes, the last 「疯狂旅游团」.
  const s6Stories: Story[] = Array.from({ length: 47 }, (_, i) => ({
    title: i === 45 ? "疯狂旅游团" : i === 46 ? "来去美术馆睡一晚" : `狗狗出动第六季任务${i + 1}`,
    runtime: i === 10 ? 24 : 12,
  }));
  const s6 = seasonOf(s6Stories, "2019-08-30").map((ep) =>
    ep.episode >= 46 ? { ...ep, airDate: "2020-03-13" } : ep,
  );
  const youkuLabels = slots(s6Stories).map((slot) => s6Stories[slot[0]!]!.title);

  test("PAW Patrol S6 on Youku reaches the finale, but not without its last entry", () => {
    expect(youkuLabels).toHaveLength(24);
    expect(youkuLabels.at(-1)).toBe("疯狂旅游团");
    const youku = (labels: readonly string[]) =>
      collectionOf("youku", "feaea748ea7c4f6d89e2", "汪汪队立大功 第六季 英文版", labels, 1320);
    expect(coverage("57532", 6, 2019, s6, youku(youkuLabels))).toBeNull();
    // 23 entries for 47 stories, the last a story from before the finale.
    expect(coverage("57532", 6, 2019, s6, youku(youkuLabels.slice(0, -1)))).toBe(
      "season_finale_unverified",
    );
  });

  // Six 12-minute stories, two a week; the closing pair E5–E6 aired the same day.
  const sixStories = (titles: readonly string[]): SeasonEpisode[] =>
    titles.map((title, i) => ({
      episode: i + 1,
      title,
      runtimeMinutes: 12,
      airDate: ["2018-01-05", "2018-01-12", "2018-01-19"][Math.floor(i / 2)]!,
    }));
  const entriesOf = (entries: readonly (readonly [string, number])[]): CollectionInfo => ({
    ...collectionOf("iqiyi", "1", "汪汪队立大功", [], 0),
    featureEpisodeCount: entries.length,
    featureEpisodes: entries.map(([title, durationSeconds], i) => ({
      index: i + 1,
      title,
      durationSeconds,
      airDate: "2018-06-01",
    })),
  });

  test("a closing entry naming the penultimate story must itself run two stories", () => {
    const season = sixStories([
      "狗狗拯救小猫咪",
      "狗狗拯救小火车",
      "狗狗拯救热气球",
      "狗狗拯救大鲸鱼",
      "狗狗拯救韩丁那宝宝",
      "失踪的皮纳塔",
    ]);
    const closingAt = (seconds: number, label = "狗狗拯救韩丁纳宝宝") =>
      coverage(
        "57532",
        4,
        2018,
        season,
        entriesOf([
          ["狗狗拯救小猫咪", 1440],
          ["狗狗拯救热气球", 1440],
          [label, seconds],
        ]),
      );
    // 24 / 24 / 12 minutes: the median passes, but the last entry holds E5 alone.
    expect(closingAt(720)).toBe("season_finale_unverified");
    expect(closingAt(720, "狗狗拯救韩丁那宝宝")).toBe("season_finale_unverified");
    expect(closingAt(1440)).toBeNull();
    // A length the platform does not list falls back to the median and the same-day pair.
    expect(closingAt(0)).toBeNull();
    // An entry naming the finale itself needs no length of its own.
    expect(closingAt(720, "失踪的皮纳塔")).toBeNull();
  });

  test("a double-length penultimate story alone is no closing pair", () => {
    const season = sixStories([
      "狗狗拯救小猫咪",
      "狗狗拯救小火车",
      "狗狗拯救热气球",
      "狗狗拯救大鲸鱼",
      "狗狗拯救韩丁那宝宝",
      "失踪的皮纳塔",
    ]).map((ep) => (ep.episode === 5 ? { ...ep, runtimeMinutes: 24 } : ep));
    const closingAt = (seconds: number) =>
      coverage(
        "57532",
        4,
        2018,
        season,
        entriesOf([
          ["狗狗拯救小猫咪", 1440],
          ["狗狗拯救热气球", 1440],
          ["狗狗拯救韩丁那宝宝", seconds],
        ]),
      );
    // 24 minutes is E5 alone: E5 + E6 run 36.
    expect(closingAt(1440)).toBe("season_finale_unverified");
    expect(closingAt(2160)).toBeNull();
  });

  test("an entry joining the penultimate story to the one before holds those two, not the finale", () => {
    const season = sixStories([
      "狗狗拯救小猫咪",
      "狗狗拯救小火车",
      "狗狗拯救热气球",
      "狗狗拯救大鲸鱼",
      "狗狗拯救韩丁那宝宝",
      "失踪的皮纳塔",
    ]);
    const closing = (label: string) =>
      coverage(
        "57532",
        4,
        2018,
        season,
        entriesOf([
          ["狗狗拯救小猫咪/狗狗拯救小火车", 1440],
          ["狗狗拯救热气球/狗狗拯救大鲸鱼", 1440],
          [label, 1440],
        ]),
      );
    // E4/E5 at two stories long: no E6 in it.
    expect(closing("狗狗拯救大鲸鱼/狗狗拯救韩丁那宝宝")).toBe("season_finale_unverified");
    // The same with E4 spelt a character off: still E4.
    expect(closing("狗狗拯救大鯨鱼/狗狗拯救韩丁那宝宝")).toBe("season_finale_unverified");
    expect(closing("狗狗拯救韩丁那宝宝/失踪的皮纳塔")).toBeNull();
    expect(closing("狗狗拯救韩丁那宝宝")).toBeNull();
  });

  test("a one-character match to the finale must not name another story", () => {
    const entries = entriesOf([
      ["狗狗拯救小猫咪", 1440],
      ["狗狗拯救恐龙上篇", 1440],
      ["狗狗拯救热气球", 1440],
    ]);
    const closingTitles = ["狗狗拯救小猫咪", "狗狗拯救小火车", "狗狗拯救大鲸鱼", "狗狗拯救热气球"];
    // The catalog's own 上篇 is the entry's story, not a typo for the finale 下篇.
    const withUpper = sixStories([
      "狗狗拯救小猫咪",
      "狗狗拯救小火车",
      "狗狗拯救恐龙上篇",
      "狗狗拯救热气球",
      "狗狗拯救大鲸鱼",
      "狗狗拯救恐龙下篇",
    ]);
    expect(coverage("57532", 4, 2018, withUpper, entries)).toBe("season_finale_unverified");
    // 上 / 下 tells parts apart even where the catalog names no 上篇.
    const withoutUpper = sixStories([...closingTitles, "狗狗拯救小海龟", "狗狗拯救恐龙下篇"]);
    expect(coverage("57532", 4, 2018, withoutUpper, entries)).toBe("season_finale_unverified");
    // A label that is another catalog story, one character off the finale: that story, no typo.
    const nearBoth = sixStories([
      ...closingTitles.slice(0, 2),
      "狗狗拯救小恐龙",
      ...closingTitles.slice(2, 4),
      "狗狗拯救大恐龙",
    ]);
    expect(
      coverage(
        "57532",
        4,
        2018,
        nearBoth,
        entriesOf([
          ["狗狗拯救小猫咪", 1440],
          ["狗狗拯救大鲸鱼", 1440],
          ["狗狗拯救小恐龙", 1440],
        ]),
      ),
    ).toBe("season_finale_unverified");
    // A true one-character typo still names it.
    expect(
      coverage(
        "57532",
        4,
        2018,
        withoutUpper,
        entriesOf([
          ["狗狗拯救小猫咪", 1440],
          ["狗狗拯救大鲸鱼", 1440],
          ["狗狗拯救恐龍下篇", 1440],
        ]),
      ),
    ).toBeNull();
  });

  // Puppy Dog Pals S3: 50 episodes TMDB names only in English, E49 ARF's Robot Wish and E50 Missing
  // Mission Collar both aired 2020-10-15; Bilibili ss97394 (汪汪一对宝 第三季) lists 25 entries of about
  // 23 minutes, the last 「机器人兄弟」.
  const pdpStories: Story[] = Array.from({ length: 50 }, (_, i) => ({
    title:
      i === 48
        ? "ARF's Robot Wish"
        : i === 49
          ? "Missing Mission Collar"
          : `Puppy Mission ${i + 1}`,
    runtime: 12,
  }));
  const pdp = seasonOf(pdpStories, "2019-10-04").map((ep) =>
    ep.episode >= 49 ? { ...ep, airDate: "2020-10-15" } : ep,
  );
  const pdpLabels = Array.from({ length: 25 }, (_, i) =>
    i === 24 ? "机器人兄弟" : `汪汪一对宝 第${i + 1}集`,
  );
  const pdpCoverage = (
    episodes: SeasonEpisode[],
    labels: readonly string[] = pdpLabels,
    durationSeconds = 1380,
  ) =>
    coverage(
      "72089",
      3,
      2019,
      episodes,
      collectionOf("bilibili", "ss97394", "汪汪一对宝 第三季", labels, durationSeconds),
    );

  test("Puppy Dog Pals S3, named only in English, reaches the finale by count and length", () => {
    expect(pdpCoverage(pdp)).toBeNull();
    // TMDB's placeholders 「第 N 集」 name nothing either.
    expect(pdpCoverage(pdp.map((ep) => ({ ...ep, title: `第 ${ep.episode} 集` })))).toBeNull();
  });

  test("Puppy Dog Pals S3 needs every entry, both lengths and stories twice as short", () => {
    expect(pdpCoverage(pdp, pdpLabels.slice(0, -1))).toBe("season_finale_unverified");
    expect(pdpCoverage(pdp, pdpLabels, 720)).toBe("season_finale_unverified");
    expect(pdpCoverage(pdp.map(({ runtimeMinutes: _runtime, ...ep }) => ep))).toBe(
      "season_finale_unverified",
    );
    // Another show's 50 Chinese-named stories: the platform must name the closing pair.
    expect(pdpCoverage(pdp.map((ep) => ({ ...ep, title: `小狗的中文故事${ep.episode}` })))).toBe(
      "season_finale_unverified",
    );
  });

  test("a catalog and platform both naming stories in English must name the closing pair", () => {
    const english = sixStories([
      "Pups Save a Kitten",
      "Pups Save a Train",
      "Pups Save a Balloon",
      "Pups Save a Whale",
      "Pups Save a Baby Hippo",
      "The Missing Pinata",
    ]);
    const entries = (last: string) =>
      entriesOf([
        ["Pups Save a Kitten", 1440],
        ["Pups Save a Balloon", 1440],
        [last, 1440],
      ]);
    // Same-day pair, three 24-minute entries, but the last names only an earlier story.
    expect(coverage("57532", 4, 2018, english, entries("Pups Save a Train"))).toBe(
      "season_finale_unverified",
    );
    expect(coverage("57532", 4, 2018, english, entries("Pups Save a Baby Hippo"))).toBeNull();
    // The English catalog against Chinese labels still goes by count and length.
    expect(
      coverage(
        "57532",
        4,
        2018,
        english,
        entriesOf([
          ["汪汪队 第1集", 1440],
          ["汪汪队 第2集", 1440],
          ["狗狗拯救河马宝宝", 1440],
        ]),
      ),
    ).toBeNull();
    // English titles beside Chinese long titles can be compared: no closing story, no finale.
    const bilingual = entriesOf([
      ["Pups Save a Kitten", 1440],
      ["Pups Save a Balloon", 1440],
      ["Pups Save a Train", 1440],
    ]);
    const translated = ["狗狗拯救小猫咪", "狗狗拯救热气球", "狗狗拯救小火车"];
    expect(
      coverage("57532", 4, 2018, english, {
        ...bilingual,
        featureEpisodes: bilingual.featureEpisodes!.map((ep, i) => ({
          ...ep,
          longTitle: translated[i],
        })),
      }),
    ).toBe("season_finale_unverified");
  });

  test("a match by count and length needs a closing entry running the stories left", () => {
    const english = sixStories([
      "Pups Save a Kitten",
      "Pups Save a Train",
      "Pups Save a Balloon",
      "Pups Save a Whale",
      "Pups Save a Baby Hippo",
      "The Missing Pinata",
    ]);
    const closingAt = (seconds: number) =>
      coverage(
        "57532",
        4,
        2018,
        english,
        entriesOf([
          ["汪汪队 第1集", 1440],
          ["汪汪队 第2集", 1440],
          ["汪汪队 第3集", seconds],
        ]),
      );
    // 24 / 24 / 12 minutes: the median passes, but the last entry holds E5 alone.
    expect(closingAt(720)).toBe("season_finale_unverified");
    // No length of its own: nothing shows the last entry holds both closing stories.
    expect(closingAt(0)).toBe("season_finale_unverified");
    expect(closingAt(1440)).toBeNull();
    // Five stories: after two 24-minute entries, a 12-minute last entry holds the one left.
    const five = english.slice(0, 5);
    const fiveAt = (seconds: number) =>
      coverage(
        "57532",
        4,
        2018,
        five.map((ep) => (ep.episode >= 4 ? { ...ep, airDate: "2018-01-19" } : ep)),
        entriesOf([
          ["汪汪队 第1集", 1440],
          ["汪汪队 第2集", 1440],
          ["汪汪队 第3集", seconds],
        ]),
      );
    expect(fiveAt(720)).toBeNull();
    expect(fiveAt(360)).toBe("season_finale_unverified");
    // A one-minute first entry is no story: a preview, E1–E2 and E3–E4 leave E5 out.
    expect(
      coverage(
        "57532",
        4,
        2018,
        five.map((ep) => (ep.episode >= 4 ? { ...ep, airDate: "2018-01-19" } : ep)),
        entriesOf([
          ["汪汪队 第1集", 60],
          ["汪汪队 第2集", 1440],
          ["汪汪队 第3集", 1440],
        ]),
      ),
    ).toBe("season_finale_unverified");
    // A double-length E1 could fill the first entry alone: counts no longer place the stories.
    const doubleFirst = english.map((ep) =>
      ep.episode === 1 ? { ...ep, runtimeMinutes: 24 } : ep,
    );
    expect(
      coverage(
        "57532",
        4,
        2018,
        doubleFirst,
        entriesOf([
          ["汪汪队 第1集", 1440],
          ["汪汪队 第2集", 1440],
          ["汪汪队 第3集", 1440],
        ]),
      ),
    ).toBe("season_finale_unverified");
    // A 36-minute first entry still counts two stories: 36 / 24 / 12 minutes leave E5–E6 out.
    const longFirst = english.map((ep) => (ep.episode === 1 ? { ...ep, runtimeMinutes: 36 } : ep));
    expect(
      coverage(
        "57532",
        4,
        2018,
        longFirst,
        entriesOf([
          ["汪汪队 第1集", 2160],
          ["汪汪队 第2集", 1440],
          ["汪汪队 第3集", 720],
        ]),
      ),
    ).toBe("season_finale_unverified");
  });

  test("a label is split into stories only when its parts name catalog stories in a row", () => {
    const season = sixStories(["The Beginning", "Truth & Consequences", "Consequences"]);
    // 「Truth & Consequences」 is a catalog story of its own, not the finale joined to another.
    expect(
      coverage(
        "57532",
        4,
        2018,
        season,
        entriesOf([
          ["The Beginning", 720],
          ["Truth & Consequences", 720],
        ]),
      ),
    ).toBe("season_finale_unverified");
    // Parts naming stories apart from each other join no two of them.
    expect(
      coverage(
        "57532",
        4,
        2018,
        sixStories(["The Beginning", "The Middle", "The End"]),
        entriesOf([
          ["The Beginning", 720],
          ["The Middle", 720],
          ["Fireworks & The End", 720],
        ]),
      ),
    ).toBe("season_finale_unverified");
  });
});

// #385: TMDB lists 爸爸去哪儿 (tmdb:tv:67559) S6 as 先导片, 第1集–第8集, 第9集上, 第9集下, 特别版上 and
// 特别版下; Mango TV 326573 一起出发吧 keeps 第1期–第8期, 第9期（上）（下）, dropping 先导片 and 特别版
// as extras. Labels and the E1 / E5–E13 dates are 38f9b802's; the other dates are made up.
describe("season coverage of a variety season closing with specials (#385)", () => {
  const catalogTitles = [
    "先导片",
    ...Array.from({ length: 8 }, (_, i) => `第${i + 1}集`),
    "第9集上",
    "第9集下",
    "特别版上",
    "特别版下",
  ];
  const dates = ["2019-12-19", "2019-12-20", "2019-12-21", "2019-12-27"];
  const season = (titles: readonly string[] = catalogTitles): SeasonEpisode[] =>
    titles.map((title, i) => ({ episode: i + 1, title, airDate: dates[i] ?? "2019-12-28" }));
  const platformLabels = [
    ...Array.from({ length: 8 }, (_, i) => `第${i + 1}期`),
    "第9期（上）",
    "第9期（下）",
  ];
  const mango = (labels: readonly string[] = platformLabels): CollectionInfo => ({
    namespace: "mgtv",
    canonicalId: "326573",
    title: "一起出发吧",
    year: 2019,
    mediaType: "tv",
    featureEpisodeCount: labels.length,
    featureEpisodes: labels.map((title, i) => ({
      index: i + 1,
      title,
      airDate: i < 4 ? `2019-12-${20 + i}` : "2019-12-28",
    })),
  });
  const coverage = (episodes: SeasonEpisode[], info: CollectionInfo) =>
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: "tv:67559",
        title: "爸爸去哪儿",
        year: 2013,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season: 6, episodeCount: episodes.length, airYear: 2019 }],
        seasonEpisodes: { 6: episodes },
        reviewedSeasons: [6],
      },
      info,
      [
        {
          season: 6,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "douban",
          nonLinear: true,
        },
      ],
    )?.code ?? null;

  test("一起出发吧 reaches 第9集下, the last broadcast before the specials", () => {
    expect(coverage(season(), mango())).toBeNull();
  });

  test("a collection short of 第9期（下） or of 第9期 does not", () => {
    expect(coverage(season(), mango(platformLabels.slice(0, -1)))).toBe("season_finale_unverified");
    expect(coverage(season(), mango(platformLabels.slice(0, 8)))).toBe("season_finale_unverified");
  });

  test("a catalog closing with a broadcast keeps it as the finale", () => {
    expect(coverage(season([...catalogTitles.slice(0, 11), "第10集"]), mango())).toBe(
      "season_finale_unverified",
    );
  });
});

/** A variety sample: the platform collection and the TMDB season as each lists it live. */
type VarietySample = {
  changeRequest: string;
  media: string;
  tmdb: string;
  season: number;
  airYear: number;
  title: string;
  year: number;
  episodes: (string | null)[][];
  catalogEpisodes: (string | number | null)[][];
};

/** Whole-season nonLinear coverage of a sample, as the review checks a correction. */
function varietyCoverage(
  key: string,
  sample: VarietySample,
  {
    keep = (_label: string, _index: number): boolean => true,
    title = sample.title,
    years = 0,
    checkedAt = "2026-12-09T15:00:00Z" as string | null,
    catalogEpisodes = sample.catalogEpisodes,
    episodeEnd = null as number | null,
    baseline = "tmdb" as "tmdb" | "douban",
  } = {},
): string | null {
  const shift = (date: string | null) =>
    date?.replace(/^\d{4}/u, (year) => String(Number(year) + years)) ?? null;
  const featureEpisodes = sample.episodes
    .filter(([label], i) => keep(label!, i))
    .map(([label, longTitle, airDate], i) => ({
      index: i + 1,
      title: label!,
      ...(longTitle ? { longTitle } : {}),
      airDate: shift(airDate!),
    }));
  const [namespace, canonicalId] = key.split(/:(.*)/u) as ["iqiyi", string];
  return (
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: sample.tmdb.slice("tmdb:".length),
        title: sample.media,
        year: sample.airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [
          { season: sample.season, episodeCount: catalogEpisodes.length, airYear: sample.airYear },
        ],
        seasonEpisodes: {
          [sample.season]: catalogEpisodes.map(([episode, catalogTitle, airDate]) => ({
            episode: episode as number,
            title: catalogTitle as string,
            airDate: airDate as string | null,
          })),
        },
        reviewedSeasons: [sample.season],
        ...(checkedAt ? { checkedAt } : {}),
      },
      {
        namespace,
        canonicalId,
        title,
        year: sample.year + years,
        mediaType: "tv",
        featureEpisodeCount: featureEpisodes.length,
        featureEpisodes,
      },
      [
        {
          season: sample.season,
          episodeStart: 1,
          episodeEnd,
          targetEpisodeStart: 1,
          baseline,
          nonLinear: true,
        },
      ],
    )?.code ?? null
  );
}

const installmentOf = (label: string) => Number(label.match(/^第(\d+)期/u)?.[1]);

// #391: iQIYI splits installments into unequal numbered parts. 奔跑吧第8季 (= tmdb:tv:98031 S12, 12
// themed titles) runs 第1期 to (四) and its finale 第12期 to (三); 王牌对王牌第2季 (= tmdb:tv:88580 S2)
// runs 第2期 to (三) and closes on 第15期(一)(二), while TMDB names E1–E12 and lists E13–E15 as
// placeholders without dates. Collections and seasons as iQIYI and TMDB list them; checked when
// e1dd4132 … c03df20d and ab1042a6 were reviewed.
describe("season coverage of installments split into unequal parts (#391)", () => {
  const samples = Object.entries(unevenPartsTmdbSeasons as Record<string, VarietySample>);
  const [runKey, run] = samples.find(([key]) => key === "iqiyi:4692369396964801")!;
  const [aceKey, ace] = samples.find(([key]) => key === "iqiyi:205651101")!;

  test("the samples are split unevenly", () => {
    const parts = (sample: VarietySample, n: number) =>
      sample.episodes.filter(([label]) => installmentOf(label!) === n).length;
    expect([parts(run, 1), parts(run, 12)]).toEqual([4, 3]);
    expect([parts(ace, 2), parts(ace, 15)]).toEqual([3, 2]);
    expect(ace.catalogEpisodes.slice(12)).toEqual([
      [13, "第 13 集", null],
      [14, "第 14 集", null],
      [15, "第 15 集", null],
    ]);
  });

  test.each(samples)("%s whole season reaches the finale", (key, sample) => {
    expect(varietyCoverage(key, sample)).toBeNull();
    expect(varietyCoverage(key, sample, { baseline: "douban" })).toBeNull();
    expect(varietyCoverage(key, sample, { episodeEnd: sample.catalogEpisodes.length })).toBeNull();
  });

  test.each(samples)("%s with only part (一) of the last installment does not", (key, sample) => {
    const last = Math.max(...sample.episodes.map(([label]) => installmentOf(label!)));
    const keep = (label: string) => installmentOf(label) !== last || label.endsWith("(一)");
    expect(varietyCoverage(key, sample, { keep })).toBe("season_finale_unverified");
  });

  test.each(samples)("%s stopping an installment short does not", (key, sample) => {
    const last = Math.max(...sample.episodes.map(([label]) => installmentOf(label!)));
    const keep = (label: string) => installmentOf(label) !== last;
    expect(varietyCoverage(key, sample, { keep })).toBe("season_finale_unverified");
  });

  // Counted in another baseline (豆瓣), the collection itself must show it is this season.
  test.each(samples)("%s premiering in another year or as an extra cut does not", (key, sample) => {
    const baseline = "douban";
    expect(varietyCoverage(key, sample, { years: -1, baseline })).toBe("season_finale_unverified");
    expect(varietyCoverage(key, sample, { title: `${sample.title} 纯享版`, baseline })).toBe(
      "season_finale_unverified",
    );
  });

  test("a final installment the platform may still be adding parts to needs as many as before", () => {
    // 第12期(一)(二) a week after it aired, earlier installments having run to (三): (三) may follow.
    const cut = (label: string) => label !== "第12期(三)";
    expect(varietyCoverage(runKey, run, { keep: cut })).toBeNull();
    expect(varietyCoverage(runKey, run, { keep: cut, checkedAt: "2024-07-19T00:00:00Z" })).toBe(
      "season_finale_unverified",
    );
    // Without knowing when it was checked, nothing says the parts are all up.
    expect(varietyCoverage(runKey, run, { keep: cut, checkedAt: null })).toBe(
      "season_finale_unverified",
    );
    // The whole 第12期 is no different once settled, but not before.
    expect(varietyCoverage(runKey, run, { checkedAt: "2024-07-19T00:00:00Z" })).toBe(
      "season_finale_unverified",
    );
    expect(varietyCoverage(runKey, run, { checkedAt: "2024-08-20T00:00:00Z" })).toBeNull();
  });

  test("a catalog running past the final installment is a season still airing", () => {
    // TMDB lists a 13th episode a week after 第12期: the platform's 12 installments stop short.
    const longer = [...run.catalogEpisodes, [13, "收官之战", "2024-07-19"]];
    expect(varietyCoverage(runKey, run, { catalogEpisodes: longer })).toBe(
      "season_finale_unverified",
    );
    // The same twelve episodes, the last dated after 第12期 aired: not the platform's finale.
    const later = run.catalogEpisodes.map((row) =>
      row[0] === 12 ? [12, row[1], "2024-07-19"] : row,
    );
    const cut = (label: string) => label !== "第12期(三)";
    expect(varietyCoverage(runKey, run, { keep: cut, catalogEpisodes: later })).toBe(
      "season_finale_unverified",
    );
  });

  test("TMDB's trailing placeholders count when the installments run to them", () => {
    // 第1期..第14期 against 15: neither the season with placeholders nor without.
    const keep = (label: string) => installmentOf(label) !== 15;
    expect(varietyCoverage(aceKey, ace, { keep })).toBe("season_finale_unverified");
    // Twelve installments, each aired with TMDB's episode of its number, still close at TMDB's last
    // dated broadcast (#345).
    const twelve = ace.episodes
      .filter(([label]) => installmentOf(label!) <= 12)
      .map(([label, longTitle]) => [
        label,
        longTitle,
        ace.catalogEpisodes[installmentOf(label!) - 1]![2] as string,
      ]);
    expect(varietyCoverage(aceKey, { ...ace, episodes: twelve })).toBeNull();
    expect(
      varietyCoverage(aceKey, {
        ...ace,
        episodes: twelve.filter(([label]) => installmentOf(label!) <= 11),
      }),
    ).toBe("season_finale_unverified");
  });
});

// #392: TMDB numbers add-ons with the broadcasts and lists some after the last one: 我是特优声
// (tmdb:tv:115340 S1) closes on 「第10期大会员衍生未公开特辑」 after 「第10期（下）」, 伦敦合伙人
// (tmdb:tv:331587 S1) on 「合伙人日记：…」 after 「第11期：…」. Bilibili ss35905 and Mango TV 895854
// list the broadcasts alone; collections and seasons as each lists them, checked when 94b16a40 and
// 5f1009a5 were reviewed.
describe("season coverage of a catalog listing add-ons after the finale (#392)", () => {
  const samples = Object.entries(catalogExtrasTmdbSeasons as Record<string, VarietySample>);
  const label = ([title, longTitle]: (string | null)[]) =>
    installmentOf(title!) ? title! : longTitle!;

  test.each(samples)("%s whole season reaches the last broadcast", (key, sample) => {
    expect(varietyCoverage(key, sample)).toBeNull();
    expect(varietyCoverage(key, sample, { baseline: "douban" })).toBeNull();
  });

  test.each(samples)("%s short of the last broadcast TMDB lists does not", (key, sample) => {
    const tmdbLast = Math.max(
      ...sample.catalogEpisodes.map(([, title]) => installmentOf(String(title)) || 0),
    );
    const keep = (_: string, i: number) => installmentOf(label(sample.episodes[i]!)) < tmdbLast;
    expect(varietyCoverage(key, sample, { keep })).toBe("season_finale_unverified");
  });

  // Counted in another baseline (豆瓣), the collection itself must show it is this season.
  test.each(samples)("%s as an extra cut or another year's season does not", (key, sample) => {
    const baseline = "douban";
    expect(varietyCoverage(key, sample, { title: `${sample.title} 纯享版`, baseline })).toBe(
      "season_finale_unverified",
    );
    expect(varietyCoverage(key, sample, { years: -1, baseline })).toBe("season_finale_unverified");
  });
});

describe("get_catalog_season stillAiring", () => {
  const now = new Date("2026-11-27T12:00:00Z");
  // Every season has an aired episode and one scheduled ahead.
  const ctx = {
    seasons: [
      { season: 0, episodeCount: 2 },
      { season: 1, episodeCount: 2 },
      { season: 2, episodeCount: 2 },
    ],
    tmdbTvId: "1",
    now,
    tmdb: {
      fetchSeasonEpisodes: async () => [
        { episode: 1, title: null, airDate: "2026-11-20" },
        { episode: 2, title: null, airDate: "2026-12-04" },
      ],
    },
  } as unknown as ToolContext;
  const read = (season: number) =>
    runQueryTool(ctx, "get_catalog_season", { season }) as Promise<Record<string, unknown>>;

  test("marks only the latest regular season, as exploration does", async () => {
    expect(await read(2)).toMatchObject({ stillAiring: { lastAiredEpisode: 1 } });
    expect(await read(1)).not.toHaveProperty("stillAiring");
    expect(await read(0)).not.toHaveProperty("stillAiring");
  });

  test("without today it says nothing", async () => {
    const undated = { ...ctx, now: undefined } as ToolContext;
    expect(await runQueryTool(undated, "get_catalog_season", { season: 2 })).not.toHaveProperty(
      "stillAiring",
    );
  });
});

describe("get_catalog_season emptySeason", () => {
  // 海底小纵队 badcase (#509): TMDB tv:37472 names season 11 but counts and lists no episode in it.
  const ctx = {
    seasons: [
      { season: 10, episodeCount: 2, airYear: 2024 },
      { season: 11, episodeCount: 0, airYear: null },
    ],
    tmdbTvId: "37472",
    tmdb: {
      fetchSeasonEpisodes: async (_id: string, season: number) =>
        season === 11
          ? []
          : [
              { episode: 1, title: null, airDate: "2024-01-01" },
              { episode: 2, title: null, airDate: "2024-01-08" },
            ],
    },
  } as unknown as ToolContext;
  const read = (season: number, fromEpisode?: number) =>
    runQueryTool(ctx, "get_catalog_season", { season, fromEpisode }) as Promise<
      Record<string, unknown>
    >;

  test("marks a season the catalog lists and counts no episode in, and only that", async () => {
    const empty = await read(11);
    expect(empty).toMatchObject({ season: 11, emptySeason: true, episodes: [] });
    expect(empty).not.toHaveProperty("undatedListing");
    expect(await read(10)).not.toHaveProperty("emptySeason");
    // A window past the end of a listed season is empty, but the season is not.
    expect(await read(10, 5)).not.toHaveProperty("emptySeason");
  });

  test("an empty list for a season the catalog counts episodes in is not an empty season", async () => {
    const lagging = {
      ...ctx,
      tmdb: { fetchSeasonEpisodes: async () => [] },
    } as unknown as ToolContext;
    expect(await runQueryTool(lagging, "get_catalog_season", { season: 10 })).not.toHaveProperty(
      "emptySeason",
    );
  });
});

describe("Douban vendor deep links (#197)", () => {
  DOUBAN_API.minIntervalMs = 0;
  // Vendors as frodo returned them for 缅北电诈覆灭纪实 (38923469) on 2026-11-30, trimmed.
  const vendors = [
    {
      id: "youku",
      title: "优酷视频",
      uri: "youku://play?source=00003036&showid=deff47b51a51465d9774&refer=esfhz_operation.xuka.xj_00003036_000000_FNZfau_19010900",
      url: "douban://douban.com/goToWXMiniProgram?path=/pages/play/play%3FshowId%3Ddeff47b51a51465d9774%26refer%3Desfhz_operation.xuka.xj_00003036_000000_FNZfau_19010900%26ug_from%3Ddouban&id=gh_e548b8705c95",
    },
    {
      id: "qq",
      title: "腾讯视频",
      uri: "txvideo://v.qq.com/VideoDetailActivity?universalStyle=true&cid=mzc00200udv3iao&vid=n3334l1p1ek&from=newdouban.doc2000024-mzc00200udv3iao-",
      url: "douban://douban.com/goToWXMiniProgram?path=preload_play/play/index?cid=mzc00200udv3iao&vid=n3334l1p1ek&type=0&id=gh_fce17bb0518f&ptag=douban",
    },
    {
      id: "miguvideo",
      title: "咪咕视频",
      url: "https://m.miguvideo.com/mgs/msite/prd/detail.html?cid=968142393",
    },
  ];
  const ctxWith = (vendorList: unknown[]) =>
    ({
      outbound: createFakeOutboundClient({
        fetchExternal: (request) => ({
          url: request.url,
          status: 200,
          headers: {},
          body: JSON.stringify({ title: "缅北电诈覆灭纪实", vendors: vendorList }),
        }),
      }),
      registry: createAdapterRegistry([youkuAdapter, tencentAdapter]),
      collectionNamespaces: ["youku", "tencent"],
    }) as unknown as ToolContext;
  const links = async (vendorList: unknown[]) =>
    (
      (await runQueryTool(ctxWith(vendorList), "get_catalog_entry", {
        source: "douban",
        id: "38923469",
      })) as { platformLinks: Array<Record<string, unknown>> }
    ).platformLinks;

  test("mini-program and app links resolve to the Youku showId and Tencent cid", async () => {
    const [youku, qq, migu] = await links(vendors);
    expect(youku).toMatchObject({ namespace: "youku", id: "deff47b51a51465d9774" });
    expect(qq).toMatchObject({ namespace: "tencent", id: "mzc00200udv3iao" });
    expect(migu).not.toHaveProperty("namespace");
  });

  test("the mini-program link alone is enough", async () => {
    const [youku, qq] = await links(vendors.slice(0, 2).map(({ uri: _uri, ...v }) => v));
    expect(youku).toMatchObject({ namespace: "youku", id: "deff47b51a51465d9774" });
    expect(qq).toMatchObject({ namespace: "tencent", id: "mzc00200udv3iao" });
  });

  test("a platform link without an ID stays an unresolved lead, not a collection", async () => {
    // 古乐风华录 is qjw2nif9f1sfbwb on WeTV but mzc002001plkc0p on Tencent: no deterministic map.
    const [wetv] = await links([{ id: "qq", url: "https://wetv.vip/zh-cn/play/qjw2nif9f1sfbwb" }]);
    expect(wetv).toMatchObject({ namespace: "tencent", unresolved: expect.any(String) });
    expect(wetv).not.toHaveProperty("id");
  });

  test("resolve_link still rejects WeTV links, with a search hint", async () => {
    const ctx = ctxWith([]);
    expect(
      await runQueryTool(ctx, "resolve_link", {
        url: "https://wetv.vip/zh-cn/play/qjw2nif9f1sfbwb",
      }),
    ).toMatchObject({ error: "UNSUPPORTED_LINK", hint: expect.stringContaining("title and year") });
  });
});

/** Collections as the platforms list them, fetched when the tickets below were reviewed. */
type FinaleLabelCollection = {
  changeRequest: string;
  title: string;
  year: number;
  aliases?: string[];
  /** [title, durationSeconds, airDate], or [title, longTitle, durationSeconds, airDate]. */
  episodes: (string | number | null)[][];
};
const finaleCollections = finaleLabelCollections as Record<string, FinaleLabelCollection>;

function finaleCollection(
  key: string,
  {
    title,
    map = (row) => row,
  }: {
    title?: string;
    map?: (row: (string | number | null)[]) => (string | number | null)[] | null;
  } = {},
): CollectionInfo {
  const sample = finaleCollections[key]!;
  const [namespace, canonicalId] = key.split(":") as [CollectionInfo["namespace"], string];
  const rows = sample.episodes.flatMap((row) => {
    const mapped = map(row);
    return mapped ? [mapped] : [];
  });
  return {
    namespace,
    canonicalId,
    title: title ?? sample.title,
    year: sample.year,
    mediaType: "tv",
    ...(sample.aliases ? { aliases: sample.aliases } : {}),
    featureEpisodeCount: rows.length,
    featureEpisodes: rows.map((row, i) => {
      const [label, longTitle, durationSeconds, airDate] =
        row.length === 4 ? row : [row[0], null, row[1], row[2]];
      return {
        index: i + 1,
        title: label as string,
        ...(longTitle ? { longTitle: longTitle as string } : {}),
        durationSeconds: durationSeconds as number,
        airDate: airDate as string,
      };
    }),
  };
}

function wholeSeasonCoverage(
  tmdbId: string,
  catalogTitle: string,
  season: number,
  airYear: number,
  episodes: readonly SeasonEpisode[],
  info: CollectionInfo,
  baseline: "tmdb" | "douban" = "tmdb",
) {
  return (
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: `tv:${tmdbId}`,
        title: catalogTitle,
        year: airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season, episodeCount: episodes.length, airYear }],
        seasonEpisodes: { [season]: episodes },
        reviewedSeasons: [season],
        checkedAt: "2026-12-11T10:00:00Z",
      },
      info,
      [
        {
          season,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline,
          nonLinear: true,
        },
      ],
    )?.code ?? null
  );
}

// #413: TMDB names 怦然心动20岁 (tmdb:tv:206122) S2's episodes 「第1期 上：…」 … 「第10期 下：…」; Youku
// dfad5d483c6f47dbb11a labels the same broadcasts 「上：…」「下：…」 without the installment, among
// 会员版, 加料纯享版, 放课后 and other extras (e9dd2fa5). TMDB's titles are the platform's with
// 「第N期 」 before them, as the review found.
describe("season coverage of variety parts labelled without the installment (#413)", () => {
  const key = "youku:dfad5d483c6f47dbb11a";
  const parts = finaleCollections[key]!.episodes.filter(([label]) =>
    /^[上下]：/u.test(label as string),
  );
  const catalog: SeasonEpisode[] = parts.map(([label, , airDate], i) => ({
    episode: i + 1,
    title: `第${Math.floor(i / 2) + 1}期 ${label as string}`,
    airDate: airDate as string,
  }));
  const coverage = (info: CollectionInfo) =>
    wholeSeasonCoverage("206122", "怦然心动20岁", 2, 2022, catalog, info);

  test("「第10期 下：X」 and 「下：X」 name the same story; 「上：X」 is another part", () => {
    expect(catalog).toHaveLength(20);
    expect(catalog.at(-1)!.title).toBe("第10期 下：素人全员返场！结局还能这样极限反转？");
    const name = subtitle("第10期 下：素人全员返场！结局还能这样极限反转？", "怦然心动20岁 第二季");
    expect(name).not.toBeNull();
    expect(subtitle("下：素人全员返场！结局还能这样极限反转？", "怦然心动20岁 第二季")).toBe(name);
    expect(subtitle("第10期下：素人全员返场！结局还能这样极限反转？", "怦然心动20岁 第二季")).toBe(
      name,
    );
  });

  test("Youku's collection reaches the finale 「下：…」", () => {
    expect(coverage(finaleCollection(key))).toBeNull();
  });

  test("a collection stopping at 第9期, or reaching it only by extras, does not", () => {
    const toNinth = ([label]: (string | number | null)[]) =>
      catalog.slice(0, 18).some((ep) => ep.title!.endsWith(label as string));
    const ninth = finaleCollection(key, {
      map: (row) => (toNinth(row) || !/^[上下]：/u.test(row[0] as string) ? row : null),
    });
    expect(ninth.featureEpisodes.some((ep) => ep.title?.startsWith("下：素人全员返场"))).toBe(
      false,
    );
    expect(coverage(ninth)).toBe("season_finale_unverified");
    // The finale's name only on extras: 纯享版 and 会员版 cuts are no broadcast.
    for (const extra of [
      "加料纯享版：素人全员返场！结局还能这样极限反转？",
      "纯享版：下：素人全员返场！结局还能这样极限反转？",
      "会员版：下：素人全员返场！结局还能这样极限反转？",
    ]) {
      const withExtra = finaleCollection(key, {
        map: (row) =>
          row[0] === "下：素人全员返场！结局还能这样极限反转？" ? [extra, 3618, "2022-08-17"] : row,
      });
      expect(coverage(withExtra)).toBe("season_finale_unverified");
    }
  });

  test("the finale's name under the other part does not reach it", () => {
    // 「上：X」 where TMDB lists 「第10期 下：X」: another broadcast that happens to share its name.
    const swapped = finaleCollection(key, {
      map: (row) =>
        row[0] === "上：高甜表白日！我嗑的cp果然he了！"
          ? null
          : row[0] === "下：素人全员返场！结局还能这样极限反转？"
            ? ["上：素人全员返场！结局还能这样极限反转？", row[1]!, row[2]!]
            : row,
    });
    expect(coverage(swapped)).toBe("season_finale_unverified");
  });

  /** A collection of `labels`, one a week from 2022-06-01, each a 45-minute broadcast. */
  const labelled = (labels: readonly string[]): CollectionInfo => ({
    namespace: "youku",
    canonicalId: "made-up",
    title: "怦然心动20岁 第二季",
    year: 2022,
    mediaType: "tv",
    featureEpisodeCount: labels.length,
    featureEpisodes: labels.map((label, i) => ({
      index: i + 1,
      title: label,
      durationSeconds: 2700,
      airDate: new Date(Date.parse("2022-06-01") + i * 7 * 86_400_000).toISOString().slice(0, 10),
    })),
  });

  test("two stories per entry: the finale's name under the other part does not reach it", () => {
    // 第2期's halves air the same day and list no runtimes: twoStoryFinale's fallback.
    const fourParts: SeasonEpisode[] = [
      ["第1期 上：初次见面的心动瞬间", "2022-06-01"],
      ["第1期 下：心动短信发给了谁", "2022-06-08"],
      ["第2期 上：约会地点大揭秘", "2022-06-15"],
      ["第2期 下：最后选择揭晓", "2022-06-15"],
    ].map(([title, airDate], i) => ({ episode: i + 1, title, airDate }));
    const closing = (label: string) =>
      labelled(["上：初次见面的心动瞬间", "下：心动短信发给了谁", label]);
    expect(
      wholeSeasonCoverage(
        "206122",
        "怦然心动20岁",
        2,
        2022,
        fourParts,
        closing("下：最后选择揭晓"),
      ),
    ).toBeNull();
    expect(
      wholeSeasonCoverage(
        "206122",
        "怦然心动20岁",
        2,
        2022,
        fourParts,
        closing("上：最后选择揭晓"),
      ),
    ).toBe("season_finale_unverified");
  });

  test("a catalog naming both parts of one story tells them apart by the part", () => {
    const halves: SeasonEpisode[] = [
      "第1期 上：初次见面的心动瞬间",
      "第1期 下：心动短信发给了谁",
      "第2期 上：共同度过美好时光",
      "第2期 下：共同度过美好时光",
    ].map((title, i) => ({
      episode: i + 1,
      title,
      airDate: `2022-06-${String(1 + i * 7).padStart(2, "0")}`,
    }));
    const labels = halves.map((ep) => ep.title!.replace(/^第\d+期 /u, ""));
    const cover = (labels: readonly string[]) =>
      wholeSeasonCoverage("206122", "怦然心动20岁", 2, 2022, halves, labelled(labels));
    expect(cover(labels)).toBeNull();
    // Without 「下：…」 the collection stops at 第2期 上.
    expect(cover(labels.slice(0, 3))).toBe("season_finale_unverified");
    // One part named twice in the catalog is ambiguous: no title says which is the finale.
    const twice = halves.map((ep, i) =>
      i === 2 ? { ...ep, title: "第2期 下：共同度过美好时光" } : ep,
    );
    expect(wholeSeasonCoverage("206122", "怦然心动20岁", 2, 2022, twice, labelled(labels))).toBe(
      "season_finale_unverified",
    );
  });

  test("a label naming no part does not reach a finale whose name both parts share", () => {
    // 「共同度过美好时光」 alone could be 第2期 上 or 下: nothing says the closing 下 broadcast is there.
    const halves: SeasonEpisode[] = [
      "第1期 上：初次见面的心动瞬间",
      "第1期 下：心动短信发给了谁",
      "第2期 上：共同度过美好时光",
      "第2期 下：共同度过美好时光",
    ].map((title, i) => ({
      episode: i + 1,
      title,
      airDate: `2022-06-${String(1 + i * 7).padStart(2, "0")}`,
    }));
    const opening = ["上：初次见面的心动瞬间", "下：心动短信发给了谁"];
    const cover = (catalog: readonly SeasonEpisode[], labels: readonly string[]) =>
      wholeSeasonCoverage("206122", "怦然心动20岁", 2, 2022, [...catalog], labelled(labels));
    expect(cover(halves, [...opening, "共同度过美好时光"])).toBe("season_finale_unverified");
    // Two stories per entry: 第2期's halves the same day, still no part to tell them apart.
    const sameDay = halves.map((ep, i) => (i === 3 ? { ...ep, airDate: halves[2]!.airDate } : ep));
    expect(cover(sameDay, [...opening, "共同度过美好时光"])).toBe("season_finale_unverified");
    // The part named, the label is the finale's.
    expect(cover(halves, [...opening, "上：共同度过美好时光", "下：共同度过美好时光"])).toBeNull();
  });
});

// #412: TMDB lists 托马斯和他的朋友们 (tmdb:tv:2304) S21 as 18 English-only episodes of 11 minutes,
// 2017-09-18 to 2017-12-22, closing on Confused Coaches. Youku cdae6cc87ca5445bb3d9 lists 20 Chinese
// entries of about 11 minutes dated 2024 (its upload), iQIYI 232139901 the same 20 split into 上 / 下
// halves dated 2018 (55b5b579, 4b50bdc7, counted on Douban). E11–E13 and E16–E18 are TMDB's titles as
// the review matched them; the other names are made up in the same shape.
describe("season coverage of one story per entry named in another script (#412)", () => {
  const titles = [
    "The Christmas Coffeepot",
    "Over the Hill",
    "Diesel Turns Over a New Leaf",
    "The Most Special Special",
    "Dowager Hatt's Busy Day",
    "Emily in the Middle",
    "Ice Cold Crisis",
    "Stuck in Gear",
    "Runaway Engine",
    "Radio Trouble",
    "Phillip's Number",
    "The Fastest Red Engine on Sodor",
    "A Shed for Edward",
    "Hasty Hannah",
    "Unscheduled Stops",
    "Terence Breaks the Ice",
    "Daisy's Perfect Christmas",
    "Confused Coaches",
  ];
  const day = (offset: number) =>
    new Date(Date.parse("2017-09-18") + offset * 86_400_000).toISOString().slice(0, 10);
  const s21: SeasonEpisode[] = titles.map((title, i) => ({
    episode: i + 1,
    title,
    runtimeMinutes: 11,
    airDate: day(Math.round((i * 95) / 17)),
  }));
  const youku = "youku:cdae6cc87ca5445bb3d9";
  const iqiyi = "iqiyi:232139901";
  const coverage = (
    info: CollectionInfo,
    {
      baseline = "douban",
      episodes = s21,
    }: { baseline?: "tmdb" | "douban"; episodes?: SeasonEpisode[] } = {},
  ) => wholeSeasonCoverage("2304", "托马斯和他的朋友们", 21, 2017, episodes, info, baseline);

  test("the samples", () => {
    expect(s21.at(-1)).toMatchObject({ title: "Confused Coaches", airDate: "2017-12-22" });
    expect(finaleCollection(youku).featureEpisodes).toHaveLength(20);
    expect(finaleCollection(iqiyi).featureEpisodes).toHaveLength(40);
  });

  test.each([youku, iqiyi])("%s reaches the finale by count and length", (key) => {
    expect(coverage(finaleCollection(key))).toBeNull();
    expect(coverage(finaleCollection(key), { baseline: "tmdb" })).toBeNull();
  });

  test.each([youku, iqiyi])("%s titled for another season does not", (key) => {
    expect(coverage(finaleCollection(key, { title: "托马斯和他的朋友们 第二十二季" }))).toBe(
      "season_finale_unverified",
    );
    expect(coverage(finaleCollection(key, { title: "托马斯和他的朋友们" }))).toBe(
      "season_finale_unverified",
    );
    expect(coverage(finaleCollection(key, { title: "托马斯和他的朋友们 第21季 纯享版" }))).toBe(
      "season_finale_unverified",
    );
  });

  test("fewer entries than the catalog's episodes do not", () => {
    let kept = 0;
    const seventeen = finaleCollection(youku, { map: (row) => (++kept <= 17 ? row : null) });
    expect(coverage(seventeen)).toBe("season_finale_unverified");
    // Halves: 17 pairs.
    let halves = 0;
    const pairs = finaleCollection(iqiyi, { map: (row) => (++halves <= 34 ? row : null) });
    expect(coverage(pairs)).toBe("season_finale_unverified");
    // A missing half leaves the pairs unmatched.
    const gap = finaleCollection(iqiyi, {
      map: (row) => (String(row[1]).endsWith("混淆的车厢 下") ? null : row),
    });
    expect(coverage(gap)).toBe("season_finale_unverified");
    // Far more entries than episodes: not the season alone.
    const doubled = finaleCollection(youku);
    const twice = {
      ...doubled,
      featureEpisodeCount: 40,
      featureEpisodes: [...doubled.featureEpisodes, ...doubled.featureEpisodes].map((ep, i) => ({
        ...ep,
        index: i + 1,
      })),
    };
    expect(coverage(twice)).toBe("season_finale_unverified");
  });

  test("entries of another length do not count one to one", () => {
    // 22-minute entries against 11-minute episodes.
    const long = finaleCollection(youku, {
      map: ([label, seconds, date]) => [label!, (seconds as number) * 2, date!],
    });
    expect(coverage(long)).toBe("season_finale_unverified");
    // Halves of 11 minutes each: a pair runs two episodes.
    const longHalves = finaleCollection(iqiyi, {
      map: ([label, longTitle, seconds, date]) => [
        label!,
        longTitle!,
        (seconds as number) * 2,
        date!,
      ],
    });
    expect(coverage(longHalves)).toBe("season_finale_unverified");
    // A catalog without runtimes says nothing about length.
    const noRuntimes = s21.map((ep) => ({ ...ep, runtimeMinutes: null }));
    expect(coverage(finaleCollection(youku), { episodes: noRuntimes })).toBe(
      "season_finale_unverified",
    );
    // A finale not yet aired, or undated: the season may still be airing.
    const unaired = s21.map((ep) => (ep.episode === 18 ? { ...ep, airDate: "2027-01-01" } : ep));
    const undated = s21.map((ep) => (ep.episode === 18 ? { ...ep, airDate: null } : ep));
    for (const episodes of [unaired, undated]) {
      expect(coverage(finaleCollection(youku), { episodes, baseline: "tmdb" })).toBe(
        "season_finale_unverified",
      );
    }
  });

  test("a catalog naming its stories in the platform's script leaves the titles to decide", () => {
    const chinese = s21.map((ep, i) => ({ ...ep, title: `托马斯的第${i + 1}个故事` }));
    expect(coverage(finaleCollection(youku), { episodes: chinese })).toBe(
      "season_finale_unverified",
    );
  });

  test("platform dates that may be the season's own broadcasts must still match it", () => {
    // Dated in the season's run but not with its finale; or weeks after it, before any upload.
    for (const date of ["2017-10-02", "2018-01-15"]) {
      const dated = finaleCollection(youku, {
        map: ([label, seconds]) => [label!, seconds!, date],
      });
      expect(coverage(dated)).toBe("season_finale_unverified");
      expect(coverage(dated, { baseline: "tmdb" })).toBeNull();
    }
  });
});

// #442: TMDB names 妻子的浪漫旅行 (tmdb:tv:97199) S8's episodes 「第一章：家庭日」 … 「第十一章：…」, then
// 「第十二章（上）（中）（下）：…」, each a day after Mango TV 860862 airs 「第1期：…」 … 「第12期上 / 中 / 下：…」
// (ccf70e32). Titles, dates and runtimes are TMDB's and the collection's as reviewed.
describe("season coverage of a catalog naming installments as chapters (#442)", () => {
  const key = "mgtv:860862";
  const s8: SeasonEpisode[] = [
    ["第一章：家庭日", "04-09", 84],
    ["第二章：老公的浪漫", "04-15", 90],
    ["第三章：旅途第一课 慌乱也是风景", "04-23", 89],
    ["第四章：精彩又荒诞", "04-30", 86],
    ["第五章：电车“迷”情", "05-07", 93],
    ["第六章：分开旅行", "05-14", 95],
    ["第七章：爱在破冰时", "05-21", 90],
    ["第八章：爱的避风港", "05-28", 87],
    ["第九章：孤独北半球", "06-04", 82],
    ["第十章：迷失地铁", "06-11", 110],
    ["第十一章：向左右 向右走", "06-18", 90],
    ["第十二章（上）：寻妻记", "06-25", 86],
    ["第十二章（中）：婚姻关键词", "07-02", 88],
    ["第十二章（下）：爱的存档", "07-09", null],
  ].map(([title, day, runtime], i) => ({
    episode: i + 1,
    title: title as string,
    airDate: `2026-${day}`,
    ...(runtime ? { runtimeMinutes: runtime as number } : {}),
  }));
  const coverage = (info: CollectionInfo, baseline: "tmdb" | "douban" = "tmdb") =>
    wholeSeasonCoverage("97199", "妻子的浪漫旅行", 8, 2026, s8, info, baseline);

  test("the sample", () => {
    const labels = finaleCollection(key).featureEpisodes.map((ep) => ep.longTitle);
    expect(labels).toHaveLength(14);
    expect(labels.slice(-3)).toEqual([
      "第12期上：夫妻团浪漫放天灯",
      "第12期中：夫妻团制作惊喜晚餐",
      "第12期下：丈夫团办展告白妻子",
    ]);
  });

  test.each(["tmdb", "douban"] as const)(
    "the collection reaches 第十二章（下） (%s)",
    (baseline) => {
      expect(coverage(finaleCollection(key), baseline)).toBeNull();
    },
  );

  test("a collection stopping at 第12期中 does not", () => {
    const short = finaleCollection(key, {
      map: (row) => (String(row[1]).startsWith("第12期下") ? null : row),
    });
    expect(coverage(short)).toBe("season_finale_unverified");
    expect(coverage(short, "douban")).toBe("season_finale_unverified");
  });

  test("another season's collection, aired a year before, does not", () => {
    const earlier = finaleCollection(key, {
      title: "妻子的浪漫旅行2025",
      map: ([label, longTitle, duration, airDate]) => [
        label!,
        longTitle!,
        duration!,
        String(airDate).replace("2026", "2025"),
      ],
    });
    expect(coverage(earlier)).toBe("season_finale_unverified");
    expect(coverage(earlier, "douban")).toBe("season_finale_unverified");
  });

  test("a catalog numbering halves as 第N集 does not line up with 第N期 by number", () => {
    // 28 halves 「第N集：…」 a few days apart: 第13集 on has no 第13期 to air with.
    const halves: SeasonEpisode[] = Array.from({ length: 28 }, (_, i) => ({
      episode: i + 1,
      title: `第${i + 1}集：旅行片段${i + 1}`,
      airDate: new Date(Date.parse("2026-04-09") + i * 3.5 * 86_400_000).toISOString().slice(0, 10),
    }));
    expect(
      wholeSeasonCoverage("97199", "妻子的浪漫旅行", 8, 2026, halves, finaleCollection(key)),
    ).toBe("season_finale_unverified");
  });
});

// #443: TMDB counts each 7-minute short of 加菲猫和他的朋友们 (tmdb:tv:4606) S3 as an episode, 54 in
// all, 1990-09-15 to 11-17 (Star Struck, E52, misdated 1991); Youku 5374675a204749cbad43 lists the
// 18 broadcasts of three shorts, 22–23 minutes each, every one dated 2019-02-02 (its upload) and
// labelled in Chinese with its first short only (8681b1b0, counted on Douban). Titles and dates are
// TMDB's zh-CN and en-US lists as reviewed.
describe("season coverage of three catalog stories per platform entry (#443)", () => {
  const key = "youku:5374675a204749cbad43";
  const zh = [
    "加菲猫开飞机",
    "邦尼的兔子来了",
    "加菲猫拯救地球",
    "太空飞行员",
    "外地来的公鸡",
    "灰姑娘加菲猫",
    "船上旅行",
    "恐怖的仓谷",
    "摔断腿",
    "讲两遍的故事",
    "奥森去度假了",
    "婚礼的钟声",
    "洗澡",
    "动画片的秘密",
    "西部是怎样消失的",
    "宾其的遭遇",
    "奥森餐厅",
    "这集我不是主角",
    "巴迪熊归来",
    "农场里的莎士比亚",
    "猫和狗的区别",
    "加菲猫变成国王",
    "宾虚",
    "海市蜃楼",
    "阿巴克尔猎犬",
    "幻想成真",
    "都市牛仔",
    "欧迪和三只猫的故事",
    "飞向未来",
    "加菲心爱的床",
    "拉萨格纳伯爵",
    "神秘的客人",
    "不捉老鼠的猫",
    "猫罪犯",
    "法律之鹰",
    "仙人掌的传说",
    "DJ师乔恩",
    "粮食盗贼",
    "五分钟限制",
    "世界真奇妙",
    "奥森奖",
    "加菲锻炼法",
    "又肥又小的东西",
    "罗宾猪",
    "替补兔子",
    "捡棍子",
    "奥森奇遇记",
    "只给猫看",
    "可能犯错误",
    "钻井",
    "贤人",
    "明星罢演",
    "迷乱的选举",
    "肮脏的生意",
  ];
  const en = [
    "Skyway Robbery",
    "The Bunny Rabbits Is Coming",
    "Close Encounters Of The Garfield Kind",
    "Astrocat",
    "Cock-a-Doodle Duel",
    "Cinderella Cat",
    "Ship Shape",
    "Barn of Fear II",
    "Break a Leg",
    "Twice Told Tale",
    "Orson Goes on Vacation",
    "Wedding Bell Blues",
    "Clean Sweep",
    "Secrets of the Animated Cartoon",
    "How the West Was Lost",
    "Binky Gets Cancelled...Again!",
    "Orson's Diner",
    "Flat Tired",
    "Return of the Buddy Bears",
    "Much Ado About Lanolin",
    "Reigning Cats and Dogs",
    "Fit for a King",
    "Ben Hog",
    "Dessert in the Desert",
    "The Hound of the Arbuckles",
    "Read Alert",
    "Urban Arbuckle",
    "Odielocks and the Three Cats",
    "Quack to the Future",
    "Beddy Buy",
    "Count Lasagna",
    "Mystery Guest",
    "Rodent Rampage",
    "Feline Felon",
    "The Legal Eagle",
    "The Cactus Saga",
    "D.J. Jon",
    "Cornfinger",
    "Five Minute Warning",
    "Wonderful World",
    "Orson Awards",
    "The Garfield Workout",
    "All Things Fat and Small",
    "Robin Hog",
    "Hare Replacement",
    "Stick to It",
    "Orson in Wonderland",
    "For Cats Only",
    "Mistakes Will Happen",
    "The Well Dweller",
    "The Wise Man",
    "Star Struck",
    "Election Daze",
    "Dirty Business",
  ];
  /** TMDB's air dates: six shorts a Saturday from 09-15, three on 11-03 and 11-10, six on 11-17. */
  const dates = [
    ...["09-15", "09-22", "09-29", "10-06", "10-13", "10-20", "10-27"].flatMap((d) =>
      Array<string>(6).fill(d),
    ),
    ...Array<string>(3).fill("11-03"),
    ...Array<string>(3).fill("11-10"),
    ...Array<string>(6).fill("11-17"),
  ].map((d, i) => (i === 51 ? `1991-${d}` : `1990-${d}`));
  const s3 = (titles: readonly string[] = zh, runtimeMinutes = 7): SeasonEpisode[] =>
    titles.map((title, i) => ({ episode: i + 1, title, airDate: dates[i]!, runtimeMinutes }));
  const coverage = (
    info: CollectionInfo,
    {
      baseline = "douban",
      episodes = s3(),
    }: { baseline?: "tmdb" | "douban"; episodes?: SeasonEpisode[] } = {},
  ) => wholeSeasonCoverage("4606", "加菲猫和他的朋友们", 3, 1990, episodes, info, baseline);

  test("the samples", () => {
    expect(zh).toHaveLength(54);
    expect(en).toHaveLength(54);
    expect(dates.slice(48)).toEqual([
      "1990-11-17",
      "1990-11-17",
      "1990-11-17",
      "1991-11-17",
      "1990-11-17",
      "1990-11-17",
    ]);
    const labels = finaleCollection(key).featureEpisodes.map((ep) => ep.title);
    expect(labels).toHaveLength(18);
    // Entry i names short 3i − 2 where TMDB's Chinese title is the platform's.
    expect([labels[13], labels[16], labels[17]]).toEqual([zh[39], zh[48], zh[51]]);
  });

  test.each(["douban", "tmdb"] as const)(
    "Youku's collection reaches the finale (%s)",
    (baseline) => {
      expect(coverage(finaleCollection(key), { baseline })).toBeNull();
    },
  );

  test("a catalog naming the shorts in English only does not reach it by count and length", () => {
    // Counts and lengths alone have placed stories wrongly three ways over (#449): names must
    // anchor where each entry's shorts begin.
    expect(coverage(finaleCollection(key), { episodes: s3(en) })).toBe("season_finale_unverified");
  });

  test("seventeen entries do not", () => {
    const short = finaleCollection(key, { map: (row) => (row[0] === "明星罢演" ? null : row) });
    expect(coverage(short)).toBe("season_finale_unverified");
    expect(coverage(short, { baseline: "tmdb" })).toBe("season_finale_unverified");
    expect(coverage(short, { episodes: s3(en) })).toBe("season_finale_unverified");
  });

  test("entries one short long do not", () => {
    const single = finaleCollection(key, { map: ([label, , airDate]) => [label!, 420, airDate!] });
    expect(coverage(single)).toBe("season_finale_unverified");
    expect(coverage(single, { baseline: "tmdb" })).toBe("season_finale_unverified");
    expect(coverage(single, { episodes: s3(en) })).toBe("season_finale_unverified");
  });

  test("a last entry naming E49 rather than one of the last three does not", () => {
    const off = finaleCollection(key, {
      map: (row) => (row[0] === "明星罢演" ? ["可能犯错误", row[1]!, row[2]!] : row),
    });
    expect(coverage(off)).toBe("season_finale_unverified");
    expect(coverage(off, { baseline: "tmdb" })).toBe("season_finale_unverified");
  });

  test("an earlier entry naming a short other than its first does not", () => {
    // Entry 14 labelled 「加菲锻炼法」, E42: not the first of E40–E42.
    const off = finaleCollection(key, {
      map: (row) => (row[0] === "世界真奇妙" ? ["加菲锻炼法", row[1]!, row[2]!] : row),
    });
    expect(coverage(off)).toBe("season_finale_unverified");
  });

  test("dates long after the season count as uploads only where the title names it", () => {
    const untitled = finaleCollection(key, { title: "加菲猫和他的朋友们" });
    expect(coverage(untitled)).toBe("season_finale_unverified");
    expect(coverage(finaleCollection(key, { title: "加菲猫和他的朋友们 第二季" }))).toBe(
      "season_finale_unverified",
    );
    expect(coverage(untitled, { baseline: "tmdb" })).toBeNull();
  });

  /** Ten or six shorts on two broadcasts, labelled with stories the catalog names in Chinese. */
  const stories = [
    "猫咪的午后",
    "邮差的烦恼",
    "院子里的鸭子",
    "雨天的约会",
    "冰箱失窃案",
    "月光下的晚餐",
    "农场的早晨",
    "迷路的小狗",
    "神秘的包裹",
    "最后的派对",
  ];
  const shorts = (
    count: number,
    airDates: (i: number) => string,
    { named = true, runtimes = [] as readonly number[] } = {},
  ): SeasonEpisode[] =>
    Array.from({ length: count }, (_, i) => ({
      episode: i + 1,
      title: named ? stories[i]! : `Episode ${i + 1}`,
      airDate: airDates(i),
      runtimeMinutes: runtimes[i] ?? 7,
    }));
  const broadcasts = (
    labels: readonly string[],
    minutes: readonly number[],
    airDates: readonly string[],
  ): CollectionInfo => ({
    namespace: "youku",
    canonicalId: "placeholder-shorts",
    title: "加菲猫和他的朋友们 第三季",
    year: 2026,
    mediaType: "tv",
    featureEpisodeCount: labels.length,
    featureEpisodes: labels.map((title, i) => ({
      index: i + 1,
      title,
      durationSeconds: minutes[i]! * 60,
      airDate: airDates[i]!,
    })),
  });
  const check = (episodes: SeasonEpisode[], info: CollectionInfo) =>
    wholeSeasonCoverage("4606", "加菲猫和他的朋友们", 3, 2026, episodes, info, "tmdb");

  test("a catalog whose finale has yet to air does not reach it", () => {
    // Six shorts, the last three scheduled after the check (2026-12-11), against two broadcasts
    // of three, each labelled with its first short.
    const labels = [stories[0]!, stories[3]!];
    const upcoming = shorts(6, (i) => (i < 3 ? "2026-11-27" : "2026-12-18"));
    expect(check(upcoming, broadcasts(labels, [21, 21], ["2026-11-27", "2026-11-27"]))).toBe(
      "season_finale_unverified",
    );
    // Once the finale has aired, the names place the shorts.
    const aired = shorts(6, (i) => (i < 3 ? "2026-11-20" : "2026-11-27"));
    const info = broadcasts(labels, [21, 21], ["2026-11-20", "2026-11-27"]);
    expect(check(aired, info)).toBeNull();
    // Placeholder catalog titles name nothing: counts and lengths alone do not suffice.
    const unnamed = shorts(6, (i) => (i < 3 ? "2026-11-20" : "2026-11-27"), { named: false });
    expect(check(unnamed, info)).toBe("season_finale_unverified");
  });

  test("shorts of uneven length leave the stories each entry holds unknown", () => {
    const uneven = s3().map((ep, i) => (i === 10 ? { ...ep, runtimeMinutes: 14 } : ep));
    expect(coverage(finaleCollection(key), { episodes: uneven })).toBe("season_finale_unverified");
  });

  test("a last entry a story short of the ones left does not reach the finale", () => {
    // Ten 7-minute stories against two broadcasts: 35 minutes runs five, but 28 runs four, not the
    // five left, however close it comes to a fifth under five stories' runtime.
    const episodes = shorts(10, (i) => (i < 5 ? "2026-11-20" : "2026-11-27"));
    const run = (minutes: readonly number[]) =>
      check(
        episodes,
        broadcasts([stories[0]!, stories[5]!], minutes, ["2026-11-20", "2026-11-27"]),
      );
    expect(run([35, 35])).toBeNull();
    expect(run([35, 28])).toBe("season_finale_unverified");
    expect(run([28, 35])).toBe("season_finale_unverified");
  });

  test("each entry runs its own stories, not five of the season's typical one", () => {
    // Codex's case (#449): 32 minutes fits E6–E9 at 8 minutes each but leaves out E10, though it
    // passes as five 7-minute stories.
    const runtimes = [7, 7, 7, 7, 7, 8, 8, 8, 8, 7];
    const airDates = (i: number) => (i < 5 ? "2026-11-20" : "2026-11-27");
    const dated = ["2026-11-20", "2026-11-27"];
    const placeholders = shorts(10, airDates, { named: false, runtimes });
    const generic = broadcasts(["猫咪的午后", "月光下的晚餐"], [35, 32], dated);
    expect(check(placeholders, generic)).toBe("season_finale_unverified");
    const named = shorts(10, airDates, { runtimes });
    const labelled = (minutes: readonly number[]) =>
      broadcasts([stories[0]!, stories[5]!], minutes, dated);
    expect(check(named, labelled([35, 32]))).toBe("season_finale_unverified");
    expect(check(named, labelled([35, 39]))).toBeNull();
  });
});

// #461: TMDB names 极限挑战 (tmdb:tv:89620) S2's episodes by theme (「与你同行」 … 「欢乐颂」), iQIYI
// 203906701 labels the same broadcasts 「第1期(一)」 … 「第12期(三)」 with no length, and a 第13期
// TMDB leaves out (555707fc, counted on Douban); TMDB names 青春环游记 (tmdb:tv:106938) S5's
// 「第1期：…」 … 「第12期：…」, Youku aafcaf51e96048638306 gives each broadcast an editorial title
// alone among 春游精编版 and 会员版 cuts (d6ea1681). Neither names what the other does, but each
// TMDB episode airs the same day as the platform's broadcast of it. Titles, dates and runtimes are
// TMDB's and the collections' as reviewed.
describe("season coverage by air dates alone (#461)", () => {
  const catalog = (rows: readonly (readonly [string, string, number | null])[]): SeasonEpisode[] =>
    rows.map(([title, airDate, runtime], i) => ({
      episode: i + 1,
      title,
      airDate,
      ...(runtime ? { runtimeMinutes: runtime } : {}),
    }));
  const jixian = catalog([
    ["与你同行", "2016-04-17", 82],
    ["真‧三国无双", "2016-04-24", 86],
    ["说走就走的旅行", "2016-05-01", 86],
    ["百元的幸福", "2016-05-08", 82],
    ["花样男子", "2016-05-15", 80],
    ["纵贯线", "2016-05-22", 82],
    ["继承者们2", "2016-05-29", 81],
    ["笑容保卫战", "2016-06-05", 81],
    ["龟兔赛跑", "2016-06-12", 85],
    ["暗战", "2016-06-19", 86],
    ["漫步人生路", "2016-06-26", 86],
    ["欢乐颂", "2016-07-03", 109],
  ]);
  const qinghuan = catalog([
    ["第1期：刘宪华冲阿Sa比爱心鼻孔", "2024-05-18", 113],
    ["第2期：黄子弘凡掏红内裤看懵杨迪", "2024-05-25", 112],
    ["第3期：杨迪学胡歌冲阿Sa放电", "2024-06-01", 111],
    ["第4期：杨迪唱阿Sa金曲被揍？", "2024-06-08", 107],
    ["第5期：徐明浩黄子弘凡扭脖学马叫", "2024-06-15", 107],
    ["第6期：阿Sa贝壳扮相绝美", "2024-06-22", 92],
    ["第7期：杨迪人脸雕塑看懵苏醒", "2024-06-29", 97],
    ["第8期：徐明浩27秒独舞帅炸", "2024-07-06", 97],
    ["第9期：杨迪黄子弘凡拿骰子踢球", "2024-07-13", 101],
    ["第10期：刘宪华傅园慧反复落水", "2024-07-20", 115],
    ["第11期：杨迪金晨对跳孔雀舞", "2024-07-27", 116],
    ["第12期：全员报到青环大学，开启人气王争夺赛", "2024-08-03", 117],
  ]);
  const iqiyi = "iqiyi:203906701";
  const youku = "youku:aafcaf51e96048638306";
  const jixianCoverage = (
    info: CollectionInfo,
    { baseline = "douban", episodes = jixian } = {} as {
      baseline?: "tmdb" | "douban";
      episodes?: SeasonEpisode[];
    },
  ) => wholeSeasonCoverage("89620", "极限挑战", 2, 2016, episodes, info, baseline);
  const qinghuanCoverage = (
    info: CollectionInfo,
    { baseline = "tmdb", episodes = qinghuan } = {} as {
      baseline?: "tmdb" | "douban";
      episodes?: SeasonEpisode[];
    },
  ) => wholeSeasonCoverage("106938", "青春环游记", 5, 2024, episodes, info, baseline);
  /** A date `days` later. */
  const shifted = (date: unknown, days: number) =>
    new Date(Date.parse(String(date)) + days * 86_400_000).toISOString().slice(0, 10);

  test("the samples", () => {
    const jixianEntries = finaleCollection(iqiyi).featureEpisodes;
    expect(jixianEntries).toHaveLength(27);
    expect(jixianEntries.slice(22, 25).map((ep) => [ep.title, ep.airDate])).toEqual([
      ["第12期(一)", "2016-07-03"],
      ["第12期(二)", "2016-07-03"],
      ["第12期(三)", "2016-07-03"],
    ]);
    expect(jixianEntries.every((ep) => !ep.durationSeconds)).toBe(true);
    const qinghuanEntries = finaleCollection(youku).featureEpisodes;
    expect(qinghuanEntries).toHaveLength(36);
    expect(
      qinghuanEntries.slice(33).map((ep) => [ep.title, ep.durationSeconds, ep.airDate]),
    ).toEqual([
      ["青环大学毕业季！黄子弘凡公开秘密", 7005, "2024-08-03"],
      ["春游精编版：刘敏涛掉线气疯杨迪，沈腾探班范丞丞笑点密集", 1653, "2024-08-03"],
      ["会员版：爱看多唠！刘宪华徐明浩手挽手聊天", 1309, "2024-08-05"],
    ]);
  });

  test.each(["douban", "tmdb"] as const)("iQIYI's 极限挑战 reaches 欢乐颂 (%s)", (baseline) => {
    expect(jixianCoverage(finaleCollection(iqiyi), { baseline })).toBeNull();
  });

  test.each(["tmdb", "douban"] as const)("Youku's 青春环游记 reaches 第12期 (%s)", (baseline) => {
    expect(qinghuanCoverage(finaleCollection(youku), { baseline })).toBeNull();
  });

  test("a platform dating each broadcast the day after still lines up", () => {
    const nextDay = finaleCollection(youku, {
      map: ([label, seconds, date]) => [label!, seconds!, shifted(date, 1)],
    });
    expect(qinghuanCoverage(nextDay)).toBeNull();
  });

  test("a platform dating each broadcast the day before still lines up, lengths unknown", () => {
    // iQIYI gives no lengths, so its finale's parts settle by date: a day early is within tolerance.
    const dayBefore = finaleCollection(iqiyi, {
      map: ([label, longTitle, seconds, date]) => [label!, longTitle!, seconds!, shifted(date, -1)],
    });
    expect(jixianCoverage(dayBefore)).toBeNull();
    expect(jixianCoverage(dayBefore, { baseline: "tmdb" })).toBeNull();
  });

  test("a collection stopping at the penultimate broadcast does not", () => {
    const iqiyiShort = finaleCollection(iqiyi, {
      map: (row) => (String(row[0]).startsWith("第12期") ? null : row),
    });
    expect(jixianCoverage(iqiyiShort)).toBe("season_finale_unverified");
    expect(jixianCoverage(iqiyiShort, { baseline: "tmdb" })).toBe("season_finale_unverified");
    const youkuShort = finaleCollection(youku, {
      map: (row) => (row[0] === "青环大学毕业季！黄子弘凡公开秘密" ? null : row),
    });
    expect(qinghuanCoverage(youkuShort)).toBe("season_finale_unverified");
    expect(qinghuanCoverage(youkuShort, { baseline: "douban" })).toBe("season_finale_unverified");
  });

  test("another season's collection, dated a year, a week or two days apart, does not", () => {
    // A week early puts iQIYI's 第2期 … 第13期 on the catalog's dates: labelled with the wrong
    // installments, they are another numbering.
    for (const days of [365, 7, -7, 2]) {
      const iqiyiOff = finaleCollection(iqiyi, {
        map: ([label, longTitle, seconds, date]) => [
          label!,
          longTitle!,
          seconds!,
          shifted(date, days),
        ],
      });
      expect(jixianCoverage(iqiyiOff)).toBe("season_finale_unverified");
      expect(jixianCoverage(iqiyiOff, { baseline: "tmdb" })).toBe("season_finale_unverified");
      const youkuOff = finaleCollection(youku, {
        map: ([label, seconds, date]) => [label!, seconds!, shifted(date, days)],
      });
      expect(qinghuanCoverage(youkuOff)).toBe("season_finale_unverified");
    }
  });

  test("a finale day holding only extras or short cuts does not", () => {
    // Youku's finale gone, its 会员版 moved to its day beside the 春游精编版: 22 minutes is no 117.
    const youkuCuts = finaleCollection(youku, {
      map: (row) =>
        row[0] === "青环大学毕业季！黄子弘凡公开秘密"
          ? null
          : String(row[0]).startsWith("会员版：爱看多唠")
            ? [row[0]!, row[1]!, "2024-08-03"]
            : row,
    });
    expect(qinghuanCoverage(youkuCuts)).toBe("season_finale_unverified");
    // iQIYI's 第12期 put up only as 纯享版 cuts.
    const iqiyiCuts = finaleCollection(iqiyi, {
      map: ([label, longTitle, seconds, date]) =>
        String(label).startsWith("第12期")
          ? [`纯享版${label}`, `纯享版：${longTitle}`, seconds!, date!]
          : [label!, longTitle!, seconds!, date!],
    });
    expect(jixianCoverage(iqiyiCuts)).toBe("season_finale_unverified");
  });

  test("a finale broadcast far shorter or longer than the catalog's runtime does not", () => {
    for (const seconds of [3500, 9000]) {
      const off = finaleCollection(youku, {
        map: (row) =>
          row[0] === "青环大学毕业季！黄子弘凡公开秘密" ? [row[0], seconds, row[2]!] : row,
      });
      expect(qinghuanCoverage(off)).toBe("season_finale_unverified");
    }
  });

  test("an unlabelled entry of unknown length stands for no broadcast", () => {
    // Without the finale's runtime, Youku's unlabelled entry could be a cut of any length.
    const unknown = qinghuan.map((ep) =>
      ep.episode === 12 ? { ...ep, runtimeMinutes: undefined } : ep,
    );
    expect(qinghuanCoverage(finaleCollection(youku), { episodes: unknown })).toBe(
      "season_finale_unverified",
    );
    const undurated = finaleCollection(youku, {
      map: (row) => (row[0] === "青环大学毕业季！黄子弘凡公开秘密" ? [row[0], null, row[2]!] : row),
    });
    expect(qinghuanCoverage(undurated)).toBe("season_finale_unverified");
  });

  test("labels of unknown length must cover the installment whole, the finale's settled", () => {
    // A lone 第12期(一) says more parts follow.
    const lone = finaleCollection(iqiyi, {
      map: (row) => (/^第12期\((二|三)\)/u.test(String(row[0])) ? null : row),
    });
    expect(jixianCoverage(lone)).toBe("season_finale_unverified");
    // The same season aired within the month before the check: its finale may yet add parts.
    const days = Math.round((Date.parse("2026-12-06") - Date.parse("2016-07-03")) / 86_400_000);
    const recent = finaleCollection(iqiyi, {
      map: ([label, longTitle, seconds, date]) => [
        label!,
        longTitle!,
        seconds!,
        shifted(date, days),
      ],
    });
    const recentCatalog = jixian.map((ep) => ({ ...ep, airDate: shifted(ep.airDate, days) }));
    expect(wholeSeasonCoverage("89620", "极限挑战", 2, 2026, recentCatalog, recent, "tmdb")).toBe(
      "season_finale_unverified",
    );
  });

  test("labels running against the catalog's order do not", () => {
    // 第12期's parts dated with 第11期 and the other way round.
    const swapped = finaleCollection(iqiyi, {
      map: ([label, longTitle, seconds, date]) => [
        label!,
        longTitle!,
        seconds!,
        date === "2016-07-03" ? "2016-06-26" : date === "2016-06-26" ? "2016-07-03" : date!,
      ],
    });
    expect(jixianCoverage(swapped)).toBe("season_finale_unverified");
  });
});

// #569: TMDB gives every episode of 奔跑吧 (tmdb:tv:98031) S7 its 90-minute slot; Youku
// aa39c1f5feb14478bfd2 lists the same 12 broadcasts under editorial titles, the premiere running 122
// minutes, among 会员版 and 特别版 cuts (3bcbfb88, counted on Douban). Titles, dates and lengths are
// TMDB's zh-CN list and the collection's.
describe("season coverage by air dates against a slot runtime (#569)", () => {
  const names = [
    "城市垃圾",
    "父与子的较量",
    "夜之精灵",
    "中国功夫",
    "南国谜案",
    "欢乐运动会",
  ].concat(["职场特辑", "首播特辑", "石油保卫战", "600人的声音对决", "猫鼠大战", "老友记"]);
  const season = (runtime: (episode: number) => number = () => 90): SeasonEpisode[] =>
    names.map((title, i) => ({
      episode: i + 1,
      title,
      airDate: new Date(Date.parse("2019-04-26") + i * 7 * 86_400_000).toISOString().slice(0, 10),
      runtimeMinutes: runtime(i + 1),
    }));
  const youku = "youku:aa39c1f5feb14478bfd2";
  const premiere = "2019-04-26";
  const finale = "2019-07-12";
  const coverage = (
    info: CollectionInfo,
    baseline: "tmdb" | "douban" = "douban",
    episodes = season(),
  ) => wholeSeasonCoverage("98031", "奔跑吧", 7, 2019, episodes, info, baseline);
  /** The collection with the broadcast of `date` running `seconds`, or left out when null. */
  const withLength = (date: string, seconds: number | null) =>
    finaleCollection(youku, {
      map: (row) => (row[2] !== date ? row : seconds === null ? null : [row[0]!, seconds, date]),
    });

  test.each(["douban", "tmdb"] as const)(
    "Youku's 奔跑吧 第三季 reaches 老友记 (%s)",
    (baseline) => {
      const info = finaleCollection(youku);
      expect(info.featureEpisodes).toHaveLength(25);
      expect(info.featureEpisodes[0]).toMatchObject({ durationSeconds: 7301, airDate: premiere });
      expect(season().at(-1)!.airDate).toBe(finale);
      expect(coverage(info, baseline)).toBeNull();
    },
  );

  test("a broadcast missing, cut short or half as long again does not", () => {
    for (const seconds of [null, 3885, 8200])
      expect(coverage(withLength(premiere, seconds))).toBe("season_finale_unverified");
  });

  test("the finale keeps the narrow window", () => {
    for (const seconds of [null, 3885, 7301])
      expect(coverage(withLength(finale, seconds))).toBe("season_finale_unverified");
  });

  test("runtimes listed per episode keep the narrow window", () => {
    const measured = season((episode) => (episode === 5 ? 91 : 90));
    expect(coverage(finaleCollection(youku), "douban", measured)).toBe("season_finale_unverified");
  });

  test("the first half of the season, or another year's, does not", () => {
    const half = finaleCollection(youku, { map: (row) => (row[2]! < "2019-06-08" ? row : null) });
    expect(coverage(half)).toBe("season_finale_unverified");
    const nextYear = finaleCollection(youku, {
      map: ([label, seconds, date]) => [
        label!,
        seconds!,
        new Date(Date.parse(String(date)) + 364 * 86_400_000).toISOString().slice(0, 10),
      ],
    });
    expect(coverage(nextYear)).toBe("season_finale_unverified");
  });
});

// #469: TMDB lists 密室大逃脱大神版 (tmdb:tv:109096) S8's 上 and 下 of each installment on one date,
// S5's 「真正的朋友（中）」「（下）」 on one date, and S6 closes on 「收官晚宴」; Mango TV's 「大神版」
// collections list each installment as that day's 「大神版第N期：…」 or 「大神版：…」 entries among
// 「Plus版」 cuts and 「超前彩蛋」 extras, the opening 「超前聚会」 (an extra by its name) a week ahead
// on S6, and close on 「收官宴」 (390f4cc1, 929b158d, a21072cc, counted on Douban). S6's
// 「大神版：学园魅影（下）」 is misdated 2024-09-12 by Mango TV. Titles, dates and runtimes are TMDB's
// zh-CN lists and the collections' as reviewed.
describe("season coverage of 大神版 collections by grouped air dates and closing broadcasts (#469)", () => {
  const catalog = (rows: readonly (readonly [string, string, number])[]): SeasonEpisode[] =>
    rows.map(([title, airDate, runtimeMinutes], i) => ({
      episode: i + 1,
      title,
      airDate,
      runtimeMinutes,
    }));
  const s5 = catalog([
    ["超前聚会（上）", "2023-05-31", 57],
    ["超前聚会（下）", "2023-06-07", 85],
    ["深海迷航（上）", "2023-06-14", 90],
    ["深海迷航（下）", "2023-06-21", 96],
    ["陶寨风云（上）", "2023-06-28", 100],
    ["陶寨风云（下）", "2023-07-05", 119],
    ["绝命医院（上）", "2023-07-12", 120],
    ["绝命医院（下）", "2023-07-19", 114],
    ["幽岭传说（上）", "2023-07-26", 101],
    ["幽岭传说（下）", "2023-08-02", 117],
    ["真正的朋友（上）", "2023-08-09", 103],
    ["真正的朋友（中）", "2023-08-16", 87],
    ["真正的朋友（下）", "2023-08-16", 91],
    ["失落的城邦（上）", "2023-08-23", 106],
    ["失落的城邦（下）", "2023-08-30", 90],
    ["收官宴", "2023-09-06", 59],
  ]);
  const s6 = catalog([
    ["超前聚会", "2024-07-25", 122],
    ["筒子楼疑云（上）", "2024-07-31", 100],
    ["筒子楼疑云（下）", "2024-08-08", 121],
    ["禁闭风云（上）", "2024-08-15", 120],
    ["禁闭风云（下）", "2024-08-22", 92],
    ["狸猫书生（上）", "2024-08-29", 93],
    ["狸猫书生（下）", "2024-09-05", 102],
    ["惊悸乐园（上）", "2024-09-12", 105],
    ["惊悸乐园（下）", "2024-09-19", 90],
    ["诡怪车站（上）", "2024-09-26", 113],
    ["诡怪车站（下）", "2024-10-03", 127],
    ["学园魅影（上）", "2024-10-10", 79],
    ["学园魅影（下）", "2024-10-14", 101],
    ["收官晚宴", "2024-10-24", 94],
  ]);
  const s8 = catalog([
    ["超前聚会（上）", "2026-07-08", 45],
    ["超前聚会（下）", "2026-07-08", 52],
    ["绝叫山庄Ⅰ（上）", "2026-07-22", 65],
    ["绝叫山庄Ⅰ（下）", "2026-07-22", 42],
    ["绝叫山庄Ⅱ（上）", "2026-07-29", 75],
    ["绝叫山庄Ⅱ（下）", "2026-07-29", 71],
    ["公馆离情Ⅰ（上）", "2026-08-05", 63],
    ["公馆离情Ⅰ（下）", "2026-08-05", 53],
    ["公馆离情Ⅱ（上）", "2026-08-12", 58],
    ["公馆离情Ⅱ（下）", "2026-08-12", 62],
    ["禁忌学园Ⅰ（上）", "2026-08-19", 62],
    ["禁忌学园Ⅰ（下）", "2026-08-19", 59],
    ["禁忌学园Ⅱ（上）", "2026-08-26", 67],
    ["禁忌学园Ⅱ（下）", "2026-08-26", 64],
    ["云绮织梦Ⅰ（上）", "2026-09-02", 88],
    ["云绮织梦Ⅰ（下）", "2026-09-02", 41],
    ["云绮织梦Ⅱ（上）", "2026-09-09", 55],
    ["云绮织梦Ⅱ（下）", "2026-09-09", 51],
    ["狼来了Ⅰ（上）", "2026-09-16", 68],
    ["狼来了Ⅰ（下）", "2026-09-16", 75],
    ["狼来了Ⅱ（上）", "2026-09-23", 71],
    ["狼来了Ⅱ（下）", "2026-09-23", 52],
    ["友爱之家Ⅰ（上）", "2026-09-30", 76],
    ["友爱之家Ⅰ（下）", "2026-09-30", 54],
    ["友爱之家Ⅱ（上）", "2026-10-07", 77],
    ["友爱之家Ⅱ（下）", "2026-10-07", 49],
    ["收官宴", "2026-10-14", 89],
  ]);
  const samples = {
    5: { key: "mgtv:551774", episodes: s5, year: 2023 },
    6: { key: "mgtv:666692", episodes: s6, year: 2024 },
    8: { key: "mgtv:887373", episodes: s8, year: 2026 },
  } as const;
  const coverage = (
    season: 5 | 6 | 8,
    info: CollectionInfo = finaleCollection(samples[season].key),
    baseline: "tmdb" | "douban" = "douban",
  ) =>
    wholeSeasonCoverage(
      "109096",
      "密室大逃脱大神版",
      season,
      samples[season].year,
      samples[season].episodes,
      info,
      baseline,
    );
  type Row = (string | number | null)[];
  const collection = (season: 5 | 6 | 8, map: (row: Row) => Row | null) =>
    finaleCollection(samples[season].key, { map });
  /** A date `days` later. */
  const shifted = (date: string | number | null | undefined, days: number) =>
    typeof date === "string"
      ? new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)
      : null;
  const closing = (row: Row) => typeof row[1] === "string" && row[1].includes("收官宴");

  test("the samples", () => {
    expect([s5.length, s6.length, s8.length]).toEqual([16, 14, 27]);
    expect(finaleCollection(samples[8].key).featureEpisodes).toHaveLength(52);
    expect(finaleCollection(samples[5].key).featureEpisodes).toHaveLength(40);
    const s6Entries = finaleCollection(samples[6].key).featureEpisodes;
    expect(s6Entries).toHaveLength(39);
    expect(s6Entries.slice(35).map((ep) => [ep.longTitle, ep.airDate])).toEqual([
      ["大神版：学园魅影（下）", "2024-09-12"],
      ["超前彩蛋：密神团跨时空复盘", "2024-10-15"],
      ["Plus版：吴泽林再次被队友放倒", "2024-10-17"],
      ["大神版收官宴：全员回顾名场面", "2024-10-23"],
    ]);
  });

  test.each([
    [8, "douban"],
    [8, "tmdb"],
    [5, "douban"],
    [5, "tmdb"],
    [6, "douban"],
    [6, "tmdb"],
  ] as const)("Mango TV's S%s 大神版 reaches 收官宴 (%s)", (season, baseline) => {
    expect(coverage(season, undefined, baseline)).toBeNull();
  });

  test("the collection's own version prefix is no part of an episode's name", () => {
    const title = "密室大逃脱6 大神版";
    expect(subtitle("大神版：学园魅影（下）", title)).toBe(subtitle("学园魅影（下）", title));
    expect(subtitle("大神版收官宴：全员回顾名场面", title)).toBe("收官宴全员回顾名场面");
    // Another version's cut keeps its prefix: 「Plus版：X」 is not X.
    expect(subtitle("Plus版：学园魅影（下）", title)).not.toBe(subtitle("学园魅影（下）", title));
    // A version the collection's title does not name stays too.
    expect(subtitle("大神版：学园魅影（下）", "密室大逃脱6")).not.toBe(
      subtitle("学园魅影（下）", "密室大逃脱6"),
    );
  });

  test.each([5, 6, 8] as const)("S%s's collection without its 收官宴 does not", (season) => {
    const short = collection(season, (row) => (closing(row) ? null : row));
    expect(coverage(season, short)).toBe("season_finale_unverified");
    expect(coverage(season, short, "tmdb")).toBe("season_finale_unverified");
  });

  test.each([5, 6, 8] as const)(
    "S%s's collection whose finale day holds only Plus版 or 彩蛋 does not",
    (season) => {
      for (const label of ["Plus版：全员回顾名场面", "收官彩蛋：全员回顾名场面"]) {
        const cut = collection(season, (row) =>
          closing(row) ? [row[0]!, label, row[2]!, row[3]!] : row,
        );
        expect(coverage(season, cut)).toBe("season_finale_unverified");
      }
    },
  );

  test.each([5, 6, 8] as const)(
    "S%s's collection dated weeks or a year apart does not",
    (season) => {
      for (const days of [7, -7, 14, 365, -365]) {
        const off = collection(season, ([label, longTitle, seconds, date]) => [
          label!,
          longTitle!,
          seconds!,
          shifted(date, days),
        ]);
        expect(coverage(season, off)).toBe("season_finale_unverified");
      }
    },
  );

  test("a same-day installment missing one of its halves does not line up", () => {
    // S8's 第12期 without its second entry: 49 minutes is not TMDB's 77 + 49.
    const half = collection(8, (row) => (row[1] === "大神版第12期：许愿空间副本" ? null : row));
    expect(coverage(8, half)).toBe("season_finale_unverified");
  });

  test("uneven same-day halves are not met by the upper half alone", () => {
    // Codex on #469: 80- and 15-minute halves sum to 95, which a lone 80-minute 上 meets within
    // the runtime window; each catalog part must be accounted for.
    const episodes: SeasonEpisode[] = [
      { episode: 1, title: "迷雾古堡（上）", airDate: "2026-07-01", runtimeMinutes: 80 },
      { episode: 2, title: "迷雾古堡（下）", airDate: "2026-07-01", runtimeMinutes: 15 },
      { episode: 3, title: "迷雾古堡Ⅱ（上）", airDate: "2026-07-08", runtimeMinutes: 80 },
      { episode: 4, title: "迷雾古堡Ⅱ（下）", airDate: "2026-07-08", runtimeMinutes: 15 },
    ];
    const entry = (index: number, seconds: number, airDate: string, n = 1) => ({
      index,
      title: String(index),
      longTitle: `大神版第${n}期：片段${index}`,
      durationSeconds: seconds,
      airDate,
    });
    const info = (featureEpisodes: CollectionInfo["featureEpisodes"]) => ({
      ...finaleCollection(samples[8].key),
      featureEpisodes,
      featureEpisodeCount: featureEpisodes.length,
    });
    const check = (featureEpisodes: CollectionInfo["featureEpisodes"]) =>
      wholeSeasonCoverage(
        "109096",
        "密室大逃脱大神版",
        8,
        2026,
        episodes,
        info(featureEpisodes),
        "douban",
      );
    expect(check([entry(1, 4800, "2026-07-01", 1), entry(2, 4800, "2026-07-08", 2)])).toBe(
      "season_finale_unverified",
    );
    // Both halves of each present, one to one, line up.
    expect(
      check([
        entry(1, 4800, "2026-07-01", 1),
        entry(2, 900, "2026-07-01", 1),
        entry(3, 4800, "2026-07-08", 2),
        entry(4, 900, "2026-07-08", 2),
      ]),
    ).toBeNull();
  });

  test("entries labelled with one part twice do not stand for both by length", () => {
    // Codex on #469: two 80-minute 「第N期上」 run 80 + 70 to within the window and each fits 上 or
    // 下 by length alone, yet neither is 下; a part label settles which part an entry is.
    const episodes: SeasonEpisode[] = [
      { episode: 1, title: "第1期（上）", airDate: "2026-07-01", runtimeMinutes: 80 },
      { episode: 2, title: "第1期（下）", airDate: "2026-07-01", runtimeMinutes: 70 },
      { episode: 3, title: "第2期（上）", airDate: "2026-07-08", runtimeMinutes: 80 },
      { episode: 4, title: "第2期（下）", airDate: "2026-07-08", runtimeMinutes: 70 },
    ];
    const entry = (index: number, part: string, airDate: string, n: number) => ({
      index,
      title: `第${n}期${part}`,
      longTitle: `第${n}期${part}：片段${index}`,
      durationSeconds: 4800,
      airDate,
    });
    const check = (featureEpisodes: CollectionInfo["featureEpisodes"]) =>
      wholeSeasonCoverage(
        "109096",
        "密室大逃脱大神版",
        8,
        2026,
        episodes,
        {
          ...finaleCollection(samples[8].key),
          featureEpisodes,
          featureEpisodeCount: featureEpisodes.length,
        },
        "douban",
      );
    expect(
      check([
        entry(1, "上", "2026-07-01", 1),
        entry(2, "上", "2026-07-01", 1),
        entry(3, "上", "2026-07-08", 2),
        entry(4, "上", "2026-07-08", 2),
      ]),
    ).toBe("season_finale_unverified");
    // One entry labelled 上 and one naming no part: 下 is not known to be there either.
    const unlabelled = (index: number, airDate: string, n: number) => ({
      ...entry(index, "", airDate, n),
      title: String(index),
      longTitle: `大神版第${n}期：片段${index}`,
    });
    expect(
      check([
        entry(1, "上", "2026-07-01", 1),
        unlabelled(2, "2026-07-01", 1),
        entry(3, "上", "2026-07-08", 2),
        unlabelled(4, "2026-07-08", 2),
      ]),
    ).toBe("season_finale_unverified");
    // Labelled 上 and 下, the same lengths line up.
    expect(
      check([
        entry(1, "上", "2026-07-01", 1),
        entry(2, "下", "2026-07-01", 1),
        entry(3, "上", "2026-07-08", 2),
        entry(4, "下", "2026-07-08", 2),
      ]),
    ).toBeNull();
  });

  test("parts named without an installment number settle a same-day installment's parts", () => {
    // Codex on #469: 「大神版：重播故事（上）」 names its part with no leading 第N期; two 80-minute
    // entries naming 上 must not stand for 80- and 70-minute 上 and 下 by length.
    const episodes: SeasonEpisode[] = [
      { episode: 1, title: "重播故事（上）", airDate: "2026-07-01", runtimeMinutes: 80 },
      { episode: 2, title: "重播故事（下）", airDate: "2026-07-01", runtimeMinutes: 70 },
      { episode: 3, title: "绝叫山庄（上）", airDate: "2026-07-08", runtimeMinutes: 80 },
      { episode: 4, title: "绝叫山庄（下）", airDate: "2026-07-08", runtimeMinutes: 70 },
    ];
    const entry = (index: number, label: string, airDate: string) => ({
      index,
      title: String(index),
      longTitle: label,
      durationSeconds: 4800,
      airDate,
    });
    const check = (featureEpisodes: CollectionInfo["featureEpisodes"]) =>
      wholeSeasonCoverage(
        "109096",
        "密室大逃脱大神版",
        8,
        2026,
        episodes,
        {
          ...finaleCollection(samples[8].key),
          featureEpisodes,
          featureEpisodeCount: featureEpisodes.length,
        },
        "douban",
      );
    expect(
      check([
        entry(1, "大神版：重播故事（上）", "2026-07-01"),
        entry(2, "大神版：重播故事（上）", "2026-07-01"),
        entry(3, "大神版：绝叫山庄（上）", "2026-07-08"),
        entry(4, "大神版：绝叫山庄（上）", "2026-07-08"),
      ]),
    ).toBe("season_finale_unverified");
    // A bare trailing part before a colon counts as named too.
    expect(
      check([
        entry(1, "重播故事上：开场", "2026-07-01"),
        entry(2, "重播故事上：解谜", "2026-07-01"),
        entry(3, "绝叫山庄上：开场", "2026-07-08"),
        entry(4, "绝叫山庄上：解谜", "2026-07-08"),
      ]),
    ).toBe("season_finale_unverified");
    // Named 上 and 下, the same lengths line up.
    expect(
      check([
        entry(1, "大神版：重播故事（上）", "2026-07-01"),
        entry(2, "大神版：重播故事（下）", "2026-07-01"),
        entry(3, "大神版：绝叫山庄【上】", "2026-07-08"),
        entry(4, "绝叫山庄下", "2026-07-08"),
      ]),
    ).toBeNull();
  });

  test("an opening preview the collection does not list cannot be passed over", () => {
    const noPreview = collection(8, (row) => (String(row[1]).startsWith("超前聚会") ? null : row));
    expect(coverage(8, noPreview)).toBe("season_finale_unverified");
    const noPreviews = collection(5, (row) => (String(row[1]).includes("超前聚会") ? null : row));
    expect(coverage(5, noPreviews)).toBe("season_finale_unverified");
  });

  test("one entry of a split preview does not stand for both its parts", () => {
    // S8 with only 「超前聚会上」: the catalog's （下） has no entry of its own.
    const upper = collection(8, (row) => (String(row[1]).startsWith("超前聚会下") ? null : row));
    expect(coverage(8, upper)).toBe("season_finale_unverified");
    // Relabelled as the other part, it does not stand for （下） either.
    const twice = collection(8, (row) =>
      String(row[1]).startsWith("超前聚会下")
        ? [row[0]!, "超前聚会上：重播", row[2]!, row[3]!]
        : row,
    );
    expect(coverage(8, twice)).toBe("season_finale_unverified");
    // S5's previews named without a part stand by their lengths; one alone does not do for both.
    const first = collection(5, (row) => (row[1] === "大神版第2期超前聚会" ? null : row));
    expect(coverage(5, first)).toBe("season_finale_unverified");
  });

  // S6 closes by its titles (closingTitles) whatever its preview; S5 and S8 only by air dates.
  test("a clip of a preview does not stand for it", () => {
    for (const season of [5, 8] as const) {
      const clipped = collection(season, (row) =>
        String(row[1]).includes("超前聚会") ? null : row,
      );
      const info = {
        ...clipped,
        featureEpisodes: [
          ...clipped.featureEpisodes,
          ...[1, 2].map((n) => ({
            index: clipped.featureEpisodes.length + n,
            title: String(clipped.featureEpisodes.length + n),
            longTitle: "超前聚会彩蛋：片段",
            durationSeconds: 1,
            airDate: `${samples[season].year}-01-01`,
          })),
        ],
      };
      info.featureEpisodeCount = info.featureEpisodes.length;
      expect(coverage(season, info)).toBe("season_finale_unverified");
    }
  });

  test.each([5, 8] as const)(
    "S%s's preview must run the catalog's length where both are known",
    (season) => {
      const short = collection(season, (row) =>
        String(row[1]).includes("超前聚会") ? [row[0]!, row[1]!, 600, row[3]!] : row,
      );
      expect(coverage(season, short)).toBe("season_finale_unverified");
    },
  );

  test("previews named without a part are matched to the catalog's together, not each closest", () => {
    // 65 minutes runs closest to the 60-minute （上）, but only 50 → 60 and 65 → 80 list both.
    const episodes = s5.map((ep) =>
      ep.episode === 1
        ? { ...ep, runtimeMinutes: 60 }
        : ep.episode === 2
          ? { ...ep, runtimeMinutes: 80 }
          : ep,
    );
    const lengths: Record<string, number> = {
      大神版第1期超前聚会: 3000,
      大神版第2期超前聚会: 3900,
    };
    const info = collection(5, (row) =>
      typeof row[1] === "string" && row[1] in lengths
        ? [row[0]!, row[1], lengths[row[1]]!, row[3]!]
        : row,
    );
    const check = (catalogEpisodes: readonly SeasonEpisode[]) =>
      wholeSeasonCoverage("109096", "密室大逃脱大神版", 5, 2023, catalogEpisodes, info, "douban");
    expect(check(episodes)).toBeNull();
    // The other way round, 65 minutes is too short for an 85-minute （下）: one is left unlisted.
    expect(
      check(episodes.map((ep) => (ep.episode === 2 ? { ...ep, runtimeMinutes: 85 } : ep))),
    ).toBe("season_finale_unverified");
  });

  test("a 收官宴 far from the catalog's finale date or runtime does not close S6", () => {
    for (const map of [
      (row: (string | number | null)[]) => [row[0]!, row[1]!, row[2]!, "2024-10-27"],
      (row: (string | number | null)[]) => [row[0]!, row[1]!, 2400, row[3]!],
    ]) {
      const off = collection(6, (row) => (closing(row) ? map(row) : row));
      expect(coverage(6, off)).toBe("season_finale_unverified");
    }
  });

  test("an upper half of a split 收官宴 does not close S6 alone", () => {
    // Codex on #469: an 80-minute 「收官宴（上）」 meets a 100-minute 「收官晚宴」 within the window.
    const episodes = s6.map((ep) => (ep.episode === 14 ? { ...ep, runtimeMinutes: 100 } : ep));
    const check = (info: CollectionInfo) =>
      wholeSeasonCoverage("109096", "密室大逃脱大神版", 6, 2024, episodes, info, "douban");
    const upper: Row = ["39", "收官宴（上）：众人欢聚一堂", 4800, "2024-10-23"];
    expect(check(collection(6, (row) => (closing(row) ? upper : row)))).toBe(
      "season_finale_unverified",
    );
    // Both halves, the closing entry the 下, run the finale's length together.
    const both = finaleCollection(samples[6].key, { map: (row) => (closing(row) ? upper : row) });
    const withLower = {
      ...both,
      featureEpisodes: [
        ...both.featureEpisodes,
        {
          index: 40,
          title: "40",
          longTitle: "收官宴（下）：全员回顾名场面",
          durationSeconds: 1200,
          airDate: "2024-10-23",
        },
      ],
      featureEpisodeCount: both.featureEpisodes.length + 1,
    };
    expect(check(withLower)).toBeNull();
    // The 下 alone does not.
    expect(
      check({
        ...withLower,
        featureEpisodes: withLower.featureEpisodes.filter((ep) => ep.longTitle !== upper[1]),
      }),
    ).toBe("season_finale_unverified");
  });

  test("each part of a split preview may be listed by any of its entries", () => {
    // Codex on #469: an unsplit 120-minute 「超前聚会」 against 「超前聚会上」 entries of 20 and 60
    // minutes and a 60-minute 「超前聚会下」: only 60 + 60 lists it.
    const episodes = [
      { episode: 1, title: "超前聚会", airDate: "2026-07-08", runtimeMinutes: 120 },
      ...s8.slice(2).map((ep, i) => ({ ...ep, episode: i + 2 })),
    ];
    const base = collection(8, (row) =>
      String(row[1]).startsWith("超前聚会上")
        ? [row[0]!, row[1]!, 3600, "2026-07-06"]
        : String(row[1]).startsWith("超前聚会下")
          ? [row[0]!, row[1]!, 3600, row[3]!]
          : row,
    );
    const short = {
      index: 0,
      title: "1",
      longTitle: "超前聚会上：抢先看正片",
      durationSeconds: 1200,
      // Beside the 「超前聚会下」, the 60-minute 「超前聚会上」 a day earlier: no day runs 120 minutes.
      airDate: "2026-07-07",
    };
    const info = {
      ...base,
      featureEpisodes: [short, ...base.featureEpisodes].map((ep, i) => ({ ...ep, index: i + 1 })),
      featureEpisodeCount: base.featureEpisodes.length + 1,
    };
    const check = (collectionInfo: CollectionInfo) =>
      wholeSeasonCoverage(
        "109096",
        "密室大逃脱大神版",
        8,
        2026,
        episodes,
        collectionInfo,
        "douban",
      );
    expect(check(info)).toBeNull();
    // With the 60-minute 「超前聚会上」 gone, 20 + 60 is too short.
    expect(
      check({
        ...info,
        featureEpisodes: info.featureEpisodes.filter(
          (ep) => !ep.longTitle?.startsWith("超前聚会上：全员"),
        ),
      }),
    ).toBe("season_finale_unverified");
  });

  test("S6's titles must reach the penultimate episode for 收官宴 to close it", () => {
    const short = collection(6, (row) => (row[1] === "大神版：学园魅影（下）" ? null : row));
    expect(coverage(6, short)).toBe("season_finale_unverified");
  });
});

// #470: TMDB counts each 7-minute short of Q版猫和老鼠 (Tom and Jerry Kids, tmdb:tv:4274) S2 as an
// episode, 39 in all, three a Saturday from 1991-09-14 to 12-07; Tencent mzc00200dbbnexq,
// Bilibili ss39790 and iQIYI 6018349543212201 list the 13 broadcasts of three shorts, 22 minutes
// each, Tencent labelled only 「第NN话」, Bilibili untitled, iQIYI with its first short's name in its
// own translation (「杰瑞·胡德和他的快乐团伙」 for TMDB's 「杰瑞汉和他的欢乐鼠辈们」), dated 2021 (their
// uploads) or not at all (79c1a828, 31a59820, f8d93b60, counted on Douban). Titles, dates and
// runtimes are TMDB's zh-CN list as reviewed.
describe("season coverage of three catalog stories per unnamed platform entry (#470)", () => {
  const titles: readonly (readonly [string, string, number])[] = [
    ["马戏团滑稽戏", "1991-09-14", 7],
    ["谢赫的贵宾犬们", "1991-09-14", 7],
    ["撞头好哥们", "1991-09-14", 7],
    ["肌肉锻炼好哥们", "1991-09-21", 7],
    ["杜皮乐园", "1991-09-21", 7],
    ["灭虫专家又来了", "1991-09-21", 7],
    ["杰瑞的母亲", "1991-09-28", 7],
    ["怯场", "1991-09-28", 7],
    ["汤姆的恐怖", "1991-09-28", 7],
    ["你是谁，小猫咪？", "1991-10-05", 7],
    ["百老汇杜皮", "1991-10-05", 7],
    ["猫咪海盗", "1991-10-05", 7],
    ["父亲节", "1991-10-12", 7],
    ["天空之灾", "1991-10-12", 7],
    ["闪电超级松鼠", "1991-10-12", 7],
    ["音乐鼠", "1991-10-19", 7],
    ["肌肉海滩杜皮", "1991-10-19", 7],
    ["偷鱼企鹅波奇", "1991-10-19", 7],
    ["慢性子安东尼奥", "1991-10-26", 7],
    ["幽灵杜皮", "1991-10-26", 7],
    ["狂野老鼠", "1991-10-26", 7],
    ["抓住那只老鼠", "1991-11-02", 7],
    ["好骑士杜皮", "1991-11-02", 7],
    ["生日惊喜", "1991-11-02", 7],
    ["克莉奥猫特拉", "1991-11-09", 7],
    ["麦克老狼斯坦", "1991-11-09", 7],
    ["追逐学校", "1991-11-09", 7],
    ["佐里托", "1991-11-16", 7],
    ["沉睡的杜皮", "1991-11-16", 7],
    ["难以下咽", "1991-11-16", 7],
    ["小小思想家", "1991-11-23", 7],
    ["说唱老鼠正当红", "1991-11-23", 7],
    ["我的宠物", "1991-11-23", 7],
    ["卡尔布思·卡尔 495", "1991-11-30", 7],
    ["胖子归来", "1991-11-30", 7],
    ["傻瓜好哥们", "1991-11-30", 7],
    ["杰瑞汉和他的欢乐鼠辈们", "1991-12-07", 7],
    ["消灭者杜皮", "1991-12-07", 7],
    ["泰克去远足", "1991-12-07", 7],
  ];
  const s2 = (rows = titles): SeasonEpisode[] =>
    rows.map(([title, airDate, runtimeMinutes], i) => ({
      episode: i + 1,
      title,
      airDate,
      runtimeMinutes,
    }));
  const keys = ["tencent:mzc00200dbbnexq", "bilibili:ss39790", "iqiyi:6018349543212201"] as const;
  const coverage = (
    info: CollectionInfo,
    {
      baseline = "douban",
      episodes = s2(),
    }: { baseline?: "tmdb" | "douban"; episodes?: SeasonEpisode[] } = {},
  ) => wholeSeasonCoverage("4274", "Q版猫和老鼠", 2, 1991, episodes, info, baseline);

  test("the samples", () => {
    expect(titles).toHaveLength(39);
    for (const key of keys) {
      const entries = finaleCollection(key).featureEpisodes;
      expect(entries).toHaveLength(13);
      expect(entries.every((ep) => ep.durationSeconds! > 1320 && ep.durationSeconds! < 1360)).toBe(
        true,
      );
    }
    expect(finaleCollection(keys[2]).featureEpisodes.at(-1)?.title).toBe("杰瑞·胡德和他的快乐团伙");
  });

  test.each(
    keys.flatMap(
      (key) =>
        [
          [key, "douban"],
          [key, "tmdb"],
        ] as const,
    ),
  )("%s reaches the finale (%s)", (key, baseline) => {
    expect(coverage(finaleCollection(key), { baseline })).toBeNull();
  });

  test.each(keys)("%s with twelve entries does not", (key) => {
    const short = finaleCollection(key, {
      map: (row) => (row === finaleCollections[key]!.episodes.at(-1) ? null : row),
    });
    expect(short.featureEpisodes).toHaveLength(12);
    expect(coverage(short)).toBe("season_finale_unverified");
    expect(coverage(short, { baseline: "tmdb" })).toBe("season_finale_unverified");
  });

  test.each(keys)("%s with entries one short long does not", (key) => {
    const single = finaleCollection(key, {
      map: ([label, longTitle, , date]) => [label!, longTitle!, 420, date!],
    });
    expect(coverage(single)).toBe("season_finale_unverified");
  });

  test.each(keys)("%s whose last entry names E34 does not", (key) => {
    const last = finaleCollections[key]!.episodes.at(-1);
    const off = finaleCollection(key, {
      map: (row) => (row === last ? ["卡尔布思·卡尔 495", null, row[2]!, row[3]!] : row),
    });
    expect(coverage(off)).toBe("season_finale_unverified");
  });

  test("an earlier entry naming a short other than its first does not", () => {
    // iQIYI's 7th entry labelled 「幽灵杜皮」, E20: not the first of E19–E21.
    const off = finaleCollection(keys[2], {
      map: (row) =>
        row[0] === "第7集 慢性子安东尼奥" ? ["第7集 幽灵杜皮", null, row[2]!, row[3]!] : row,
    });
    expect(coverage(off)).toBe("season_finale_unverified");
  });

  test.each(keys)("%s titled without the season does not", (key) => {
    expect(coverage(finaleCollection(key, { title: "Q版猫和老鼠" }))).toBe(
      "season_finale_unverified",
    );
    expect(coverage(finaleCollection(key, { title: "Q版猫和老鼠 第三季" }))).toBe(
      "season_finale_unverified",
    );
  });

  test.each(keys)("%s against a season that finished within the year does not", (key) => {
    // The same list aired from 2026-01-10: a season that recent may still be relabelled.
    const recent = s2(
      titles.map(([title, , runtime], i) => [
        title,
        new Date(Date.parse("2026-01-10") + Math.floor(i / 3) * 7 * 86_400_000)
          .toISOString()
          .slice(0, 10),
        runtime,
      ]),
    );
    expect(coverage(finaleCollection(key), { episodes: recent, baseline: "tmdb" })).toBe(
      "season_finale_unverified",
    );
  });

  test("a catalog naming no short proves nothing by counts", () => {
    const placeholders = s2(
      titles.map(([, airDate, runtime], i) => [`第 ${i + 1} 集`, airDate, runtime]),
    );
    for (const key of keys) {
      expect(coverage(finaleCollection(key), { episodes: placeholders })).toBe(
        "season_finale_unverified",
      );
    }
  });

  test("shorts of uneven length leave the stories each entry holds unknown", () => {
    const uneven = s2().map((ep, i) => (i === 10 ? { ...ep, runtimeMinutes: 14 } : ep));
    expect(coverage(finaleCollection(keys[0]), { episodes: uneven })).toBe(
      "season_finale_unverified",
    );
  });
});

describe("search_platform on Bilibili's region-bound index (#595)", () => {
  // Searched from outside mainland China, Bilibili answers 侏罗纪世界3 with nothing, though its
  // licensed collection ss42328 exists.
  const search = (result: unknown[]) =>
    runQueryTool(
      {
        registry: createAdapterRegistry([bilibiliAdapter]),
        outbound: createFakeOutboundClient({
          fetchExternal: async (request) => ({
            status: 200,
            headers: {},
            url: request.url,
            body: JSON.stringify({ code: 0, data: { result } }),
          }),
        }),
        noteTransient: () => {},
        noteSearch: () => {},
      } as unknown as ToolContext,
      "search_platform",
      { platform: "bilibili", keyword: "侏罗纪世界3" },
    ) as Promise<{ results: unknown[]; hint?: string }>;

  test("an empty answer says it does not rule the title out", async () => {
    const empty = await search([]);
    expect(empty.results).toEqual([]);
    expect(empty.hint).toContain("licensed for mainland China only");
  });

  test("an answer with results carries no such hint", async () => {
    const found = await search([{ season_id: 46585, title: "灵笼 第二季", season_type: 4 }]);
    expect(found.results).toHaveLength(1);
    expect(found).not.toHaveProperty("hint");
  });
});
