import { BROWSE_SLUGS, DISCOVERY_CATALOGS, type BrowseSlug } from "@media-ref/ui/lib/catalogs";
import { useRouter } from "expo-router";
import { useEffect, useId, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Stop, Text as SvgText } from "react-native-svg";
import { browse, cardId, imageUrl } from "../lib/api";
import { useRecent } from "../lib/store";
import { useLoad } from "../lib/use-load";
import {
  Bone,
  color,
  Icon,
  Message,
  PlatformLogos,
  Poster,
  Skeleton,
  T,
  type,
  useSidePadding,
} from "../ui";

const SHELF_SIZE = 10;
const CARD_W = 148;
const CARD_H = 222;

export default function Home() {
  const router = useRouter();
  const recent = useRecent();
  const open = (id: string) => router.push(`/media/${encodeURIComponent(id)}`);
  const side = useSidePadding();
  const shelf = useShelfInsets();
  // Each shelf loads on its own; a pull reloads them all and spins until the last one lands.
  const reloads = useRef(new Map<BrowseSlug, () => Promise<void>>()).current;
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    void Promise.all([...reloads.values()].map((r) => r())).finally(() => setRefreshing(false));
  };
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[{ paddingBottom: 40 }, side]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      {recent.length > 0 && (
        <>
          <SectionHeader title="最近查过" />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} {...shelf}>
            {recent.map((r) => (
              <Pressable key={r.id} onPress={() => open(r.id)} style={{ width: 84, gap: 6 }}>
                <Poster url={r.posterUrl} w={84} h={126} r={10} />
                <T style={type.caption} c={color.secondary} lines={1}>
                  {r.title}
                </T>
              </Pressable>
            ))}
          </ScrollView>
        </>
      )}
      {BROWSE_SLUGS.map((slug) => (
        <Shelf key={slug} slug={slug} onOpen={open} reloads={reloads} />
      ))}
    </ScrollView>
  );
}

function SectionHeader({
  title,
  sub,
  onPress,
}: {
  title: string;
  sub?: string;
  onPress?: () => void;
}) {
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      style={{ paddingHorizontal: 16, paddingTop: 20, paddingBottom: 10, gap: 2 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <T style={type.title3}>{title}</T>
        {onPress && <Icon name="chevron.right" size={15} c={color.secondary} />}
      </View>
      {sub && (
        <T style={type.footnote} c={color.secondary}>
          {sub}
        </T>
      )}
    </Pressable>
  );
}

/** One catalog's trending titles; the header opens the catalog page with the full list. */
function Shelf({
  slug,
  onOpen,
  reloads,
}: {
  slug: BrowseSlug;
  onOpen: (id: string) => void;
  reloads: Map<BrowseSlug, () => Promise<void>>;
}) {
  const router = useRouter();
  const shelf = useShelfInsets();
  const config = DISCOVERY_CATALOGS[slug];
  const items = useLoad(
    `trending:${slug}:${SHELF_SIZE}`,
    async () => (await browse.listTrending({ namespace: slug, limit: SHELF_SIZE })).items,
  );
  const { reload } = items;
  useEffect(() => {
    reloads.set(slug, reload);
    return () => void reloads.delete(slug);
  }, [reloads, slug, reload]);
  // A catalog with nothing trending (e.g. Trakt without a client id) gets no shelf at all.
  if (items.data?.length === 0) return null;
  return (
    <>
      <SectionHeader
        title={config.shelfTitle}
        sub={config.shelfSubtitle}
        onPress={() => router.push(`/discover/${slug}`)}
      />
      {items.loading && <ShelfSkeleton />}
      {items.error !== undefined && (
        <Message text={`${config.title} 的热门内容暂时加载不出来`} onRetry={reload} />
      )}
      {items.data && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} {...shelf}>
          {items.data.map((card, i) => (
            <Pressable
              key={card.key}
              onPress={() => onOpen(cardId(card))}
              style={{ width: CARD_W, gap: 8 }}
            >
              <View>
                <Poster url={imageUrl(card.posterUrl)} w={CARD_W} h={CARD_H} r={16} />
                {/* Light top shade so the rank stays readable on bright posters. */}
                <View
                  pointerEvents="none"
                  style={{
                    ...StyleSheet.absoluteFill,
                    borderRadius: 16,
                    experimental_backgroundImage:
                      "linear-gradient(to bottom, rgba(0,0,0,0.4) 0%, rgba(0,0,0,0) 30%)",
                  }}
                />
                <Rank n={i + 1} />
              </View>
              <View style={{ gap: 4 }}>
                <T style={type.headline} lines={1}>
                  {card.title}
                </T>
                <PlatformLogos platforms={card.platforms} size={16} />
              </View>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </>
  );
}

/** Placeholder cards in the shelf's exact shape while the catalog loads. */
function ShelfSkeleton() {
  return (
    <Skeleton style={{ flexDirection: "row", gap: 12, paddingHorizontal: 16, overflow: "hidden" }}>
      {[0, 1, 2].map((i) => (
        <View key={i} style={{ width: CARD_W, gap: 8 }}>
          <Bone w={CARD_W} h={CARD_H} r={16} />
          <View style={{ gap: 6, paddingTop: 2 }}>
            <Bone w={104} h={16} />
            <Bone w={56} h={14} />
          </View>
        </View>
      ))}
    </Skeleton>
  );
}

/** The rank numeral: white fading down (as in the design), with a soft shadow. */
function Rank({ n }: { n: number }) {
  const id = useId();
  const w = String(n).length * 22 + 8;
  return (
    <Svg width={w} height={46} style={{ position: "absolute", left: 12, top: 4 }}>
      <Defs>
        <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor="#fff" stopOpacity={0.95} />
          <Stop offset="1" stopColor="#fff" stopOpacity={0.48} />
        </LinearGradient>
      </Defs>
      <SvgText x={1} y={37} fontSize={34} fontWeight="700" fill="#000" fillOpacity={0.35}>
        {n}
      </SvgText>
      <SvgText x={0} y={36} fontSize={34} fontWeight="700" fill={`url(#${id})`}>
        {n}
      </SvgText>
    </Svg>
  );
}

/** Shelves run under the side insets to the screen edge, like the App Store's, and start inside them. */
function useShelfInsets() {
  const { paddingLeft: left, paddingRight: right } = useSidePadding();
  return {
    style: { marginLeft: -left, marginRight: -right },
    contentContainerStyle: { gap: 12, paddingLeft: 16 + left, paddingRight: 16 + right },
  };
}
