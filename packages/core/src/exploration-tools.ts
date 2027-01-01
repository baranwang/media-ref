/**
 * The exploration agent's open tools (ADR 0002 §3.1): catalog and platform search, precise
 * lookups, link resolution, web search, and fetching a collection's episodes.
 *
 * Only `get_collection` puts a collection into the task's candidate set; `submit_mapping` (in the
 * executor) accepts nothing else, so search results are leads, never evidence.
 */

import type { MediaType, Namespace } from "@media-ref/client";
import {
  AdapterTransientError,
  isTier2Adapter,
  isTier3Adapter,
  type AdapterRegistry,
  type CollectionEvidenceResult,
  type CollectionInfo,
} from "./adapters/index.ts";
import { fetchBangumiSubjectMetadata } from "./adapters/bangumi.ts";
import { fetchDoubanFrodo } from "./adapters/douban-api.ts";
import { PLATFORM_KEYS, idHints, kan360PlaylinkUrl } from "./discovery/candidates.ts";
import type { ModelToolDefinition, OutboundClient, WebToolName } from "./outbound.ts";
import { parseTmdbNativeId, type TmdbGateway } from "./tmdb.ts";
import { lastAiredEpisode, type SeasonEpisode } from "./season-coverage.ts";

const MAX_EPISODES_IN_TOOL_RESULT = 80;
const KAN360_INDEX_API = "https://api.so.360kan.com/index";
const SEARCH_SOURCES = ["tmdb", "trakt", "douban", "360kan"] as const;
const LOOKUP_SOURCES = ["tmdb", "trakt", "douban", "bangumi"] as const;
const UNRESOLVED_LINK_HINT =
  "No collection ID could be read from this link (WeTV IDs are not Tencent cids). It is a lead, not a sign the platform lacks the title: search the platform by title and year (search_platform, 360kan or search_web) before mark_not_found.";

/**
 * Bilibili's search leaves titles licensed for mainland China only out of what it answers elsewhere,
 * and we search from Hong Kong: it finds nothing for 侏罗纪世界3 (ss42328), whose collection opens
 * normally by ID. Of 24 approved films sampled on 2026-12-28, 23 were missing from a search made
 * outside the mainland (#595).
 */
const BILIBILI_SEARCH_REGION_HINT =
  'Bilibili\'s search hides collections licensed for mainland China only, which most of its films are, so an empty result does not show the platform lacks the title. Before mark_not_found, look for its official page (a bilibili.com/bangumi/play/ss… or ep… or /bangumi/media/md… link) through 360kan, Douban or search_web (e.g. the title with allowed_domains ["bilibili.com"]), and open it with resolve_link and get_collection. A user upload (bilibili.com/video/BV…) is not that page, nor a sign there is none.';

/**
 * Our web tools as the model sees them, and the magpie search MCP tool each one calls. The names
 * differ from the MCP's on purpose: providers register their built-in search as `web_search`
 * (Grok, OpenAI) and fetch as `web_fetch` (Anthropic), and a function tool with the same name as a
 * built-in fails the whole call with "Duplicate tool names" (#341).
 */
const WEB_TOOL_MCP_NAMES = {
  search_web: "web_search",
  fetch_web_page: "web_fetch",
} as const satisfies Record<string, WebToolName>;

/** Whether a platform's own search was of use: it answered, or refused the keyword (#652). */
export type PlatformSearchState = "answered" | "refused";

