import type { MediaDocument } from "@media-ref/client";

/** The website: full pages, and the proxy Douban posters go through. Listed in the card's CSP. */
export const WEBSITE_ORIGIN = "https://mediaref.org";

// shortcut: copy of presentationKey in apps/website/src/lib/server-fns.ts; move it next to mediaItemFrom if a third caller appears.
/** The catalog key whose GetCatalogDetail carries the title's artwork, as the website picks it. */
export function catalogKey(document: MediaDocument): string | null {
  const tmdb = document.externalIds.find((id) => id.namespace === "tmdb");
  if (tmdb) return `tmdb:${tmdb.nativeId}`;
  const entry = document.associations.find(
    (a) => a.namespace === "douban" || a.namespace === "bangumi",
  );
  return entry ? `${entry.namespace}:${entry.nativeId}` : null;
}

/** mediaItemFrom points Douban images at the website's relative `/img/douban` proxy. */
export function absoluteImageUrl(url: string | null): string | null {
  return url?.startsWith("/") ? `${WEBSITE_ORIGIN}${url}` : url;
}
