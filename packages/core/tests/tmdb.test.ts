import { describe, expect, test } from "vite-plus/test";
import {
  buildCatalogTargetSnapshotFromTmdb,
  createFakeOutboundClient,
  createTmdbGateway,
  isTraktSyncEnabled,
  lookupTraktId,
  parseTmdbNativeId,
  TmdbGatewayError,
  type ExternalHttpResponse,
} from "../src/index.ts";

describe("TmdbGateway", () => {
  test("parses valid TMDB movie and tv native IDs and rejects malformed ones", () => {
    expect(parseTmdbNativeId("tv:95479")).toEqual({ type: "tv", id: "95479" });
    expect(parseTmdbNativeId("movie:550")).toEqual({ type: "movie", id: "550" });
    expect(parseTmdbNativeId("tv:0")).toBeNull();
    expect(parseTmdbNativeId("show:95479")).toBeNull();
    expect(parseTmdbNativeId("95479")).toBeNull();
  });

  test("stores a movie's TVDB id as movie:<id>, since a bare TVDB id names a series", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.namespace === "tmdb" && request.url.includes("/movie/603")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 603,
              title: "黑客帝国",
              original_title: "The Matrix",
              release_date: "1999-03-31",
              external_ids: { imdb_id: "tt0133093", tvdb_id: 169 },
            }),
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    const gateway = createTmdbGateway(outbound, { apiKey: "test-api-key" });
    const result = await gateway.fetchMediaSnapshotAndExternalIds("movie", "603");
    expect(result?.externalIds.tvdb).toBe("movie:169");
  });

  test("carries a movie's runtime into the catalog evidence, and none when TMDB lists 0 (#260)", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        const id = /\/movie\/(\d+)/.exec(request.url)?.[1];
        if (request.namespace === "tmdb" && id) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: Number(id),
              title: "九色鹿",
              release_date: "1981-01-01",
              runtime: id === "238263" ? 25 : 0,
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    const gateway = createTmdbGateway(outbound, { apiKey: "test-api-key" });
    const listed = await gateway.fetchMediaSnapshotAndExternalIds("movie", "238263");
    expect(listed?.runtimeMinutes).toBe(25);
    expect(buildCatalogTargetSnapshotFromTmdb(listed!).evidence.runtimeMinutes).toBe(25);
    const unlisted = await gateway.fetchMediaSnapshotAndExternalIds("movie", "1");
    expect(unlisted?.runtimeMinutes).toBeUndefined();
    expect(buildCatalogTargetSnapshotFromTmdb(unlisted!).evidence).not.toHaveProperty(
      "runtimeMinutes",
    );
  });

  test("keeps a series' season names apart from the seasons media store (#347)", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.namespace === "tmdb" && request.url.includes("/tv/72311")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 72311,
              name: "大军师司马懿之军师联盟",
              first_air_date: "2017-06-22",
              seasons: [
                { season_number: 1, name: "军师联盟", episode_count: 42, air_date: "2017-06-22" },
                { season_number: 2, name: " 虎啸龙吟 ", episode_count: 44, air_date: "2017-12-06" },
                { season_number: 3, name: "", episode_count: 0, air_date: null },
              ],
              external_ids: {},
            }),
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });
    const gateway = createTmdbGateway(outbound, { apiKey: "test-api-key", syncTrakt: false });
    const result = await gateway.fetchMediaSnapshotAndExternalIds("tv", "72311");
    expect(result?.seasonNames).toEqual({ 1: "军师联盟", 2: "虎啸龙吟" });
    expect(result?.snapshot.seasons).toEqual([
      { season: 1, episodeCount: 42, airYear: 2017 },
      { season: 2, episodeCount: 44, airYear: 2017 },
      { season: 3, episodeCount: 0, airYear: null },
    ]);
  });

  test("falls back to separate /external_ids endpoint when append_to_response is omitted and handles Trakt failure gracefully", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.namespace === "tmdb" && request.url.includes("/tv/42/external_ids")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({ imdb_id: "tt0000042", tvdb_id: 4242, trakt_id: "0042" }),
          };
        }
        if (request.namespace === "tmdb" && request.url.includes("/tv/42")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 42,
              name: "示例剧集",
              original_name: "Sample Show",
              first_air_date: "2024-05-01",
              seasons: [{ season_number: 1, episode_count: 12, air_date: "2024-05-01" }],
            }),
          };
        }
        if (request.namespace === "trakt") {
          return {
            status: 503,
            headers: {},
            url: request.url,
            body: "Service Unavailable",
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const gateway = createTmdbGateway(outbound, {
      apiKey: "test-api-key",
      traktClientId: "test-trakt-id",
    });

    const result = await gateway.fetchMediaSnapshotAndExternalIds("tv", "42");
    expect(result).toEqual({
      type: "tv",
      snapshot: {
        title: "示例剧集",
        originalTitle: "Sample Show",
        year: 2024,
        type: "tv",
        seasons: [{ season: 1, episodeCount: 12, airYear: 2024 }],
      },
      externalIds: {
        tmdb: "tv:42",
        imdb: "tt0000042",
        tvdb: "4242",
        trakt: null,
      },
    });
    expect(outbound.httpRequests.map((r) => r.namespace)).toEqual(["tmdb", "tmdb", "trakt"]);
  });

  test("fetches one season's episodes, null when TMDB has no such season", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.url.includes("/tv/95479/season/1?")) {
          return {
            status: 200,
            headers: {},
            url: request.url,
            body: JSON.stringify({
              episodes: [
                { episode_number: 24, name: "明日", air_date: "2021-03-27" },
                { episode_number: 25, name: "隐藏的宝物", air_date: "2023-07-06" },
                { episode_number: 26, air_date: null },
              ],
            }),
          };
        }
        return { status: 404, headers: {}, url: request.url, body: "{}" };
      },
    });
    const gateway = createTmdbGateway(outbound, { accessToken: "tok" });

    expect(await gateway.fetchSeasonEpisodes("95479", 1)).toEqual([
      { episode: 24, title: "明日", airDate: "2021-03-27" },
      { episode: 25, title: "隐藏的宝物", airDate: "2023-07-06" },
      { episode: 26, title: null, airDate: null },
    ]);
    expect(await gateway.fetchSeasonEpisodes("95479", 9)).toBeNull();
  });

  test("returns null on 404 and throws TmdbGatewayError on 5xx", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.url.includes("/movie/404")) {
          return { status: 404, headers: {}, url: request.url, body: "{}" };
        }
        return { status: 500, headers: {}, url: request.url, body: "Internal Error" };
      },
    });

    const gateway = createTmdbGateway(outbound, { accessToken: "tok" });
    expect(await gateway.fetchMediaSnapshotAndExternalIds("movie", "404")).toBeNull();
    await expect(
      gateway.fetchMediaSnapshotAndExternalIds("movie", "404", { throwOnNotFound: true }),
    ).rejects.toMatchObject({
      name: "TmdbGatewayError",
      code: "TMDB_NOT_FOUND",
      status: 404,
    });
    await expect(gateway.fetchMediaSnapshotAndExternalIds("movie", "500")).rejects.toMatchObject({
      name: "TmdbGatewayError",
      code: "TMDB_UPSTREAM_ERROR",
      status: 502,
    });
  });

  test("fetchChanges paginates through all total_pages, deduplicates IDs, and distinguishes 404 vs transient 5xx/timeout", async () => {
    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        const parsedUrl = new URL(request.url);
        if (parsedUrl.pathname.endsWith("/tv/changes")) {
          const page = parsedUrl.searchParams.get("page");
          expect(parsedUrl.searchParams.get("start_date")).toBe("2026-11-18");
          expect(parsedUrl.searchParams.get("end_date")).toBe("2026-11-23");

          if (page === "1") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                page: 1,
                total_pages: 3,
                total_results: 4,
                results: [
                  { id: 95479, adult: false },
                  { id: 108545, adult: null },
                ],
              }),
            };
          }
          if (page === "2") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                page: 2,
                total_pages: 3,
                total_results: 4,
                results: [
                  { id: 108545, adult: false }, // duplicate across pages
                  { id: 200001, adult: false },
                ],
              }),
            };
          }
          if (page === "3") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              url: request.url,
              body: JSON.stringify({
                page: 3,
                total_pages: 3,
                total_results: 4,
                results: [{ id: 300002, adult: false }],
              }),
            };
          }
        }

        if (parsedUrl.pathname.endsWith("/movie/changes")) {
          if (parsedUrl.searchParams.get("start_date") === "2026-01-01") {
            return { status: 404, headers: {}, url: request.url, body: "{}" };
          }
          if (parsedUrl.searchParams.get("start_date") === "2026-02-01") {
            throw new Error("Request timed out");
          }
          return { status: 503, headers: {}, url: request.url, body: "Service Unavailable" };
        }

        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const gateway = createTmdbGateway(outbound, { accessToken: "tok" });
    const changes = await gateway.fetchChanges("tv", {
      startDate: "2026-11-18",
      endDate: "2026-11-23",
    });

    expect(changes).toEqual({
      mediaType: "tv",
      startDate: "2026-11-18",
      endDate: "2026-11-23",
      changedIds: ["95479", "108545", "200001", "300002"],
      totalPages: 3,
      totalResults: 4,
      pagesFetched: 3,
    });

    await expect(
      gateway.fetchChanges("movie", { startDate: "2026-01-01", endDate: "2026-01-02" }),
    ).rejects.toMatchObject({
      name: "TmdbGatewayError",
      code: "TMDB_NOT_FOUND",
      status: 404,
    });

    await expect(
      gateway.fetchChanges("movie", { startDate: "2026-02-01", endDate: "2026-02-02" }),
    ).rejects.toMatchObject({
      name: "TmdbGatewayError",
      code: "TMDB_UPSTREAM_ERROR",
      status: 502,
    });

    await expect(
      gateway.fetchChanges("movie", { startDate: "2026-03-01", endDate: "2026-03-02" }),
    ).rejects.toMatchObject({
      name: "TmdbGatewayError",
      code: "TMDB_UPSTREAM_ERROR",
      status: 502,
    });

    expect(TmdbGatewayError).toBeDefined();
  });

  test("lookupTraktId prefers exact TMDB ID match and rejects mismatched hits; isTraktSyncEnabled ignores blank client IDs", async () => {
    expect(isTraktSyncEnabled(undefined)).toBe(false);
    expect(isTraktSyncEnabled({ traktClientId: "   " })).toBe(false);
    expect(isTraktSyncEnabled({ traktClientId: "cid" })).toBe(true);
    expect(isTraktSyncEnabled({ traktClientId: "cid", syncTrakt: false })).toBe(false);
    expect(isTraktSyncEnabled({ syncTrakt: true })).toBe(true);

    const outbound = createFakeOutboundClient({
      fetchExternal(request): ExternalHttpResponse {
        if (request.url.includes("/search/tmdb/24428")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify([
              { type: "movie", movie: { ids: { trakt: 999999, tmdb: 10000 } } },
              { type: "movie", movie: { ids: { trakt: 727, tmdb: 24428 } } },
            ]),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          url: request.url,
          body: JSON.stringify([{ type: "show", show: { ids: { trakt: 888, tmdb: 999 } } }]),
        };
      },
    });

    await expect(lookupTraktId(outbound, { traktClientId: "cid" }, "movie", "24428")).resolves.toBe(
      "movie:727",
    );
    await expect(
      lookupTraktId(outbound, { traktClientId: "cid" }, "tv", "1429"),
    ).resolves.toBeNull();
  });

  test.each([
    {
      name: "one match repeated",
      ids: [
        { trakt: 7, tmdb: 42 },
        { trakt: 7, tmdb: 42 },
      ],
      result: "show:7",
      conflict: false,
    },
    { name: "missing TMDB", ids: [{ trakt: 7 }], result: null, conflict: false },
    {
      name: "two Trakt IDs",
      ids: [
        { trakt: 7, tmdb: 42 },
        { trakt: 8, tmdb: 42 },
      ],
      result: null,
      conflict: true,
    },
    {
      name: "two TMDB IDs",
      ids: [
        { trakt: 7, tmdb: 41 },
        { trakt: 7, tmdb: 42 },
      ],
      result: null,
      conflict: true,
    },
  ])(
    "Trakt enrichment accepts only unique explicit matches ($name)",
    async ({ ids, result, conflict }) => {
      const outbound = createFakeOutboundClient({
        fetchExternal(request) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify(ids.map((entry) => ({ type: "show", show: { ids: entry } }))),
          };
        },
      });
      const config = { traktClientId: "cid" };
      await expect(lookupTraktId(outbound, config, "tv", "42")).resolves.toBe(result);
      const strict = lookupTraktId(outbound, config, "tv", "42", undefined, true);
      if (conflict) {
        await expect(strict).rejects.toMatchObject({ code: "TRAKT_ID_CONFLICT" });
      } else {
        await expect(strict).resolves.toBe(result);
      }
    },
  );

  test("search maps year parameter by media type and fetchIdentityDetails extracts aliases and credits", async () => {
    const requestedUrls: string[] = [];
    const outbound = createFakeOutboundClient({
      fetchExternal(request) {
        requestedUrls.push(request.url);
        const parsed = new URL(request.url);
        if (parsed.pathname.endsWith("/search/tv")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              results: [
                {
                  id: 311842,
                  name: "FX战士久留美",
                  original_name: "FX戦士くるみちゃん",
                  first_air_date: "2026-10-01",
                },
              ],
            }),
          };
        }
        if (
          parsed.pathname.endsWith("/search/movie") ||
          parsed.pathname.endsWith("/search/multi")
        ) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({ results: [] }),
          };
        }
        if (parsed.pathname.endsWith("/find/889900")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({ movie_results: [], tv_results: [{ id: 311842 }] }),
          };
        }
        if (parsed.pathname.endsWith("/tv/311842")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            url: request.url,
            body: JSON.stringify({
              id: 311842,
              name: "FX战士久留美",
              original_name: "FX戦士くるみちゃん",
              first_air_date: "2026-10-01",
              seasons: [{ season_number: 1, episode_count: 12, air_date: "2026-10-01" }],
              external_ids: { tvdb_id: 889900 },
              alternative_titles: {
                results: [{ title: "FX Fighter Kurumi-chan" }],
              },
              translations: {
                translations: [{ data: { name: "FX戰士久留美" } }, { data: { name: "" } }],
              },
              credits: {
                crew: [{ job: "Director", name: "小川優樹" }],
                cast: [{ name: "鈴木愛奈" }],
              },
              production_companies: [{ name: "Passione" }],
            }),
          };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      },
    });

    const gateway = createTmdbGateway(outbound, { accessToken: "tok", syncTrakt: false });

    const tvHits = await gateway.search("FX战士久留美", { type: "tv", year: 2026 });
    expect(tvHits).toEqual([
      {
        nativeId: "tv:311842",
        type: "tv",
        title: "FX战士久留美",
        originalTitle: "FX戦士くるみちゃん",
        year: 2026,
      },
    ]);
    await gateway.search("Fight Club", { type: "movie", year: 1999 });
    await gateway.search("Fight Club", { year: 1999 });

    expect(new URL(requestedUrls[0]!).searchParams.get("first_air_date_year")).toBe("2026");
    expect(new URL(requestedUrls[1]!).searchParams.get("year")).toBe("1999");
    expect(new URL(requestedUrls[2]!).searchParams.get("year")).toBeNull();
    expect(new URL(requestedUrls[2]!).searchParams.get("first_air_date_year")).toBeNull();

    expect(await gateway.findByTvdbId?.("889900")).toEqual([{ type: "tv", id: "311842" }]);

    const details = await gateway.fetchIdentityDetails?.("tv", "311842");
    expect(details).toMatchObject({
      type: "tv",
      snapshot: {
        title: "FX战士久留美",
        originalTitle: "FX戦士くるみちゃん",
        year: 2026,
      },
      aliases: ["FX Fighter Kurumi-chan", "FX戰士久留美"],
      directorsAndCreators: ["小川優樹"],
      productionCompanies: ["Passione"],
      cast: ["鈴木愛奈"],
      externalIds: { tmdb: "tv:311842", imdb: null, tvdb: "889900", trakt: null },
    });
  });
});