export interface ToolContext {
  outbound: OutboundClient;
  registry: AdapterRegistry;
  tmdb: TmdbGateway;
  /** Namespaces whose collections `get_collection` can fetch (platforms, Douban). */
  collectionNamespaces: readonly Namespace[];
  register(
    info: CollectionInfo,
    source: string,
  ):
    | boolean
    | Promise<{
        passesAutomaticCheckWithDefaultMapping: boolean;
        suggestedMapping?: object;
      }>;
  loadSeason?(season: number): Promise<readonly SeasonEpisode[] | null>;
  /** An upstream outage on a namespace: its "not found" is then inconclusive. */
  noteTransient(namespace: Namespace, reason: string): void;
  /** The platform's own search answered a keyword, or refused to search for it. */
  noteSearch(namespace: Namespace, result: PlatformSearchState): void;
  /** A collection looked up that the platform definitively does not have: a real check (#346). */
  noteNotFound?(namespace: Namespace): void;
  seasons: ReadonlyArray<{ season: number; episodeCount: number; airYear?: number | null }>;
  /** TMDB TV ID when TMDB is the baseline catalog: `get_catalog_season` lists its episodes. */
  tmdbTvId: string | null;
  /** Include fetch provenance for the review agent’s verdict checks. */
  reportLiveFetch?: boolean;
  /**
   * Today: `get_catalog_season` marks the latest regular season, while it is still airing, with
   * its last aired episode (the same season exploration treats as airing).
   */
  now?: Date;
}

/** The query tools; the executor adds `submit_mapping` and `mark_not_found`. */
export function buildQueryTools(ctx: ToolContext): ModelToolDefinition[] {
  const searchable = ctx.collectionNamespaces.filter((ns) => {
    const adapter = ctx.registry.get(ns);
    return adapter !== undefined && isTier3Adapter(adapter);
  });
  const tools: ModelToolDefinition[] = [
    {
      name: "search_catalog",
      description:
        "Search a catalog by title. tmdb/trakt return their IDs; douban returns subject IDs (one subject per TV season); 360kan returns titles with each video platform's play link.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", enum: [...SEARCH_SOURCES] },
          query: { type: "string" },
          year: { type: "integer" },
          type: { type: "string", enum: ["movie", "tv"] },
        },
        required: ["source", "query"],
      },
    },
    {
      name: "get_catalog_entry",
      description:
        'One catalog entry by ID: tmdb "tv:123"/"movie:123" (translations, aliases, credits, seasons, IMDb/TVDB IDs), trakt "show:123"/"movie:123", douban subject ID (aliases, directors, "where to watch" links, each with the namespace and id get_collection takes when the link carries one), bangumi subject ID (aliases, directors, studios).',
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", enum: [...LOOKUP_SOURCES] },
          id: { type: "string" },
        },
        required: ["source", "id"],
      },
    },
    {
      name: "resolve_link",
      description:
        "Turn a video platform or Douban URL into its namespace and canonical collection ID.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
    },
    {
      name: "get_collection",
      description: `Fetch one collection (by ID or URL) with the cast, directors and synopsis its page lists, and its feature episodes by position (at most ${MAX_EPISODES_IN_TOOL_RESULT} per call; episodesTruncated tells where the next window starts). Only collections fetched here can be submitted.`,
      parameters: {
        type: "object",
        properties: {
          namespace: { type: "string", enum: [...ctx.collectionNamespaces] },
          id: { type: "string", description: "Collection ID or URL." },
          fromPosition: {
            type: "integer",
            description: "List feature episodes from this position (default 1).",
          },
        },
        required: ["namespace", "id"],
      },
    },
    {
      name: "get_catalog_season",
      description: `Get the target media's season from the baseline catalog: episode count, air year and, when available, each episode's number, title and air date (at most ${MAX_EPISODES_IN_TOOL_RESULT} episodes per call). episodesUnavailable means the baseline catalog lists no episodes: the count and year are all it has. undatedListing means this newest season has no year and the catalog dates none of its listed episodes. emptySeason means the catalog lists and counts no episode in this season yet.`,
      parameters: {
        type: "object",
        properties: {
          season: { type: "integer", description: "0 = specials." },
          fromEpisode: {
            type: "integer",
            minimum: 1,
            description: "List episodes from this episode number on (default 1).",
          },
        },
        required: ["season"],
      },
    },
  ];
  if (searchable.length > 0) {
    tools.push({
      name: "search_platform",
      description:
        "Search a video platform's own index by keyword. Other platforms have no working search: find their links via 360kan, Douban or web search.",
      parameters: {
        type: "object",
        properties: {
          platform: { type: "string", enum: searchable },
          keyword: { type: "string" },
        },
        required: ["platform", "keyword"],
      },
    });
  }
  if (ctx.outbound.callWebTool) {
    tools.push(
      {
        name: "search_web",
        description:
          "Search the web. Useful for finding platform pages or Douban subjects when other sources fail.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            count: { type: "integer", minimum: 1, maximum: 10 },
            allowed_domains: { type: "array", items: { type: "string" } },
          },
          required: ["query"],
        },
      },
      {
        name: "fetch_web_page",
        description: "Fetch a web page as text. Long pages come in parts: pass the offset given.",
        parameters: {
          type: "object",
          properties: { url: { type: "string" }, offset: { type: "integer" } },
          required: ["url"],
        },
      },
    );
  }
  return tools;
}

