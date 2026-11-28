import { create } from "@bufbuild/protobuf";
import { fromProtoMediaDocument } from "@media-ref/client";
import { AssociationStatus, MediaDocumentSchema, MediaType } from "@media-ref/client/proto";
import { TooltipProvider } from "@media-ref/ui/components/tooltip";
import { mediaItemFrom } from "@media-ref/ui/lib/media";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { MediaCardTitle } from "../src/media-card.tsx";
import { absoluteImageUrl, catalogKey } from "../src/poster.ts";

const CONFIRMED = AssociationStatus.CONFIRMED;

function doc(init: Parameters<typeof create<typeof MediaDocumentSchema>>[1]) {
  return fromProtoMediaDocument(create(MediaDocumentSchema, init));
}

function render(document: ReturnType<typeof doc>, requestedSeason?: number) {
  const item = mediaItemFrom(document.media.id, document, null)!;
  return renderToStaticMarkup(
    <TooltipProvider>
      <MediaCardTitle item={item} requestedSeason={requestedSeason} onOpen={() => {}} />
    </TooltipProvider>,
  );
}

const series = doc({
  media: {
    id: "m1",
    type: MediaType.TV,
    baseline: "tmdb",
    snapshot: {
      title: "进击的巨人",
      year: 2013,
      type: MediaType.TV,
      seasons: [
        { season: 1, episodeCount: 25 },
        { season: 4, episodeCount: 30 },
      ],
    },
  },
  externalIds: [{ namespace: "tmdb", nativeId: "tv:1429" }],
  variants: [{ id: "v1", namespace: "bilibili", label: "日语原声", isDefault: true }],
  associations: [
    { id: "a0", namespace: "tmdb", nativeId: "tv:1429", status: CONFIRMED },
    {
      id: "a1",
      namespace: "bilibili",
      nativeId: "ss38221",
      variantId: "v1",
      status: CONFIRMED,
      title: "最终季",
      segments: [{ season: 4, episodeStart: 1, episodeEnd: 16, baseline: "tmdb" }],
    },
    {
      id: "a2",
      namespace: "douban",
      nativeId: "26966580",
      status: CONFIRMED,
      title: "进击的巨人 最终季",
      segments: [{ season: 4, episodeStart: 1, episodeEnd: 16, baseline: "tmdb" }],
    },
    { id: "a3", namespace: "iqiyi", nativeId: "a_1", status: AssociationStatus.DELISTED },
  ],
});

describe("MediaCardTitle", () => {
  test("opens on the latest season and shows platform and catalog rows", () => {
    const html = render(series);
    expect(html).toContain("进击的巨人");
    expect(html).toContain("剧集 · 2013 · 2 季 · 55 集");
    expect(html).toContain("1 个平台可看");
    expect(html).toContain("哔哩哔哩");
    expect(html).toContain("日语原声");
    expect(html).toContain("最终季");
    expect(html).not.toContain("爱奇艺"); // delisted
    // Catalogs: TMDB covers the whole title, Douban this season.
    expect(html).toContain("tv:1429");
    expect(html).toContain("整部");
    expect(html).toContain("进击的巨人 最终季");
    expect(html.match(/去看 ↗/g)).toHaveLength(1);
    expect(html.match(/打开 ↗/g)).toHaveLength(2);
  });

  test("hides platforms with nothing for the requested season", () => {
    const html = render(series, 1);
    expect(html).toContain("第 1 季还没在任何平台确认到");
    expect(html).not.toContain("去看 ↗");
    expect(html).toContain("tv:1429"); // the whole-title catalog entry still applies
  });

  test("says when no platform has the title, without listing where it was not found", () => {
    const html = render(
      doc({
        media: { id: "m2", type: MediaType.TV, snapshot: { title: "胆大党", type: MediaType.TV } },
        platformStatuses: { youku: { status: 2 } },
      }),
    );
    expect(html).toContain("还没有平台记录");
    expect(html).toContain("还没在任何平台确认到这部剧");
    expect(html).not.toContain("优酷");
  });

  test("lists a movie's pages without coverage bars", () => {
    const html = render(
      doc({
        media: {
          id: "m3",
          type: MediaType.MOVIE,
          snapshot: { title: "流浪地球2", year: 2023, type: MediaType.MOVIE },
        },
        associations: [
          {
            id: "b1",
            namespace: "youku",
            nativeId: "cc001f06962411de83b1",
            status: AssociationStatus.SEED_UNCONFIRMED,
            title: "流浪地球2",
          },
        ],
      }),
    );
    expect(html).toContain("电影 · 2023");
    expect(html).toContain("待审核");
    expect(html).not.toContain("已确认"); // no legend for movies
  });
});

describe("poster", () => {
  test("takes artwork from TMDB first, as the website does", () => {
    expect(catalogKey(series)).toBe("tmdb:tv:1429");
  });

  test("points the website's relative Douban proxy at mediaref.org", () => {
    expect(absoluteImageUrl("/img/douban?u=x")).toBe("https://mediaref.org/img/douban?u=x");
    expect(absoluteImageUrl("https://image.tmdb.org/a.jpg")).toBe("https://image.tmdb.org/a.jpg");
  });
});
