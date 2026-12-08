import { useRouter } from "expo-router";
import { ScrollView, View } from "react-native";
import { browse, cardId, cardMeta, imageUrl } from "../lib/api";
import { useLoad } from "../lib/use-load";
import { color, Message, T, TitleRow, type } from "../ui";

/** Titles people looked up that have no platform page yet; the exploration agent works on these. */
export default function Wanted() {
  const router = useRouter();
  const demands = useLoad("demands", async () => (await browse.listDemands({ limit: 30 })).demands);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: 40 }}
    >
      <T style={{ ...type.subhead, paddingHorizontal: 20, paddingBottom: 12 }} c={color.secondary}>
        有人查过、但还不知道在哪看的作品。探索 agent 会按这个顺序去各平台找。
      </T>
      {demands.loading && <Message text="正在加载……" />}
      {demands.error !== undefined && <Message text="加载失败，稍后再试" />}
      {demands.data?.length === 0 && <Message text="现在没有待贡献的作品" />}
      {!!demands.data?.length && (
        <View
          style={{
            marginHorizontal: 16,
            borderRadius: 22,
            backgroundColor: color.card,
            overflow: "hidden",
          }}
        >
          {demands.data.flatMap(({ id, card, season, demandCount }) =>
            card
              ? [
                  <TitleRow
                    key={id}
                    title={season ? `${card.title} 第 ${season} 季` : card.title}
                    meta={`${cardMeta(card)} · ${demandCount} 次查询`}
                    posterUrl={imageUrl(card.posterUrl)}
                    platforms={0}
                    onPress={() => router.push(`/media/${encodeURIComponent(cardId(card))}`)}
                  />,
                ]
              : [],
          )}
        </View>
      )}
    </ScrollView>
  );
}
