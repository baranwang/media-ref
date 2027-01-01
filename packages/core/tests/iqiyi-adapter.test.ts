import { describe, expect, test } from "vite-plus/test";
import {
  AdapterTransientError,
  createDefaultAdapterRegistry,
  createFakeOutboundClient,
  InvalidNativeIdError,
  iqiyiAdapter,
  isTier2Adapter,
  isTier3Adapter,
  parseIqiyiInput,
  type ExternalHttpResponse,
} from "../src/index.ts";
import videoPageGongfu from "./fixtures/iqiyi/video-page-gongfu.json" with { type: "json" };
import videoPageXmen2 from "./fixtures/iqiyi/video-page-xmen2.json" with { type: "json" };
import bazi from "./fixtures/iqiyi/bazi-6766770279129701.json" with { type: "json" };

function jsonResponse(url: string, payload: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    url,
  };
}

function htmlResponse(url: string, html: string, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: html,
    url,
  };
}

const VARIETY_ALBUM_ID = "2657274641350501";

/**
 * A variety album with no list episodes, so the adapter falls back to the signed source selector.
 * `albumVideos` is the selector entry's `videos`: a list of groups, or a page URL to follow.
 */
function varietyAlbumStub(albumVideos: unknown, durations: Record<string, string> = {}) {
  let signed: URLSearchParams | null = null;
  const outbound = createFakeOutboundClient({
    fetchExternal(request) {
      const url = new URL(request.url);
      if (request.url === `https://pcw-api.iqiyi.com/album/album/baseinfo/${VARIETY_ALBUM_ID}`) {
        return jsonResponse(request.url, {
          code: "A00000",
          data: {
            albumId: Number(VARIETY_ALBUM_ID),
            name: "新说唱2025",
            channelId: 6,
            firstVideo: { tvId: 1920084229702900, period: "2025-06-07" },
          },
        });
      }
      const videoId = url.pathname.match(/^\/video\/video\/baseinfo\/(\d+)$/)?.[1];
      if (videoId && videoId in durations) {
        if (durations[videoId]!.startsWith("code:")) {
          return jsonResponse(request.url, { code: durations[videoId]!.slice(5), errMsg: "busy" });
        }
        return jsonResponse(
          request.url,
          { code: "A00000", data: { tvId: Number(videoId), duration: durations[videoId] } },
          durations[videoId] === "down" ? 502 : 200,
        );
      }
      if (url.pathname === "/albums/album/avlistinfo") {
        return jsonResponse(request.url, {
          code: "A00000",
          data: { epsodelist: [{ tvId: 8572445604693100, contentType: 28, name: "发布会" }] },
        });
      }
      if (url.pathname === "/prelw/tvg/v2/lw/base_info") {
        signed = url.searchParams;
        const selector = {
          bk_id: "source_selector_bk",
          data: {
            data: [
              { entity_id: 4016143587352901, videos: "https://mesh.if.iqiyi.com/x" },
              { entity_id: Number(VARIETY_ALBUM_ID), videos: albumVideos },
            ],
          },
        };
        return jsonResponse(request.url, {
          status_code: 0,
          data: { template: { tabs: [{ blocks: [selector] }] } },
        });
      }
      throw new Error(`Unexpected request: ${request.url}`);
    },
  });
  return { outbound, signed: () => signed };
}

