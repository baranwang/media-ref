import { Easing, interpolate } from "remotion";

export const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
export const easeOut = Easing.bezier(0, 0, 0.2, 1);
export const easeInOut = Easing.bezier(0.45, 0, 0.2, 1);
export const ramp = (f: number, a: number, b: number, ease = easeOut) =>
  interpolate(f, [a, b], [0, 1], { ...clamp, easing: ease });
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
// 0→1 with a small overshoot, for things that pop in.
export const pop = (f: number, at: number, len = 12) =>
  interpolate(f, [at, at + len * 0.6, at + len], [0, 1.08, 1], {
    ...clamp,
    easing: Easing.bezier(0.2, 0.8, 0.2, 1),
  });
