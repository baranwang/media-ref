import { BrandMark } from "@media-ref/ui/components/brand-logos";
import { AbsoluteFill, useCurrentFrame } from "remotion";

import { PageCam } from "../../../lib/PageCam";
import { SNAPSHOT } from "../../../site/pages";
import { SitePage } from "../../../site/SitePage";
import { pop, ramp } from "../motion";

export const Close = () => {
  const f = useCurrentFrame();
  const mark = pop(f, 8, 14);
  const line = ramp(f, 22, 36);
  const url = pop(f, 38, 12);
  return (
    <AbsoluteFill className="dark bg-[#0a0a0a]">
      <PageCam
        pageH={2400}
        keys={[
          { frame: 0, cx: 960, cy: 1300, zoom: 1.1, rotX: 14, persp: 1600 },
          { frame: 165, cx: 960, cy: 1100, zoom: 1.0, rotX: 14, persp: 1600 },
        ]}
        ease={(t) => t}
        blur={6}
        saturate={0.6}
      >
        <SitePage path="/" snapshot={SNAPSHOT.home} />
      </PageCam>
      <AbsoluteFill style={{ background: "rgba(10,10,10,0.78)" }} />
      <AbsoluteFill className="items-center justify-center gap-12">
        <div
          className="flex items-center gap-7"
          style={{ transform: `scale(${mark})`, opacity: Math.min(1, mark) }}
        >
          <BrandMark className="size-28" />
          <span className="text-[120px] font-semibold tracking-tight text-white">MediaRef</span>
        </div>
        <div
          className="text-7xl font-semibold text-neutral-200"
          style={{ opacity: line, transform: `translateY(${(1 - line) * 20}px)` }}
        >
          一部剧在哪看，一贴就知道
        </div>
        <div
          className="mt-4 rounded-full bg-lime-400 px-14 py-5 font-mono text-6xl font-bold text-neutral-950"
          style={{ transform: `scale(${url})`, opacity: Math.min(1, url) }}
        >
          mediaref.org
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