describe("iQIYI Tier 1 & Tier 2 adapter (#14)", () => {
  test("parses and canonicalizes bare numeric albumId without network calls", async () => {
    const outbound = createFakeOutboundClient();

    const directInputs = ["5328486914190101", "  5328486914190101  ", "202861101"];

    for (const raw of directInputs) {
      const trimmed = raw.trim();
      expect(parseIqiyiInput(raw)).toEqual({
        kind: "qipu",
        id: trimmed,
        canonicalId: trimmed,
      });
      expect(await iqiyiAdapter.canonicalize(raw, outbound)).toBe(trimmed);
    }

    expect(outbound.httpRequests).toHaveLength(0);
  });

  test("normalizes a bare 00 tvId via video/baseinfo: an episode to its album, a movie to itself", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const baseinfo: Record<string, Record<string, unknown>> = {
          "3331093954664600": { tvId: 3331093954664600, albumId: 5602827634103201, channelId: 2 },
          "923452300": { tvId: 923452300, albumId: 923452300, channelId: 1 },
        };
        const id = request.url.replace("https://pcw-api.iqiyi.com/video/video/baseinfo/", "");
        if (baseinfo[id]) return jsonResponse(request.url, { code: "A00000", data: baseinfo[id] });
        if (id === "1000000000000000") {
          return jsonResponse(request.url, { code: "A00001", data: "参数错误" });
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    expect(parseIqiyiInput("3331093954664600")).toEqual({
      kind: "qipu",
      id: "3331093954664600",
      canonicalId: null,
    });
    expect(await iqiyiAdapter.canonicalize(" 3331093954664600 ", outbound)).toBe(
      "5602827634103201",
    );
    expect(await iqiyiAdapter.canonicalize("923452300", outbound)).toBe("923452300");
    await expect(iqiyiAdapter.canonicalize("1000000000000000", outbound)).rejects.toBeInstanceOf(
      InvalidNativeIdError,
    );
  });

  test("canonicalizes iQIYI album URLs (www/m/bare) by extracting albumId or qipuId from SSR HTML", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("iqiyi");
        if (request.url === "https://www.iqiyi.com/a_1fkgtbddd2x.html") {
          return htmlResponse(
            request.url,
            `<!doctype html><html><head><title>狂飙</title></head><body><script>window.__INITIAL_STATE__={"albumId":0,"albumInfo":{"albumId":5328486914190101,"name":"狂飙"}};</script></body></html>`,
          );
        }
        if (request.url === "https://www.iqiyi.com/a_19rrhl4335.html") {
          return htmlResponse(
            request.url,
            `<!doctype html><html><body><script>var pageInfo = {"qipuId": "202861101"};</script></body></html>`,
          );
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    expect(
      await iqiyiAdapter.canonicalize("https://www.iqiyi.com/a_1fkgtbddd2x.html", outbound),
    ).toBe("5328486914190101");
    expect(
      await iqiyiAdapter.canonicalize(
        "https://m.iqiyi.com/a_1fkgtbddd2x.html?vfrm=2-3-0-1#comments",
        outbound,
      ),
    ).toBe("5328486914190101");
    expect(await iqiyiAdapter.canonicalize("http://iqiyi.com/a_19rrhl4335.html", outbound)).toBe(
      "202861101",
    );
    expect(await iqiyiAdapter.canonicalize("a_1fkgtbddd2x", outbound)).toBe("5328486914190101");

    expect(outbound.httpRequests).toHaveLength(4);
    expect(outbound.httpRequests.every((r) => r.url.startsWith("https://www.iqiyi.com/a_"))).toBe(
      true,
    );
  });

  test("rewrites desktop v_<hash>.html share URLs to m.iqiyi.com mobile SSR and normalizes qipuId via video/baseinfo", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("iqiyi");

        // Case 1: mobile SSR directly exposes albumId (TV episode)
        if (request.url === "https://m.iqiyi.com/v_xkt6z3z798.html") {
          expect(request.headers?.["user-agent"]).toMatch(/Mobile/i);
          return htmlResponse(
            request.url,
            `<!doctype html><html><body><script>window.__INITIAL_STATE__={"playPageInfo":{"albumId":5328486914190101,"qipuId":3493131456125200}};</script></body></html>`,
          );
        }

        // Case 2: mobile SSR exposes qipuId only (TV episode -> normalized to albumId via video/baseinfo)
        if (request.url === "https://m.iqiyi.com/v_epqipuonly.html") {
          return htmlResponse(
            request.url,
            `<!doctype html><html><body><script>window.__DATA__={"albumId":0,"qipuId":3493131456125200};</script></body></html>`,
          );
        }
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/3493131456125200") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 3493131456125200,
              albumId: 5328486914190101,
              name: "狂飙第1集",
              channelId: 2,
            },
          });
        }

        // Case 3: mobile SSR for a movie (qipuId only -> video/baseinfo returns albumId === tvId)
        if (request.url === "https://m.iqiyi.com/v_19rrfe142o.html") {
          return htmlResponse(
            request.url,
            `<!doctype html><html><body><script>window.__DATA__={"qipuId":923452300};</script></body></html>`,
          );
        }
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/923452300") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 923452300,
              albumId: 923452300,
              name: "流浪地球",
              channelId: 1,
            },
          });
        }

        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    // Desktop share URL must be rewritten to m.iqiyi.com
    expect(
      await iqiyiAdapter.canonicalize(
        "https://www.iqiyi.com/v_xkt6z3z798.html?vfrm=pcw_home",
        outbound,
      ),
    ).toBe("5328486914190101");

    // Mobile URL with qipuId only -> normalized via pcw-api video/baseinfo
    expect(await iqiyiAdapter.canonicalize("https://m.iqiyi.com/v_epqipuonly.html", outbound)).toBe(
      "5328486914190101",
    );

    // Desktop movie share URL -> m.iqiyi.com -> video/baseinfo -> movie tvId/albumId
    expect(
      await iqiyiAdapter.canonicalize("https://www.iqiyi.com/v_19rrfe142o.html", outbound),
    ).toBe("923452300");

    // Bare v_<hash>
    expect(await iqiyiAdapter.canonicalize("v_xkt6z3z798", outbound)).toBe("5328486914190101");

    // Ensure desktop www.iqiyi.com/v_ was NEVER requested directly
    expect(outbound.httpRequests.some((r) => r.url.includes("www.iqiyi.com/v_"))).toBe(false);
  });

  // #200: these play pages list 三生三世十里桃花 (732669800) as their first "albumId", so the page's
  // own loadInfo qipuId must win.
  test.each([
    { fixture: videoPageGongfu, id: "101621300", title: "功夫", year: 2004 },
    { fixture: videoPageXmen2, id: "103893700", title: "x战警2", year: 2003 },
  ])(
    "resolves the recorded $title play page to its own movie, not a recommended one",
    async ({ fixture, id, title, year }) => {
      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          if (request.url === fixture.pageUrl) {
            return htmlResponse(request.url, fixture.html);
          }
          const baseinfo = request.url.match(
            /^https:\/\/pcw-api\.iqiyi\.com\/video\/video\/baseinfo\/(\d+)$/,
          );
          const recorded = baseinfo && (fixture.baseinfo as Record<string, unknown>)[baseinfo[1]!];
          if (recorded) {
            return jsonResponse(request.url, recorded);
          }
          throw new Error(`Unexpected request: ${request.url}`);
        },
      });

      expect(fixture.html.indexOf('"albumId":732669800')).toBeGreaterThan(-1);
      const canonicalId = await iqiyiAdapter.canonicalize(
        fixture.pageUrl.replace("//m.", "//www."),
        outbound,
      );
      expect(canonicalId).toBe(id);

      const collection = await iqiyiAdapter.fetchCollection(canonicalId, outbound);
      expect(collection).toMatchObject({
        status: "found",
        info: { canonicalId: id, title, year, mediaType: "movie", featureEpisodeCount: 1 },
      });
    },
  );

  test("rejects unparseable URLs, SPA shells missing albumId/qipuId, 404s, and propagates transient errors", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        if (request.url === "https://m.iqiyi.com/v_spashell00.html") {
          return htmlResponse(
            request.url,
            "<!doctype html><html><head><title>爱奇艺-在线视频网站</title></head><body><div id='app'></div></body></html>",
          );
        }
        if (request.url === "https://www.iqiyi.com/a_missing404.html") {
          return htmlResponse(request.url, "Not Found", 404);
        }
        if (request.url === "https://m.iqiyi.com/v_deletedvid.html") {
          return htmlResponse(request.url, `<script>var x={"qipuId":999999900};</script>`);
        }
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/999999900") {
          return jsonResponse(request.url, {
            code: "A00001",
            data: "参数错误",
            errMsg: "video not found",
          });
        }
        if (request.url === "https://m.iqiyi.com/v_transient503.html") {
          return htmlResponse(request.url, "Service Unavailable", 503);
        }
        if (request.url === "https://www.iqiyi.com/a_timeout000.html") {
          throw new Error("ETIMEDOUT");
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const invalidInputs = [
      "",
      "   ",
      "123",
      "000000",
      "012345678",
      "ss34430",
      "not-a-valid-id",
      "https://www.iqiyi.com/u/123456",
      "https://www.iqiyi.com/kszt/topic.html",
      "https://so.iqiyi.com/so/q_test",
      "https://evil.example.com/a_1fkgtbddd2x.html",
      "https://evil.example.com/v_xkt6z3z798.html",
      "https://v.qq.com/x/cover/mzc002007knmh3g.html",
      "ftp://www.iqiyi.com/a_1fkgtbddd2x.html",
    ];

    for (const raw of invalidInputs) {
      expect(parseIqiyiInput(raw)).toBeNull();
      await expect(iqiyiAdapter.canonicalize(raw, outbound)).rejects.toBeInstanceOf(
        InvalidNativeIdError,
      );
    }

    await expect(
      iqiyiAdapter.canonicalize("https://www.iqiyi.com/v_spashell00.html", outbound),
    ).rejects.toBeInstanceOf(InvalidNativeIdError);
    await expect(
      iqiyiAdapter.canonicalize("https://www.iqiyi.com/a_missing404.html", outbound),
    ).rejects.toBeInstanceOf(InvalidNativeIdError);
    await expect(
      iqiyiAdapter.canonicalize("https://www.iqiyi.com/v_deletedvid.html", outbound),
    ).rejects.toBeInstanceOf(InvalidNativeIdError);
    await expect(
      iqiyiAdapter.canonicalize("https://www.iqiyi.com/v_transient503.html", outbound),
    ).rejects.toBeInstanceOf(AdapterTransientError);
    await expect(
      iqiyiAdapter.canonicalize("https://www.iqiyi.com/a_timeout000.html", outbound),
    ).rejects.toBeInstanceOf(AdapterTransientError);
  });

  test("registers iqiyiAdapter at Tier 3 in createDefaultAdapterRegistry()", () => {
    const registry = createDefaultAdapterRegistry();
    const adapter = registry.get("iqiyi");
    expect(adapter).toBeDefined();
    expect(adapter?.tier).toBe(3);
    expect(adapter && isTier2Adapter(adapter)).toBe(true);
    expect(adapter && isTier3Adapter(adapter)).toBe(true);
    expect(registry.listByMinTier(2).map((a) => a.namespace)).toContain("iqiyi");
    expect(registry.listByMinTier(3).map((a) => a.namespace)).toContain("iqiyi");
  });

  test("fetches TV album metadata, paginates epsodelist (size=50), filters contentType === 1, and uses firstVideo.period over data.period", async () => {
    const page1FeatureCount = 50;
    const page2FeatureCount = 12;

    const makePageEpisodes = (startOrder: number, count: number, includeTrailers: boolean) => {
      const list: Array<Record<string, unknown>> = [];
      for (let i = 0; i < count; i += 1) {
        const order = startOrder + i;
        list.push({
          tvId: 3493131456000000 + order * 100,
          order,
          name: `狂飙第${order}集`,
          shortTitle: `第${order}集`,
          contentType: 1,
          duration: "45:12",
          period: "2023-01-14",
          effective: true,
        });
      }
      if (includeTrailers) {
        list.push({
          tvId: 999900000100,
          order: 999,
          name: "狂飙第1集预告",
          shortTitle: "预告",
          contentType: 3,
          duration: "01:30",
          period: "2023-01-13",
          effective: true,
        });
        list.push({
          tvId: 999900000200,
          order: 1000,
          name: "幕后花絮",
          shortTitle: "花絮",
          contentType: 5,
          duration: 120,
          period: "2023-01-15",
          effective: true,
        });
      }
      return list;
    };

    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("iqiyi");

        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/5328486914190101") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              albumId: 5328486914190101,
              name: "狂飙",
              englishName: "The Knockout",
              channelId: 2,
              videoCount: 62,
              latestOrder: 62,
              // Latest episode date (must NOT win over firstVideo.period)
              period: "2026-09-21",
              publishTime: 1673625600000,
              firstVideo: {
                tvId: 3493131456125200,
                period: "2023-01-14",
              },
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=5328486914190101&page=1&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              total: 64,
              // The live API says false on every page; total decides whether to read on.
              hasMore: false,
              epsodelist: makePageEpisodes(1, page1FeatureCount, true),
              updateprevuelist: [{ tvId: 888800000100, contentType: 3, name: "更新预告" }],
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=5328486914190101&page=2&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              total: 64,
              hasMore: false,
              epsodelist: makePageEpisodes(51, page2FeatureCount, true),
            },
          });
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const result = await iqiyiAdapter.fetchCollection("5328486914190101", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") {
      return;
    }

    expect(result.info.namespace).toBe("iqiyi");
    expect(result.info.canonicalId).toBe("5328486914190101");
    expect(result.info.title).toBe("狂飙");
    expect(result.info.aliases).toContain("The Knockout");
    expect(result.info.year).toBe(2023);
    expect(result.info.mediaType).toBe("tv");
    expect(result.info.featureEpisodeCount).toBe(62);
    expect(result.info.featureEpisodes).toHaveLength(62);
    expect(result.info.featureEpisodes[0]).toMatchObject({
      index: 1,
      nativeEpisodeId: "3493131456000100",
      title: "第1集",
      durationSeconds: 2712,
      airDate: "2023-01-14",
    });
    expect(result.info.featureEpisodes[61]).toMatchObject({
      index: 62,
      nativeEpisodeId: "3493131456006200",
      title: "第62集",
    });
    expect(result.info.externalIds).toBeUndefined();
  });

  test("keeps paging by total when long albums report hasMore: false on every page", async () => {
    const pages: Record<number, number[]> = {
      1: Array.from({ length: 50 }, (_, i) => i + 1),
      2: Array.from({ length: 50 }, (_, i) => i + 51),
      3: Array.from({ length: 20 }, (_, i) => i + 101),
    };
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/202861101") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: { albumId: 202861101, name: "航海王", channelId: 4 },
          });
        }
        const match = /avlistinfo\?aid=202861101&page=(\d+)&size=50$/.exec(request.url);
        const orders = match ? pages[Number(match[1])] : undefined;
        if (orders) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              total: 120,
              hasMore: false,
              epsodelist: orders.map((order) => ({
                tvId: 202861100 + order,
                order,
                name: `第${order}集`,
                contentType: 1,
              })),
            },
          });
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const result = await iqiyiAdapter.fetchCollection("202861101", outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") {
      return;
    }
    expect(result.info.featureEpisodeCount).toBe(120);
    expect(result.info.featureEpisodes[119]).toMatchObject({ index: 120, title: "第120集" });
  });

  describe("episode numbers from avlistinfo `order`", () => {
    async function fetchWithOrders(orders: number[]) {
      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/204166101") {
            return jsonResponse(request.url, {
              code: "A00000",
              data: { albumId: 204166101, name: "熊出没全集", channelId: 15 },
            });
          }
          if (request.url.includes("avlistinfo?aid=204166101&page=1&")) {
            return jsonResponse(request.url, {
              code: "A00000",
              data: {
                total: orders.length,
                epsodelist: orders.map((order, i) => ({
                  tvId: 438724200 + i * 100,
                  order,
                  name: `熊出没全集 第${order}集`,
                  contentType: 1,
                })),
              },
            });
          }
          throw new Error(`Unexpected request: ${request.url}`);
        },
      });
      const result = await iqiyiAdapter.fetchCollection("204166101", outbound);
      if (result.status !== "found") {
        throw new Error(`expected found, got ${result.status}`);
      }
      return result.info;
    }

    test("a taken-down episode leaves a gap in the numbers, so the count is unknown", async () => {
      // Live 熊出没全集 (204166101): …522, 524… after 第523集 went offline.
      const info = await fetchWithOrders([521, 522, 524, 525]);
      expect(info.featureEpisodeCount).toBeNull();
      expect(info.featureEpisodes.map((ep) => [ep.index, ep.title])).toEqual([
        [1, "熊出没全集 第521集"],
        [2, "熊出没全集 第522集"],
        [3, "熊出没全集 第524集"],
        [4, "熊出没全集 第525集"],
      ]);
    });

    test("distinct numbers are sorted; an album numbered from N without gaps keeps its count", async () => {
      const info = await fetchWithOrders([42, 41, 43]);
      expect(info.featureEpisodeCount).toBe(3);
      expect(info.featureEpisodes.map((ep) => [ep.index, ep.title])).toEqual([
        [1, "熊出没全集 第41集"],
        [2, "熊出没全集 第42集"],
        [3, "熊出没全集 第43集"],
      ]);
    });

    test("all-zero or shared numbers declare no numbering, so the API order stands", async () => {
      for (const orders of [
        [0, 0, 0],
        [7, 7, 7],
      ]) {
        const info = await fetchWithOrders(orders);
        expect(info.featureEpisodeCount).toBe(3);
        expect(info.featureEpisodes.map((ep) => ep.nativeEpisodeId)).toEqual([
          "438724200",
          "438724300",
          "438724400",
        ]);
      }
    });
  });

  test("a tv read from a genre channel (纪录片, 动漫, 儿童) says so; 电影 and 电视剧 do not (#227)", async () => {
    // 名侦探柯南：绀青之拳 (4360877500) as video/baseinfo answered on 2026-11-30, trimmed.
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const id = request.url.match(/baseinfo\/(\d+)$/)![1]!;
        const channelId = Number(id.slice(-4, -2));
        return jsonResponse(request.url, {
          code: "A00000",
          data: {
            tvId: Number(id),
            albumId: Number(id),
            name: "名侦探柯南：绀青之拳",
            channelId,
            videoType: "PPC",
            payMark: 7,
            contentType: 1,
            videoCount: 1,
            duration: "01:49:11",
            period: "2019-04-12",
          },
        });
      },
    });
    const read = async (channelId: number) => {
      const id = `43608775${String(channelId).padStart(2, "0")}00`;
      const result = await iqiyiAdapter.fetchCollection(id, outbound);
      return result.status === "found" ? result.info : null;
    };
    for (const channelId of [3, 4, 15]) {
      expect(await read(channelId), `channel ${channelId}`).toMatchObject({
        mediaType: "tv",
        mediaTypeFromGenre: true,
        featureEpisodes: [{ durationSeconds: 6551 }],
      });
    }
    for (const channelId of [1, 2]) {
      expect(await read(channelId), `channel ${channelId}`).not.toHaveProperty(
        "mediaTypeFromGenre",
      );
    }
  });

  test("prefers firstVideo.period, falls back to CST publishTime, and returns null year/episodeCount when missing on TV", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        // Long-running anime: data.period is 2026-09-21, firstVideo.period is 1999-10-20
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/202861101") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              albumId: 202861101,
              name: "航海王",
              channelId: 4,
              period: "2026-09-21",
              publishTime: 940348800000,
              firstVideo: { period: "1999-10-20" },
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=202861101&page=1&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              hasMore: false,
              epsodelist: [
                { tvId: 202861100, order: 1, name: "第1集", contentType: 1, duration: 1440 },
              ],
            },
          });
        }

        // Missing firstVideo.period -> falls back to publishTime (Jan 1 00:00 CST = 2022-12-31T16:00:00Z -> 2023!)
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/300000001") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              albumId: 300000001,
              name: "新年档综艺",
              channelId: 6,
              period: "2025-12-31",
              publishTime: 1672502400000, // 2023-01-01T00:00:00+08:00
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=300000001&page=1&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              hasMore: false,
              epsodelist: [
                { tvId: 300000100, order: 1, name: "第1期", contentType: 1 },
                { tvId: 300000200, order: 2, name: "第2期", contentType: 1 },
              ],
            },
          });
        }

        // Missing BOTH firstVideo.period and publishTime (even though data.period exists!), plus trailer-only epsodelist
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/400000001") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              albumId: 400000001,
              name: "待播纪录片",
              channelId: 3,
              period: "2026-06-01",
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=400000001&page=1&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              hasMore: false,
              epsodelist: [{ tvId: 400000100, order: 1, name: "先导预告", contentType: 3 }],
            },
          });
        }

        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const onePiece = await iqiyiAdapter.fetchCollection("202861101", outbound);
    expect(onePiece).toMatchObject({
      status: "found",
      info: {
        title: "航海王",
        year: 1999,
        mediaType: "tv",
        featureEpisodeCount: 1,
      },
    });

    const variety = await iqiyiAdapter.fetchCollection("300000001", outbound);
    expect(variety).toMatchObject({
      status: "found",
      info: {
        title: "新年档综艺",
        year: 2023,
        mediaType: "tv",
        featureEpisodeCount: 2,
      },
    });

    const missingMetadata = await iqiyiAdapter.fetchCollection("400000001", outbound);
    expect(missingMetadata).toMatchObject({
      status: "found",
      info: {
        title: "待播纪录片",
        year: null,
        mediaType: "tv",
        featureEpisodeCount: null,
        featureEpisodes: [],
      },
    });
  });

  test("one film's album takes its release year from publishTime, not the later listing day; a series keeps its first episode's (#582)", async () => {
    // 名侦探柯南：侦探们的镇魂歌 (212389401) as album/baseinfo and avlistinfo answered on 2026-12-27, trimmed.
    const read = async (
      album: Record<string, unknown> = {},
      episodes: Record<string, unknown>[] = [{}],
    ) => {
      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          const data = request.url.includes("/avlistinfo")
            ? {
                total: episodes.length,
                hasMore: false,
                epsodelist: episodes.map((episode, i) => ({
                  tvId: 566433700 + i * 100,
                  order: i + 1,
                  name: "名侦探柯南：侦探们的镇魂歌",
                  contentType: 1,
                  duration: "01:51:04",
                  period: "2016-11-01",
                  publishTime: 1478831231000,
                  ...episode,
                })),
              }
            : {
                albumId: 212389401,
                name: "名侦探柯南：侦探们的镇魂歌",
                channelId: 4,
                videoCount: 1,
                latestOrder: 1,
                period: "2016-11-01",
                publishTime: 1145030400000, // 2006-04-15T00:00:00+08:00
                firstVideo: { tvId: 566433700, period: "2016-11-01" },
                ...album,
              };
          return jsonResponse(request.url, { code: "A00000", data });
        },
      });
      const result = await iqiyiAdapter.fetchCollection("212389401", outbound);
      return result.status === "found" ? result.info : null;
    };

    expect(await read()).toMatchObject({
      year: 2006,
      mediaType: "tv",
      mediaTypeFromGenre: true,
      featureEpisodeCount: 1,
    });
    expect(await read({ channelId: 1 })).toMatchObject({ year: 2006, mediaType: "movie" });

    // Not one film: several entries, an episode-length one, or a channel that says it is a series.
    expect(await read({}, [{}, {}])).toMatchObject({ year: 2016, featureEpisodeCount: 2 });
    expect(await read({}, [{ duration: "52:27" }])).toMatchObject({ year: 2016 });
    for (const channelId of [2, 6]) {
      expect(await read({ channelId }), `channel ${channelId}`).toMatchObject({ year: 2016 });
    }
    // A film whose album has no earlier date keeps its own year, so another year's work still differs.
    expect(await read({ publishTime: 1478831231000 })).toMatchObject({ year: 2016 });
    expect(await read({ publishTime: 1514736000000 })).toMatchObject({ year: 2016 });
    expect(await read({ publishTime: undefined })).toMatchObject({ year: 2016 });
  });

  test("fetches movie metadata via video/video/baseinfo for 00-suffix IDs and A00001 album fallbacks", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("iqiyi");

        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/923452300") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 923452300,
              albumId: 923452300,
              name: "流浪地球",
              englishName: "The Wandering Earth",
              channelId: 1,
              period: "2019-02-05",
              publishTime: 1549296000000,
              videoCount: 1,
              contentType: 1,
              duration: 7500,
            },
          });
        }

        // Movie without period -> uses publishTime CST year
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/7292991076670500") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 7292991076670500,
              albumId: 7292991076670500,
              name: "流浪地球2",
              channelId: 1,
              publishTime: 1674316800000, // 2023-01-22T00:00:00+08:00
              contentType: 1,
              duration: "02:53:00",
            },
          });
        }

        // Non-00 ID where album/baseinfo returns A00001 -> falls back to video/video/baseinfo
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/555555555") {
          return jsonResponse(request.url, {
            code: "A00001",
            data: "参数错误",
            errMsg: "album not found",
          });
        }
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/555555555") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 555555555,
              albumId: 555555555,
              name: "特辑电影",
              channelId: 1,
              period: "2024-05-01",
              contentType: 1,
              duration: 5400,
            },
          });
        }

        // Single TV episode tvId ending in 00 whose albumId points to a different album -> not a collection
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/3493131456125200") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 3493131456125200,
              albumId: 5328486914190101,
              name: "狂飙第1集",
              channelId: 2,
              period: "2023-01-14",
              contentType: 1,
            },
          });
        }

        // Movie missing release year and non-feature trailer contentType -> null year & null count
        if (request.url === "https://pcw-api.iqiyi.com/video/video/baseinfo/888888800") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              tvId: 888888800,
              albumId: 888888800,
              name: "未上映电影预告",
              channelId: 1,
              contentType: 3,
            },
          });
        }

        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const movie = await iqiyiAdapter.fetchCollection("923452300", outbound);
    expect(movie).toMatchObject({
      status: "found",
      info: {
        namespace: "iqiyi",
        canonicalId: "923452300",
        title: "流浪地球",
        year: 2019,
        mediaType: "movie",
        featureEpisodeCount: 1,
        featureEpisodes: [
          {
            index: 1,
            nativeEpisodeId: "923452300",
            title: "流浪地球",
            durationSeconds: 7500,
            airDate: "2019-02-05",
          },
        ],
      },
    });
    if (movie.status === "found") {
      expect(movie.info.aliases).toContain("The Wandering Earth");
    }
    // 00-suffix movie goes directly to video/video/baseinfo without hitting album/album/baseinfo
    expect(
      outbound.httpRequests.some((r) => r.url.includes("album/album/baseinfo/923452300")),
    ).toBe(false);

    const movie2 = await iqiyiAdapter.fetchCollection("7292991076670500", outbound);
    expect(movie2).toMatchObject({
      status: "found",
      info: {
        title: "流浪地球2",
        year: 2023,
        mediaType: "movie",
        featureEpisodeCount: 1,
        featureEpisodes: [{ index: 1, durationSeconds: 10380 }],
      },
    });

    const fallbackMovie = await iqiyiAdapter.fetchCollection("555555555", outbound);
    expect(fallbackMovie).toMatchObject({
      status: "found",
      info: {
        canonicalId: "555555555",
        title: "特辑电影",
        year: 2024,
        mediaType: "movie",
        featureEpisodeCount: 1,
      },
    });

    const singleEpisodeId = await iqiyiAdapter.fetchCollection("3493131456125200", outbound);
    expect(singleEpisodeId).toMatchObject({
      status: "not_found",
      reason: "not_a_collection_id",
    });

    const movieTrailerOnly = await iqiyiAdapter.fetchCollection("888888800", outbound);
    expect(movieTrailerOnly).toMatchObject({
      status: "found",
      info: {
        title: "未上映电影预告",
        year: null,
        mediaType: "movie",
        featureEpisodeCount: null,
        featureEpisodes: [],
      },
    });
  });

  test("maps A00001 to not_found and 5xx/429/timeout/invalid-json/avlistinfo errors to transient_error", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        if (request.url.includes("/999999900")) {
          return jsonResponse(request.url, {
            code: "A00001",
            data: "参数错误",
            errMsg: "video not found",
          });
        }
        if (request.url.includes("/999999901")) {
          return jsonResponse(request.url, {
            code: "A00001",
            data: "参数错误",
            errMsg: "album not found",
          });
        }
        if (request.url.includes("/503000001")) {
          return { status: 503, headers: {}, body: "Service Unavailable", url: request.url };
        }
        if (request.url.includes("/429000000")) {
          return { status: 429, headers: {}, body: "Too Many Requests", url: request.url };
        }
        if (request.url.includes("/408000001")) {
          throw new Error("ETIMEDOUT connecting to pcw-api.iqiyi.com");
        }
        if (request.url.includes("/500100001")) {
          return jsonResponse(request.url, { code: "Q00304", errMsg: "busy" });
        }
        if (request.url.includes("/500200001")) {
          return { status: 200, headers: {}, body: "<html>blocked</html>", url: request.url };
        }
        if (request.url === "https://pcw-api.iqiyi.com/album/album/baseinfo/600000001") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              albumId: 600000001,
              name: "分页故障剧",
              channelId: 2,
              firstVideo: { period: "2024-01-01" },
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=600000001&page=1&size=50"
        ) {
          return jsonResponse(request.url, {
            code: "A00000",
            data: {
              hasMore: true,
              epsodelist: [{ tvId: 600000100, order: 1, name: "第1集", contentType: 1 }],
            },
          });
        }
        if (
          request.url ===
          "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=600000001&page=2&size=50"
        ) {
          return { status: 502, headers: {}, body: "Bad Gateway", url: request.url };
        }
        throw new Error(`Unexpected URL: ${request.url}`);
      },
    });

    expect((await iqiyiAdapter.fetchCollection("bad-id", outbound)).status).toBe("not_found");
    expect((await iqiyiAdapter.fetchCollection("999999900", outbound)).status).toBe("not_found");
    expect((await iqiyiAdapter.fetchCollection("999999901", outbound)).status).toBe("not_found");

    expect((await iqiyiAdapter.fetchCollection("503000001", outbound)).status).toBe(
      "transient_error",
    );
    expect((await iqiyiAdapter.fetchCollection("429000000", outbound)).status).toBe(
      "transient_error",
    );
    expect((await iqiyiAdapter.fetchCollection("408000001", outbound)).status).toBe(
      "transient_error",
    );
    expect((await iqiyiAdapter.fetchCollection("500100001", outbound)).status).toBe(
      "transient_error",
    );
    expect((await iqiyiAdapter.fetchCollection("500200001", outbound)).status).toBe(
      "transient_error",
    );
    expect((await iqiyiAdapter.fetchCollection("600000001", outbound)).status).toBe(
      "transient_error",
    );
  });
});

