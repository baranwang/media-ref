import { DISCOVERY_CATALOGS, isBrowseSlug } from "@media-ref/ui/lib/catalogs";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { RefreshControl, ScrollView } from "react-native";
import { browse, cardId, cardMeta, imageUrl } from "../lib/api";
import { useLoad } from "../lib/use-load";
import {
  color,
  Message,
  T,
  TitleList,
  TitleRow,
  TitleRowsSkeleton,
  type,
  useSidePadding,
} from "../ui";

// Same list as the website's /discover/$catalog: up to 40 titles in the catalog's own order.
const PAGE_SIZE = 40;

export default function Discover() {
  const router = useRouter();
  const { catalog } = useLocalSearchParams<{ catalog: string }>();
  const slug = isBrowseSlug(catalog) ? catalog : "tmdb";
  const config = DISCOVERY_CATALOGS[slug];
  const items = useLoad(
    `trending:${slug}:${PAGE_SIZE}`,
    async () => (await browse.listTrending({ namespace: slug, limit: PAGE_SIZE })).items,
  );
  const side = useSidePadding();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[{ paddingBottom: 40 }, side]}
      refreshControl={<RefreshControl refreshing={items.refreshing} onRefresh={items.reload} />}
    >
      <Stack.Screen options={{ title: config.shelfTitle }} />
      <T style={{ ...type.subhead, paddingHorizontal: 16, paddingBottom: 8 }} c={color.secondary}>
        {config.shelfSubtitle}
      </T>
      {items.loading && <TitleRowsSkeleton count={8} />}
      {items.error !== undefined && (
        <Message text={`${config.title} 的热门内容暂时加载不出来`} onRetry={items.reload} />
      )}
      {items.data?.length === 0 && <Message text="现在没有热门内容" />}
      {!!items.data?.length && (
        <TitleList>
          {items.data.map((card) => (
            <TitleRow
              key={card.key}
              title={card.title}
              meta={cardMeta(card)}
              posterUrl={imageUrl(card.posterUrl)}
              platforms={card.platforms}
              onPress={() => router.push(`/media/${encodeURIComponent(cardId(card))}`)}
            />
          ))}
        </TitleList>
      )}
    </ScrollView>
  );
}
