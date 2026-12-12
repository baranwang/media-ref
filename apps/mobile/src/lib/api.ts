import { Code, ConnectError, createClient } from "@connectrpc/connect";
import {
  BrowseService,
  createMediaRefTransport,
  DEFAULT_BASE_URL,
  fromProtoMediaDocument,
  fromProtoMediaType,
  MediaService,
  toProtoMediaRefFromKey,
  type MediaDocument,
  type proto,
} from "@media-ref/client";
import { displayImageUrl, mediaItemFrom, type MediaItem } from "@media-ref/ui/lib/media";

const transport = createMediaRefTransport({
  baseUrl: process.env.EXPO_PUBLIC_MEDIAREF_API_BASE_URL || DEFAULT_BASE_URL,
  // Shared read key shipped in the app; the API limits it per IP (ADR 0007).
  apiKey: process.env.EXPO_PUBLIC_MEDIAREF_API_KEY,
});
export const browse = createClient(BrowseService, transport);
const media = createClient(MediaService, transport);

const WEBSITE = "https://mediaref.org";

/** Douban images go through the website's referer proxy, which `displayImageUrl` makes relative. */
export function imageUrl(url: string | null | undefined): string | null {
  const shown = displayImageUrl(url);
  return shown?.startsWith("/") ? WEBSITE + shown : shown;
}

/** What opening a card shows: the MediaRef media when known, else the catalog entry. */
export const cardId = (card: proto.CatalogCard) => card.mediaId ?? card.key;

export function cardMeta(card: proto.CatalogCard): string {
  const kind = card.isAnime ? "动画" : fromProtoMediaType(card.type) === "movie" ? "电影" : "剧集";
  return [card.year, kind].filter(Boolean).join(" · ");
}

function isNotFound(error: unknown) {
  return error instanceof ConnectError && error.code === Code.NotFound;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Same lookup as the website's fetchMediaDetail: MediaRef record first, catalog presentation next.
export async function loadMediaItem(id: string): Promise<MediaItem | null> {
  const ref = toProtoMediaRefFromKey(id);
  let document: MediaDocument | null = null;
  if (ref) {
    try {
      const res = await media.getMedia({ ref, includeUnconfirmed: true });
      if (res.document) document = fromProtoMediaDocument(res.document);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  const tmdb = document?.externalIds.find((e) => e.namespace === "tmdb");
  const entry = document?.associations.find(
    (a) => a.namespace === "douban" || a.namespace === "bangumi",
  );
  const detailKey = document
    ? tmdb
      ? `tmdb:${tmdb.nativeId}`
      : entry && `${entry.namespace}:${entry.nativeId}`
    : UUID.test(id)
      ? null
      : id;
  let detail: proto.CatalogDetail | null = null;
  if (detailKey) {
    try {
      detail = (await browse.getCatalogDetail({ key: detailKey })).detail ?? null;
    } catch (error) {
      // A catalog site rate limiting or failing (Unavailable) costs a library title only its
      // artwork; a title known only by catalog key has nothing to show, so that error surfaces.
      const unavailable = error instanceof ConnectError && error.code === Code.Unavailable;
      if (!isNotFound(error) && !(document && unavailable)) throw error;
    }
  }
  return mediaItemFrom(id, document, detail);
}
