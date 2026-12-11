import { Stack } from "expo-router";
import type { ReactNode } from "react";
import { color } from "../ui";

/** Each tab's stack: its own root screen, plus the detail and 我的平台 every tab can open. */
export function TabStack({ children }: { children: ReactNode }) {
  return (
    <Stack
      screenOptions={{
        // Tint is for buttons and the back arrow; without the title colors below it tints titles too.
        headerTintColor: color.tint,
        headerBackButtonDisplayMode: "minimal",
        headerTitleStyle: { color: "#fff" },
        headerLargeTitleStyle: { color: "#fff" },
        // No bar of its own: the large title collapses into a see-through bar, and iOS blurs the
        // content scrolling under it, instead of a gray block on top of the list.
        headerStyle: { backgroundColor: "transparent" },
        headerLargeStyle: { backgroundColor: "transparent" },
        headerShadowVisible: false,
        headerLargeTitleShadowVisible: false,
        contentStyle: { backgroundColor: color.background },
      }}
    >
      {children}
      <Stack.Screen name="media/[id]" options={{ title: "", headerTransparent: true }} />
      <Stack.Screen
        name="platforms"
        options={{
          title: "我的平台",
          presentation: "formSheet",
          sheetGrabberVisible: true,
          sheetAllowedDetents: [0.6, 1],
        }}
      />
    </Stack>
  );
}
