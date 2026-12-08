import * as Clipboard from "expo-clipboard";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { browse, cardId, cardMeta, imageUrl } from "../lib/api";
import { useRecent } from "../lib/store";
import { useLoad } from "../lib/use-load";
import { color, Icon, Message, Pill, Poster, Section, T, TitleRow, type } from "../ui";

const CATALOGS = [
  ["tmdb", "TMDB"],
  ["douban", "豆瓣"],
  ["bangumi", "Bangumi"],
] as const;

export default function Home() {
  const router = useRouter();
  const recent = useRecent();
  const [catalog, setCatalog] = useState<(typeof CATALOGS)[number][0]>("tmdb");
  const trending = useLoad(
    `trending:${catalog}`,
    async () => (await browse.listTrending({ namespace: catalog, limit: 10 })).items,
  );

  // Only ask iOS whether the clipboard holds a URL; reading it waits for a tap (paste prompt).
  const [hasLink, setHasLink] = useState(false);
  useFocusEffect(
    useCallback(() => {
      Clipboard.hasUrlAsync().then(setHasLink, () => setHasLink(false));
    }, []),
  );
  // /search lives in the search tab, so this switches tabs.
  const search = (q: string) =>
    q.trim() && router.push({ pathname: "/search", params: { q: q.trim() } });

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: 40 }}
    >
      {hasLink && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            margin: 16,
            padding: 14,
            borderRadius: 22,
            backgroundColor: color.card,
          }}
        >
          <Icon name="link" c={color.tint} />
          <View style={{ flex: 1 }}>
            <T style={type.headline}>剪贴板里有一个链接</T>
            <T style={type.footnote} c={color.secondary}>
              豆瓣、B 站、腾讯视频……查它在哪看
            </T>
          </View>
          <Pill text="查一下" onPress={async () => search((await Clipboard.getUrlAsync()) ?? "")} />
        </View>
      )}

      {recent.length > 0 && (
        <>
          <Section title="最近查过" />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 12, paddingHorizontal: 16 }}
          >
            {recent.map((r) => (
              <Pressable
                key={r.id}
                onPress={() => router.push(`/media/${encodeURIComponent(r.id)}`)}
                style={{ width: 84, gap: 4 }}
              >
                <Poster url={r.posterUrl} w={84} h={126} r={10} />
                <T style={{ ...type.caption, fontWeight: "600" }} lines={1}>
                  {r.title}
                </T>
              </Pressable>
            ))}
          </ScrollView>
        </>
      )}

      <Section
        title="热门"
        action={
          <View
            style={{
              flexDirection: "row",
              backgroundColor: color.fill,
              borderRadius: 100,
              padding: 2,
            }}
          >
            {CATALOGS.map(([ns, name]) => (
              <Pressable
                key={ns}
                onPress={() => setCatalog(ns)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 5,
                  borderRadius: 100,
                  backgroundColor: ns === catalog ? color.selected : undefined,
                }}
              >
                <T style={{ ...type.footnote, fontWeight: ns === catalog ? "600" : "400" }}>
                  {name}
                </T>
              </Pressable>
            ))}
          </View>
        }
      />
      <View
        style={{
          marginHorizontal: 16,
          borderRadius: 22,
          backgroundColor: color.card,
          overflow: "hidden",
        }}
      >
        {trending.loading && <Message text="正在加载……" />}
        {trending.error !== undefined && <Message text="热门加载失败，稍后再试" />}
        {trending.data?.map((card, i) => (
          <TitleRow
            key={card.key}
            rank={i + 1}
            title={card.title}
            meta={cardMeta(card)}
            posterUrl={imageUrl(card.posterUrl)}
            platforms={card.platforms.length}
            onPress={() => router.push(`/media/${encodeURIComponent(cardId(card))}`)}
          />
        ))}
      </View>
    </ScrollView>
  );
}
