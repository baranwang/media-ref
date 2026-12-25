import { describe, expect, test } from "vite-plus/test";
import type { SegmentInput } from "@media-ref/client";
import { evaluateEvidenceGate, type CatalogEvidence, type CollectionInfo } from "../src/index.ts";
import { seasonCoverageConflict } from "../src/season-coverage.ts";

const UNVERIFIED = "season_finale_unverified";

/** Youku 422d2eefbfbdefbfbd69, all 11 entries, read 2026-12-24. */
const yinlang = [
  ["2019-09-14", 3741.73, "薛之谦变召集人再现“薛氏情歌”，苏有朋实力强悍声线完美惊艳全场"],
  ["2019-09-21", 3494.92, "苏有朋大秀玩转平行时空，与108位合伙人动情演绎《背包》感动众人"],
  ["2019-09-28", 4020.12, "欧阳娜娜惊喜改编《天天想你》，胡彦斌周笔畅挑战热血摇滚"],
  ["2019-10-12", 4072.86, "腾格尔带领音浪团震撼开唱，萧敬腾用音乐表达自己"],
  ["2019-10-19", 4094.59, "沙宝亮震撼摇滚曲风重装上阵，三百人合唱《中国人》"],
  ["2019-10-26", 4230.19, "口技项目传承人完美诠释起床号，新生力量乐华NEXT唯美演绎《FOR YOU》"],
  ["2019-11-02", 4330.92, "汪苏泷挑战全新主题，南征北战体验百人合唱"],
  ["2019-11-09", 4262.72, "胡夏细腻男声献唱《知道不知道》，汪苏泷被迫“相亲”画面感十足"],
  ["2019-11-16", 4406.48, "节奏猩人俘获袁娅维芳心，吉克隽逸遇彝族姑娘激动到语无伦次"],
  ["2019-11-23", 3781.84, "音浪团重组，吴克群惊喜加盟"],
  ["2019-11-30", 4639.36, "李宇春携《新物种》劲爆开场，袁娅维温柔献唱《故乡的云》"],
].map(([airDate, seconds, title], i) => ({
  index: i + 1,
  title: title as string,
  airDate: airDate as string,
  durationSeconds: Math.round(seconds as number),
}));
type Entry = Omit<CollectionInfo["featureEpisodes"][number], "index">;

const collectionOf = (
  entries: readonly Entry[] = yinlang,
  overrides: Partial<CollectionInfo> = {},
): CollectionInfo => ({
  namespace: "youku",
  canonicalId: "422d2eefbfbdefbfbd69",
  title: "音浪合伙人",
  year: 2019,
  mediaType: "tv",
  featureEpisodeCount: entries.length,
  featureEpisodes: entries.map((ep, i) => ({ ...ep, index: i + 1 })),
  ...overrides,
});

/** TMDB tv:106675 S1 lists 「第一期 2019-9-14」 alone. */
const listed = { episode: 1, title: "第一期 2019-9-14", airDate: "2019-09-14" };
const catalogOf = (overrides: Partial<CatalogEvidence> = {}): CatalogEvidence => ({
  namespace: "tmdb",
  canonicalId: "tv:106675",
  mediaType: "tv",
  title: "音浪合伙人",
  originalTitle: "音浪合伙人",
  aliases: [],
  year: 2019,
  seasons: [{ season: 1, airYear: 2019, episodeCount: 1 }],
  seasonEpisodes: { 1: [listed] },
  checkedAt: "2026-12-24T13:06:44Z",
  externalIds: { tmdb: "tv:106675" },
  reviewedSeasons: [1],
  finaleReviewedSeasons: [1],
  ...overrides,
});
const wholeSeason = {
  season: 1,
  episodeStart: 1,
  episodeEnd: null,
  targetEpisodeStart: 1,
  baseline: "tmdb" as const,
  nonLinear: true,
};
const check = (
  collection: CollectionInfo = collectionOf(),
  catalog: CatalogEvidence = catalogOf(),
  segments: readonly SegmentInput[] = [wholeSeason],
) => seasonCoverageConflict(catalog, collection, segments)?.code ?? null;
const changed = (change: (ep: (typeof yinlang)[number], i: number) => Partial<Entry>) =>
  collectionOf(yinlang.map((ep, i) => ({ ...ep, ...change(ep, i) })));

