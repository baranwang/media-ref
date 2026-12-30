import type { SegmentInput } from "@media-ref/client";
import { describe, expect, test } from "vite-plus/test";
import type { CollectionInfo, FeatureEpisode } from "../src/adapters/types.ts";
import { seasonCoverageConflict, type SeasonEpisode } from "../src/season-coverage.ts";
import fixtures from "./fixtures/season-coverage/headline-and-alias-seasons.json" with { type: "json" };

/**
 * TMDB's zh-CN season lists ([title, airDate, runtime]) and Youku's own ([title, durationSeconds,
 * airDate]), fetched on 2026-12-30 for the change requests of #622 and #624.
 */
const UNVERIFIED = "season_finale_unverified";

const catalogEpisodes = (key: keyof typeof fixtures.seasons): SeasonEpisode[] =>
  fixtures.seasons[key].map(([title, airDate, runtimeMinutes], i) => ({
    episode: i + 1,
    title: title as string,
    airDate: airDate as string,
    runtimeMinutes: runtimeMinutes as number,
  }));

/** Youku's collection, its entries edited by `edit` and numbered again from 1. */
function collection(
  id: string,
  edit: (entries: FeatureEpisode[]) => FeatureEpisode[] = (entries) => entries,
  over: Partial<CollectionInfo> = {},
): CollectionInfo {
  const sample = fixtures.collections[`youku:${id}` as keyof typeof fixtures.collections];
  const entries = edit(
    sample.episodes.map(([title, durationSeconds, airDate], i) => ({
      index: i + 1,
      title: title as string,
      durationSeconds: durationSeconds as number,
      airDate: airDate as string,
    })),
  ).map((ep, i) => ({ ...ep, index: i + 1 }));
  return {
    namespace: "youku",
    canonicalId: id,
    title: sample.title,
    aliases: sample.aliases,
    year: sample.year,
    mediaType: "tv",
    featureEpisodeCount: entries.length,
    featureEpisodes: entries,
    ...over,
  };
}

type Season = { season: number; episodeCount: number; airYear: number | null };

function coverage(
  info: CollectionInfo,
  catalog: { id: string; title: string; seasons: Season[]; episodes: SeasonEpisode[] },
  { season = 1, baseline = "tmdb" as SegmentInput["baseline"] } = {},
) {
  return (
    seasonCoverageConflict(
      {
        namespace: "tmdb",
        canonicalId: catalog.id,
        title: catalog.title,
        year: catalog.seasons.find((s) => s.season === 1)!.airYear,
        mediaType: "tv",
        externalIds: {},
        seasons: catalog.seasons,
        seasonEpisodes: { [season]: catalog.episodes },
        reviewedSeasons: [season],
        checkedAt: "2026-12-30T06:01:08.917Z",
      },
      info,
      [
        {
          season,
          episodeStart: 1,
          episodeEnd: null,
          targetEpisodeStart: 1,
          baseline,
          nonLinear: true,
        },
      ],
    )?.code ?? null
  );
}

const shifted = (date: string | null | undefined, days: number) =>
  new Date(Date.parse(date!) + days * 86_400_000).toISOString().slice(0, 10);

