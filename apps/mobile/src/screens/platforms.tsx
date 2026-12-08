import { PLATFORM_NAMESPACES } from "@media-ref/client";
import { ScrollView, Switch, View } from "react-native";
import { setPlatformEnabled, useMyPlatforms } from "../lib/store";
import { Badge, Card, color, label, T, type } from "../ui";

export default function Platforms() {
  const { mine, installed } = useMyPlatforms();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ gap: 14, paddingVertical: 16 }}
    >
      <T style={{ ...type.subhead, paddingHorizontal: 20 }} c={color.secondary}>
        打开的平台排在“在哪看”的最前面，主按钮也从这里面挑。装了的 App
        会自动打开；没装但有会员（比如在电视上看）也可以手动打开。
      </T>
      <Card>
        {PLATFORM_NAMESPACES.map((ns) => (
          <View
            key={ns}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 16,
              paddingVertical: 11,
            }}
          >
            <Badge ns={ns} size={28} />
            <View style={{ flex: 1 }}>
              <T style={type.body}>{label(ns)}</T>
              <T style={type.footnote} c={installed.has(ns) ? color.tint : color.secondary}>
                {installed.has(ns) ? "已安装" : "没装"}
              </T>
            </View>
            <Switch
              value={mine.has(ns)}
              onValueChange={(on) => setPlatformEnabled(ns, on)}
              trackColor={{ true: color.primary }}
            />
          </View>
        ))}
      </Card>
      <T style={{ ...type.footnote, paddingHorizontal: 36 }} c={color.secondary}>
        只保存在这台手机上，不需要登录。
      </T>
    </ScrollView>
  );
}
