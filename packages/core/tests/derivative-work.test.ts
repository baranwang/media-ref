import { describe, expect, test } from "vite-plus/test";
import {
  catalogRuntimeSeconds,
  derivativeWorkSignal,
  mappedEpisodeCount,
  mappedSeasonNames,
  mappedPositions,
} from "../src/derivative-work.ts";

const episodes = (count: number, title: (i: number) => string, durationSeconds: number) =>
  Array.from({ length: count }, (_, i) => ({ index: i + 1, title: title(i + 1), durationSeconds }));

describe("derivativeWorkSignal (#241)", () => {
  test("Youku 「带你看《牧神记》」: the collection title names a guide", () => {
    expect(
      derivativeWorkSignal(["牧神记 年番2", "牧神记"], {
        title: "带你看《牧神记》",
        featureEpisodes: episodes(610, (i) => `带你看《牧神记》 第${i}话`, 179),
      }),
    ).toMatchObject({ code: "derivative_work_title" });
  });

  test("a plain collection title over 解说 entries", () => {
    expect(
      derivativeWorkSignal(["牧神记"], {
        title: "牧神记",
        featureEpisodes: episodes(10, (i) => `【解说】牧神记 第${i}集`, 600),
      }),
    ).toMatchObject({ code: "derivative_work_episodes" });
  });

  test("a travel show's lone 「带你看」 episode title is no sign (#572)", () => {
    expect(
      derivativeWorkSignal(["此生要去的100个地方"], {
        title: "此生要去的100个地方",
        featureEpisodes: episodes(
          12,
          (i) => (i === 2 ? "第2期：尼格买提月亮姐姐带你看延吉美景" : `第${i}期`),
          3000,
        ),
      }),
    ).toBeNull();
  });

  test("a marker the catalog title also has is the work's own name", () => {
    expect(
      derivativeWorkSignal(["一口气看完中国史"], {
        title: "一口气看完中国史",
        featureEpisodes: episodes(10, (i) => `第${i}集`, 600),
      }),
    ).toBeNull();
  });

  test("episodes far shorter than the catalog's runtime, when the catalog lists one", () => {
    const short = { title: "牧神记", featureEpisodes: episodes(52, (i) => `第${i}话`, 180) };
    expect(derivativeWorkSignal(["牧神记"], short, 20 * 60)).toMatchObject({
      code: "episode_duration_too_short",
    });
    // Without a catalog runtime, or for a short-form show, durations decide nothing.
    expect(derivativeWorkSignal(["牧神记"], short, null)).toBeNull();
    expect(derivativeWorkSignal(["牧神记"], short, 5 * 60)).toBeNull();
    // The feature itself passes.
    expect(
      derivativeWorkSignal(
        ["牧神记"],
        { title: "牧神记", featureEpisodes: episodes(52, (i) => `第${i}话`, 1260) },
        20 * 60,
      ),
    ).toBeNull();
  });

  // 极限挑战 第九季 on Youku (#290): 12 full episodes at positions 1, 5, 8 … 35 among 26 shorter
  // 「入坑必刷版」「会员版」「超前营业版」 cuts; 38 entries in all, TMDB's episodes run 6990s.
  const FULL_POSITIONS = [1, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 35];
  const goFighting = {
    title: "极限挑战 第九季",
    featureEpisodes: Array.from({ length: 38 }, (_, i) => {
      const full = FULL_POSITIONS.includes(i + 1);
      return {
        index: i + 1,
        title: full ? `第${i + 1}期` : `第${i + 1}期 入坑必刷版`,
        durationSeconds: full ? 6600 : 2045,
      };
    }),
  };

  test("a variety collection's shorter cuts don't count against the full episodes mapped (#290)", () => {
    // Every entry counts: the cuts outnumber the episodes and pull the median down.
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990)).toMatchObject({
      code: "episode_duration_too_short",
    });
    // Only the mapped positions count: they are full episodes.
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990, FULL_POSITIONS)).toBeNull();
  });

  test("mapped entries far shorter than the catalog's are still refused (精编版, 速看版)", () => {
    const cuts = [2, 3, 4, 6, 7, 9, 10, 12, 13, 15, 16, 18];
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990, cuts)).toMatchObject({
      code: "episode_duration_too_short",
      detail: "median mapped episode 2045s against a catalog runtime of 6990s",
    });
    // One mapped entry is enough to judge.
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990, [2])).toMatchObject({
      code: "episode_duration_too_short",
    });
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990, [1])).toBeNull();
  });

  test("a collection of three-minute guides is refused on the positions mapped too (#241)", () => {
    const guide = { title: "牧神记", featureEpisodes: episodes(610, (i) => `第${i}话`, 179) };
    const positions = mappedPositions(
      [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
      610,
      () => 52,
    );
    expect(positions).toHaveLength(52);
    expect(derivativeWorkSignal(["牧神记"], guide, 20 * 60, positions)).toMatchObject({
      code: "episode_duration_too_short",
    });
  });

  test("positions out of the collection fall back to every entry", () => {
    expect(derivativeWorkSignal(["极限挑战"], goFighting, 6990, [100])).toMatchObject({
      code: "episode_duration_too_short",
      detail: "median episode 2045s against a catalog runtime of 6990s",
    });
  });

  test("mappedPositions runs an open end to the collection's end when the season count is 0 (#314)", () => {
    expect(
      mappedPositions(
        [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }],
        8,
        () => 0,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("mappedPositions lists the positions segments map, or null for a non-linear one", () => {
    const count = (season: number) => (season === 1 ? 6 : null);
    expect(
      mappedPositions(
        [
          { season: 1, episodeStart: 1, episodeEnd: 2, targetEpisodeStart: 1 },
          { season: 1, episodeStart: 3, episodeEnd: 3, targetEpisodeStart: 5 },
        ],
        10,
        count,
      ),
    ).toEqual([1, 2, 5]);
    // An open end runs to the season's end, at most to the collection's.
    expect(
      mappedPositions(
        [{ season: 1, episodeStart: 4, episodeEnd: null, targetEpisodeStart: 2 }],
        10,
        count,
      ),
    ).toEqual([2, 3, 4]);
    expect(
      mappedPositions(
        [{ season: 2, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 8 }],
        10,
        count,
      ),
    ).toEqual([8, 9, 10]);
    expect(
      mappedPositions(
        [{ season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true }],
        10,
        count,
      ),
    ).toBeNull();
    expect(mappedPositions([], 10, count)).toBeNull();
  });

  // 国乐无双 (#432), mapped non-linearly onto TMDB tv:322722 S1: 12 episodes, catalog runtime
  // 7530s. Youku aeee616ef2774bebba4c files 41 entries: 12 full episodes (6696–10880s) between 12
  // 「纯享版」, 12 「会员版」, 4 「加更版」 and a 先导 (901–3436s). Bilibili ss235793 files 36, three
  // per episode: 「第N期｜…」 (6299–10359s), 「第N期 舞台纯享」 and 「第N期 星乐秀」.
  const GUOYUE_FULL = [6696, 7020, 7350, 7480, 7610, 7790, 8040, 8320, 8610, 9050, 9720, 10880];
  const guoyueYouku = {
    title: "国乐无双",
    featureEpisodes: [
      { title: "先导片", durationSeconds: 901 },
      ...GUOYUE_FULL.flatMap((full, i) => [
        { title: `第${i + 1}期`, durationSeconds: full },
        { title: `第${i + 1}期 纯享版`, durationSeconds: 1500 + i * 60 },
        { title: `第${i + 1}期 会员版`, durationSeconds: 2400 + i * 80 },
        ...(i % 3 === 2 ? [{ title: `第${i + 1}期 加更版`, durationSeconds: 1100 + i * 20 }] : []),
      ]),
    ].map((ep, i) => ({ index: i + 1, ...ep })),
  };
  const GUOYUE_BILIBILI_FULL = [
    6299, 6850, 7120, 7400, 7530, 7700, 7980, 8200, 8650, 9100, 9800, 10359,
  ];
  const guoyueBilibili = {
    title: "国乐无双",
    featureEpisodes: GUOYUE_BILIBILI_FULL.flatMap((full, i) => [
      { title: `第${i + 1}期｜国乐新声`, durationSeconds: full },
      { title: `第${i + 1}期 舞台纯享`, durationSeconds: 2200 + i * 100 },
      { title: `第${i + 1}期 星乐秀`, durationSeconds: 1000 + i * 50 },
    ]).map((ep, i) => ({ index: i + 1, ...ep })),
  };
  const wholeSeason = [
    { season: 1, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true },
  ];

  test("a non-linear whole season judges the longest entries, as many as the catalog episodes it covers (#432)", () => {
    expect(guoyueYouku.featureEpisodes).toHaveLength(41);
    expect(guoyueBilibili.featureEpisodes).toHaveLength(36);
    const count = mappedEpisodeCount(wholeSeason, () => 12);
    expect(count).toBe(12);
    for (const collection of [guoyueYouku, guoyueBilibili]) {
      // Every entry counts: the 纯享版 / 会员版 / 星乐秀 shorts pull the median under 40%.
      expect(derivativeWorkSignal(["国乐无双"], collection, 7530, null)).toMatchObject({
        code: "episode_duration_too_short",
      });
      expect(derivativeWorkSignal(["国乐无双"], collection, 7530, null, count)).toBeNull();
    }
  });

  test("a non-linear whole season of 纯享版 shorts alone is still refused (#432)", () => {
    const shorts = {
      title: "国乐无双",
      featureEpisodes: GUOYUE_FULL.flatMap((_, i) => [
        { title: `第${i + 1}期 舞台纯享`, durationSeconds: 2200 + i * 100 },
        { title: `第${i + 1}期 精华版`, durationSeconds: 1200 + i * 50 },
      ]).map((ep, i) => ({ index: i + 1, ...ep })),
    };
    expect(derivativeWorkSignal(["国乐无双"], shorts, 7530, null, 12)).toMatchObject({
      code: "episode_duration_too_short",
      detail: "median of the 12 longest episodes 2750s against a catalog runtime of 7530s",
    });
    // Entries that could match the catalog episodes, all far shorter than them, are too.
    const cuts = { title: "国乐无双", featureEpisodes: episodes(12, (i) => `第${i}期`, 2400) };
    expect(derivativeWorkSignal(["国乐无双"], cuts, 7530, null, 12)).toMatchObject({
      code: "episode_duration_too_short",
    });
  });

  test("a non-linear whole season with fewer than three known durations decides nothing (#432)", () => {
    const sparse = {
      title: "国乐无双",
      featureEpisodes: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        title: `第${i + 1}期`,
        durationSeconds: i < 2 ? 120 : null,
      })),
    };
    expect(derivativeWorkSignal(["国乐无双"], sparse, 3600, null, 12)).toBeNull();
  });

  test("mappedEpisodeCount counts the catalog episodes segments cover, or null when unknown", () => {
    const count = (season: number) => (season === 1 ? 12 : season === 2 ? 0 : null);
    expect(mappedEpisodeCount(wholeSeason, count)).toBe(12);
    expect(
      mappedEpisodeCount(
        [
          { season: 1, episodeStart: 3, episodeEnd: 5 },
          { season: 3, episodeStart: 1, episodeEnd: 2 },
        ],
        count,
      ),
    ).toBe(5);
    // An open end on a season whose count is unknown, or 0 (not yet known: #314).
    expect(
      mappedEpisodeCount([{ season: 2, episodeStart: 1, episodeEnd: null }], count),
    ).toBeNull();
    expect(
      mappedEpisodeCount([{ season: 3, episodeStart: 1, episodeEnd: null }], count),
    ).toBeNull();
    expect(mappedEpisodeCount([], count)).toBeNull();
  });

  test("catalogRuntimeSeconds takes the median of listed TMDB runtimes", () => {
    expect(
      catalogRuntimeSeconds([
        [
          { episode: 1, runtimeMinutes: 20 },
          { episode: 2, runtimeMinutes: null },
          { episode: 3, runtimeMinutes: 22 },
          { episode: 4, runtimeMinutes: 21 },
        ],
      ]),
    ).toBe(21 * 60);
    expect(catalogRuntimeSeconds([[{ episode: 1, runtimeMinutes: 20 }]])).toBeNull();
  });

  // #568: iQIYI 203487901 「超级飞侠 第2季」 (26 entries of 780s) on TMDB tv:71026 S2, whose 52 episodes
  // list a runtime for E12, E14, E15 and E17 alone: 60, 30, 30 and 60 minutes.
  const superWings = Array.from({ length: 52 }, (_, i) => ({
    episode: i + 1,
    runtimeMinutes: ({ 12: 60, 14: 30, 15: 30, 17: 60 } as Record<number, number>)[i + 1] ?? null,
  }));
  const shorts = (title: string, count: number, seconds: number) => ({
    title,
    featureEpisodes: Array.from({ length: count }, (_, i) => ({
      index: i + 1,
      title: `第${i + 1}集`,
      durationSeconds: seconds,
    })),
  });
  const firstPositions = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

  test("a few catalog runtimes that contradict each other are no evidence (#568)", () => {
    const runtime = catalogRuntimeSeconds([superWings]);
    expect(runtime).toBeNull();
    expect(
      derivativeWorkSignal(
        ["超级飞侠"],
        shorts("超级飞侠 第2季", 26, 780),
        runtime,
        firstPositions(26),
      ),
    ).toBeNull();
  });

  test("each season's runtimes are judged on their own (#568)", () => {
    // Two seasons still airing: the first one's episodes to come don't thin out the second's.
    const airing = Array.from({ length: 24 }, (_, i) => ({
      episode: i + 1,
      runtimeMinutes: [90, 45, 45][i] ?? null,
    }));
    expect(catalogRuntimeSeconds([airing])).toBe(45 * 60);
    expect(catalogRuntimeSeconds([airing, airing])).toBe(45 * 60);
    // The review may fetch a season's later episodes first.
    expect(catalogRuntimeSeconds([[...airing.slice(10), ...airing.slice(0, 10)]])).toBe(45 * 60);
    // A season with none usable leaves the other's standing.
    expect(catalogRuntimeSeconds([superWings, airing])).toBe(45 * 60);
  });

  test.each([
    ["every episode lists one", Array.from({ length: 40 }, (_, i) => 42 + (i % 7))],
    ["few do, but they agree", [null, null, 45, null, null, null, 46, null, null, 44]],
    ["most do, a double-length premiere among them", [90, 45, 45, null, 45, 45]],
    // Still airing: a double-length premiere, three more out, the rest without a runtime yet.
    ["only the aired ones do", [90, 45, 45, 45, ...Array<null>(36).fill(null)]],
  ])("cuts stay refused when %s (#568)", (_, runtimes) => {
    const runtime = catalogRuntimeSeconds([
      runtimes.map((runtimeMinutes, i) => ({ episode: i + 1, runtimeMinutes })),
    ]);
    expect(runtime).toBeGreaterThanOrEqual(45 * 60);
    expect(
      derivativeWorkSignal(["正剧"], shorts("正剧", 40, 420), runtime, firstPositions(4))?.code,
    ).toBe("episode_duration_too_short");
  });
});