describe("iQIYI Tier 3 search (#30)", () => {
  test("searches search.video.iqiyi.com/o, filters siteId === 'iqiyi', maps TV & movie channels, parses releaseDate & itemTotalNumber, and deduplicates by canonicalId", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        expect(request.kind).toBe("platform");
        expect(request.namespace).toBe("iqiyi");
        expect(request.method).toBe("GET");

        const url = new URL(request.url);
        expect(url.origin + url.pathname).toBe("https://search.video.iqiyi.com/o");
        expect(url.searchParams.get("if")).toBe("html5");
        expect(url.searchParams.get("key")).toBe("流浪地球");
        expect(url.searchParams.get("pageNum")).toBe("1");
        expect(url.searchParams.get("pageSize")).toBe("10");
        expect(url.searchParams.get("site")).toBe("iqiyi");

        return jsonResponse(request.url, {
          code: "A00000",
          data: {
            code: 0,
            docinfos: [
              // Valid iQIYI movie (00-suffix)
              {
                qipu_id: 923452300,
                albumDocInfo: {
                  albumId: 923452300,
                  qipu_id: 923452300,
                  albumTitle: "流浪地球",
                  albumEnglishTitle: "The Wandering Earth",
                  channel: "电影,1",
                  releaseDate: "20190205",
                  itemTotalNumber: 1,
                  albumLink: "https://www.iqiyi.com/v_19rrfe142o.html",
                  siteId: "iqiyi",
                },
              },
              // Duplicate albumId -> must be deduplicated
              {
                qipu_id: 923452300,
                albumDocInfo: {
                  albumId: 923452300,
                  albumTitle: "流浪地球（重复）",
                  channel: "电影,1",
                  releaseDate: "20190205",
                  itemTotalNumber: 1,
                  siteId: "iqiyi",
                },
              },
              // Third-party siteId (qq / youku) -> must be excluded
              {
                qipu_id: 888888801,
                albumDocInfo: {
                  albumId: 888888801,
                  albumTitle: "流浪地球（腾讯站外）",
                  channel: "电影,1",
                  releaseDate: "20190205",
                  itemTotalNumber: 1,
                  siteId: "qq",
                },
              },
              // Valid iQIYI documentary TV series using qipu_id fallback
              {
                qipu_id: 4606537651261201,
                albumDocInfo: {
                  qipu_id: 4606537651261201,
                  albumTitle: "流浪地球 幕后纪录片",
                  channel: "纪录片,3",
                  releaseDate: "20250626",
                  itemTotalNumber: 10,
                  albumLink: "http://www.iqiyi.com/a_18schl0p4sd.html",
                  siteId: "iqiyi",
                },
              },
              // Valid iQIYI TV drama with parent docinfo qipu_id fallback
              {
                qipu_id: 5328486914190101,
                albumDocInfo: {
                  albumTitle: "狂飙",
                  albumEnglishTitle: "The Knockout",
                  channel: "电视剧,2",
                  releaseDate: "2023-01-14",
                  itemTotalNumber: "39",
                  albumLink: "https://www.iqiyi.com/a_1fkgtbddd2x.html",
                  siteId: "iqiyi",
                },
              },
              // Anime / Variety / Unrecognized channel + missing year & zero itemTotalNumber
              {
                albumDocInfo: {
                  albumId: 202861101,
                  albumTitle: "航海王",
                  channel: "动漫,4",
                  releaseDate: "19991020",
                  itemTotalNumber: 1100,
                  siteId: "iqiyi",
                },
              },
              {
                albumDocInfo: {
                  albumId: 300000001,
                  albumTitle: "快乐综艺",
                  channel: "综艺,6",
                  releaseDate: "",
                  itemTotalNumber: 0,
                  siteId: "iqiyi",
                },
              },
              {
                albumDocInfo: {
                  albumId: 2380527423901501,
                  albumTitle: "流浪地球解说",
                  channel: "原创,27",
                  releaseDate: "",
                  itemTotalNumber: 8,
                  siteId: "iqiyi",
                },
              },
              // Invalid albumId (too short / zero) -> must be skipped
              {
                albumDocInfo: {
                  albumId: 0,
                  albumTitle: "无效合集",
                  channel: "电视剧,2",
                  siteId: "iqiyi",
                },
              },
            ],
          },
        });
      },
    });

    if (!isTier3Adapter(iqiyiAdapter)) {
      throw new Error("Expected iqiyiAdapter to implement Tier 3 search");
    }

    const result = await iqiyiAdapter.search({ title: "流浪地球" }, outbound);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") {
      return;
    }

    expect(outbound.httpRequests).toHaveLength(1);
    expect(result.candidates).toEqual([
      {
        canonicalId: "923452300",
        title: "流浪地球",
        originalTitle: "The Wandering Earth",
        year: 2019,
        mediaType: "movie",
        episodeCount: 1,
        url: "https://www.iqiyi.com/v_19rrfe142o.html",
      },
      {
        canonicalId: "4606537651261201",
        title: "流浪地球 幕后纪录片",
        year: 2025,
        mediaType: "tv",
        episodeCount: 10,
        url: "http://www.iqiyi.com/a_18schl0p4sd.html",
      },
      {
        canonicalId: "5328486914190101",
        title: "狂飙",
        originalTitle: "The Knockout",
        year: 2023,
        mediaType: "tv",
        episodeCount: 39,
        url: "https://www.iqiyi.com/a_1fkgtbddd2x.html",
      },
      {
        canonicalId: "202861101",
        title: "航海王",
        year: 1999,
        mediaType: "tv",
        episodeCount: 1100,
      },
      {
        canonicalId: "300000001",
        title: "快乐综艺",
        year: null,
        mediaType: "tv",
        episodeCount: null,
      },
      {
        canonicalId: "2380527423901501",
        title: "流浪地球解说",
        year: null,
        mediaType: null,
        episodeCount: 8,
      },
    ]);
  });

  test("maps empty search results and blank queries cleanly to { status: 'ok', candidates: [] } and respects page & limit", async () => {
    const emptyOutbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        const key = url.searchParams.get("key");
        if (key === "空数组") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: { code: 0, docinfos: [] },
          });
        }
        if (key === "无docinfos字段") {
          // Empirically observed iQIYI empty-result envelope: code "A00000", data without docinfos/code
          return jsonResponse(request.url, {
            code: "A00000",
            data: { result_num: 0 },
          });
        }
        if (key === "nullData") {
          return jsonResponse(request.url, {
            code: "A00000",
            data: null,
          });
        }
        throw new Error(`Unexpected search query: ${key}`);
      },
    });

    // Blank query makes zero outbound requests
    expect(await iqiyiAdapter.search({ title: "   " }, emptyOutbound)).toEqual({
      status: "ok",
      candidates: [],
    });
    expect(emptyOutbound.httpRequests).toHaveLength(0);

    expect(await iqiyiAdapter.search({ title: "空数组" }, emptyOutbound)).toEqual({
      status: "ok",
      candidates: [],
    });
    expect(await iqiyiAdapter.search({ title: "无docinfos字段" }, emptyOutbound)).toEqual({
      status: "ok",
      candidates: [],
    });
    expect(await iqiyiAdapter.search({ title: "nullData" }, emptyOutbound)).toEqual({
      status: "ok",
      candidates: [],
    });

    const pagedOutbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        expect(url.searchParams.get("pageNum")).toBe("2");
        expect(url.searchParams.get("pageSize")).toBe("2");
        return jsonResponse(request.url, {
          code: "A00000",
          data: {
            code: 0,
            docinfos: [
              {
                albumDocInfo: {
                  albumId: 100000101,
                  albumTitle: "剧A",
                  channel: "电视剧,2",
                  releaseDate: "20240101",
                  itemTotalNumber: 24,
                  siteId: "iqiyi",
                },
              },
              {
                albumDocInfo: {
                  albumId: 100000201,
                  albumTitle: "剧B",
                  channel: "电视剧,2",
                  releaseDate: "20240201",
                  itemTotalNumber: 30,
                  siteId: "iqiyi",
                },
              },
              {
                albumDocInfo: {
                  albumId: 100000301,
                  albumTitle: "剧C",
                  channel: "电视剧,2",
                  releaseDate: "20240301",
                  itemTotalNumber: 12,
                  siteId: "iqiyi",
                },
              },
            ],
          },
        });
      },
    });

    const limited = await iqiyiAdapter.search({ title: "剧", page: 2, limit: 2 }, pagedOutbound);
    expect(limited.status).toBe("ok");
    if (limited.status === "ok") {
      expect(limited.candidates.map((c) => c.canonicalId)).toEqual(["100000101", "100000201"]);
    }
  });

  test("maps 5xx, 429 (with retry-after), timeouts, invalid JSON, non-A00000, and non-zero data.code to transient_error", async () => {
    const scenarios: Array<{
      label: string;
      handler: () => ExternalHttpResponse | Promise<ExternalHttpResponse>;
      expectedReasonPattern: RegExp;
      expectedRetryAfterMs?: number;
    }> = [
      {
        label: "http 503 upstream failure",
        handler: () => ({
          status: 503,
          headers: {},
          body: "Service Unavailable",
          url: "https://search.video.iqiyi.com/o",
        }),
        expectedReasonPattern: /503/,
      },
      {
        label: "http 429 rate limited with retry-after",
        handler: () => ({
          status: 429,
          headers: { "retry-after": "45" },
          body: "Too Many Requests",
          url: "https://search.video.iqiyi.com/o",
        }),
        expectedReasonPattern: /429/,
        expectedRetryAfterMs: 45_000,
      },
      {
        label: "network timeout",
        handler: async () => {
          throw new Error("ETIMEDOUT connecting to search.video.iqiyi.com");
        },
        expectedReasonPattern: /ETIMEDOUT/,
      },
      {
        label: "invalid JSON body",
        handler: () => ({
          status: 200,
          headers: { "content-type": "text/html" },
          body: "<html>gateway error</html>",
          url: "https://search.video.iqiyi.com/o",
        }),
        expectedReasonPattern: /invalid_json/,
      },
      {
        label: "non-A00000 top-level code",
        handler: () =>
          jsonResponse("https://search.video.iqiyi.com/o", {
            code: "Q00304",
            msg: "service busy",
          }),
        expectedReasonPattern: /Q00304/,
      },
      {
        label: "non-zero nested data.code",
        handler: () =>
          jsonResponse("https://search.video.iqiyi.com/o", {
            code: "A00000",
            data: { code: -1, docinfos: [] },
          }),
        expectedReasonPattern: /data_code_-1/,
      },
    ];

    for (const scenario of scenarios) {
      const outbound = createFakeOutboundClient({
        fetchExternal: scenario.handler,
      });
      const result = await iqiyiAdapter.search({ title: "狂飙" }, outbound);
      expect(result.status, scenario.label).toBe("transient_error");
      if (result.status === "transient_error") {
        expect(result.reason, scenario.label).toMatch(scenario.expectedReasonPattern);
        if (scenario.expectedRetryAfterMs !== undefined) {
          expect(result.retryAfterMs, scenario.label).toBe(scenario.expectedRetryAfterMs);
        }
      }
    }
  });

  test("search: a keyword iQIYI refuses is neither a failure to retry nor an empty result (#652)", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) =>
        jsonResponse(request.url, { data: " search key is invalid ", code: "A00004" }),
    });
    expect(await iqiyiAdapter.search({ title: "编辑部的故事" }, outbound)).toEqual({
      status: "refused",
      reason: "iqiyi_code_A00004",
    });
  });

  test("search prefers the current qipu_id over an old album's legacy albumId (#130)", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (request) =>
        jsonResponse(request.url, {
          code: "A00000",
          data: {
            docinfos: [
              {
                qipu_id: 151646701,
                albumDocInfo: {
                  albumId: 616467,
                  qipu_id: 151646701,
                  albumTitle: "爱情公寓4",
                  channel: "电视剧,2",
                  siteId: "iqiyi",
                },
              },
            ],
          },
        }),
    });
    const result = await iqiyiAdapter.search({ title: "爱情公寓" }, outbound);
    expect(result.status === "ok" && result.candidates.map((c) => c.canonicalId)).toEqual([
      "151646701",
    ]);
  });

  test("variety: an album with no list episodes falls back to the signed source selector", async () => {
    const item = (qipu: number, phase: string, title: string, mark = 0) => ({
      qipu_id: qipu,
      phase_title: phase,
      title,
      mark_type_show: mark,
      publish_date: "20250607",
    });
    const { outbound, signed } = varietyAlbumStub([
      {
        title: "2025",
        data: [
          item(1, "发布会", "明星制作人齐立FLAG"),
          item(2, "第1期上", "第1期上 超燃魔王秀"),
          item(3, "第1期下", "第1期下 莆田Rap"),
          item(4, "第1期纯享", "第1期纯享 说唱OG"),
          item(5, "第2期上", "下期预告", 17),
          item(6, "第2期上", "第2期上 锐评刘海哥"),
        ],
      },
    ]);

    const result = await iqiyiAdapter.fetchCollection(VARIETY_ALBUM_ID, outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.featureEpisodes).toEqual([
      {
        index: 1,
        nativeEpisodeId: "2",
        title: "第1期上",
        longTitle: "第1期上 超燃魔王秀",
        airDate: "2025-06-07",
      },
      {
        index: 2,
        nativeEpisodeId: "3",
        title: "第1期下",
        longTitle: "第1期下 莆田Rap",
        airDate: "2025-06-07",
      },
      {
        index: 3,
        nativeEpisodeId: "6",
        title: "第2期上",
        longTitle: "第2期上 锐评刘海哥",
        airDate: "2025-06-07",
      },
    ]);
    expect(signed()!.get("entity_id")).toBe("1920084229702900");
    expect(signed()!.get("sign")).toMatch(/^[0-9A-F]{32}$/);
  });

  test("reads each video's length for a variety album of a few parts, as the selector lists none (#613)", async () => {
    const videos = [
      {
        data: [
          { qipu_id: 2844179286609600, phase_title: "北京春晚(上)", publish_date: "20260217" },
          { qipu_id: 4164544271946500, phase_title: "北京春晚(中)", publish_date: "20260217" },
          { qipu_id: 8641431867950600, phase_title: "北京春晚(下)", publish_date: "20260217" },
        ],
      },
    ];
    const durations = {
      "2844179286609600": "01:23:38",
      "4164544271946500": "01:27:56",
      "8641431867950600": "01:20:53",
    };
    const seconds = async (stub: ReturnType<typeof varietyAlbumStub>) => {
      const result = await iqiyiAdapter.fetchCollection(VARIETY_ALBUM_ID, stub.outbound);
      return result.status === "found"
        ? result.info.featureEpisodes.map((ep) => ep.durationSeconds)
        : result.status;
    };
    expect(await seconds(varietyAlbumStub(videos, durations))).toEqual([5018, 5276, 4853]);
    // A length iQIYI doesn't give stays unknown; a failed request is retried.
    const unknown = { ...durations, "4164544271946500": "" };
    expect(await seconds(varietyAlbumStub(videos, unknown))).toEqual([5018, undefined, 4853]);
    const down = { ...durations, "4164544271946500": "down" };
    expect(await seconds(varietyAlbumStub(videos, down))).toBe("transient_error");
    // An API error comes with HTTP 200; only a video iQIYI says is gone has no length to give.
    const busy = { ...durations, "4164544271946500": "code:Q00304" };
    expect(await seconds(varietyAlbumStub(videos, busy))).toBe("transient_error");
    const gone = { ...durations, "4164544271946500": "code:A00004" };
    expect(await seconds(varietyAlbumStub(videos, gone))).toEqual([5018, undefined, 4853]);
  });

  test("variety: a source-selector page URL off iQIYI is not fetched", async () => {
    const { outbound } = varietyAlbumStub("https://evil.example/page");
    const result = await iqiyiAdapter.fetchCollection(VARIETY_ALBUM_ID, outbound);
    expect(result.status).toBe("transient_error");
    expect(outbound.httpRequests.some((r) => r.url.includes("evil.example"))).toBe(false);
  });

  test("user uploads (RUGC, with an uploader id) are not collections", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        return jsonResponse(request.url, {
          code: "A00000",
          data: {
            albumId: 8699989972402700,
            name: "豆瓣8.2，若尾文子经典电影【清作之妻】",
            channelId: 1,
            contentType: 1,
            videoType: "RUGC",
            userId: 990892323,
            duration: "08:43",
            payMark: 0,
            period: "2020-05-01",
          },
        });
      },
    });
    expect(await iqiyiAdapter.fetchCollection("8699989972402700", outbound)).toEqual({
      status: "not_found",
      reason: "user_upload",
    });
  });

  // Real baseinfo shapes (2026-11-30): features studios list on their own accounts.
  test.each([
    {
      label: "PPC on a studio account",
      id: "1840669811578100",
      name: "仰天一笑",
      videoType: "PPC",
      userId: 7046685398243526,
      duration: "01:29:56",
      payMark: 1,
      vipType: ["VIP_TYPE_COMMON_VIP"],
    },
    {
      label: "free PPC on a studio account",
      id: "1840669811578100",
      name: "仰天一笑",
      videoType: "PPC",
      userId: 7046685398243526,
      duration: "01:29:56",
      payMark: 0,
    },
    {
      label: "VIP UGC on a distributor account",
      id: "5449613957826700",
      name: "无间风暴",
      videoType: "UGC",
      userId: 1633683140,
      duration: "01:28:20",
      payMark: 1,
      vipType: ["VIP_TYPE_COMMON_VIP"],
    },
  ])("studio-listed features are collections: $label", async ({ id, label: _, ...video }) => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        return jsonResponse(request.url, {
          code: "A00000",
          data: { albumId: Number(id), tvId: Number(id), channelId: 1, contentType: 1, ...video },
        });
      },
    });
    const result = await iqiyiAdapter.fetchCollection(id, outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.title).toBe(video.name);
    expect(result.info.featureEpisodes[0]?.durationSeconds).toBeGreaterThan(3600);
  });
});

