import { NAMESPACE_LABELS } from "@media-ref/ui/components/brand-logos";
import { categoryLabelOf } from "#/components/media-card";
import { SITE_URL } from "./site";
import type { MediaItem } from "./types";

const DESCRIPTION_MAX = 160;

/** Head tags for a media detail page: one canonical URL, a specific description, and JSON-LD. */
export function mediaSeo(media: MediaItem) {
  // A catalog-key URL of a title in the library and the query-string variants all point here.
  const url = `${SITE_URL}/media/${media.mediaId ?? media.id}`;
  const isMovie = media.type === "movie";
  const platforms = [
    ...new Set(
      media.platformRows
        .filter((row) =>
          Object.values(row.segmentsBySeason).some((segments) =>
            segments.some((s) => s.status === "confirmed"),
          ),
        )
        .map((row) => NAMESPACE_LABELS[row.namespace]),
    ),
  ];
  const name = `${media.title}${media.originalTitle && media.originalTitle !== media.title ? ` ${media.originalTitle}` : ""}`;
  const lead = `${name}${media.year ? `（${media.year}）` : ""}${categoryLabelOf(media.category)}`;
  const where = platforms.length
    ? `可在${platforms.join("、")}观看，查看各平台播放链接与分集覆盖。`
    : "暂未收录播放平台，查看各视频平台的收录进展。";
  const full = `${lead}，${where}${media.synopsis ? media.synopsis.replace(/\s+/g, " ").trim() : ""}`;
  const description =
    full.length > DESCRIPTION_MAX ? `${full.slice(0, DESCRIPTION_MAX - 1)}…` : full;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": isMovie ? "Movie" : "TVSeries",
    name: media.title,
    ...(media.originalTitle && media.originalTitle !== media.title
      ? { alternateName: media.originalTitle }
      : {}),
    url,
    // Relative images go through our proxy, which robots.txt keeps crawlers off.
    ...(media.posterUrl?.startsWith("https://") ? { image: media.posterUrl } : {}),
    ...(media.synopsis ? { description: media.synopsis } : {}),
    ...(media.year ? { datePublished: String(media.year) } : {}),
    ...(media.genres.length ? { genre: media.genres } : {}),
    ...(!isMovie && media.seasons.length ? { numberOfSeasons: media.seasons.length } : {}),
  };

  // A landscape backdrop fills the large share card; a poster only suits the small one.
  const absolute = (src: string | null) => (src?.startsWith("/") ? `${SITE_URL}${src}` : src);
  const backdrop = absolute(media.backdropUrl);
  const image = backdrop ?? absolute(media.posterUrl);

  return {
    url,
    image,
    twitterCard: backdrop ? "summary_large_image" : "summary",
    description,
    ogType: isMovie ? "video.movie" : "video.tv_show",
    // `<` escaped so a title can never close the script tag.
    jsonLd: JSON.stringify(jsonLd).replace(/</g, "\\u003c"),
  };
}
