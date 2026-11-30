import type * as internalProto from "@media-ref/client/internal";
import { expect, test } from "vite-plus/test";
import {
  groupNeedsReviewSegments,
  nextNeedsReviewSegmentsOffset,
  type NeedsReviewSegmentsPage,
} from "#/lib/needs-review-segments";

function seg(segmentId: string, associationId: string, season: number) {
  return {
    segmentId,
    associationId,
    mediaId: "m1",
    mediaTitle: "奔跑吧·特别篇",
    namespace: "douban",
    nativeId: associationId,
    season,
  } as internalProto.NeedsReviewSegment;
}

const page = (ids: string[], total: number): NeedsReviewSegmentsPage => ({
  segments: ids.map((id) => seg(id, "a1", 1)),
  total,
});

test("loads the next page until every flagged segment the server counts is loaded", () => {
  const first = page(["s1", "s2"], 5);
  expect(nextNeedsReviewSegmentsOffset(first, [first])).toBe(2);
  const second = page(["s3", "s4"], 5);
  expect(nextNeedsReviewSegmentsOffset(second, [first, second])).toBe(4);
  const third = page(["s5"], 5);
  expect(nextNeedsReviewSegmentsOffset(third, [first, second, third])).toBeUndefined();
  // The list shrank between loads: an empty page ends paging instead of asking again.
  const empty = page([], 5);
  expect(nextNeedsReviewSegmentsOffset(empty, [first, second, empty])).toBeUndefined();
});

test("groups by association and season across pages, once per segment", () => {
  const groups = groupNeedsReviewSegments([
    seg("s1", "a1", 1),
    seg("s2", "a2", 1),
    // Page 2 repeats s2 after the list shifted, and continues a1's season 1.
    seg("s2", "a2", 1),
    seg("s3", "a1", 1),
    seg("s4", "a1", 2),
  ]);
  expect(groups.map((g) => [g.key, g.segments.map((s) => s.segmentId)])).toEqual([
    ["a1:1", ["s1", "s3"]],
    ["a2:1", ["s2"]],
    ["a1:2", ["s4"]],
  ]);
});
