import { Stack } from "expo-router";
import type { ReactNode } from "react";
import { color } from "../ui";

/** Each tab's stack: its own root screen, plus the detail and 我的平台 every tab can open. */
export function TabStack({ children }: { children: ReactNode }) {
  return (
    <Stack
      screenOptions={{
        headerTintColor: color.tint,
        headerTitleStyle: { color: color.label },
        headerLargeTitleStyle: { color: color.label },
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
