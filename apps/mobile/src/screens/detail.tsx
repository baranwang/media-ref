import { buildExternalUrl, type MediaItem } from "@media-ref/ui/lib/media";
import { Image } from "expo-image";
import { Link, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { loadMediaItem } from "../lib/api";
import { addRecent, useMyPlatforms } from "../lib/store";
import { useLoad } from "../lib/use-load";
import { rankOptions, watchOptions, type WatchOption } from "../lib/watch";
import {
  Badge,
  Card,
  color,
  CoverageBar,
  Icon,
  label,
  Message,
  Pill,
  Section,
  T,
  type,
} from "../ui";

export default function Detail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: item, loading, error } = useLoad(`media:${id}`, () => loadMediaItem(id));

  useEffect(() => {
    if (item) {
      const meta = [
        item.yearRange,
        item.category === "movie" ? "电影" : item.category === "anime" ? "动画" : "剧集",
      ];
      addRecent({
        id,
        title: item.title,
        meta: meta.filter(Boolean).join(" · "),
        posterUrl: item.posterUrl,
      });
    }
  }, [id, item]);

  if (loading) return <Message text="正在加载……" />;
  if (error !== undefined) return <Message text="加载失败，稍后再试" />;
  if (!item) return <Message text="找不到这部作品" />;
  return <DetailBody item={item} />;
}

function DetailBody({ item }: { item: MediaItem }) {
  const isMovie = item.type === "movie";
  const [season, setSeason] = useState(item.defaultSeason ?? 1);
  const { mine } = useMyPlatforms();
  const options = watchOptions(item, season);
  const { own, others, pick } = rankOptions(options, mine);
  const total =
    item.seasons.find((s) => s.season === season)?.episodeCount ||
    Math.max(1, ...options.flatMap((o) => o.segments.map((s) => s.end)));
  const open = (o: WatchOption) =>
    Linking.openURL(buildExternalUrl(o.row.namespace, o.nativeId, item.type));
  const meta = [
    isMovie ? "电影" : item.category === "anime" ? "动画" : "剧集",
    item.yearRange,
    item.region,
  ]
    .concat(isMovie ? [] : [`${item.seasons.length} 季 ${item.totalEpisodes ?? 0} 集`])
    .filter(Boolean)
    .join(" · ");

  const row = (o: WatchOption) => (
    <View
      key={o.row.id}
      style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14 }}
    >
      <Badge ns={o.row.namespace} />
      <View style={{ flex: 1, gap: 6 }}>
        <T style={type.headline} lines={1}>
          {label(o.row.namespace)}
          <T style={type.subhead} c={color.secondary}>
            {"  "}
            {o.row.label}
          </T>
        </T>
        {!isMovie && <CoverageBar segments={o.segments} total={total} />}
        <T style={type.footnote} c={color.secondary}>
          {isMovie
            ? o.previewOnly
              ? "只有预告 · 正片还没上线"
              : "正片"
            : `已确认 ${o.confirmed} / ${total} 集${o.pending ? " · 部分审核中" : ""}`}
        </T>
      </View>
      <Pill
        text={o.previewOnly ? "预告" : "去看"}
        muted={o.previewOnly}
        onPress={() => void open(o)}
      />
    </View>
  );

  const catalogs = item.catalogRows.flatMap((c) => {
    const nativeId = c.wholeMediaNativeId ?? c.segmentsBySeason?.[season]?.[0]?.nativeId;
    return nativeId ? [{ ...c, nativeId }] : [];
  });

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={{ paddingBottom: 48 }}
    >
      <View style={{ height: 380, justifyContent: "flex-end" }}>
        <Image
          source={item.backdropUrl ?? item.posterUrl}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          contentFit="cover"
        />
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            experimental_backgroundImage:
              "linear-gradient(to bottom, rgba(0,0,0,0.45) 0%, rgba(0,0,0,0.1) 40%, rgba(0,0,0,0.92) 100%)",
          }}
        />
        <View style={{ padding: 20, gap: 2 }}>
          <T style={type.footnote} c="rgba(255,255,255,0.7)">
            {meta}
          </T>
          <T style={type.largeTitle} c="#fff">
            {item.title}
          </T>
          {item.originalTitle && item.originalTitle !== item.title && (
            <T style={type.subhead} c="rgba(255,255,255,0.7)">
              {item.originalTitle}
            </T>
          )}
        </View>
      </View>

      {!isMovie && item.seasons.length > 1 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, padding: 16 }}
        >
          {item.seasons.map((s) => (
            <Pressable
              key={s.season}
              onPress={() => setSeason(s.season)}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 100,
                backgroundColor: s.season === season ? color.selected : color.fill,
              }}
            >
              <T style={{ ...type.subhead, fontWeight: s.season === season ? "600" : "400" }}>
                第 {s.season} 季
              </T>
            </Pressable>
          ))}
        </ScrollView>
      )}

      {pick && (
        <View style={{ paddingHorizontal: 16, paddingTop: 16, gap: 8, alignItems: "center" }}>
          <Pressable
            onPress={() => void open(pick)}
            style={({ pressed }) => ({
              alignSelf: "stretch",
              flexDirection: "row",
              justifyContent: "center",
              alignItems: "center",
              gap: 8,
              paddingVertical: 14,
              borderRadius: 100,
              backgroundColor: color.primary,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Icon name="play.fill" c={color.onPrimary} />
            <T style={type.headline} c={color.onPrimary}>
              用{label(pick.row.namespace)}看{isMovie ? "" : `第 ${season} 季`}
            </T>
          </Pressable>
          <T style={type.footnote} c={color.secondary}>
            {isMovie
              ? `${label(pick.row.namespace)}是你的平台，有正片`
              : own.length > 1
                ? `你的平台里，${label(pick.row.namespace)}这季集数最全`
                : `${label(pick.row.namespace)}是你的平台`}
          </T>
        </View>
      )}

      {options.length === 0 ? (
        <Message text={isMovie ? "还没有平台记录" : `第 ${season} 季还没有平台记录`} />
      ) : (
        <>
          <Section
            title="你的平台"
            sub={own.length ? undefined : "这里还没有你的平台"}
            action={
              <Link href="/platforms">
                <T style={type.subhead} c={color.tint}>
                  调整
                </T>
              </Link>
            }
          />
          {own.length > 0 && <Card>{own.map(row)}</Card>}
          {others.length > 0 && (
            <>
              <Section title="其他平台" sub="不在你的平台里，装了 App 会直接打开，没装就打开网页" />
              <Card>{others.map(row)}</Card>
            </>
          )}
        </>
      )}

      {catalogs.length > 0 && (
        <>
          <Section title="资料目录" />
          <Card>
            {catalogs.map((c) => (
              <Pressable
                key={c.id}
                onPress={() =>
                  void Linking.openURL(
                    c.externalUrl ?? buildExternalUrl(c.namespace, c.nativeId, item.type),
                  )
                }
                style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14 }}
              >
                <Badge ns={c.namespace} size={28} />
                <View style={{ flex: 1 }}>
                  <T style={type.body}>{label(c.namespace)}</T>
                  <T style={type.footnote} c={color.secondary}>
                    {c.roleLabel} · {c.nativeId}
                  </T>
                </View>
                <T style={type.subhead} c={color.secondary}>
                  打开
                </T>
                <Icon name="arrow.up.right" size={11} />
              </Pressable>
            ))}
          </Card>
        </>
      )}
    </ScrollView>
  );
}
