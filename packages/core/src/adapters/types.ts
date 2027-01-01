import type { CatalogNamespace, MediaType, Namespace, PlatformNamespace } from "@media-ref/client";
import type { OutboundClient } from "../outbound.ts";

export type AdapterTier = 1 | 2 | 3;

export class InvalidNativeIdError extends Error {
  readonly code = "INVALID_NATIVE_ID" as const;
  readonly namespace: Namespace;
  readonly rawInput: string;
  readonly reason: string;

  constructor(namespace: Namespace, rawInput: string, reason: string) {
    super(`Invalid native ID for ${namespace}: ${reason}`);
    this.name = "InvalidNativeIdError";
    this.namespace = namespace;
    this.rawInput = rawInput;
    this.reason = reason;
  }
}

export class AdapterTransientError extends Error {
  readonly code = "ADAPTER_TRANSIENT_ERROR" as const;
  readonly namespace: Namespace;
  readonly reason: string;
  readonly retryAfterMs?: number;

  constructor(namespace: Namespace, reason: string, retryAfterMs?: number) {
    super(`Transient error from ${namespace}: ${reason}`);
    this.name = "AdapterTransientError";
    this.namespace = namespace;
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ParsedNativeIdInput {
  kind: string;
  id: string;
  /** Canonical ID when determinable synchronously without outbound resolution; otherwise null. */
  canonicalId: string | null;
}

export interface FeatureEpisode {
  /** 1-based ordinal in the feature episode list (excluding trailers/previews/extras). */
  index: number;
  nativeEpisodeId?: string;
  title?: string;
  longTitle?: string;
  durationSeconds?: number | null;
  airDate?: string | null;
}

export interface CollectionInfo {
  namespace: Namespace;
  canonicalId: string;
  title: string;
  originalTitle?: string | null;
  aliases?: readonly string[];
  year: number | null;
  mediaType: MediaType | null;
  /**
   * `mediaType` comes from a genre channel (动漫, 纪录片, 少儿, 国创), not from the platform calling
   * the collection a film or a series: those channels file films as well as series under tv.
   */
  mediaTypeFromGenre?: boolean;
  featureEpisodeCount: number | null;
  featureEpisodes: readonly FeatureEpisode[];
  /**
   * External IDs fetched directly from the platform/catalog during evidence check.
   * NEVER populated from submission input.
   */
  externalIds?: Partial<Record<Namespace, string>>;
  /** Douban only: platforms its "where to watch" lists (ads and unsupported platforms dropped). */
  listedPlatforms?: readonly PlatformNamespace[];
  /**
   * The platform itself marks the page as not released yet (预告片, 敬请期待) and it lists no feature
   * episode: only trailers or extras so far. Set only on such a positive mark, never because the
   * feature list is empty or unreadable (an old film whose rights expired looks the same) (#240).
   */
  previewOnly?: true;
  /**
   * Catalogs only (Douban, Bangumi): a film's runtime in minutes as the entry lists it (豆瓣
   * `durations`, Bangumi 片长). The gate reads a tv collection against it as the film in a genre or
   * series channel, as it does TMDB's runtime (#328).
   */
  runtimeMinutes?: number;
  /**
   * Douban only: the entry's premiere dates (`YYYY-MM-DD`) in the order its `pubdate` lists them,
   * one per region; dates given only to the year or month are left out. They place a per-season
   * entry on its TMDB series' season (ADR 0009).
   */
  premiereDates?: readonly string[];
  /**
   * Who the platform's own page credits, for the agents to check the work's identity against the
   * catalog's credits (#376): leading cast in billing order, directors, and a short synopsis. Read
   * only from responses the adapter already fetches; never used by the Evidence Gate.
   */
  cast?: readonly string[];
  directors?: readonly string[];
  synopsis?: string;
}

const MAX_CAST = 10;
const MAX_DIRECTORS = 5;
const MAX_SYNOPSIS_CHARS = 300;
/** Placeholder names platforms fill an empty credit with. */
const PLACEHOLDER_NAMES = new Set(["未知", "暂无", "无", "-"]);

function creditNames(raw: readonly unknown[] | undefined, limit: number): string[] {
  const names = new Set<string>();
  for (const entry of raw ?? []) {
    const name = typeof entry === "string" ? entry.replace(/\s+/gu, " ").trim() : "";
    if (name && !PLACEHOLDER_NAMES.has(name)) names.add(name);
    if (names.size >= limit) break;
  }
  return [...names];
}

/**
 * The `cast`, `directors` and `synopsis` fields of a CollectionInfo, from raw platform values: names
 * trimmed, deduplicated and capped, the synopsis on one line and cut to 300 characters. Empty
 * values are left out.
 */
export function collectionCredits(raw: {
  cast?: readonly unknown[];
  directors?: readonly unknown[];
  synopsis?: unknown;
}): Pick<CollectionInfo, "cast" | "directors" | "synopsis"> {
  const cast = creditNames(raw.cast, MAX_CAST);
  const directors = creditNames(raw.directors, MAX_DIRECTORS);
  const text = typeof raw.synopsis === "string" ? raw.synopsis.replace(/\s+/gu, " ").trim() : "";
  // Cut without leaving half a surrogate pair behind.
  const synopsis =
    text.length > MAX_SYNOPSIS_CHARS
      ? `${text.slice(0, MAX_SYNOPSIS_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
      : text;
  return {
    ...(cast.length > 0 ? { cast } : {}),
    ...(directors.length > 0 ? { directors } : {}),
    ...(synopsis ? { synopsis } : {}),
  };
}

/** The `name` of each record in a platform's people list (`[{ name: "李星瑶", … }]`). */
export function personNames(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.flatMap((entry) => {
        const name =
          entry && typeof entry === "object" ? (entry as Record<string, unknown>).name : null;
        return typeof name === "string" ? [name] : [];
      })
    : [];
}

/** 「2小时」, 「1小时20分钟」, 「1小时20分30秒」. A half (「1小时半」) is not read. */
const HOURS_RUNTIME =
  /(\d+(?:\.\d+)?)\s*个?\s*小[时時](?!\s*半)(?:\s*零?\s*(\d+)\s*分[钟鐘]?)?(?:\s*零?\s*(\d+)\s*秒)?/u;
/** 「17分钟」, 「80分钟30秒」, 「4分31秒」. A bare 「4分」 may be a score. */
const MINUTES_RUNTIME =
  /(\d+(?:\.\d+)?)\s*(?:分[钟鐘](?:\s*零?\s*(\d+)\s*秒)?|分\s*零?\s*(\d+)\s*秒)/u;
/** 「91秒」. */
const SECONDS_RUNTIME = /(\d+(?:\.\d+)?)\s*秒/u;

/**
 * The first runtime among a catalog's labels, in minutes (豆瓣 `durations` ["17分钟"],
 * ["120分钟(中国大陆)", "125分钟"], ["4分31秒"]; Bangumi 片长 "约90分钟"), or null when none states one.
 * Seconds make it a fraction: 「4分31秒」 is 4.52 (#623). A label of seconds alone counts only when no
 * label gives minutes or hours, as it may be a trailer's.
 */
export function parseRuntimeMinutes(labels: readonly unknown[]): number | null {
  const texts = labels.flatMap((l) => (typeof l === "string" ? [l.normalize("NFKC")] : []));
  const total = (hours = "0", minutes = "0", seconds = "0") =>
    Number(hours) * 60 + Number(minutes) + Number(seconds) / 60;
  for (const text of texts) {
    const hours = text.match(HOURS_RUNTIME);
    const minutes = text.match(MINUTES_RUNTIME);
    const runtime = hours
      ? total(hours[1], hours[2], hours[3])
      : minutes
        ? total("0", minutes[1], minutes[2] ?? minutes[3])
        : 0;
    if (runtime > 0) return runtime;
  }
  for (const text of texts) {
    const runtime = total("0", "0", text.match(SECONDS_RUNTIME)?.[1]);
    if (runtime > 0) return runtime;
  }
  return null;
}

export type CollectionEvidenceResult =
  | {
      status: "found";
      info: CollectionInfo;
    }
  | {
      status: "not_found";
      reason?: string;
    }
  | {
      status: "transient_error";
      reason: string;
      retryAfterMs?: number;
    };

export interface AdapterSearchQuery {
  title: string;
  originalTitle?: string | null;
  aliases?: readonly string[];
  year?: number | null;
  mediaType?: MediaType;
  season?: number | null;
  page?: number;
  limit?: number;
}

export interface AdapterSearchCandidate {
  canonicalId: string;
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  mediaType?: MediaType | null;
  episodeCount?: number | null;
  url?: string;
}

export type AdapterSearchResult =
  | {
      status: "ok";
      candidates: readonly AdapterSearchCandidate[];
    }
  /**
   * The platform will not search for this keyword, now or later. That says nothing about whether
   * it has the title: neither a failure to retry nor a search that found nothing (#652).
   */
  | { status: "refused"; reason: string }
  | {
      status: "transient_error";
      reason: string;
      retryAfterMs?: number;
    };

export interface Tier1Adapter<N extends Namespace = Namespace> {
  readonly namespace: N;
  readonly tier: 1;
  parseInput(raw: string): ParsedNativeIdInput | null;
  canonicalize(raw: string, outbound: OutboundClient): Promise<string>;
}

export interface Tier2Adapter<N extends Namespace = Namespace> {
  readonly namespace: N;
  readonly tier: 2;
  parseInput(raw: string): ParsedNativeIdInput | null;
  canonicalize(raw: string, outbound: OutboundClient): Promise<string>;
  fetchCollection(canonicalId: string, outbound: OutboundClient): Promise<CollectionEvidenceResult>;
}

export interface Tier3Adapter<N extends Namespace = Namespace> {
  readonly namespace: N;
  readonly tier: 3;
  parseInput(raw: string): ParsedNativeIdInput | null;
  canonicalize(raw: string, outbound: OutboundClient): Promise<string>;
  fetchCollection(canonicalId: string, outbound: OutboundClient): Promise<CollectionEvidenceResult>;
  search(query: AdapterSearchQuery, outbound: OutboundClient): Promise<AdapterSearchResult>;
}

export type MediaAdapter<N extends Namespace = Namespace> =
  | Tier1Adapter<N>
  | Tier2Adapter<N>
  | Tier3Adapter<N>;

export type PlatformAdapter<N extends PlatformNamespace = PlatformNamespace> = MediaAdapter<N>;
export type CatalogAdapter<N extends CatalogNamespace = CatalogNamespace> = MediaAdapter<N>;

export function isTier2Adapter<N extends Namespace>(
  adapter: MediaAdapter<N>,
): adapter is Tier2Adapter<N> | Tier3Adapter<N> {
  return adapter.tier >= 2;
}

export function isTier3Adapter<N extends Namespace>(
  adapter: MediaAdapter<N>,
): adapter is Tier3Adapter<N> {
  return adapter.tier === 3;
}

export interface AdapterRegistry {
  get(namespace: Namespace): MediaAdapter | undefined;
  has(namespace: Namespace): boolean;
  list(): readonly MediaAdapter[];
  listByMinTier(minTier: AdapterTier): readonly MediaAdapter[];
}

export interface CreateTier1AdapterOptions<N extends Namespace = Namespace> {
  namespace: N;
  parseInput(raw: string): ParsedNativeIdInput | null;
  resolveToCanonical?: (parsed: ParsedNativeIdInput, outbound: OutboundClient) => Promise<string>;
}

export function createTier1Adapter<N extends Namespace>(
  options: CreateTier1AdapterOptions<N>,
): Tier1Adapter<N> {
  return {
    namespace: options.namespace,
    tier: 1,
    parseInput(raw) {
      return options.parseInput(raw);
    },
    async canonicalize(raw, outbound) {
      const parsed = options.parseInput(raw);
      if (!parsed) {
        throw new InvalidNativeIdError(
          options.namespace,
          raw,
          `Unrecognized ${options.namespace} URL or ID`,
        );
      }
      if (parsed.canonicalId !== null) {
        return parsed.canonicalId;
      }
      if (!options.resolveToCanonical) {
        throw new InvalidNativeIdError(
          options.namespace,
          raw,
          `Cannot canonicalize ${options.namespace} input of kind "${parsed.kind}"`,
        );
      }
      return options.resolveToCanonical(parsed, outbound);
    },
  };
}
