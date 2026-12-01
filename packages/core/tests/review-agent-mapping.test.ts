import { describe, expect, test } from "vite-plus/test";
import { describeSegmentMapping } from "../src/review-agent.ts";

const seg = (
  season: number,
  episodeStart: number,
  episodeEnd: number | null,
  targetEpisodeStart: number,
  nonLinear = false,
) => ({ season, episodeStart, episodeEnd, targetEpisodeStart, nonLinear });

describe("describeSegmentMapping (#261)", () => {
  test("嗨！道奇 S3 on ss45809: out-of-order episodes read as platform position → catalog episode", () => {
    // Platform 1 = S3E3, 2 = E2, 3 = E6, 4 = E4, 5 = E5, 6 = E1, 7–52 = E7–52, stored in catalog order.
    const segments = [
      seg(3, 1, 1, 6),
      seg(3, 2, 2, 2),
      seg(3, 3, 3, 1),
      seg(3, 4, 4, 4),
      seg(3, 5, 5, 5),
      seg(3, 6, 6, 3),
      seg(3, 7, 52, 7),
    ];
    expect(describeSegmentMapping(segments)).toEqual([
      "平台合集第 1 位 → 目录第 3 季第 3 集",
      "平台合集第 2 位 → 目录第 3 季第 2 集",
      "平台合集第 3 位 → 目录第 3 季第 6 集",
      "平台合集第 4 位 → 目录第 3 季第 4 集",
      "平台合集第 5 位 → 目录第 3 季第 5 集",
      "平台合集第 6 位 → 目录第 3 季第 1 集",
      "平台合集第 7–52 位 → 目录第 3 季第 7–52 集",
    ]);
  });

  test("a misaligned mapping reads differently from the collection, so it can still be rejected", () => {
    // The plain in-order submission of the same collection: position 1 claims episode 1.
    expect(describeSegmentMapping([seg(3, 1, 52, 1)])).toEqual([
      "平台合集第 1–52 位 → 目录第 3 季第 1–52 集",
    ]);
  });

  test("a shifted range gives the platform positions it covers", () => {
    // 灵笼 S1: episodes 1–6 at positions 1–6, 7–12 at positions 8–13.
    expect(describeSegmentMapping([seg(1, 7, 12, 8), seg(1, 1, 6, 1)])).toEqual([
      "平台合集第 1–6 位 → 目录第 1 季第 1–6 集",
      "平台合集第 8–13 位 → 目录第 1 季第 7–12 集",
    ]);
  });

  test("open ends, non-linear seasons and films", () => {
    expect(describeSegmentMapping([seg(2, 3, null, 1)])).toEqual([
      "平台合集第 1 位起 → 目录第 2 季第 3 集起，逐位对应到该季末",
    ]);
    expect(describeSegmentMapping([seg(1, 1, null, 1, true), seg(2, 1, 4, 1)])).toEqual([
      "平台合集第 1–4 位 → 目录第 2 季第 1–4 集",
      "平台合集整体 → 目录第 1 季整季（不按集对应）",
    ]);
    expect(describeSegmentMapping([seg(1, 1, 20, 1, true)])).toEqual([
      "平台合集整体 → 目录第 1 季第 1–20 集（不按集对应）",
    ]);
    expect(describeSegmentMapping([])).toEqual(["平台合集整体 → 目录条目整体（无分集段）"]);
  });
});