describe("《国乐无双》: a broadcast headlined 「沉浸式感受…」 among 纯享版 and 会员版 (#622)", () => {
  const id = "aeee616ef2774bebba4c";
  const headline = "沉浸式感受旋律里的烟火暖意！陈小春哽咽献唱粤语版《父亲》";
  const catalog = {
    id: "tv:322722",
    title: "国乐无双",
    seasons: [
      { season: 0, episodeCount: 33, airYear: 2026 },
      { season: 1, episodeCount: 12, airYear: 2026 },
    ],
    episodes: catalogEpisodes("tv:322722:1"),
  };
  const cover = (edit?: (entries: FeatureEpisode[]) => FeatureEpisode[]) =>
    coverage(collection(id, edit), catalog);
  /** The collection with the entry titled `title` changed. */
  const changed = (title: string, change: Partial<FeatureEpisode>) =>
    cover((entries) => entries.map((ep) => (ep.title === title ? { ...ep, ...change } : ep)));

  test("Youku's collection reaches 收官之夜", () => {
    const info = collection(id);
    expect(info.featureEpisodes).toHaveLength(41);
    expect(info.featureEpisodes[31]).toMatchObject({ title: headline, airDate: "2026-08-08" });
    expect(coverage(info, catalog)).toBeNull();
    expect(coverage(info, catalog, { baseline: "douban" })).toBeNull();
  });

  test("only 会员版 or 纯享版, whatever their length, does not", () => {
    for (const label of ["会员版：", "纯享版："]) {
      expect(cover((entries) => entries.filter((ep) => ep.title!.startsWith(label)))).toBe(
        UNVERIFIED,
      );
      expect(
        cover((entries) =>
          entries.map((ep) =>
            /^[^：]{2}版[：\d]/u.test(ep.title!) ? ep : { ...ep, title: `${label}${ep.title}` },
          ),
        ),
      ).toBe(UNVERIFIED);
    }
  });

  test("a missing finale, broadcast or headlined broadcast does not", () => {
    for (const date of ["2026-08-15", "2026-06-13", "2026-08-08"])
      expect(
        cover((entries) =>
          entries.filter((ep) => ep.airDate !== date || ep.title!.startsWith("纯享版")),
        ),
      ).toBe(UNVERIFIED);
  });

  test("the headline alone proves nothing: its length, date and place must hold", () => {
    expect(changed(headline, { durationSeconds: 1960 })).toBe(UNVERIFIED);
    expect(changed(headline, { durationSeconds: undefined })).toBe(UNVERIFIED);
    expect(changed(headline, { airDate: "2026-08-11" })).toBe(UNVERIFIED);
    // A plain entry of another length the same day is the broadcast, and it is cut short.
    expect(
      cover((entries) =>
        entries.flatMap((ep) =>
          ep.title === headline
            ? [ep, { ...ep, title: "陈小春哽咽献唱《父亲》", durationSeconds: 1200 }]
            : [ep],
        ),
      ),
    ).toBe(UNVERIFIED);
    // Never the finale, nor a series of them.
    const finale = "经典金曲开启奇妙音乐旅程！周深《没关系》解锁全新舞台演绎";
    expect(changed(finale, { title: `沉浸式感受音乐旅程！周深《没关系》` })).toBe(UNVERIFIED);
    expect(
      changed("当金曲遇上新生，宋亚轩爆改神曲《伤不起》颠覆感十足", {
        title: "沉浸式感受金曲新生，宋亚轩爆改神曲《伤不起》",
      }),
    ).toBe(UNVERIFIED);
  });

  test("a label of an extra opening with 沉浸 is still one", () => {
    for (const title of [
      "沉浸版：陈小春哽咽献唱粤语版《父亲》",
      "沉浸式舞台版！陈小春哽咽献唱《父亲》",
      "沉浸式感受舞台：陈小春献唱《父亲》",
      "沉浸式陪看本期节目，陈小春哽咽献唱《父亲》",
      "沉浸式感受旋律里的暖意！《父亲》纯享",
      "沉浸式感受旋律里的烟火暖意",
    ])
      expect(changed(headline, { title }), title).toBe(UNVERIFIED);
    expect(changed(headline, { longTitle: "第11期加更" })).toBe(UNVERIFIED);
  });

  test("another season or show, aired on other days, does not", () => {
    for (const days of [-364, 14])
      expect(
        cover((entries) => entries.map((ep) => ({ ...ep, airDate: shifted(ep.airDate, days) }))),
      ).toBe(UNVERIFIED);
  });
});

