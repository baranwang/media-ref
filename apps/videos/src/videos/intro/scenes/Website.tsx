import { NAMESPACE_LABELS, NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame } from "remotion";

import { PageCam } from "../../../lib/PageCam";
import { MEDIA_PATH, SNAPSHOT } from "../../../site/pages";
import { SitePage } from "../../../site/SitePage";
import { Caption } from "../Caption";
import { AOT } from "../data";
import { clamp, lerp, ramp } from "../motion";

// Textures are 2x screenshots of the live site (public/website, captured 2026-11-29);
// every coordinate below is CSS px on that 1920-wide page, re-measured against the live DOM.
const HOME_H = 1200;
const MEDIA_H = 900;
const PASTE_URL = "https://www.bilibili.com/bangumi/play/ss40713";
const INPUT = { x: 631, y: 273, w: 688, h: 42 };
const SEASON_TAB = { x: 458, y: 512, w: 88, h: 32 };
const GO_WATCH = { x: 1640, y: 678, w: 62, h: 28 };
const LEGEND_CONFIRMED = { x: 1506, y: 602, w: 70, h: 22 };
// Coverage track: 28 cells from x=453, pitch 41.42, cell 39.7 wide, y=681, 22 tall.
const TRACK = { x: 453, y: 681, h: 22, pitch: 41.42, cell: 39.7 };
const cellX = (episode: number) => TRACK.x + (episode - 1) * TRACK.pitch;
const BAR = { x: cellX(AOT.bilibili.start) - 1, w: 12 * TRACK.pitch + 1 };
const CHIP_Y = 590; // strip sits in the empty middle of the legend row, clear of the ruler at y≈635
const EPISODES = Array.from({ length: 12 }, (_, i) => i + 1);

// Beat sheet (frames @30fps, chapter-relative).
const T = {
  click: 30,
  paste: 48,
  enter: 70,
  morph: 96,
  mediaIn: 120,
  pan: 178,
  grow: 250,
  align: 288,
  panel: 326,
  hero: 350,
  cascade: 402,
  merge: 450,
  pullBack: 458,
  search: 495,
  cycle: 512,
} as const;
const STEP = 14; // one platform per ~0.47s in the closing pill cycle

const LINKS = [
  { ns: "douban", url: "movie.douban.com/subject/…" },
  { ns: "tencent", url: "v.qq.com/x/cover/…" },
  { ns: "iqiyi", url: "www.iqiyi.com/v_…" },
  { ns: "imdb", url: "www.imdb.com/title/tt2560140" },
  { ns: "bilibili", url: "www.bilibili.com/bangumi/play/ss40713" },
] as const;

export type Rect = { x: number; y: number; w: number; h: number };

// --- Shot 1: home page, push into the search box, paste a bilibili link -------------------

const Cursor = ({ f }: { f: number }) => {
  const t = ramp(f, 14, T.click, Easing.bezier(0.45, 0, 0.2, 1));
  const press = f >= T.click && f < T.click + 5 ? 0.85 : 1;
  const x = lerp(INPUT.x + INPUT.w * 0.7, INPUT.x + 150, t);
  const y = lerp(INPUT.y + 120, INPUT.y + 26, t);
  const opacity = ramp(f, 10, 18) * (1 - ramp(f, T.enter + 6, T.enter + 14));
  return (
    <svg
      width={14}
      height={20}
      viewBox="0 0 14 20"
      style={{
        position: "absolute",
        left: x,
        top: y,
        opacity,
        transform: `scale(${press})`,
        transformOrigin: "0 0",
      }}
    >
      <path d="M1 1v15l4-4 3 7 2.5-1-3-7H13z" fill="#fff" stroke="#0a0a0a" strokeWidth={1.2} />
    </svg>
  );
};

