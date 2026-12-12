import { describe, expect, test, vi } from "vite-plus/test";
import {
  CATALOG_FETCH_TIMEOUT_MS,
  CatalogUpstreamUnavailableError,
  DETAIL_CACHE_TTL_SECONDS,
  DETAIL_STALE_TTL_SECONDS,
  createDefaultAdapterRegistry,
  createFakeOutboundClient,
  getCatalogDetail,
  listTrending,
  resolveLookupKeys,
  searchCatalogTitles,
  type BrowseCache,
  type ExternalHttpRequest,
  type ExternalHttpResponse,
} from "../src/index.ts";

function json(url: string, body: unknown, status = 200): ExternalHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    url,
    body: JSON.stringify(body),
  };
}

function memoryCache(): BrowseCache & { store: Map<string, unknown>; ttls: Map<string, number> } {
  const store = new Map<string, unknown>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    get: async (key) => store.get(key) ?? null,
    put: async (key, value, ttl) => {
      store.set(key, value);
      ttls.set(key, ttl);
    },
  };
}

describe("listTrending", () => {
  test("TMDB trending maps posters, keys and the animation flag", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        expect(req.url).toContain("/trending/tv/week");
        expect(req.url).toContain("language=zh-CN");
        return json(req.url, {
          results: [
            {
              id: 1429,
              name: "进击的巨人",
              original_name: "進撃の巨人",
              first_air_date: "2013-04-07",
              poster_path: "/p.jpg",
              genre_ids: [16, 10759],
            },
            {
              id: 95396,
              name: "人生切割术",
              original_name: "Severance",
              first_air_date: "2022-02-17",
              poster_path: null,
              genre_ids: [18],
            },
          ],
        });
      },
    });
    const cards = await listTrending("tmdb", "tv", 10, { outbound });
    expect(cards).toEqual([
      {
        key: "tmdb:tv:1429",
        namespace: "tmdb",
        type: "tv",
        isAnime: true,
        title: "进击的巨人",
        originalTitle: "進撃の巨人",
        year: 2013,
        posterUrl: "https://image.tmdb.org/t/p/w500/p.jpg",
      },
      {
        key: "tmdb:tv:95396",
        namespace: "tmdb",
        type: "tv",
        isAnime: false,
        title: "人生切割术",
        originalTitle: "Severance",
        year: 2022,
        posterUrl: null,
      },
    ]);
  });

  test("Douban 'all' interleaves the TV and movie hot collections and sends a referer", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        expect(req.headers?.referer).toMatch(/^https:\/\/m\.douban\.com\//);
        const isTv = req.url.includes("/tv_hot/");
        return json(req.url, {
          subject_collection_items: [
            {
              id: isTv ? "35235320" : "36847425",
              title: isTv ? "两京十五日" : "可能的爱",
              type: isTv ? "tv" : "movie",
              year: "2026",
              cover: { url: "http://img3.doubanio.com/p.jpg" },
            },
          ],
        });
      },
    });
    const cards = await listTrending("douban", "all", 10, { outbound });
    expect(cards.map((c) => [c.key, c.type, c.posterUrl])).toEqual([
      ["douban:35235320", "tv", "https://img3.doubanio.com/p.jpg"],
      ["douban:36847425", "movie", "https://img3.doubanio.com/p.jpg"],
    ]);
  });

  test("Bangumi calendar is sorted by people watching; movies are not offered", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) =>
        json(req.url, [
          {
            weekday: { id: 1 },
            items: [
              {
                id: 1,
                name: "A",
                name_cn: "甲",
                air_date: "2026-10-01",
                images: { large: "http://lain.bgm.tv/a.jpg" },
                collection: { doing: 5 },
              },
            ],
          },
          {
            weekday: { id: 2 },
            items: [
              { id: 2, name: "B", name_cn: "", air_date: "2026-10-02", collection: { doing: 50 } },
            ],
          },
        ]),
    });
    const cards = await listTrending("bangumi", "anime", 10, { outbound });
    expect(cards.map((c) => [c.key, c.title, c.posterUrl])).toEqual([
      ["bangumi:2", "B", null],
      ["bangumi:1", "甲", "https://lain.bgm.tv/a.jpg"],
    ]);
    expect(await listTrending("bangumi", "movie", 10, { outbound })).toEqual([]);
  });

  test("Trakt trending is enriched with TMDB artwork and keyed by its TMDB id", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        if (req.namespace === "trakt") {
          expect(req.headers?.["user-agent"]).toBe("media-ref");
          return json(req.url, [
            {
              watchers: 9,
              show: { title: "Shogun", year: 2024, ids: { slug: "shogun-2024", tmdb: 126308 } },
            },
          ]);
        }
        expect(req.url).toContain("/tv/126308");
        return json(req.url, {
          id: 126308,
          name: "幕府将军",
          poster_path: "/s.jpg",
          genres: [{ id: 18, name: "剧情" }],
        });
      },
    });
    const cards = await listTrending("trakt", "tv", 10, {
      outbound,
      config: { traktClientId: "cid" },
    });
    expect(cards).toEqual([
      {
        key: "tmdb:tv:126308",
        namespace: "trakt",
        type: "tv",
        isAnime: false,
        title: "幕府将军",
        originalTitle: "Shogun",
        year: 2024,
        posterUrl: "https://image.tmdb.org/t/p/w500/s.jpg",
      },
    ]);
  });

  test("an upstream failure yields an empty shelf without throwing", async () => {
    const cache = memoryCache();
    let calls = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return json(req.url, {}, 429);
      },
    });
    expect(await listTrending("tmdb", "all", 10, { outbound, cache })).toEqual([]);
    expect(await listTrending("tmdb", "all", 10, { outbound, cache })).toEqual([]);
    expect(calls).toBe(1);
  });

  test("a small limit request caches the full shelf so a larger limit request is not truncated", async () => {
    const cache = memoryCache();
    let calls = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return json(req.url, {
          results: [
            { id: 1, media_type: "movie", title: "A" },
            { id: 2, media_type: "movie", title: "B" },
            { id: 3, media_type: "movie", title: "C" },
          ],
        });
      },
    });
    const small = await listTrending("tmdb", "all", 1, { outbound, cache });
    const full = await listTrending("tmdb", "all", 10, { outbound, cache });
    expect(small.map((c) => c.key)).toEqual(["tmdb:movie:1"]);
    expect(full.map((c) => c.key)).toEqual(["tmdb:movie:1", "tmdb:movie:2", "tmdb:movie:3"]);
    expect(calls).toBe(1);
  });

  test('the Trakt shelf makes a single Trakt request (shows) for "all"', async () => {
    const traktUrls: string[] = [];
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        if (req.namespace === "trakt") {
          traktUrls.push(req.url);
          return json(req.url, []);
        }
        return json(req.url, {}, 404);
      },
    });
    await listTrending("trakt", "all", 10, { outbound, config: { traktClientId: "cid" } });
    expect(traktUrls).toEqual(["https://api.trakt.tv/shows/trending?limit=20"]);
  });

  test("results are served from the cache on the second call", async () => {
    const cache = memoryCache();
    let calls = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return json(req.url, { results: [{ id: 1, media_type: "movie", title: "X" }] });
      },
    });
    await listTrending("tmdb", "all", 10, { outbound, cache });
    await listTrending("tmdb", "all", 10, { outbound, cache });
    expect(calls).toBe(1);
  });
});

