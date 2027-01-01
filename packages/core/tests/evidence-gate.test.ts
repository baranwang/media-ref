import type { NormalizedSegment } from "@media-ref/client";
import { describe, expect, test } from "vite-plus/test";
import {
  evaluateEvidenceGate,
  evaluateEvidenceGateStep1,
  evaluateEvidenceGateStep2,
  isNonOriginalVariantDescription,
  normalizeTitleForComparison,
  type CatalogEvidence,
  type CollectionInfo,
  type EvidenceGateStep2Evaluator,
} from "../src/index.ts";
import { alignedCatalogSeasons, type MediaNumbering } from "../src/duplicate-merge-policy.ts";
import { splitInstallmentConflicts } from "../src/evidence-gate.ts";
import type { SeasonEpisode } from "../src/season-coverage.ts";
import tanggongyan from "./fixtures/iqiyi/tanggongyan-210339401.json" with { type: "json" };
import placeholderTailTmdbSeason from "./fixtures/variety/placeholder-tail-tmdb-season.json" with { type: "json" };

function makeTvCatalog(overrides: Partial<CatalogEvidence> = {}): CatalogEvidence {
  return {
    namespace: "tmdb",
    canonicalId: "tv:95479",
    mediaType: "tv",
    title: "咒术回战",
    originalTitle: "呪術廻戦",
    aliases: ["Jujutsu Kaisen"],
    year: 2020,
    seasons: [
      { season: 0, episodeCount: 5, airYear: 2020 },
      { season: 1, episodeCount: 24, airYear: 2020 },
    ],
    externalIds: {
      tmdb: "tv:95479",
      imdb: "tt12343534",
      tvdb: "377543",
      trakt: "show:159384",
    },
    ...overrides,
  };
}

function makeBilibiliCollection(overrides: Partial<CollectionInfo> = {}): CollectionInfo {
  return {
    namespace: "bilibili",
    canonicalId: "ss34430",
    title: "咒术回战",
    originalTitle: "呪術廻戦",
    year: 2020,
    mediaType: "tv",
    featureEpisodeCount: 24,
    featureEpisodes: Array.from({ length: 24 }, (_, idx) => ({ index: idx + 1 })),
    ...overrides,
  };
}

describe("Evidence Gate Step 1", () => {
  test("passes immediately when platform and catalog share a consistent fetched external ID", () => {
    const catalog = makeTvCatalog();
    // Even if titles/years differ across locales, a verified shared ID from both sides passes Step 1
    const collection = makeBilibiliCollection({
      title: "Different Localized Title",
      originalTitle: null,
      year: 2021,
      featureEpisodeCount: 12,
      externalIds: {
        imdb: "tt12343534",
      },
    });

    const result = evaluateEvidenceGateStep1(catalog, collection);
    expect(result.decision).toBe("pass");
    expect(result.matchedBy).toBe("shared_id");
    expect(result.matchedSharedIds).toEqual([{ namespace: "imdb", value: "tt12343534" }]);
    expect(result.conflictingSharedIds).toEqual([]);
    expect(result.conflicts).toEqual([]);
  });

  test("routes to needs_review when one shared ID matches but another shared ID conflicts", () => {
    const catalog = makeTvCatalog();
    const collection = makeBilibiliCollection({
      externalIds: {
        imdb: "tt12343534", // matches!
        tvdb: "999999", // conflicts with catalog's 377543!
      },
    });

    const result = evaluateEvidenceGateStep1(catalog, collection);
    expect(result.decision).toBe("needs_review");
    expect(result.matchedBy).toBeNull();
    expect(result.matchedSharedIds).toEqual([{ namespace: "imdb", value: "tt12343534" }]);
    expect(result.conflictingSharedIds).toEqual([
      {
        namespace: "tvdb",
        catalogValue: "377543",
        collectionValue: "999999",
      },
    ]);
    expect(result.conflicts.some((c) => c.code === "shared_id_conflict")).toBe(true);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("routes to needs_review when a single shared ID conflicts even if all 4 metadata fields match", () => {
    const catalog = makeTvCatalog();
    const collection = makeBilibiliCollection({
      externalIds: {
        imdb: "tt99999999",
      },
    });

    const result = evaluateEvidenceGateStep1(catalog, collection);
    expect(result.decision).toBe("needs_review");
    expect(result.conflicts.some((c) => c.code === "shared_id_conflict")).toBe(true);
  });

  test("passes when no shared IDs exist and all 4 fields match (TV and movie)", () => {
    // TV single season
    const tvResult = evaluateEvidenceGateStep1(makeTvCatalog(), makeBilibiliCollection());
    expect(tvResult.decision).toBe("pass");
    expect(tvResult.matchedBy).toBe("four_fields");
    expect(tvResult.fieldChecks).toEqual({
      mediaType: "matched",
      year: "matched",
      title: "matched",
      episodeCount: "matched",
    });

    // Multi-season TV matching Season 2 premiere year and Season 2 episode count
    const multiSeasonCatalog = makeTvCatalog({
      year: 2019,
      seasons: [
        { season: 1, episodeCount: 26, airYear: 2019 },
        { season: 2, episodeCount: 18, airYear: 2021 },
      ],
    });
    const season2Collection = makeBilibiliCollection({
      title: "咒术回战 第二季（中配）",
      year: 2021,
      featureEpisodeCount: 18,
    });
    expect(evaluateEvidenceGateStep1(multiSeasonCatalog, season2Collection).decision).toBe("pass");

    // Multi-season TV combined into a single platform collection (26 + 18 = 44 episodes)
    const combinedCollection = makeBilibiliCollection({
      year: 2019,
      featureEpisodeCount: 44,
    });
    expect(evaluateEvidenceGateStep1(multiSeasonCatalog, combinedCollection).decision).toBe("pass");

    // Movie matching with 1 feature episode
    const movieCatalog = makeTvCatalog({
      canonicalId: "movie:550",
      mediaType: "movie",
      title: "搏击俱乐部",
      originalTitle: "Fight Club",
      year: 1999,
      seasons: [],
      externalIds: { tmdb: "movie:550", imdb: "tt0137523" },
    });
    const movieCollection = makeBilibiliCollection({
      canonicalId: "ss28281",
      mediaType: "movie",
      title: "Fight Club!",
      originalTitle: null,
      year: 1999,
      featureEpisodeCount: 1,
      featureEpisodes: [{ index: 1 }],
    });
    expect(evaluateEvidenceGateStep1(movieCatalog, movieCollection).decision).toBe("pass");
  });

  test("handles title normalization across case, punctuation, whitespace, traditional/simplified, and edition qualifiers without false positives", () => {
    expect(normalizeTitleForComparison("Fight Club")).toBe(
      normalizeTitleForComparison("  fight: club! "),
    );
    expect(normalizeTitleForComparison("咒術迴戰")).toBe(normalizeTitleForComparison("咒术回战"));
    expect(normalizeTitleForComparison("呪術廻戦")).toBe(normalizeTitleForComparison("咒术回战"));

    // Traditional Chinese title matches Simplified Chinese catalog title
    const tradResult = evaluateEvidenceGateStep1(
      makeTvCatalog({ title: "咒术回战", originalTitle: null, aliases: [] }),
      makeBilibiliCollection({ title: "咒術迴戰", originalTitle: null, aliases: [] }),
    );
    expect(tradResult.decision).toBe("pass");

    // False positive checks: sequels, prequels, and distinct subtitles MUST NOT match
    const sequelResult = evaluateEvidenceGateStep1(
      makeTvCatalog({
        canonicalId: "movie:550",
        mediaType: "movie",
        title: "搏击俱乐部",
        originalTitle: null,
        aliases: [],
        year: 1999,
        seasons: [],
      }),
      makeBilibiliCollection({
        mediaType: "movie",
        title: "搏击俱乐部2",
        originalTitle: null,
        aliases: [],
        year: 1999,
        featureEpisodeCount: 1,
      }),
    );
    expect(sequelResult.decision).toBe("needs_review");
    expect(sequelResult.fieldChecks.title).toBe("mismatch");

    const distinctSubtitleResult = evaluateEvidenceGateStep1(
      makeTvCatalog({
        canonicalId: "movie:671",
        mediaType: "movie",
        title: "哈利·波特：魔法石",
        originalTitle: null,
        aliases: [],
        year: 2001,
        seasons: [],
      }),
      makeBilibiliCollection({
        mediaType: "movie",
        title: "哈利·波特：密室",
        originalTitle: null,
        aliases: [],
        year: 2001,
        featureEpisodeCount: 1,
      }),
    );
    expect(distinctSubtitleResult.decision).toBe("needs_review");
    expect(distinctSubtitleResult.fieldChecks.title).toBe("mismatch");
  });

  test("accepts a later season named as the catalog title plus the submitted season number", () => {
    // TMDB tv:68809 「爱情公寓」 season 4 vs iQIYI album 151646701 「爱情公寓4」 (#130)
    const catalog = makeTvCatalog({
      canonicalId: "tv:68809",
      title: "爱情公寓",
      originalTitle: null,
      aliases: ["iPartment"],
      year: 2009,
      seasons: [
        { season: 1, episodeCount: 20, airYear: 2009 },
        { season: 2, episodeCount: 22, airYear: 2011 },
        { season: 3, episodeCount: 24, airYear: 2012 },
        { season: 4, episodeCount: 24, airYear: 2014 },
      ],
      externalIds: { tmdb: "tv:68809" },
    });
    const season = (n: number) => ({
      season: n,
      episodeStart: 1,
      episodeEnd: 24,
      targetEpisodeStart: 1,
      baseline: "tmdb" as const,
      nonLinear: false,
      needsReview: false,
    });
    const check = (title: string, seasons: number[]) =>
      evaluateEvidenceGateStep1(
        catalog,
        makeBilibiliCollection({
          namespace: "iqiyi",
          canonicalId: "151646701",
          title,
          originalTitle: null,
          aliases: [],
          year: 2014,
          featureEpisodeCount: 24,
        }),
        { segments: seasons.map(season) },
      ).fieldChecks.title;

    for (const title of [
      "爱情公寓4",
      "爱情公寓 4",
      "爱情公寓 第四季",
      "爱情公寓第4季",
      "iPartment 4",
    ]) {
      expect(check(title, [4]), title).toBe("matched");
    }
    // Another season's number, no single submitted season, season 1, or an unrelated title
    expect(check("爱情公寓3", [4])).toBe("mismatch");
    expect(check("爱情公寓4", [])).toBe("mismatch");
    expect(check("爱情公寓4", [3, 4])).toBe("mismatch");
    expect(check("爱情公寓1", [1])).toBe("mismatch");
    expect(check("爱情公寓外传4", [4])).toBe("mismatch");
    expect(check("家有儿女4", [4])).toBe("mismatch");
  });

  test("routes to needs_review when any of the 4 fields conflicts or is missing", () => {
    // 1. mediaType conflict
    const badType = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ mediaType: "movie" }),
    );
    expect(badType.decision).toBe("needs_review");
    expect(badType.fieldChecks.mediaType).toBe("mismatch");
    expect(badType.conflicts.some((c) => c.code === "media_type_mismatch")).toBe(true);

    // 1b. mediaType missing
    const missingType = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ mediaType: null }),
    );
    expect(missingType.decision).toBe("needs_review");
    expect(missingType.fieldChecks.mediaType).toBe("missing");

    // 2. year conflict
    const badYear = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ year: 2022 }),
    );
    expect(badYear.decision).toBe("needs_review");
    expect(badYear.fieldChecks.year).toBe("mismatch");
    expect(badYear.conflicts.some((c) => c.code === "year_mismatch")).toBe(true);

    // 2b. year missing
    const missingYear = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ year: null }),
    );
    expect(missingYear.decision).toBe("needs_review");
    expect(missingYear.fieldChecks.year).toBe("missing");
    // An unknown year (Bilibili without its premiere date, #196) is not a conflicting one.
    expect(missingYear.conflicts.map((c) => c.code)).toContain("year_missing");
    expect(missingYear.conflicts.map((c) => c.code)).not.toContain("year_mismatch");

    // 3. title conflict
    const badTitle = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ title: "完全不同的剧", originalTitle: null, aliases: [] }),
    );
    expect(badTitle.decision).toBe("needs_review");
    expect(badTitle.fieldChecks.title).toBe("mismatch");
    expect(badTitle.conflicts.some((c) => c.code === "title_mismatch")).toBe(true);

    // 4. episodeCount conflict
    const badEpisodes = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ featureEpisodeCount: 12 }),
    );
    expect(badEpisodes.decision).toBe("needs_review");
    expect(badEpisodes.fieldChecks.episodeCount).toBe("mismatch");
    expect(badEpisodes.conflicts.some((c) => c.code === "episode_count_mismatch")).toBe(true);

    // 4b. episodeCount missing
    const missingEpisodes = evaluateEvidenceGateStep1(
      makeTvCatalog(),
      makeBilibiliCollection({ featureEpisodeCount: null }),
    );
    expect(missingEpisodes.decision).toBe("needs_review");
    expect(missingEpisodes.fieldChecks.episodeCount).toBe("missing");
  });

  test("ignores submitted IDs — only catalog-fetched and platform-fetched IDs count as evidence", () => {
    const catalog = makeTvCatalog();
    // Platform returned NO externalIds and a conflicting title — even if the submission targeted tmdb:tv:95479
    // or carried untrusted submitted metadata, Step 1 must NOT treat submitted target/fields as shared IDs.
    const collection = makeBilibiliCollection({
      title: "无关合集",
      originalTitle: null,
      aliases: [],
      externalIds: undefined,
    });

    const gate = evaluateEvidenceGate({
      catalog,
      collection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.step1.matchedSharedIds).toEqual([]);
    expect(gate.step1.fieldChecks.title).toBe("mismatch");
  });

  test("records Step 2 conflicts alongside Step 1 conflicts when Step 1 fails", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection({ title: "进击的巨人", originalTitle: null }),
      segments: [
        {
          season: 9,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.step1.decision).toBe("needs_review");
    expect(gate.step2?.conflicts.map((c) => c.code)).toEqual(["segment_season_not_found"]);
    // Step 1 conflicts come first, so the primary conflict code is still Step 1's
    expect(gate.conflicts[0]?.step).toBe(1);
    expect(gate.conflicts.map((c) => c.step)).toContain(2);
    expect(gate.reasons).toHaveLength(gate.conflicts.length);
  });

  test("invokes pluggable Step 2 hook whether or not Step 1 passes", () => {
    let step2Called = 0;
    const step2Hook: EvidenceGateStep2Evaluator = (ctx) => {
      step2Called += 1;
      if (ctx.segments.length === 0) {
        return { decision: "pass", conflicts: [], reasons: [] };
      }
      return {
        decision: "needs_review",
        conflicts: [
          {
            step: 2,
            code: "segment_episode_count_mismatch",
            message: "Step 2 rejected segment count",
          },
        ],
        reasons: ["Step 2 rejected segment count"],
      };
    };

    // When Step 1 fails, Step 2 still runs and is recorded; the verdict stays needs_review
    const failedStep1 = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection({ year: 1999 }),
      segments: [],
      evaluateStep2: step2Hook,
    });
    expect(failedStep1.decision).toBe("needs_review");
    expect(failedStep1.step2).toEqual({ decision: "pass", conflicts: [], reasons: [] });
    expect(step2Called).toBe(1);

    // When Step 1 passes, Step 2 runs and its decision determines final outcome
    const vetoedByStep2 = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection(),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      evaluateStep2: step2Hook,
    });
    expect(step2Called).toBe(2);
    expect(vetoedByStep2.step1.decision).toBe("pass");
    expect(vetoedByStep2.step2?.decision).toBe("needs_review");
    expect(vetoedByStep2.decision).toBe("needs_review");
    expect(vetoedByStep2.conflicts.some((c) => c.step === 2)).toBe(true);
  });
});

