import XMLBuilder from "fast-xml-builder";

export interface SitemapUrl {
  /** Path on the site, e.g. `/media/{id}`. */
  path: string;
  /** ISO 8601 timestamp of the last change, when known. */
  lastmod?: string;
}

const builder = new XMLBuilder({ ignoreAttributes: false });

/** One sitemap file holds at most 50,000 URLs. */
export const SITEMAP_MAX_URLS = 50_000;

/** Writes at most `SITEMAP_MAX_URLS` entries; list the URLs that must stay first. */
export function sitemapXml(origin: string, urls: SitemapUrl[]): string {
  // shortcut: overflow is dropped, not split; switch to a sitemap index when media nears the cap.
  const url = urls
    .slice(0, SITEMAP_MAX_URLS)
    .map((u) => ({ loc: origin + encodeURI(u.path), lastmod: u.lastmod }));
  return builder.build({
    "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
    urlset: { "@_xmlns": "http://www.sitemaps.org/schemas/sitemap/0.9", url },
  });
}