// #327: iQIYI 6398576155021701 「一年一度喜剧大赛第1季」, the regular broadcast in 27 parts, approved
// onto TMDB tv:214796 「一年一度喜剧大赛·纯享版」, whose first season is 73 single acts.
describe("a regular broadcast on an extra cut's catalog entry (#327)", () => {
  const parts = [
    "第1期上(一)",
    "第1期上(二)",
    "第1期下",
    ...Array.from({ length: 10 }, (_, i) => [`第${i + 2}期上`, `第${i + 2}期下`]).flat(),
    "第12期上(一)",
    "第12期上(二)",
    "第12期上(三)",
    "第12期下",
  ];
  const broadcast = {
    title: "一年一度喜剧大赛第1季",
    featureEpisodes: parts.map((title, i) => ({
      index: i + 1,
      title,
      longTitle: `${title} 黄渤于和伟爆笑互坑`,
    })),
  };
  const pure = ["一年一度喜剧大赛·纯享版"];
  const regular = ["一年一度喜剧大赛"];

  test("the regular broadcast is not the 纯享版", () => {
    expect(parts).toHaveLength(27);
    expect(derivativeWorkSignal(pure, broadcast)).toMatchObject({
      code: "catalog_extra_cut",
      detail:
        "「一年一度喜剧大赛·纯享版」 has 纯享; 「一年一度喜剧大赛第1季」 does not, and 27 of 27 episode titles are broadcast parts",
    });
    // Linear or not, and whatever the runtimes.
    expect(derivativeWorkSignal(pure, broadcast, 45 * 60, [1, 2, 3])).toMatchObject({
      code: "catalog_extra_cut",
    });
    // A marker in a catalog alias counts too.
    expect(
      derivativeWorkSignal(["一年一度喜剧大赛", "一年一度喜剧大赛 加更版"], broadcast),
    ).toMatchObject({ code: "catalog_extra_cut" });
  });

  test("the regular broadcast on the regular show passes", () => {
    expect(derivativeWorkSignal(regular, broadcast)).toBeNull();
  });

  test("the 纯享 cut itself on the 纯享版 passes", () => {
    // Its title names the cut, even over broadcast-labelled entries.
    expect(
      derivativeWorkSignal(pure, { ...broadcast, title: "一年一度喜剧大赛 纯享版" }),
    ).toBeNull();
    // Single acts under a plain title.
    const acts = ["《父亲的葬礼》", "《时间都去哪儿了》", "《偷感情的人》", "《一路向北》"];
    expect(
      derivativeWorkSignal(pure, {
        title: "一年一度喜剧大赛",
        featureEpisodes: acts.map((title, i) => ({ index: i + 1, title })),
      }),
    ).toBeNull();
    // Six broadcasts then two 纯享版 entries under a plain title: a linear mapping of the two is the
    // cut; the broadcasts mapped, or the whole collection, are not.
    const mixed = {
      title: "一年一度喜剧大赛",
      featureEpisodes: [
        ...Array.from({ length: 6 }, (_, i) => `第${i + 1}期`),
        "第1期 纯享版",
        "第2期 纯享版",
      ].map((title, i) => ({ index: i + 1, title })),
    };
    expect(derivativeWorkSignal(pure, mixed, null, [7, 8])).toBeNull();
    expect(derivativeWorkSignal(pure, mixed, null, [1, 2])).toMatchObject({
      code: "catalog_extra_cut",
      detail:
        "「一年一度喜剧大赛·纯享版」 has 纯享; 「一年一度喜剧大赛」 does not, and 2 of 2 mapped episode titles are broadcast parts",
    });
    expect(derivativeWorkSignal(pure, mixed)).toMatchObject({ code: "catalog_extra_cut" });
    // Broadcast parts that are 纯享 cuts themselves.
    expect(
      derivativeWorkSignal(pure, {
        title: "一年一度喜剧大赛第1季",
        featureEpisodes: parts.map((title, i) => ({ index: i + 1, title: `${title} 纯享版` })),
      }),
    ).toBeNull();
  });
});