describe("Evidence Gate Step 2", () => {
  test("skips Step 2 for movie media", () => {
    const movieCatalog = makeTvCatalog({
      canonicalId: "movie:550",
      mediaType: "movie",
      title: "搏击俱乐部",
      originalTitle: "Fight Club",
      year: 1999,
      seasons: [],
      externalIds: { tmdb: "movie:550", imdb: "tt0137523" },
    });
    const movieCollection = makeBilibiliCollection({
      canonicalId: "ss28281",
      mediaType: "movie",
      title: "搏击俱乐部",
      originalTitle: "Fight Club",
      year: 1999,
      featureEpisodeCount: 1,
      featureEpisodes: [{ index: 1 }],
    });

    const gate = evaluateEvidenceGate({
      catalog: movieCatalog,
      collection: movieCollection,
      segments: [],
      variantDescription: "原声",
    });

    expect(gate.decision).toBe("pass");
    expect(gate.step1.decision).toBe("pass");
    expect(gate.step2).toEqual({
      decision: "pass",
      skipped: true,
      conflicts: [],
      reasons: [],
    });

    // Direct Step 2 call on a movie skips segment verification even if segments were supplied
    const directStep2 = evaluateEvidenceGateStep2({
      catalog: movieCatalog,
      collection: movieCollection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 2,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      step1: gate.step1,
    });
    expect(directStep2.decision).toBe("pass");
    expect(directStep2.skipped).toBe(true);
  });

  test("runs default Step 2 automatically in evaluateEvidenceGate and checks season year, targetEpisodeStart, and episode count", () => {
    const catalog = makeTvCatalog({
      year: 2020,
      seasons: [
        { season: 1, episodeCount: 24, airYear: 2020 },
        { season: 2, episodeCount: 23, airYear: 2023 },
      ],
    });

    // Matching S1 1..24 target 1 -> auto-passes Step 1 & Step 2
    const valid = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "原声",
    });
    expect(valid.decision).toBe("pass");
    expect(valid.step2?.decision).toBe("pass");
    expect(valid.step2?.skipped).toBe(false);

    // Wrong season: S2 collection (2023, 23 eps) erroneously submitted as S1 (2020)
    const wrongSeason = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2023, featureEpisodeCount: 23 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 23,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongSeason.decision).toBe("needs_review");
    expect(wrongSeason.step1.decision).toBe("pass");
    expect(wrongSeason.step2?.decision).toBe("needs_review");
    expect(wrongSeason.step2?.conflicts.some((c) => c.code === "segment_year_mismatch")).toBe(true);

    // Non-existent season (Season 9)
    const missingSeason = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 9,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(missingSeason.decision).toBe("needs_review");
    expect(missingSeason.step2?.conflicts.some((c) => c.code === "segment_season_not_found")).toBe(
      true,
    );

    // Wrong targetEpisodeStart: 2 instead of 1 on a 24-ep collection
    const wrongTargetStart = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 2,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongTargetStart.decision).toBe("needs_review");
    expect(wrongTargetStart.step1.decision).toBe("pass");
    expect(
      wrongTargetStart.step2?.conflicts.some((c) => c.code === "target_episode_start_mismatch"),
    ).toBe(true);

    // Wrong episode count: segment covers 12 eps on a 24-ep collection
    const wrongCount = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongCount.decision).toBe("needs_review");
    expect(wrongCount.step1.decision).toBe("pass");
    expect(
      wrongCount.step2?.conflicts.some((c) => c.code === "segment_episode_count_mismatch"),
    ).toBe(true);

    // Segment episodeEnd exceeds catalog season episodeCount (shared ID passes Step 1)
    const outOfRange = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({
        year: 2020,
        featureEpisodeCount: 30,
        externalIds: { imdb: "tt12343534" },
      }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 30,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(outOfRange.decision).toBe("needs_review");
    expect(outOfRange.step2?.conflicts.some((c) => c.code === "segment_episode_out_of_range")).toBe(
      true,
    );
  });

  test("harmonizes Step 1 and Step 2 for split seasons (e.g. S1 47 eps split into 1..24 and 25..47)", () => {
    const jjkSplitCatalog = makeTvCatalog({
      year: 2020,
      seasons: [{ season: 1, episodeCount: 47, airYear: 2020 }],
    });

    const part1 = evaluateEvidenceGate({
      catalog: jjkSplitCatalog,
      collection: makeBilibiliCollection({
        canonicalId: "ss34430",
        year: 2020,
        featureEpisodeCount: 24,
      }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "原声",
    });
    expect(part1.step1.decision).toBe("pass");
    expect(part1.step2?.decision).toBe("pass");
    expect(part1.decision).toBe("pass");

    const part2 = evaluateEvidenceGate({
      catalog: jjkSplitCatalog,
      collection: makeBilibiliCollection({
        canonicalId: "ss45574",
        year: 2020,
        featureEpisodeCount: 23,
      }),
      segments: [
        {
          season: 1,
          episodeStart: 25,
          episodeEnd: 47,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "原声",
    });
    expect(part2.step1.decision).toBe("pass");
    expect(part2.step2?.decision).toBe("pass");
    expect(part2.decision).toBe("pass");

    // Common mistake: setting targetEpisodeStart to 25 instead of 1 on the second split collection
    const wrongSplitTargetStart = evaluateEvidenceGate({
      catalog: jjkSplitCatalog,
      collection: makeBilibiliCollection({
        canonicalId: "ss45574",
        year: 2020,
        featureEpisodeCount: 23,
      }),
      segments: [
        {
          season: 1,
          episodeStart: 25,
          episodeEnd: 47,
          targetEpisodeStart: 25,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongSplitTargetStart.step1.decision).toBe("pass");
    expect(wrongSplitTargetStart.decision).toBe("needs_review");
    expect(
      wrongSplitTargetStart.step2?.conflicts.some(
        (c) => c.code === "target_episode_start_mismatch",
      ),
    ).toBe(true);
  });

  test("verifies multi-season merged collections by summed episode count, earliest season year, and contiguous target offsets", () => {
    const multiSeasonCatalog = makeTvCatalog({
      year: 2022,
      seasons: [
        { season: 1, episodeCount: 12, airYear: 2022 },
        { season: 2, episodeCount: 12, airYear: 2024 },
      ],
    });

    const mergedCollection = makeBilibiliCollection({
      year: 2022,
      featureEpisodeCount: 24,
    });

    // Valid multi-season merged collection
    const validMerged = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: mergedCollection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 13,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(validMerged.decision).toBe("pass");

    // Reversed input array order still passes when chronological target mapping is contiguous
    const reversedOrder = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: mergedCollection,
      segments: [
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 13,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(reversedOrder.decision).toBe("pass");

    // Wrong year: collection year matches S2 (2024) instead of earliest season S1 (2022)
    const wrongYearMerged = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: makeBilibiliCollection({ year: 2024, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 13,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongYearMerged.decision).toBe("needs_review");
    expect(wrongYearMerged.step2?.conflicts.some((c) => c.code === "segment_year_mismatch")).toBe(
      true,
    );

    // Wrong second segment targetEpisodeStart (overlapping target slot 12 instead of 13)
    const overlappingTarget = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: mergedCollection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 12,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(overlappingTarget.decision).toBe("needs_review");
    expect(
      overlappingTarget.step2?.conflicts.some((c) => c.code === "target_episode_start_mismatch"),
    ).toBe(true);

    // Swapped target starts (S1 mapped to 13, S2 mapped to 1)
    const swappedTargets = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: mergedCollection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 13,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(swappedTargets.decision).toBe("needs_review");
    expect(
      swappedTargets.step2?.conflicts.some((c) => c.code === "target_episode_start_mismatch"),
    ).toBe(true);

    // Summed episode count mismatch (segments cover 12 + 6 = 18 eps, collection has 24 eps)
    const wrongMergedSum = evaluateEvidenceGate({
      catalog: multiSeasonCatalog,
      collection: mergedCollection,
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 12,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: 6,
          targetEpisodeStart: 13,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(wrongMergedSum.decision).toBe("needs_review");
    expect(
      wrongMergedSum.step2?.conflicts.some((c) => c.code === "segment_episode_count_mismatch"),
    ).toBe(true);
  });

  test("checks each season's linear prefix against its own platform positions", () => {
    const broadcasts = Array.from({ length: 20 }, (_, i) => `第${i + 1}期`);
    const episodes = (titles: string[]) =>
      titles.map((title, i) => ({ episode: i + 1, title, airDate: null }));
    const catalog = makeTvCatalog({
      seasons: [
        { season: 1, episodeCount: 13, airYear: 2020 },
        { season: 2, episodeCount: 47, airYear: 2021 },
      ],
      seasonEpisodes: {
        1: episodes(broadcasts.slice(0, 13)),
        2: episodes([...broadcasts.slice(0, 19), ...Array<string>(27).fill("特辑"), "第20期"]),
      },
    });
    const first = {
      season: 1,
      episodeStart: 1,
      episodeEnd: 12,
      targetEpisodeStart: 1,
      baseline: "tmdb" as const,
      nonLinear: false,
      needsReview: false,
    };
    const check = (titles: string[]) =>
      evaluateEvidenceGate({
        catalog,
        collection: makeBilibiliCollection({
          featureEpisodeCount: titles.length,
          featureEpisodes: titles.map((title, i) => ({ index: i + 1, title })),
        }),
        segments: [first, { ...first, season: 2, episodeEnd: 20, targetEpisodeStart: 13 }],
      });

    expect(check([...broadcasts.slice(0, 12), ...broadcasts]).conflicts).toMatchObject([
      {
        code: "partial_segment_spans_full_season",
        message: expect.stringContaining("season 2 episode 47"),
      },
    ]);
    // S1's finale is only in S2's window, and S2's finale is only in S1's window.
    expect(
      check([...broadcasts.slice(0, 11), "第20期", ...broadcasts.slice(0, 19), "20"]).decision,
    ).toBe("pass");
  });

  test("handles open-ended ongoing seasons (episodeEnd: null) in both Step 1 and Step 2", () => {
    const ongoingCatalog = makeTvCatalog({
      year: 2026,
      seasons: [
        { season: 1, episodeCount: 24, airYear: 2026 },
        { season: 2, episodeCount: 12, airYear: 2027 },
      ],
    });

    // Ongoing S1 with 10 aired episodes <= 24 -> auto-passes Step 1 & Step 2
    const ongoingPass = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({ year: 2026, featureEpisodeCount: 10 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(ongoingPass.step1.decision).toBe("pass");
    expect(ongoingPass.step2?.decision).toBe("pass");
    expect(ongoingPass.decision).toBe("pass");

    // Split ongoing S1 (episodeStart 15..null -> max remaining 10 eps) with 8 eps -> pass
    const splitOngoingPass = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({ year: 2026, featureEpisodeCount: 8 }),
      segments: [
        {
          season: 1,
          episodeStart: 15,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(splitOngoingPass.decision).toBe("pass");

    // Split ongoing exceeding remaining episodes (11 > 10) -> needs_review
    const splitOngoingTooMany = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({ year: 2026, featureEpisodeCount: 11 }),
      segments: [
        {
          season: 1,
          episodeStart: 15,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(splitOngoingTooMany.decision).toBe("needs_review");

    // Ongoing season exceeding total season episodeCount (25 > 24) -> needs_review
    const ongoingExceeds = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({
        year: 2026,
        featureEpisodeCount: 25,
        externalIds: { imdb: "tt12343534" },
      }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(ongoingExceeds.decision).toBe("needs_review");
    expect(
      ongoingExceeds.step2?.conflicts.some((c) => c.code === "segment_episode_count_mismatch"),
    ).toBe(true);

    // Ongoing season with wrong targetEpisodeStart (2 instead of 1) -> needs_review
    const ongoingBadTarget = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({ year: 2026, featureEpisodeCount: 10 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 2,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(ongoingBadTarget.decision).toBe("needs_review");
    expect(
      ongoingBadTarget.step2?.conflicts.some((c) => c.code === "target_episode_start_mismatch"),
    ).toBe(true);

    // Multi-season collection where S2 is ongoing (S1 24 eps + S2 5 aired = 29 eps, max 36)
    const multiOngoingPass = evaluateEvidenceGate({
      catalog: ongoingCatalog,
      collection: makeBilibiliCollection({ year: 2026, featureEpisodeCount: 29 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
        {
          season: 2,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 25,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(multiOngoingPass.decision).toBe("pass");
  });

  test("nonLinear season coverage requires fetched feature episodes, the correct year and a verified finale", () => {
    const varietyCatalog = makeTvCatalog({
      seasonEpisodes: {
        1: Array.from({ length: 12 }, (_, i) => ({
          episode: i + 1,
          title: i === 11 ? "雪地收官狂欢夜" : `第${i + 1}集`,
          airDate: null,
        })),
      },
      year: 2023,
      seasons: [
        { season: 1, episodeCount: 12, airYear: 2023 },
        { season: 2, episodeCount: 12, airYear: 2024 },
      ],
    });

    // Mismatched episode count (30 vs 12) + matching season year (2023) -> passes Step 1 & Step 2
    const nonLinearPass = evaluateEvidenceGate({
      catalog: varietyCatalog,
      collection: makeBilibiliCollection({
        year: 2023,
        featureEpisodeCount: 30,
        featureEpisodes: [
          { index: 1, title: "第1集" },
          { index: 2, title: "雪地收官狂欢夜" },
        ],
      }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
          needsReview: false,
        },
      ],
    });
    expect(nonLinearPass.step1.decision).toBe("pass");
    expect(nonLinearPass.step1.fieldChecks.episodeCount).toBe("skipped");
    expect(nonLinearPass.step2?.decision).toBe("pass");
    expect(nonLinearPass.decision).toBe("pass");

    for (const [features, code] of [
      [[], "segment_episode_count_missing"],
      [[{ index: 1, title: "第1集" }], "season_finale_unverified"],
    ] as const) {
      const gate = evaluateEvidenceGate({
        catalog: varietyCatalog,
        collection: makeBilibiliCollection({ year: 2023, featureEpisodes: features }),
        segments: [
          {
            season: 1,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
            needsReview: false,
          },
        ],
      });
      expect(gate.conflicts.map((c) => c.code)).toContain(code);
    }

    // Non-linear segment with wrong season year (S1 2023 against 2024 collection) -> needs_review
    const nonLinearWrongYear = evaluateEvidenceGate({
      catalog: varietyCatalog,
      collection: makeBilibiliCollection({ year: 2024, featureEpisodeCount: 30 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
          needsReview: false,
        },
      ],
    });
    expect(nonLinearWrongYear.step1.decision).toBe("pass");
    expect(nonLinearWrongYear.decision).toBe("needs_review");
    expect(
      nonLinearWrongYear.step2?.conflicts.some((c) => c.code === "segment_year_mismatch"),
    ).toBe(true);

    // Non-linear segment whose episodeStart exceeds season episodeCount -> needs_review
    const nonLinearOutOfRange = evaluateEvidenceGate({
      catalog: varietyCatalog,
      collection: makeBilibiliCollection({ year: 2023, featureEpisodeCount: 30 }),
      segments: [
        {
          season: 1,
          episodeStart: 13,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: true,
          needsReview: false,
        },
      ],
    });
    expect(nonLinearOutOfRange.decision).toBe("needs_review");
    expect(
      nonLinearOutOfRange.step2?.conflicts.some((c) => c.code === "segment_episode_out_of_range"),
    ).toBe(true);
  });

  test.each([
    { episodeEnd: 12, targetEpisodeStart: 1, featureEpisodeCount: 12, conflicts: [] },
    {
      episodeEnd: 12,
      targetEpisodeStart: 2,
      featureEpisodeCount: 12,
      // The S0 finale at position 12 falls inside S1's window.
      conflicts: ["season_finale_unverified", "target_episode_start_mismatch"],
    },
    {
      episodeEnd: 25,
      targetEpisodeStart: 1,
      featureEpisodeCount: 24,
      conflicts: ["segment_episode_out_of_range"],
    },
    {
      episodeEnd: 12,
      targetEpisodeStart: 1,
      featureEpisodeCount: 13,
      // With segments the count is checked against them (Step 2), not as identity (Step 1).
      conflicts: ["segment_episode_count_mismatch"],
    },
  ])(
    "checks a mixed submission's linear span 1..$episodeEnd at position $targetEpisodeStart against $featureEpisodeCount episodes",
    ({ episodeEnd, targetEpisodeStart, featureEpisodeCount, conflicts }) => {
      const gate = evaluateEvidenceGate({
        catalog: makeTvCatalog({
          seasonEpisodes: {
            0: Array.from({ length: 5 }, (_, i) => ({
              episode: i + 1,
              title: i === 4 ? "特别来宾见面会" : `第${i + 1}集`,
              airDate: null,
            })),
          },
        }),
        collection: makeBilibiliCollection({
          featureEpisodeCount,
          featureEpisodes: Array.from({ length: featureEpisodeCount }, (_, i) => ({
            index: i + 1,
            title: i + 1 === featureEpisodeCount ? "特别来宾见面会" : `第${i + 1}集`,
          })),
        }),
        segments: [
          {
            season: 0,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
            needsReview: false,
          },
          {
            season: 1,
            episodeStart: 1,
            episodeEnd,
            targetEpisodeStart,
            baseline: "tmdb",
            nonLinear: false,
            needsReview: false,
          },
        ],
      });
      expect(gate.decision).toBe(conflicts.length ? "needs_review" : "pass");
      expect(gate.conflicts.map((c) => c.code)).toEqual(conflicts);
    },
  );

  test("handles whole-media TV associations, Season 0 specials, and missing Step 2 metadata", () => {
    const catalog = makeTvCatalog({
      year: 2020,
      seasons: [
        { season: 0, episodeCount: 5, airYear: 2021 },
        { season: 1, episodeCount: 24, airYear: 2020 },
        { season: 2, episodeCount: 23, airYear: 2023 },
      ],
    });

    // Whole-media TV with matching premiere year -> pass
    const wholeMediaPass = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 47 }),
      segments: [],
    });
    expect(wholeMediaPass.decision).toBe("pass");

    // Whole-media TV with S2 year (2023) instead of media premiere year (2020) -> needs_review
    const wholeMediaWrongYear = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2023, featureEpisodeCount: 23 }),
      segments: [],
    });
    expect(wholeMediaWrongYear.decision).toBe("needs_review");
    expect(
      wholeMediaWrongYear.step2?.conflicts.some((c) => c.code === "segment_year_mismatch"),
    ).toBe(true);

    // Season 0 specials segment matches S0 airYear (2021) and episodeCount (5) -> pass
    const specialsPass = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({ year: 2021, featureEpisodeCount: 5 }),
      segments: [
        {
          season: 0,
          episodeStart: 1,
          episodeEnd: 5,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(specialsPass.decision).toBe("pass");

    // Missing catalog season airYear -> needs_review (segment_year_missing)
    const missingAirYear = evaluateEvidenceGate({
      catalog: makeTvCatalog({
        year: 2020,
        seasons: [{ season: 1, episodeCount: 24, airYear: null }],
      }),
      collection: makeBilibiliCollection({ year: 2020, featureEpisodeCount: 24 }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(missingAirYear.decision).toBe("needs_review");
    expect(missingAirYear.step2?.conflicts.some((c) => c.code === "segment_year_missing")).toBe(
      true,
    );

    // Missing collection.featureEpisodeCount for linear segments (shared ID passes Step 1) -> needs_review
    const missingFeatureCount = evaluateEvidenceGate({
      catalog,
      collection: makeBilibiliCollection({
        year: 2020,
        featureEpisodeCount: null,
        featureEpisodes: [],
        externalIds: { imdb: "tt12343534" },
      }),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
    });
    expect(missingFeatureCount.decision).toBe("needs_review");
    expect(
      missingFeatureCount.step2?.conflicts.some((c) => c.code === "segment_episode_count_missing"),
    ).toBe(true);
  });

  test("routes non-original variants marked as setDefaultVariant=true to needs_review while allowing original, neutral, or non-default variants", () => {
    // Non-original descriptions (dubs, alternate cuts, simplified & traditional Chinese, English)
    for (const label of [
      "中配",
      "国配",
      "國配",
      "配音",
      "配音版",
      "粤语",
      "粵語版",
      "台配",
      "臺配",
      "英语配音",
      "日配",
      "国语版",
      "dub",
      "English Dub",
      "dubbed",
      "Director's Cut",
      "导演剪辑版",
      "導演剪輯版",
      "删减版",
      "精编版",
      "解说版",
      "原声导演剪辑版",
    ]) {
      expect(isNonOriginalVariantDescription(label), `expected non-original: ${label}`).toBe(true);
    }

    // Original or neutral descriptions
    for (const label of [
      "原声",
      "原声版",
      "原版",
      "日语原声",
      "粤语原声",
      "国语原声",
      "original",
      "Original Audio",
      "sub",
      "中字",
      "标准版",
      "正片",
      "",
      null,
      undefined,
    ]) {
      expect(isNonOriginalVariantDescription(label), `expected original/neutral: ${label}`).toBe(
        false,
      );
    }

    // TV submission marking "中配" as default -> needs_review (non_original_default_variant)
    const dubDefaultTv = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection(),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "中配",
      setDefaultVariant: true,
    });
    expect(dubDefaultTv.step1.decision).toBe("pass");
    expect(dubDefaultTv.decision).toBe("needs_review");
    expect(
      dubDefaultTv.step2?.conflicts.some((c) => c.code === "non_original_default_variant"),
    ).toBe(true);

    // Movie submission marking "中配" as default -> ALSO needs_review (non_original_default_variant)
    const dubDefaultMovie = evaluateEvidenceGate({
      catalog: makeTvCatalog({
        canonicalId: "movie:550",
        mediaType: "movie",
        title: "搏击俱乐部",
        originalTitle: "Fight Club",
        year: 1999,
        seasons: [],
      }),
      collection: makeBilibiliCollection({
        canonicalId: "ss28281",
        mediaType: "movie",
        title: "搏击俱乐部",
        originalTitle: "Fight Club",
        year: 1999,
        featureEpisodeCount: 1,
        featureEpisodes: [{ index: 1 }],
      }),
      segments: [],
      variantDescription: "中配",
      setDefaultVariant: true,
    });
    expect(dubDefaultMovie.decision).toBe("needs_review");
    expect(
      dubDefaultMovie.step2?.conflicts.some((c) => c.code === "non_original_default_variant"),
    ).toBe(true);

    // Non-original variant NOT marked as default (setDefaultVariant: false) -> passes
    const dubNonDefault = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection(),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "中配",
      setDefaultVariant: false,
    });
    expect(dubNonDefault.decision).toBe("pass");

    // Original variant marked as default -> passes
    const originalDefault = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection(),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "原声",
      setDefaultVariant: true,
    });
    expect(originalDefault.decision).toBe("pass");

    // Neutral variant marked as default -> passes
    const neutralDefault = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection(),
      segments: [
        {
          season: 1,
          episodeStart: 1,
          episodeEnd: 24,
          targetEpisodeStart: 1,
          baseline: "tmdb",
          nonLinear: false,
          needsReview: false,
        },
      ],
      variantDescription: "标准版",
      setDefaultVariant: true,
    });
    expect(neutralDefault.decision).toBe("pass");
  });
});

describe("a collection whose title marks a dub or recut", () => {
  const segments = [
    {
      season: 1,
      episodeStart: 1,
      episodeEnd: 24,
      targetEpisodeStart: 1,
      baseline: "tmdb" as const,
      nonLinear: false,
      needsReview: false,
    },
  ];
  const codes = (title: string, variantDescription: string | null, workTitle = "咒术回战") =>
    evaluateEvidenceGate({
      catalog: makeTvCatalog({ title: workTitle }),
      collection: makeBilibiliCollection({ title }),
      segments,
      variantDescription,
      setDefaultVariant: true,
    }).conflicts.map((c) => c.code);

  test("is held for review when submitted as the original (降世神通 第二季 中文配音 went live as 原声)", () => {
    expect(codes("咒术回战 中文配音", "原声")).toContain("non_original_collection_title");
    expect(codes("咒术回战 精编版", null)).toContain("non_original_collection_title");
  });

  test("passes as the dub it is, and when the marker is the work's own title", () => {
    expect(codes("咒术回战", "原声")).not.toContain("non_original_collection_title");
    expect(codes("咒术回战 中文配音", "中文配音")).not.toContain("non_original_collection_title");
    expect(codes("我是配音演员", "原声", "我是配音演员")).not.toContain(
      "non_original_collection_title",
    );
  });

  // 优酷「吉伊卡哇 第二季 日配版」(eacd52e924384f22a3de) on tmdb:tv:194916, original title ちいかわ:
  // 日配 on a Japanese work is its original audio (#480).
  const chiikawa = (title: string, originalTitle: string | null, variantDescription = null) =>
    evaluateEvidenceGate({
      catalog: makeTvCatalog({ title: "吉伊卡哇", originalTitle, aliases: [] }),
      collection: makeBilibiliCollection({ namespace: "youku", title, originalTitle: null }),
      segments,
      variantDescription,
      setDefaultVariant: true,
    }).conflicts.map((c) => c.code);

  test("吉伊卡哇 第二季 日配版 on ちいかわ is the original audio, not a dub (#480)", () => {
    expect(chiikawa("吉伊卡哇 第二季 日配版", "ちいかわ")).not.toContain(
      "non_original_collection_title",
    );
  });

  test("a dub marker in another language than the original title's, or an original language the title does not show, is still held (#480)", () => {
    expect(chiikawa("吉伊卡哇 第二季 国配版", "ちいかわ")).toContain(
      "non_original_collection_title",
    );
    expect(chiikawa("吉伊卡哇 第二季 韩配版", "ちいかわ")).toContain(
      "non_original_collection_title",
    );
    // A foreign work's 日配 version submitted as the original.
    expect(chiikawa("小猪佩奇 日配版", "Peppa Pig")).toContain("non_original_collection_title");
    // Kanji alone, or no original title, cannot show the original language.
    expect(chiikawa("咒术回战 日配版", "呪術廻戦")).toContain("non_original_collection_title");
    expect(chiikawa("吉伊卡哇 第二季 日配版", null)).toContain("non_original_collection_title");
    // 韩配 on a Korean original title is its original audio too.
    expect(chiikawa("黑暗荣耀 韩配", "더 글로리")).not.toContain("non_original_collection_title");
  });

  test("a recut marker beside an original-language 日配 is still held (#480)", () => {
    expect(chiikawa("吉伊卡哇 日配版 解说", "ちいかわ")).toContain("non_original_collection_title");
    expect(chiikawa("吉伊卡哇 日配 速看", "ちいかわ")).toContain("non_original_collection_title");
    expect(chiikawa("吉伊卡哇 重剪版", "ちいかわ")).toContain("non_original_collection_title");
  });
});

describe("Evidence Gate rules from the needs_review queue", () => {
  test("诛仙 最终季 matches catalog title 诛仙", () => {
    const result = evaluateEvidenceGateStep1(
      makeTvCatalog({ title: "诛仙", originalTitle: null, aliases: [] }),
      makeBilibiliCollection({ namespace: "tencent", title: "诛仙 最终季", originalTitle: null }),
    );
    expect(result.fieldChecks.title).toBe("matched");
  });

  test("妻子的浪漫旅行2026 matches catalog title 妻子的浪漫旅行, but a trailing single digit still does not", () => {
    const catalog = makeTvCatalog({ title: "妻子的浪漫旅行", originalTitle: null, aliases: [] });
    const withYear = evaluateEvidenceGateStep1(
      catalog,
      makeBilibiliCollection({
        namespace: "mgtv",
        title: "妻子的浪漫旅行2026",
        originalTitle: null,
        year: 2026,
      }),
    );
    expect(withYear.fieldChecks.title).toBe("matched");

    const sequel = evaluateEvidenceGateStep1(
      catalog,
      makeBilibiliCollection({ namespace: "mgtv", title: "妻子的浪漫旅行2", originalTitle: null }),
    );
    expect(sequel.fieldChecks.title).toBe("mismatch");
  });

  test("银翼杀手2049 does not match 银翼杀手: a trailing number that is not the release year is part of the title", () => {
    const original = { title: "银翼杀手", originalTitle: null, aliases: [] };
    const sequel = { title: "银翼杀手2049", originalTitle: null, aliases: [] };
    const result = evaluateEvidenceGateStep1(
      makeTvCatalog({ ...original, year: 1982 }),
      makeBilibiliCollection({ ...sequel, year: 2017 }),
    );
    expect(result.fieldChecks.title).toBe("mismatch");

    const reversed = evaluateEvidenceGateStep1(
      makeTvCatalog({ ...sequel, year: 2017 }),
      makeBilibiliCollection({ ...original, year: 1982 }),
    );
    expect(reversed.fieldChecks.title).toBe("mismatch");
  });

  test("咒术回战 第二季 (TMDB S1 E25–47) compares the collection year with those episodes' air year", () => {
    // TMDB keeps 59 episodes in one season: E1–24 2020, E25–47 2023, E48–59 2026
    const episodeAirYears: Record<number, number> = {};
    for (let ep = 1; ep <= 59; ep += 1) {
      episodeAirYears[ep] = ep <= 24 ? 2020 : ep <= 47 ? 2023 : 2026;
    }
    const catalog = makeTvCatalog({
      year: 2020,
      seasons: [{ season: 1, episodeCount: 59, airYear: 2020 }],
      episodeAirYears: { 1: episodeAirYears },
    });
    const segments = [
      {
        season: 1,
        episodeStart: 25,
        episodeEnd: 47,
        targetEpisodeStart: 1,
        baseline: "tmdb" as const,
        nonLinear: false,
        needsReview: false,
      },
    ];
    const season2 = makeBilibiliCollection({
      canonicalId: "ss45574",
      title: "咒术回战 第二季",
      year: 2023,
      featureEpisodeCount: 23,
    });

    const result = evaluateEvidenceGate({ catalog, collection: season2, segments });
    expect(result.step1.fieldChecks.year).toBe("matched");
    expect(result.step2?.decision).toBe("pass");
    expect(result.decision).toBe("pass");

    // The same episodes listed under the season premiere year are now the wrong year
    const wrongYear = evaluateEvidenceGate({
      catalog,
      collection: { ...season2, year: 2020 },
      segments,
    });
    expect(wrongYear.decision).toBe("needs_review");
    expect(wrongYear.step2?.conflicts.map((c) => c.code)).toContain("segment_year_mismatch");
  });
});

describe("Evidence Gate: episode count is a parameter of the mapping", () => {
  // 古乐风华录 on Tencent the day before its premiere: right title, year and type, no episodes yet.
  const openSeason1 = [
    {
      season: 1,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "tmdb" as const,
      nonLinear: false,
      needsReview: false,
    },
  ];
  const empty = makeBilibiliCollection({ featureEpisodeCount: 0, featureEpisodes: [] });

  test("an empty collection passes for an open-ended season that has not premiered", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog({ unairedSeasons: [1] }),
      collection: empty,
      segments: openSeason1,
    });
    expect(gate.step1.fieldChecks.episodeCount).toBe("skipped");
    expect(gate.conflicts).toEqual([]);
    expect(gate.decision).toBe("pass");
  });

  test("an empty collection of an aired season goes to review as a count mismatch", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: empty,
      segments: openSeason1,
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.conflicts.map((c) => c.code)).toEqual(["segment_episode_count_mismatch"]);
  });

  test("a finite range claims positions an empty collection does not hold, even before the premiere", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog({ unairedSeasons: [1] }),
      collection: empty,
      segments: [{ ...openSeason1[0]!, episodeEnd: 24 }],
    });
    expect(gate.conflicts.map((c) => c.code)).toEqual(["segment_episode_count_mismatch"]);
  });

  test("an unknown count (null) never passes, premiered or not", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog({ unairedSeasons: [1] }),
      collection: makeBilibiliCollection({ featureEpisodeCount: null, featureEpisodes: [] }),
      segments: openSeason1,
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.conflicts.map((c) => c.code)).toEqual(["segment_episode_count_missing"]);
  });

  test("a short collection passes on an open end without a Step 1 count check", () => {
    const gate = evaluateEvidenceGate({
      catalog: makeTvCatalog(),
      collection: makeBilibiliCollection({
        featureEpisodeCount: 10,
        featureEpisodes: Array.from({ length: 10 }, (_, i) => ({ index: i + 1 })),
      }),
      segments: openSeason1,
    });
    expect(gate.step1.fieldChecks.episodeCount).toBe("skipped");
    expect(gate.decision).toBe("pass");
  });
});