const Keycap = ({ f, at, label }: { f: number; at: number; label: string }) => {
  const opacity = ramp(f, at - 4, at) * (1 - ramp(f, at + 12, at + 18));
  const down = f >= at && f < at + 4 ? 3 : 0;
  return (
    <div
      className="absolute flex gap-3"
      style={{ left: 1310, top: 600, opacity, transform: `translateY(${down}px)` }}
    >
      {label.split(" ").map((k) => (
        <div
          key={k}
          className="flex h-24 min-w-24 items-center justify-center rounded-2xl border border-white/20 bg-neutral-900/90 px-6 text-5xl font-medium text-white shadow-[0_6px_0_#262626]"
        >
          {k}
        </div>
      ))}
    </div>
  );
};

const HomeShot = ({ f }: { f: number }) => {
  const out = ramp(f, T.morph, T.morph + 22, Easing.bezier(0.5, 0, 0.9, 0.6));
  const ring = ramp(f, T.enter, T.enter + 4) * (1 - ramp(f, T.enter + 10, T.morph + 6));
  const keys = [
    { frame: 0, cx: 960, cy: 470, zoom: 1.02, rotX: 9 },
    { frame: 26, cx: 975, cy: 330, zoom: 1.7, rotX: 4 },
    { frame: T.morph, cx: 975, cy: 300, zoom: 2.2, rotX: 0 },
    { frame: T.morph + 24, cx: 975, cy: 294, zoom: 4.2, rotX: 0 },
  ];
  return (
    <AbsoluteFill style={{ opacity: 1 - out }}>
      <PageCam pageH={HOME_H} keys={keys} blur={out * 18} frame={f}>
        <SitePage path="/" snapshot={SNAPSHOT.home} paste={f >= T.paste ? PASTE_URL : undefined} />
        {/* lime focus ring when the query is submitted */}
        <div
          className="absolute rounded-lg"
          style={{
            left: INPUT.x - 2,
            top: INPUT.y - 2,
            width: INPUT.w + 4,
            height: INPUT.h + 4,
            boxShadow: `0 0 0 2px rgba(163,230,53,${ring}), 0 0 24px rgba(163,230,53,${ring * 0.6})`,
          }}
        />
        <Cursor f={f} />
      </PageCam>
      <Keycap f={f} at={T.paste} label="⌘ V" />
      <Keycap f={f} at={T.enter} label="↵" />
    </AbsoluteFill>
  );
};

// --- Shots 2–4: media page, coverage bar, the episode alignment ---------------------------

// The same row's empty cells 5–16, shifted over the bar: the row as if nothing were confirmed.
const EmptyCells = ({ opacity, revealFrom }: { opacity: number; revealFrom: number }) => (
  <div
    className="absolute overflow-hidden"
    style={{
      left: BAR.x,
      top: TRACK.y - 1,
      width: BAR.w,
      height: TRACK.h + 2,
      opacity,
      clipPath: `inset(0 0 0 ${revealFrom * 100}%)`,
    }}
  >
    {/* the page's own page origin sits 12 cells right, so its empty cells 5–16 land over the bar */}
    <div className="absolute" style={{ left: 12 * TRACK.pitch - BAR.x, top: -(TRACK.y - 1) }}>
      <SitePage path={MEDIA_PATH} snapshot={SNAPSHOT.mediaEmpty} />
    </div>
  </div>
);

export const Glow = ({ r, a, radius = 8 }: { r: Rect; a: number; radius?: number }) => (
  <div
    className="absolute"
    style={{
      left: r.x,
      top: r.y,
      width: r.w,
      height: r.h,
      borderRadius: radius,
      boxShadow: `0 0 0 1.5px rgba(163,230,53,${a}), 0 0 18px rgba(163,230,53,${a * 0.55})`,
    }}
  />
);

const Sweep = ({
  f,
  from,
  to,
  x,
  w,
}: {
  f: number;
  from: number;
  to: number;
  x: number;
  w: number;
}) => {
  const t = ramp(f, from, to, Easing.bezier(0.4, 0, 0.2, 1));
  return (
    <div
      className="absolute overflow-hidden rounded-sm"
      style={{ left: x, top: TRACK.y, width: w, height: TRACK.h, opacity: Math.sin(Math.PI * t) }}
    >
      <div
        className="absolute inset-y-0"
        style={{
          left: lerp(-80, w, t),
          width: 80,
          background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.35), transparent)",
        }}
      />
    </div>
  );
};

