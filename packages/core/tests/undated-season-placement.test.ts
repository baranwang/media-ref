import { describe, expect, test } from "vite-plus/test";
import {
  placeCatalogEntrySeason,
  placeCatalogEntrySeasonWithTmdb,
  placesOnUndatedNamedSeason,
} from "../src/duplicate-merge-policy.ts";

type Season = { season: number; episodeCount: number; airYear: number | null };
const entry = (
  title: string,
  episodeCount: number,
  airYear: number,
  originalTitle: string | null = null,
) => ({
  baseline: "douban" as const,
  seasons: [{ season: 1, episodeCount, airYear }],
  title,
  originalTitle,
});
const confirmed = (seasons: Season[]) => ({
  baseline: "tmdb" as const,
  seasons,
  confirmedSeries: true,
});

// tmdb:tv:207799 「通灵之王」: S1 from 2022-07-11, 15 episodes; S2's 9 episodes carry no air date.
const PSYCHIC: Season[] = [
  { season: 1, episodeCount: 15, airYear: 2022 },
  { season: 2, episodeCount: 9, airYear: null },
];
// Douban's 「通灵之王 第二季」 (通靈之王 第二輯, 36576653): 9 集 of 2023.
const SECOND = entry("通灵之王 第二季", 9, 2023, "通靈之王 第二輯");
const placed = { season: 2, rule: "named_season_undated_count" };

describe("a named season TMDB lists undated, at the entry's count (#436)", () => {
  test("通灵之王 第二季 is S2 of the series the parent holds", () => {
    expect(placeCatalogEntrySeason(SECOND, confirmed(PSYCHIC))).toEqual(placed);
    // The parent is Douban's 「通灵之王」 (2022, 15 集) holding tv:207799: TMDB's seasons extend its
    // own, and it takes them.
    const parent = {
      baseline: "douban" as const,
      seasons: [{ season: 1, episodeCount: 15, airYear: 2022 }],
      title: "通灵之王",
    };
    expect(placeCatalogEntrySeasonWithTmdb(SECOND, parent, PSYCHIC)).toEqual({
      placement: placed,
      seasons: PSYCHIC,
      targetPlacement: null,
    });
    // An original title naming it explicitly does as well.
    expect(
      placeCatalogEntrySeason(entry("通灵之王", 9, 2023, "通靈之王 第二季"), confirmed(PSYCHIC)),
    ).toEqual(placed);
    // Later seasons TMDB dates no earlier than the entry leave it be.
    expect(
      placeCatalogEntrySeason(
        SECOND,
        confirmed([...PSYCHIC, { season: 3, episodeCount: 10, airYear: 2024 }]),
      ),
    ).toEqual(placed);
  });

  test("nothing places on what the title, the count, the years or the series don't confirm", () => {
    const place = (e: ReturnType<typeof entry>, seasons: Season[] = PSYCHIC) =>
      placeCatalogEntrySeason(e, confirmed(seasons));
    // No explicit season: none named, or only a bare number.
    expect(place(entry("通灵之王", 9, 2023, "通靈之王 第二輯"))).toBeNull();
    expect(place(entry("通灵之王2", 9, 2023))).toBeNull();
    // Title and original title naming different seasons.
    expect(place(entry("通灵之王 第二季", 9, 2023, "通靈之王 第三季"))).toBeNull();
    // Another count, more or fewer, or one too small to say anything.
    expect(place(entry("通灵之王 第二季", 10, 2023))).toBeNull();
    expect(place(entry("通灵之王 第二季", 8, 2023))).toBeNull();
    expect(
      place(entry("通灵之王 第二季", 3, 2023), [PSYCHIC[0]!, { ...PSYCHIC[1]!, episodeCount: 3 }]),
    ).toBeNull();
    // TMDB dates S2 in another year: the year rules decide, and refuse it.
    expect(place(SECOND, [PSYCHIC[0]!, { ...PSYCHIC[1]!, airYear: 2025 }])).toBeNull();
    // An earlier season after the entry's year, or undated; a later season before it.
    expect(place(SECOND, [{ ...PSYCHIC[0]!, airYear: 2024 }, PSYCHIC[1]!])).toBeNull();
    expect(place(SECOND, [{ ...PSYCHIC[0]!, airYear: null }, PSYCHIC[1]!])).toBeNull();
    expect(place(SECOND, [...PSYCHIC, { season: 3, episodeCount: 10, airYear: 2022 }])).toBeNull();
    // A season the series doesn't list, or season 1 with nothing before it to date it by.
    expect(place(entry("通灵之王 第三季", 9, 2023))).toBeNull();
    expect(
      place(entry("通灵之王 第一季", 9, 2023), [{ season: 1, episodeCount: 9, airYear: null }]),
    ).toBeNull();
    // The series unconfirmed: the title alone is no evidence of it.
    expect(placeCatalogEntrySeason(SECOND, { baseline: "tmdb", seasons: PSYCHIC })).toBeNull();
    expect(
      placeCatalogEntrySeasonWithTmdb(
        SECOND,
        {
          baseline: "douban",
          seasons: [{ season: 1, episodeCount: 15, airYear: 2022 }],
          title: "通灵之王",
        },
        null,
      ).placement,
    ).toBeNull();
  });
});

