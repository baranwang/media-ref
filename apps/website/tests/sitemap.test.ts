import { describe, expect, test } from "vite-plus/test";
import { sitemapXml } from "#/lib/sitemap";

describe("sitemapXml", () => {
  test("writes absolute, escaped locs with optional lastmod", () => {
    const xml = sitemapXml("https://mediaref.org", [
      { path: "/" },
      { path: "/media/abc", lastmod: "2026-12-01T00:00:00.000Z" },
      { path: "/docs/a&b" },
    ]);
    expect(xml).toContain("<url><loc>https://mediaref.org/</loc></url>");
    expect(xml).toContain(
      "<url><loc>https://mediaref.org/media/abc</loc><lastmod>2026-12-01T00:00:00.000Z</lastmod></url>",
    );
    expect(xml).toContain("<loc>https://mediaref.org/docs/a&amp;b</loc>");
  });
});