// Bilibili's own numbering: 12 chips hovering two cells off, then dropping onto S4 E17–28.
const Chip = ({ f, n }: { f: number; n: number }) => {
  const start = n === 1 ? T.hero + 22 : T.cascade + (n - 2) * 3.5;
  const travel = n === 1 ? 18 : 13;
  const t = ramp(f, start, start + travel, Easing.bezier(0.55, 0, 0.35, 1));
  const lift = n === 1 ? 44 : 18;
  const x = lerp(cellX(13 + n), cellX(16 + n), t);
  const y = lerp(CHIP_Y, TRACK.y, t) - Math.sin(Math.PI * t) * lift;
  const landed = f >= start + travel;
  const squash = landed ? 1 - 0.18 * (1 - ramp(f, start + travel, start + travel + 6)) : 1;
  const focus =
    n === 1 ? ramp(f, T.hero, T.hero + 8) * (1 - ramp(f, start + travel, start + travel + 8)) : 0;
  const enter = ramp(f, T.panel + (n - 1) * 1.5, T.panel + 10 + (n - 1) * 1.5);
  const fade = 1 - ramp(f, T.merge, T.merge + 8);
  return (
    <div
      className="absolute flex items-center justify-center rounded-[4px] border text-[11px] font-semibold"
      style={{
        left: x,
        top: y,
        width: TRACK.cell,
        height: TRACK.h,
        opacity: enter * fade,
        transform: `scale(${(1 + focus * 0.25) * squash}, ${(1 + focus * 0.25) / squash})`,
        transformOrigin: "50% 100%",
        background: landed ? "#3f6212" : "rgba(251,114,153,0.22)",
        borderColor: landed ? "#65a30d" : focus > 0.5 ? "#a3e635" : "rgba(251,114,153,0.75)",
        color: landed ? "#ecfccb" : "#fff",
        zIndex: n === 1 ? 2 : 1,
      }}
    >
      {n}
    </div>
  );
};

const AlignOverlay = ({ f }: { f: number }) => {
  const slots = ramp(f, T.align + 10, T.align + 26) * (1 - ramp(f, T.merge, T.merge + 8));
  const panel = ramp(f, T.panel, T.panel + 14) * (1 - ramp(f, T.merge - 4, T.merge + 10));
  const arc = ramp(f, T.hero + 8, T.hero + 22) * (1 - ramp(f, T.hero + 40, T.hero + 48));
  const pulse = ramp(f, T.align + 26, T.align + 34) * (1 - ramp(f, T.hero + 40, T.hero + 46));
  const x0 = cellX(14) + TRACK.cell / 2;
  const x1 = cellX(17) + TRACK.cell / 2;
  return (
    <>
      {/* dashed target slots, with the season-4 episode number under each */}
      {EPISODES.map((n) => {
        const ep = n + 16;
        const hot = ep === AOT.bilibili.start ? pulse : 0;
        return (
          <div key={n} style={{ opacity: slots }}>
            <div
              className="absolute rounded-[4px] border border-dashed"
              style={{
                left: cellX(ep),
                top: TRACK.y,
                width: TRACK.cell,
                height: TRACK.h,
                borderColor: `rgba(163,230,53,${0.45 + hot * 0.55})`,
                boxShadow: hot > 0 ? `0 0 14px rgba(163,230,53,${hot * 0.7})` : undefined,
              }}
            />
            <div
              className="absolute text-center font-mono text-[10px] font-semibold"
              style={{
                left: cellX(ep),
                top: TRACK.y + TRACK.h + 3,
                width: TRACK.cell,
                color: hot > 0.5 ? "#bef264" : "#a3a3a3",
              }}
            >
              {ep}
            </div>
          </div>
        );
      })}
      {/* bilibili's numbering floats above in a dark glass strip */}
      <div
        className="absolute flex items-center gap-2 rounded-lg border border-white/10 bg-neutral-900/90 px-3 backdrop-blur"
        style={{
          left: cellX(14) - 84,
          top: CHIP_Y - 12 - (1 - panel) * 16,
          width: 84 + 12 * TRACK.pitch + 8,
          height: TRACK.h + 24,
          opacity: panel,
        }}
      >
        <NamespaceLogo namespace="bilibili" className="h-4 w-auto" />
        <div className="text-[11px] font-semibold text-white">B 站集号</div>
      </div>
      <svg className="absolute overflow-visible" style={{ left: 0, top: 0 }} width={1} height={1}>
        <path
          d={`M ${x0} ${CHIP_Y + TRACK.h} Q ${(x0 + x1) / 2} ${CHIP_Y - 50} ${x1} ${TRACK.y}`}
          fill="none"
          stroke="#a3e635"
          strokeWidth={2}
          strokeLinecap="round"
          pathLength={1}
          strokeDasharray={1}
          strokeDashoffset={1 - arc}
          opacity={arc > 0 ? 0.9 : 0}
        />
      </svg>
      {EPISODES.map((n) => (
        <Chip key={n} f={f} n={n} />
      ))}
    </>
  );
};

