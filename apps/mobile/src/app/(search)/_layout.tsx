import { Stack } from "expo-router";
import { TabStack } from "../../screens/tab-stack";

export const unstable_settings = { anchor: "search" };

export default function Layout() {
  return (
    <TabStack>
      <Stack.Screen
        name="search"
        options={{ title: "搜索", headerLargeTitleEnabled: true, headerTransparent: true }}
      />
    </TabStack>
  );
}
