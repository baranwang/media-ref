import { createFileRoute } from "@tanstack/react-router";
import { BROWSE_SLUGS } from "#/lib/catalogs";
import { docsSource, legalSource } from "#/lib/docs-source";
import { SITE_URL } from "#/lib/site";
import { sitemapXml } from "#/lib/sitemap";

export const Route = createFileRoute("/sitemap.xml")({
  server: {
    handlers: {
      GET: async () => {
        // Imported lazily so `cloudflare:workers` never reaches the browser bundle.
        const { fetchSitemapMedia } = await import("#/lib/internal-api.server");
        const media = await fetchSitemapMedia();
        const xml = sitemapXml(SITE_URL, [
          { path: "/" },
          ...BROWSE_SLUGS.map((slug) => ({ path: `/discover/${slug}` })),
          ...docsSource.getPages().map((page) => ({ path: page.url })),
          ...legalSource.getPages().map((page) => ({ path: page.url })),
          ...media.map((m) => ({ path: `/media/${m.id}`, lastmod: m.updatedAt })),
        ]);
        return new Response(xml, {
          headers: {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
        });
      },
    },
  },
});