const MediaShot = ({ f }: { f: number }) => {
  const fadeIn = ramp(f, T.morph + 4, T.mediaIn);
  const toSearch = ramp(f, T.search, T.search + 22);
  const tab = ramp(f, 142, 152) * (1 - ramp(f, 196, 206));
  // Cover over the real bar: wiped away left→right at the grow, back for the alignment, off at the merge.
  const cover =
    f < T.align ? 1 : ramp(f, T.align, T.align + 14) * (1 - ramp(f, T.merge + 2, T.merge + 10));
  const reveal = f < T.align ? ramp(f, T.grow, T.grow + 28, Easing.bezier(0.3, 0, 0.2, 1)) : 0;
  const legend = ramp(f, T.grow + 20, T.grow + 30) * (1 - ramp(f, T.align, T.align + 10));
  const go =
    ramp(f, T.grow + 26, T.grow + 34) * (1 - ramp(f, T.align, T.align + 10)) +
    ramp(f, T.pullBack + 10, T.pullBack + 20) * (1 - toSearch);
  const keys = [
    { frame: T.morph, cx: 940, cy: 360, zoom: 1.75, rotX: 0 },
    { frame: T.mediaIn + 10, cx: 940, cy: 436, zoom: 1.26, rotX: 0 },
    { frame: T.pan, cx: 950, cy: 430, zoom: 1.32, rotX: 0 },
    // wide enough to keep the row's B站 label (x≥209) in frame
    { frame: T.grow - 14, cx: 962, cy: 640, zoom: 1.26, rotX: 0 },
    { frame: T.align, cx: 972, cy: 645, zoom: 1.3, rotX: 0 },
    { frame: T.panel, cx: 1300, cy: 660, zoom: 2.15, rotX: 7 },
    { frame: T.cascade, cx: 1290, cy: 662, zoom: 2.25, rotX: 7 },
    { frame: T.pullBack, cx: 1280, cy: 664, zoom: 2.25, rotX: 6 },
    { frame: T.search - 4, cx: 1110, cy: 650, zoom: 1.6, rotX: 0 },
    { frame: T.search + 24, cx: 960, cy: 470, zoom: 1.2, rotX: 0 },
    { frame: 600, cx: 960, cy: 470, zoom: 1.16, rotX: 0 },
  ];
  return (
    <AbsoluteFill style={{ opacity: fadeIn }}>
      <PageCam pageH={MEDIA_H} keys={keys} blur={toSearch * 16} frame={f}>
        <SitePage path={MEDIA_PATH} snapshot={SNAPSHOT.media} />
        <Glow r={SEASON_TAB} a={tab} />
        <Sweep f={f} from={T.grow - 14} to={T.grow + 6} x={TRACK.x} w={BAR.x - TRACK.x} />
        <EmptyCells opacity={cover} revealFrom={reveal} />
        <Glow r={LEGEND_CONFIRMED} a={legend} radius={6} />
        <Glow r={GO_WATCH} a={Math.min(1, go)} />
        {f >= T.align && f < T.merge + 12 ? <AlignOverlay f={f} /> : null}
        <Sweep f={f} from={T.merge + 4} to={T.merge + 26} x={BAR.x} w={BAR.w} />
      </PageCam>
      <AbsoluteFill style={{ background: "#0a0a0a", opacity: toSearch * 0.45 }} />
    </AbsoluteFill>
  );
};

