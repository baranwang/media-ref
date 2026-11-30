import type * as internalProto from "@media-ref/client/internal";

/** Rows per ListNeedsReviewSegments call on the review page's segments tab. */
export const NEEDS_REVIEW_SEGMENTS_PAGE_SIZE = 50;

export interface NeedsReviewSegmentsPage {
  segments: internalProto.NeedsReviewSegment[];
  total: number;
}

/** The next offset to load, or undefined once every flagged segment the server counts is loaded. */
export function nextNeedsReviewSegmentsOffset(
  last: NeedsReviewSegmentsPage,
  pages: NeedsReviewSegmentsPage[],
): number | undefined {
  if (last.segments.length === 0) return undefined;
  const loaded = pages.reduce((sum, page) => sum + page.segments.length, 0);
  return loaded < last.total ? loaded : undefined;
}

export interface NeedsReviewGroup {
  key: string;
  associationId: string;
  mediaId: string;
  mediaTitle: string;
  mediaBaseline: string | undefined;
  namespace: string;
  nativeId: string;
  season: number;
  segments: internalProto.NeedsReviewSegment[];
}

/**
 * One row per association and season: MoveAssociationSegments moves a whole season's segments.
 * Pages are offset-based, so a row can repeat across them when the list changes between loads.
 */
export function groupNeedsReviewSegments(
  segments: internalProto.NeedsReviewSegment[],
): NeedsReviewGroup[] {
  const seen = new Set<string>();
  const groups = new Map<string, NeedsReviewGroup>();
  for (const seg of segments) {
    if (seen.has(seg.segmentId)) continue;
    seen.add(seg.segmentId);
    const key = `${seg.associationId}:${seg.season}`;
    const group = groups.get(key) ?? {
      key,
      associationId: seg.associationId,
      mediaId: seg.mediaId,
      mediaTitle: seg.mediaTitle,
      mediaBaseline: seg.mediaBaseline,
      namespace: seg.namespace,
      nativeId: seg.nativeId,
      season: seg.season,
      segments: [],
    };
    group.segments.push(seg);
    groups.set(key, group);
  }
  return [...groups.values()];
}
