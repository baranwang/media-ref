import { describe, expect, test } from "vite-plus/test";
import { mediaSeo } from "#/lib/media-seo";
import type { MediaItem } from "#/lib/types";

const base: MediaItem = {
  id: "tmdb:tv:1",
  mediaId: "11111111-1111-4111-8111-111111111111",
  catalogKey: "tmdb:tv:1",
  type: "tv",
  category: "tv",
  title: "漫长的季节",
  originalTitle: null,
  yearRange: "2023",
  year: 2023,
  region: "",
  statusLabel: "",
  genres: ["剧情"],
  synopsis: "一个出租车司机</script>的故事。",
  credits: [],
  posterUrl: "/img/douban?u=x",
  backdropUrl: null,
  baseline: null,
  seasons: [{ season: 1, episodeCount: 12 }],
  platformRows: [
    {
      id: "r1",
      namespace: "tencent",
      variantId: null,
      label: "",
      segmentsBySeason: {
        1: [{ id: "s1", title: "", nativeId: "x", start: 1, end: 12, status: "confirmed" }],
      },
    },
    {
      id: "r2",
      namespace: "bilibili",
      variantId: null,
      label: "",
      segmentsBySeason: {
        1: [{ id: "s2", title: "", nativeId: "y", start: 1, end: 12, status: "pending" }],
      },
    },
  ],
  catalogRows: [],
};

describe("mediaSeo", () => {
  test("canonical uses the media id and the description names confirmed platforms only", () => {
    const seo = mediaSeo(base);
    expect(seo.url).toBe("https://mediaref.org/media/11111111-1111-4111-8111-111111111111");
    expect(seo.description).toContain("漫长的季节（2023）剧集，可在腾讯视频观看");
    expect(seo.description).not.toContain("哔哩哔哩");
    expect(seo.ogType).toBe("video.tv_show");
    // No backdrop: the proxied poster, made absolute, on the small card.
    expect(seo.image).toBe("https://mediaref.org/img/douban?u=x");
    expect(seo.twitterCard).toBe("summary");
  });

  test("JSON-LD cannot break out of its script tag and skips proxied images", () => {
    const seo = mediaSeo(base);
    expect(seo.jsonLd).not.toContain("</script>");
    const ld = JSON.parse(seo.jsonLd);
    expect(ld["@type"]).toBe("TVSeries");
    expect(ld.numberOfSeasons).toBe(1);
    expect(ld.image).toBeUndefined();
  });

  test("a title outside the library is canonical at its catalog key; long text is cut", () => {
    const seo = mediaSeo({
      ...base,
      mediaId: null,
      type: "movie",
      category: "movie",
      platformRows: [],
      synopsis: "长".repeat(400),
    });
    expect(seo.url).toBe("https://mediaref.org/media/tmdb:tv:1");
    expect(seo.description).toContain("暂未收录播放平台");
    expect(seo.description.length).toBe(160);
    expect(JSON.parse(seo.jsonLd)["@type"]).toBe("Movie");
  });

  test("a backdrop wins as the share image, on the large card", () => {
    const seo = mediaSeo({ ...base, backdropUrl: "https://image.tmdb.org/t/p/w1280/b.jpg" });
    expect(seo.image).toBe("https://image.tmdb.org/t/p/w1280/b.jpg");
    expect(seo.twitterCard).toBe("summary_large_image");
  });
});
