import { describe, expect, test } from "vite-plus/test";
import {
  orphanSeasonExploration,
  type Case,
  type TmdbSeries,
} from "./orphan-season-exploration.ts";

// #638: production state on 2026-12-31. TMDB numbers 「遮天」 on in S1 of tv:224839 (2023, 208 集),
// weekly across its 年番 of 52 each; the parent holds 年番1. 「遮天」 names other shows too, so TMDB's
// search is always cut short.
describe("a 年番 on its range of a confirmed parent whose title other shows share (#638)", () => {
  const explore = orphanSeasonExploration();
  const refused = (reason: string) => ({ ok: false, error: "IDENTITY_CHECK_FAILED", reason });

  const SERIES: TmdbSeries = {
    id: 224839,
    name: "遮天",
    imdb: "tt27617390",
    seasons: [
      {
        season: 1,
        count: 208,
        from: "2023-05-03",
        dates: { 53: "2024-04-24", 105: "2025-04-22", 157: "2026-04-14" },
      },
    ],
  };
  const sameTitle = (id: number, count: number, from: string | null): TmdbSeries => ({
    id,
    name: "遮天",
    seasons: [{ season: 1, count, from }],
  });
  // The short drama of 2025 and an undated placeholder, both titled 「遮天」 alone.
  const RIVALS = [sameTitle(278875, 60, "2025-06-20"), sameTitle(225373, 1, null)];
  const YEAR_1 = { doubanId: "35639782", title: "遮天 年番1", count: 52, season: 1, end: 52 };
  const YEAR_2: Case = {
    entry: {
      doubanId: "36848875",
      title: "遮天 年番2",
      year: 2024,
      episodes: 52,
      pubdate: ["2024-04-17(中国大陆)"],
      aka: ["遮天 第53-104集", "遮天 第二季", "遮天第二季：初芒", "Shrounding the Heavens"],
    },
    parent: { baseline: "tmdb", entries: [YEAR_1] },
    series: [SERIES, ...RIVALS],
    submit: { season: 1, episodeStart: 53 },
    truncated: true,
  };
  const YEAR_3: Case = {
    ...YEAR_2,
    entry: {
      doubanId: "37304613",
      title: "遮天 年番3",
      year: 2025,
      episodes: 52,
      pubdate: ["2025-04-16(中国大陆)"],
      aka: ["遮天 年番三", "遮天 第三部", "遮天 第105-156集", "Shrounding the Heavens Ⅲ"],
    },
    submit: { season: 1, episodeStart: 105 },
  };
  const YEAR_4: Case = {
    ...YEAR_2,
    entry: {
      doubanId: "38223303",
      title: "遮天 年番4",
      year: 2026,
      episodes: 52,
      pubdate: ["2026-04-08(中国大陆)"],
      aka: [
        "遮天 第157-208集",
        "遮天 年番四",
        "遮天 第四部",
        "遮天 第四季",
        "Shrounding the Heavens Ⅳ",
        "Shrounding the Heavens 4",
      ],
    },
    submit: { season: 1, episodeStart: 157 },
  };
  const held = (over: Partial<typeof YEAR_1> & { start?: number; needsReview?: boolean }) => ({
    ...YEAR_1,
    ...over,
  });
  const parentOf = (...entries: NonNullable<Case["parent"]>["entries"]): Partial<Case> => ({
    parent: { baseline: "tmdb", entries },
  });

  // Each beside 年番1 alone: the three merge in any order.
  test.each([
    ["年番2", YEAR_2, 53],
    ["年番3", YEAR_3, 105],
    ["年番4", YEAR_4, 157],
  ] as const)("遮天 %s merges onto its episodes of S1", async (_, c, start) => {
    const result = await explore(c);
    expect(result.refusal).toBeUndefined();
    expect(result.merged).toBe(true);
    expect(result.segments).toEqual([
      { season: 1, episode_start: start, episode_end: start + 51, needs_review: false },
    ]);
  });

  test("遮天 年番4 merges after 年番2 and 年番3, which hold no title or count", async () => {
    const untitled = { title: null, count: null, season: 1 };
    const result = await explore({
      ...YEAR_4,
      ...parentOf(
        YEAR_1,
        { ...untitled, doubanId: "36848875", start: 53, end: 104 },
        { ...untitled, doubanId: "37304613", start: 105, end: 156 },
      ),
    });
    expect(result.merged).toBe(true);
  });

  test("without the parent's agreeing parts a search cut short still blocks it", async () => {
    const cases: Array<[string, Partial<Case>]> = [
      ["no media holds the series", { parent: null }],
      ["the parent holds no earlier part", parentOf()],
      ["its earlier part is flagged", parentOf(held({ needsReview: true }))],
      [
        "its earlier part is an unconfirmed seed",
        parentOf({ ...YEAR_1, status: "seed_unconfirmed" }),
      ],
      ["its earlier part is of another length", parentOf(held({ end: 40, count: 40 }))],
      ["its earlier part is 年番2 already", parentOf(held({ title: "遮天 年番2" }))],
      [
        "another entry holds some of its episodes",
        parentOf(YEAR_1, held({ doubanId: "1", title: "", start: 100, end: 110, count: 11 })),
      ],
      ["an alias names another range", { entry: { ...YEAR_2.entry, aka: ["遮天 第49-100集"] } }],
      ["it doesn't start where its number says", { submit: { season: 1, episodeStart: 60 } }],
      // The AI 漫剧 is titled by season, not 年番, and its count is another.
      [
        "it is the AI 漫剧",
        {
          entry: {
            doubanId: "39093634",
            title: "遮天 第二季",
            year: 2026,
            episodes: 197,
            pubdate: ["2026-12-04(中国大陆)"],
            aka: ["遮天 第二季（AI漫剧版）"],
          },
          submit: { season: 1, episodeStart: 157 },
        },
      ],
    ];
    for (const [name, over] of cases) {
      const result = await explore({ ...YEAR_2, ...over });
      expect(result.refusal, name).toMatchObject(refused("incomplete_tmdb_search"));
      expect(result.mergedInto, name).toBeNull();
    }
  }, 60_000);

  test("a range whose first episode aired in another year, or undated, is not submitted", async () => {
    const undated = { ...SERIES, seasons: [{ ...SERIES.seasons[0]!, from: null, dates: {} }] };
    for (const over of [
      { entry: { ...YEAR_2.entry, year: 2026 } },
      { series: [undated, ...RIVALS] as Case["series"] },
    ]) {
      const result = await explore({ ...YEAR_2, ...over });
      expect(result.refusal).toMatchObject({ ok: false, error: "EPISODE_RANGE_NOT_PLACEABLE" });
      expect(result.mergedInto).toBeNull();
    }
  });

  test("a same-title show that could hold the range, or the entry as a season, stays a rival", async () => {
    const rivals: TmdbSeries[] = [
      // Numbered on across the same years.
      { ...SERIES, id: 900001, imdb: undefined },
      // E53 listed without a date.
      {
        ...sameTitle(900002, 60, "2023-06-01"),
        seasons: [{ season: 1, count: 60, from: null }],
      },
      // A season of the entry's own year and count.
      sameTitle(900003, 52, "2024-04-17"),
    ];
    for (const rival of rivals) {
      const result = await explore({ ...YEAR_2, series: [SERIES, rival] });
      expect(result.refusal, String(rival.id)).toMatchObject(refused("ambiguous_tmdb_find"));
      expect(result.mergedInto, String(rival.id)).toBeNull();
    }
  });
});
