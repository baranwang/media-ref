import type { proto } from "@media-ref/client";
import type { MediaItem } from "./types";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The canonical media id when a GetMedia lookup by media id landed on a media merged into another,
 * otherwise undefined (unmerged media, or a lookup by catalog key or platform page).
 */
export function mergedIntoMediaIdFrom(
  res: Pick<proto.GetMediaResponse, "requestedMediaId" | "canonicalMediaId">,
): string | undefined {
  const { requestedMediaId, canonicalMediaId } = res;
  if (!requestedMediaId || !canonicalMediaId || requestedMediaId === canonicalMediaId) {
    return undefined;
  }
  return canonicalMediaId;
}

/**
 * Where `/media/{routeId}` should redirect: the canonical media id when `routeId` names a media
 * that was merged into another, otherwise null. Unmerged media and catalog keys never redirect.
 */
export function mergedMediaRedirectTarget(routeId: string, media: MediaItem | null): string | null {
  const target = media?.mergedIntoMediaId;
  if (!target || target === routeId) return null;
  return target;
}

/** The `mergedFrom` search param: the merged media id the visitor came from, if it looks like one. */
export function parseMergedFromParam(value: unknown): string | undefined {
  return typeof value === "string" && UUID_PATTERN.test(value) ? value.toLowerCase() : undefined;
}
