import { describe, expect, test } from "vite-plus/test";
import {
  placeNamedArcPart,
  titlesWithoutPlacedArcPart,
  type SeasonEpisodeAirDates,
} from "../src/duplicate-merge-policy.ts";

// tmdb:tv:45790 「JOJO的奇妙冒险」 on 2026-12-30. Its S5 「石之海篇」 runs through all three parts.
const SEASONS = [
  { season: 4, episodeCount: 39, airYear: 2018 },
  { season: 5, episodeCount: 38, airYear: 2022 },
];
const NAMES = {
  names: { 0: "石之海", 4: "黄金之风篇", 5: "石之海篇" },
  seriesTitles: ["JOJO的奇妙冒险", "ジョジョの奇妙な冒険"],
};
const PART_3 = {
  title: "JOJO的奇妙冒险 石之海 Part.3" as string,
  originalTitle: "ジョジョの奇妙な冒険 ストーンオーシャン 第3クール" as string | null,
  episodes: 14,
  year: 2022,
};
type Held = [start: number, end: number, title?: string];

function place(
  over: Partial<typeof PART_3> = {},
  held: Held[] = [[13, 24]],
  options: {
    matched?: boolean;
    names?: typeof NAMES;
    episodeCount?: number;
    episodes?: SeasonEpisodeAirDates;
  } = {},
) {
  const entry = { ...PART_3, ...over };
  const { matched = true, names = NAMES, episodeCount = 38 } = options;
  const seasons = SEASONS.map((s) => (s.season === 5 ? { ...s, episodeCount } : s));
  return placeNamedArcPart(
    {
      baseline: "douban",
      seasons: [{ season: 1, episodeCount: entry.episodes, airYear: entry.year }],
      title: entry.title,
      originalTitle: entry.originalTitle,
      matchedSeriesId: matched,
    },
    {
      baseline: "tmdb",
      seasons,
      title: "JOJO的奇妙冒险",
      associations: held.map(([episodeStart, episodeEnd, title], i) => ({
        id: String(i),
        namespace: "douban" as const,
        title: title ?? null,
        status: "confirmed" as const,
        episodeCount: null,
        segments: [
          {
            season: 5,
            baseline: "tmdb" as const,
            episodeStart,
            episodeEnd,
            targetEpisodeStart: 1,
          },
        ],
      })),
    } as unknown as Parameters<typeof placeNamedArcPart>[1],
    seasons,
    names,
    null,
    options.episodes ?? null,
  );
}
const refused = (reason: string) => ({ ok: false, reason });

describe("a later part of the arc a TMDB season is named after (#629)", () => {
  test("石之海 Part.3 is S5 E25–38, Part 1 mapped or still open", () => {
    const placed = { ok: true, season: 5, firstEpisode: 25 };
    expect(place()).toEqual(placed);
    expect(
      place({}, [
        [1, 12, "JOJO的奇妙冒险 石之海"],
        [13, 24, "JOJO的奇妙冒险 石之海 Part.2"],
      ]),
    ).toEqual(placed);
    // The arc with or without its 篇, on either side.
    expect(place({ title: "JOJO的奇妙冒险 石之海篇 Part.3" })).toEqual(placed);
    expect(
      place({}, undefined, { names: { ...NAMES, names: { ...NAMES.names, 5: "石之海" } } }),
    ).toEqual(placed);
  });

  test("a season without exactly one range for the part refuses", () => {
    // Two ranges of the count, or another long enough for it.
    expect(place({ episodes: 12 }, [[13, 26]])).toMatchObject(refused("no_unique_episode_gap"));
    expect(place({ episodes: 10 }, [[13, 28]])).toMatchObject(refused("no_unique_episode_gap"));
    expect(place({}, [])).toMatchObject(refused("no_unique_episode_gap"));
    expect(place({}, [[13, 24]], { episodeCount: 40 })).toMatchObject(
      refused("no_unique_episode_gap"),
    );
    // Parts 1 and 2 not both before it, or one titled out of its place.
    expect(place({}, [[1, 24]])).toMatchObject(refused("part_order_mismatch"));
    expect(
      place({}, [
        [1, 12],
        [13, 18],
        [19, 24],
      ]),
    ).toMatchObject(refused("part_order_mismatch"));
    expect(place({}, [[13, 24, "JOJO的奇妙冒险 石之海 Part.1"]])).toMatchObject(
      refused("part_order_mismatch"),
    );
    // Entries sharing episodes, and the range at the season's start.
    expect(
      place({}, [
        [1, 13],
        [13, 24],
      ]),
    ).toMatchObject(refused("part_order_mismatch"));
    expect(place({}, [[15, 38]])).toMatchObject(refused("part_order_mismatch"));
  });

  test("a year after the season's waits on the date of its first episode", () => {
    const dated = (airDate: string | null) => ({
      episodes: { season: 5, episodes: [{ episode: 25, airDate }] },
    });
    expect(place({ year: 2023 })).toMatchObject(refused("episode_gap_unverified"));
    expect(place({ year: 2023 }, undefined, dated("2023-01-07"))).toMatchObject({ ok: true });
    for (const date of ["2022-12-31", null])
      expect(place({ year: 2023 }, undefined, dated(date))).toMatchObject(
        refused("episode_gap_air_dates_mismatch"),
      );
    expect(place({ year: 2021 })).toMatchObject(refused("part_air_year_mismatch"));
  });

  test("an unmatched series or conflicting parts refuse; other titles are left alone", () => {
    expect(place({}, undefined, { matched: false })).toMatchObject(
      refused("part_series_unconfirmed"),
    );
    expect(place({ originalTitle: "ストーンオーシャン 第2クール" })).toMatchObject(
      refused("part_title_conflict"),
    );
    for (const title of [
      "JOJO的奇妙冒险 石之海",
      "JOJO的奇妙冒险 石之海 Part.1",
      "JOJO的奇妙冒险 Part.3",
      "JOJO的奇妙冒险 第五季 Part.3",
      "JOJO的奇妙冒险 石之海外传 Part.3",
      "石之海 Part.3",
    ])
      expect(place({ title, originalTitle: null }), title).toBeNull();
    // Two seasons of that name, or a season as long as the part itself.
    const twice = { ...NAMES, names: { ...NAMES.names, 4: "石之海篇" } };
    expect(place({}, undefined, { names: twice })).toBeNull();
    expect(place({}, [], { episodeCount: 14 })).toBeNull();
  });

  test("the title without its arc and part is the series' only on that season", () => {
    const titles = [PART_3.title, PART_3.originalTitle];
    expect(titlesWithoutPlacedArcPart(titles, 5, NAMES)).toEqual(["JOJO的奇妙冒险"]);
    expect(titlesWithoutPlacedArcPart(titles, 4, NAMES)).toEqual([]);
    expect(titlesWithoutPlacedArcPart(titles, 5, null)).toEqual([]);
  });
});