describe("Evidence Gate Step 2: extras between feature episodes", () => {
  const pad = (n: number) => String(n).padStart(3, "0");
  // 灵笼 第一季 on Bilibili: 中章 between 006 and 007, then 终章上下 and 特别篇 (TMDB season 0).
  const linglongTitles = [
    ...[1, 2, 3, 4, 5, 6].map(pad),
    "中章",
    ...[7, 8, 9, 10, 11, 12].map(pad),
    "终章上",
    "终章下",
    "特别篇",
  ];
  const entries = (titles: readonly string[], durationSeconds = 1500) =>
    titles.map((title, i) => ({ index: i + 1, title, durationSeconds }));
  const seg = (episodeStart: number, episodeEnd: number | null, targetEpisodeStart: number) => ({
    season: 1,
    episodeStart,
    episodeEnd,
    targetEpisodeStart,
    baseline: "tmdb" as const,
    nonLinear: false,
    needsReview: false,
  });
  const catalogOf = (title: string, year: number, counts: Record<number, number>) =>
    makeTvCatalog({
      title,
      originalTitle: title,
      aliases: [],
      year,
      seasons: Object.entries(counts).map(([season, episodeCount]) => ({
        season: Number(season),
        episodeCount,
        airYear: year,
      })),
      externalIds: {},
    });
  const collectionOf = (
    title: string,
    year: number,
    featureEpisodes: CollectionInfo["featureEpisodes"],
  ) =>
    makeBilibiliCollection({
      title,
      originalTitle: null,
      year,
      featureEpisodeCount: featureEpisodes.length,
      featureEpisodes,
    });
  const linglong = (segments: ReturnType<typeof seg>[], titles = linglongTitles) =>
    evaluateEvidenceGate({
      catalog: catalogOf("灵笼", 2019, { 0: 4, 1: 12 }),
      collection: collectionOf("灵笼", 2019, entries(titles)),
      segments,
    });
  const codes = (gate: ReturnType<typeof evaluateEvidenceGate>) =>
    gate.conflicts.map((c) => c.code);

  test("灵笼: episodes 7–12 after 中章 at positions 8–13, finite or open-ended, pass", () => {
    expect(codes(linglong([seg(1, 6, 1), seg(7, 12, 8)]))).toEqual([]);
    expect(linglong([seg(1, 6, 1), seg(7, null, 8)]).decision).toBe("pass");
  });

  test("灵笼: the whole season from position 1 or a split off by one position is still held", () => {
    expect(codes(linglong([seg(1, 12, 1)]))).toEqual(["segment_episode_count_mismatch"]);
    expect(codes(linglong([seg(1, 6, 1), seg(7, 12, 9)]))).toEqual([
      "target_episode_start_mismatch",
      "segment_episode_count_mismatch",
    ]);
    expect(linglong([seg(1, 7, 1), seg(8, 12, 9)]).decision).toBe("needs_review");
  });

  test("an unmapped entry that names no extra, at the usual length, is still held", () => {
    const titles = linglongTitles.map((t) => (t === "中章" ? "觉醒" : t));
    expect(codes(linglong([seg(1, 6, 1), seg(7, 12, 8)], titles))).toEqual([
      "target_episode_start_mismatch",
      "segment_episode_count_mismatch",
    ]);
  });

  test("an unmapped short clip counts as an extra", () => {
    const featureEpisodes = entries(linglongTitles.map((t) => (t === "中章" ? "觉醒" : t))).map(
      (e) => (e.title === "觉醒" ? { ...e, durationSeconds: 210 } : e),
    );
    const gate = evaluateEvidenceGate({
      catalog: catalogOf("灵笼", 2019, { 0: 4, 1: 12 }),
      collection: collectionOf("灵笼", 2019, featureEpisodes),
      segments: [seg(1, 6, 1), seg(7, 12, 8)],
    });
    expect(codes(gate)).toEqual([]);
  });

  // 银魂 on Bilibili: 「01-02」 in one entry, and the list runs on into season 2 (200 entries).
  const ginTamaTitles = [
    "01-02",
    ...Array.from({ length: 199 }, (_, i) => String(i + 3).padStart(2, "0")),
  ];
  const ginTama = (segments: ReturnType<typeof seg>[]) =>
    evaluateEvidenceGate({
      catalog: catalogOf("银魂", 2006, { 0: 11, 1: 49, 2: 50 }),
      collection: collectionOf("银魂", 2006, entries(ginTamaTitles)),
      segments,
    });

  test("银魂: episode 2 inside 「01-02」 and season 2 after the season's last episode pass", () => {
    expect(codes(ginTama([seg(1, 1, 1), seg(3, 49, 2)]))).toEqual([]);
  });

  test("银魂: stopping before the season's last episode leaves season 1 entries unmapped, so it is held", () => {
    expect(codes(ginTama([seg(1, 1, 1), seg(3, 48, 2)]))).toEqual([
      "segment_episode_count_mismatch",
    ]);
    expect(ginTama([seg(1, 1, 1), seg(3, 49, 3)]).decision).toBe("needs_review");
  });

  test("entries numbered past the season's last episode are held when the catalog has no next season", () => {
    const gate = evaluateEvidenceGate({
      catalog: catalogOf("银魂", 2006, { 0: 11, 1: 49 }),
      collection: collectionOf("银魂", 2006, entries(ginTamaTitles)),
      segments: [seg(1, 1, 1), seg(3, 49, 2)],
    });
    expect(codes(gate)).toEqual(["segment_episode_count_mismatch"]);
  });

  // 黑色五叶草 on Bilibili: 171 entries, an 特别篇 at position 64.
  const cloverTitles = [
    ...Array.from({ length: 63 }, (_, i) => `第${i + 1}话`),
    "特别篇 Jump Festa 2018",
    ...Array.from({ length: 107 }, (_, i) => `第${i + 64}话`),
  ];
  const clover = (segments: ReturnType<typeof seg>[]) =>
    evaluateEvidenceGate({
      catalog: catalogOf("黑色五叶草", 2017, { 0: 2, 1: 170 }),
      collection: collectionOf("黑色五叶草", 2017, entries(cloverTitles)),
      segments,
    });

  test("黑色五叶草: skipping the 特别篇 at position 64 passes; skipping position 70 instead is held", () => {
    expect(codes(clover([seg(1, 63, 1), seg(64, 170, 65)]))).toEqual([]);
    expect(clover([seg(1, 69, 1), seg(70, 170, 71)]).decision).toBe("needs_review");
    expect(codes(clover([seg(1, 170, 1)]))).toEqual(["segment_episode_count_mismatch"]);
  });

  test("entries named only by title match the catalog's unique episode titles", () => {
    // 时光代理人: 番外篇 at position 6, then episode 6 at position 7.
    const names = Array.from(
      { length: 11 },
      (_, i) => `委托之${"一二三四五六七八九十"[i] ?? "终"}号案件`,
    );
    const catalog = {
      ...catalogOf("时光代理人", 2021, { 1: 11 }),
      seasonEpisodes: {
        1: names.map((title, i) => ({ episode: i + 1, title, airDate: "2021-04-30" })),
      },
    };
    const gate = (titles: string[]) =>
      evaluateEvidenceGate({
        catalog,
        collection: collectionOf("时光代理人", 2021, entries(titles)),
        segments: [seg(1, 5, 1), seg(6, 11, 7)],
      });
    expect(codes(gate(names.toSpliced(5, 0, "番外篇 比武招亲")))).toEqual([]);
    expect(gate(names.toSpliced(5, 0, "比武招亲大会上")).decision).toBe("needs_review");
    // Off by one: position 7 holds episode 7's title, not episode 6's.
    expect(gate(names.toSpliced(5, 0, "番外篇 比武招亲").toSpliced(6, 1)).decision).toBe(
      "needs_review",
    );
  });
});