describe("getCatalogDetail", () => {
  test("TMDB TV detail carries artwork, regions, credits, status and real seasons", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        expect(req.url).toContain("/tv/1429");
        expect(req.url).toContain("append_to_response=credits");
        return json(req.url, {
          id: 1429,
          name: "进击的巨人",
          original_name: "進撃の巨人",
          first_air_date: "2013-04-07",
          last_air_date: "2023-11-05",
          status: "Ended",
          overview: "人类居住在高墙包围的城市中。",
          poster_path: "/p.jpg",
          backdrop_path: "/b.jpg",
          genres: [{ id: 16, name: "动画" }],
          origin_country: ["JP"],
          created_by: [{ name: "谏山创" }],
          production_companies: [{ name: "WIT STUDIO" }, { name: "MAPPA" }],
          seasons: [
            { season_number: 0, episode_count: 3 },
            { season_number: 1, episode_count: 25 },
          ],
        });
      },
    });
    const detail = await getCatalogDetail("tmdb:tv:1429", { outbound });
    expect(detail).toMatchObject({
      key: "tmdb:tv:1429",
      isAnime: true,
      backdropUrl: "https://image.tmdb.org/t/p/w1280/b.jpg",
      regions: ["日本"],
      credits: [
        { role: "主创", name: "谏山创" },
        { role: "动画制作", name: "WIT STUDIO / MAPPA" },
      ],
      status: "ended",
      year: 2013,
      yearEnd: 2023,
      seasons: [{ season: 1, episodeCount: 25 }],
    });
  });

  test("Douban detail maps a TV subject to one season", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) =>
        json(req.url, {
          title: "两京十五日",
          is_tv: true,
          episodes_count: 26,
          year: "2026",
          intro: "简介",
          pic: { large: "https://img.doubanio.com/l.jpg" },
          genres: ["剧情", "古装"],
          countries: ["中国大陆"],
          directors: [{ name: "张黎" }],
          actors: [{ name: "成毅" }, { name: "林更新" }, { name: "第三位" }],
        }),
    });
    const detail = await getCatalogDetail("douban:35235320", { outbound });
    expect(detail).toMatchObject({
      type: "tv",
      regions: ["中国大陆"],
      credits: [
        { role: "导演", name: "张黎" },
        { role: "主演", name: "成毅 / 林更新" },
      ],
      seasons: [{ season: 1, episodeCount: 26 }],
    });
  });

  test("a hung upstream is cut off instead of holding the request open", async () => {
    const timeouts: (number | undefined)[] = [];
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        timeouts.push(req.timeoutMs);
        throw new Error("The operation was aborted due to timeout");
      },
    });
    await expect(getCatalogDetail("douban:35235320", { outbound })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
    expect(timeouts).toEqual([CATALOG_FETCH_TIMEOUT_MS]);
  });

  // #422: a TMDB 429 during a crawler burst used to read as "entry does not exist" (404).
  test("an upstream 429 or 5xx is a temporary failure, never a missing entry, and is not cached", async () => {
    const cache = memoryCache();
    let status = 429;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => ({
        ...json(req.url, { status_message: "Too Many Requests" }, status),
        headers: { "content-type": "application/json", "Retry-After": "7" },
      }),
    });
    const limited = await getCatalogDetail("tmdb:tv:1429", { outbound, cache }).catch(
      (error: unknown) => error,
    );
    expect(limited).toBeInstanceOf(CatalogUpstreamUnavailableError);
    expect((limited as CatalogUpstreamUnavailableError).retryAfterSeconds).toBe(7);

    status = 503;
    await expect(getCatalogDetail("bangumi:400602", { outbound, cache })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
    await expect(getCatalogDetail("douban:35235320", { outbound, cache })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
    expect(cache.store.size).toBe(0);
  });

  test("a 429 or 5xx detail read is retried once after a short wait, then succeeds", async () => {
    const sleeps: number[] = [];
    const statuses = [429, 200];
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) =>
        json(req.url, { id: 1429, name: "进击的巨人" }, statuses.shift() ?? 500),
    });
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const detail = await getCatalogDetail("tmdb:tv:1429", { outbound, sleep });
    expect(detail?.title).toBe("进击的巨人");
    expect(statuses).toEqual([]);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(sleeps[0]).toBeLessThan(750);
  });

  test("a short Retry-After is honoured; a second failure still throws, with one retry only", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return {
          ...json(req.url, {}, 503),
          headers: { "content-type": "application/json", "Retry-After": "2" },
        };
      },
    });
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    await expect(getCatalogDetail("bangumi:400602", { outbound, sleep })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  test("a long Retry-After or a timeout is not retried", async () => {
    const sleep = async () => {
      throw new Error("must not wait");
    };
    let calls = 0;
    const limited = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return {
          ...json(req.url, {}, 429),
          headers: { "content-type": "application/json", "Retry-After": "3" },
        };
      },
    });
    const error = await getCatalogDetail("tmdb:tv:1429", { outbound: limited, sleep }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CatalogUpstreamUnavailableError);
    expect((error as CatalogUpstreamUnavailableError).retryAfterSeconds).toBe(3);
    expect(calls).toBe(1);

    calls = 0;
    const hung = createFakeOutboundClient({
      fetchExternal: () => {
        calls += 1;
        throw new Error("The operation was aborted due to timeout");
      },
    });
    await expect(
      getCatalogDetail("douban:35235320", { outbound: hung, sleep }),
    ).rejects.toBeInstanceOf(CatalogUpstreamUnavailableError);
    expect(calls).toBe(1);
  });

  // #425: a title seen before keeps answering while its catalog site rate-limits or times out.
  test("a temporary failure serves the last-known-good copy, kept longer than the fresh entry", async () => {
    const cache = memoryCache();
    let mode: "ok" | "429" | "timeout" = "ok";
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        if (mode === "timeout") throw new Error("The operation was aborted due to timeout");
        if (mode === "429") {
          return {
            ...json(req.url, {}, 429),
            headers: { "content-type": "application/json", "Retry-After": "30" },
          };
        }
        return json(req.url, { id: 1429, name: "进击的巨人" });
      },
    });
    const first = await getCatalogDetail("tmdb:tv:1429", { outbound, cache });
    expect(cache.ttls.get("detail:tmdb:tv:1429")).toBe(DETAIL_CACHE_TTL_SECONDS);
    expect(cache.ttls.get("detail-stale:tmdb:tv:1429")).toBe(DETAIL_STALE_TTL_SECONDS);

    // The fresh entry expired; only the stale copy is left.
    cache.store.delete("detail:tmdb:tv:1429");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      mode = "429";
      expect(await getCatalogDetail("tmdb:tv:1429", { outbound, cache })).toEqual(first);
      mode = "timeout";
      expect(await getCatalogDetail("tmdb:tv:1429", { outbound, cache })).toEqual(first);
      expect(warnSpy).toHaveBeenCalledWith("catalog_browse", {
        event: "served_stale_detail",
        source: "stale",
        namespace: "tmdb",
      });
    } finally {
      warnSpy.mockRestore();
    }
    // Serving stale writes nothing: no miss, no refreshed fresh entry.
    expect([...cache.store.keys()]).toEqual(["detail-stale:tmdb:tv:1429"]);
  });

  test("without a stale copy a temporary failure still throws and caches nothing", async () => {
    const cache = memoryCache();
    const outbound = createFakeOutboundClient({
      fetchExternal: () => {
        throw new Error("The operation was aborted due to timeout");
      },
    });
    await expect(getCatalogDetail("douban:35235320", { outbound, cache })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
    expect(cache.store.size).toBe(0);
  });

  test("a cache with its own stale store is used for the last-known-good copy", async () => {
    const cache = memoryCache();
    const stale = new Map<string, { value: unknown; ttl: number }>();
    cache.getStale = async (key) => stale.get(key)?.value ?? null;
    cache.putStale = async (key, value, ttl) => {
      stale.set(key, { value, ttl });
    };
    let fail = false;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) =>
        fail
          ? {
              ...json(req.url, {}, 503),
              headers: { "content-type": "application/json", "Retry-After": "60" },
            }
          : json(req.url, { id: 9, name: "Bangumi 9", type: 2 }),
    });
    const first = await getCatalogDetail("bangumi:9", { outbound, cache });
    expect(stale.get("detail-stale:bangumi:9")?.ttl).toBe(DETAIL_STALE_TTL_SECONDS);
    expect(cache.store.has("detail-stale:bangumi:9")).toBe(false);
    cache.store.clear();
    fail = true;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await getCatalogDetail("bangumi:9", { outbound, cache })).toEqual(first);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("only an upstream 404 means the entry does not exist", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => json(req.url, { status_code: 34 }, 404),
    });
    expect(await getCatalogDetail("tmdb:tv:42", { outbound })).toBeNull();
  });

  test("a gateway-resolved key reports a temporary failure of the resolution too", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => json(req.url, {}, 503),
    });
    await expect(getCatalogDetail("imdb:tt0944947", { outbound })).rejects.toBeInstanceOf(
      CatalogUpstreamUnavailableError,
    );
  });

  test("unknown keys return null without any request", async () => {
    const outbound = createFakeOutboundClient();
    expect(await getCatalogDetail("not-a-key", { outbound })).toBeNull();
  });
});

