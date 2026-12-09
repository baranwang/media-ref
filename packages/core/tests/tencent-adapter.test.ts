import { describe, expect, test } from "vite-plus/test";
import {
  createDefaultAdapterRegistry,
  createFakeOutboundClient,
  createLiveOutboundClient,
  getExplorationTargetNamespaces,
  InvalidNativeIdError,
  isTier2Adapter,
  isTier3Adapter,
  parseTencentInput,
  tencentAdapter,
  type ExternalHttpResponse,
} from "../src/index.ts";
import { createAdapterRegistry } from "../src/adapters/index.ts";
import { collectionCredits } from "../src/adapters/types.ts";
import { runQueryTool, type ToolContext } from "../src/exploration-tools.ts";
import introYelinglong from "./fixtures/tencent/intro-yelinglong.json" with { type: "json" };
import mbSearchFanhua from "./fixtures/tencent/mbsearch-fanhua.json" with { type: "json" };

const TENCENT_PAGE_DATA_URL =
  "https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData?video_appid=3000010&vplatform=2";

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function makeIntroPayload(itemParams: Record<string, unknown>) {
  return {
    ret: 0,
    msg: "",
    data: {
      module_list_datas: [
        {
          module_datas: [
            {
              item_data_lists: {
                item_datas: [{ item_params: itemParams }],
              },
            },
          ],
        },
      ],
    },
  };
}

function makeEpisodePagePayload(
  items: Array<Record<string, unknown>>,
  tabs?: Array<Record<string, unknown>> | string,
) {
  return {
    ret: 0,
    msg: "",
    data: {
      module_list_datas: [
        {
          module_datas: [
            {
              module_params:
                tabs === undefined
                  ? {}
                  : { tabs: typeof tabs === "string" ? tabs : JSON.stringify(tabs) },
              item_data_lists: {
                item_datas: items.map((item_params) => ({ item_params })),
              },
            },
          ],
        },
      ],
    },
  };
}

