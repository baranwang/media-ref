import { Stack } from "expo-router";
import { TabStack } from "../../screens/tab-stack";

export const unstable_settings = { anchor: "wanted" };

export default function Layout() {
  return (
    <TabStack>
      <Stack.Screen
        name="wanted"
        options={{ title: "待贡献", headerLargeTitleEnabled: true, headerTransparent: true }}
      />
    </TabStack>
  );
}
