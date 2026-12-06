export interface SitemapUrl {
  /** Path on the site, e.g. `/media/{id}`. */
  path: string;
  /** ISO 8601 timestamp of the last change, when known. */
  lastmod?: string;
}

const escapeXml = (s: string) =>
  s.replace(
    /[<>&'"]/g,
    (c) => `&${{ "<": "lt", ">": "gt", "&": "amp", "'": "apos", '"': "quot" }[c]};`,
  );

/** One sitemap file holds at most 50,000 URLs. */
export const SITEMAP_MAX_URLS = 50_000;

/** Writes at most `SITEMAP_MAX_URLS` entries; list the URLs that must stay first. */
export function sitemapXml(origin: string, urls: SitemapUrl[]): string {
  // shortcut: overflow is dropped, not split; switch to a sitemap index when media nears the cap.
  const entries = urls
    .slice(0, SITEMAP_MAX_URLS)
    .map(
      (u) =>
        `<url><loc>${escapeXml(origin + encodeURI(u.path))}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""}</url>`,
    );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`;
}
