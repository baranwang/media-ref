import { NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import type { Namespace } from "@media-ref/client";
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from "remotion";

import { Caption } from "../Caption";
import { clamp, easeOut, lerp, pop, ramp } from "../motion";

// Two real mismatches from MediaRef data: 进击的巨人 (tmdb:tv:1429 ↔ bilibili ss40713)
// and 爱情公寓 (tmdb:tv:68809), whose seasons are separate, differently named collections.
const Tag = ({ ns, label }: { ns: Namespace; label: string }) => (
  <div className="flex items-center gap-4">
    <NamespaceLogo namespace={ns} className="size-12" />
    <span className="text-4xl text-neutral-400">{label}</span>
  </div>
);

const EpisodeCard = ({
  ns,
  label,
  line1,
  line2,
  x,
}: {
  ns: Namespace;
  label: string;
  line1: string;
  line2: string;
  x: number;
}) => (
  <div
    className="absolute flex w-[700px] flex-col gap-6 rounded-3xl border border-white/10 bg-neutral-900 p-10 shadow-2xl"
    style={{ left: x, top: 250 }}
  >
    <Tag ns={ns} label={label} />
    <div className="text-5xl font-semibold text-neutral-200">{line1}</div>
    <div className="text-8xl font-bold text-white">{line2}</div>
  </div>
);

const COLLECTIONS = [
  { ns: "iqiyi", name: "爱情公寓", suffix: "3", at: 92 },
  { ns: "tencent", name: "爱情公寓", suffix: "4", at: 96 },
  { ns: "youku", name: "爱情公寓 ", suffix: "第一季", at: 100 },
] as const;

export const Pain = () => {
  const f = useCurrentFrame();
  const inL = ramp(f, 0, 14);
  const inR = ramp(f, 4, 18);
  const clash = pop(f, 22, 12);
  // Beat 2: the episode pair lifts away and the collection names drop in.
  const out = ramp(f, 76, 88);
  const shake = f >= 22 && f < 34 ? Math.sin(f * 2.4) * 10 * (1 - (f - 22) / 12) : 0;
  return (
    <AbsoluteFill className="dark overflow-hidden bg-[#0a0a0a]">
      <AbsoluteFill
        style={{
          opacity: 1 - out,
          transform: `translateY(${-out * 140}px) scale(${lerp(1, 1.04, ramp(f, 0, 76))})`,
        }}
      >
        <div style={{ transform: `translateX(${lerp(-900, 0, inL)}px)` }}>
          <EpisodeCard ns="tmdb" label="TMDB" line1="进击的巨人 第 4 季" line2="第 17 集" x={150} />
        </div>
        <div style={{ transform: `translateX(${lerp(900, 0, inR)}px)` }}>
          <EpisodeCard
            ns="bilibili"
            label="哔哩哔哩"
            line1="The Final Season Part 2"
            line2="第 1 集"
            x={1070}
          />
        </div>
        <div
          className="absolute flex size-44 items-center justify-center rounded-full bg-red-500 text-9xl font-black text-white shadow-[0_0_80px_rgba(239,68,68,0.6)]"
          style={{
            left: 960 - 88 + shake,
            top: 400,
            transform: `scale(${clash})`,
            opacity: Math.min(1, clash),
          }}
        >
          ≠
        </div>
        <div
          className="absolute inset-x-0 top-[720px] flex justify-center gap-6"
          style={{ opacity: ramp(f, 40, 52) }}
        >
          <Img src={staticFile("intro/aot-poster.jpg")} className="h-40 rounded-lg opacity-80" />
          <div className="flex flex-col justify-center text-4xl text-neutral-400">
            <span>同一集</span>
            <span className="text-5xl font-semibold text-neutral-200">两个编号</span>
          </div>
        </div>
      </AbsoluteFill>

      <AbsoluteFill
        className="items-center justify-center gap-10"
        style={{ opacity: ramp(f, 84, 94) }}
      >
        <div className="flex items-center gap-6 text-5xl font-semibold text-neutral-300">
          <Img src={staticFile("intro/love-poster.jpg")} className="h-32 rounded-lg" />
          爱情公寓 · 5 季
        </div>
        <div className="flex gap-8">
          {COLLECTIONS.map((c) => {
            const s = interpolate(f, [c.at, c.at + 8], [0, 1], { ...clamp, easing: easeOut });
            return (
              <div
                key={c.ns}
                className="flex flex-col gap-6 rounded-3xl border border-white/10 bg-neutral-900 px-12 py-10"
                style={{ opacity: s, transform: `translateY(${(1 - s) * 60}px)` }}
              >
                <Tag ns={c.ns} label="合集" />
                <div className="text-6xl font-bold text-white">
                  「{c.name}
                  <span
                    className={
                      f >= 116
                        ? "text-red-400 underline decoration-red-500 decoration-4 underline-offset-8"
                        : ""
                    }
                  >
                    {c.suffix}
                  </span>
                  」
                </div>
              </div>
            );
          })}
        </div>
      </AbsoluteFill>

      <Caption text="同一集，各家编号不同" from={30} to={80} />
      <Caption text="同一部剧，各家拆法、叫法全不同" from={104} />
    </AbsoluteFill>
  );
};
