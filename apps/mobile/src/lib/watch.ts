import type { PlatformNamespace } from "@media-ref/client";
import type { CoverageSegment, MediaItem, PlatformVariantRow } from "@media-ref/ui/lib/media";

/** One platform variant on the detail page, for the season shown (key 0 for a film). */
export interface WatchOption {
  row: PlatformVariantRow;
  segments: CoverageSegment[];
  /** Confirmed episodes this season (a film: 1 when the feature is up). */
  confirmed: number;
  pending: boolean;
  /** A film page with only trailers so far. */
  previewOnly: boolean;
  /** The page the 去看 button opens. */
  nativeId: string;
  /** A whole season still airing: the platform is up to this episode, the rest still to come. */
  airedThrough?: number;
}

export function watchOptions(item: MediaItem, season: number): WatchOption[] {
  const key = item.type === "movie" ? 0 : season;
  return item.platformRows.flatMap((row) => {
    const segments = row.segmentsBySeason[key] ?? [];
    const live = segments.filter((s) => s.status !== "muted");
    if (live.length === 0) return [];
    const ok = live.filter((s) => s.status === "confirmed" && !s.previewOnly);
    // Episodes of an airing season that the platform has not put up yet are not counted.
    const episodes = new Set(
      ok.flatMap((s) => range(s.start, Math.min(s.end, s.airedThrough ?? s.end))),
    );
    const target = ok[0] ?? live[0]!;
    const airing = live.find((s) => s.airedThrough !== undefined);
    return [
      {
        row,
        segments: live,
        confirmed: episodes.size,
        pending: live.some((s) => s.status === "pending"),
        previewOnly: live.every((s) => s.previewOnly),
        nativeId: target.nativeId,
        ...(airing ? { airedThrough: airing.airedThrough } : {}),
      },
    ];
  });
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

/**
 * Splits options into the user's platforms and the rest, most episodes first (default variant
 * on ties). The CTA is the first of the user's options that actually plays: there is no
 * universal "best" platform, only the best of the ones this user has.
 */
export function rankOptions(options: WatchOption[], mine: ReadonlySet<PlatformNamespace>) {
  const sorted = [...options].sort(
    (a, b) =>
      b.confirmed - a.confirmed ||
      Number(b.row.isDefault ?? false) - Number(a.row.isDefault ?? false),
  );
  const own = sorted.filter((o) => mine.has(o.row.namespace));
  return {
    own,
    others: sorted.filter((o) => !mine.has(o.row.namespace)),
    pick: own.find((o) => o.confirmed > 0),
  };
}
