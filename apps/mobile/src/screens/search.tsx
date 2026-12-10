import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { RefreshControl, ScrollView } from "react-native";
import type { SearchBarCommands } from "react-native-screens";
import { browse, cardId, cardMeta, imageUrl } from "../lib/api";
import { useLoad } from "../lib/use-load";
import { Message, Section, TitleList, TitleRow, TitleRowsSkeleton, useSidePadding } from "../ui";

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
      platforms={card.platforms}
      onPress={() => router.push(`/media/${encodeURIComponent(cardId(card))}`)}
    />
  );

  const side = useSidePadding();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[{ paddingBottom: 40 }, side]}
      // Nothing to refresh until there is a query.
      refreshControl={
        q ? <RefreshControl refreshing={result.refreshing} onRefresh={result.reload} /> : undefined
      }
    >
      <Stack.SearchBar
        ref={bar}
        placeholder="片名，或粘贴任意平台的链接"
        onSearchButtonPress={(e) => router.setParams({ q: e.nativeEvent.text.trim() })}
      />
      {!q && <Message text="输入片名，或粘贴豆瓣、B 站等任意平台的链接" />}
      {result.loading && <TitleRowsSkeleton count={6} style={{ paddingTop: 16 }} />}
      {result.error !== undefined && <Message text="搜索失败" onRetry={result.reload} />}
      {result.data && !best && <Message text="没有找到这部作品" />}
      {best && (
        <>
          <Section inset={16} title={result.data?.matchedAsLink ? "链接对应的作品" : "最佳匹配"} />
          <TitleList>{[row(best)]}</TitleList>
        </>
      )}
      {rest.length > 0 && (
        <>
          <Section inset={16} title="其他结果" />
          <TitleList>{rest.map(row)}</TitleList>
        </>
      )}
    </ScrollView>
  );
}
