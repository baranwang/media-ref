import { NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import { AbsoluteFill, useCurrentFrame } from "remotion";

import { PageCam } from "../../../lib/PageCam";
import { SNAPSHOT } from "../../../site/pages";
import { SitePage } from "../../../site/SitePage";
import { pop, ramp } from "../motion";

// The live home page down to the third poster row (2400 CSS px tall).
const POSTER = { w: 234, h: 351, xs: [208, 462, 716, 970, 1224, 1478], ys: [452, 1005, 1558] };
// Which poster gets which "where is it?" bubble, and when it pops.
const BUBBLES = [
  { col: 1, row: 0, ns: "tencent", at: 8 },
  { col: 4, row: 0, ns: "bilibili", at: 16 },
  { col: 0, row: 1, ns: "iqiyi", at: 22 },
  { col: 3, row: 1, ns: "youku", at: 28 },
  { col: 5, row: 1, ns: "mgtv", at: 34 },
  { col: 2, row: 2, ns: "bilibili", at: 40 },
] as const;

export const Hook = () => {
  const f = useCurrentFrame();
  const title = pop(f, 30, 14);
  return (
    <AbsoluteFill className="dark bg-[#0a0a0a]">
      <PageCam
        pageH={2400}
        keys={[
          { frame: 0, cx: 960, cy: 820, zoom: 1.15, rotX: 18, persp: 1600 },
          { frame: 105, cx: 960, cy: 1060, zoom: 1.3, rotX: 10, persp: 1600 },
        ]}
        ease={(t) => t}
        saturate={1 - ramp(f, 30, 50) * 0.5}
      >
        <SitePage path="/" snapshot={SNAPSHOT.home} />
        {BUBBLES.map((b) => {
          const s = pop(f, b.at, 10);
          return (
            <div
              key={`${b.col}-${b.row}`}
              className="absolute z-50 flex items-center gap-3 rounded-full border border-white/15 bg-neutral-900/90 px-5 py-3 shadow-2xl"
              style={{
                left: POSTER.xs[b.col] + POSTER.w / 2 - 64,
                top: POSTER.ys[b.row] + 120,
                transform: `scale(${s})`,
                opacity: Math.min(1, s),
              }}
            >
              <NamespaceLogo namespace={b.ns} className="size-10" />
              <span className="text-5xl font-bold text-white">?</span>
            </div>
          );
        })}
      </PageCam>
      <AbsoluteFill
        style={{
          background:
            "radial-gradient(ellipse at center, rgba(10,10,10,0.55), rgba(10,10,10,0.95))",
          opacity: ramp(f, 26, 40),
        }}
      />
      <AbsoluteFill className="items-center justify-center">
        <div
          className="text-[148px] leading-none font-bold tracking-tight text-white"
          style={{ transform: `scale(${title})`, opacity: Math.min(1, title) }}
        >
          这部剧，在哪儿能看？
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
