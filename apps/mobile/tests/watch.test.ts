import type { CoverageSegment, MediaItem, PlatformVariantRow } from "@media-ref/ui/lib/media";
import { describe, expect, test } from "vite-plus/test";
import { rankOptions, watchOptions } from "../src/lib/watch.ts";

function seg(start: number, end: number, extra: Partial<CoverageSegment> = {}): CoverageSegment {
  return {
    id: `${start}`,
    title: "",
    nativeId: `n${start}`,
    start,
    end,
    status: "confirmed",
    ...extra,
  };
}

function row(
  namespace: PlatformVariantRow["namespace"],
  bySeason: Record<number, CoverageSegment[]>,
  isDefault = true,
): PlatformVariantRow {
  return {
    id: namespace + isDefault,
    namespace,
    variantId: null,
    label: "",
    isDefault,
    segmentsBySeason: bySeason,
  };
}

const item = (type: MediaItem["type"], platformRows: PlatformVariantRow[]) =>
  ({ type, platformRows }) as MediaItem;

describe("watchOptions + rankOptions", () => {
  const series = item("tv", [
    row("tencent", { 4: [seg(1, 16)] }),
    row("bilibili", { 4: [seg(1, 16), seg(17, 28), seg(29, 30, { status: "pending" })] }),
    row("iqiyi", { 4: [seg(1, 28)] }),
    row("youku", { 3: [seg(1, 22)] }),
  ]);

  test("counts confirmed episodes for the season and skips platforms without it", () => {
    const opts = watchOptions(series, 4);
    expect(opts.map((o) => [o.row.namespace, o.confirmed, o.pending])).toEqual([
      ["tencent", 16, false],
      ["bilibili", 28, true],
      ["iqiyi", 28, false],
    ]);
  });

  test("picks the user's platform with the most episodes, others go last", () => {
    const { own, others, pick } = rankOptions(
      watchOptions(series, 4),
      new Set(["bilibili", "tencent"]),
    );
    expect(own.map((o) => o.row.namespace)).toEqual(["bilibili", "tencent"]);
    expect(others.map((o) => o.row.namespace)).toEqual(["iqiyi"]);
    expect(pick?.row.namespace).toBe("bilibili");
  });

  test("no pick when none of the user's platforms has it", () => {
    expect(rankOptions(watchOptions(series, 4), new Set(["mgtv"])).pick).toBeUndefined();
  });

  test("a whole season still airing counts only the episodes up so far (#390)", () => {
    const airing = item("tv", [row("tencent", { 1: [seg(1, 30, { airedThrough: 18 })] })]);
    expect(watchOptions(airing, 1)).toMatchObject([{ confirmed: 18, airedThrough: 18 }]);
    expect(watchOptions(series, 4)[0]).not.toHaveProperty("airedThrough");
  });

  test("a film: trailer-only pages never become the pick", () => {
    const film = item("movie", [
      row("bilibili", { 0: [seg(1, 1, { previewOnly: true })] }),
      row("tencent", { 0: [seg(1, 1)] }),
    ]);
    const opts = watchOptions(film, 0);
    expect(opts.find((o) => o.row.namespace === "bilibili")?.previewOnly).toBe(true);
    expect(rankOptions(opts, new Set(["bilibili", "tencent"])).pick?.row.namespace).toBe("tencent");
  });
});