// --- Shot 5: one search box, every platform's link ----------------------------------------

// pill-slot-cycle: rows are left-anchored in the box, so differing pill widths never shift the frame.
const LinkRow = ({
  f,
  i,
  ns,
  url,
}: {
  f: number;
  i: number;
  ns: (typeof LINKS)[number]["ns"];
  url: string;
}) => {
  const at = T.cycle + i * STEP;
  const last = i === LINKS.length - 1;
  const inT = ramp(f, at - 8, at, Easing.bezier(0.33, 1, 0.68, 1));
  const outT = last ? 0 : ramp(f, at + STEP - 8, at + STEP, Easing.bezier(0.32, 0, 0.67, 0));
  if (inT === 0 || outT === 1) return null;
  const lime = last ? ramp(f, at + 4, at + 14) : 0;
  return (
    <div
      className="absolute flex items-center gap-6"
      style={{
        left: 124,
        transform: `translateY(${(1 - inT) * 90 - outT * 100}px)`,
        filter: `blur(${(1 - inT) * 12 + outT * 10}px)`,
        opacity: 1 - outT,
      }}
    >
      <div
        className="flex items-center gap-3 rounded-full border bg-neutral-800 py-2 pr-6 pl-4 text-4xl font-semibold text-white"
        style={{
          borderColor: `rgba(163,230,53,${0.15 + lime * 0.85})`,
          boxShadow: `0 0 24px rgba(163,230,53,${lime * 0.45})`,
        }}
      >
        <NamespaceLogo namespace={ns} className="h-10 w-auto" />
        {NAMESPACE_LABELS[ns]}
      </div>
      <div className="font-mono text-4xl text-neutral-300">{url}</div>
    </div>
  );
};

const SearchShot = ({ f }: { f: number }) => {
  const enter = ramp(f, T.search + 6, T.search + 20);
  const breathe = interpolate(f, [T.search, 600], [0.97, 1.02], clamp);
  return (
    <AbsoluteFill
      className="items-center justify-center gap-14"
      style={{ opacity: enter, transform: `scale(${breathe}) translateY(${(1 - enter) * 24}px)` }}
    >
      <div className="font-display text-8xl font-bold tracking-tight text-white">
        贴哪家的链接，都认得
      </div>
      <div className="relative flex h-32 w-[1400px] items-center overflow-hidden rounded-2xl border border-white/15 bg-neutral-900/80 px-10 shadow-2xl backdrop-blur">
        <svg
          width={44}
          height={44}
          viewBox="0 0 24 24"
          fill="none"
          stroke="#a3a3a3"
          strokeWidth={2}
        >
          <circle cx={11} cy={11} r={7} />
          <path d="m20 20-3.5-3.5" />
        </svg>
        {LINKS.map((l, i) => (
          <LinkRow key={l.ns} f={f} i={i} ns={l.ns} url={l.url} />
        ))}
      </div>
    </AbsoluteFill>
  );
};

export const Website = () => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill className="bg-[#0a0a0a]">
      {f >= T.morph ? <MediaShot f={f} /> : null}
      {f < T.morph + 24 ? <HomeShot f={f} /> : null}
      {f >= T.search ? <SearchShot f={f} /> : null}
      <Caption text="搜片名，或直接贴平台链接" from={16} to={T.morph} />
      <Caption text="哪几集能看、去哪看，一条看清" from={T.pan} to={T.align} />
      <Caption
        text={`B 站第 1 集 ＝ 正片第 ${AOT.season} 季第 ${AOT.bilibili.start} 集`}
        from={T.panel}
        to={T.cascade}
      />
      <Caption text="平台乱编的集号，自动帮你对齐" from={T.cascade} to={T.search} />
    </AbsoluteFill>
  );
};
