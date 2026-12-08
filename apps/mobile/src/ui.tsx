import type { Namespace } from "@media-ref/client";
import { NAMESPACE_LABELS } from "@media-ref/ui/components/brand-logos";
import type { CoverageSegment } from "@media-ref/ui/lib/media";
import { Image } from "expo-image";
import { SymbolView, type SFSymbol } from "expo-symbols";
import type { ReactNode } from "react";
import {
  DynamicColorIOS,
  Platform,
  PlatformColor,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ColorValue,
  type TextStyle,
} from "react-native";

// iOS semantic colors follow light/dark by themselves; Android gets fixed dark values.
const ios = Platform.OS === "ios";
const sys = (name: string, fallback: string): ColorValue => (ios ? PlatformColor(name) : fallback);

export const color = {
  label: sys("label", "#fff"),
  secondary: sys("secondaryLabel", "#ebebf599"),
  tertiary: sys("tertiaryLabel", "#ebebf54d"),
  background: sys("systemBackground", "#000"),
  card: sys("secondarySystemGroupedBackground", "#1c1c1e"),
  fill: sys("tertiarySystemFill", "#7676803d"),
  separator: sys("separator", "#54545899"),
  /** Website `--primary` (lime-500); darker on light backgrounds where it is text. */
  tint: ios ? DynamicColorIOS({ light: "#4d7c0f", dark: "#7ccf00" }) : "#7ccf00",
  primary: "#7ccf00",
  onPrimary: "#35530e",
  pending: "#f5b417",
  selected: ios ? DynamicColorIOS({ light: "#ffffff", dark: "#636366" }) : "#636366",
};

// iOS text styles (Dynamic Type sizes at the default setting).
export const type = StyleSheet.create({
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: "700" },
  title2: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: "600" },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 22 },
  subhead: { fontSize: 15, lineHeight: 20 },
  footnote: { fontSize: 13, lineHeight: 18 },
  caption: { fontSize: 12, lineHeight: 16 },
});

export function T({
  style,
  c = color.label,
  lines,
  children,
}: {
  style: TextStyle;
  c?: ColorValue;
  lines?: number;
  children: ReactNode;
}) {
  return (
    <Text style={[style, { color: c }]} numberOfLines={lines}>
      {children}
    </Text>
  );
}

export function Poster({
  url,
  w,
  h,
  r = 8,
}: {
  url: string | null;
  w: number;
  h: number;
  r?: number;
}) {
  return (
    <Image
      source={url}
      style={{ width: w, height: h, borderRadius: r, backgroundColor: color.fill }}
      contentFit="cover"
      transition={150}
    />
  );
}

export const Icon = ({
  name,
  size = 15,
  c = color.tertiary,
}: {
  name: SFSymbol;
  size?: number;
  c?: ColorValue;
}) => <SymbolView name={name} size={size} tintColor={c} />;

const BRAND: Partial<Record<Namespace, string>> = {
  bilibili: "#00aeec",
  tencent: "#ff7a1a",
  iqiyi: "#00c43b",
  youku: "#1f8fff",
  mgtv: "#ff5f00",
  tmdb: "#01b4e4",
  imdb: "#f5c518",
  douban: "#2e963d",
  bangumi: "#f09199",
  tvdb: "#6cd591",
  trakt: "#ed1c24",
};

export const label = (ns: Namespace) => NAMESPACE_LABELS[ns];

// shortcut: brand-colored initial instead of the website's SVG logos (DOM-only); port the
// glyphs with react-native-svg when the logos matter.
export function Badge({ ns, size = 32 }: { ns: Namespace; size?: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 4,
        backgroundColor: BRAND[ns],
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ color: "#fff", fontWeight: "700", fontSize: size * 0.45 }}>
        {label(ns).slice(0, 1)}
      </Text>
    </View>
  );
}

/** A season's coverage: lime = confirmed, amber = in review, gray = not on this page. */
export function CoverageBar({ segments, total }: { segments: CoverageSegment[]; total: number }) {
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: color.fill, overflow: "hidden" }}>
      {segments.map((s) => (
        <View
          key={s.id}
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${((s.start - 1) / total) * 100}%`,
            width: `${((s.end - s.start + 1) / total) * 100}%`,
            backgroundColor: s.status === "pending" ? color.pending : color.primary,
          }}
        />
      ))}
    </View>
  );
}

export function Pill({
  text,
  onPress,
  muted,
}: {
  text: string;
  onPress: () => void;
  muted?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => ({
        backgroundColor: color.fill,
        borderRadius: 100,
        paddingHorizontal: 14,
        paddingVertical: 6,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <T style={{ ...type.subhead, fontWeight: "600" }} c={muted ? color.secondary : color.tint}>
        {text}
      </T>
    </Pressable>
  );
}

/** An inset grouped list card; rows are separated by hairlines. */
export function Card({ children }: { children: ReactNode[] }) {
  return (
    <View
      style={{
        marginHorizontal: 16,
        borderRadius: 22,
        backgroundColor: color.card,
        overflow: "hidden",
      }}
    >
      {children.map((c, i) => (
        <View key={i}>
          {i > 0 && (
            <View
              style={{
                height: StyleSheet.hairlineWidth,
                backgroundColor: color.separator,
                marginLeft: 60,
              }}
            />
          )}
          {c}
        </View>
      ))}
    </View>
  );
}

export function Section({
  title,
  sub,
  action,
}: {
  title: string;
  sub?: string;
  action?: ReactNode;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        paddingHorizontal: 20,
        paddingTop: 24,
        paddingBottom: 8,
      }}
    >
      <View style={{ flex: 1 }}>
        <T style={type.title3}>{title}</T>
        {sub && (
          <T style={type.footnote} c={color.secondary}>
            {sub}
          </T>
        )}
      </View>
      {action}
    </View>
  );
}

export function Message({ text }: { text: string }) {
  return (
    <T style={{ ...type.subhead, textAlign: "center", padding: 32 }} c={color.secondary}>
      {text}
    </T>
  );
}

/** A title in search results and the trending list. */
export function TitleRow({
  title,
  meta,
  posterUrl,
  platforms,
  rank,
  onPress,
}: {
  title: string;
  meta: string;
  posterUrl: string | null;
  platforms: number;
  rank?: number;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 10,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {rank !== undefined && (
        <T
          style={{ ...type.title2, width: 22, textAlign: "center" }}
          c={rank === 1 ? color.tint : color.tertiary}
        >
          {rank}
        </T>
      )}
      <Poster url={posterUrl} w={48} h={72} />
      <View style={{ flex: 1, gap: 2 }}>
        <T style={type.headline} lines={1}>
          {title}
        </T>
        <T style={type.subhead} c={color.secondary} lines={1}>
          {meta}
        </T>
        <T style={type.footnote} c={platforms ? color.tint : color.secondary}>
          {platforms ? `${platforms} 个平台可看` : "还没有平台记录"}
        </T>
      </View>
      <Icon name="chevron.right" size={13} />
    </Pressable>
  );
}
