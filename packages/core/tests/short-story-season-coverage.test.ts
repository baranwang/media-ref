import type { SegmentInput } from "@media-ref/client";
import { describe, expect, test } from "vite-plus/test";
import type { CollectionInfo, FeatureEpisode } from "../src/adapters/types.ts";
import { seasonCoverageConflict, type SeasonEpisode } from "../src/season-coverage.ts";
import fixtures from "./fixtures/season-coverage/short-story-seasons.json" with { type: "json" };

/**
 * TMDB's zh-CN season lists ([title, airDate, runtime]) and the platforms' own ([title, longTitle,
 * durationSeconds, airDate]), fetched on 2026-12-21 for the change requests of #521, #522 and #523.
 */
type SeasonKey = keyof typeof fixtures.seasons;
type CollectionKey = keyof typeof fixtures.collections;

const UNVERIFIED = "season_finale_unverified";

function catalogEpisodes(key: SeasonKey): SeasonEpisode[] {
  return fixtures.seasons[key].episodes.map(([title, airDate, runtimeMinutes], i) => ({
    episode: i + 1,
    title: title as string,
    airDate: airDate as string,
    runtimeMinutes: runtimeMinutes as number,
  }));
}

/** The same season as TMDB answers it where no episode is translated: 「第 N 集」 alone. */
const unnamed = (episodes: readonly SeasonEpisode[]) =>
  episodes.map((ep) => ({ ...ep, title: `第 ${ep.episode} 集` }));

/** A platform's collection, its entries edited by `edit` and numbered again from 1. */
function collection(
  key: CollectionKey,
  edit: (entries: FeatureEpisode[]) => FeatureEpisode[] = (entries) => entries,
  title?: string,
): CollectionInfo {
  const sample = fixtures.collections[key];
  const [namespace, canonicalId] = key.split(":") as [CollectionInfo["namespace"], string];
  const entries = sample.episodes.map(([label, longTitle, durationSeconds, airDate], i) => ({
    index: i + 1,
    title: label as string,
    ...(longTitle ? { longTitle: longTitle as string } : {}),
    durationSeconds: durationSeconds as number,
    airDate: airDate as string | null,
  })) as FeatureEpisode[];
  const featureEpisodes = edit(entries).map((ep, i) => ({ ...ep, index: i + 1 }));
  return {
    namespace,
    canonicalId,
    title: title ?? sample.title,
    year: sample.year,
    mediaType: "tv",
    featureEpisodeCount: featureEpisodes.length,
    featureEpisodes,
  };
}

function coverage(
  key: SeasonKey,
  info: CollectionInfo,
  {
    episodes = catalogEpisodes(key),
    baseline = "tmdb",
    checkedAt = "2026-12-21T10:00:00Z",
  }: { episodes?: SeasonEpisode[]; baseline?: "tmdb" | "douban"; checkedAt?: string } = {},
) {
  const { tmdbId, season, title } = fixtures.seasons[key];
  const airYear = Number(episodes[0]!.airDate!.slice(0, 4));
  const segments: SegmentInput[] = [
    {
      season,
      episodeStart: 1,
      episodeEnd: null,
      targetEpisodeStart: 1,
      baseline,
      nonLinear: true,
    },
  ];
  return (
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: `tv:${tmdbId}`,
        title,
        year: airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: [{ season, episodeCount: episodes.length, airYear }],
        seasonEpisodes: { [season]: episodes },
        reviewedSeasons: [season],
        checkedAt,
      },
      info,
      segments,
    )?.code ?? null
  );
}

/** `list` with the item at 1-based `position` changed. */
const at = <T extends object>(list: readonly T[], position: number, change: Partial<T>) =>
  list.map((item, i) => (i === position - 1 ? { ...item, ...change } : item));
const without = <T>(list: readonly T[], ...positions: number[]) =>
  list.filter((_, i) => !positions.includes(i + 1));