describe("《恰恰特快车》: a season named only by the aliases (#624)", () => {
  const id = "6b4b6e15225611efbfbd";
  const catalog = {
    id: "tv:20407",
    title: "恰恰特快车",
    seasons: [
      { season: 0, episodeCount: 10, airYear: 2010 },
      { season: 1, episodeCount: 52, airYear: 2008 },
      { season: 2, episodeCount: 26, airYear: 2010 },
      { season: 3, episodeCount: 14, airYear: 2011 },
      { season: 4, episodeCount: 26, airYear: 2013 },
      { season: 5, episodeCount: 10, airYear: 2015 },
      { season: 6, episodeCount: 46, airYear: 2021 },
    ],
    episodes: catalogEpisodes("tv:20407:1"),
  };
  const { aliases } = fixtures.collections[`youku:${id}`];
  const cover = (
    over: Partial<CollectionInfo> = {},
    edit?: (entries: FeatureEpisode[]) => FeatureEpisode[],
  ) => {
    const info = collection(id, edit, over);
    const codes = (["douban", "tmdb"] as const).map((baseline) =>
      coverage(info, catalog, { baseline }),
    );
    expect(codes[0]).toBe(codes[1]);
    return codes[0];
  };

  test("Youku's collection reaches Training Time Harrison, counted on Douban or TMDB", () => {
    expect(aliases).toEqual([
      "恰恰特快车 第一季",
      "Chuggington Series 1",
      "恰恰特快车 第一部",
      "Chuggington",
      "火车宝宝",
    ]);
    expect(cover()).toBeNull();
  });

  test("no alias naming the season under the collection's own title does not", () => {
    for (const names of [
      [],
      ["Chuggington", "火车宝宝"],
      ["Chuggington Series 1", "恰恰特快车 第一部"],
      ["托马斯和他的朋友们 第一季"],
    ])
      expect(cover({ aliases: names }), names.join()).toBe(UNVERIFIED);
  });

  test("a title or alias naming another season, several, or part of one does not", () => {
    for (const other of [
      "恰恰特快车 第二季",
      "Chuggington Series 2",
      "恰恰特快车 第二部",
      "Chuggington Season 2",
      "Chuggington 2nd Season",
      "Chuggington S02",
      "恰恰特快车2",
      "恰恰特快车Ⅱ",
      "恰恰特快车 第1-2季",
      "恰恰特快车 第一季第二季",
      "Chuggington Season 1-2",
      "Chuggington Seasons 1 & 2",
      "Chuggington Season 1 & 2",
      "Chuggington Series Two",
      "恰恰特快车 第一季 上",
      "恰恰特快车 第一季 上半部",
      "恰恰特快车 第一部分",
      "恰恰特快车 精编版",
    ]) {
      expect(cover({ aliases: [...aliases, other] }), other).toBe(UNVERIFIED);
      expect(cover({ title: other }), other).toBe(UNVERIFIED);
    }
    expect(cover({ title: "恰恰特快车 第一季", aliases: ["恰恰特快车 第二季"] })).toBe(UNVERIFIED);
  });

  test("words of the title itself that look like season marks do not block it", () => {
    for (const title of ["四季小火车", "掌上小火车", "Four Seasons Express", "恰恰特快车上"]) {
      const own = [`${title} 第一季`];
      const named = { ...catalog, title };
      for (const over of [
        { title, aliases: own },
        { title: own[0]!, aliases: [] },
      ])
        expect(
          coverage(collection(id, undefined, over), named, { baseline: "tmdb" }),
          over.title,
        ).toBeNull();
    }
    for (const other of ["恰恰特快车 全三季", "恰恰特快车 最终季", "恰恰特快车 一至三季"])
      expect(cover({ aliases: [...aliases, other] }), other).toBe(UNVERIFIED);
  });

  test("a list the platform did not give whole does not", () => {
    expect(cover({ featureEpisodeCount: null })).toBe(UNVERIFIED);
    expect(cover({ featureEpisodeCount: 60 })).toBe(UNVERIFIED);
  });

  test("a collection of another year does not", () => {
    expect(cover({ year: 2010 })).toBe(UNVERIFIED);
  });

  test("fewer or more entries, a trailer among them, or other lengths do not", () => {
    expect(cover({}, (entries) => entries.slice(0, 51))).toBe(UNVERIFIED);
    expect(cover({}, (entries) => [...entries, { ...entries[0]!, title: "可可的新朋友" }])).toBe(
      UNVERIFIED,
    );
    expect(
      cover({}, (entries) => [...entries.slice(0, 51), { ...entries[51]!, title: "第二季预告" }]),
    ).toBe(UNVERIFIED);
    expect(cover({}, (entries) => entries.map((ep) => ({ ...ep, durationSeconds: 2 * 612 })))).toBe(
      UNVERIFIED,
    );
  });

  test("a repeated story, or a 训练室 extra in a story's place, does not", () => {
    const closing = (title: string) =>
      cover({}, (entries) => [...entries.slice(0, 51), { ...entries[51]!, title }]);
    expect(closing("哈里森的训练时间")).toBeNull();
    for (const title of [
      "追不上可可",
      "哈里森的训练室",
      "训练营花絮",
      "训练时间：哈里森",
      "哈里森的训练时间彩蛋",
    ])
      expect(closing(title), title).toBe(UNVERIFIED);
  });

  test("the same collection claimed as another season of the show does not", () => {
    const s2 = catalog.episodes
      .slice(0, 26)
      .map((ep) => ({ ...ep, airDate: shifted(ep.airDate, 600) }));
    for (const baseline of ["douban", "tmdb"] as const)
      for (const edit of [undefined, (entries: FeatureEpisode[]) => entries.slice(0, 26)])
        expect(
          coverage(collection(id, edit), { ...catalog, episodes: s2 }, { season: 2, baseline }),
        ).toBe(UNVERIFIED);
  });
});