describe("Evidence Gate: a film in a genre channel (#227)", () => {
  // 徒手攀岩 (Free Solo, 2018): Bilibili files it under 纪录片 (type 3), one 100-minute entry.
  const freeSolo: CatalogEvidence = {
    namespace: "tmdb",
    canonicalId: "movie:515042",
    mediaType: "movie",
    title: "徒手攀岩",
    originalTitle: "Free Solo",
    year: 2018,
    seasons: [],
    externalIds: { tmdb: "movie:515042" },
  };
  const film = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss48252",
    title: "徒手攀岩",
    year: 2018,
    mediaType: "tv",
    mediaTypeFromGenre: true,
    featureEpisodeCount: 1,
    featureEpisodes: [{ index: 1, title: "1", durationSeconds: 6005 }],
    ...overrides,
  });
  const codes = (collection: CollectionInfo) =>
    evaluateEvidenceGateStep1(freeSolo, collection).conflicts.map((c) => c.code);

  test("one feature-length entry, tv only by its channel: a conflict the review agent may weigh", () => {
    expect(codes(film())).toEqual(["media_type_genre_channel"]);
    // 萤火之森 runs 45 minutes.
    expect(codes(film({ featureEpisodes: [{ index: 1, durationSeconds: 2699 }] }))).toEqual([
      "media_type_genre_channel",
    ]);
  });

  test.each([
    {
      name: "the platform itself calls it a series",
      collection: film({ mediaTypeFromGenre: undefined }),
    },
    {
      name: "a documentary series of several episodes",
      collection: film({
        featureEpisodeCount: 3,
        featureEpisodes: [1, 2, 3].map((index) => ({ index, durationSeconds: 3000 })),
      }),
    },
    {
      // Tencent lists only a chaptered collection's first chapter and leaves the total unknown.
      name: "one listed entry of an unknown total",
      collection: film({ featureEpisodeCount: null }),
    },
    {
      name: "one entry of episode length",
      collection: film({ featureEpisodes: [{ index: 1, durationSeconds: 1500 }] }),
    },
    {
      name: "one entry of unknown length",
      collection: film({ featureEpisodes: [{ index: 1 }] }),
    },
    {
      name: "a recap",
      collection: film({ title: "徒手攀岩 总集篇" }),
    },
    {
      name: "a TV edit",
      collection: film({
        featureEpisodes: [{ index: 1, title: "徒手攀岩 TV版", durationSeconds: 6005 }],
      }),
    },
  ])("$name keeps the media_type_mismatch no review overrides", ({ collection }) => {
    expect(codes(collection)).toContain("media_type_mismatch");
    expect(codes(collection)).not.toContain("media_type_genre_channel");
  });

  describe("a short film, against the catalog runtime (#260)", () => {
    // 九色鹿 (1981): TMDB runtime 25 minutes; Bilibili 国创 ss2537 holds one 1458-second entry.
    const nineColorDeer: CatalogEvidence = {
      namespace: "tmdb",
      canonicalId: "movie:238263",
      mediaType: "movie",
      title: "九色鹿",
      year: 1981,
      seasons: [],
      runtimeMinutes: 25,
      externalIds: { tmdb: "movie:238263" },
    };
    const short = (durationSeconds: number | undefined, overrides: Partial<CollectionInfo> = {}) =>
      film({
        canonicalId: "ss2537",
        title: "九色鹿",
        year: 1981,
        featureEpisodes: [{ index: 1, title: "九色鹿", durationSeconds }],
        ...overrides,
      });
    const shortCodes = (collection: CollectionInfo, runtimeMinutes: number | null = 25) =>
      evaluateEvidenceGateStep1({ ...nineColorDeer, runtimeMinutes }, collection).conflicts.map(
        (c) => c.code,
      );

    test.each([
      { name: "九色鹿 24m against 25m", durationSeconds: 1458, runtimeMinutes: 25 },
      { name: "雪孩子 21m against 20m", durationSeconds: 1275, runtimeMinutes: 20 },
      { name: "雪孩子 on iQIYI, 1223s against 20m", durationSeconds: 1223, runtimeMinutes: 20 },
      { name: "三个和尚 1179s against 20m", durationSeconds: 1179, runtimeMinutes: 20 },
      {
        name: "a 10-minute short within the 3-minute floor",
        durationSeconds: 760,
        runtimeMinutes: 10,
      },
      { name: "a feature within 15%", durationSeconds: 5400, runtimeMinutes: 100 },
    ])("$name: a conflict the review agent may weigh", ({ durationSeconds, runtimeMinutes }) => {
      expect(shortCodes(short(durationSeconds), runtimeMinutes)).toEqual([
        "media_type_genre_channel",
      ]);
    });

    test.each([
      { name: "a clip far shorter than the film", collection: short(300) },
      { name: "a trailer", collection: short(90) },
      { name: "an entry well past the runtime", collection: short(2400) },
      { name: "an entry of unknown length", collection: short(undefined) },
      {
        name: "a collection of several shorts",
        collection: short(1458, {
          featureEpisodeCount: 2,
          featureEpisodes: [
            { index: 1, durationSeconds: 1458 },
            { index: 2, durationSeconds: 1458 },
          ],
        }),
      },
      { name: "a recap", collection: short(1458, { title: "九色鹿 总集篇" }) },
      {
        name: "a special",
        collection: short(1458, {
          featureEpisodes: [{ index: 1, title: "九色鹿 特别篇", durationSeconds: 1458 }],
        }),
      },
      {
        name: "a TV edit",
        collection: short(1458, {
          featureEpisodes: [{ index: 1, longTitle: "九色鹿 TV版", durationSeconds: 1458 }],
        }),
      },
    ])("$name keeps the media_type_mismatch no review overrides", ({ collection }) => {
      expect(shortCodes(collection)).toContain("media_type_mismatch");
      expect(shortCodes(collection)).not.toContain("media_type_genre_channel");
    });

    test("a feature-length entry far from a known runtime is not the film", () => {
      // 45 minutes clears the 40-minute floor, but not a 100-minute film's runtime.
      expect(shortCodes(short(2700), 100)).toEqual(["media_type_mismatch"]);
    });

    test("without a catalog runtime, the 40-minute floor still decides", () => {
      expect(shortCodes(short(1458), null)).toEqual(["media_type_mismatch"]);
      expect(shortCodes(short(2700), null)).toEqual(["media_type_genre_channel"]);
    });
  });

  describe("a film split into parts (#289)", () => {
    const upFilm = (runtimeMinutes: number | null): CatalogEvidence => ({
      namespace: "tmdb",
      canonicalId: "movie:116167",
      mediaType: "movie",
      title: "56 Up",
      year: 2012,
      seasons: [],
      runtimeMinutes,
      externalIds: { tmdb: "movie:116167" },
    });
    const parts = (
      entries: Array<[string | undefined, number | undefined, string?]>,
      overrides: Partial<CollectionInfo> = {},
    ): CollectionInfo =>
      film({
        namespace: "tencent",
        canonicalId: "mzc00200hdilc0z",
        title: "人生七年8 56UP",
        year: 2012,
        featureEpisodeCount: entries.length,
        featureEpisodes: entries.map(([title, durationSeconds, longTitle], i) => ({
          index: i + 1,
          ...(title ? { title } : {}),
          ...(longTitle ? { longTitle } : {}),
          durationSeconds,
        })),
        ...overrides,
      });
    // Only the media type conflict: titles and part counts are weighed apart from it.
    const partCodes = (collection: CollectionInfo, runtimeMinutes: number | null) =>
      evaluateEvidenceGateStep1(upFilm(runtimeMinutes), collection)
        .conflicts.filter((c) => c.field === "mediaType")
        .map((c) => c.code);

    test.each([
      {
        // Tencent mzc00200hdilc0z: 2782 + 2780 + 2963 seconds against 2h24m.
        name: "56UP in 上 / 中 / 下, with episode numbers",
        collection: parts([
          ["第1集：56岁采访实录（上）", 2782],
          ["第2集：56岁采访实录（中）", 2780],
          ["第3集：56岁采访实录（下）", 2963],
        ]),
        runtimeMinutes: 144,
      },
      {
        // Bilibili ss48065: the position in title, the part in longTitle.
        name: "63UP 上 / 中 / 下 on Bilibili",
        collection: parts([
          ["1", 2793, "63UP 上"],
          ["2", 2784, "63UP 中"],
          ["3", 2815, "63UP 下"],
        ]),
        runtimeMinutes: 140,
      },
      {
        // Youku: 大闹天宫 上 / 下, 2998 + 3369 seconds against 1h54m.
        name: "大闹天宫 上 / 下",
        collection: parts([
          ["大闹天宫 上", 2998],
          ["大闹天宫 下", 3369],
        ]),
        runtimeMinutes: 114,
      },
      {
        name: "parts numbered （一）（二）",
        collection: parts([
          ["某片（一）", 3000],
          ["某片（二）", 3000],
        ]),
        runtimeMinutes: 100,
      },
      {
        name: "consecutive episode numbers alone",
        collection: parts([
          ["1", 3000],
          ["2", 3000],
        ]),
        runtimeMinutes: 100,
      },
    ])("$name: a conflict the review agent may weigh", ({ collection, runtimeMinutes }) => {
      expect(partCodes(collection, runtimeMinutes)).toEqual(["media_type_genre_channel"]);
    });

    test.each([
      {
        // Tencent 人生七年4 28UP: 3 entries totalling 174 minutes against 28 Up's 2h16m.
        name: "parts that run well past the runtime",
        collection: parts([
          ["第1集：28岁采访实录（上）", 3480],
          ["第2集：28岁采访实录（中）", 3480],
          ["第3集：28岁采访实录（下）", 3480],
        ]),
        runtimeMinutes: 136,
      },
      {
        name: "a documentary series of many episodes",
        collection: parts(
          Array.from({ length: 8 }, (_, i): [string, number] => [String(i + 1), 1500]),
        ),
        runtimeMinutes: 200,
      },
      {
        name: "a series whose few episodes happen to add up",
        collection: parts([
          ["风味人间 第一集", 3000],
          ["风味人间 第二集", 3000],
        ]),
        runtimeMinutes: 100,
      },
      {
        name: "parts out of order",
        collection: parts([
          ["大闹天宫 下", 3369],
          ["大闹天宫 上", 2998],
        ]),
        runtimeMinutes: 114,
      },
      {
        name: "episode numbers that skip",
        collection: parts([
          ["1", 3000],
          ["3", 3000],
        ]),
        runtimeMinutes: 100,
      },
      {
        name: "a part of unknown length",
        collection: parts([
          ["大闹天宫 上", 2998],
          ["大闹天宫 下", undefined],
        ]),
        runtimeMinutes: 114,
      },
      {
        name: "parts without a catalog runtime",
        collection: parts([
          ["大闹天宫 上", 2998],
          ["大闹天宫 下", 3369],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "a listed part count short of the total",
        collection: parts(
          [
            ["大闹天宫 上", 2998],
            ["大闹天宫 下", 3369],
          ],
          { featureEpisodeCount: null },
        ),
        runtimeMinutes: 114,
      },
      {
        name: "a recap in parts",
        collection: parts([
          ["大闹天宫 总集篇 上", 2998],
          ["大闹天宫 总集篇 下", 3369],
        ]),
        runtimeMinutes: 114,
      },
      {
        name: "a commentary in parts",
        collection: parts([
          ["大闹天宫 解说（上）", 2998],
          ["大闹天宫 解说（下）", 3369],
        ]),
        runtimeMinutes: 114,
      },
      {
        name: "a quick watch",
        collection: parts([
          ["1", 2998, "大闹天宫 速看 上"],
          ["2", 3369, "大闹天宫 速看 下"],
        ]),
        runtimeMinutes: 114,
      },
    ])(
      "$name keeps the media_type_mismatch no review overrides",
      ({ collection, runtimeMinutes }) => {
        expect(partCodes(collection, runtimeMinutes)).toContain("media_type_mismatch");
        expect(partCodes(collection, runtimeMinutes)).not.toContain("media_type_genre_channel");
      },
    );

    test("a single commentary entry of the film's length is not the film", () => {
      expect(
        partCodes(
          parts([["大闹天宫 电影解说", 6400]], { title: "大闹天宫", featureEpisodeCount: 1 }),
          114,
        ),
      ).toEqual(["media_type_mismatch"]);
    });
  });

  describe("one film in several dub versions (#316)", () => {
    // 一人之下剧场版：锈铁重现 (2024): Tencent 动漫 mzc0020092vizln holds a 中日配音版 of 4222
    // seconds and a 全中文配音版 of 4210 seconds; the catalog evidence carried no runtime.
    const rustyIron = (runtimeMinutes: number | null): CatalogEvidence => ({
      namespace: "tmdb",
      canonicalId: "movie:1245103",
      mediaType: "movie",
      title: "一人之下·锈铁重现",
      year: 2024,
      seasons: [],
      runtimeMinutes,
      externalIds: { tmdb: "movie:1245103" },
    });
    const versions = (
      entries: Array<[string, number | undefined, string?]>,
      overrides: Partial<CollectionInfo> = {},
    ): CollectionInfo =>
      film({
        namespace: "tencent",
        canonicalId: "mzc0020092vizln",
        title: "一人之下剧场版：锈铁重现",
        year: 2024,
        featureEpisodeCount: entries.length,
        featureEpisodes: entries.map(([title, durationSeconds, longTitle], i) => ({
          index: i + 1,
          title,
          ...(longTitle ? { longTitle } : {}),
          durationSeconds,
        })),
        ...overrides,
      });
    const versionCodes = (collection: CollectionInfo, runtimeMinutes: number | null = null) =>
      evaluateEvidenceGateStep1(rustyIron(runtimeMinutes), collection)
        .conflicts.filter((c) => c.field === "mediaType")
        .map((c) => c.code);

    test.each([
      {
        name: "中日配音版 / 全中文配音版 without a catalog runtime",
        collection: versions([
          ["中日配音版", 4222],
          ["全中文配音版", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "the same versions against a catalog runtime",
        collection: versions([
          ["中日配音版", 4222, "一人之下剧场版：锈铁重现 中日配音版"],
          ["全中文配音版", 4210, "一人之下剧场版：锈铁重现 全中文配音版"],
        ]),
        runtimeMinutes: 70,
      },
      {
        // Tencent 空中监狱: 普通话版 and 原声版, 111 minutes each.
        name: "普通话版 / 原声版",
        collection: versions([
          ["普通话版", 6660],
          ["原声版", 6655],
        ]),
        runtimeMinutes: 111,
      },
      {
        name: "国语 / 粤语 / 原声, three versions",
        collection: versions([
          ["国语版", 5400],
          ["粤语版", 5410],
          ["原声版", 5395],
        ]),
        runtimeMinutes: null,
      },
    ])("$name: a conflict the review agent may weigh", ({ collection, runtimeMinutes }) => {
      expect(versionCodes(collection, runtimeMinutes)).toEqual(["media_type_genre_channel"]);
    });

    test.each([
      {
        name: "a series of two 70-minute episodes",
        collection: versions([
          ["第1集", 4222],
          ["第2集", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "dubbed episodes of a series",
        collection: versions([
          ["第1集 国语", 4222],
          ["第2集 粤语", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "a film and its sequel",
        collection: versions([
          ["一人之下剧场版：锈铁重现", 4222],
          ["一人之下剧场版2", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "versions that run far apart",
        collection: versions([
          ["中日配音版", 4222],
          ["全中文配音版", 3600],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "versions far from a known runtime",
        collection: versions([
          ["中日配音版", 4222],
          ["全中文配音版", 4210],
        ]),
        runtimeMinutes: 120,
      },
      {
        name: "versions shorter than a film without a runtime",
        collection: versions([
          ["中日配音版", 1500],
          ["全中文配音版", 1500],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "two entries of the same version",
        collection: versions([
          ["国语版", 4222],
          ["国语版", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "a version of unknown length",
        collection: versions([
          ["中日配音版", 4222],
          ["全中文配音版", undefined],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "four versions",
        collection: versions([
          ["国语版", 4222],
          ["粤语版", 4210],
          ["原声版", 4215],
          ["英语版", 4220],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "a TV edit in two dubs",
        collection: versions([
          ["TV版 国语", 4222],
          ["TV版 原声", 4210],
        ]),
        runtimeMinutes: null,
      },
      {
        name: "a recap in two dubs",
        collection: versions(
          [
            ["国语版", 4222],
            ["原声版", 4210],
          ],
          { title: "一人之下 总集篇" },
        ),
        runtimeMinutes: null,
      },
    ])(
      "$name keeps the media_type_mismatch no review overrides",
      ({ collection, runtimeMinutes }) => {
        expect(versionCodes(collection, runtimeMinutes)).toEqual(["media_type_mismatch"]);
      },
    );
  });

  test("a tv catalog still matches a genre channel's series", () => {
    expect(
      evaluateEvidenceGateStep1(
        makeTvCatalog(),
        makeBilibiliCollection({ mediaTypeFromGenre: true }),
      ).fieldChecks.mediaType,
    ).toBe("matched");
  });
});

describe("Evidence Gate: one episode the platform files as a movie (#270)", () => {
  type SegmentOverrides = Partial<{
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear: boolean;
  }>;
  const segment = (baseline: "tmdb" | "douban", overrides: SegmentOverrides = {}) => ({
    season: 1,
    episodeStart: 1,
    episodeEnd: 1 as number | null,
    targetEpisodeStart: 1,
    baseline,
    nonLinear: false,
    needsReview: false,
    ...overrides,
  });

  // 奥特胜利格斗: TMDB tv:214842 S1 holds one 38-minute episode; Bilibili ss45178 files it as a
  // movie with one 2293-second entry.
  const victoryFight = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "tv:214842",
    mediaType: "tv",
    title: "奥特胜利格斗",
    originalTitle: "ウルトラファイトビクトリー",
    year: 2015,
    seasons: [{ season: 1, episodeCount: 1, airYear: 2015 }],
    seasonEpisodes: {
      1: [{ episode: 1, title: "完整版", airDate: "2015-03-31", runtimeMinutes: 38 }],
    },
    externalIds: { tmdb: "tv:214842" },
    ...overrides,
  });
  const victoryFightMovie = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss45178",
    title: "奥特格斗 维克特利",
    year: 2015,
    mediaType: "movie",
    featureEpisodeCount: 1,
    featureEpisodes: [{ index: 1, title: "全片", durationSeconds: 2293 }],
    ...overrides,
  });

  // 交响情人梦之欧洲特别篇: Douban 3006302 lists 2 episodes (two nights) and no runtimes; Tencent
  // sm1ny0xlcf1h5vu files the first night as a movie, one 6726-second entry.
  const nodameEurope = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "douban",
    canonicalId: "3006302",
    mediaType: "tv",
    title: "交响情人梦之欧洲特别篇",
    originalTitle: "のだめカンタービレ in ヨーロッパ",
    year: 2008,
    seasons: [{ season: 1, episodeCount: 2, airYear: 2008 }],
    seasonsWithoutEpisodeList: [1],
    episodeCount: 2,
    externalIds: {},
    ...overrides,
  });
  const nodameFirstNight = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "tencent",
    canonicalId: "sm1ny0xlcf1h5vu",
    title: "交响情人梦之欧洲特别篇（上篇）",
    year: 2008,
    mediaType: "movie",
    featureEpisodeCount: 1,
    featureEpisodes: [{ index: 1, title: "交响情人梦之欧洲特别篇（上篇）", durationSeconds: 6726 }],
    ...overrides,
  });

  // The media type conflicts only: the platform titles (「奥特格斗 维克特利」, 「（上篇）」) leave a
  // title_mismatch the review agent may explain anyway.
  const codes = (
    catalog: CatalogEvidence,
    collection: CollectionInfo,
    segments: ReturnType<typeof segment>[],
  ) =>
    evaluateEvidenceGateStep1(catalog, collection, { segments })
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);

  test("奥特胜利格斗: one entry of the only episode's 38 minutes is a conflict the review agent may weigh", () => {
    expect(codes(victoryFight(), victoryFightMovie(), [segment("tmdb")])).toEqual([
      "media_type_single_episode",
    ]);
    // Mapped as the whole one-episode season, it is still that one episode.
    expect(
      codes(victoryFight(), victoryFightMovie(), [segment("tmdb", { episodeEnd: null })]),
    ).toEqual(["media_type_single_episode"]);
    // Without episode runtimes, a one-episode season stands in for them.
    expect(
      codes(victoryFight({ seasonEpisodes: undefined }), victoryFightMovie(), [segment("tmdb")]),
    ).toEqual(["media_type_single_episode"]);
  });

  test("交响情人梦之欧洲特别篇: one night of a two-episode Douban season", () => {
    expect(codes(nodameEurope(), nodameFirstNight(), [segment("douban")])).toEqual([
      "media_type_single_episode",
    ]);
    // Bilibili ss45681 lists the same night at 6727 seconds.
    expect(
      codes(
        nodameEurope(),
        nodameFirstNight({
          namespace: "bilibili",
          canonicalId: "ss45681",
          title: "交响情人梦之欧洲特别篇 上篇",
          featureEpisodes: [{ index: 1, title: "正片", durationSeconds: 6727 }],
        }),
        [segment("douban")],
      ),
    ).toEqual(["media_type_single_episode"]);
    // The second night is the season's last episode, open-ended or not.
    expect(
      codes(nodameEurope(), nodameFirstNight({ title: "交响情人梦之欧洲特别篇（下篇）" }), [
        segment("douban", { episodeStart: 2, episodeEnd: null }),
      ]),
    ).toEqual(["media_type_single_episode"]);
  });

  test("the mapping itself passes step 2, so only the media type is left to the review agent", () => {
    for (const [catalog, collection, baseline] of [
      [victoryFight(), victoryFightMovie(), "tmdb"],
      [nodameEurope(), nodameFirstNight(), "douban"],
    ] as const) {
      const result = evaluateEvidenceGate({ catalog, collection, segments: [segment(baseline)] });
      expect(result.decision).toBe("needs_review");
      expect(result.step1.conflicts.map((c) => c.code)).toContain("media_type_single_episode");
      expect(result.step2?.conflicts).toEqual([]);
    }
  });

  // A 12-episode drama whose episodes run 46 minutes.
  const drama = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence =>
    victoryFight({
      canonicalId: "tv:1000",
      title: "某剧",
      originalTitle: null,
      seasons: [{ season: 1, episodeCount: 12, airYear: 2015 }],
      seasonEpisodes: {
        1: Array.from({ length: 12 }, (_, i) => ({
          episode: i + 1,
          title: null,
          airDate: null,
          runtimeMinutes: 46,
        })),
      },
      externalIds: { tmdb: "tv:1000" },
      ...overrides,
    });
  const movieOf = (durationSeconds: number, title = "某剧"): CollectionInfo =>
    victoryFightMovie({
      title,
      featureEpisodes: [{ index: 1, title: "正片", durationSeconds }],
    });
  const episode = (n: number) => segment("tmdb", { episodeStart: n, episodeEnd: n });

  test("one episode of a longer season, within 15% of its runtime, may be weighed too", () => {
    expect(codes(drama(), movieOf(46 * 60 + 90), [episode(5)])).toEqual([
      "media_type_single_episode",
    ]);
  });

  test.each([
    {
      name: "a theatrical film mapped to an episode it far outruns",
      catalog: drama(),
      collection: movieOf(110 * 60),
      segments: [episode(3)],
    },
    {
      name: "a 剧场版 of the series, even at an episode's length",
      catalog: drama(),
      collection: movieOf(46 * 60, "某剧 剧场版"),
      segments: [episode(3)],
    },
    {
      name: "a 电影版 of a multi-episode drama",
      catalog: drama(),
      collection: movieOf(46 * 60, "某剧 电影版"),
      segments: [segment("tmdb")],
    },
    {
      name: "a 总集篇 of a multi-episode drama",
      catalog: drama(),
      collection: victoryFightMovie({
        title: "某剧",
        featureEpisodes: [{ index: 1, title: "某剧 总集篇", durationSeconds: 46 * 60 }],
      }),
      segments: [segment("tmdb")],
    },
    {
      name: "a movie collection mapped over a whole season",
      catalog: drama(),
      collection: movieOf(46 * 60),
      segments: [segment("tmdb", { episodeEnd: null })],
    },
    {
      name: "a movie collection mapped over both nights of a special",
      catalog: nodameEurope(),
      collection: nodameFirstNight(),
      segments: [segment("douban", { episodeEnd: 2 })],
    },
    {
      name: "a movie collection mapped open-ended over both nights",
      catalog: nodameEurope(),
      collection: nodameFirstNight(),
      segments: [segment("douban", { episodeEnd: null })],
    },
    {
      name: "one episode of a long season without episode runtimes",
      catalog: drama({ seasonEpisodes: undefined }),
      collection: movieOf(46 * 60),
      segments: [episode(3)],
    },
    {
      name: "an entry of unknown length",
      catalog: victoryFight(),
      collection: victoryFightMovie({ featureEpisodes: [{ index: 1, title: "全片" }] }),
      segments: [segment("tmdb")],
    },
    {
      name: "a movie collection of two entries",
      catalog: nodameEurope(),
      collection: nodameFirstNight({
        featureEpisodeCount: 2,
        featureEpisodes: [
          { index: 1, durationSeconds: 6726 },
          { index: 2, durationSeconds: 6600 },
        ],
      }),
      segments: [segment("douban")],
    },
    {
      name: "one listed entry of an unknown total",
      catalog: victoryFight(),
      collection: victoryFightMovie({ featureEpisodeCount: null }),
      segments: [segment("tmdb")],
    },
    {
      name: "a submission without segments",
      catalog: victoryFight(),
      collection: victoryFightMovie(),
      segments: [],
    },
    {
      name: "a non-linear segment",
      catalog: victoryFight(),
      collection: victoryFightMovie(),
      segments: [segment("tmdb", { nonLinear: true })],
    },
  ])(
    "$name keeps the media_type_mismatch no review overrides",
    ({ catalog, collection, segments }) => {
      expect(codes(catalog, collection, segments)).toContain("media_type_mismatch");
      expect(codes(catalog, collection, segments)).not.toContain("media_type_single_episode");
    },
  );
});

describe("Evidence Gate: a work the platform files under the other media type (#304)", () => {
  type SegmentOverrides = Partial<{
    season: number;
    episodeStart: number;
    episodeEnd: number | null;
    targetEpisodeStart: number;
    nonLinear: boolean;
  }>;
  const segment = (overrides: SegmentOverrides = {}) => ({
    season: 1,
    episodeStart: 1,
    episodeEnd: 3 as number | null,
    targetEpisodeStart: 1,
    baseline: "tmdb" as const,
    nonLinear: false,
    needsReview: false,
    ...overrides,
  });
  const codes = (
    catalog: CatalogEvidence,
    collection: CollectionInfo,
    segments: ReturnType<typeof segment>[] = [],
  ) =>
    evaluateEvidenceGateStep1(catalog, collection, { segments })
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);

  // 我们的父辈: TMDB tv:46849 S1 holds 3 episodes of 94 / 90 / 96 minutes.
  const parents = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "tv:46849",
    mediaType: "tv",
    title: "我们的父辈",
    originalTitle: "Unsere Mütter, unsere Väter",
    year: 2013,
    seasons: [{ season: 1, episodeCount: 3, airYear: 2013 }],
    seasonEpisodes: {
      1: [
        { episode: 1, title: "一个不同的时代", airDate: "2013-03-17", runtimeMinutes: 94 },
        { episode: 2, title: "一场不同的战争", airDate: "2013-03-18", runtimeMinutes: 90 },
        { episode: 3, title: "一个面目全非的国家", airDate: "2013-03-20", runtimeMinutes: 96 },
      ],
    },
    externalIds: { tmdb: "tv:46849" },
    ...overrides,
  });
  // Bilibili ss28839 (type=2, 电影): 3 entries of 90.6 / 88.5 / 94.5 minutes.
  const parentsFilms = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss28839",
    title: "我们的父辈",
    year: 2013,
    mediaType: "movie",
    featureEpisodeCount: 3,
    featureEpisodes: [
      { index: 1, title: "上", longTitle: "一个不同的时代", durationSeconds: 5436 },
      { index: 2, title: "中", longTitle: "一场不同的战争", durationSeconds: 5310 },
      { index: 3, title: "下", longTitle: "一个面目全非的国家", durationSeconds: 5670 },
    ],
    ...overrides,
  });
  // Youku cdacdbe1919949599afa (category=电影) lists the parts in reverse.
  const parentsReversed = (): CollectionInfo =>
    parentsFilms({
      namespace: "youku",
      canonicalId: "cdacdbe1919949599afa",
      title: "我们的父辈系列电影合集",
      featureEpisodes: [
        { index: 1, title: "我们的父辈3：一个面目全非的国家", durationSeconds: 5672 },
        { index: 2, title: "我们的父辈2：一场不同的战争", durationSeconds: 5308 },
        { index: 3, title: "我们的父辈1：一个不同的时代", durationSeconds: 5667 },
      ],
    });
  const reversedSegments = [
    segment({ episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 3 }),
    segment({ episodeStart: 2, episodeEnd: 2, targetEpisodeStart: 2 }),
    segment({ episodeStart: 3, episodeEnd: 3, targetEpisodeStart: 1 }),
  ];

  // 罪恶之家 (An Inspector Calls, 2015): TMDB movie:359305 runs 88 minutes; Bilibili ss45028
  // 「检察官来访」 files it as 电视剧 (type=5), one 5175-second entry.
  const inspectorCalls = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "movie:359305",
    mediaType: "movie",
    title: "罪恶之家",
    originalTitle: "An Inspector Calls",
    year: 2015,
    seasons: [],
    runtimeMinutes: 88,
    externalIds: { tmdb: "movie:359305" },
    ...overrides,
  });
  const inspectorCallsSeries = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss45028",
    title: "检察官来访",
    year: 2015,
    mediaType: "tv",
    featureEpisodeCount: 1,
    featureEpisodes: [{ index: 1, title: "1", longTitle: "检察官来访", durationSeconds: 5175 }],
    ...overrides,
  });

  test("我们的父辈: a 3-episode miniseries filed as 3 films may be weighed by the review agent", () => {
    expect(codes(parents(), parentsFilms(), [segment()])).toEqual(["media_type_platform_category"]);
    // Mapped open-ended over the whole season, it is the same three episodes.
    expect(codes(parents(), parentsFilms(), [segment({ episodeEnd: null })])).toEqual([
      "media_type_platform_category",
    ]);
    // Youku's reverse listing, mapped episode by episode in reverse, compares each entry with the
    // episode it is mapped to.
    expect(codes(parents(), parentsReversed(), reversedSegments)).toEqual([
      "media_type_platform_category",
    ]);
  });

  test("罪恶之家: a TV film filed in the 电视剧 channel may be weighed by the review agent", () => {
    expect(codes(inspectorCalls(), inspectorCallsSeries())).toEqual([
      "media_type_platform_category",
    ]);
  });

  test("the mapping itself passes step 2, so only the media type is left to the review agent", () => {
    const result = evaluateEvidenceGate({
      catalog: parents(),
      collection: parentsFilms(),
      segments: [segment()],
    });
    expect(result.decision).toBe("needs_review");
    expect(result.step1.conflicts.map((c) => c.code)).toEqual(["media_type_platform_category"]);
    expect(result.step2?.conflicts).toEqual([]);
  });

  // 24-minute episodes, as a TV anime of the same name as its theatrical films lists them.
  const animeSeason = (episodes: number) =>
    parents({
      seasons: [{ season: 1, episodeCount: episodes, airYear: 2013 }],
      seasonEpisodes: {
        1: Array.from({ length: episodes }, (_, i) => ({
          episode: i + 1,
          title: null,
          airDate: null,
          runtimeMinutes: 24,
        })),
      },
    });
  const filmsOf = (minutes: readonly number[]) =>
    parentsFilms({
      featureEpisodeCount: minutes.length,
      featureEpisodes: minutes.map((m, i) => ({ index: i + 1, durationSeconds: m * 60 })),
    });

  test.each([
    {
      name: "a film collection whose entry count differs from the mapped episodes",
      catalog: parents(),
      collection: parentsFilms(),
      segments: [segment({ episodeEnd: 2 })],
    },
    {
      name: "a film collection of more entries than the mapped season",
      catalog: parents(),
      collection: filmsOf([94, 90, 96, 90]),
      segments: [segment()],
    },
    {
      name: "an entry out of the 15% tolerance of its episode",
      catalog: parents(),
      collection: filmsOf([94, 120, 96]),
      segments: [segment()],
    },
    {
      name: "a reverse listing mapped in order",
      catalog: parents({
        seasonEpisodes: {
          1: [
            { episode: 1, title: null, airDate: null, runtimeMinutes: 60 },
            { episode: 2, title: null, airDate: null, runtimeMinutes: 90 },
            { episode: 3, title: null, airDate: null, runtimeMinutes: 120 },
          ],
        },
      }),
      collection: filmsOf([120, 90, 60]),
      segments: [segment()],
    },
    {
      name: "episodes without a catalog runtime",
      catalog: parents({ seasonEpisodes: undefined }),
      collection: parentsFilms(),
      segments: [segment()],
    },
    {
      name: "a 剧场版 of the series",
      catalog: parents(),
      collection: parentsFilms({ title: "我们的父辈 剧场版" }),
      segments: [segment()],
    },
    {
      name: "a 总集篇 entry",
      catalog: parents(),
      collection: parentsFilms({
        featureEpisodes: [
          { index: 1, title: "上", durationSeconds: 5436 },
          { index: 2, title: "总集篇", durationSeconds: 5310 },
          { index: 3, title: "下", durationSeconds: 5670 },
        ],
      }),
      segments: [segment()],
    },
    {
      name: "two positions mapped to one catalog episode",
      catalog: parents(),
      collection: parentsFilms(),
      segments: [
        segment({ episodeStart: 1, episodeEnd: 2, targetEpisodeStart: 1 }),
        segment({ episodeStart: 2, episodeEnd: 2, targetEpisodeStart: 3 }),
      ],
    },
    {
      name: "a non-linear segment",
      catalog: parents(),
      collection: parentsFilms(),
      segments: [segment({ nonLinear: true })],
    },
    {
      name: "a submission without segments",
      catalog: parents(),
      collection: parentsFilms(),
      segments: [],
    },
    {
      name: "a series filed as films past the 6-entry cap",
      catalog: animeSeason(7),
      collection: filmsOf([24, 24, 24, 24, 24, 24, 24]),
      segments: [segment({ episodeEnd: 7 })],
    },
    {
      name: "theatrical films mapped to TV episodes of the same name",
      catalog: animeSeason(12),
      collection: filmsOf([90, 95, 100]),
      segments: [segment()],
    },
  ])(
    "tv catalog: $name keeps the media_type_mismatch no review overrides",
    ({ catalog, collection, segments }) => {
      expect(codes(catalog, collection, segments)).toEqual(["media_type_mismatch"]);
    },
  );

  test.each([
    {
      name: "a TV series of the film's name",
      catalog: inspectorCalls(),
      collection: inspectorCallsSeries({
        featureEpisodeCount: 10,
        featureEpisodes: Array.from({ length: 10 }, (_, i) => ({
          index: i + 1,
          durationSeconds: 24 * 60,
        })),
      }),
    },
    {
      name: "one entry far off the film's runtime",
      catalog: inspectorCalls(),
      collection: inspectorCallsSeries({
        featureEpisodes: [{ index: 1, title: "1", durationSeconds: 45 * 60 }],
      }),
    },
    {
      name: "one entry when the catalog lists no runtime",
      catalog: inspectorCalls({ runtimeMinutes: null }),
      collection: inspectorCallsSeries(),
    },
    {
      name: "a TV edit of the film",
      catalog: inspectorCalls(),
      collection: inspectorCallsSeries({ title: "检察官来访 TV版" }),
    },
    {
      name: "an entry of unknown length",
      catalog: inspectorCalls(),
      collection: inspectorCallsSeries({ featureEpisodes: [{ index: 1, title: "1" }] }),
    },
    {
      name: "one listed entry of an unknown total",
      catalog: inspectorCalls(),
      collection: inspectorCallsSeries({ featureEpisodeCount: null }),
    },
  ])(
    "movie catalog: $name keeps the media_type_mismatch no review overrides",
    ({ catalog, collection }) => {
      expect(codes(catalog, collection)).toEqual(["media_type_mismatch"]);
    },
  );

  test("a genre channel's single entry is still media_type_genre_channel", () => {
    expect(codes(inspectorCalls(), inspectorCallsSeries({ mediaTypeFromGenre: true }))).toEqual([
      "media_type_genre_channel",
    ]);
  });

  // 中国节气——谷雨奇遇记 (#328): 豆瓣 35876414 lists a 17-minute short film (durations ["17分钟"]);
  // Bilibili ss41646 files it in the tv channel, one 1001-second entry.
  const grainRain = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "douban",
    canonicalId: "35876414",
    mediaType: "movie",
    title: "中国节气——谷雨奇遇记",
    year: 2022,
    seasons: [],
    episodeCount: 1,
    runtimeMinutes: 17,
    externalIds: { douban: "35876414" },
    ...overrides,
  });
  const grainRainSeries = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss41646",
    title: "中国节气——谷雨奇遇记",
    year: 2022,
    mediaType: "tv",
    featureEpisodeCount: 1,
    featureEpisodes: [
      {
        index: 1,
        title: "全程回顾",
        longTitle: "邂逅春天最后一场奇遇",
        durationSeconds: 1001,
        airDate: "2022-04-20",
      },
    ],
    ...overrides,
  });

  test("谷雨奇遇记: a 豆瓣 short film in the 电视剧 channel may be weighed by the review agent", () => {
    expect(codes(grainRain(), grainRainSeries())).toEqual(["media_type_platform_category"]);
    // The same runtime serves a genre channel.
    expect(codes(grainRain(), grainRainSeries({ mediaTypeFromGenre: true }))).toEqual([
      "media_type_genre_channel",
    ]);
  });

  test.each([
    {
      name: "a 45-minute entry against the 17-minute film",
      collection: grainRainSeries({
        featureEpisodes: [{ index: 1, title: "全程回顾", durationSeconds: 45 * 60 }],
      }),
    },
    {
      name: "a recap far shorter than the film",
      collection: grainRainSeries({
        featureEpisodes: [{ index: 1, title: "全程回顾", durationSeconds: 5 * 60 }],
      }),
    },
    {
      name: "several feature entries",
      collection: grainRainSeries({
        featureEpisodeCount: 2,
        featureEpisodes: [
          { index: 1, title: "上", durationSeconds: 1001 },
          { index: 2, title: "下", durationSeconds: 1001 },
        ],
      }),
    },
    {
      name: "a 特别篇 entry",
      collection: grainRainSeries({
        featureEpisodes: [{ index: 1, title: "特别篇", durationSeconds: 1001 }],
      }),
    },
  ])("豆瓣 film: $name keeps the media_type_mismatch no review overrides", ({ collection }) => {
    expect(codes(grainRain(), collection)).toEqual(["media_type_mismatch"]);
  });

  test("a 豆瓣 film without durations keeps the media_type_mismatch", () => {
    expect(codes(grainRain({ runtimeMinutes: undefined }), grainRainSeries())).toEqual([
      "media_type_mismatch",
    ]);
  });
});

// #623: 豆瓣 6428116 is a short film of 「4分31秒」; Youku d2b48662521e11e196ac files it under 动漫, one
// 272-second entry.
describe("Evidence Gate Step 1: 胆小鬼, a short film whose runtime is given in seconds (#623)", () => {
  const coward = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "douban",
    canonicalId: "6428116",
    mediaType: "movie",
    title: "胆小鬼",
    aliases: ["Coward"],
    year: 2011,
    seasons: [],
    episodeCount: 1,
    runtimeMinutes: 271 / 60,
    externalIds: { douban: "6428116" },
    ...overrides,
  });
  const youkuPage = (
    durations: readonly number[] = [272],
    overrides: Partial<CollectionInfo> = {},
  ): CollectionInfo => ({
    namespace: "youku",
    canonicalId: "d2b48662521e11e196ac",
    title: "胆小鬼",
    year: 2011,
    mediaType: "tv",
    mediaTypeFromGenre: true,
    featureEpisodeCount: durations.length,
    featureEpisodes: durations.map((durationSeconds, i) => ({
      index: i + 1,
      title: durations.length > 1 ? `第${i + 1}集` : "胆小鬼",
      durationSeconds,
    })),
    ...overrides,
  });
  const codes = (catalog: CatalogEvidence, collection: CollectionInfo) =>
    evaluateEvidenceGateStep1(catalog, collection).conflicts.map((c) => c.code);

  test("the review agent may weigh the page", () => {
    expect(codes(coward(), youkuPage())).toEqual(["media_type_genre_channel"]);
    // Whole minutes round the same film.
    expect(codes(coward({ runtimeMinutes: 1 }), youkuPage([105]))).toEqual([
      "media_type_genre_channel",
    ]);
  });

  test.each([
    ["a 60-second clip", youkuPage([60])],
    ["a 7-minute short", youkuPage([420])],
    ["a series", youkuPage(Array.from({ length: 12 }, () => 272))],
    ["a commentary", youkuPage([272], { title: "胆小鬼 解说" })],
  ])("%s keeps the media_type_mismatch", (_, collection) => {
    expect(codes(coward(), collection)).toContain("media_type_mismatch");
  });

  test("a film of the same name but another year stays a year_mismatch", () => {
    expect(codes(coward(), youkuPage([272], { year: 2018 }))).toContain("year_mismatch");
  });
});

