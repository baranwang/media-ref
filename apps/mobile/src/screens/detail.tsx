import { buildExternalUrl, formatAiringSeasonLabel, type MediaItem } from "@media-ref/ui/lib/media";
import { Image } from "expo-image";
import { Link, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { getColors } from "react-native-image-colors";
import {
  ActivityIndicator,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  View,
} from "react-native";
import Animated, {
  interpolate,
  interpolateColor,
  useAnimatedRef,
  useAnimatedStyle,
  useScrollOffset,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { loadMediaItem } from "../lib/api";
import { BLACK, pageTint, rgba, type RGB } from "../lib/tint";
import { catalogAppUrl, openPreferringApp } from "../lib/links";
import * as WebBrowser from "expo-web-browser";
import { addRecent, useMyPlatforms } from "../lib/store";
import { useLoad } from "../lib/use-load";
import { rankOptions, watchOptions, type WatchOption } from "../lib/watch";
import {
  Bone,
  Logo,
  Card,
  color,
  CoverageBar,
  Icon,
  label,
  Message,
  Pill,
  Section,
  Skeleton,
  T,
  type,
} from "../ui";

const HERO = 380;
/** Height of the iOS 26 floating tab bar above the home-indicator inset. */
const TAB_BAR = 64;
const FADE_MS = 400;
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
/** Darkens the backdrop towards the page color so it ends flush with the page. */
const heroFade = (page: RGB) =>
  `linear-gradient(to bottom, rgba(0,0,0,0.45) 0%, rgba(0,0,0,0.1) 35%, ${rgba(page, 0.7)} 72%, ${rgba(page)} 100%)`;

/** Web pages open in a page sheet (Safari view) over the app instead of switching to Safari. */
const openWebSheet = (url: string) =>
  WebBrowser.openBrowserAsync(url, {
    presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
    controlsColor: color.tint,
    dismissButtonStyle: "close",
  });

export default function Detail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const {
    data: item,
    loading,
    error,
    refreshing,
    reload,
  } = useLoad(`media:${id}`, () => loadMediaItem(id));

  useEffect(() => {
    if (item) {
      const meta = [
        item.yearRange,
        item.category === "movie" ? "电影" : item.category === "anime" ? "动画" : "剧集",
      ];
      addRecent({
        // The same title opens under a catalog key or its MediaRef id; record it once.
        id: item.mediaId ?? id,
        title: item.title,
        meta: meta.filter(Boolean).join(" · "),
        posterUrl: item.posterUrl,
      });
    }
  }, [id, item]);

  if (loading) return <DetailSkeleton />;
  if (error !== undefined) return <Message text="加载失败" onRetry={reload} />;
  if (!item) return <Message text="找不到这部作品" />;
  return <DetailBody id={id} item={item} refreshing={refreshing} onRefresh={reload} />;
}

/** The title and the platform card where they will land; the hero stays black, as it is
 * until the backdrop loads. */
function DetailSkeleton() {
  return (
    <Skeleton>
      <View style={{ height: HERO, justifyContent: "flex-end" }}>
        <View style={{ padding: 20, gap: 10 }}>
          <Bone w={140} h={13} />
          <Bone w="65%" h={34} r={6} />
        </View>
      </View>
      <View style={{ paddingHorizontal: 16, paddingTop: 16, gap: 12 }}>
        <Bone w={72} h={22} r={6} />
        <Bone w="100%" h={150} r={22} />
      </View>
    </Skeleton>
  );
}

/** The backdrop's tint for the page background; black until the colors arrive or if they can't be read. */
function useImageTint(url: string | null): RGB {
  const [tint, setTint] = useState<RGB>(BLACK);
  useEffect(() => {
    if (!url) return;
    let live = true;
    getColors(url, { cache: true, key: url, quality: "lowest" }).then(
      (c) =>
        live &&
        setTint(
          pageTint(c.platform === "ios" ? c.background : "dominant" in c ? c.dominant : "#000"),
        ),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [url]);
  return tint;
}

function DetailBody({
  id,
  item,
  refreshing,
  onRefresh,
}: {
  id: string;
  item: MediaItem;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const isMovie = item.type === "movie";
  const [season, setSeason] = useState(item.defaultSeason ?? 1);
  const { mine, installed } = useMyPlatforms();
  const options = watchOptions(item, season);
  const { own, others, pick } = rankOptions(options, mine);
  const total =
    item.seasons.find((s) => s.season === season)?.episodeCount ||
    Math.max(1, ...options.flatMap((o) => o.segments.map((s) => s.end)));
  // With the platform's app installed, its universal link opens the app; without it, stay in
  // MediaRef and show the page in a sheet rather than leaving for Safari.
  const open = (o: WatchOption) => {
    const url = buildExternalUrl(o.row.namespace, o.nativeId, item.type);
    return installed.has(o.row.namespace) ? Linking.openURL(url) : openWebSheet(url);
  };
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
      <Logo ns={o.row.namespace} />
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
            : o.airedThrough !== undefined
              ? `${formatAiringSeasonLabel(o.airedThrough)}${o.pending ? " · 部分审核中" : ""}`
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

  // Pulling down stretches the backdrop to fill the gap (as iOS apps do); scrolling up moves it
  // at half speed.
  const insets = useSafeAreaInsets();
  // The page ignores automatic insets for the full-bleed hero, so keep everything else clear of
  // side insets by hand (on iPhone Duo the status column and the tab bar sit on the right).
  const side = { marginLeft: insets.left, marginRight: insets.right };
  const tint = useImageTint(item.backdropUrl ?? item.posterUrl);
  // The tint arrives after the page shows, so fade it in from black together with the
  // backdrop (same duration as its transition) instead of snapping.
  const [heroLoaded, setHeroLoaded] = useState(false);
  const shown = useSharedValue(0);
  useEffect(() => {
    if (tint !== BLACK && heroLoaded) shown.value = withTiming(1, { duration: FADE_MS });
  }, [tint, heroLoaded, shown]);
  const tintColor = rgba(tint);
  const pageStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(shown.value, [0, 1], ["#000", tintColor]),
  }));
  const tintedStyle = useAnimatedStyle(() => ({ opacity: shown.value }));
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const offset = useScrollOffset(scrollRef);
  const heroStyle = useAnimatedStyle(() => ({
    transform: [
      // Moves only when pulled down; scrolling up it stays with the content, so its faded
      // bottom edge never slides over the sections below.
      { translateY: interpolate(offset.value, [-HERO, 0], [-HERO / 2, 0], "clamp") },
      { scale: interpolate(offset.value, [-HERO, 0, HERO], [2, 1, 1]) },
    ],
  }));

  const catalogs = item.catalogRows.flatMap((c) => {
    const nativeId = c.wholeMediaNativeId ?? c.segmentsBySeason?.[season]?.[0]?.nativeId;
    return nativeId ? [{ ...c, nativeId }] : [];
  });

  return (
    <Animated.ScrollView
      ref={scrollRef}
      style={pageStyle}
      contentInsetAdjustmentBehavior="never"
      // The hero opts out of automatic insets, so leave room for the floating tab bar by hand.
      contentContainerStyle={{ paddingBottom: insets.bottom + TAB_BAR + 24 }}
      // The stretching hero covers the native spinner, so it stays clear and the hero shows its own.
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="transparent" />
      }
    >
      {/* Shares the website's page for this title, which anyone can open without the app. */}
      {/* A native bar button, so iOS places it with the back button (on iPhone Duo, in the side column). */}
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          icon="square.and.arrow.up"
          accessibilityLabel="分享"
          onPress={() =>
            void Share.share({
              message: item.title,
              url: `https://mediaref.org/media/${encodeURIComponent(item.mediaId ?? id)}`,
            })
          }
        />
      </Stack.Toolbar>
      <View style={{ height: HERO, justifyContent: "flex-end" }}>
        <Animated.View
          style={[{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }, heroStyle]}
        >
          <Image
            source={item.backdropUrl ?? item.posterUrl}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            contentFit="cover"
            transition={FADE_MS}
            onLoad={() => setHeroLoaded(true)}
          />
          <View style={[FILL, { experimental_backgroundImage: heroFade(BLACK) }]} />
          <Animated.View
            style={[FILL, { experimental_backgroundImage: heroFade(tint) }, tintedStyle]}
          />
        </Animated.View>
        {refreshing && (
          // Where the native spinner would show if the hero did not cover it.
          <ActivityIndicator
            color="#fff"
            style={{ position: "absolute", top: insets.top + 12, alignSelf: "center" }}
          />
        )}
        <View style={[side, { padding: 20, gap: 2 }]}>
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

      <View style={side}>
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

        {options.length > 0 && (
          <>
            {/* With none of the user's platforms here, one plain list; "调整" stays reachable. */}
            <Section
              title={own.length ? "你的平台" : "在哪看"}
              action={
                <Link href="/platforms">
                  <T style={type.subhead} c={color.tint}>
                    调整
                  </T>
                </Link>
              }
            />
            <Card>{(own.length ? own : others).map(row)}</Card>
            {own.length > 0 && others.length > 0 && (
              <>
                <Section title="其他平台" />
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
                    void openPreferringApp(
                      catalogAppUrl(c.namespace, c.nativeId),
                      c.externalUrl ?? buildExternalUrl(c.namespace, c.nativeId, item.type),
                      (url) => Linking.openURL(url),
                      openWebSheet,
                    )
                  }
                  style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14 }}
                >
                  <Logo ns={c.namespace} size={28} />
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
      </View>
    </Animated.ScrollView>
  );
}
