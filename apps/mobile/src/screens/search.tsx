import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { ScrollView, View } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { browse, cardId, cardMeta, imageUrl } from "../lib/api";
import { useLoad } from "../lib/use-load";
import { color, Message, Section, TitleRow } from "../ui";

// Also where Siri lands: the App Intent opens mediaref://search?q=….
export default function Search() {
  const router = useRouter();
  const q = (useLocalSearchParams<{ q?: string }>().q ?? "").trim();
  const result = useLoad(`search:${q}`, async () =>
    q ? browse.search({ query: q, limit: 20 }) : null,
  );
  // A query from Siri or the home screen arrives as `q`; show it in the tab bar's field.
  const bar = useRef<SearchBarCommands>(null);
  useEffect(() => {
    if (q) bar.current?.setText(q);
  }, [q]);
  const [best, ...rest] = result.data?.items ?? [];

  const row = (card: NonNullable<typeof best>) => (
    <TitleRow
      key={card.key}
      title={card.title}
      meta={cardMeta(card)}
      posterUrl={imageUrl(card.posterUrl)}
      platforms={card.platforms.length}
      onPress={() => router.push(`/media/${encodeURIComponent(cardId(card))}`)}
    />
  );
  const card = {
    marginHorizontal: 16,
    borderRadius: 22,
    backgroundColor: color.card,
    overflow: "hidden",
  } as const;

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: 40 }}
    >
      <Stack.SearchBar
        ref={bar}
        placeholder="片名，或粘贴任意平台的链接"
        onSearchButtonPress={(e) => router.setParams({ q: e.nativeEvent.text.trim() })}
      />
      {!q && <Message text="输入片名，或粘贴豆瓣、B 站等任意平台的链接" />}
      {result.loading && <Message text="正在搜索……" />}
      {result.error !== undefined && <Message text="搜索失败，稍后再试" />}
      {result.data && !best && <Message text="没有找到这部作品" />}
      {best && (
        <>
          <Section title={result.data?.matchedAsLink ? "链接对应的作品" : "最佳匹配"} />
          <View style={card}>{row(best)}</View>
        </>
      )}
      {rest.length > 0 && (
        <>
          <Section title="其他结果" />
          <View style={card}>{rest.map(row)}</View>
        </>
      )}
    </ScrollView>
  );
}
