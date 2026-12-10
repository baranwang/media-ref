import type { CatalogNamespace } from "@media-ref/client";

/**
 * A catalog entry's page in the catalog's own iOS app, when it has one: IMDb (imdb:///title/…,
 * documented by IMDb's app) and Douban (douban://douban.com/movie/…, the link Douban's own
 * "open in app" page dispatches to). TMDB, TVDB, Trakt and Bangumi have no known scheme and open
 * on the web.
 */
export function catalogAppUrl(namespace: CatalogNamespace, nativeId: string): string | null {
  switch (namespace) {
    case "imdb":
      return /^tt\d+$/.test(nativeId) ? `imdb:///title/${nativeId}/` : null;
    case "douban":
      return /^\d+$/.test(nativeId) ? `douban://douban.com/movie/${nativeId}` : null;
    default:
      return null;
  }
}

/**
 * Opens the app link, or the web page when the app is not installed (iOS rejects the open).
 * Web pages open in an in-app browser sheet, so the user stays in MediaRef.
 */
export async function openPreferringApp(
  appUrl: string | null,
  webUrl: string,
  openApp: (url: string) => Promise<unknown>,
  openWeb: (url: string) => Promise<unknown>,
): Promise<void> {
  if (appUrl) {
    try {
      await openApp(appUrl);
      return;
    } catch {
      // Not installed: fall through to the web page.
    }
  }
  await openWeb(webUrl);
}