// #663: TMDB movie:1659389 and iQIYI 8052642132983201, both read 2027-01-01.
describe("Evidence Gate Step 1: ONE PIECE HEROINES, which the platform labels 特别篇 (#663)", () => {
  const heroines = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "movie:1659389",
    mediaType: "movie",
    title: "海贼王：女英雄们的故事",
    originalTitle: "ONE PIECE HEROINES",
    year: 2026,
    seasons: [],
    runtimeMinutes: 23,
    externalIds: { tmdb: "movie:1659389", imdb: "tt41295042" },
    ...overrides,
  });
  const entry = {
    index: 1,
    title: "ONE PIECE HEROINES",
    longTitle: "航海王特别篇ONE PIECE HEROINES",
    durationSeconds: 1400,
    airDate: "2026-06-30",
  };
  const page = (
    overrides: Partial<CollectionInfo> = {},
    change: Partial<CollectionInfo["featureEpisodes"][number]> = {},
  ): CollectionInfo => ({
    namespace: "iqiyi",
    canonicalId: "8052642132983201",
    title: "航海王ONE PIECE HEROINES",
    year: 2026,
    mediaType: "tv",
    mediaTypeFromGenre: true,
    featureEpisodeCount: 1,
    featureEpisodes: [{ ...entry, ...change }],
    ...overrides,
  });
  const codes = (catalog: CatalogEvidence, collection: CollectionInfo) =>
    evaluateEvidenceGateStep1(catalog, collection).conflicts.map((c) => c.code);

  test("the review agent may weigh it, and must still explain 航海王 against 海贼王", () => {
    expect(codes(heroines(), page())).toEqual(["media_type_genre_channel", "title_mismatch"]);
    const byAlias = heroines({ originalTitle: null, aliases: ["One Piece: Heroines"] });
    expect(codes(byAlias, page())[0]).toBe("media_type_genre_channel");
    expect(codes(heroines(), page({}, { longTitle: "航海王特別篇 ONE PIECE HEROINES" }))[0]).toBe(
      "media_type_genre_channel",
    );
  });

  const other = (name: string) => ({ title: name, longTitle: `航海王特别篇${name}` });
  test.each([
    ["another special of the franchise", heroines(), page({}, other("ONE PIECE FAN LETTER"))],
    [
      "a page of another special",
      heroines(),
      page({ title: "航海王ONE PIECE FAN LETTER" }, other("ONE PIECE FAN LETTER")),
    ],
    [
      "a 特别篇 that no label names as the film",
      heroines(),
      page({}, { title: "航海王特别篇ONE PIECE HEROINES" }),
    ],
    ["a 特别篇 of unnamed kind", heroines(), page({}, { title: "特别篇", longTitle: undefined })],
    ["a film known by another name", heroines({ originalTitle: "ONE PIECE" }), page()],
    ["a catalog without an original title", heroines({ originalTitle: null }), page()],
    ["an episode of the series", heroines(), page({}, { title: "第1100集" })],
    ["a page of the series", heroines(), page({ title: "航海王 第1100集 ONE PIECE HEROINES" })],
    ["a page not titled so", heroines(), page({ title: "航海王" })],
    ["a recap", heroines(), page({}, { longTitle: "航海王总集篇ONE PIECE HEROINES" })],
    ["a commentary", heroines(), page({}, { longTitle: "航海王特别篇ONE PIECE HEROINES解说" })],
    ["a TV edit", heroines(), page({}, { longTitle: "航海王特别篇ONE PIECE HEROINES TV版" })],
    ["a special of the special", heroines(), page({ title: "航海王特别篇ONE PIECE HEROINES" })],
    ["a trailer", heroines(), page({}, { longTitle: "航海王特别篇ONE PIECE HEROINES预告" })],
    ["a page of trailers", heroines(), page({ title: "预告：ONE PIECE HEROINES" })],
    ["a page alias marked otherwise", heroines(), page({ aliases: ["航海王 总集篇"] })],
    ["another year", heroines(), page({ year: 2025 })],
    ["a page of unknown year", heroines(), page({ year: null })],
    ["a catalog of unknown year", heroines({ year: null }), page()],
    ["an entry of another length", heroines(), page({}, { durationSeconds: 1500 })],
    ["a clip", heroines(), page({}, { durationSeconds: 90 })],
    ["an entry of unknown length", heroines(), page({}, { durationSeconds: undefined })],
    ["a catalog of unknown runtime", heroines({ runtimeMinutes: undefined }), page()],
    [
      "two entries",
      heroines(),
      page({
        featureEpisodeCount: 2,
        featureEpisodes: [
          { ...entry, durationSeconds: 700 },
          { ...entry, index: 2, durationSeconds: 700 },
        ],
      }),
    ],
    ["a list not read whole", heroines(), page({ featureEpisodeCount: 2 })],
    ["a page in the 电视剧 channel", heroines(), page({ mediaTypeFromGenre: false })],
  ])("%s keeps the media_type_mismatch no review overrides", (_name, catalog, collection) => {
    expect(codes(catalog, collection)).toContain("media_type_mismatch");
    expect(codes(catalog, collection)).not.toContain("media_type_genre_channel");
  });
});

