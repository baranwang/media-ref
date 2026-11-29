// Real MediaRef data (checked 2026-11-29): tmdb:tv:1429, bilibili association ss40713, confirmed.
export const AOT = {
  title: "进击的巨人",
  originalTitle: "進撃の巨人",
  year: 2013,
  posterUrl: "https://image.tmdb.org/t/p/w500/1j3s19nko8OtGhCRwRMDGmr0m5O.jpg",
  seasonCount: 4,
  season: 4,
  seasonEpisodes: 28,
  bilibili: {
    nativeId: "ss40713",
    title: "進擊的巨人 The Final Season Part 2",
    label: "原声",
    start: 17,
    end: 28,
    targetStart: 1,
  },
} as const;

export const PASTED_URL = `https://www.bilibili.com/bangumi/play/${AOT.bilibili.nativeId}`;