// PJ Masks (tv:65417) S5: 48 stories of 12 minutes and E45, a 47-minute special the platforms list
// as its four stories after the finale. Shimmer and Shine (tv:67098) S2: 36 stories of 11 minutes
// and two specials of 22, which the platforms list as 20 broadcasts of two stories.
describe("season coverage counting a few multi-story specials (#521)", () => {
  const pjMasks = [
    "bilibili:ss47830",
    "youku:cafbbb65f3414e28a3e2",
    "iqiyi:2922791536945701",
    "tencent:mzc00200q8i6bba",
  ] as const;
  const shimmer = [
    "youku:50c666b840e7458085cd",
    "tencent:mzc002004ysi88y",
    "iqiyi:2665296299826401",
  ] as const;
  const samples = [
    ...pjMasks.map((key) => ["pjMasks", key] as const),
    ...shimmer.map((key) => ["shimmer", key] as const),
  ];

  test("the samples", () => {
    const s5 = catalogEpisodes("pjMasks");
    expect(s5.filter((ep) => ep.runtimeMinutes !== 12)).toMatchObject([
      { episode: 45, runtimeMinutes: 47 },
    ]);
    expect(collection(pjMasks[0]).featureEpisodes.slice(47)).toMatchObject([
      { longTitle: "月之女的月球袭击 下" },
      { longTitle: "路上英雄一 动物能量" },
      { longTitle: "路上英雄二 动物能量" },
      { longTitle: "路上英雄三 动物能量" },
      { longTitle: "路上英雄四 动物能量" },
    ]);
    const s2 = catalogEpisodes("shimmer");
    expect(s2).toHaveLength(38);
    expect(s2.filter((ep) => ep.runtimeMinutes === 22).map((ep) => ep.episode)).toEqual([1, 34]);
    expect(collection(shimmer[0]).featureEpisodes).toHaveLength(20);
  });

  test.each(samples)("%s: %s reaches the finale", (season, key) => {
    expect(coverage(season, collection(key))).toBeNull();
    const episodes = unnamed(catalogEpisodes(season));
    expect(coverage(season, collection(key), { episodes })).toBeNull();
    expect(coverage(season, collection(key), { episodes, baseline: "douban" })).toBeNull();
  });

  // Names the catalog could check are left to them, so the rest reads the catalog as unnamed.
  describe.each(samples)("%s: %s", (season, key) => {
    const episodes = unnamed(catalogEpisodes(season));
    const check = (info: CollectionInfo, catalog = episodes) =>
      coverage(season, info, { episodes: catalog });
    const seconds = collection(key).featureEpisodes[0]!.durationSeconds!;

    test("an entry short or over does not", () => {
      expect(check(collection(key, (e) => e.slice(0, -1)))).toBe(UNVERIFIED);
      expect(check(collection(key, (e) => without(e, 5)))).toBe(UNVERIFIED);
      expect(check(collection(key, (e) => [...e, { ...e[0]!, title: "番外故事一则" }]))).toBe(
        UNVERIFIED,
      );
    });

    test("a gap in the list, or a repeated entry, does not", () => {
      const gap = collection(key);
      gap.featureEpisodes = gap.featureEpisodes.map((ep) =>
        ep.index > 9 ? { ...ep, index: ep.index + 1 } : ep,
      );
      expect(check(gap)).toBe(UNVERIFIED);
      expect(check(collection(key, (e) => at(e, 12, e[10]!)))).toBe(UNVERIFIED);
    });

    test("a clip, a trailer or an entry of unknown length in an episode's place does not", () => {
      expect(check(collection(key, (e) => at(e, 7, { durationSeconds: 90 })))).toBe(UNVERIFIED);
      expect(check(collection(key, (e) => at(e, 7, { durationSeconds: undefined })))).toBe(
        UNVERIFIED,
      );
      expect(check(collection(key, (e) => at(e, 7, { title: "精彩花絮" })))).toBe(UNVERIFIED);
      const { length } = collection(key).featureEpisodes;
      expect(check(collection(key, (e) => at(e, length, { title: "第三季预告片" })))).toBe(
        UNVERIFIED,
      );
    });

    test("entries each long enough but short in total do not", () => {
      const short = collection(key, (e) =>
        e.map((ep) => ({ ...ep, durationSeconds: Math.round(seconds * 0.82) })),
      );
      expect(check(short)).toBe(UNVERIFIED);
      const long = collection(key, (e) => e.map((ep) => ({ ...ep, durationSeconds: seconds * 2 })));
      expect(check(long)).toBe(UNVERIFIED);
    });

    test("a collection titled for another season, for none, or as an extra cut does not", () => {
      const { title } = fixtures.seasons[season];
      for (const other of [`${title} 第三季`, title, `${collection(key).title} 纯享版`])
        expect(check(collection(key, undefined, other))).toBe(UNVERIFIED);
    });

    test("a season finished within the year does not", () => {
      const checkedAt = `${episodes.at(-1)!.airDate!.slice(0, 4)}-12-31T00:00:00Z`;
      expect(coverage(season, collection(key), { episodes, checkedAt })).toBe(UNVERIFIED);
    });

    test("a catalog of unknown, uneven or mostly longer runtimes does not", () => {
      const special = season === "pjMasks" ? 45 : 34;
      expect(check(collection(key), at(episodes, 8, { runtimeMinutes: null }))).toBe(UNVERIFIED);
      // Four and a half stories, or one and a half; a special of the length counted, but longer.
      const story = episodes[1]!.runtimeMinutes!;
      for (const runtimeMinutes of [story * 1.5, story * 4.5, story * 6])
        expect(check(collection(key), at(episodes, special, { runtimeMinutes }))).toBe(UNVERIFIED);
      // A sixth of the season double-length, on as many entries as that makes.
      const many = episodes.map((ep) =>
        ep.episode % 6 === 0 ? { ...ep, runtimeMinutes: story * 2 } : ep,
      );
      const total = many.reduce((sum, ep) => sum + Math.round(ep.runtimeMinutes! / story), 0);
      const entries = season === "pjMasks" ? total : Math.ceil(total / 2);
      const listed = collection(key, (e) =>
        Array.from({ length: entries }, (_, i) => ({ ...e[0]!, title: `另一个故事之${i + 1}` })),
      );
      expect(check(listed, many)).toBe(UNVERIFIED);
    });
  });

  test("a platform name the catalog's could match leaves the titles to decide", () => {
    // The finale renamed: no catalog story, though counts and lengths still hold.
    const renamed = collection("youku:50c666b840e7458085cd", (e) =>
      at(e, 19, { title: "Another Show Entirely" }),
    );
    expect(coverage("shimmer", renamed)).toBe(UNVERIFIED);
    const chinese = catalogEpisodes("pjMasks").map((ep) => ({
      ...ep,
      title: `另一部作品的故事${ep.episode}`,
    }));
    expect(coverage("pjMasks", collection("bilibili:ss47830"), { episodes: chinese })).toBe(
      UNVERIFIED,
    );
  });

  test("a finale's 上 without its 下 does not, whatever stands in for it", () => {
    for (const edit of [
      (e: FeatureEpisode[]) => without(e, 48),
      (e: FeatureEpisode[]) => at(e, 48, { longTitle: "又一个夜晚的故事" }),
      (e: FeatureEpisode[]) => at(e, 47, { longTitle: "又一个夜晚的故事" }),
    ])
      expect(coverage("pjMasks", collection("bilibili:ss47830", edit))).toBe(UNVERIFIED);
  });

  test("entries numbered otherwise than their position do not", () => {
    // Tencent's list with 第31话 missing and one numbered 第53话 closing it.
    const skipped = collection("tencent:mzc00200q8i6bba", (e) =>
      e.map((ep, i) =>
        i < 30 ? ep : { ...ep, title: `${i + 2}`, longTitle: `睡衣小英雄第5季 第${i + 2}话` },
      ),
    );
    expect(coverage("pjMasks", skipped)).toBe(UNVERIFIED);
    const untitled = collection("tencent:mzc00200q8i6bba", (e) =>
      e.map(({ index, durationSeconds }) => ({ index, durationSeconds })),
    );
    expect(coverage("pjMasks", untitled)).toBe(UNVERIFIED);
  });
});