// #574: TMDB movie:960478 runs 122 minutes and is named 「… 新春特别篇」; Bilibili ss37835 lists it as
// 「逃避虽可耻但有用 特别篇」 in the 电视剧 channel, one 7322-second entry.
describe("Evidence Gate Step 1: a film whose own name says 特别篇 (#574)", () => {
  const special = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "movie:960478",
    mediaType: "movie",
    title: "逃避虽可耻但有用 新春特别篇",
    originalTitle: "逃げるは恥だが役に立つ ガンバレ人類！新春スペシャル！！",
    year: 2021,
    seasons: [],
    runtimeMinutes: 122,
    externalIds: { tmdb: "movie:960478" },
    ...overrides,
  });
  const ss37835 = (overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "bilibili",
    canonicalId: "ss37835",
    title: "逃避虽可耻但有用 特别篇",
    aliases: ["逃避虽可耻但有用"],
    year: 2021,
    mediaType: "tv",
    featureEpisodeCount: 1,
    featureEpisodes: [{ index: 1, title: "1", durationSeconds: 7322, airDate: "2021-04-09" }],
    ...overrides,
  });
  const codes = (catalog: CatalogEvidence, collection: CollectionInfo) =>
    evaluateEvidenceGateStep1(catalog, collection)
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);

  test("ss37835 may be weighed by the review agent, in a series or a genre channel", () => {
    expect(codes(special(), ss37835())).toEqual(["media_type_platform_category"]);
    expect(codes(special(), ss37835({ mediaTypeFromGenre: true }))).toEqual([
      "media_type_genre_channel",
    ]);
  });

  test("the marker counts as the film's own in either script, and by an alias", () => {
    expect(codes(special(), ss37835({ title: "逃避雖可恥但有用 特別篇" }))).toEqual([
      "media_type_platform_category",
    ]);
    expect(codes(special({ title: "逃避雖可恥但有用 新春特別篇" }), ss37835())).toEqual([
      "media_type_platform_category",
    ]);
    const byAlias = special({ title: "月薪娇妻SP", aliases: ["逃避虽可耻但有用 特别篇"] });
    expect(codes(byAlias, ss37835())).toEqual(["media_type_platform_category"]);
  });

  test.each([
    ["the film's name without it", special({ title: "逃避虽可耻但有用" }), ss37835()],
    ["a commentary on the special", special(), ss37835({ title: "逃避虽可耻但有用 特别篇 解说" })],
    ["a recap", special(), ss37835({ title: "逃避虽可耻但有用 总集篇" })],
    ["a TV edit", special(), ss37835({ title: "逃避虽可耻但有用 TV版" })],
    ["a special of the special", special(), ss37835({ title: "新春特别篇 特别篇" })],
    [
      "markers only two names carry together",
      special({ aliases: ["逃避虽可耻但有用 总集篇"] }),
      ss37835({ title: "逃避虽可耻但有用 特别篇 总集篇" }),
    ],
    [
      "an entry marked otherwise",
      special(),
      ss37835({ featureEpisodes: [{ index: 1, title: "速看", durationSeconds: 7322 }] }),
    ],
    [
      "an entry far off the film's length",
      special(),
      ss37835({ featureEpisodes: [{ index: 1, title: "1", durationSeconds: 45 * 60 }] }),
    ],
  ])("%s keeps the media_type_mismatch no review overrides", (_name, catalog, collection) => {
    for (const mediaTypeFromGenre of [false, true]) {
      expect(codes(catalog, { ...collection, mediaTypeFromGenre })).toEqual([
        "media_type_mismatch",
      ]);
    }
  });
});

