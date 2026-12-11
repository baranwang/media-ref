import { DarkTheme, ThemeProvider } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { color } from "../ui";

export default function TabLayout() {
  // Dark-only app: native headers follow the navigation theme, which defaults to light (light
  // glass back buttons with black glyphs).
  return (
    <ThemeProvider value={DarkTheme}>
      <NativeTabs tintColor={color.tint}>
        <NativeTabs.Trigger name="(home)">
          <NativeTabs.Trigger.Label>发现</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf={{ default: "film", selected: "film.fill" }} md="movie" />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="(wanted)">
          <NativeTabs.Trigger.Label>待贡献</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon
            sf={{ default: "hand.raised", selected: "hand.raised.fill" }}
            md="pan_tool"
          />
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="(search)" role="search">
          <NativeTabs.Trigger.Label>搜索</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
      </NativeTabs>
    </ThemeProvider>
  );
}
