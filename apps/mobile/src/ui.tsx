import { isPlatformNamespace, type Namespace } from "@media-ref/client";
import { NAMESPACE_LABELS, NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import type { CoverageSegment } from "@media-ref/ui/lib/media";
import { Image } from "expo-image";
import Svg, { ClipPath, Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { SymbolView, type SFSymbol } from "expo-symbols";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Children,
  cloneElement,
  createElement,
  isValidElement,
  useEffect,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  Platform,
  PlatformColor,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ColorValue,
  type DimensionValue,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

// The app is dark-only; iOS semantic colors resolve to their dark values, Android gets the same by hand.
const ios = Platform.OS === "ios";
const sys = (name: string, fallback: string): ColorValue => (ios ? PlatformColor(name) : fallback);

export const color = {
  label: sys("label", "#fff"),
  secondary: sys("secondaryLabel", "#ebebf599"),
  tertiary: sys("tertiaryLabel", "#ebebf54d"),
  background: sys("systemBackground", "#000"),
  /** Translucent so cards pick up a tinted page (the detail page); ≈ #1a1a1a on black. */
  card: "rgba(255,255,255,0.1)",
  fill: sys("tertiarySystemFill", "#7676803d"),
  separator: sys("separator", "#54545899"),
  /** Website `--primary` (lime-500). The app is dark-only (app.json), so one value is enough. */
  tint: "#7ccf00",
  primary: "#7ccf00",
  onPrimary: "#35530e",
  pending: "#f5b417",
  selected: "#636366",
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
      style={{
        width: w,
        height: h,
        borderRadius: r,
        backgroundColor: color.fill,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: "rgba(255,255,255,0.14)",
      }}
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

export const label = (ns: Namespace) => NAMESPACE_LABELS[ns];

// The website's logos are plain SVG elements; map each DOM tag to its react-native-svg twin so
// the app draws the very same glyphs.
const SVG_TAGS: Record<string, ComponentType<any>> = {
  svg: Svg,
  path: Path,
  g: G,
  defs: Defs,
  linearGradient: LinearGradient,
  stop: Stop,
  clipPath: ClipPath,
  rect: Rect,
};

function toNative(node: ReactNode, size: number): ReactNode {
  if (!isValidElement<Record<string, unknown>>(node)) return node;
  const { children, className: _c, "aria-label": _a, ...props } = node.props;
  const kids = Children.map(children as ReactNode, (child) => toNative(child, size));
  if (typeof node.type !== "string") return cloneElement(node, undefined, kids);
  const Tag = SVG_TAGS[node.type];
  if (!Tag) throw new Error(`Unsupported SVG tag in logo: ${node.type}`);
  return createElement(
    Tag,
    node.type === "svg" ? { ...props, width: size, height: size } : props,
    kids,
  );
}

/** A platform or catalog logo, the same glyph the website shows. */
export function Logo({ ns, size = 32 }: { ns: Namespace; size?: number }) {
  // NamespaceLogo only builds the element tree (one useId call), so it can run inline here.
  return toNative(NamespaceLogo({ namespace: ns }), size);
}

/**
 * A season's coverage: lime = confirmed, amber = in review, gray = not on this page. A whole
 * season still airing spans the season, the episodes not up yet drawn fainter (#390).
 */
export function CoverageBar({ segments, total }: { segments: CoverageSegment[]; total: number }) {
  const part = (key: string, s: CoverageSegment, start: number, end: number, faint = false) => (
    <View
      key={key}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: `${((start - 1) / total) * 100}%`,
        width: `${((end - start + 1) / total) * 100}%`,
        backgroundColor: s.status === "pending" ? color.pending : color.primary,
        opacity: faint ? 0.4 : 1,
      }}
    />
  );
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: color.fill, overflow: "hidden" }}>
      {segments.flatMap((s) => {
        const aired = s.airedThrough;
        if (aired === undefined || aired >= s.end) return [part(s.id, s, s.start, s.end)];
        return [
          ...(aired >= s.start ? [part(s.id, s, s.start, aired)] : []),
          part(`${s.id}-upcoming`, s, Math.max(aired + 1, s.start), s.end, true),
        ];
      })}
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
export function Card({ children, inset = 60 }: { children: ReactNode[]; inset?: number }) {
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
                marginLeft: inset,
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
  inset = 20,
}: {
  title: string;
  sub?: string;
  action?: ReactNode;
  /** 20 lines up with a grouped Card's content; 16 with a frameless TitleList. */
  inset?: number;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        paddingHorizontal: inset,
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

export function Message({ text, onRetry }: { text: string; onRetry?: () => void }) {
  const message = (
    <T style={{ ...type.subhead, textAlign: "center", padding: 32 }} c={color.secondary}>
      {text}
    </T>
  );
  if (!onRetry) return message;
  return (
    <View style={{ alignItems: "center", paddingBottom: 24 }}>
      {message}
      <Pill text="重试" onPress={onRetry} />
    </View>
  );
}

/** Loading placeholder: lay out the content's shape with Bone; the whole block pulses. */
export function Skeleton({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const opacity = useSharedValue(1);
  useEffect(() => {
    opacity.value = withRepeat(withTiming(0.4, { duration: 800 }), -1, true);
  }, [opacity]);
  const pulse = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View accessible accessibilityLabel="正在加载" style={[style, pulse]}>
      {children}
    </Animated.View>
  );
}

export const Bone = ({ w, h, r = 4 }: { w: DimensionValue; h: number; r?: number }) => (
  <View style={{ width: w, height: h, borderRadius: r, backgroundColor: color.fill }} />
);

/** Placeholder rows in TitleRow's exact shape. */
export function TitleRowsSkeleton({ count, style }: { count: number; style?: ViewStyle }) {
  return (
    <Skeleton style={style}>
      {Array.from({ length: count }, (_, i) => (
        <View key={i} style={TITLE_ROW}>
          <Bone w={52} h={78} r={8} />
          <View style={{ flex: 1, gap: 8 }}>
            <Bone w="55%" h={17} />
            <Bone w="30%" h={14} />
            <Bone w={64} h={20} />
          </View>
        </View>
      ))}
    </Skeleton>
  );
}

const TITLE_ROW = {
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
  paddingHorizontal: 16,
  paddingVertical: 10,
} as const;

/** Frameless list of TitleRows; hairlines line up with the row text. */
export function TitleList({ children }: { children: ReactNode[] }) {
  return children.map((c, i) => (
    <View key={i}>
      {i > 0 && (
        <View
          style={{
            height: StyleSheet.hairlineWidth,
            backgroundColor: color.separator,
            marginLeft: 80,
          }}
        />
      )}
      {c}
    </View>
  ));
}

/** A title in lists: poster, title, year and type, and where it plays (omit `platforms` to hide). */
export function TitleRow({
  title,
  meta,
  posterUrl,
  platforms,
  onPress,
}: {
  title: string;
  meta: string;
  posterUrl: string | null;
  platforms?: readonly string[];
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [TITLE_ROW, { backgroundColor: pressed ? color.fill : undefined }]}
    >
      <Poster url={posterUrl} w={52} h={78} />
      <View style={{ flex: 1, gap: 6 }}>
        <View style={{ gap: 1 }}>
          <T style={type.headline} lines={1}>
            {title}
          </T>
          <T style={type.subhead} c={color.secondary} lines={1}>
            {meta}
          </T>
        </View>
        {platforms && <PlatformLogos platforms={platforms} size={20} />}
      </View>
    </Pressable>
  );
}

/** The platforms a title plays on, as logos; MediaRef tracks five, so all of them fit. */
export function PlatformLogos({ platforms, size }: { platforms: readonly string[]; size: number }) {
  const shown = platforms.filter(isPlatformNamespace);
  if (shown.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      {shown.map((ns) => (
        <Logo key={ns} ns={ns} size={size} />
      ))}
    </View>
  );
}

/**
 * Side safe-area insets as padding for a vertical list page: iOS keeps its content clear of the
 * bars above and below, not of a side inset (iPhone Duo's tab bar and status column, the notch in
 * landscape).
 */
export function useSidePadding() {
  const { left, right } = useSafeAreaInsets();
  return { paddingLeft: left, paddingRight: right };
}
