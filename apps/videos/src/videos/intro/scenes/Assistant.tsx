import { BrandMark } from "@media-ref/ui/components/brand-logos";
import { MediaCardTitle } from "@media-ref/mcp-app/src/media-card.tsx";
import { TooltipProvider } from "@media-ref/ui/components/tooltip";
import type { MediaItem } from "@media-ref/ui/lib/media";
import { AbsoluteFill, staticFile, useCurrentFrame } from "remotion";

import { Caption } from "../Caption";
import item from "../love-apartment.item.json";
import { lerp, pop, ramp } from "../motion";

// The real MCP App card (packages/mcp-app), fed the real get_media result for 爱情公寓.
// Artwork is served locally so the render never waits on TMDB.
const local = (path: string) => `${window.location.origin}${staticFile(path)}`;
const QUESTION = "爱情公寓第三季在哪能看？";
// Card CSS height down to the end of its 「在哪看」 block; the catalog rows below are cropped.
const CARD_CROP = 350;
// Card CSS px of the 第 3 季 tab, the two coverage rows and the tencent 去看 button.
const TAB = { x: 227, y: 176 };
const ROWS_Y = 287;
const GO = { x: 590, y: 310 };

const Pulse = ({ at, x, y, f }: { at: number; x: number; y: number; f: number }) => {
  const t = ramp(f, at, at + 14);
  if (t <= 0 || t >= 1) return null;
  return (
    <div
      className="pointer-events-none absolute rounded-full border-2 border-lime-300"
      style={{
        left: x - 20,
        top: y - 20,
        width: 40,
        height: 40,
        transform: `scale(${lerp(0.4, 1.8, t)})`,
        opacity: 1 - t,
      }}
    />
  );
};

export const Assistant = () => {
  const f = useCurrentFrame();
  const typed = QUESTION.slice(0, Math.floor(ramp(f, 4, 30, (t) => t) * QUESTION.length));
  const tool = pop(f, 34, 10);
  const card = ramp(f, 48, 66);
  // Beat 3: dive from the whole card into the two coverage rows.
  const dive = ramp(f, 100, 140);
  const zoom = lerp(1.85, 2.7, dive);
  const sweep = ramp(f, 145, 180);
  const loveApartment: MediaItem = {
    ...(item as unknown as MediaItem),
    posterUrl: local("intro/love-poster.jpg"),
    backdropUrl: local("intro/love-backdrop.jpg"),
  };
  return (
    <AbsoluteFill className="dark bg-[#0a0a0a] font-sans text-foreground">
      <div
        className="absolute inset-x-0 top-16 flex items-center justify-center gap-6"
        style={{ opacity: 1 - dive }}
      >
        <div className="rounded-3xl rounded-br-md bg-neutral-800 px-10 py-6 text-5xl text-white">
          {typed}
          <span style={{ opacity: f < 34 && Math.floor(f / 8) % 2 === 0 ? 1 : 0 }}>▍</span>
        </div>
        <div
          className="flex items-center gap-3 rounded-full border border-lime-400/40 bg-lime-400/10 px-6 py-3 text-3xl text-lime-300"
          style={{ transform: `scale(${tool})`, opacity: Math.min(1, tool) }}
        >
          <BrandMark className="size-8" />
          已调用 MediaRef
        </div>
      </div>
      <AbsoluteFill className="items-center" style={{ top: lerp(180, 540 - ROWS_Y * 2.7, dive) }}>
        <div
          className="relative overflow-hidden rounded-2xl shadow-[0_30px_120px_rgba(0,0,0,0.8)]"
          style={{
            width: 640,
            height: CARD_CROP,
            zoom,
            opacity: card,
            transform: `translateY(${(1 - card) * 40}px)`,
          }}
        >
          <TooltipProvider>
            <MediaCardTitle item={loveApartment} requestedSeason={3} onOpen={() => {}} />
          </TooltipProvider>
          <Pulse at={72} x={TAB.x} y={TAB.y} f={f} />
          <Pulse at={200} x={GO.x} y={GO.y} f={f} />
          {/* Light passes over the two confirmed rows once the card settles. */}
          <div
            className="pointer-events-none absolute inset-x-0"
            style={{
              top: 250,
              height: 90,
              opacity: Math.sin(Math.PI * sweep),
              background: `linear-gradient(90deg, transparent ${lerp(-20, 100, sweep)}%, rgba(190,242,100,0.25) ${lerp(-10, 110, sweep)}%, transparent ${lerp(0, 120, sweep)}%)`,
            }}
          />
        </div>
      </AbsoluteFill>
      <Caption text="习惯问 AI？加上 MediaRef，直接问" from={20} to={100} />
      <Caption text="第 3 季全 24 集：爱奇艺、腾讯视频都能看" from={106} />
    </AbsoluteFill>
  );
};