describe("iQIYI avlistinfo answering A00003 (#342)", () => {
  const BAZI_ID = "6766770279129701";
  const bkSelector = bazi.lwBaseInfo.data.template.tabs[0]!.blocks[1]!;
  const baziGroup = bkSelector.data!.data[0]!;

  /** 拔刺 as recorded: avlistinfo fails, the lw page answers with `lw` (default: the recording). */
  function baziStub(options: {
    avlistPage1?: unknown;
    lw?: (url: URL) => ExternalHttpResponse;
    extra?: (url: URL) => ExternalHttpResponse | undefined;
  }) {
    let signed: URLSearchParams | null = null;
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        const url = new URL(request.url);
        if (request.url === `https://pcw-api.iqiyi.com/album/album/baseinfo/${BAZI_ID}`) {
          return jsonResponse(request.url, bazi.baseinfo);
        }
        if (url.pathname === "/albums/album/avlistinfo") {
          if (url.searchParams.get("page") === "1" && options.avlistPage1) {
            return jsonResponse(request.url, options.avlistPage1);
          }
          return jsonResponse(request.url, bazi.avlistUnavailable);
        }
        if (url.pathname === "/prelw/tvg/v2/lw/base_info") {
          signed = url.searchParams;
          return options.lw ? options.lw(url) : jsonResponse(request.url, bazi.lwBaseInfo);
        }
        const extra = options.extra?.(url);
        if (extra) return extra;
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    return { outbound, signed: () => signed };
  }

  const IQIYI_LW_URL = "https://www.iqiyi.com/prelw/tvg/v2/lw/base_info";

  function lwPage(group: unknown): ExternalHttpResponse {
    return jsonResponse(IQIYI_LW_URL, {
      status_code: 0,
      data: {
        template: {
          tabs: [{ blocks: [{ bk_id: "selector_bk", data: { data: group ? [group] : [] } }] }],
        },
      },
    });
  }

  const baziFeatures = [
    "4831144092273300",
    "8871653467132000",
    "7276145596075400",
    "8016544673504900",
    "8155319365177200",
    "3997693776501300",
    "3941542167183800",
    "4108392663508000",
    "5417527327014500",
    "5455229121802300",
    "2144690668350200",
    "4185400584916500",
    "1820615665917900",
    "5885190016174600",
  ];

  test("the episode list comes from the web player's 选集 (selector_bk), previews left out", async () => {
    const { outbound, signed } = baziStub({});
    const result = await iqiyiAdapter.fetchCollection(BAZI_ID, outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.title).toBe("拔刺");
    expect(result.info.featureEpisodeCount).toBe(14);
    expect(result.info.featureEpisodes.map((e) => e.nativeEpisodeId)).toEqual(baziFeatures);
    expect(result.info.featureEpisodes[0]).toEqual({
      index: 1,
      nativeEpisodeId: "4831144092273300",
      title: "拔刺第1集",
      airDate: null,
    });
    expect(result.info.featureEpisodes[13]).toMatchObject({ index: 14, title: "拔刺第14集" });
    expect(signed()!.get("entity_id")).toBe("4831144092273300");
    expect(signed()!.get("sign")).toMatch(/^[0-9A-F]{32}$/);
  });

  test("an A00003 on a later page drops the partial list for the selector's", async () => {
    const { outbound } = baziStub({
      avlistPage1: {
        code: "A00000",
        data: {
          total: 18,
          epsodelist: [{ tvId: 4831144092273300, order: 1, name: "拔刺第1集", contentType: 1 }],
        },
      },
    });
    const result = await iqiyiAdapter.fetchCollection(BAZI_ID, outbound);
    expect(result.status === "found" && result.info.featureEpisodeCount).toBe(14);
  });

  test("a selector group behind a page URL is followed on iQIYI only", async () => {
    const pageUrl = "https://mesh.if.iqiyi.com/tvg/v2/selector?album_id=6766770279129701";
    const { outbound } = baziStub({
      lw: () => lwPage({ entity_id: Number(BAZI_ID), videos: pageUrl }),
      extra: (url) =>
        url.toString() === pageUrl
          ? jsonResponse(pageUrl, {
              status_code: 0,
              data: { entity_id: Number(BAZI_ID), videos: baziGroup.videos },
            })
          : undefined,
    });
    const result = await iqiyiAdapter.fetchCollection(BAZI_ID, outbound);
    expect(result.status === "found" && result.info.featureEpisodeCount).toBe(14);

    const offsite = baziStub({
      lw: () => lwPage({ entity_id: Number(BAZI_ID), videos: "https://evil.example/page" }),
    });
    expect((await iqiyiAdapter.fetchCollection(BAZI_ID, offsite.outbound)).status).toBe(
      "transient_error",
    );
    expect(offsite.outbound.httpRequests.some((r) => r.url.includes("evil.example"))).toBe(false);
  });

  test("with no list anywhere the album is found with an unknown count, not retried", async () => {
    const { outbound } = baziStub({ lw: () => lwPage(null) });
    const result = await iqiyiAdapter.fetchCollection(BAZI_ID, outbound);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.info.featureEpisodes).toEqual([]);
    expect(result.info.featureEpisodeCount).toBeNull();
    // One lw page serves both selectors.
    expect(outbound.httpRequests.filter((r) => r.url.includes("/lw/base_info"))).toHaveLength(1);
  });

  test("a failing lw page stays a transient error", async () => {
    const { outbound } = baziStub({
      lw: (url) => ({ status: 502, headers: {}, body: "Bad Gateway", url: url.toString() }),
    });
    expect(await iqiyiAdapter.fetchCollection(BAZI_ID, outbound)).toEqual({
      status: "transient_error",
      reason: "http_502",
    });
  });
});