const CATALOG_LOOKUP_TOOL_NAMES = new Set([
  "search_catalog",
  "get_catalog_entry",
  "search_web",
  "fetch_web_page",
]);

/** Subset of query tools focused on identifying a media entry across catalogs and the web. */
export function buildCatalogLookupTools(ctx: ToolContext): ModelToolDefinition[] {
  return buildQueryTools(ctx).filter((tool) => CATALOG_LOOKUP_TOOL_NAMES.has(tool.name));
}

export const QUERY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "search_catalog",
  "get_catalog_entry",
  "resolve_link",
  "get_collection",
  "get_catalog_season",
  "search_platform",
  "search_web",
  "fetch_web_page",
]);

/** Runs one query tool; failures come back as `{ error }` for the model, never thrown. */
export async function runQueryTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const str = (key: string) => (typeof args[key] === "string" ? args[key].trim() : "");
  try {
    switch (name) {
      case "search_catalog":
        return await searchCatalog(ctx, str("source"), str("query"), args);
      case "get_catalog_entry":
        return await getCatalogEntry(ctx, str("source"), str("id"));
      case "resolve_link": {
        const resolved = await resolveLink(ctx, str("url"));
        return resolved ?? { error: "UNSUPPORTED_LINK", hint: UNRESOLVED_LINK_HINT };
      }
      case "get_collection":
        return await getCollection(
          ctx,
          str("namespace") as Namespace,
          str("id"),
          args.fromPosition,
        );
      case "get_catalog_season":
        return await getCatalogSeason(ctx, args.season, args.fromEpisode);
      case "search_platform":
        return await searchPlatform(ctx, str("platform") as Namespace, str("keyword"));
      case "search_web":
      case "fetch_web_page":
        if (!ctx.outbound.callWebTool) {
          return { error: "UNKNOWN_TOOL" };
        }
        return { text: await ctx.outbound.callWebTool(WEB_TOOL_MCP_NAMES[name], args) };
      default:
        return { error: "UNKNOWN_TOOL" };
    }
  } catch (error) {
    return {
      error: error instanceof AdapterTransientError ? "UPSTREAM_UNAVAILABLE" : "TOOL_FAILED",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function searchCatalog(
  ctx: ToolContext,
  source: string,
  query: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!query) {
    return { error: "EMPTY_QUERY" };
  }
  const type = args.type === "movie" || args.type === "tv" ? (args.type as MediaType) : undefined;
  const year = typeof args.year === "number" ? args.year : undefined;
  switch (source) {
    case "tmdb":
      return {
        results: await ctx.tmdb.search(query, {
          ...(type ? { type } : {}),
          ...(year !== undefined ? { year } : {}),
        }),
      };
    case "trakt":
      return { results: await ctx.tmdb.searchTrakt(query, type ? { type } : {}) };
    case "douban":
      return { results: await searchDouban(ctx.outbound, query) };
    case "360kan":
      return { results: await search360kan(ctx.outbound, query) };
    default:
      return { error: "UNKNOWN_SOURCE" };
  }
}

async function getCatalogEntry(ctx: ToolContext, source: string, id: string): Promise<unknown> {
  if (source === "tmdb") {
    const parsed = parseTmdbNativeId(id);
    if (!parsed) {
      return { error: "BAD_ID", message: 'Use "tv:123" or "movie:123".' };
    }
    const entry = ctx.tmdb.fetchIdentityDetails
      ? await ctx.tmdb.fetchIdentityDetails(parsed.type, parsed.id)
      : await ctx.tmdb.fetchMediaSnapshotAndExternalIds(parsed.type, parsed.id);
    return entry ?? { error: "NOT_FOUND" };
  }
  if (source === "trakt") {
    return (await ctx.tmdb.lookupTrakt(id)) ?? { error: "NOT_FOUND" };
  }
  if (source === "bangumi") {
    const res = await fetchBangumiSubjectMetadata(id, ctx.outbound);
    if (res.status === "not_found") {
      return { error: "NOT_FOUND" };
    }
    if (res.status === "transient_error") {
      return { error: "UPSTREAM_UNAVAILABLE", message: res.reason };
    }
    return res.subject;
  }
  if (source === "douban") {
    if (!/^\d+$/.test(id)) {
      return { error: "BAD_ID" };
    }
    const response = await fetchDoubanFrodo(ctx.outbound, `/subject/${id}`, { kind: "platform" });
    if (response.status === 404) {
      return { error: "NOT_FOUND" };
    }
    if (response.status !== 200) {
      return { error: "UPSTREAM_UNAVAILABLE", message: `Douban HTTP ${response.status}` };
    }
    const d = JSON.parse(response.body) as Record<string, unknown>;
    const extractNames = (arr: unknown, limit = 10) =>
      Array.isArray(arr)
        ? arr.slice(0, limit).flatMap((x) => {
            const name = (x as Record<string, unknown> | null)?.name;
            return typeof name === "string" && name.trim() ? [name.trim()] : [];
          })
        : [];
    const aliases = Array.isArray(d.aka)
      ? d.aka.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : [];
    const rawImdb =
      typeof d.imdb === "string" ? d.imdb : typeof d.imdb_id === "string" ? d.imdb_id : null;
    const imdbId = rawImdb && /^tt\d+$/i.test(rawImdb.trim()) ? rawImdb.trim().toLowerCase() : null;
    return {
      id,
      type: d.type ?? d.subtype ?? null,
      title: d.title ?? null,
      originalTitle: d.original_title ?? null,
      ...(aliases.length > 0 ? { aliases } : {}),
      year: d.year ?? null,
      episodesCount: d.episodes_count ?? null,
      ...(imdbId ? { imdbId } : {}),
      directors: extractNames(d.directors, 5),
      cast: extractNames(d.actors, 10),
      cardSubtitle: d.card_subtitle ?? null,
      platformLinks: (Array.isArray(d.vendors) ? d.vendors : []).flatMap((v: unknown) => {
        const vendor = v as Record<string, unknown> | null;
        return vendor?.url || vendor?.uri
          ? [
              {
                platform: vendor.id ?? vendor.title,
                url: vendor.url ?? vendor.uri,
                ...vendorCollection(ctx, vendor),
              },
            ]
          : [];
      }),
    };
  }
  return { error: "UNKNOWN_SOURCE" };
}

/**
 * Whether `season` is the newest regular season and the catalog gives it no year: with a list that
 * dates no episode, or lists and counts none, it has not been released as far as the catalog knows.
 * An older season, or one with a year, may merely lack its episode list (百家讲坛 season 20 「2020」).
 */
export function isUndatedNewestSeason(
  seasons: ReadonlyArray<{ season: number; airYear?: number | null }>,
  season: number,
): boolean {
  const known = seasons.find((s) => s.season === season);
  return (
    known !== undefined &&
    season >= 1 &&
    seasons.every((s) => s.season <= season) &&
    (known.airYear ?? null) === null
  );
}

async function getCatalogSeason(
  ctx: ToolContext,
  season: unknown,
  fromEpisode: unknown,
): Promise<unknown> {
  const known = ctx.seasons.find((s) => s.season === season);
  if (!known) {
    return { error: "UNKNOWN_SEASON" };
  }
  if (!ctx.tmdbTvId) {
    // The baseline catalog (Douban, Bangumi, …) has no episode list: the count and year are all
    // there is, and saying so tells it apart from a TMDB list that failed to load.
    return {
      ...known,
      ...(ctx.reportLiveFetch ? { live: false } : {}),
      episodesUnavailable: true,
    };
  }
  // The episode list is extra context: without it the count and year still answer.
  const all = await (
    ctx.loadSeason
      ? ctx.loadSeason(known.season)
      : ctx.tmdb.fetchSeasonEpisodes(ctx.tmdbTvId, known.season)
  ).catch(() => null);
  if (!all) {
    return ctx.reportLiveFetch ? { ...known, live: false } : known;
  }
  const from = typeof fromEpisode === "number" ? fromEpisode : 1;
  const latest = known.season >= 1 && ctx.seasons.every((s) => s.season <= known.season);
  const lastAired = ctx.now && latest ? lastAiredEpisode(all, ctx.now) : null;
  // A new TMDB entry lists placeholders before it dates the season (夜玲珑: one undated episode,
  // no first air date): the listing lags the platform, it does not bound the season.
  const undated =
    isUndatedNewestSeason(ctx.seasons, known.season) &&
    all.length > 0 &&
    all.every((e) => e.airDate === null);
  // TMDB names the season but lists and counts no episode in it (百家讲坛 tmdb:tv:103389 season 20
  // 「2020」, 海底小纵队 tmdb:tv:37472 season 11): there is no episode to bound or date it (#495, #509).
  const empty = all.length === 0 && !(known.episodeCount > 0);
  const listed = all.filter((e) => e.episode >= from);
  const episodes = listed.slice(0, MAX_EPISODES_IN_TOOL_RESULT);
  const next = listed[MAX_EPISODES_IN_TOOL_RESULT];
  return {
    ...known,
    ...(ctx.reportLiveFetch ? { live: true } : {}),
    ...(lastAired !== null ? { stillAiring: { lastAiredEpisode: lastAired } } : {}),
    ...(undated ? { undatedListing: true } : {}),
    ...(empty ? { emptySeason: true } : {}),
    episodes,
    ...(next ? { episodesTruncated: { total: all.length, nextFromEpisode: next.episode } } : {}),
  };
}

/**
 * The collection a Douban vendor links to. Its `url` / `uri` are mostly WeChat mini-program and
 * app deep links (`douban://…goToWXMiniProgram?path=…showId%3D…`, `txvideo://…?cid=…`) that no
 * adapter parses, but they carry the platform's ID in the query.
 */
function vendorCollection(
  ctx: ToolContext,
  vendor: Record<string, unknown>,
): { namespace?: Namespace; id?: string; unresolved?: string } {
  const key = typeof vendor.id === "string" ? vendor.id.toLowerCase() : "";
  const namespace = Object.hasOwn(PLATFORM_KEYS, key) ? PLATFORM_KEYS[key]! : null;
  const adapter =
    namespace && ctx.collectionNamespaces.includes(namespace)
      ? ctx.registry.get(namespace)
      : undefined;
  if (!namespace || !adapter) {
    return {};
  }
  const links = [vendor.url, vendor.uri].filter((x): x is string => typeof x === "string");
  const parsed = [...idHints(namespace, links.join(" ")), ...links].flatMap((input) => {
    const p = adapter.parseInput(input);
    return p ? [{ input, canonicalId: p.canonicalId }] : [];
  });
  // Prefer an ID over a link get_collection must canonicalize online (a Youku video).
  const chosen = parsed.find((p) => p.canonicalId !== null) ?? parsed[0];
  return chosen
    ? { namespace, id: chosen.canonicalId ?? chosen.input }
    : { namespace, unresolved: UNRESOLVED_LINK_HINT };
}

async function resolveLink(
  ctx: ToolContext,
  url: string,
): Promise<{ namespace: Namespace; canonicalId: string } | null> {
  for (const namespace of ctx.collectionNamespaces) {
    const adapter = ctx.registry.get(namespace);
    if (adapter && adapter.parseInput(url) !== null) {
      return { namespace, canonicalId: await adapter.canonicalize(url, ctx.outbound) };
    }
  }
  return null;
}

/**
 * Collection fetches of a session, in flight or done, so paging through a long collection (often
 * several windows in one turn, run side by side) fetches it once. Failed fetches are not kept.
 */
const collectionFetches = new WeakMap<
  ToolContext,
  Map<string, Promise<CollectionEvidenceResult>>
>();

async function getCollection(
  ctx: ToolContext,
  namespace: Namespace,
  id: string,
  fromPosition: unknown,
): Promise<unknown> {
  const adapter = ctx.collectionNamespaces.includes(namespace)
    ? ctx.registry.get(namespace)
    : undefined;
  if (!adapter || !isTier2Adapter(adapter)) {
    return { error: "UNKNOWN_NAMESPACE" };
  }
  const fetches =
    collectionFetches.get(ctx) ?? new Map<string, Promise<CollectionEvidenceResult>>();
  collectionFetches.set(ctx, fetches);
  let evidence;
  try {
    const canonicalId = await adapter.canonicalize(id, ctx.outbound);
    const key = `${namespace}:${canonicalId}`;
    let pending = fetches.get(key);
    if (!pending) {
      pending = adapter.fetchCollection(canonicalId, ctx.outbound);
      fetches.set(key, pending);
      void pending.then(
        (result) => result.status !== "found" && fetches.delete(key),
        () => fetches.delete(key),
      );
    }
    evidence = await pending;
  } catch (error) {
    if (error instanceof AdapterTransientError) {
      ctx.noteTransient(namespace, error.reason);
    }
    throw error;
  }
  if (evidence.status === "not_found") {
    ctx.noteNotFound?.(namespace);
    return { error: "NOT_FOUND", reason: evidence.reason ?? null };
  }
  if (evidence.status === "transient_error") {
    ctx.noteTransient(namespace, evidence.reason);
    return { error: "UPSTREAM_UNAVAILABLE", message: evidence.reason };
  }
  const { info } = evidence;
  const checks = await ctx.register(info, "agent_fetch");
  const from = typeof fromPosition === "number" ? fromPosition : 1;
  const listed = info.featureEpisodes.filter((ep) => ep.index >= from);
  const episodes = listed.slice(0, MAX_EPISODES_IN_TOOL_RESULT);
  const next = listed[MAX_EPISODES_IN_TOOL_RESULT];
  const total = info.featureEpisodes.length;
  return {
    namespace,
    ...(ctx.reportLiveFetch ? { live: true } : {}),
    canonicalId: info.canonicalId,
    title: info.title,
    originalTitle: info.originalTitle ?? null,
    year: info.year,
    mediaType: info.mediaType,
    featureEpisodeCount: info.featureEpisodes.length,
    ...(info.previewOnly ? { previewOnly: true } : {}),
    ...(info.cast ? { cast: info.cast } : {}),
    ...(info.directors ? { directors: info.directors } : {}),
    ...(info.synopsis ? { synopsis: info.synopsis } : {}),
    ...(typeof checks === "boolean" ? { passesAutomaticCheckWithDefaultMapping: checks } : checks),
    episodes: episodes.map((ep) => ({
      index: ep.index,
      title: ep.title ?? null,
      longTitle: ep.longTitle ?? null,
      airDate: ep.airDate ?? null,
      durationSeconds: ep.durationSeconds ?? null,
    })),
    ...(next ? { episodesTruncated: { total, nextFromPosition: next.index } } : {}),
  };
}

async function searchPlatform(
  ctx: ToolContext,
  platform: Namespace,
  keyword: string,
): Promise<unknown> {
  const adapter = ctx.registry.get(platform);
  if (!adapter || !isTier3Adapter(adapter)) {
    return { error: "SEARCH_UNAVAILABLE" };
  }
  let result;
  try {
    result = await adapter.search({ title: keyword }, ctx.outbound);
  } catch (error) {
    if (error instanceof AdapterTransientError) {
      ctx.noteTransient(platform, error.reason);
    }
    throw error;
  }
  if (result.status === "refused") {
    ctx.noteSearch(platform, "refused");
    return {
      error: "KEYWORD_REFUSED",
      message:
        "The platform refuses to search for this keyword; repeating it will not help, and it is no sign the platform lacks the title. Try a shorter or different title, or search_web.",
    };
  }
  if (result.status !== "ok") {
    // A failed search may have hidden the match: the platform's "not found" is then inconclusive.
    ctx.noteTransient(platform, result.reason);
    return { error: "UPSTREAM_UNAVAILABLE", message: result.reason };
  }
  ctx.noteSearch(platform, "answered");
  return {
    results: result.candidates,
    ...(platform === "bilibili" && result.candidates.length === 0
      ? { hint: BILIBILI_SEARCH_REGION_HINT }
      : {}),
  };
}

/** frodo's mini program search; Douban rate-limits it per IP, so failures are expected. */
async function searchDouban(outbound: OutboundClient, query: string): Promise<unknown[]> {
  const response = await fetchDoubanFrodo(
    outbound,
    `/search/weixin?q=${encodeURIComponent(query)}&start=0&count=10`,
    { kind: "platform" },
  );
  if (response.status !== 200) {
    throw new Error(`Douban search HTTP ${response.status}; try search_web instead`);
  }
  const items = (JSON.parse(response.body) as { items?: unknown[] }).items;
  return (Array.isArray(items) ? items : []).flatMap((raw) => {
    const item = raw as Record<string, unknown> | null;
    const target = item?.target as Record<string, unknown> | undefined;
    return target?.id
      ? [
          {
            id: String(target.id),
            type: item?.target_type ?? null,
            title: target.title ?? null,
            year: target.year ?? null,
            cardSubtitle: target.card_subtitle ?? null,
          },
        ]
      : [];
  });
}

async function search360kan(outbound: OutboundClient, query: string): Promise<unknown[]> {
  const response = await outbound.fetchExternal({
    kind: "platform",
    namespace: "360kan",
    url: `${KAN360_INDEX_API}?force_v=1&kw=${encodeURIComponent(query)}&pageno=1&v_ap=1&tab=all`,
  });
  if (response.status !== 200) {
    throw new Error(`360kan HTTP ${response.status}`);
  }
  const root = JSON.parse(response.body) as {
    code?: number;
    data?: { longData?: { rows?: unknown[] } };
  };
  if (root.code !== 0) {
    throw new Error(`360kan code ${String(root.code)}`);
  }
  return (root.data?.longData?.rows ?? []).slice(0, 10).flatMap((raw) => {
    const row = raw as Record<string, unknown> | null;
    return row
      ? [
          {
            title: row.titleTxt ?? null,
            year: row.year ?? null,
            category: row.cat_name ?? null,
            // Variety shows list every episode here: one link per platform names the collection.
            platformLinks: Object.fromEntries(
              Object.entries((row.playlinks as Record<string, unknown> | null) ?? {}).flatMap(
                ([key, value]) => {
                  const url = kan360PlaylinkUrl(value);
                  return url ? [[key, url]] : [];
                },
              ),
            ),
          },
        ]
      : [];
  });
}