// #575: TMDB tv:9156 is a 3-episode miniseries of about 88 minutes each; Tencent ijx52i2lw45t21t
// lists it as a movie, 上 / 中 / 下 in the original audio, then the same three dubbed (as listed live).
describe("Evidence Gate Step 1: a miniseries filed as films in two languages (#575)", () => {
  const children = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "tv:9156",
    mediaType: "tv",
    title: "沙丘之子",
    originalTitle: "Frank Herbert's Children of Dune",
    year: 2003,
    seasons: [{ season: 1, episodeCount: 3, airYear: 2003 }],
    seasonEpisodes: {
      1: [1, 2, 3].map((episode) => ({
        episode,
        title: `第 ${episode} 集`,
        airDate: null,
        runtimeMinutes: 88,
      })),
    },
    externalIds: { tmdb: "tv:9156" },
    ...overrides,
  });
  type Row = [string, number];
  const original: Row[] = [
    ["沙丘之子（上）(原声版)", 4990],
    ["沙丘之子（中）(原声版)", 4968],
    ["沙丘之子（下）(原声版)", 5008],
  ];
  const relabel = (rows: readonly Row[], from: string, to: string): Row[] =>
    rows.map(([label, seconds]) => [label.replace(from, to), seconds]);
  const mandarin = relabel(original, "原声版", "普通话版");
  const films = (rows: readonly Row[], title = "沙丘之子"): CollectionInfo => ({
    namespace: "tencent",
    canonicalId: "ijx52i2lw45t21t",
    title,
    year: 2003,
    mediaType: "movie",
    featureEpisodeCount: rows.length,
    featureEpisodes: rows.map(([label, durationSeconds], i) => ({
      index: i + 1,
      title: label,
      longTitle: label,
      durationSeconds,
      airDate: "2010-01-01",
    })),
  });
  const segment = (overrides: Partial<NormalizedSegment> = {}): NormalizedSegment => ({
    season: 1,
    episodeStart: 1,
    episodeEnd: 3,
    targetEpisodeStart: 1,
    baseline: "tmdb",
    nonLinear: false,
    needsReview: false,
    ...overrides,
  });
  const codes = (collection: CollectionInfo, segments = [segment()], catalog = children()) =>
    evaluateEvidenceGateStep1(catalog, collection, { segments })
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);

  test("沙丘之子: one of the two versions mapped whole may be weighed by the review agent", () => {
    const both = films([...original, ...mandarin]);
    expect(codes(both)).toEqual(["media_type_platform_category"]);
    expect(codes(both, [segment({ episodeEnd: null })])).toEqual(["media_type_platform_category"]);
    expect(codes(both, [segment({ targetEpisodeStart: 4 })])).toEqual([
      "media_type_platform_category",
    ]);
    const cantonese = relabel(original, "原声版", "粵語版");
    expect(codes(films([...original, ...mandarin, ...cantonese]))).toEqual([
      "media_type_platform_category",
    ]);
    // It still never passes on its own.
    const gate = evaluateEvidenceGate({
      catalog: children(),
      collection: both,
      segments: [segment()],
    });
    expect(gate.decision).toBe("needs_review");
  });

  const sixFilms: Row[] = [1, 2, 3, 4, 5, 6].map((n) => [`沙丘${n}(原声版)`, 5000]);
  test.each<[string, CollectionInfo, NormalizedSegment[]?, CatalogEvidence?]>([
    ["six films of a series", films(sixFilms)],
    [
      "a sequel's three parts dubbed",
      films([...original, ...relabel(mandarin, "沙丘之子", "沙丘")]),
    ],
    ["the same language twice", films([...mandarin, ...relabel(original, "原声版", "国语版")])],
    ["versions without a language", films([...original, ...relabel(original, "(原声版)", "")])],
    ["a version named only 配音", films([...original, ...relabel(original, "原声版", "配音版")])],
    ["a version short of a part", films([...original, ...mandarin.slice(0, 2)])],
    [
      "a version whose parts are out of order",
      films([...original, mandarin[1]!, mandarin[0]!, mandarin[2]!]),
    ],
    ["versions entry by entry", films(original.flatMap((row, i) => [row, mandarin[i]!]))],
    [
      "a version cut to other lengths",
      films([...original, ...mandarin.map(([label]): Row => [label, 4500])]),
    ],
    [
      "a version of unknown lengths",
      films([...original, ...mandarin.map(([label]): Row => [label, 0])]),
    ],
    [
      "four versions",
      films(
        ["原声版", "普通话版", "粤语版", "日语版"].flatMap((l) => relabel(original, "原声版", l)),
      ),
    ],
    ["a film edit", films([...original, ...mandarin], "沙丘之子 电影版")],
    [
      "both versions mapped across the season",
      films([...original, ...mandarin]),
      [segment({ targetEpisodeStart: 3 })],
    ],
    [
      "part of a longer season",
      films([...original, ...mandarin]),
      [segment()],
      children({ seasons: [{ season: 1, episodeCount: 8, airYear: 2003 }] }),
    ],
    [
      "entries mapped one by one out of order",
      films([...original, ...mandarin]),
      [3, 2, 1].map((position, i) =>
        segment({ episodeStart: i + 1, episodeEnd: i + 1, targetEpisodeStart: position }),
      ),
    ],
    [
      "episodes far shorter than the entries",
      films([...original, ...mandarin]),
      [segment()],
      children({
        seasonEpisodes: {
          1: [1, 2, 3].map((episode) => ({
            episode,
            title: null,
            airDate: null,
            runtimeMinutes: 45,
          })),
        },
      }),
    ],
  ])("%s keeps the media_type_mismatch no review overrides", (_name, info, segments, catalog) => {
    expect(codes(info, segments, catalog)).toEqual(["media_type_mismatch"]);
  });
});

// #573: 《五十公里桃花坞6》 keeps its Douban baseline and lists the seasons of the TMDB series it holds
// (tv:126398). Tencent mzc00200ljlpzr3 is S2, 13 entries as listed live. TMDB's 13 episodes are given
// the entries' dates, which the review of change request c033aee3 found equal; titles are generic, so
// only the dates can show the parts.
describe("Evidence Gate Step 2: split parts counted in a Douban baseline (#573)", () => {
  const labels: [string, string][] = [
    ["第1期：坞民齐聚海岛合睡大通铺，花式抢活内卷", "2022-06-19"],
    ["第2期上：郭麒麟回归，桃花坞联欢会开启", "2022-06-26"],
    ["第2期下：孟子义夸张翰版道明寺比王鹤棣演的好", "2022-06-26"],
    ["第3期：汪苏泷变卷王？坞民集体挑战海上睡觉", "2022-07-03"],
    ["第4期：沙滩运动会！宋丹丹王传君联手", "2022-07-10"],
    ["第5期：桃花坞维密秀！宋丹丹携新西游记霸气入场", "2022-07-17"],
    ["第6期上：王鹤棣为辣目争风吃醋，孟子义宋丹丹起冲突？", "2022-07-24"],
    ["第6期下：李雪琴徐志胜史上最伤感脱口秀引泪崩", "2022-07-24"],
    ["第7期上：三傻串吧开业！汪苏泷李雪琴650遇危机", "2022-07-31"],
    ["第7期下：海边音乐会！汪苏泷催泪新歌首唱", "2022-07-31"],
    ["第8期：宋丹丹回应尴尬9分钟，坞民水枪战玩儿嗨", "2022-08-07"],
    ["第9期：王鹤棣吃醋郭麒麟，徐志胜汪苏泷踹开导演门", "2022-08-14"],
    ["第10期：王鹤棣王传君凌晨大闹桃花坞惹哭宋丹丹", "2022-08-21"],
  ];
  const collection: CollectionInfo = {
    namespace: "tencent",
    canonicalId: "mzc00200ljlpzr3",
    title: "五十公里桃花坞 第2季",
    year: 2022,
    mediaType: "tv",
    featureEpisodeCount: 13,
    featureEpisodes: labels.map(([title, airDate], i) => ({
      index: i + 1,
      title,
      longTitle: title,
      airDate,
    })),
  };
  const seasons = [10, 13, 20, 20, 23, 24].map((episodeCount, i) => ({
    season: i + 1,
    episodeCount,
    airYear: 2021 + i,
  }));
  const media = (overrides: Partial<MediaNumbering> = {}): MediaNumbering => ({
    baseline: "douban",
    title: "五十公里桃花坞6",
    originalTitle: "五十公里桃花坞",
    seasons,
    externalIds: [{ namespace: "tmdb", nativeId: "tv:126398", status: "confirmed" }],
    ...overrides,
  });
  const dated = labels.map(([, airDate], i) => ({
    episode: i + 1,
    title: `第 ${i + 1} 集`,
    airDate,
  }));
  const catalog = (
    numbering: MediaNumbering | null = media(),
    episodes: readonly SeasonEpisode[] = dated,
  ): CatalogEvidence => {
    const tmdb: CatalogEvidence = {
      namespace: "tmdb",
      canonicalId: "tv:126398",
      mediaType: "tv",
      title: "五十公里桃花坞",
      year: 2021,
      seasons,
      seasonEpisodes: { 2: episodes },
      externalIds: { tmdb: "tv:126398" },
    };
    return { ...tmdb, alignedSeasons: alignedCatalogSeasons(numbering, tmdb) };
  };
  const split = (from: CatalogEvidence, info = collection) =>
    splitInstallmentConflicts(from, info, [
      {
        season: 2,
        episodeStart: 1,
        episodeEnd: 13,
        targetEpisodeStart: 1,
        baseline: "douban",
        nonLinear: false,
      },
    ]).map((c) => c.code);

  test("五十公里桃花坞 S2: TMDB's episodes verify the parts on seasons the media numbers alike", () => {
    expect(catalog().alignedSeasons).toEqual({ baseline: "douban", seasons: [1, 2, 3, 4, 5, 6] });
    expect(split(catalog())).toEqual([]);
  });

  test("a season TMDB counts by whole installments is still a misalignment", () => {
    const whole = [...new Set(labels.map(([, airDate]) => airDate))].map((airDate, i) => ({
      episode: i + 1,
      title: `第 ${i + 1} 期`,
      airDate,
    }));
    const padded = [...whole, ...[11, 12, 13].map((episode) => ({ ...whole[9]!, episode }))];
    expect(split(catalog(media(), padded))).toEqual(["segment_split_installment_entries"]);
  });

  test.each<[string, MediaNumbering | null]>([
    ["no media", null],
    ["TMDB not held", media({ externalIds: [] })],
    [
      "TMDB held unconfirmed",
      media({ externalIds: [{ namespace: "tmdb", nativeId: "tv:126398", status: "delisted" }] }),
    ],
    [
      "another series held",
      media({ externalIds: [{ namespace: "tmdb", nativeId: "tv:1", status: "confirmed" }] }),
    ],
    ["a baseline neither side counts in", media({ baseline: "bangumi" })],
    ["one entry of its own", media({ seasons: [{ season: 1, episodeCount: 24, airYear: 2026 }] })],
    [
      "a season counted otherwise",
      media({ seasons: seasons.map((s) => (s.season === 5 ? { ...s, episodeCount: 12 } : s)) }),
    ],
    [
      "a season aired in another year",
      media({ seasons: seasons.map((s) => (s.season === 2 ? { ...s, airYear: 2023 } : s)) }),
    ],
    ["the season not listed", media({ seasons: seasons.filter((s) => s.season !== 2) })],
  ])("%s: the numbering is not proven, so the parts stay unverified", (_name, numbering) => {
    expect(split(catalog(numbering))).toEqual(["segment_split_installment_unverified"]);
  });

  test("parts named alike but aired on other days, undated or without episodes stay unverified", () => {
    const named = dated.map((ep, i) => ({ ...ep, title: labels[i]![0].split("：")[0]! }));
    expect(split(catalog(media(), named))).toEqual([]);
    const nextYear = named.map((ep) => ({ ...ep, airDate: ep.airDate.replace("2022", "2023") }));
    expect(split(catalog(media(), nextYear))).toEqual(["segment_split_installment_unverified"]);
    const undated = {
      ...collection,
      featureEpisodes: collection.featureEpisodes.map((ep) => ({ ...ep, airDate: null })),
    };
    expect(split(catalog(media(), named), undated)).toEqual([
      "segment_split_installment_unverified",
    ]);
    expect(split(catalog(media(), dated.slice(0, 2)))).toEqual([
      "segment_split_installment_unverified",
    ]);
  });
});

// #354: 王牌对王牌 S7 on iQIYI splits each of 第1期..第12期 into (一)(二), 24 entries; TMDB counts one
// episode per installment (27 listed, 13..27 placeholders). The linear S7 E1–open of change request
// 03e3d087 passed the gate and put 第1期(二) on TMDB's episode 2. Collection and season as listed live.
describe("Evidence Gate Step 2: parts of one installment mapped linearly (#354)", () => {
  const sample = placeholderTailTmdbSeason["iqiyi:4722049533329101"];
  type CatalogRow = [number, string | null, string | null];
  const sampleCatalog = sample.catalogEpisodes as CatalogRow[];
  const episodesOf = (rows: readonly CatalogRow[]) =>
    rows.map(([episode, title, airDate]) => ({ episode, title, airDate }));
  const catalogOf = ({
    episodeCount = sampleCatalog.length,
    episodes = null as CatalogRow[] | null,
  } = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: sample.tmdb.slice("tmdb:".length),
    title: sample.media,
    year: 2016,
    mediaType: "tv",
    externalIds: {},
    seasons: [
      { season: sample.season, episodeCount, airYear: sample.airYear },
      { season: 8, episodeCount: 41, airYear: 2023 },
    ],
    ...(episodes ? { seasonEpisodes: { [sample.season]: episodesOf(episodes) } } : {}),
  });
  const rows = sample.episodes as [string, string, string][];
  const collectionOf = (entries: readonly [string, string, string][] = rows): CollectionInfo => ({
    namespace: "iqiyi",
    canonicalId: "4722049533329101",
    title: sample.title,
    year: sample.year,
    mediaType: "tv",
    featureEpisodeCount: entries.length,
    featureEpisodes: entries.map(([title, longTitle, airDate], i) => ({
      index: i + 1,
      title,
      longTitle,
      airDate,
    })),
  });
  const segment = (nonLinear: boolean, episodeEnd: number | null = null) => ({
    season: sample.season,
    episodeStart: 1,
    episodeEnd,
    targetEpisodeStart: 1,
    baseline: "tmdb" as const,
    nonLinear,
    needsReview: false,
  });
  const gate = (
    catalog: CatalogEvidence,
    collection: CollectionInfo,
    segments = [segment(false)],
  ) => evaluateEvidenceGate({ catalog, collection, segments });
  const codes = (result: ReturnType<typeof gate>) => result.conflicts.map((c) => c.code);

  test("王牌对王牌 S7 E1–open over the 24 parts is held, with or without TMDB's episodes", () => {
    const withoutEpisodes = gate(catalogOf(), collectionOf());
    expect(withoutEpisodes.decision).toBe("needs_review");
    expect(codes(withoutEpisodes)).toEqual(["segment_split_installment_unverified"]);
    expect(withoutEpisodes.conflicts[0]!.collectionValue).toEqual(["第1期(一)", "第1期(二)"]);
    expect(withoutEpisodes.conflicts[0]!.catalogValue).toEqual(["S7E1", "S7E2"]);

    const withEpisodes = gate(catalogOf({ episodes: sampleCatalog }), collectionOf());
    expect(codes(withEpisodes)).toEqual(["segment_split_installment_entries"]);
    // A closed range over the same positions is no different.
    expect(codes(gate(catalogOf(), collectionOf(), [segment(false, 24)]))).toEqual([
      "segment_split_installment_unverified",
    ]);
  });

  test.each([0, 2])("a known split cannot hide another missing pair at offset %i", (offset) => {
    const catalog = catalogOf({ episodes: sampleCatalog.slice(offset, offset + 2) });
    const result = gate(catalog, collectionOf(rows.slice(0, 4)));
    expect(codes(result)).toEqual([
      "segment_split_installment_entries",
      "segment_split_installment_unverified",
    ]);
    expect(result.conflicts[1]?.catalogValue).toEqual(
      offset === 0 ? ["S7E3", "S7E4"] : ["S7E1", "S7E2"],
    );
  });

  test("a non-linear whole-season mapping of the same collection is not held for the parts", () => {
    const result = gate(catalogOf({ episodes: sampleCatalog }), collectionOf(), [segment(true)]);
    expect(codes(result)).not.toContain("segment_split_installment_entries");
  });

  test("dated parts count as a whole season only after the finale has settled for 30 days", () => {
    const catalog = catalogOf({ episodeCount: 12, episodes: sampleCatalog.slice(0, 12) });
    const check = (checkedAt: string) =>
      gate({ ...catalog, checkedAt }, collectionOf(), [segment(true)]);
    expect(codes(check("2022-06-12T23:59:59Z"))).toContain("season_finale_unverified");
    expect(check("2022-06-13T00:00:00Z").decision).toBe("pass");
  });

  test("conflicting titles on one entry cannot stand in for both parts of an installment", () => {
    const catalog = catalogOf({ episodeCount: 12, episodes: sampleCatalog.slice(0, 12) });
    const duplicate: [string, string, string] = [rows[0]![0], rows[1]![1], rows[0]![2]];
    const info = collectionOf([rows[0]!, duplicate, ...rows.slice(2)]);
    const checked = gate({ ...catalog, checkedAt: "2022-06-13T00:00:00Z" }, info, [segment(true)]);
    expect(codes(checked)).toContain("season_finale_unverified");
  });

  test("one entry per installment mapped linearly still passes", () => {
    const whole = rows
      .filter(([label]) => label.endsWith("(一)"))
      .map(([label, longTitle, airDate]): [string, string, string] => [
        label.replace("(一)", ""),
        longTitle.replace("(一)", ""),
        airDate,
      ]);
    expect(whole).toHaveLength(12);
    const result = gate(catalogOf({ episodes: sampleCatalog }), collectionOf(whole));
    expect(result.decision).toBe("pass");
    expect(gate(catalogOf(), collectionOf(whole)).decision).toBe("pass");
  });

  test("parts pass linearly when the catalog lists them as episodes too", () => {
    // By title: TMDB names each part as the platform does.
    const byTitle = rows.map(([label, , airDate], i): CatalogRow => [i + 1, label, airDate]);
    expect(gate(catalogOf({ episodeCount: 24, episodes: byTitle }), collectionOf()).decision).toBe(
      "pass",
    );
    // By date: two catalog episodes aired with each installment's two parts.
    const byDate = rows.map(([, , airDate], i): CatalogRow => [i + 1, `第 ${i + 1} 集`, airDate]);
    expect(
      gate(catalogOf({ episodeCount: 30, episodes: byDate }), collectionOf(), [segment(false, 24)])
        .decision,
    ).toBe("pass");
    // Without episodes: a season counting exactly the platform's parts (豆瓣's 24 for 12 × 2).
    for (const namespace of ["douban", "bangumi"] as const) {
      const noList = { ...catalogOf({ episodeCount: 24 }), namespace };
      const mapping = {
        collection: collectionOf(),
        segments: [{ ...segment(false), baseline: namespace }],
      };
      expect(evaluateEvidenceGate({ catalog: noList, ...mapping }).decision).toBe("pass");
      expect(codes(gate(noList, collectionOf()))).toContain("segment_split_installment_unverified");
      const partial = {
        ...catalogOf({ episodeCount: 24, episodes: byTitle.slice(0, 1) }),
        namespace,
      };
      expect(codes(evaluateEvidenceGate({ catalog: partial, ...mapping }))).toContain(
        "segment_split_installment_unverified",
      );
    }
    for (const episodes of [null, [], byTitle.slice(0, 1)]) {
      const result = gate(catalogOf({ episodeCount: 24, episodes }), collectionOf());
      expect(codes(result)).toEqual(["segment_split_installment_unverified"]);
    }
  });

  test("case-numbered parts pass when the catalog titles name the same cases", () => {
    const titles = ["01案：宝贝计划Ⅰ（上）", "01案：宝贝计划Ⅰ（下）"];
    const collection: CollectionInfo = {
      ...collectionOf(),
      featureEpisodeCount: 2,
      featureEpisodes: titles.map((title, i) => ({
        index: i + 1,
        title,
        longTitle: title,
        airDate: null,
      })),
    };
    const catalog = catalogOf({
      episodeCount: 3,
      episodes: titles.map((title, i): CatalogRow => [i + 1, title, null]),
    });
    const result = gate(catalog, collection, [segment(false, 2)]);
    expect(codes(result)).not.toContain("segment_split_installment_entries");
  });

  test("a merged collection whose installment numbers restart each season is not held", () => {
    // 第1期 第2期 in S1, then 第1期 第2期 again in S2: one entry per episode, not parts.
    const collection: CollectionInfo = {
      ...collectionOf(),
      featureEpisodeCount: 4,
      featureEpisodes: ["第1期", "第2期", "第1期", "第2期"].map((title, i) => ({
        index: i + 1,
        title,
        longTitle: title,
        airDate: null,
      })),
    };
    const catalog: CatalogEvidence = {
      ...catalogOf(),
      seasons: [
        { season: 1, episodeCount: 2, airYear: 2016 },
        { season: 2, episodeCount: 2, airYear: 2017 },
      ],
      // Generic titles and no dates: nothing in the catalog itself tells the parts apart.
      seasonEpisodes: Object.fromEntries(
        [1, 2].map((season) => [
          season,
          [1, 2].map((episode) => ({ episode, title: `第 ${episode} 集`, airDate: null })),
        ]),
      ),
    };
    const seasonSegment = (season: number, targetEpisodeStart: number) => ({
      ...segment(false, 2),
      season,
      targetEpisodeStart,
    });
    const result = gate(catalog, collection, [seasonSegment(1, 1), seasonSegment(2, 3)]);
    expect(codes(result)).not.toContain("segment_split_installment_entries");
  });
});