describe("searchCatalogTitles", () => {
  test("keeps only movie and TV results from TMDB multi search", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) =>
        json(req.url, {
          results: [
            { id: 1, media_type: "tv", name: "三体" },
            { id: 2, media_type: "person", name: "刘慈欣" },
            { id: 3, media_type: "movie", title: "流浪地球" },
          ],
        }),
    });
    const cards = await searchCatalogTitles("三体", { outbound });
    expect(cards.map((c) => c.key)).toEqual(["tmdb:tv:1", "tmdb:movie:3"]);
    expect(await searchCatalogTitles("   ", { outbound })).toEqual([]);
  });

  test("normalizes search query whitespace and casing for cache reuse", async () => {
    const cache = memoryCache();
    let calls = 0;
    const outbound = createFakeOutboundClient({
      fetchExternal: (req: ExternalHttpRequest) => {
        calls += 1;
        return json(req.url, {
          results: [{ id: 42, media_type: "movie", title: "Dune" }],
        });
      },
    });
    const first = await searchCatalogTitles("  Dune  ", { outbound, cache });
    const second = await searchCatalogTitles("dune", { outbound, cache });
    expect(first.map((c) => c.key)).toEqual(["tmdb:movie:42"]);
    expect(second.map((c) => c.key)).toEqual(["tmdb:movie:42"]);
    expect(calls).toBe(1);
  });
});

