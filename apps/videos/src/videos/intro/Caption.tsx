import { interpolate, useCurrentFrame, useVideoConfig } from "remotion";

// Subtitle line shared by every chapter: fades in at `from`, out at `to` (default: the cut).
export const Caption = ({ text, from = 15, to }: { text: string; from?: number; to?: number }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const end = to ?? durationInFrames;
  const opacity = interpolate(frame, [from, from + 10, end - 8, end], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return (
    <div
      className="absolute inset-x-0 bottom-16 flex justify-center"
      style={{ opacity, transform: `translateY(${(1 - opacity) * 12}px)` }}
    >
      <div className="rounded-2xl border border-white/10 bg-neutral-950/85 px-10 py-5 text-5xl font-semibold text-white">
        {text}
      </div>
    </div>
  );
};
