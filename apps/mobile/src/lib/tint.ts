export type RGB = readonly [number, number, number];

export const BLACK: RGB = [0, 0, 0];

/** An image's color as a page background: same hue, scaled so the brightest channel is 16, dark enough for white text. */
export function pageTint(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})/i.exec(hex);
  if (!m) return BLACK;
  const n = parseInt(m[1]!, 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const max = Math.max(...rgb);
  return max ? (rgb.map((c) => Math.round((c * 16) / max)) as unknown as RGB) : BLACK;
}

export const rgba = ([r, g, b]: RGB, a = 1) => `rgba(${r},${g},${b},${a})`;
