import { BrandMark, NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import { AbsoluteFill, useCurrentFrame } from "remotion";

import { Caption } from "../Caption";
import { easeInOut, lerp, pop, ramp } from "../motion";

const PLATFORMS = ["tencent", "iqiyi", "youku", "bilibili", "mgtv"] as const;
// Where each logo starts, scattered, before being pulled into the mark.
const SCATTER = [
  [-640, -300],
  [560, -320],
  [-720, 220],
  [700, 260],
  [40, 380],
] as const;

export const Reveal = () => {
  const f = useCurrentFrame();
  const pull = ramp(f, 0, 16, easeInOut);
  const mark = pop(f, 14, 14);
  const flash = Math.max(0, 1 - Math.abs(f - 16) / 8);
  return (
    <AbsoluteFill className="dark items-center justify-center bg-[#0a0a0a]">
      <AbsoluteFill
        style={{
          background: "radial-gradient(circle at center, rgba(163,230,53,0.35), transparent 45%)",
          opacity: flash,
        }}
      />
      {PLATFORMS.map((ns, i) => (
        <div
          key={`fly-${ns}`}
          className="absolute"
          style={{
            transform: `translate(${lerp(SCATTER[i][0], 0, pull)}px, ${lerp(SCATTER[i][1], -60, pull)}px) scale(${lerp(1, 0.2, pull)})`,
            opacity: 1 - ramp(f, 12, 16),
          }}
        >
          <NamespaceLogo namespace={ns} className="size-24" />
        </div>
      ))}
      <div
        className="flex items-center gap-8"
        style={{ transform: `translateY(-60px) scale(${mark})`, opacity: Math.min(1, mark) }}
      >
        <BrandMark className="size-36" />
        <span className="text-[150px] font-semibold tracking-tight text-white">MediaRef</span>
      </div>
      <div className="absolute top-[640px] flex gap-14">
        {PLATFORMS.map((ns, i) => {
          const s = pop(f, 34 + i * 5, 10);
          return (
            <div
              key={ns}
              className="flex size-28 items-center justify-center rounded-3xl border border-lime-400/40 bg-neutral-900 shadow-[0_0_30px_rgba(163,230,53,0.25)]"
              style={{ transform: `scale(${s})`, opacity: Math.min(1, s) }}
            >
              <NamespaceLogo namespace={ns} className="size-16" />
            </div>
          );
        })}
      </div>
      <Caption text="查清一部剧在各平台的哪一季、哪一集" from={30} />
    </AbsoluteFill>
  );
};