// tmdb:tv:222766 「豺狼的日子」: S1 of 2024, S2 announced with neither date nor episode.
const JACKAL: Season[] = [
  { season: 1, episodeCount: 10, airYear: 2024 },
  { season: 2, episodeCount: 0, airYear: null },
];
// Douban 37128129: 10 集 of 2027.
const JACKAL2 = entry("豺狼的日子 第二季", 10, 2027, "The Day of the Jackal Season 2");

describe("a named season TMDB lists with neither date nor episode (#628)", () => {
  const placedOn2 = { season: 2, rule: "named_season_unknown_count" };

  test("豺狼的日子 第二季 is the announced S2 of the series the parent holds", () => {
    expect(placeCatalogEntrySeason(JACKAL2, confirmed(JACKAL))).toEqual(placedOn2);
    expect(placesOnUndatedNamedSeason(JACKAL2, placedOn2 as never, JACKAL)).toBe(true);
    // Without an original title, the title is all there is to agree with.
    expect(
      placeCatalogEntrySeason(entry("豺狼的日子 第二季", 10, 2027), confirmed(JACKAL)),
    ).toEqual(placedOn2);
  });

  test("anything TMDB or the titles say otherwise places nowhere", () => {
    const place = (e: ReturnType<typeof entry>, seasons: Season[] = JACKAL) =>
      placeCatalogEntrySeason(e, confirmed(seasons));
    const [s1, s2] = JACKAL as [Season, Season];
    // Titles that disagree, or name the season only by a bare number.
    expect(place({ ...JACKAL2, originalTitle: "The Day of the Jackal" })).toBeNull();
    expect(place({ ...JACKAL2, originalTitle: "The Day of the Jackal Season 3" })).toBeNull();
    expect(place(entry("豺狼的日子2", 10, 2027))).toBeNull();
    expect(place(entry("豺狼的日子 第一季", 10, 2027))).toBeNull();
    // Another count on TMDB, placeholders included.
    expect(place(JACKAL2, [s1, { ...s2, episodeCount: 8 }])).toBeNull();
    expect(place(JACKAL2, [s1, { ...s2, episodeCount: 1 }])).toBeNull();
    // Not the last season, or an earlier one missing, undated, empty or of the entry's year.
    expect(place(JACKAL2, [s1, s2, { season: 3, episodeCount: 0, airYear: null }])).toBeNull();
    expect(place(JACKAL2, [s2])).toBeNull();
    expect(place(JACKAL2, [{ ...s1, airYear: null }, s2])).toBeNull();
    expect(place(JACKAL2, [{ ...s1, episodeCount: 0 }, s2])).toBeNull();
    expect(place(JACKAL2, [{ ...s1, airYear: 2027 }, s2])).toBeNull();
    // The series unconfirmed.
    expect(placeCatalogEntrySeason(JACKAL2, { baseline: "tmdb", seasons: JACKAL })).toBeNull();
  });
});
