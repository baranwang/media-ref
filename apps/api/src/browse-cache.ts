import { isBrowseNamespace, type BrowseCache, type CatalogCard } from "@media-ref/core";

// Synthetic origin for cache keys; the Cache API only keys on URLs and never fetches them.
const CACHE_ORIGIN = "https://browse-cache.mediaref.internal/";

const TRENDING_KV_ENVELOPE_VERSION = 1;
const TRENDING_FRESH_TTL_SECONDS = 3600;
const TRENDING_STALE_COOLDOWN_SECONDS = 300;
const TRENDING_COLD_FAILURE_TTL_SECONDS = 60;
const TRENDING_MIN_REMAINING_L1_TTL_SECONDS = 60;

export interface BrowseL1Cache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface BrowseKvStore {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expiration?: number; expirationTtl?: number },
  ): Promise<void>;
}

export interface WorkersBrowseCacheOptions {
  l1?: BrowseL1Cache;
  kv?: BrowseKvStore;
  now?: () => number;
}

interface WorkersCacheStorage {
  default: BrowseL1Cache;
}

interface TrendingKvEnvelope {
  v: 1;
  fetchedAt: number;
  freshUntil: number;
  items: CatalogCard[];
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isKvRateLimitError(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    (error as { status?: unknown }).status === 429
  ) {
    return true;
  }
  return /\b429\b|too many requests|rate limit/i.test(formatError(error));
}

function isValidCatalogCard(value: unknown): value is CatalogCard {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const card = value as Record<string, unknown>;
  return (
    typeof card.key === "string" &&
    card.key.length > 0 &&
    typeof card.namespace === "string" &&
    isBrowseNamespace(card.namespace) &&
    (card.type === "movie" || card.type === "tv") &&
    typeof card.isAnime === "boolean" &&
    typeof card.title === "string" &&
    card.title.length > 0 &&
    (card.originalTitle === null || typeof card.originalTitle === "string") &&
    (card.year === null || (typeof card.year === "number" && Number.isFinite(card.year))) &&
    (card.posterUrl === null || typeof card.posterUrl === "string")
  );
}

function parseTrendingKvEnvelope(raw: string): TrendingKvEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== TRENDING_KV_ENVELOPE_VERSION ||
    typeof record.fetchedAt !== "number" ||
    !Number.isFinite(record.fetchedAt) ||
    typeof record.freshUntil !== "number" ||
    !Number.isFinite(record.freshUntil) ||
    !Array.isArray(record.items) ||
    record.items.length === 0 ||
    !record.items.every(isValidCatalogCard)
  ) {
    return null;
  }
  return {
    v: TRENDING_KV_ENVELOPE_VERSION,
    fetchedAt: record.fetchedAt,
    freshUntil: record.freshUntil,
    items: record.items,
  };
}

/**
 * Layered browse cache: Workers Cache API (L1, per data center) + Workers KV (L2, shared across
 * data centers with soft expiration for `trending:*` shelves). Detail and search entries stay on
 * L1 only. Returns undefined only when neither L1 nor KV is available.
 */