// Mechamato (tv:153832) S1: 13 episodes of 22 minutes named in Chinese; Youku lists each as an 上
// and a 下 of 11 minutes under the same name.
describe("season coverage of catalog titles split into 上 and 下 (#522)", () => {
  const key = "youku:bbbfa2dd58434262b38e";
  const check = (
    edit?: (entries: FeatureEpisode[]) => FeatureEpisode[],
    options: Parameters<typeof coverage>[2] & { title?: string } = {},
  ) => coverage("mechamato", collection(key, edit, options.title), options);

  test("Youku's 26 halves reach 传奇苏摩来", () => {
    expect(collection(key).featureEpisodes.slice(-2)).toMatchObject([
      { title: "传奇苏摩来（上）" },
      { title: "传奇苏摩来（下）" },
    ]);
    expect(check()).toBeNull();
    expect(check(undefined, { baseline: "douban" })).toBeNull();
  });

  test("a finale of its 上 alone, or its 下 alone, does not", () => {
    expect(check((e) => e.slice(0, -1))).toBe(UNVERIFIED);
    expect(check((e) => without(e, 25))).toBe(UNVERIFIED);
    // The 下 there by name but a clip, of unknown length, or the 上 again.
    expect(check((e) => at(e, 26, { durationSeconds: 60 }))).toBe(UNVERIFIED);
    expect(check((e) => at(e, 26, { durationSeconds: undefined }))).toBe(UNVERIFIED);
    expect(check((e) => at(e, 26, { title: "传奇苏摩来（上）" }))).toBe(UNVERIFIED);
  });

  test("a missing pair or half anywhere does not", () => {
    expect(check((e) => e.slice(0, -2))).toBe(UNVERIFIED);
    expect(check((e) => without(e, 9, 10))).toBe(UNVERIFIED);
    expect(check((e) => without(e, 10))).toBe(UNVERIFIED);
  });

  test("a pair naming no episode, or another one, does not", () => {
    const renamed = (name: string) => (e: FeatureEpisode[]) =>
      at(at(e, 9, { title: `${name}（上）` }), 10, { title: `${name}（下）` });
    expect(check(renamed("另一部作品的故事"))).toBe(UNVERIFIED);
    expect(check(renamed("传奇苏摩来"))).toBe(UNVERIFIED);
  });

  test("halves of whole episodes, or of clips, do not", () => {
    const scaled = (factor: number) => (e: FeatureEpisode[]) =>
      e.map((ep) => ({ ...ep, durationSeconds: ep.durationSeconds! * factor }));
    expect(check(scaled(2))).toBe(UNVERIFIED);
    expect(check(scaled(0.3))).toBe(UNVERIFIED);
  });

  test("a collection titled for another season or none does not", () => {
    expect(check(undefined, { title: "万物机甲英雄 第二季" })).toBe(UNVERIFIED);
    expect(check(undefined, { title: "万物机甲英雄" })).toBe(UNVERIFIED);
  });

  test("a catalog of unknown runtimes, or whose finale has yet to air, does not", () => {
    const episodes = catalogEpisodes("mechamato");
    expect(check(undefined, { episodes: at(episodes, 3, { runtimeMinutes: null }) })).toBe(
      UNVERIFIED,
    );
    expect(check(undefined, { episodes: at(episodes, 13, { airDate: "2027-02-26" }) })).toBe(
      UNVERIFIED,
    );
    expect(check(undefined, { episodes: unnamed(episodes) })).toBe(UNVERIFIED);
  });
});