// TMDB tv:88954 names its season 10 「带你看中国」: 40 episodes of 13 minutes (#621).
describe("新大头儿子和小头爸爸——带你看中国: a marker in the mapped season's own name (#621)", () => {
  const show = ["新大头儿子和小头爸爸"];
  const catalog = {
    namespace: "tmdb",
    seasonNames: { 0: "特别篇", 1: "第 1 季", 9: "第 9 季", 10: "带你看中国" } as Record<
      number,
      string
    >,
  };
  const s10 = [{ season: 10, baseline: "tmdb" }];
  const page = (title: string, label = (i: number) => `第${i}集`) => ({
    title,
    featureEpisodes: episodes(40, label, 780),
  });
  const code = (
    collection: ReturnType<typeof page> & { aliases?: string[] },
    names = mappedSeasonNames(catalog, s10),
  ) => derivativeWorkSignal(show, collection, null, null, 40, names)?.code ?? null;

  test.each([
    ["iqiyi", page("新大头儿子和小头爸爸——带你看中国 第1季", (i) => `大头带你看中国 第${i}集`)],
    [
      "bilibili",
      {
        ...page(
          "新大头儿子和小头爸爸 带你看中国 第1季",
          (i) => `新大头儿子和小头爸爸 带你看中国 第1季 ${i}`,
        ),
        aliases: ["新大头儿子和小头爸爸 带你看中国"],
      },
    ],
    [
      "tencent",
      page(
        "《新大头儿子和小头爸爸带你看中国》第一季",
        (i) => `《新大头儿子和小头爸爸带你看中国》第一季 第${i}话`,
      ),
    ],
    ["youku", page("新大头儿子和小头爸爸——带你看中国")],
  ])("%s's page of season 10 is no guide", (_, collection) => {
    expect(code(collection)).toBeNull();
    expect(code(collection, [])).toBe("derivative_work_title");
  });

  test.each([
    ["带你看《新大头儿子和小头爸爸》"],
    ["带你看《带你看中国》"],
    ["新大头儿子和小头爸爸 带你看中国 解说"],
    ["一口气看完 带你看中国"],
    ["关注我带你看《还魂》第二季"],
  ])("「%s」 is still a guide on that season", (title) => {
    expect(code(page(title))).toBe("derivative_work_title");
  });

  test("a plain title over guides to the season's episodes is still a guide", () => {
    expect(code(page("带你看中国", (i) => `带你看《带你看中国》 第${i}集`))).toBe(
      "derivative_work_episodes",
    );
  });

  test("the season's name leaves the duration rule alone", () => {
    const shorts = { title: "带你看中国", featureEpisodes: episodes(40, (i) => `第${i}集`, 180) };
    expect(
      derivativeWorkSignal(show, shorts, 780, null, 40, mappedSeasonNames(catalog, s10)),
    ).toMatchObject({ code: "episode_duration_too_short" });
  });

  test("only the seasons the segments map count, in the catalog's own numbering", () => {
    expect(mappedSeasonNames(catalog, s10)).toEqual(["带你看中国"]);
    expect(mappedSeasonNames(catalog, [{ season: 9, baseline: "tmdb" }])).toEqual([]);
    expect(mappedSeasonNames(catalog, [...s10, { season: 9, baseline: "tmdb" }])).toEqual([]);
    expect(mappedSeasonNames(catalog, [{ season: 10, baseline: "douban" }])).toEqual([]);
    expect(mappedSeasonNames({ namespace: "tmdb" }, s10)).toEqual([]);
    expect(mappedSeasonNames(catalog, [])).toEqual([]);
  });

  test.each(["第 10 季", "Season 10", "解说", "带你看", "第 10 季 解说", "Season 10 Reaction"])(
    "a season named 「%s」 exempts nothing",
    (name) => {
      expect(mappedSeasonNames({ namespace: "tmdb", seasonNames: { 10: name } }, s10)).toEqual([]);
    },
  );
});