// #498: iQIYI re-listed 唐宫燕 (2013; Douban counts 30 episodes, TMDB tv:44265 S1 46) in 2025 as
// 「唐宫燕第1集」…「唐宫燕第46集」, every entry dated 2025-05-21. Neither side names its episodes, so
// only the platform's own episode numbers can show the Douban-counted whole-season claim reaches
// TMDB's finale.
describe("re-listed numbered season (#498)", () => {
  const seasonEpisodes = tanggongyan.tmdbSeason1.map((ep) => ({ ...ep, runtimeMinutes: null }));
  const catalogOf = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "tv:44265",
    mediaType: "tv",
    title: "唐宫燕",
    originalTitle: "唐宫燕",
    aliases: [],
    year: 2013,
    seasons: [{ season: 1, episodeCount: 46, airYear: 2013 }],
    seasonEpisodes: { 1: seasonEpisodes },
    checkedAt: "2026-12-18T07:16:44Z",
    externalIds: { tmdb: "tv:44265" },
    ...overrides,
  });
  const collectionOf = (entries = tanggongyan.iqiyiEpisodes, title = "唐宫燕"): CollectionInfo => ({
    namespace: "iqiyi",
    canonicalId: "210339401",
    title,
    originalTitle: null,
    year: 2025,
    mediaType: "tv",
    featureEpisodeCount: entries.length,
    featureEpisodes: entries.map((ep, i) => ({ index: i + 1, ...ep })),
  });
  const segments = [
    {
      season: 1,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline: "douban" as const,
      nonLinear: true,
      needsReview: false,
    },
  ];
  const codes = (catalog: CatalogEvidence, collection: CollectionInfo) =>
    evaluateEvidenceGate({ catalog, collection, segments }).conflicts.map((c) => c.code);

  test("the whole season numbered 第1集…第46集 reaches TMDB's finale", () => {
    expect(codes(catalogOf(), collectionOf())).not.toContain("season_finale_unverified");
  });

  test("entries running one episode's TMDB runtime still pass; clips do not", () => {
    const timed = catalogOf({
      seasonEpisodes: { 1: seasonEpisodes.map((ep) => ({ ...ep, runtimeMinutes: 45 })) },
    });
    expect(codes(timed, collectionOf())).not.toContain("season_finale_unverified");
    const clips = tanggongyan.iqiyiEpisodes.map((ep) => ({ ...ep, durationSeconds: 300 }));
    expect(codes(timed, collectionOf(clips))).toContain("season_finale_unverified");
  });

  test("a partial collection, 第1集…第30集, is still rejected", () => {
    expect(codes(catalogOf(), collectionOf(tanggongyan.iqiyiEpisodes.slice(0, 30)))).toContain(
      "season_finale_unverified",
    );
  });

  test("a gap, a duplicate number or an extra entry is still rejected", () => {
    const eps = tanggongyan.iqiyiEpisodes;
    const duplicate = eps.map((ep, i) => (i === 45 ? { ...ep, title: "唐宫燕第45集" } : ep));
    const extra = [...eps, { ...eps[45]!, title: "唐宫燕第47集" }];
    const unlabelled = eps.map((ep, i) => (i === 10 ? { ...ep, title: "孟氏姐妹入宫" } : ep));
    for (const entries of [duplicate, extra, unlabelled])
      expect(codes(catalogOf(), collectionOf(entries))).toContain("season_finale_unverified");
  });

  test("another season of the same count is ambiguous unless the collection names it", () => {
    const twoSeasons = catalogOf({
      seasons: [
        { season: 1, episodeCount: 46, airYear: 2013 },
        { season: 2, episodeCount: 46, airYear: 2015 },
      ],
    });
    // Entries labelled with the collection's own title, as iQIYI does: 「唐宫燕 第一季第1集」.
    const titled = (title: string) =>
      collectionOf(
        tanggongyan.iqiyiEpisodes.map((ep, i) => ({ ...ep, title: `${title}第${i + 1}集` })),
        title,
      );
    expect(codes(twoSeasons, collectionOf())).toContain("season_finale_unverified");
    expect(codes(twoSeasons, titled("唐宫燕 第一季"))).not.toContain("season_finale_unverified");
    expect(codes(twoSeasons, titled("唐宫燕 第二季"))).toContain("season_finale_unverified");
  });

  test("a collection naming another season fails even when the catalog has one season", () => {
    const titled = (title: string) =>
      collectionOf(
        tanggongyan.iqiyiEpisodes.map((ep, i) => ({ ...ep, title: `${title}第${i + 1}集` })),
        title,
      );
    expect(codes(catalogOf(), titled("唐宫燕 第二季"))).toContain("season_finale_unverified");
    expect(codes(catalogOf(), titled("唐宫燕 第一季"))).not.toContain("season_finale_unverified");
  });

  test("only dates long after the season let the numbering decide", () => {
    const aired = tanggongyan.iqiyiEpisodes.map((ep) => ({ ...ep, airDate: "2016-01-01" }));
    expect(codes(catalogOf(), collectionOf(aired))).not.toContain("season_finale_unverified");
    const soon = tanggongyan.iqiyiEpisodes.map((ep) => ({ ...ep, airDate: "2013-11-01" }));
    expect(codes(catalogOf(), collectionOf(soon))).toContain("season_finale_unverified");
  });
});

// #612: 豆瓣 37234369 lists three parts and no length for each; the platforms file them as films
// (entries as listed live on 2026-12-29).
describe("Evidence Gate Step 1: a short documentary filed as films, without episode runtimes (#612)", () => {
  const documentary = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "douban",
    canonicalId: "37234369",
    mediaType: "tv",
    title: "神话继续",
    aliases: ["《封神第二部》电影幕后纪录片"],
    year: 2025,
    seasons: [{ season: 1, episodeCount: 3, airYear: 2025 }],
    externalIds: { douban: "37234369" },
    ...overrides,
  });
  type Row = [title: string, seconds: number, longTitle?: string];
  const page = (rows: readonly Row[], overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "tencent",
    canonicalId: "mzc00200eud1hc1",
    title: "神话继续",
    year: 2025,
    mediaType: "movie",
    featureEpisodeCount: rows.length,
    featureEpisodes: rows.map(([title, durationSeconds, longTitle], i) => ({
      index: i + 1,
      title,
      ...(longTitle ? { longTitle } : {}),
      durationSeconds,
    })),
    ...overrides,
  });
  const segment = (overrides: Partial<NormalizedSegment> = {}): NormalizedSegment => ({
    season: 1,
    episodeStart: 1,
    episodeEnd: 3,
    targetEpisodeStart: 1,
    baseline: "douban",
    nonLinear: false,
    needsReview: false,
    ...overrides,
  });
  const codes = (collection: CollectionInfo, segments = [segment()], catalog = documentary()) =>
    evaluateEvidenceGateStep1(catalog, collection, { segments })
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);
  const tencent: Row[] = [
    ["《神话继续》第一集", 1939],
    ["《神话继续》第二集", 1442],
    ["《神话继续》第三集", 1714],
  ];
  const single = (title: string, seconds = 1939, year = 2025) =>
    page([[title, seconds]], { title, year });
  const first = [segment({ episodeEnd: 1 })];

  test("the whole season, each entry labelled with its episode, may be weighed by the review agent", () => {
    const category = ["media_type_platform_category"];
    expect(codes(page(tencent))).toEqual(category);
    expect(codes(page(tencent), [segment({ episodeEnd: null })])).toEqual(category);
    const mgtv: Row[] = [
      ["1", 1940, "《神话继续》第1集"],
      ["2", 1442, "《神话继续》第2集"],
      ["3", 1715, "《神话继续》第3集"],
    ];
    expect(codes(page(mgtv, { title: "《封神第二部》电影幕后纪录片《神话继续》" }))).toEqual(
      category,
    );
    const bilibili: Row[] = [
      ["第一集", 1940],
      ["第二集", 1443],
      ["第三集", 1716],
    ];
    expect(codes(page(bilibili, { title: "神话继续-《封神第二部》电影幕后纪录片" }))).toEqual(
      category,
    );
  });

  test("爱奇艺's page of the first part alone may be weighed for episode 1, and no other", () => {
    const part = single("电影幕后纪录片《神话继续》第一集");
    expect(codes(part, first)).toEqual(["media_type_single_episode"]);
    for (const segments of [[segment({ episodeStart: 2, episodeEnd: 2 })], [segment()]]) {
      expect(codes(part, segments)).toEqual(["media_type_mismatch"]);
    }
  });

  test.each<[string, CollectionInfo, NormalizedSegment[]?, CatalogEvidence?]>([
    ["the film itself", single("封神第二部：战火西岐", 8700), first],
    ["a film named as the first episode", single("神话继续 第一集", 5400), first],
    ["one part without its number", single("神话继续"), first],
    ["a part of another year", single("神话继续 第一集", 1939, 2023), first],
    ["a part of another work", single("流浪地球 第一集"), first],
    ["a commentary", single("神话继续 解说 第一集"), first],
    ["three films", page(tencent.map(([, n], i) => [`神话继续${i + 1}`, n]))],
    ["another year", page(tencent, { year: 2023 })],
    ["another work", page(tencent, { title: "流浪地球" })],
    ["a commentary of each part", page(tencent, { title: "神话继续 解说" })],
    ["parts out of order", page([tencent[1]!, tencent[0]!, tencent[2]!])],
    ["an unlabelled part", page([tencent[0]!, ["花絮", 1442], tencent[2]!])],
    ["episodes shifted by one", page(tencent), [segment({ episodeStart: 2, episodeEnd: 4 })]],
    ["part of the page", page(tencent), [segment({ episodeEnd: 2 })]],
    ["a page short of a part", page(tencent.slice(0, 2)), [segment({ episodeEnd: 2 })]],
    [
      "a season of more episodes",
      page(tencent),
      [segment()],
      documentary({ seasons: [{ season: 1, episodeCount: 12, airYear: 2025 }] }),
    ],
    [
      "a runtime for some episodes only",
      page(tencent),
      [segment()],
      documentary({
        seasonEpisodes: {
          1: [{ episode: 1, title: "第 1 集", airDate: null, runtimeMinutes: 32 }],
        },
      }),
    ],
  ])(
    "%s keeps the media_type_mismatch no review overrides",
    (_name, collection, segments, catalog) => {
      expect(codes(collection, segments, catalog)).toEqual(["media_type_mismatch"]);
    },
  );
});

// #613: TMDB movie:1638161 runs 252 minutes; the platforms file the gala in 综艺, cut into parts
// (entries as listed live on 2026-12-29, 爱奇艺's lengths from each video's baseinfo).
describe("Evidence Gate Step 1: a one-night gala in a variety channel (#613)", () => {
  const gala = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
    namespace: "tmdb",
    canonicalId: "movie:1638161",
    mediaType: "movie",
    title: "2026年北京卫视春节联欢晚会",
    originalTitle: "2026年北京卫视春节联欢晚会",
    year: 2026,
    seasons: [],
    runtimeMinutes: 252,
    externalIds: { tmdb: "movie:1638161" },
    ...overrides,
  });
  type Row = [title: string, seconds: number | null, airDate?: string | null];
  const page = (rows: readonly Row[], overrides: Partial<CollectionInfo> = {}): CollectionInfo => ({
    namespace: "iqiyi",
    canonicalId: "3596610849008001",
    title: "2026北京春晚",
    year: 2026,
    mediaType: "tv",
    featureEpisodeCount: rows.length,
    featureEpisodes: rows.map(([title, durationSeconds, airDate = "2026-02-17"], i) => ({
      index: i + 1,
      title,
      durationSeconds,
      airDate,
    })),
    ...overrides,
  });
  const iqiyi: Row[] = [
    ["北京春晚(上)", 5018],
    ["北京春晚(中)", 5276],
    ["北京春晚(下)", 4853],
  ];
  const halves: Row[] = [
    ["上： 肖战《岁岁年年》舞台首唱，刘宇宁檀健次齐聚献声", 7699],
    ["下：周深唱尽岁月流转，金靖关晓彤王玉雯三美同台", 8496],
  ];
  const extras: Row[] = [
    ["语言纯享：梗王宋小宝笑料十足，老朋友冯巩共贺新春", 7532, "2026-02-18"],
    ["歌舞纯享：凤凰传奇迎春纳福《拜新年》歌舞相声闹新春", 5173, "2026-02-18"],
    ["群访特辑上：回答你，北京到底有谁在！", 2073],
    ["群访特辑下：人人从众！舞台快要站不下啦", 2704],
  ];
  const youkuNames = {
    title: "北京广播电视台春节联欢晚会 2026",
    aliases: ["北京台春晚2026", "北京春晚2026"],
  };
  const codes = (collection: CollectionInfo, catalog = gala()) =>
    evaluateEvidenceGateStep1(catalog, collection)
      .conflicts.filter((c) => c.field === "mediaType")
      .map((c) => c.code);

  test("the gala whole in parts, with or without labelled extras, may be weighed by the review agent", () => {
    expect(codes(page(iqiyi))).toEqual(["media_type_platform_category"]);
    expect(codes(page([...halves, ...extras], youkuNames))).toEqual([
      "media_type_platform_category",
    ]);
    expect(evaluateEvidenceGate({ catalog: gala(), collection: page(iqiyi) }).decision).toBe(
      "needs_review",
    );
  });

  test.each<[string, CollectionInfo, CatalogEvidence?]>([
    ["another year's gala", page(iqiyi, { title: "2025北京春晚", year: 2025 })],
    ["a page naming another year", page(iqiyi, { title: "2025北京春晚" })],
    ["extras alone", page(extras, youkuNames)],
    ["a missing part", page([iqiyi[0]!, iqiyi[2]!])],
    ["the first part and extras", page([halves[0]!, ...extras], youkuNames)],
    ["parts out of order", page([iqiyi[1]!, iqiyi[0]!, iqiyi[2]!])],
    ["extras before the parts", page([...extras, ...halves], youkuNames)],
    ["an entry that is neither", page([...halves, ["第2期", 7000]], youkuNames)],
    ["parts of several nights", page([halves[0]!, [halves[1]![0], 8496, "2026-02-24"]])],
    ["parts without a date", page(iqiyi.map(([title, n]) => [title, n, null]))],
    ["parts of unknown length", page(iqiyi.map(([title]) => [title, null]))],
    ["parts far short of the runtime", page(iqiyi.map(([title]) => [title, 1200]))],
    ["a page of no event", page(iqiyi, { title: "王牌对王牌 2026" })],
    ["a film of the same length", page(iqiyi), gala({ title: "某片", originalTitle: null })],
    ["a catalog without a runtime", page(iqiyi), gala({ runtimeMinutes: null })],
    ["a commentary", page(iqiyi, { title: "2026北京春晚 解说" })],
  ])("%s keeps the media_type_mismatch no review overrides", (_name, collection, catalog) => {
    expect(codes(collection, catalog)).toEqual(["media_type_mismatch"]);
  });
});
