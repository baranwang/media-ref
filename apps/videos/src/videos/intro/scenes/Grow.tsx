import { AbsoluteFill, useCurrentFrame } from "remotion";

import { PageCam } from "../../../lib/PageCam";
import { SNAPSHOT } from "../../../site/pages";
import { SitePage } from "../../../site/SitePage";
import { Caption } from "../Caption";
import { pop, ramp } from "../motion";
import { Glow } from "./Website";

// The live /exploration page from the snapshot, 2881 CSS px tall.
const PAGE_H = 2881;
const RUNNING = { x: 208, y: 272, w: 990, h: 356 }; // first "正在看" card, five platforms "正在找…"
// 最近 24 小时: bottom row only, 1410 已经生效 / 215 等审核 agent 判定.
const STATS = { x: 1240, y: 335, w: 462, h: 82 };
// The badge counts up to the page's own 24-hour figure, so the two never disagree.
const EXPLORED: number = (
  SNAPSHOT.exploration.queries[0].state.data as { pages: { summary: { explored: number } }[] }
).pages[0].summary.explored;
const FOUND_ROW = { x: 208, y: 1800, w: 990, h: 74 }; // 神探夏洛克 第四季: found on bilibili・腾讯视频・优酷

export const Grow = () => {
  const f = useCurrentFrame();
  const badge = pop(f, 30, 12);
  return (
    <AbsoluteFill className="dark bg-[#0a0a0a]">
      <PageCam
        pageH={PAGE_H}
        keys={[
          { frame: 0, cx: 640, cy: 440, zoom: 1.75, rotX: 8 },
          { frame: 110, cx: 720, cy: 470, zoom: 1.95, rotX: 4 },
          { frame: 150, cx: 1470, cy: 376, zoom: 2.8 },
          { frame: 195, cx: 1470, cy: 378, zoom: 2.9 },
          { frame: 235, cx: 703, cy: 1836, zoom: 1.85, rotX: 4 },
          { frame: 270, cx: 703, cy: 1840, zoom: 1.9, rotX: 4 },
        ]}
      >
        <SitePage path="/exploration" snapshot={SNAPSHOT.exploration} />
        <Glow r={RUNNING} a={ramp(f, 10, 24) * (1 - ramp(f, 110, 125))} radius={12} />
        <Glow r={STATS} a={ramp(f, 150, 162) * (1 - ramp(f, 200, 212))} radius={12} />
        <Glow r={FOUND_ROW} a={ramp(f, 240, 252)} radius={10} />
      </PageCam>
      <div
        className="absolute top-14 right-20 rounded-2xl border border-lime-400/40 bg-neutral-950/90 px-8 py-5 text-4xl text-lime-300"
        style={{
          transform: `scale(${badge})`,
          opacity: Math.min(1, badge) * (1 - ramp(f, 110, 122)),
        }}
      >
        24 小时 · 自动看过 {Math.round(EXPLORED * (0.9 + 0.1 * ramp(f, 34, 90)))} 部
      </div>
      <Caption text="还没有的剧，它会自己去五个平台找" from={12} to={140} />
      <Caption text="对得上自动收录，拿不准的送去复审" from={146} />
    </AbsoluteFill>
  );
};