describe("resolveLookupKeys", () => {
  const registry = createDefaultAdapterRegistry();

  test("recognises catalog and platform URLs and explicit keys", () => {
    expect(
      resolveLookupKeys("https://www.themoviedb.org/tv/1429-shingeki-no-kyojin", registry),
    ).toEqual(["tmdb:tv:1429"]);
    expect(resolveLookupKeys("https://www.imdb.com/title/tt2560140/", registry)).toEqual([
      "imdb:tt2560140",
    ]);
    expect(resolveLookupKeys("https://trakt.tv/shows/attack-on-titan", registry)).toEqual([
      "trakt:show:attack-on-titan",
    ]);
    expect(resolveLookupKeys("https://movie.douban.com/subject/35235320/", registry)).toContain(
      "douban:35235320",
    );
    expect(resolveLookupKeys("https://www.bilibili.com/bangumi/play/ss38221", registry)).toContain(
      "bilibili:ss38221",
    );
    expect(resolveLookupKeys("tmdb:tv:1429", registry)).toEqual(["tmdb:tv:1429"]);
  });

  test("plain titles are not treated as ids", () => {
    expect(resolveLookupKeys("进击的巨人", registry)).toEqual([]);
    expect(resolveLookupKeys("12345", registry)).toEqual([]);
  });
});