describe("Tencent Video Tier 1 & Tier 2 adapter (#13)", () => {
  test("parses and canonicalizes bare cid and all standard Tencent Video collection URLs without network calls", async () => {
    const outbound = createFakeOutboundClient();

    const validInputs = [
      "mzc00200mp8vo9b",
      "  mzc00200mp8vo9b  ",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b.html",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b.html?ptag=10523#comments",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b/u0045abc123.html",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b/u0045abc123.html?ptag=2_7.8",
      "https://v.qq.com/detail/m/mzc00200mp8vo9b.html",
      "https://v.qq.com/detail/x/mzc00200mp8vo9b.html?from=bangumi",
      "https://m.v.qq.com/x/m/play?cid=mzc00200mp8vo9b",
      "https://m.v.qq.com/x/m/play?vid=u0045abc123&cid=mzc00200mp8vo9b&ptag=1",
      "https://m.v.qq.com/play.html?cid=mzc00200mp8vo9b&vid=u0045abc123",
      "https://m.v.qq.com/cover/m/mzc00200mp8vo9b.html",
      "https://m.v.qq.com/cover/m/mzc00200mp8vo9b/u0045abc123.html",
      "https://m.v.qq.com/cover/mzc00200mp8vo9b.html",
      "https://m.v.qq.com/x/cover/mzc00200mp8vo9b/u0045abc123.html",
      "http://v.qq.com/x/cover/mzc00200mp8vo9b.html",
    ];

    for (const raw of validInputs) {
      expect(parseTencentInput(raw)).toEqual({
        kind: "cover",
        id: "mzc00200mp8vo9b",
        canonicalId: "mzc00200mp8vo9b",
      });
      expect(await tencentAdapter.canonicalize(raw, outbound)).toBe("mzc00200mp8vo9b");
    }

    // Numeric-starting 15-char cid also supported
    expect(
      await tencentAdapter.canonicalize("https://v.qq.com/detail/5/53q0eh78q97e4d1.html", outbound),
    ).toBe("53q0eh78q97e4d1");

    expect(outbound.httpRequests).toHaveLength(0);
  });

  test("rejects video-only x/page URLs, non-Tencent URLs, and malformed IDs with InvalidNativeIdError", async () => {
    const outbound = createFakeOutboundClient();

    const invalidInputs = [
      "",
      "   ",
      "mzc00200", // too short
      "mzc00200mp8vo9bx", // 16 chars (too long)
      "MZC00200MP8VO9B", // uppercase not canonical
      "mzc00200_mp8vo9", // non-alphanumeric
      "ss34430",
      "https://v.qq.com/x/page/u0045abc123.html",
      "https://v.qq.com/x/page/u0045abc123.html?cid=mzc00200mp8vo9b",
      "https://m.v.qq.com/x/m/play?vid=u0045abc123",
      "https://m.v.qq.com/x/m/play?cid=short",
      "https://v.qq.com/x/cover/mzc00200mp8vo9b/u0045abc123/extra.html",
      "https://v.qq.com/detail/ab/mzc00200mp8vo9b.html",
      "https://evil.v.qq.com/x/cover/mzc00200mp8vo9b.html",
      "https://v.qq.com.evil.com/x/cover/mzc00200mp8vo9b.html",
      "https://www.bilibili.com/bangumi/play/ss34430",
      "ftp://v.qq.com/x/cover/mzc00200mp8vo9b.html",
      "not-a-valid-id",
    ];

    for (const raw of invalidInputs) {
      expect(tencentAdapter.parseInput(raw)).toBeNull();
      await expect(tencentAdapter.canonicalize(raw, outbound)).rejects.toBeInstanceOf(
        InvalidNativeIdError,
      );
    }

    expect(outbound.httpRequests).toHaveLength(0);
  });

  test("registers tencentAdapter at Tier 3 in the default adapter registry", () => {
    const registry = createDefaultAdapterRegistry();
    const tencent = registry.get("tencent");
    expect(tencent).toBeDefined();
    expect(tencent?.tier).toBe(3);
    expect(tencent && isTier2Adapter(tencent)).toBe(true);
    expect(tencent && isTier3Adapter(tencent)).toBe(true);
    expect(registry.listByMinTier(3).map((a) => a.namespace)).toContain("tencent");
    expect(getExplorationTargetNamespaces(registry, "platform")).toContain("tencent");
  });

  test("fetches TV collection metadata and strictly excludes trailers and bonus 彩蛋 clips from feature episodes", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("tencent");
        expect(request.method).toBe("POST");
        expect(request.url).toBe(TENCENT_PAGE_DATA_URL);

        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; cid?: string };
        };
        expect(body.page_params?.cid).toBe("mzc002007knmh3g");

        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({
              title: "三体",
              year: "2023",
              type: "2",
              type_name: "电视剧",
              episode_all: "30",
              main_genres: "科幻 悬疑",
              area_name: "中国大陆",
            }),
          );
        }

        if (body.page_params?.page_id === "vsite_episode_list") {
          const items: Array<Record<string, unknown>> = [];
          for (let i = 1; i <= 30; i += 1) {
            const padded = String(i).padStart(2, "0");
            items.push({
              vid: `v0045ep${padded}`,
              cid: "mzc002007knmh3g",
              title: String(i),
              c_title_output: padded,
              play_title: `三体 第${padded}集`,
              is_trailer: "0",
              duration: "2700",
              publish_date: "2023-01-15",
            });
          }
          // Bonus 彩蛋 clips carry is_trailer === "0" on Tencent Video and MUST be excluded!
          for (let j = 1; j <= 10; j += 1) {
            items.push({
              vid: `b0045egg${j}`,
              cid: "mzc002007knmh3g",
              title: `彩蛋${j}`,
              c_title_output: `彩蛋${j}`,
              play_title: `三体 彩蛋${j}`,
              is_trailer: "0",
              duration: "180",
            });
          }
          // Trailers carry is_trailer === "1" even when title looks numeric
          items.push({
            vid: "t0045tr31",
            cid: "mzc002007knmh3g",
            title: "31",
            c_title_output: "31",
            play_title: "三体 第31集预告",
            is_trailer: "1",
            duration: "60",
          });
          return jsonResponse(request.url, makeEpisodePagePayload(items));
        }

        throw new Error(`Unexpected page_id: ${body.page_params?.page_id}`);
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc002007knmh3g", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") {
      return;
    }

    expect(result.info.namespace).toBe("tencent");
    expect(result.info.canonicalId).toBe("mzc002007knmh3g");
    expect(result.info.title).toBe("三体");
    expect(result.info.year).toBe(2023);
    expect(result.info.mediaType).toBe("tv");
    expect(result.info.featureEpisodeCount).toBe(30);
    expect(result.info.featureEpisodes).toHaveLength(30);
    expect(result.info.featureEpisodes[0]).toEqual({
      index: 1,
      nativeEpisodeId: "v0045ep01",
      title: "01",
      longTitle: "三体 第01集",
      durationSeconds: 2700,
      airDate: "2023-01-15",
    });
    expect(result.info.featureEpisodes[29]?.index).toBe(30);
    expect(result.info.featureEpisodes[29]?.nativeEpisodeId).toBe("v0045ep30");
    expect(result.info.externalIds).toBeUndefined();
    expect(outbound.httpRequests).toHaveLength(2);
  });

  test("maps Tencent movie and TV category labels/codes accurately (电影 -> movie; 电视剧/动漫/综艺/纪录片 -> tv)", async () => {
    const cases: Array<{
      cid: string;
      intro: Record<string, unknown>;
      episodes: Array<Record<string, unknown>>;
      expectedType: "movie" | "tv";
      expectedYear: number;
      expectedCount: number;
    }> = [
      {
        cid: "mzc00200movie01",
        intro: { title: "流浪地球2", cover_year: "2023", type: "电影", episode_all: "1" },
        episodes: [
          {
            vid: "m0045main01",
            title: "正片",
            c_title_output: "正片",
            play_title: "流浪地球2",
            is_trailer: "0",
            duration: "10380",
          },
          {
            vid: "m0045tr0001",
            title: "终极预告",
            is_trailer: "1",
            duration: "120",
          },
          {
            vid: "m0045egg001",
            title: "彩蛋1",
            is_trailer: "0",
            duration: "90",
          },
        ],
        expectedType: "movie",
        expectedYear: 2023,
        expectedCount: 1,
      },
      {
        cid: "mzc00200movie02",
        intro: { title: "搏击俱乐部", show_year: "1999", type: "1" },
        episodes: [{ vid: "m0045fc0001", title: "搏击俱乐部", is_trailer: "0", duration: "8340" }],
        expectedType: "movie",
        expectedYear: 1999,
        expectedCount: 1,
      },
      {
        cid: "mzc00200anime03",
        intro: { title: "斗罗大陆", year: "2018", type: "动漫" },
        episodes: [
          { vid: "a001", title: "1", c_title_output: "01", is_trailer: "0" },
          { vid: "a002", title: "2", c_title_output: "02", is_trailer: "0" },
        ],
        expectedType: "tv",
        expectedYear: 2018,
        expectedCount: 2,
      },
      {
        cid: "mzc00200varie04",
        intro: { title: "脱口秀大会", year: "2022", type: "综艺" },
        episodes: [{ vid: "z001", title: "1", is_trailer: "0" }],
        expectedType: "tv",
        expectedYear: 2022,
        expectedCount: 1,
      },
      {
        cid: "mzc00200docum05",
        intro: { title: "风味人间", year: "2018", type: "纪录片" },
        episodes: [{ vid: "d001", title: "1", is_trailer: "0" }],
        expectedType: "tv",
        expectedYear: 2018,
        expectedCount: 1,
      },
    ];

    const byCid = new Map(cases.map((c) => [c.cid, c]));
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; cid?: string };
        };
        const item = byCid.get(body.page_params?.cid ?? "");
        if (!item) {
          throw new Error(`Unexpected cid: ${body.page_params?.cid}`);
        }
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(request.url, makeIntroPayload(item.intro));
        }
        return jsonResponse(request.url, makeEpisodePagePayload(item.episodes));
      },
    });

    for (const testCase of cases) {
      const result = await tencentAdapter.fetchCollection(testCase.cid, outbound);
      expect(result.status).toBe("found");
      if (result.status === "found") {
        expect(result.info.mediaType).toBe(testCase.expectedType);
        expect(result.info.year).toBe(testCase.expectedYear);
        expect(result.info.featureEpisodeCount).toBe(testCase.expectedCount);
      }
    }
  });

  test("paginates multi-tab episode lists via module_params.tabs[].page_context and deduplicates/filters across pages", async () => {
    const requestedContexts: string[] = [];
    const tabs = [
      { begin: "1", end: "30", selected: true, page_context: "ctx_page_1_30" },
      { begin: "31", end: "60", selected: false, page_context: "ctx_page_31_60" },
      { begin: "61", end: "75", selected: false, page_context: "ctx_page_61_75" },
    ];

    const makeRange = (start: number, end: number) => {
      const list: Array<Record<string, unknown>> = [];
      for (let i = start; i <= end; i += 1) {
        list.push({
          vid: `dl_ep_${String(i).padStart(3, "0")}`,
          cid: "m441e3rjq9kwpsc",
          title: String(i),
          c_title_output: String(i),
          play_title: `斗罗大陆 第${i}集`,
          is_trailer: "0",
          duration: "1200",
        });
      }
      return list;
    };

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; page_context?: string };
        };

        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({
              title: "斗罗大陆",
              year: "2018",
              type: "3",
              episode_all: "75",
            }),
          );
        }

        if (body.page_params?.page_id === "vsite_episode_list") {
          const ctx = body.page_params.page_context ?? "";
          requestedContexts.push(ctx);
          if (ctx === "") {
            return jsonResponse(
              request.url,
              makeEpisodePagePayload(
                [...makeRange(1, 30), { vid: "dl_egg_1", title: "彩蛋1", is_trailer: "0" }],
                tabs,
              ),
            );
          }
          if (ctx === "ctx_page_31_60") {
            return jsonResponse(
              request.url,
              makeEpisodePagePayload(
                [
                  // Deliberately include one duplicate vid from page 1 to verify dedup
                  {
                    vid: "dl_ep_030",
                    title: "30",
                    c_title_output: "30",
                    is_trailer: "0",
                  },
                  ...makeRange(31, 60),
                  { vid: "dl_trailer_61", title: "61", is_trailer: "1" },
                ],
                tabs,
              ),
            );
          }
          if (ctx === "ctx_page_61_75") {
            return jsonResponse(
              request.url,
              makeEpisodePagePayload(
                [
                  ...makeRange(61, 75),
                  { vid: "dl_bonus_final", title: "花絮特辑", is_trailer: "0" },
                ],
                tabs,
              ),
            );
          }
          throw new Error(`Unexpected page_context: ${ctx}`);
        }

        throw new Error(`Unexpected page_id: ${body.page_params?.page_id}`);
      },
    });

    const result = await tencentAdapter.fetchCollection("m441e3rjq9kwpsc", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") {
      return;
    }

    expect(requestedContexts).toEqual(["", "ctx_page_31_60", "ctx_page_61_75"]);
    expect(result.info.featureEpisodeCount).toBe(75);
    expect(result.info.featureEpisodes).toHaveLength(75);
    expect(result.info.featureEpisodes[0]?.index).toBe(1);
    expect(result.info.featureEpisodes[0]?.nativeEpisodeId).toBe("dl_ep_001");
    expect(result.info.featureEpisodes[74]?.index).toBe(75);
    expect(result.info.featureEpisodes[74]?.nativeEpisodeId).toBe("dl_ep_075");
  });

  test("returns not_found on empty module_list_datas and transient_error on network, 5xx, invalid JSON, non-zero RPC ret, or mid-pagination error", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; cid?: string; page_context?: string };
        };
        const cid = body.page_params?.cid ?? "";

        if (cid === "mzc00200zzzzzzz") {
          return jsonResponse(request.url, {
            ret: 0,
            msg: "",
            data: { module_list_datas: [] },
          });
        }
        if (cid === "mzc00200err5030") {
          return { status: 503, headers: {}, body: "Service Unavailable", url: request.url };
        }
        if (cid === "mzc00200errjson") {
          return { status: 200, headers: {}, body: "<html>gateway error</html>", url: request.url };
        }
        if (cid === "mzc00200errrpc1") {
          return jsonResponse(request.url, { ret: 10401, msg: "unknow error." });
        }
        if (cid === "mzc00200timeout") {
          throw new Error("ETIMEDOUT connecting to pbaccess.video.qq.com");
        }
        if (cid === "mzc00200pageerr") {
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "长剧集", year: "2024", type: "2" }),
            );
          }
          if (body.page_params?.page_context === "") {
            return jsonResponse(
              request.url,
              makeEpisodePagePayload(
                [{ vid: "p1", title: "1", is_trailer: "0" }],
                [
                  { begin: "1", end: "30", selected: true, page_context: "ctx1" },
                  { begin: "31", end: "60", selected: false, page_context: "ctx2" },
                ],
              ),
            );
          }
          return { status: 502, headers: {}, body: "Bad Gateway", url: request.url };
        }

        throw new Error(`Unexpected cid: ${cid}`);
      },
    });

    const missing = await tencentAdapter.fetchCollection("mzc00200zzzzzzz", outbound);
    expect(missing.status).toBe("not_found");
    // Should not call vsite_episode_list after detail_page_introduction reports not_found
    expect(outbound.httpRequests).toHaveLength(1);

    expect((await tencentAdapter.fetchCollection("mzc00200err5030", outbound)).status).toBe(
      "transient_error",
    );
    expect((await tencentAdapter.fetchCollection("mzc00200errjson", outbound)).status).toBe(
      "transient_error",
    );
    expect((await tencentAdapter.fetchCollection("mzc00200errrpc1", outbound)).status).toBe(
      "transient_error",
    );
    expect((await tencentAdapter.fetchCollection("mzc00200timeout", outbound)).status).toBe(
      "transient_error",
    );
    // Mid-pagination failure MUST return transient_error rather than partial featureEpisodes!
    expect((await tencentAdapter.fetchCollection("mzc00200pageerr", outbound)).status).toBe(
      "transient_error",
    );
  });

  test("returns null year when missing, and featureEpisodeCount 0 for a trailer-only cid (no feature episodes yet)", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; cid?: string };
        };
        const cid = body.page_params?.cid ?? "";

        if (cid === "mzc00200noyear1") {
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "三体", year: "未知", type: "2" }),
            );
          }
          return jsonResponse(
            request.url,
            makeEpisodePagePayload([{ vid: "v1", title: "1", is_trailer: "0" }]),
          );
        }

        if (cid === "mzc00200noeps01") {
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "三体", year: "2023", type: "2", episode_all: "30" }),
            );
          }
          // Only trailers and bonus clips — zero confirmed feature episodes
          return jsonResponse(
            request.url,
            makeEpisodePagePayload([
              { vid: "tr1", title: "1", is_trailer: "1" },
              { vid: "egg1", title: "彩蛋1", is_trailer: "0" },
            ]),
          );
        }

        if (cid === "mzc00200empty01") {
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "三体", year: "2023", type: "2", episode_all: "30" }),
            );
          }
          // An episode list with no items at all: unreadable, not an empty cover.
          return jsonResponse(request.url, makeEpisodePagePayload([]));
        }

        if (cid === "mzc00200unread1") {
          if (body.page_params?.page_id === "detail_page_introduction") {
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "三体", year: "2023", type: "2", episode_all: "30" }),
            );
          }
          // A trailer next to an item with no is_trailer marking: not known to hold only trailers.
          return jsonResponse(
            request.url,
            makeEpisodePagePayload([
              { vid: "tr1", title: "1", is_trailer: "1" },
              { vid: "x1", title: "1" },
            ]),
          );
        }

        throw new Error(`Unexpected cid: ${cid}`);
      },
    });

    const empty = await tencentAdapter.fetchCollection("mzc00200empty01", outbound);
    expect(empty.status === "found" && empty.info.featureEpisodeCount).toBeNull();
    const unread = await tencentAdapter.fetchCollection("mzc00200unread1", outbound);
    expect(unread.status === "found" && unread.info.featureEpisodeCount).toBeNull();

    const noYear = await tencentAdapter.fetchCollection("mzc00200noyear1", outbound);
    expect(noYear.status).toBe("found");
    if (noYear.status === "found") {
      expect(noYear.info.year).toBeNull();
      expect(noYear.info.featureEpisodeCount).toBe(1);
    }

    const noEps = await tencentAdapter.fetchCollection("mzc00200noeps01", outbound);
    expect(noEps.status).toBe("found");
    if (noEps.status === "found") {
      expect(noEps.info.year).toBe(2023);
      expect(noEps.info.featureEpisodeCount).toBe(0);
      expect(noEps.info.featureEpisodes).toEqual([]);
    }
  });

  test("marks a film cover tagged 预告片 previewOnly while it lists no feature (#240)", async () => {
    const covers: Record<string, { tag: string; items: Array<Record<string, unknown>> }> = {
      // 珠穆朗玛：云中彼岸 mzc00200tfbe6n8 before release.
      mzc00200tfbe6n8: {
        tag: "预告片",
        items: [{ vid: "tr1", title: "定档预告", is_trailer: "1" }],
      },
      // A released film whose rights ended: no tag, trailers only (#151).
      sdp001tprrv9h7t: {
        tag: "",
        items: [{ vid: "tr2", title: "预告片", is_trailer: "1" }],
      },
      // Out now: the feature is listed, even if the tag lags behind.
      mzc00200wsycz0v: {
        tag: "预告片",
        items: [{ vid: "f1", title: "生化危机：爆发夜", is_trailer: "0" }],
      },
    };
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; cid?: string };
        };
        const cover = covers[body.page_params?.cid ?? ""];
        if (!cover) throw new Error(`Unexpected request: ${request.body}`);
        return jsonResponse(
          request.url,
          body.page_params?.page_id === "detail_page_introduction"
            ? makeIntroPayload({ title: "测试电影", year: "2026", type: "1", tag_text: cover.tag })
            : makeEpisodePagePayload(cover.items),
        );
      },
    });

    const read = async (cid: string) => {
      const result = await tencentAdapter.fetchCollection(cid, outbound);
      if (result.status !== "found") throw new Error(`${cid} not found`);
      return { previewOnly: result.info.previewOnly, count: result.info.featureEpisodeCount };
    };
    expect(await read("mzc00200tfbe6n8")).toEqual({ previewOnly: true, count: 0 });
    expect(await read("sdp001tprrv9h7t")).toEqual({ previewOnly: undefined, count: 0 });
    expect(await read("mzc00200wsycz0v")).toEqual({ previewOnly: undefined, count: 1 });
  });

  test("reads the cast and synopsis of the intro item, and get_collection shows them (#376)", async () => {
    // 夜玲珑 mzc00200p3dki1a on 2026-12-09: eight episodes out, cast in sub_items.star_list.
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
        return jsonResponse(
          request.url,
          body.page_params?.page_id === "detail_page_introduction"
            ? introYelinglong
            : makeEpisodePagePayload(
                Array.from({ length: 8 }, (_, i) => ({
                  vid: `v${i + 1}`,
                  title: String(i + 1),
                  is_trailer: "0",
                })),
              ),
        );
      },
    });
    const cast = ["李星瑶", "刘秋实", "孙淇渲", "曹智渊", "隋媛", "曾宇杰"];

    const result = await tencentAdapter.fetchCollection("mzc00200p3dki1a", outbound);
    expect(result).toMatchObject({
      status: "found",
      info: { title: "夜玲珑", year: 2026, featureEpisodeCount: 8, cast },
    });
    if (result.status !== "found") throw new Error("not found");
    expect(result.info.directors).toBeUndefined();
    expect(result.info.synopsis).toMatch(/^失忆少女玲珑每晚沉睡后人格会切换为杀手夜游神黛灵。/u);

    const ctx = {
      outbound,
      registry: createAdapterRegistry([tencentAdapter]),
      collectionNamespaces: ["tencent"],
      register: () => false,
      noteTransient: () => {},
    } as unknown as ToolContext;
    expect(
      await runQueryTool(ctx, "get_collection", { namespace: "tencent", id: "mzc00200p3dki1a" }),
    ).toMatchObject({ title: "夜玲珑", cast, synopsis: result.info.synopsis });
  });

  test("collectionCredits drops placeholders and repeats, and keeps the synopsis short", () => {
    const credits = collectionCredits({
      cast: [" 李星瑶 ", "李星瑶", "未知", "", 7, "刘秋实"],
      directors: ["未知"],
      synopsis: `　　${"玲".repeat(400)}`,
    });
    expect(credits.cast).toEqual(["李星瑶", "刘秋实"]);
    expect(credits).not.toHaveProperty("directors");
    expect(credits.synopsis).toHaveLength(300);
    expect(credits.synopsis?.endsWith("玲…")).toBe(true);
    expect(collectionCredits({ cast: [], synopsis: "  " })).toEqual({});
  });

  test("routes outbound requests through per-namespace proxy configuration when enabled", async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];

    const liveWithProxy = createLiveOutboundClient({
      proxyConfig: {
        tencent: {
          mode: "proxy",
          proxyBaseUrl: "https://cn-proxy.mediaref.internal/forward",
          headers: { "x-proxy-token": "tencent-proxy-secret" },
        },
      },
      async fetchImpl(input, init) {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(urlStr);
        seenHeaders.push((init?.headers as Record<string, string>) ?? {});
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(bodyText) as {
          page_params?: { page_id?: string };
        };
        const payload =
          body.page_params?.page_id === "detail_page_introduction"
            ? makeIntroPayload({ title: "三体", year: "2023", type: "2" })
            : makeEpisodePagePayload([{ vid: "v1", title: "1", is_trailer: "0" }]);
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc002007knmh3g", liveWithProxy);
    expect(result.status).toBe("found");
    expect(seenUrls).toHaveLength(2);
    for (const urlStr of seenUrls) {
      const parsed = new URL(urlStr);
      expect(parsed.origin).toBe("https://cn-proxy.mediaref.internal");
      expect(parsed.searchParams.get("url")).toBe(TENCENT_PAGE_DATA_URL);
    }
    for (const headers of seenHeaders) {
      expect(headers["x-proxy-token"]).toBe("tencent-proxy-secret");
    }
  });

  test("variety: keeps 第N期 broadcast parts (non-numeric titles) and drops extras", async () => {
    const titles = [
      "先导片：喜人超前集结！",
      "第1期上：喜人初亮相",
      "第1期下：高圆圆落泪",
      "第1期纯享版：《小品的世界》",
      "第1期陪看：唱嗨全场",
      "第2期上：高能预警！",
      "第2期下：《八十一难》",
    ];
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({ title: "喜人奇妙夜", year: "2024", type: "10", type_name: "综艺" }),
          );
        }
        return jsonResponse(
          request.url,
          makeEpisodePagePayload(
            titles.map((title, i) => ({
              vid: `v${i}`,
              title,
              c_title_output: title,
              play_title: title,
              is_trailer: "0",
              publish_date: "2024-06-28",
              // Live 奔跑吧 第10季 tags a stray item with its sub-category, not a season position.
              ...(i === titles.length - 1 ? { episode_on_chapter: "正片" } : {}),
            })),
          ),
        );
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc00200vyot3cs", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.featureEpisodes.map((e) => [e.index, e.title])).toEqual([
      [1, "第1期上：喜人初亮相"],
      [2, "第1期下：高圆圆落泪"],
      [3, "第2期上：高能预警！"],
      [4, "第2期下：《八十一难》"],
    ]);
    expect(result.info.featureEpisodeCount).toBe(4);
  });

  test("follows cursor pagination via module_params.has_next and next_page_context when tabs are absent", async () => {
    const requestedContexts: string[] = [];
    const makeBroadcastItems = (startPeriod: number, endPeriod: number) => {
      const items: Array<Record<string, unknown>> = [];
      for (let p = startPeriod; p <= endPeriod; p += 1) {
        for (const part of ["上", "下"]) {
          items.push({
            vid: `v_p${p}_${part}`,
            title: `第${p}期${part}`,
            c_title_output: `第${p}期${part}`,
            play_title: `第${p}期${part}`,
            is_trailer: "0",
            publish_date: `2025-11-${String(p).padStart(2, "0")}`,
          });
        }
      }
      return items;
    };
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; page_context?: string };
        };
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({ title: "现在就出发", year: "2025", type: "10", type_name: "综艺" }),
          );
        }
        const ctx = body.page_params?.page_context ?? "";
        requestedContexts.push(ctx);
        if (ctx === "") {
          return jsonResponse(request.url, {
            ret: 0,
            msg: "",
            data: {
              module_list_datas: [
                {
                  module_datas: [
                    {
                      module_params: { has_next: "1", next_page_context: "cursor_2" },
                      item_data_lists: {
                        item_datas: makeBroadcastItems(1, 6).map((item_params) => ({
                          item_params,
                        })),
                      },
                    },
                  ],
                },
              ],
            },
          });
        }
        if (ctx === "cursor_2") {
          return jsonResponse(request.url, {
            ret: 0,
            msg: "",
            data: {
              module_list_datas: [
                {
                  module_datas: [
                    {
                      module_params: { has_next: "0", next_page_context: "" },
                      item_data_lists: {
                        item_datas: makeBroadcastItems(7, 10).map((item_params) => ({
                          item_params,
                        })),
                      },
                    },
                  ],
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected page_context: ${ctx}`);
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc00200znyfa5u", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(requestedContexts).toEqual(["", "cursor_2"]);
    expect(result.info.featureEpisodeCount).toBe(20);
    expect(result.info.featureEpisodes[0]?.title).toBe("第1期上");
    expect(result.info.featureEpisodes[19]?.title).toBe("第10期下");
  });

  test("keeps module and tab order through independent cursors, including empty intermediate pages", async () => {
    const module = (numbers: number[], params: Record<string, unknown> = {}) => ({
      module_params: params,
      item_data_lists: {
        item_datas: numbers.map((n) => ({
          item_params: { vid: `v${n}`, title: String(n), is_trailer: "0" },
        })),
      },
    });
    const next = (cursor: string) => ({ has_next: true, next_page_context: cursor });
    const tabs = [
      { selected: false, page_context: "first" },
      { selected: true, page_context: "second" },
    ];
    const pages: Record<string, ReturnType<typeof module>[]> = {
      "": [module([3], { tabs, ...next("second_more") }), module([5], next("last_more"))],
      first: [module([1], { tabs, ...next("empty") })],
      empty: [module([], next("first_more"))],
      first_more: [module([2], next("empty"))],
      second_more: [module([4])],
      last_more: [module([6])],
    };
    const seen: string[] = [];
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const { page_params: params } = JSON.parse(request.body!);
        if (params.page_id === "detail_page_introduction")
          return jsonResponse(request.url, makeIntroPayload({ title: "剧集", type: "2" }));
        seen.push(params.page_context);
        return jsonResponse(request.url, {
          ret: 0,
          data: { module_list_datas: [{ module_datas: pages[params.page_context] }] },
        });
      },
    });
    const result = await tencentAdapter.fetchCollection("mzc002007knmh3g", outbound);
    expect(result.status).toBe("found");
    if (result.status === "found")
      expect(result.info.featureEpisodes.map((e) => e.title)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
      ]);
    expect(seen).toEqual(["", "first", "empty", "first_more", "second_more", "last_more"]);
  });

  test("preserves tab order when a non-first tab is initially selected", async () => {
    const makeEps = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({
        vid: `v_${from + i}`,
        title: String(from + i),
        c_title_output: String(from + i),
        is_trailer: "0",
      }));
    const tabs = [
      { begin: "1", end: "30", selected: false, page_context: "ctx_1_30" },
      { begin: "31", end: "40", selected: true, page_context: "ctx_31_40" },
    ];
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as {
          page_params?: { page_id?: string; page_context?: string };
        };
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({ title: "长剧", year: "2025", type: "2" }),
          );
        }
        const ctx = body.page_params?.page_context ?? "";
        if (ctx === "") {
          return jsonResponse(request.url, makeEpisodePagePayload(makeEps(31, 40), tabs));
        }
        if (ctx === "ctx_1_30") {
          return jsonResponse(request.url, makeEpisodePagePayload(makeEps(1, 30), tabs));
        }
        throw new Error(`Unexpected page_context: ${ctx}`);
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc00200orderby", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.featureEpisodeCount).toBe(40);
    expect(result.info.featureEpisodes[0]?.title).toBe("1");
    expect(result.info.featureEpisodes[30]?.title).toBe("31");
  });

  describe("range tabs over a list its cursor also walks (传奇故事 mzc00200qmqu2s6, #352)", () => {
    // Live shape: every tab ("1-30" … "1981-2008") jumps to a page by page_num, while each page's
    // module also carries has_next and a next_page_context (list_page_context pg=N) to the next one;
    // page_num=N and pg=N return the same items.
    const tabContext = (page: number) =>
      `lid=&cid=mzc00200qmqu2s6&page_num=${page}&page_size=30&id_type=1&req_type=6&req_from=web_vsite&req_from_second_type=&detail_page_type=1&year=&tab_type=&chapter_name=&is_nocopyright=false`;
    const cursorContext = (page: number, extra = "") =>
      `chapter_name=&cid=mzc00200qmqu2s6&detail_page_type=1&filter_rule_id=&id_type=1&is_nocopyright=false&is_skp_style=false&lid=&list_page_context=page_context%3Apg%3D${page}%3B&order=&page_size=30&req_from=web_vsite&req_type=0&sub_chapter_name=&tab_type=&year=${extra}`;
    type ListPage = { items: number[]; hasNext: boolean };
    const tabsOf = (ranges: Array<[number, number]>, selected: number) =>
      JSON.stringify(
        ranges.map(([begin, end], page) => ({
          begin,
          end,
          selected: page === selected,
          page_context: tabContext(page),
          has_next: false,
          next_page_context: false,
          begin_text: String(begin),
          end_text: String(end),
        })),
      );
    const run = async (options: {
      ranges: Array<[number, number]>;
      selected: number;
      list: ListPage[];
      /** Pages a cursor reaches; tabs reach every page. */
      cursorPages?: number;
      /** Appended to the cursor's contexts, to set it apart from the tabs' list. */
      cursorExtra?: string;
    }) => {
      const { ranges, selected, list, cursorExtra } = options;
      const cursorPages = options.cursorPages ?? list.length;
      const tabs = tabsOf(ranges, selected);
      const payload = (page: number) => {
        const { items, hasNext } = list[page]!;
        const next = hasNext && page + 1 < cursorPages ? cursorContext(page + 1, cursorExtra) : "";
        return {
          ret: 0,
          data: {
            module_list_datas: [
              {
                module_datas: [
                  {
                    module_params: {
                      tabs,
                      has_next: next ? "true" : "false",
                      next_page_context: next,
                      page_context: next,
                      sub_title: `会员看全集/更新至${ranges.at(-1)![1]}集`,
                    },
                    item_data_lists: {
                      item_datas: items.map((n) => ({
                        item_id: `v${n}`,
                        item_params: {
                          vid: `v${n}`,
                          cid: "mzc00200qmqu2s6",
                          title: String(n),
                          c_title_output: String(n),
                          play_title: `故事${n}`,
                          is_trailer: "0",
                          duration: "1449",
                          publish_date: "2018-02-27 00:00:00",
                        },
                      })),
                    },
                  },
                ],
              },
            ],
          },
        };
      };
      const requested: string[] = [];
      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          const { page_params: params } = JSON.parse(request.body!);
          if (params.page_id === "detail_page_introduction")
            return jsonResponse(
              request.url,
              makeIntroPayload({ title: "传奇故事", year: "2018", type: "2" }),
            );
          const ctx: string = params.page_context;
          requested.push(ctx);
          if (ctx === "") return jsonResponse(request.url, payload(selected));
          const tab = /page_num=(\d+)/.exec(ctx);
          const cursor = /pg%3D(\d+)/.exec(ctx);
          const page = Number(tab?.[1] ?? cursor?.[1]);
          if (!list[page]) throw new Error(`Unexpected page_context: ${ctx}`);
          return jsonResponse(request.url, payload(page));
        },
      });
      const result = await tencentAdapter.fetchCollection("mzc00200qmqu2s6", outbound);
      return { result, requested };
    };
    const pagesOf = (count: number, size: number) =>
      Array.from({ length: count }, (_, page) => ({
        items: Array.from({ length: size }, (_, i) => page * size + i + 1),
        hasNext: page + 1 < count,
      }));
    const rangesOf = (count: number, size: number) =>
      Array.from({ length: count }, (_, page): [number, number] => [
        page * size + 1,
        (page + 1) * size,
      ]);
    const titles = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

    test("follows the cursor to the end once and fetches no tab whose page it already read", async () => {
      // 60 pages: reading each by both its tab and the cursor took 118 fetches, past the page limit.
      const { result, requested } = await run({
        ranges: rangesOf(60, 2),
        selected: 0,
        list: pagesOf(60, 2),
      });
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.featureEpisodeCount).toBe(120);
      expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(120));
      expect(requested).toEqual([
        "",
        ...Array.from({ length: 59 }, (_, i) => cursorContext(i + 1)),
      ]);
    });

    test("reads earlier tabs when the newest is selected, and no page twice", async () => {
      const { result, requested } = await run({
        ranges: rangesOf(60, 2),
        selected: 59,
        list: pagesOf(60, 2),
      });
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.featureEpisodeCount).toBe(120);
      expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(120));
      // The cursor stops short of pg=59: the opening page was that page.
      expect(requested).toEqual([
        "",
        tabContext(0),
        ...Array.from({ length: 58 }, (_, i) => cursorContext(i + 1)),
      ]);
    });

    test("still fetches every tab when no cursor goes past its own page", async () => {
      // 爱情保卫战 mzc00200ilydv1a: tabs without a cursor; a "631-660" page lists 44 items.
      const list: ListPage[] = [
        { items: [1, 2], hasNext: false },
        { items: [3, 4, 5, 6, 7], hasNext: false },
        { items: [8, 9], hasNext: false },
      ];
      const { result, requested } = await run({
        ranges: [
          [1, 2],
          [3, 4],
          [5, 6],
        ],
        selected: 0,
        list,
      });
      expect(result.status).toBe("found");
      if (result.status === "found")
        expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(9));
      expect(requested).toEqual(["", tabContext(1), tabContext(2)]);
    });

    test("still fetches the later tabs when the cursor ends short of the last tab", async () => {
      const { result, requested } = await run({
        ranges: rangesOf(4, 2),
        selected: 0,
        list: pagesOf(4, 2),
        cursorPages: 2,
      });
      expect(result.status).toBe("found");
      if (result.status === "found")
        expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(8));
      expect(requested).toEqual(["", cursorContext(1), tabContext(2), tabContext(3)]);
    });

    test("fetches every tab whose page the cursor did not read, however many items it listed", async () => {
      // Pages longer than their tab's range: [1,2,7,8] then [3,4] list as many items as the three
      // tabs number, but the "5-6" tab's page was never read.
      const { result, requested } = await run({
        ranges: [
          [1, 2],
          [3, 4],
          [5, 6],
        ],
        selected: 0,
        list: [
          { items: [1, 2, 7, 8], hasNext: true },
          { items: [3, 4], hasNext: false },
          { items: [5, 6], hasNext: false },
        ],
      });
      expect(result.status).toBe("found");
      if (result.status === "found")
        expect(result.info.featureEpisodes.map((e) => e.title)).toEqual([
          "1",
          "2",
          "7",
          "8",
          "3",
          "4",
          "5",
          "6",
        ]);
      expect(requested).toEqual(["", cursorContext(1), tabContext(2)]);
    });

    test("does not merge a cursor over a reordered list with the tabs' pages", async () => {
      const { result, requested } = await run({
        ranges: rangesOf(3, 2),
        selected: 0,
        list: pagesOf(3, 2),
        cursorExtra: "&order=desc",
      });
      expect(result.status).toBe("found");
      if (result.status === "found")
        expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(6));
      expect(requested).toEqual([
        "",
        cursorContext(1, "&order=desc"),
        cursorContext(2, "&order=desc"),
        tabContext(1),
        tabContext(2),
      ]);
    });

    test("reads each page once when overlapping cursor pages repeat items", async () => {
      // Overlapping cursor pages list six items but only four distinct ones: 5 and 6 are unread.
      const { result, requested } = await run({
        ranges: [
          [1, 2],
          [3, 4],
          [5, 6],
        ],
        selected: 0,
        list: [
          { items: [1, 2, 2], hasNext: true },
          { items: [2, 3, 4], hasNext: false },
          { items: [5, 6], hasNext: false },
        ],
      });
      expect(result.status).toBe("found");
      if (result.status === "found")
        expect(result.info.featureEpisodes.map((e) => e.title)).toEqual(titles(6));
      expect(requested).toEqual(["", cursorContext(1), tabContext(2)]);
    });

    test("stays bounded when the list needs more pages than the limit", async () => {
      const { result, requested } = await run({
        ranges: rangesOf(120, 1),
        selected: 0,
        list: pagesOf(120, 1),
      });
      expect(result).toEqual({ status: "transient_error", reason: "episode_page_limit" });
      expect(requested).toHaveLength(101);
    });
  });

  test("keeps a film's feature when its title holds an extra marker, but still drops its extras", async () => {
    // Shape of the live 5sslpewzb2i67ac (幕后玩家, 2018) episode list, plus two extras.
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({ title: "幕后玩家", year: "2018", type: "1" }),
          );
        }
        return jsonResponse(
          request.url,
          makeEpisodePagePayload([
            {
              vid: "h002645h2y1",
              title: "幕后玩家",
              c_title_output: "幕后玩家",
              play_title: "幕后玩家",
              is_trailer: "0",
              duration: "6786",
            },
            { vid: "x1", title: "幕后玩家 幕后特辑", is_trailer: "0" },
            { vid: "x2", title: "幕后玩家彩蛋", is_trailer: "0" },
          ]),
        );
      },
    });

    const result = await tencentAdapter.fetchCollection("5sslpewzb2i67ac", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.mediaType).toBe("movie");
    expect(result.info.featureEpisodeCount).toBe(1);
    expect(result.info.featureEpisodes.map((e) => e.nativeEpisodeId)).toEqual(["h002645h2y1"]);
  });

  test("withholds the episode count of a chaptered cid, whose list shows only its first chapter", async () => {
    // Shape of the live mzc00200xkb43kw (毛雪汪): chapters 2021冬 … 2026秋, default view = 2021冬 only.
    const titles = [
      "特辑：开播",
      "第1期：廖俊涛到访",
      "第2期：杨迪带搬家礼",
      "第2期加更：省钱绝招",
    ];
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const body = JSON.parse(request.body ?? "{}") as { page_params?: { page_id?: string } };
        if (body.page_params?.page_id === "detail_page_introduction") {
          return jsonResponse(
            request.url,
            makeIntroPayload({ title: "毛雪汪", year: "2026", type: "10", episode_all: "10" }),
          );
        }
        return jsonResponse(
          request.url,
          makeEpisodePagePayload(
            titles.map((title, i) => ({
              vid: `c${i}`,
              title,
              c_title_output: title,
              is_trailer: "0",
              episode_on_chapter: String(i + 1),
              publish_date: "2021-11-01 00:00:00",
            })),
          ),
        );
      },
    });

    const result = await tencentAdapter.fetchCollection("mzc00200xkb43kw", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.featureEpisodeCount).toBeNull();
    expect(result.info.featureEpisodes.map((e) => e.title)).toEqual([
      "第1期：廖俊涛到访",
      "第2期：杨迪带搬家礼",
    ]);
  });

  describe("a film in the 纪录片 channel, labelled like a film or by 第N集 (#289)", () => {
    const fetchDocumentary = (
      cid: string,
      intro: Record<string, unknown>,
      items: Array<Record<string, unknown>>,
    ) =>
      tencentAdapter.fetchCollection(
        cid,
        createFakeOutboundClient({
          fetchExternal(request) {
            const body = JSON.parse(request.body ?? "{}") as {
              page_params?: { page_id?: string };
            };
            return jsonResponse(
              request.url,
              body.page_params?.page_id === "detail_page_introduction"
                ? makeIntroPayload(intro)
                : makeEpisodePagePayload(items),
            );
          },
        }),
      );

    test("counts a single 第1集：… entry as the feature", async () => {
      // Shape of the live mzc00200hdul00n (人生七年2 14UP).
      const result = await fetchDocumentary(
        "mzc00200hdul00n",
        { title: "人生七年2 14UP", year: "1970", type: "9" },
        [
          {
            vid: "v1",
            title: "第1集：14岁采访实录",
            c_title_output: "第1集：14岁采访实录",
            is_trailer: "0",
            duration: "3104",
          },
        ],
      );
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info).toMatchObject({ mediaType: "tv", mediaTypeFromGenre: true });
      expect(result.info.featureEpisodeCount).toBe(1);
      expect(result.info.featureEpisodes).toMatchObject([
        { index: 1, nativeEpisodeId: "v1", durationSeconds: 3104 },
      ]);
    });

    test("counts 第N集：…（上 / 中 / 下） entries and drops a trailer", async () => {
      // Shape of the live mzc00200hdilc0z (人生七年8 56UP).
      const result = await fetchDocumentary(
        "mzc00200hdilc0z",
        { title: "人生七年8 56UP", year: "2012", type: "纪录片" },
        [
          ...[
            ["第1集：56岁采访实录（上）", "2782"],
            ["第2集：56岁采访实录（中）", "2780"],
            ["第3集：56岁采访实录（下）", "2963"],
          ].map(([title, duration], i) => ({
            vid: `v${i + 1}`,
            title,
            c_title_output: title,
            is_trailer: "0",
            duration,
          })),
          { vid: "t1", title: "预告", c_title_output: "预告", is_trailer: "1" },
        ],
      );
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.featureEpisodeCount).toBe(3);
      expect(result.info.featureEpisodes.map((e) => e.nativeEpisodeId)).toEqual(["v1", "v2", "v3"]);
    });

    test("reads a list with no episode label as a film's list", async () => {
      // Shape of the live mzc00200rspwfmm (九零后).
      const result = await fetchDocumentary(
        "mzc00200rspwfmm",
        { title: "九零后", year: "2021", type: "9" },
        [
          {
            vid: "v1",
            title: "纪录片《九零后》:16位国宝级大师讲述西南联大故事",
            is_trailer: "0",
            duration: "6574",
          },
          { vid: "x1", title: "九零后 幕后花絮", is_trailer: "0" },
        ],
      );
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.featureEpisodeCount).toBe(1);
      expect(result.info.featureEpisodes.map((e) => e.nativeEpisodeId)).toEqual(["v1"]);
    });

    test("keeps a numbered series' count: its other entries stay out", async () => {
      const result = await fetchDocumentary(
        "mzc00200abcdefg",
        { title: "风味人间", year: "2018", type: "9" },
        [
          { vid: "e1", title: "1", is_trailer: "0", duration: "3000" },
          { vid: "e2", title: "2", is_trailer: "0", duration: "3000" },
          { vid: "o1", title: "风味人间 主题曲", is_trailer: "0", duration: "200" },
        ],
      );
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.featureEpisodeCount).toBe(2);
      expect(result.info.featureEpisodes.map((e) => e.nativeEpisodeId)).toEqual(["e1", "e2"]);
    });

    test("does not read a 电视剧 list like a film's", async () => {
      const result = await fetchDocumentary(
        "mzc00200hijklmn",
        { title: "某剧", year: "2020", type: "2" },
        [{ vid: "v1", title: "第1集：开端", is_trailer: "0", duration: "2700" }],
      );
      expect(result.status).toBe("found");
      if (result.status !== "found") return;
      expect(result.info.mediaTypeFromGenre).toBeUndefined();
      expect(result.info.featureEpisodeCount).toBeNull();
      expect(result.info.featureEpisodes).toEqual([]);
    });
  });
});

describe("Tencent Tier 3 search", () => {
  const TENCENT_SEARCH_URL =
    "https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch?vplatform=2";

  function searchWith(payload: unknown, status = 200) {
    return createFakeOutboundClient({
      fetchExternal: (request) => jsonResponse(request.url, payload, status),
    });
  }

  test("posts MbSearch without cookies and keeps only Tencent-hosted covers (real 繁花 response, trimmed)", async () => {
    const outbound = searchWith(mbSearchFanhua);
    const result = await tencentAdapter.search({ title: " 繁花 " }, outbound);

    expect(outbound.httpRequests).toHaveLength(1);
    const request = outbound.httpRequests[0]!;
    expect(request).toMatchObject({ kind: "platform", namespace: "tencent", method: "POST" });
    expect(request.url).toBe(TENCENT_SEARCH_URL);
    expect(request.headers?.cookie).toBeUndefined();
    expect(JSON.parse(request.body!)).toEqual({
      version: "25071701",
      clientType: 1,
      query: "繁花",
      pagenum: 0,
      pagesize: 30,
      isPrefetch: true,
      extraInfo: { multi_terminal_pc: "1" },
    });

    // Dropped: year-0 clips and short-video vids, the rec_query card, the 短剧, a qiyi-only
    // title, and related-film recommendations whose title lacks the keyword.
    expect(result).toEqual({
      status: "ok",
      candidates: [
        {
          canonicalId: "mzc00200whsp9r6",
          title: "繁花",
          year: 2023,
          mediaType: "tv",
          episodeCount: 30,
          url: "https://v.qq.com/x/cover/mzc00200whsp9r6.html",
        },
        {
          canonicalId: "mzc00200zm78rjz",
          title: "繁花剧场版",
          year: 2024,
          mediaType: "tv",
          episodeCount: 6,
          url: "https://v.qq.com/x/cover/mzc00200zm78rjz.html",
        },
        {
          canonicalId: "mzc002006wiw7ll",
          title: "繁花",
          year: 2023,
          mediaType: "tv",
          episodeCount: 30,
          url: "https://v.qq.com/x/cover/mzc002006wiw7ll.html",
        },
      ],
    });
  });

  test("strips <em> highlights and filters by host, type and 纯享 clips", async () => {
    const item = (id: string, videoInfo: Record<string, unknown>) => ({
      doc: { id, dataType: 2 },
      videoInfo: {
        title: "测试",
        typeName: "电影",
        year: 2020,
        playSites: [{ enName: "qq" }],
        ...videoInfo,
      },
    });
    const outbound = searchWith({
      ret: 0,
      data: {
        errcode: 0,
        normalList: {
          itemList: [
            item("aaaaaaaaaaaaaaa", { title: "<em>测试</em>：电影版" }),
            item("bbbbbbbbbbbbbbb", { playSites: [{ enName: "qiyi" }] }),
            item("ccccccccccccccc", { typeName: "短剧" }),
            item("ddddddddddddddd", { title: "纯享：测试" }),
            item("eeeeeeeeeeeeeee", { year: 0 }),
            item("aaaaaaaaaaaaaaa", { title: "重复" }),
          ],
        },
      },
    });

    const result = await tencentAdapter.search({ title: "测试" }, outbound);
    expect(result).toEqual({
      status: "ok",
      candidates: [
        {
          canonicalId: "aaaaaaaaaaaaaaa",
          title: "测试：电影版",
          year: 2020,
          mediaType: "movie",
          episodeCount: null,
          url: "https://v.qq.com/x/cover/aaaaaaaaaaaaaaa.html",
        },
      ],
    });
  });

  test("honours page and limit", async () => {
    const outbound = searchWith(mbSearchFanhua);
    const result = await tencentAdapter.search({ title: "繁花", page: 2, limit: 1 }, outbound);
    expect(JSON.parse(outbound.httpRequests[0]!.body!).pagenum).toBe(1);
    expect(result.status === "ok" && result.candidates.map((c) => c.canonicalId)).toEqual([
      "mzc00200whsp9r6",
    ]);
  });

  test("reports blocked or failed searches as transient, and skips the request for an empty title", async () => {
    expect(
      await tencentAdapter.search(
        { title: "繁花" },
        searchWith({ ret: 10401, msg: "unknow error." }),
      ),
    ).toEqual({ status: "transient_error", reason: "tencent_rpc_ret_10401" });
    expect(
      await tencentAdapter.search({ title: "繁花" }, searchWith({ ret: 0, data: { errcode: 1 } })),
    ).toEqual({ status: "transient_error", reason: "tencent_search_errcode_1" });
    expect(await tencentAdapter.search({ title: "繁花" }, searchWith({}, 503))).toEqual({
      status: "transient_error",
      reason: "http_503",
    });

    const empty = searchWith({});
    expect(await tencentAdapter.search({ title: "  " }, empty)).toEqual({
      status: "ok",
      candidates: [],
    });
    expect(empty.httpRequests).toHaveLength(0);
  });
});
