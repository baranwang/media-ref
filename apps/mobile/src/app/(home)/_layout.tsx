import { Stack } from "expo-router";
import { TabStack } from "../../screens/tab-stack";

export const unstable_settings = { anchor: "index" };

export default function Layout() {
  return (
    <TabStack>
      <Stack.Screen
        name="index"
        options={{ title: "想看什么？", headerLargeTitleEnabled: true, headerTransparent: true }}
      />
      <Stack.Screen
        name="discover/[catalog]"
        options={{ headerLargeTitleEnabled: true, headerTransparent: true }}
      />
    </TabStack>
  );
}