describe("a catalog season listing only its first broadcast (#555)", () => {
  test("音浪合伙人: the finale the review verified holds for the 11 broadcasts", () => {
    expect(check()).toBeNull();
  });

  test("without the review's verification the gate still reports the finale", () => {
    const unreviewed = catalogOf({ finaleReviewedSeasons: undefined });
    expect(check(collectionOf(), unreviewed)).toBe(UNVERIFIED);
    const gate = evaluateEvidenceGate({
      catalog: unreviewed,
      collection: collectionOf(),
      segments: [{ ...wholeSeason, needsReview: false }],
    });
    expect(gate.decision).toBe("needs_review");
    expect(gate.conflicts.map((c) => c.code)).toEqual([UNVERIFIED]);
  });

  test("a finite range, a later start or position, another baseline or a second segment is refused", () => {
    for (const change of [
      { episodeEnd: 1 },
      { episodeEnd: 11 },
      { targetEpisodeStart: 2 },
      { baseline: "douban" as const },
    ])
      expect(check(collectionOf(), catalogOf(), [{ ...wholeSeason, ...change }])).toBe(UNVERIFIED);
    const special = { ...wholeSeason, season: 0, episodeEnd: 1, nonLinear: false };
    expect(check(collectionOf(), catalogOf(), [wholeSeason, special])).toBe(UNVERIFIED);
  });

  test("a linear mapping onto the 1-episode season still conflicts at the gate", () => {
    const { decision } = evaluateEvidenceGate({
      catalog: catalogOf(),
      collection: collectionOf(),
      segments: [{ ...wholeSeason, nonLinear: false, needsReview: false }],
    });
    expect(decision).toBe("needs_review");
  });

  test("a season listing two or more episodes, or listed otherwise than counted, is no stub", () => {
    const second = { episode: 2, title: "第二期 2019-9-21", airDate: "2019-09-21" };
    const counted = (episodeCount: number, episodes: (typeof listed)[] | object[]) =>
      catalogOf({
        seasons: [{ season: 1, airYear: 2019, episodeCount }],
        seasonEpisodes: { 1: episodes as (typeof listed)[] },
      });
    expect(check(collectionOf(), counted(2, [listed, second]))).toBe(UNVERIFIED);
    // A trailing placeholder is dropped from the count (#345), but the list is not a lone episode.
    const placeholder = { episode: 2, title: "第 2 集", airDate: null };
    expect(check(collectionOf(), counted(2, [listed, placeholder]))).toBe(UNVERIFIED);
    expect(check(collectionOf(), counted(1, [listed, second]))).toBe(UNVERIFIED);
    expect(check(collectionOf(), counted(1, []))).toBe(UNVERIFIED);
    expect(check(collectionOf(), counted(1, [{ ...listed, airDate: null }]))).toBe(UNVERIFIED);
    expect(check(collectionOf(), counted(1, [{ ...listed, title: "先导片" }]))).toBe(UNVERIFIED);
  });

  test("a season still airing, or finished within the year, is refused", () => {
    const checkedAt = (at: string) => catalogOf({ checkedAt: at });
    expect(check(collectionOf(), checkedAt("2019-12-04T00:00:00Z"))).toBe(UNVERIFIED);
    // The first broadcast is a year old, the collection's last not yet.
    expect(check(collectionOf(), checkedAt("2020-10-01T00:00:00Z"))).toBe(UNVERIFIED);
    expect(check(collectionOf(), checkedAt("2020-12-01T00:00:00Z"))).toBeNull();
  });

  test("a real single special, whole or cut into parts, is refused", () => {
    expect(check(collectionOf(yinlang.slice(0, 1)))).toBe(UNVERIFIED);
    expect(check(collectionOf(yinlang.slice(0, 5)))).toBe(UNVERIFIED);
    // A film-length episode put up as eleven daily parts of ten minutes.
    const film = catalogOf({ seasonEpisodes: { 1: [{ ...listed, runtimeMinutes: 110 }] } });
    const daily = (_: unknown, i: number) => ({ airDate: `2019-09-${14 + i}` });
    expect(
      check(
        changed((ep, i) => ({ ...daily(ep, i), durationSeconds: 600 })),
        film,
      ),
    ).toBe(UNVERIFIED);
    // Parts of 25 minutes run past the shortest broadcast, but not as long as that episode.
    expect(
      check(
        changed((ep, i) => ({ ...daily(ep, i), durationSeconds: 1500 })),
        film,
      ),
    ).toBe(UNVERIFIED);
    expect(check(changed((ep, i) => ({ ...daily(ep, i), durationSeconds: null })))).toBe(
      UNVERIFIED,
    );
  });

  test("a collection opening on another day, missing its opening or dated by upload is refused", () => {
    expect(check(collectionOf(yinlang.slice(1)))).toBe(UNVERIFIED);
    expect(check(changed(() => ({ airDate: "2019-09-14" })))).toBe(UNVERIFIED);
    expect(check(changed((_, i) => (i === 4 ? { airDate: null } : {})))).toBe(UNVERIFIED);
    expect(check(changed((_, i) => (i === 4 ? { airDate: "2019-10-12" } : {})))).toBe(UNVERIFIED);
    expect(check(changed((_, i) => (i === 0 ? { airDate: "2019-09-13" } : {})))).toBeNull();
    expect(check(changed((_, i) => (i === 0 ? { airDate: "2019-09-12" } : {})))).toBe(UNVERIFIED);
  });

  test("missing broadcasts are refused: a wide gap, a second gap, a skipped number", () => {
    const without = (...drop: number[]) =>
      collectionOf(yinlang.filter((ep) => !drop.includes(ep.index)));
    // 2019-09-28 → 2019-10-12 is the show's own skipped week; one more gap means a lost broadcast.
    expect(check(without(8))).toBe(UNVERIFIED);
    expect(check(without(4))).toBe(UNVERIFIED);
    const numbered = (numbers: (i: number) => number) =>
      changed((ep, i) => ({ title: `第${numbers(i)}集：${ep.title}` }));
    expect(check(numbered((i) => i + 1))).toBeNull();
    expect(check(numbered((i) => (i < 5 ? i + 1 : i + 2)))).toBe(UNVERIFIED);
    // Dated labels (第20190914期) number nothing.
    const dated = changed((ep) => ({
      title: `第${ep.airDate.replaceAll("-", "")}期：${ep.title}`,
    }));
    expect(check(dated)).toBeNull();
    // A list read only in part.
    expect(check(collectionOf(yinlang, { featureEpisodeCount: null }))).toBe(UNVERIFIED);
  });

  test("extras, clips and extra cuts are refused", () => {
    for (const title of ["花絮：后台", "第5期纯享版", "加更：合伙人日记", "看点：腾格尔开唱"])
      expect(check(changed((_, i) => (i === 4 ? { title } : {})))).toBe(UNVERIFIED);
    for (const title of ["音浪合伙人 纯享版", "音浪合伙人 花絮", "音浪合伙人 精编版"])
      expect(check(collectionOf(yinlang, { title }))).toBe(UNVERIFIED);
  });

  test("a title naming another season or part of one is refused", () => {
    for (const title of [
      "音浪合伙人 第二季",
      "音浪合伙人2",
      "音浪合伙人 上半季",
      "音浪合伙人（上）",
      "音浪合伙人 Part 1",
    ])
      expect(check(collectionOf(yinlang, { title }))).toBe(UNVERIFIED);
    expect(check(collectionOf(yinlang, { title: "音浪合伙人 第一季" }))).toBeNull();
  });

  test("beside another regular season, the collection's title must name this one", () => {
    const twoSeasons = catalogOf({
      seasons: [
        { season: 0, airYear: 2019, episodeCount: 3 },
        { season: 1, airYear: 2019, episodeCount: 1 },
        { season: 2, airYear: 2020, episodeCount: 10 },
      ],
    });
    expect(check(collectionOf(), twoSeasons)).toBe(UNVERIFIED);
    expect(check(collectionOf(yinlang, { title: "音浪合伙人 第一季" }), twoSeasons)).toBeNull();
  });
});