// Tom and Jerry Tales (tv:676) S1: 39 shorts of 7 minutes, three a broadcast; iQIYI lists the 13
// broadcasts in another order, E37–E39's 8th. Five of its entries (1, 5, 9, 11 and 12) run only 12
// to 15 minutes: two shorts, not three.
describe("season coverage of three-short broadcasts in another order (#523)", () => {
  const key = "iqiyi:1508573147442401";
  /** iQIYI's list had every entry run its three shorts. */
  const whole = (e: FeatureEpisode[]) => e.map((ep) => ({ ...ep, durationSeconds: 1290 }));
  const check = (
    edit: (entries: FeatureEpisode[]) => FeatureEpisode[] = (e) => e,
    options: Parameters<typeof coverage>[2] & { title?: string } = {},
  ) =>
    coverage(
      "tomAndJerryTales",
      collection(key, (e) => edit(whole(e)), options.title),
      options,
    );

  test("thirteen whole broadcasts reach the finale in any order", () => {
    expect(collection(key).featureEpisodes[7]).toMatchObject({ title: "第8集 你爱食人鱼" });
    expect(check()).toBeNull();
    expect(check(undefined, { baseline: "douban" })).toBeNull();
    expect(check((e) => e.toReversed())).toBeNull();
  });

  test("the list as iQIYI has it, five broadcasts a short each short, does not", () => {
    const info = collection(key);
    expect(
      info.featureEpisodes.filter((ep) => ep.durationSeconds! < 900).map((ep) => ep.index),
    ).toEqual([1, 5, 9, 11, 12]);
    expect(coverage("tomAndJerryTales", info)).toBe(UNVERIFIED);
    // One short missing is enough, in a named entry or an unnamed one.
    for (const position of [1, 9])
      expect(check((e) => at(e, position, { durationSeconds: 870 }))).toBe(UNVERIFIED);
  });

  test("twelve entries do not", () => {
    expect(check((e) => without(e, 8))).toBe(UNVERIFIED);
    expect(check((e) => without(e, 13))).toBe(UNVERIFIED);
    // Nor thirteen where one is a trailer.
    expect(check((e) => at(e, 9, { title: "第二季预告" }))).toBe(UNVERIFIED);
  });

  test("a closing broadcast no entry names does not", () => {
    expect(check((e) => at(e, 8, { title: "第8集 食人的鱼儿" }))).toBe(UNVERIFIED);
  });

  test("names that clash, repeat or open no broadcast do not", () => {
    // Entry 9 named as entry 8, as E38 beside E37, or as E2.
    for (const title of ["第9集 你爱食人鱼", "第9集 鬼屋惊魂", "第9集 喂食时间"])
      expect(check((e) => at(e, 9, { title }))).toBe(UNVERIFIED);
    // Two entries of the same unmatched name.
    expect(check((e) => at(e, 9, { title: "第9集 星际怪猫" }))).toBe(UNVERIFIED);
  });

  test("fewer than half of the entries named by the catalog do not", () => {
    const renamed = (e: FeatureEpisode[]) =>
      e.map((ep) =>
        [2, 3, 4].includes(ep.index) ? { ...ep, title: `别的故事之${ep.index}` } : ep,
      );
    expect(check(renamed)).toBe(UNVERIFIED);
  });

  test("another season's title, or none, does not", () => {
    expect(check(undefined, { title: "猫和老鼠传奇 第2季" })).toBe(UNVERIFIED);
    expect(check(undefined, { title: "猫和老鼠传奇" })).toBe(UNVERIFIED);
  });

  test("a season just finished, or one the catalog dates otherwise than by threes, does not", () => {
    expect(check(undefined, { checkedAt: "2007-12-01T00:00:00Z" })).toBe(UNVERIFIED);
    const episodes = catalogEpisodes("tomAndJerryTales");
    expect(check(undefined, { episodes: at(episodes, 20, { airDate: "2007-02-04" }) })).toBe(
      UNVERIFIED,
    );
  });
});
