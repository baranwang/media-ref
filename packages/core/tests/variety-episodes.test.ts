import { describe, expect, test } from "vite-plus/test";
import {
  episodeHalf,
  hasVarietyExtraMarker,
  isBroadcastLabel,
  selectBroadcastEpisodes,
} from "../src/adapters/variety.ts";
import labels from "./fixtures/variety/episode-labels.json" with { type: "json" };

// Real episode lists (title, long title) as our adapters fetched them before filtering, 2026-11-26.
const lists = labels as unknown as Record<string, Array<[string | null, string | null]>>;
const episodes = (key: string) =>
  lists[key]!.map(([title, longTitle], i) => ({
    index: i + 1,
    ...(title ? { title } : {}),
    ...(longTitle ? { longTitle } : {}),
  }));

describe("selectBroadcastEpisodes on real variety collections", () => {
  test.each([
    ["mgtv:739911 乘风2025", 69, 24],
    ["mgtv:696137 再见爱人 第四季", 72, 26],
    ["tencent:mzc00200vyot3cs 喜人奇妙夜", 22, 22],
    ["iqiyi:2657274641350501 新说唱2025", 48, 33],
    ["bilibili:ss34053 说唱新世代", 35, 18],
    ["youku:bdfffb5af8834cdaa975 这！就是街舞 第六季", 26, 26],
  ])("%s: %i listed, %i broadcast parts", (key, listed, kept) => {
    const all = episodes(key);
    expect(all).toHaveLength(listed);
    const broadcast = selectBroadcastEpisodes(all);
    expect(broadcast).toHaveLength(kept);
    expect(broadcast.map((e) => e.index)).toEqual(broadcast.map((_, i) => i + 1));
    for (const ep of broadcast) {
      expect(`${ep.title ?? ""} ${ep.longTitle ?? ""}`).toMatch(/第\s*\d+\s*期/);
      expect(`${ep.title ?? ""} ${ep.longTitle ?? ""}`).not.toMatch(
        /纯享|加更|加长|福利|沉浸|训练/,
      );
    }
  });

  test("the first broadcast parts come first, in order", () => {
    const titles = selectBroadcastEpisodes(episodes("mgtv:696137 再见爱人 第四季")).map(
      (e) => e.longTitle?.split("：")[0],
    );
    expect(titles.slice(0, 4)).toEqual(["第1期上", "第1期下", "第2期上", "第2期下"]);
  });

  test("a drama is left untouched", () => {
    const all = episodes("tencent:mzc00200whsp9r6 繁花");
    expect(selectBroadcastEpisodes(all)).toEqual(all);
  });

  test("broadcast label shapes", () => {
    for (const ok of [
      "第1期",
      "第1期上",
      "第1期 下：x",
      "第1期（上）",
      "第12期上(一) 决赛",
      "第3期：x",
    ]) {
      expect(isBroadcastLabel(ok), ok).toBe(true);
    }
    for (const no of [
      "第1期纯享",
      "第5期陪看：x",
      "第2期加长版（上）",
      "第3期福利版",
      "加更版：x",
      "12",
    ]) {
      expect(isBroadcastLabel(no), no).toBe(false);
    }
  });
});

// #305: documentaries and dramas splitting each episode into halves, as Mango TV, Tencent and Youku
// label them.
describe("episodeHalf", () => {
  test.each([
    ["第1集：危机重重（上）", "上", "危机重重"],
    ["第12集：天风海雨（下）", "下", "天风海雨"],
    ["危机重重 上", "上", "危机重重"],
    ["天风海雨 下", "下", "天风海雨"],
    ["第3集(中)", "中", ""],
    ["第3集 下", "下", ""],
  ])("%s is the %s half of %s", (title, half, stem) => {
    expect(episodeHalf({ index: 1, title })).toEqual({ half, stem });
  });

  test.each([
    "第1集：危机重重",
    "天上人间",
    "危机重重上",
    "第1期上",
    "01案：夜半酒店Ⅰ（上）",
    "加更：第1集：危机重重（上）",
    "预告：危机重重（上）",
  ])("%s is no half of a split episode", (title) => {
    expect(episodeHalf({ index: 1, title })).toBeNull();
  });
});

// #385: TMDB closes 爸爸去哪儿 S6 with 「特别版上」「特别版下」, which Mango TV drops from 一起出发吧 as
// extras; both sides must read them as extras.
describe("hasVarietyExtraMarker", () => {
  test.each([
    "特别版上",
    "特别版下",
    "特别版（上）",
    "特别版",
    "特别篇下",
    "先导片",
    "第3期 特别版",
  ])("%s is an extra", (label) => {
    expect(hasVarietyExtraMarker(label)).toBe(true);
  });

  test.each(["第9集下", "特别篇中国行", "特别版的爱", "第1期上"])("%s is no extra", (label) => {
    expect(hasVarietyExtraMarker(label)).toBe(false);
  });

  test("Mango TV drops 先导片 and 特别版 from 一起出发吧's broadcasts", () => {
    const labels = [
      "先导片",
      ...Array.from({ length: 8 }, (_, i) => `第${i + 1}期`),
      "第9期（上）",
      "第9期（下）",
      "特别版（上）",
      "特别版（下）",
    ];
    const broadcast = selectBroadcastEpisodes(labels.map((title, i) => ({ index: i + 1, title })));
    expect(broadcast.map((ep) => ep.title)).toEqual(labels.slice(1, 11));
  });
});

// #392: TMDB numbers 我是特优声's 大会员 add-ons and 伦敦合伙人's 超长营业 / 合伙人日记 with the broadcasts.
describe("hasVarietyExtraMarker on add-ons TMDB lists beside the broadcasts (#392)", () => {
  test.each([
    "第10期大会员衍生未公开特辑",
    "第1期大会员《下一个是谁》 大型配音圈团建现场",
    "第3期大会员衍生《为你读书》 胖雪人朗读格林童话之《出外磨练胆识的人》",
    "第2期会员加更",
    "超长营业：合伙人营业前准备",
    "合伙人日记：街头热聊推销情况",
  ])("%s is an extra", (label) => {
    expect(hasVarietyExtraMarker(label)).toBe(true);
  });

  test.each([
    // TMDB's own title for the finale, run together with an add-on's name after its half.
    "第10期（下） 总决赛收官会员大会员衍生未公开特辑 选手收到“最终回剧本”",
    "第8期（上） 姜sir被迫营业跳舞了",
    "第5期：合伙人整装待发营业啦",
    "第11期：合伙人三线运行忙不停",
    "第12期上 会员抢先看",
    "第1期",
    "开业大吉：第一天营业",
    "营业日",
  ])("%s is no extra", (label) => {
    expect(hasVarietyExtraMarker(label)).toBe(false);
  });
});