export function createWorkersBrowseCache(
  options: WorkersBrowseCacheOptions = {},
): BrowseCache | undefined {
  const storage = (globalThis as { caches?: Partial<WorkersCacheStorage> }).caches;
  const l1 = options.l1 ?? storage?.default;
  const kv = options.kv;
  if (!l1 && !kv) {
    return undefined;
  }
  const now = options.now ?? (() => Date.now());
  const toRequest = (key: string) => new Request(`${CACHE_ORIGIN}${encodeURIComponent(key)}`);

  async function readL1(key: string): Promise<unknown> {
    if (!l1) return null;
    try {
      const hit = await l1.match(toRequest(key));
      return hit ? ((await hit.json()) as unknown) : null;
    } catch (error) {
      console.warn("browse_cache", {
        event: "l1_read_failed",
        source: "l1",
        operation: "match",
        key,
        error: formatError(error),
      });
      return null;
    }
  }

  async function writeL1(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!l1) return;
    try {
      await l1.put(
        toRequest(key),
        new Response(JSON.stringify(value), {
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${ttlSeconds}`,
          },
        }),
      );
    } catch (error) {
      console.warn("browse_cache", {
        event: "l1_write_failed",
        source: "l1",
        operation: "put",
        key,
        error: formatError(error),
      });
    }
  }

  async function readKv(key: string): Promise<TrendingKvEnvelope | null> {
    if (!kv) return null;
    let raw: string | null;
    try {
      raw = await kv.get(key);
    } catch (error) {
      console.warn("browse_cache", {
        event: "kv_read_failed",
        source: "kv",
        operation: "get",
        key,
        error: formatError(error),
      });
      return null;
    }
    if (raw === null) return null;
    const envelope = parseTrendingKvEnvelope(raw);
    if (!envelope) {
      console.warn("browse_cache", {
        event: "kv_envelope_invalid",
        source: "kv",
        operation: "get",
        key,
      });
      return null;
    }
    return envelope;
  }

  async function writeKv(key: string, envelope: TrendingKvEnvelope): Promise<void> {
    if (!kv) return;
    try {
      // Pure soft expiration: never pass `expiration` or `expirationTtl`.
      await kv.put(key, JSON.stringify(envelope));
    } catch (error) {
      const rateLimited = isKvRateLimitError(error);
      console.warn("browse_cache", {
        event: rateLimited ? "kv_write_rate_limited" : "kv_write_failed",
        source: "kv",
        operation: "put",
        key,
        ...(rateLimited ? { status: 429 } : {}),
        error: formatError(error),
      });
    }
  }

  async function writeFreshTrending(key: string, items: CatalogCard[]): Promise<void> {
    const fetchedAt = now();
    const envelope: TrendingKvEnvelope = {
      v: TRENDING_KV_ENVELOPE_VERSION,
      fetchedAt,
      freshUntil: fetchedAt + TRENDING_FRESH_TTL_SECONDS * 1000,
      items,
    };
    await Promise.all([writeL1(key, items, TRENDING_FRESH_TTL_SECONDS), writeKv(key, envelope)]);
  }

  async function safeLoad(key: string, load: () => Promise<CatalogCard[]>): Promise<CatalogCard[]> {
    try {
      const cards = await load();
      return Array.isArray(cards) ? cards : [];
    } catch (error) {
      console.warn("browse_cache", {
        event: "trending_load_failed",
        source: "upstream",
        key,
        error: formatError(error),
      });
      return [];
    }
  }

  return {
    async get(key) {
      return readL1(key);
    },
    async put(key, value, ttlSeconds) {
      await writeL1(key, value, ttlSeconds);
    },
    async getOrLoadTrending(key, load, scheduleBackground) {
      const l1Hit = await readL1(key);
      if (Array.isArray(l1Hit) && l1Hit.every(isValidCatalogCard)) {
        return l1Hit;
      }
      if (l1Hit !== null) {
        console.warn("browse_cache", {
          event: "l1_value_invalid",
          source: "l1",
          operation: "match",
          key,
        });
      }

      const kvEnvelope = await readKv(key);
      if (kvEnvelope) {
        const currentMs = now();
        if (currentMs < kvEnvelope.freshUntil) {
          const remainingTtl = Math.max(
            TRENDING_MIN_REMAINING_L1_TTL_SECONDS,
            Math.ceil((kvEnvelope.freshUntil - currentMs) / 1000),
          );
          await writeL1(key, kvEnvelope.items, remainingTtl);
          return kvEnvelope.items;
        }

        // Soft-expired: finish writing the 300s L1 cooldown before starting background refresh
        // so a slow stale write can never overwrite a fast refresh result.
        await writeL1(key, kvEnvelope.items, TRENDING_STALE_COOLDOWN_SECONDS);
        const refreshWork = async () => {
          const freshItems = await safeLoad(key, load);
          if (freshItems.length === 0) {
            return;
          }
          await writeFreshTrending(key, freshItems);
        };
        if (scheduleBackground) {
          scheduleBackground(refreshWork);
        } else {
          void refreshWork();
        }
        return kvEnvelope.items;
      }

      const cards = await safeLoad(key, load);
      if (cards.length > 0) {
        await writeFreshTrending(key, cards);
        return cards;
      }
      // Cold start failure / empty result: never write to KV; remember briefly in L1 only.
      await writeL1(key, [], TRENDING_COLD_FAILURE_TTL_SECONDS);
      return [];
    },
  };
}
