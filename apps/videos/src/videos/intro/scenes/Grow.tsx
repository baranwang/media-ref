import { AbsoluteFill, useCurrentFrame } from "remotion";

import { PageCam } from "../../../lib/PageCam";
import { Caption } from "../Caption";
import { pop, ramp } from "../motion";
import { Glow } from "./Website";

// exploration.jpg: the live /exploration page (captured 2026-11-29), 4357 CSS px tall.
const PAGE_H = 4357;
const RUNNING = { x: 208, y: 272, w: 990, h: 356 }; // first "正在看" card, five platforms "正在找…"
// 最近 24 小时: bottom row only, 521 已经生效 / 155 等审核 agent 判定.
const STATS = { x: 1240, y: 335, w: 462, h: 82 };
const FOUND_ROW = { x: 208, y: 2224, w: 990, h: 74 }; // 山海情: found on 爱奇艺・腾讯视频・优酷

export const Grow = () => {
  const f = useCurrentFrame();
  const badge = pop(f, 30, 12);
  return (
    <AbsoluteFill className="dark bg-[#0a0a0a]">
      <PageCam
        src="website/exploration.jpg"
        pageH={PAGE_H}
        keys={[
          { frame: 0, cx: 640, cy: 440, zoom: 1.75, rotX: 8 },
          { frame: 110, cx: 720, cy: 470, zoom: 1.95, rotX: 4 },
          { frame: 150, cx: 1470, cy: 376, zoom: 2.8 },
          { frame: 195, cx: 1470, cy: 378, zoom: 2.9 },
          { frame: 235, cx: 703, cy: 2262, zoom: 1.85, rotX: 4 },
          { frame: 270, cx: 703, cy: 2266, zoom: 1.9, rotX: 4 },
        ]}
      >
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
        24 小时 · 自动看过 {Math.round(960 + 81 * ramp(f, 34, 90))} 部
      </div>
      <Caption text="还没有的剧，它会自己去五个平台找" from={12} to={140} />
      <Caption text="对得上自动收录，拿不准的送去复审" from={146} />
    </AbsoluteFill>
  );
};