describe("a lone catalog episode is no finale of a longer collection (#557)", () => {
  const unreviewed = (overrides: Partial<CatalogEvidence> = {}) =>
    catalogOf({ finaleReviewedSeasons: undefined, ...overrides });
  const titled = (titles: readonly string[]) =>
    collectionOf(titles.map((title, i) => ({ ...yinlang[i]!, title })));
  /** The catalog names its one episode as the platform does: by installment, or by its story. */
  const story = "薛之谦变召集人再现薛氏情歌";
  const named = (title: string, overrides: Partial<CatalogEvidence> = {}) =>
    unreviewed({ seasonEpisodes: { 1: [{ ...listed, title }] }, ...overrides });

  test("matching 第1期 or its story does not reach the finale of several broadcasts", () => {
    const installments = titled(yinlang.map((ep, i) => `第${i + 1}期：${ep.title}`));
    for (const title of ["第1期", "第1集"])
      expect(check(installments, named(title))).toBe(UNVERIFIED);
    expect(check(titled(["第1期：开场", "第2期：再会"]), named("第1期"))).toBe(UNVERIFIED);
    expect(check(titled([story, "苏有朋大秀玩转平行时空", "胡彦斌挑战摇滚"]), named(story))).toBe(
      UNVERIFIED,
    );
    // Split installments, and halves named without one, are still several broadcasts.
    expect(
      check(titled(["第1期上：甲", "第1期下：乙", "第2期上：丙", "第2期下：丁"]), named("第1期")),
    ).toBe(UNVERIFIED);
    expect(check(titled([`上：${story}`, "下：散场", "上：再会", "下：告别"]), named(story))).toBe(
      UNVERIFIED,
    );
  });

  test("a part named without its installment completes only one lacking that part", () => {
    for (const titles of [
      [`第1期：${story}`, "下：再会"],
      [`第1期上：${story}`, "第1期下：散场", "下：再会"],
      [`第1期上：${story}`, "下：散场", "上：再会", "下：告别"],
    ])
      expect(check(titled(titles), named(story))).toBe(UNVERIFIED);
  });

  test("a season still airing, or a placeholder after its one broadcast, is no exception", () => {
    const three = titled(["第1期：开场", "第2期：再会", "第3期：告别"]);
    expect(check(three, named("第1期", { checkedAt: "2019-09-30T00:00:00Z" }))).toBe(UNVERIFIED);
    const placeholder = { episode: 2, title: "第 2 集", airDate: null };
    const trailing = unreviewed({
      seasons: [{ season: 1, airYear: 2019, episodeCount: 2 }],
      seasonEpisodes: { 1: [{ ...listed, title: "第1期" }, placeholder] },
    });
    expect(check(three, trailing)).toBe(UNVERIFIED);
  });

  test("the finale the review verified still holds for a stub whose entries match 第1期", () => {
    const installments = titled(yinlang.map((ep, i) => `第${i + 1}期：${ep.title}`));
    expect(check(installments, named("第1期", { finaleReviewedSeasons: [1] }))).toBeNull();
  });

  test("a real single special holds: alone, in halves or parts, beside extras", () => {
    for (const titles of [
      ["第1期：开场"],
      ["第1期上：开场", "第1期下：散场"],
      ["第1期(一)：开场", "第1期(二)：中场", "第1期(三)：散场"],
      ["第1期：开场", "加更：后台", "花絮：彩排", "预告：开场"],
    ])
      expect(check(titled(titles), named("第1期"))).toBeNull();
    expect(check(titled([story]), named(story))).toBeNull();
    expect(check(titled([`上：${story}`, `下：${story}`]), named(story))).toBeNull();
    expect(check(titled([`第1期上：${story}`, `下：${story}`]), named(story))).toBeNull();
  });

  test("a mapping onto that one episode alone claims no more than it", () => {
    const installments = titled(["第1期：开场", "第2期：再会", "第3期：告别"]);
    const first = [{ ...wholeSeason, episodeEnd: 1 }];
    expect(check(installments, named("第1期"), first)).toBeNull();
  });
});
