import {
  EXTERNAL_ID_NAMESPACES,
  formatExternalKey,
  getNamespaceGroup,
  isPlatformNamespace,
  parseExternalKey,
  type BaselineSource,
  type ExternalId,
  type ExternalIdNamespace,
  type MediaSnapshot,
  type MediaType,
  type Namespace,
  type NamespaceGroup,
  type SeasonSnapshot,
} from "@media-ref/client";
import type {
  Database,
  Db,
  DemandsTable,
  ExternalIdNamespaceRow,
  SeasonSnapshotRow,
} from "@media-ref/db";
import { sql, type ExpressionBuilder, type Selectable, type Transaction } from "kysely";
import {
  createDefaultAdapterRegistry,
  isTier2Adapter,
  type AdapterRegistry,
} from "./adapters/index.ts";
import {
  parseCatalogTargetKey,
  resolveCatalogTargetSnapshot,
  type CatalogGatewayConfig,
  type CatalogTargetInitialAssociation,
} from "./catalog-gateway.ts";
import {
  computeNotFoundBackoffSeconds,
  DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
  isMediaDemandCoveredInTx,
  lockDemandWithExternalKeyDemandsInTx,
  mergeExternalKeyDemandsIntoMedia,
  hasCorrectionForDemandRoundInTx,
  settleDemandAfterSubmissionInTx,
  settleOrphanedReviewDemandsInTx,
} from "./demands.ts";

export { computeNotFoundBackoffSeconds, DEFAULT_NOT_FOUND_BACKOFF_SECONDS } from "./demands.ts";
import {
  findAnnualPartParent,
  lockAnnualPartParentInTx,
  type AnnualPartParentMatch,
} from "./annual-part.ts";
import {
  findReusableMediaForPrefetchedCatalogInTx,
  resolveCanonicalMediaIdInTx,
  type CatalogEntrySeasonPlacement,
} from "./duplicate-merge-policy.ts";
import {
  enqueueJob,
  enqueueSeedEvidenceCheckForAssociation,
  type BackgroundJob,
  type JobExecutionContext,
  type JobExecutionOutcome,
  type JobHandler,
} from "./jobs.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import {
  isAssociationNamespace,
  isUuid,
  ensureInitialCatalogAssociationInTx,
} from "./media-service.ts";
import { backfillMissingExternalIdsInTx } from "./external-ids.ts";
import type { ExternalHttpResponse, OutboundClient } from "./outbound.ts";
import { formatUtcDate } from "./tmdb-sync.ts";
import {
  createTmdbGateway,
  parseTmdbNativeId,
  type TmdbGateway,
  type TmdbGatewayConfig,
} from "./tmdb.ts";

export const EXPLORATION_JOB_TYPE = "exploration";
export const TMDB_DAILY_EXPORTS_JOB_TYPE = "tmdb_daily_exports";
export const TMDB_DAILY_EXPORTS_SYNC_KEY = "tmdb_daily_exports";
export const DEFAULT_TMDB_EXPORTS_BASE_URL = "https://files.tmdb.org/p/exports";
export const DEFAULT_EXPLORATION_DAILY_BUDGET = 100;
/** Model tokens (input + output) the agent may spend per UTC day before scheduling stops. */
export const DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET = 1_000_000_000;
export const DEFAULT_EXPLORATION_BATCH_SIZE = 10;
export const DEFAULT_EXPLORATION_LEASE_DURATION_MS = 15 * 60 * 1000;
export const DEFAULT_EXPLORATION_JOB_MAX_ATTEMPTS = 3;
/**
 * Platform demands of one media share a job (#239): at most this many seasons, explored one after
 * another so no two runs search the same platform pages for one show at the same time.
 */
export const DEFAULT_EXPLORATION_MAX_SEASONS_PER_JOB = 3;
/**
 * Wall clock of a job holding several seasons: the same 5 minutes as one run, shared by its
 * seasons, so the job keeps a single run's lease and fits one worker invocation. A season that
 * would start with less than `MIN_SEASON_RUN_MS` left is handed back at once; the scheduler gives
 * it to the next job of its media.
 */
export const DEFAULT_EXPLORATION_BATCH_TIME_BUDGET_MS = 5 * 60 * 1000;
const MIN_SEASON_RUN_MS = 90 * 1000;
/** Wait before a demand with a transient outcome (a source down, a timeout) is explored again. */
export const DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS = 60 * 60 * 1000;
/**
 * A demand due for longer than this can take the one place each batch keeps for the longest wait
 * (#528). Without it, demands asked for once wait forever while hotter ones fill the daily budget.
 */
export const EXPLORATION_OVERDUE_MS = 24 * 60 * 60 * 1000;

const UTC_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d*$/;
const EXPORT_UPSERT_CHUNK_SIZE = 1000;
const MAX_TMDB_EXPORT_AGE_DAYS = 3;
const INVALID_KEY_RETRY_DELAY_MS = 30 * 86_400_000;

function invalidKeyUpdate(now: Date) {
  return {
    status: "invalid_key" as const,
    next_eligible_at: new Date(now.getTime() + INVALID_KEY_RETRY_DELAY_MS),
    lease_expires_at: null,
    updated_at: now,
  };
}
const EXTERNAL_ID_NAMESPACE_SET: ReadonlySet<string> = new Set(EXTERNAL_ID_NAMESPACES);

export interface ExplorationSchedulerConfig {
  dailyBudget: number;
  dailyTokenBudget: number | "gateway";
  batchSize: number;
  leaseDurationMs: number;
  notFoundBackoffSeconds: readonly number[];
  transientRetryDelayMs?: number;
  jobMaxAttempts?: number;
  /** Seasons of one media explored in one platform job (#239); 1 turns batching off. */
  maxSeasonsPerJob?: number;
  /** Wall clock of a job holding several seasons, shared by them. */
  batchTimeBudgetMs?: number;
}

export interface SyncTmdbDailyExportsOptions {
  date?: string | Date;
  mediaTypes?: readonly MediaType[];
  exportBaseUrl?: string;
  replaceExisting?: boolean;
  timeoutMs?: number;
}

export interface TmdbExportMediaTypeSyncResult {
  mediaType: MediaType;
  ok: boolean;
  exportedDate: string;
  url: string;
  count: number;
  status?: number;
  error?: string;
}

export interface SyncTmdbDailyExportsResult {
  exportedDate: string;
  movie?: TmdbExportMediaTypeSyncResult;
  tv?: TmdbExportMediaTypeSyncResult;
  totalSynced: number;
}

export interface SeedTmdbExportIdEntry {
  mediaType: MediaType;
  tmdbId: string;
  exportedDate?: string;
}

export interface EnqueueTmdbDailyExportsOptions {
  now?: Date;
  date?: string | Date;
  priority?: number;
  maxAttempts?: number;
}

export interface EnqueueTmdbDailyExportsResult {
  enqueued: boolean;
  reason: "enqueued" | "already_active" | "already_synced_today" | "failed_today";
  exportDate: string;
  job?: BackgroundJob;
}

export interface CreateTmdbDailyExportsJobHandlerOptions {
  exportBaseUrl?: string;
  timeoutMs?: number;
}

export interface ScheduleExplorationJobsOptions {
  now?: Date;
  config?: Partial<ExplorationSchedulerConfig>;
  adapterRegistry?: AdapterRegistry;
}

export interface ScheduleExplorationJobsResult {
  budgetDate: string;
  dailyBudget: number;
  consumedBefore: number;
  consumedAfter: number;
  remainingBudget: number;
  invalidKeysMarked: number;
  scheduledCount: number;
  jobs: BackgroundJob[];
}

export interface ExplorationJobPayload {
  demandId: string;
  mediaId: string | null;
  externalKey: string | null;
  season: number | null;
  namespaceGroup: NamespaceGroup;
  targetNamespaces: Namespace[];
  demandLeaseGeneration: number;
  /**
   * Every demand of a platform job that holds several seasons of one media (#239), the first being
   * `demandId`. Absent on single-demand jobs, including those queued before batching.
   */
  seasonDemands?: ExplorationSeasonDemand[];
}

export interface ExplorationSeasonDemand {
  demandId: string;
  season: number | null;
  demandLeaseGeneration: number;
}

export interface ExplorationTargetMedia {
  id: string;
  type: MediaType;
  baseline: BaselineSource | null;
  snapshot: MediaSnapshot;
  externalIds: readonly ExternalId[];
}

export interface ExplorationExecutionContext {
  db: Db;
  outbound: OutboundClient;
  adapterRegistry: AdapterRegistry;
  jobId: string;
  jobLeaseGeneration: number;
  demandId: string;
  demandLeaseGeneration: number;
  media: ExplorationTargetMedia;
  season: number | null;
  namespaceGroup: NamespaceGroup;
  targetNamespaces: readonly Namespace[];
  /** For catalog exploration: TMDB `/find` and detail lookups. */
  tmdbGateway: TmdbGateway;
  now: Date;
  /**
   * Wall clock left for this run when it shares a job with other seasons (#239). The executor
   * stops at the lower of this and its own cap.
   */
  timeBudgetMs?: number;
  /**
   * Set when the job holds several seasons (#239): the demand this run is for, folded into the
   * change requests' task ids so each season submits its own. `jobId` still fences the lease.
   */
  submissionScope?: string;
}

export type PlatformExplorationOutcome =
  | {
      namespace: Namespace;
      status: "submitted";
      changeRequestId?: string;
      nativeId?: string;
      /** Written straight into the library (agent external ID), no change request to wait for. */
      directWrite?: boolean;
      reason?: string;
      durationMs?: number;
    }
  | {
      namespace: Namespace;
      status: "already_confirmed";
      reason?: string;
      durationMs?: number;
    }
  | {
      namespace: Namespace;
      status: "rejected";
      changeRequestId: string;
      reason: string;
      durationMs?: number;
    }
  | {
      namespace: Namespace;
      status: "not_found";
      reason?: string;
      /**
       * Nothing was there to check: no candidate came up and the platform has no search of its own
       * (#346) or refuses to search for the title (#652). The demand backs off as not found, but the platform is not recorded as checked.
       */
      unsearched?: true;
      durationMs?: number;
    }
  | {
      namespace: Namespace;
      status: "transient_error";
      reason: string;
      retryAfterMs?: number;
      durationMs?: number;
    };

/** Platforms a run looked through and found nothing on: what `platform_checks` records. */
function checkedNotFoundNamespaces(outcomes: readonly PlatformExplorationOutcome[]): Namespace[] {
  return outcomes.flatMap((o) => (o.status === "not_found" && !o.unsearched ? [o.namespace] : []));
}

export interface ExplorationExecutionResult {
  platformOutcomes: readonly PlatformExplorationOutcome[];
  durationMs?: number;
  /** Model tokens (cache reads included) and turns this run used. */
  tokens?: number;
  steps?: number;
}

export type ExplorationExecutor = (
  ctx: ExplorationExecutionContext,
) => Promise<ExplorationExecutionResult>;

export type CatalogVerificationResult =
  | {
      status: "found";
      canonicalKey?: string;
      aliases?: readonly string[];
      mediaType: MediaType;
      baseline: BaselineSource | null;
      snapshot: MediaSnapshot;
      externalIds?: Partial<Record<ExternalIdNamespace, string>>;
      initialAssociation?: CatalogTargetInitialAssociation | null;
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

export interface CatalogVerifierDeps {
  outbound: OutboundClient;
  adapterRegistry: AdapterRegistry;
  tmdbGateway: TmdbGateway;
  tmdbConfig?: TmdbGatewayConfig;
  catalogConfig?: CatalogGatewayConfig;
}

export type ExternalKeyCatalogVerifier = (
  externalKey: string,
  deps: CatalogVerifierDeps,
) => Promise<CatalogVerificationResult>;

export interface ExplorationJobHandlerOptions {
  adapterRegistry?: AdapterRegistry;
  catalogConfig?: CatalogGatewayConfig;
  tmdbConfig?: TmdbGatewayConfig;
  tmdbGateway?: TmdbGateway;
  config?: Partial<ExplorationSchedulerConfig>;
  executor?: ExplorationExecutor;
  catalogVerifier?: ExternalKeyCatalogVerifier;
}

type DbExecutor = Db | Transaction<Database>;

function isExternalIdNamespace(value: string): value is ExternalIdNamespace {
  return EXTERNAL_ID_NAMESPACE_SET.has(value);
}

function parsePositiveIdString(value: unknown): string | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (POSITIVE_INT_STRING_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function parseSeasonsSnapshotJson(raw: unknown): SeasonSnapshot[] {
  let entries: SeasonSnapshotRow[] = [];
  if (Array.isArray(raw)) {
    entries = raw as SeasonSnapshotRow[];
  } else if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        entries = parsed as SeasonSnapshotRow[];
      }
    } catch {
      entries = [];
    }
  }

  return entries.map((entry) => ({
    season: entry.season,
    episodeCount: entry.episodeCount,
    airYear: entry.airYear ?? null,
  }));
}

function extractRegularTvSeasons(seasons: readonly SeasonSnapshot[]): number[] {
  const unique = new Set<number>();
  for (const s of seasons) {
    if (Number.isInteger(s.season) && s.season >= 1) {
      unique.add(s.season);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function resolveUtcDateString(date: string | Date | undefined): string {
  if (date === undefined) {
    return formatUtcDate(new Date());
  }
  if (date instanceof Date) {
    return formatUtcDate(date);
  }
  const trimmed = date.trim();
  if (!UTC_DATE_PATTERN.test(trimmed)) {
    throw new Error(`Invalid UTC date string "${date}"; expected YYYY-MM-DD`);
  }
  return trimmed;
}

export function formatTmdbExportDate(utcDate: string): string {
  const match = utcDate.trim().match(UTC_DATE_PATTERN);
  if (!match) {
    throw new Error(`Invalid UTC date string "${utcDate}"; expected YYYY-MM-DD`);
  }
  return `${match[2]}_${match[3]}_${match[1]}`;
}

export function buildTmdbExportUrl(
  mediaType: MediaType,
  utcDate: string,
  baseUrl: string = DEFAULT_TMDB_EXPORTS_BASE_URL,
): string {
  const formatted = formatTmdbExportDate(utcDate);
  const filePrefix = mediaType === "movie" ? "movie_ids" : "tv_series_ids";
  return `${trimTrailingSlash(baseUrl)}/${filePrefix}_${formatted}.json.gz`;
}

export function parseExplorationBackoffSeconds(
  raw: string | undefined,
  fallback: readonly number[] = DEFAULT_NOT_FOUND_BACKOFF_SECONDS,
): number[] {
  if (!raw || raw.trim() === "") {
    return [...fallback];
  }
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return [...fallback];
  }

  const parsed: number[] = [];
  for (const part of parts) {
    if (!POSITIVE_INT_STRING_PATTERN.test(part)) {
      return [...fallback];
    }
    const seconds = Number.parseInt(part, 10);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      return [...fallback];
    }
    parsed.push(seconds);
  }

  return parsed;
}

export function resolveExplorationSchedulerConfig(
  partial: Partial<ExplorationSchedulerConfig> = {},
): ExplorationSchedulerConfig {
  const dailyBudget =
    partial.dailyBudget !== undefined &&
    Number.isInteger(partial.dailyBudget) &&
    partial.dailyBudget >= 0
      ? partial.dailyBudget
      : DEFAULT_EXPLORATION_DAILY_BUDGET;

  const dailyTokenBudget =
    partial.dailyTokenBudget === "gateway" ||
    (partial.dailyTokenBudget !== undefined &&
      Number.isFinite(partial.dailyTokenBudget) &&
      partial.dailyTokenBudget >= 0)
      ? partial.dailyTokenBudget
      : DEFAULT_EXPLORATION_DAILY_TOKEN_BUDGET;

  const batchSize =
    partial.batchSize !== undefined && Number.isInteger(partial.batchSize) && partial.batchSize > 0
      ? partial.batchSize
      : DEFAULT_EXPLORATION_BATCH_SIZE;

  const leaseDurationMs =
    partial.leaseDurationMs !== undefined &&
    Number.isFinite(partial.leaseDurationMs) &&
    partial.leaseDurationMs > 0
      ? partial.leaseDurationMs
      : DEFAULT_EXPLORATION_LEASE_DURATION_MS;

  const rawBackoff = partial.notFoundBackoffSeconds;
  const notFoundBackoffSeconds =
    rawBackoff && rawBackoff.length > 0 && rawBackoff.every((v) => Number.isFinite(v) && v > 0)
      ? [...rawBackoff]
      : [...DEFAULT_NOT_FOUND_BACKOFF_SECONDS];

  const transientRetryDelayMs =
    partial.transientRetryDelayMs !== undefined &&
    Number.isFinite(partial.transientRetryDelayMs) &&
    partial.transientRetryDelayMs >= 0
      ? partial.transientRetryDelayMs
      : DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS;

  const jobMaxAttempts =
    partial.jobMaxAttempts !== undefined &&
    Number.isInteger(partial.jobMaxAttempts) &&
    partial.jobMaxAttempts > 0
      ? partial.jobMaxAttempts
      : DEFAULT_EXPLORATION_JOB_MAX_ATTEMPTS;

  const maxSeasonsPerJob =
    partial.maxSeasonsPerJob !== undefined &&
    Number.isInteger(partial.maxSeasonsPerJob) &&
    partial.maxSeasonsPerJob > 0
      ? partial.maxSeasonsPerJob
      : DEFAULT_EXPLORATION_MAX_SEASONS_PER_JOB;

  const batchTimeBudgetMs =
    partial.batchTimeBudgetMs !== undefined &&
    Number.isFinite(partial.batchTimeBudgetMs) &&
    partial.batchTimeBudgetMs > 0
      ? partial.batchTimeBudgetMs
      : DEFAULT_EXPLORATION_BATCH_TIME_BUDGET_MS;

  return {
    dailyBudget,
    dailyTokenBudget,
    batchSize,
    leaseDurationMs,
    notFoundBackoffSeconds,
    transientRetryDelayMs,
    jobMaxAttempts,
    maxSeasonsPerJob,
    batchTimeBudgetMs,
  };
}

/**
 * Catalog namespaces the agent has a candidate source for: Douban via IMDb lookup (change request)
 * and the TMDB external ID via TMDB `/find` (written directly). Bangumi has no source yet.
 */
const CATALOG_EXPLORATION_NAMESPACES: ReadonlySet<Namespace> = new Set(["douban"]);

/**
 * Namespaces exploration can target. Platforms only need `fetchCollection` (Tier 2+): candidates
 * come from the discovery sources, not platform search. Catalog targets are the namespaces in
 * `CATALOG_EXPLORATION_NAMESPACES` with a Tier 2+ adapter, plus `tmdb` (an external ID, no adapter).
 */
export function getExplorationTargetNamespaces(
  adapterRegistry: AdapterRegistry,
  namespaceGroup: NamespaceGroup,
): Namespace[] {
  const targets = new Set<Namespace>(namespaceGroup === "catalog" ? ["tmdb"] : []);
  for (const adapter of adapterRegistry.list()) {
    const explorable =
      isTier2Adapter(adapter) &&
      (namespaceGroup === "platform" || CATALOG_EXPLORATION_NAMESPACES.has(adapter.namespace));
    if (explorable && getNamespaceGroup(adapter.namespace) === namespaceGroup) {
      targets.add(adapter.namespace);
    }
  }
  return [...targets].sort();
}

function hasGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function gunzipToUtf8(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i) & 0xff;
  }
  return bytes;
}

async function decodeTmdbExportResponseText(response: ExternalHttpResponse): Promise<string> {
  if (response.bodyBytes && response.bodyBytes.byteLength > 0) {
    if (hasGzipMagic(response.bodyBytes)) {
      return gunzipToUtf8(response.bodyBytes);
    }
    return new TextDecoder().decode(response.bodyBytes);
  }

  const body = response.body;
  if (body.length === 0) {
    return "";
  }

  if (response.headers["content-transfer-encoding"]?.toLowerCase() === "base64") {
    const decoded = decodeBase64ToBytes(body);
    if (hasGzipMagic(decoded)) {
      return gunzipToUtf8(decoded);
    }
    return new TextDecoder().decode(decoded);
  }

  if (body.length >= 2 && body.charCodeAt(0) === 0x1f && body.charCodeAt(1) === 0x8b) {
    const rawBytes = new Uint8Array(body.length);
    for (let i = 0; i < body.length; i += 1) {
      rawBytes[i] = body.charCodeAt(i) & 0xff;
    }
    return gunzipToUtf8(rawBytes);
  }

  return body;
}

function parseTmdbExportNdjsonIds(ndjson: string): string[] {
  const ids = new Set<string>();
  const lines = ndjson.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const id = parsePositiveIdString((parsed as Record<string, unknown>).id);
    if (id) {
      ids.add(id);
    }
  }

  return [...ids];
}

async function upsertTmdbExportIdRows(
  executor: DbExecutor,
  rows: ReadonlyArray<{ media_type: MediaType; tmdb_id: string; exported_date: string }>,
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }

  for (let i = 0; i < rows.length; i += EXPORT_UPSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + EXPORT_UPSERT_CHUNK_SIZE);
    await executor
      .insertInto("tmdb_daily_export_ids")
      .values(chunk)
      .onConflict((oc) =>
        oc.columns(["media_type", "tmdb_id"]).doUpdateSet({
          exported_date: (eb) => eb.ref("excluded.exported_date"),
        }),
      )
      .execute();
  }

  return rows.length;
}

export async function seedTmdbExportIds(
  db: Db,
  entries: readonly SeedTmdbExportIdEntry[],
  defaultExportedDate: string = formatUtcDate(new Date()),
): Promise<number> {
  const normalizedDate = resolveUtcDateString(defaultExportedDate);
  const deduped = new Map<
    string,
    { media_type: MediaType; tmdb_id: string; exported_date: string }
  >();

  for (const entry of entries) {
    const id = parsePositiveIdString(entry.tmdbId);
    if (!id) {
      throw new Error(`Invalid TMDB ID for export seed: "${entry.tmdbId}"`);
    }
    const entryDate = entry.exportedDate
      ? resolveUtcDateString(entry.exportedDate)
      : normalizedDate;
    deduped.set(`${entry.mediaType}:${id}`, {
      media_type: entry.mediaType,
      tmdb_id: id,
      exported_date: entryDate,
    });
  }

  return db.transaction().execute((trx) => upsertTmdbExportIdRows(trx, [...deduped.values()]));
}

export async function syncTmdbDailyExports(
  db: Db,
  outbound: OutboundClient,
  options: SyncTmdbDailyExportsOptions = {},
): Promise<SyncTmdbDailyExportsResult> {
  const exportedDate = resolveUtcDateString(options.date);
  const mediaTypes = options.mediaTypes ?? (["movie", "tv"] as const);
  const baseUrl = options.exportBaseUrl ?? DEFAULT_TMDB_EXPORTS_BASE_URL;
  const replaceExisting = options.replaceExisting !== false;

  const result: SyncTmdbDailyExportsResult = {
    exportedDate,
    totalSynced: 0,
  };

  for (const mediaType of mediaTypes) {
    const url = buildTmdbExportUrl(mediaType, exportedDate, baseUrl);
    let response: ExternalHttpResponse;
    try {
      response = await outbound.fetchExternal({
        kind: "catalog",
        namespace: "tmdb",
        url,
        method: "GET",
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      const entry: TmdbExportMediaTypeSyncResult = {
        mediaType,
        ok: false,
        exportedDate,
        url,
        count: 0,
        error: error instanceof Error ? error.message : String(error),
      };
      result[mediaType] = entry;
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      const entry: TmdbExportMediaTypeSyncResult = {
        mediaType,
        ok: false,
        exportedDate,
        url,
        count: 0,
        status: response.status,
        error: `TMDB export returned HTTP ${response.status}`,
      };
      result[mediaType] = entry;
      continue;
    }

    let text: string;
    try {
      text = await decodeTmdbExportResponseText(response);
    } catch (error) {
      const entry: TmdbExportMediaTypeSyncResult = {
        mediaType,
        ok: false,
        exportedDate,
        url,
        count: 0,
        status: response.status,
        error: `Failed to decode TMDB export: ${error instanceof Error ? error.message : String(error)}`,
      };
      result[mediaType] = entry;
      continue;
    }

    const ids = parseTmdbExportNdjsonIds(text);
    const rows = ids.map((tmdbId) => ({
      media_type: mediaType,
      tmdb_id: tmdbId,
      exported_date: exportedDate,
    }));

    await db.transaction().execute(async (trx) => {
      await upsertTmdbExportIdRows(trx, rows);
      if (replaceExisting) {
        await trx
          .deleteFrom("tmdb_daily_export_ids")
          .where("media_type", "=", mediaType)
          .where("exported_date", "!=", exportedDate)
          .execute();
      }
    });

    const entry: TmdbExportMediaTypeSyncResult = {
      mediaType,
      ok: true,
      exportedDate,
      url,
      count: ids.length,
      status: response.status,
    };
    result[mediaType] = entry;
    result.totalSynced += ids.length;
  }

  return result;
}

export async function enqueueTmdbDailyExportsIfDue(
  db: Db,
  options: EnqueueTmdbDailyExportsOptions = {},
): Promise<EnqueueTmdbDailyExportsResult> {
  const now = options.now ?? new Date();
  const exportDate = options.date ? resolveUtcDateString(options.date) : formatUtcDate(now);

  const cursorRow = await db
    .selectFrom("sync_state")
    .select("last_synced_date")
    .where("sync_key", "=", TMDB_DAILY_EXPORTS_SYNC_KEY)
    .executeTakeFirst();

  if (cursorRow && cursorRow.last_synced_date >= exportDate) {
    return {
      enqueued: false,
      reason: "already_synced_today",
      exportDate,
    };
  }

  const dedupeKey = `${TMDB_DAILY_EXPORTS_JOB_TYPE}:${exportDate}`;
  const failedToday = await db
    .selectFrom("background_jobs")
    .select("id")
    .where("dedupe_key", "=", dedupeKey)
    .where("status", "=", "failed")
    .executeTakeFirst();

  if (failedToday) {
    return {
      enqueued: false,
      reason: "failed_today",
      exportDate,
    };
  }

  const enqueued = await enqueueJob(db, {
    jobType: TMDB_DAILY_EXPORTS_JOB_TYPE,
    dedupeKey,
    payload: { exportDate },
    priority: options.priority ?? 0,
    runAfter: now,
    maxAttempts: options.maxAttempts ?? 5,
  });

  return {
    enqueued: enqueued.created,
    reason: enqueued.created ? "enqueued" : "already_active",
    exportDate,
    job: enqueued.job,
  };
}

export function createTmdbDailyExportsJobHandler(
  options: CreateTmdbDailyExportsJobHandlerOptions = {},
): JobHandler {
  return async (ctx): Promise<JobExecutionOutcome> => {
    const rawDate = ctx.job.payload.exportDate;
    const exportDate =
      typeof rawDate === "string" && UTC_DATE_PATTERN.test(rawDate.trim())
        ? rawDate.trim()
        : formatUtcDate(ctx.now);

    const summary = await syncTmdbDailyExports(ctx.db, ctx.outbound, {
      date: exportDate,
      exportBaseUrl: options.exportBaseUrl,
      timeoutMs: options.timeoutMs,
    });

    const errors: string[] = [];
    if (!summary.movie?.ok) {
      errors.push(summary.movie?.error ?? "movie export sync failed");
    }
    if (!summary.tv?.ok) {
      errors.push(summary.tv?.error ?? "tv export sync failed");
    }

    if (errors.length > 0) {
      return {
        status: "retry",
        errorMessage: errors.join("; "),
      };
    }

    return {
      status: "completed",
      result: summary as unknown as Record<string, unknown>,
      async onCommit(trx) {
        const metadata = {
          movieCount: summary.movie?.count ?? 0,
          tvCount: summary.tv?.count ?? 0,
          totalSynced: summary.totalSynced,
          lastRunAt: ctx.now.toISOString(),
        };

        await trx
          .insertInto("sync_state")
          .values({
            sync_key: TMDB_DAILY_EXPORTS_SYNC_KEY,
            last_synced_date: exportDate,
            metadata: JSON.stringify(metadata),
            updated_at: ctx.now,
          })
          .onConflict((oc) =>
            oc.column("sync_key").doUpdateSet({
              last_synced_date: sql<string>`greatest(sync_state.last_synced_date, excluded.last_synced_date)`,
              metadata: JSON.stringify(metadata),
              updated_at: ctx.now,
            }),
          )
          .execute();
      },
    };
  };
}

/** Demands the scheduler may lease now: due ones, and leases that ran out. */
function eligibleDemand(eb: ExpressionBuilder<Database, "demands">, now: Date) {
  return eb.or([
    eb.and([
      eb("status", "in", ["open", "not_found", "invalid_key"]),
      eb("next_eligible_at", "<=", now),
    ]),
    eb.and([
      eb("status", "=", "leased"),
      eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now)]),
    ]),
  ]);
}

/**
 * Takes the rows of the unfinished exploration jobs that still hold a demand whose lease ran out,
 * whether the demand led that job or was one of its seasons. The scheduler holds the demand by
 * now, while a job's commit, failure write and start take the job row first and then its demands
 * (see `ADVISORY_LOCK_CLASSES`): so it never waits here (SKIP LOCKED), and returns null when
 * another transaction has one of the rows. That job is being settled or started; the caller leaves
 * the demand for a later tick (#283).
 */
async function lockJobsHoldingExpiredDemandInTx(
  trx: Transaction<Database>,
  demand: Selectable<DemandsTable>,
): Promise<string[] | null> {
  if (demand.status !== "leased" || demand.lease_generation === 0) return [];
  const holding = () =>
    trx
      .selectFrom("background_jobs")
      .select("id")
      .where("job_type", "=", EXPLORATION_JOB_TYPE)
      .where("status", "in", ["pending", "leased"])
      .where((eb) =>
        eb.or([
          eb(
            "dedupe_key",
            "=",
            `${EXPLORATION_JOB_TYPE}:${demand.id}:gen:${demand.lease_generation}`,
          ),
          eb(
            sql<string>`payload->'seasonDemands'`,
            "@>",
            sql<string>`${JSON.stringify([{ demandId: demand.id, demandLeaseGeneration: demand.lease_generation }])}::jsonb`,
          ),
        ]),
      )
      .orderBy("id");
  const all = await holding().execute();
  if (all.length === 0) return [];
  const locked = await holding().forUpdate().skipLocked().execute();
  return locked.length === all.length ? locked.map((row) => row.id) : null;
}

/**
 * Leases one demand for a new exploration job and returns its lease generation. A demand whose
 * lease ran out fails the jobs still holding it (`supersededJobIds`, from
 * `lockJobsHoldingExpiredDemandInTx`).
 */
async function leaseDemandForExplorationInTx(
  trx: Transaction<Database>,
  demand: Selectable<DemandsTable>,
  supersededJobIds: readonly string[],
  leaseExpiresAt: Date,
  now: Date,
): Promise<number> {
  if (supersededJobIds.length > 0) {
    await trx
      .updateTable("background_jobs")
      .set({
        status: "failed",
        error_message: "demand_lease_expired_superseded",
        lease_expires_at: null,
        updated_at: now,
      })
      .where("id", "in", [...supersededJobIds])
      .where("status", "in", ["pending", "leased"])
      .execute();
  }

  const newLeaseGeneration = demand.lease_generation + 1;
  await trx
    .updateTable("demands")
    .set({
      status: "leased",
      lease_generation: newLeaseGeneration,
      lease_expires_at: leaseExpiresAt,
      updated_at: now,
    })
    .where("id", "=", demand.id)
    .execute();
  return newLeaseGeneration;
}

export async function scheduleExplorationJobs(
  db: Db,
  options: ScheduleExplorationJobsOptions = {},
): Promise<ScheduleExplorationJobsResult> {
  const now = options.now ?? new Date();
  const config = resolveExplorationSchedulerConfig(options.config);
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();
  const budgetDate = formatUtcDate(now);

  const tier3ByGroup: Record<NamespaceGroup, Namespace[]> = {
    platform: getExplorationTargetNamespaces(adapterRegistry, "platform"),
    catalog: getExplorationTargetNamespaces(adapterRegistry, "catalog"),
  };

  const eligibleGroups: NamespaceGroup[] = [];
  if (tier3ByGroup.platform.length > 0) {
    eligibleGroups.push("platform");
  }
  if (tier3ByGroup.catalog.length > 0) {
    eligibleGroups.push("catalog");
  }

  return db.transaction().execute(async (trx) => {
    await settleOrphanedReviewDemandsInTx(trx, now);
    await trx
      .insertInto("exploration_daily_budget")
      .values({
        budget_date: budgetDate,
        consumed: 0,
        updated_at: now,
      })
      .onConflict((oc) => oc.column("budget_date").doNothing())
      .execute();

    const budgetRow = await trx
      .selectFrom("exploration_daily_budget")
      .select(["budget_date", "consumed", "tokens_used"])
      .where("budget_date", "=", budgetDate)
      .forUpdate()
      .executeTakeFirstOrThrow();

    const consumedBefore = budgetRow.consumed;
    const remainingBefore = Math.max(0, config.dailyBudget - consumedBefore);
    const tokensExhausted =
      config.dailyTokenBudget !== "gateway" &&
      Number(budgetRow.tokens_used) >= config.dailyTokenBudget;
    if (
      eligibleGroups.length === 0 ||
      remainingBefore <= 0 ||
      tokensExhausted ||
      config.batchSize <= 0
    ) {
      return {
        budgetDate,
        dailyBudget: config.dailyBudget,
        consumedBefore,
        consumedAfter: consumedBefore,
        remainingBudget: remainingBefore,
        invalidKeysMarked: 0,
        scheduledCount: 0,
        jobs: [],
      };
    }

    const maxToClaim = Math.min(config.batchSize, remainingBefore);

    const oldestExportDate = formatUtcDate(
      new Date(now.getTime() - MAX_TMDB_EXPORT_AGE_DAYS * 86_400_000),
    );

    const scheduledJobs: BackgroundJob[] = [];
    let consumedDelta = 0;
    let invalidKeysMarked = 0;
    const claimedIds = new Set<string>();
    const exploringMediaIds = new Set<string>();
    // Expired demands whose job another transaction is settling or starting: left for a later tick.
    const busyJobDemandIds = new Set<string>();
    const supersededByDemand = new Map<string, readonly string[]>();

    // One place per batch goes to the demand due the longest, tried once; the rest go by demand
    // (#528). A batch of one goes by demand alone.
    let overduePlace = maxToClaim > 1;

    while (scheduledJobs.length < maxToClaim) {
      const needed = maxToClaim - scheduledJobs.length;
      const eligible = trx
        .selectFrom("demands")
        .selectAll()
        .where("namespace_group", "in", eligibleGroups)
        .where((eb) => eligibleDemand(eb, now))
        .$if(busyJobDemandIds.size > 0, (qb) => qb.where("id", "not in", [...busyJobDemandIds]))
        // One platform run per media at a time (#239): another season of a media whose platforms
        // are being explored waits and joins the next job of that media.
        .where((eb) =>
          eb.or([
            eb("namespace_group", "!=", "platform"),
            eb("media_id", "is", null),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("demands as busy")
                  .select("busy.id")
                  .whereRef("busy.media_id", "=", "demands.media_id")
                  .where("busy.namespace_group", "=", "platform")
                  .where("busy.status", "=", "leased")
                  .where("busy.lease_expires_at", ">", now),
              ),
            ),
          ]),
        );
      const overdue = overduePlace
        ? await eligible
            .where("status", "in", ["open", "not_found"])
            .where("next_eligible_at", "<=", new Date(now.getTime() - EXPLORATION_OVERDUE_MS))
            .orderBy("next_eligible_at", "asc")
            .orderBy("id", "asc")
            .limit(1)
            .forUpdate()
            .skipLocked()
            .execute()
        : [];
      overduePlace = false;
      const byDemand = await eligible
        .$if(overdue.length > 0, (qb) => qb.where("id", "!=", overdue[0]!.id))
        .orderBy("demand_count", "desc")
        .orderBy("last_demanded_at", "desc")
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .limit(needed - overdue.length)
        .forUpdate()
        .skipLocked()
        .execute();
      const candidates = [...overdue, ...byDemand];

      if (candidates.length === 0) {
        break;
      }

      let skippedInBatch = 0;

      for (const demand of candidates) {
        if (
          claimedIds.has(demand.id) ||
          (demand.namespace_group === "platform" &&
            demand.media_id !== null &&
            exploringMediaIds.has(demand.media_id))
        ) {
          // Leased in this transaction as another season of an earlier candidate's job, or a
          // season past that job's cap: it waits for the next job of its media.
          skippedInBatch += 1;
          continue;
        }
        if (demand.media_id === null) {
          const parsedKey = demand.external_key ? parseExternalKey(demand.external_key) : null;
          if (!parsedKey) {
            await trx
              .updateTable("demands")
              .set(invalidKeyUpdate(now))
              .where("id", "=", demand.id)
              .execute();
            invalidKeysMarked += 1;
            skippedInBatch += 1;
            continue;
          }

          if (!parseCatalogTargetKey(demand.external_key!)) {
            const existingByKey = await findExistingMediaIdByExternalKey(trx, demand.external_key!);
            if (!existingByKey) {
              await trx
                .updateTable("demands")
                .set(invalidKeyUpdate(now))
                .where("id", "=", demand.id)
                .execute();
              invalidKeysMarked += 1;
              skippedInBatch += 1;
              continue;
            }
          }

          if (parsedKey.namespace === "tmdb") {
            const tmdbParsed = parseTmdbNativeId(parsedKey.nativeId);
            if (!tmdbParsed) {
              await trx
                .updateTable("demands")
                .set(invalidKeyUpdate(now))
                .where("id", "=", demand.id)
                .execute();
              invalidKeysMarked += 1;
              skippedInBatch += 1;
              continue;
            }

            const latestExport = await trx
              .selectFrom("tmdb_daily_export_ids")
              .select("exported_date")
              .select((eb) =>
                eb
                  .exists(
                    eb
                      .selectFrom("tmdb_daily_export_ids as ids")
                      .select("ids.tmdb_id")
                      .where("ids.media_type", "=", tmdbParsed.type)
                      .where("ids.tmdb_id", "=", tmdbParsed.id),
                  )
                  .as("includes_id"),
              )
              .where("media_type", "=", tmdbParsed.type)
              .orderBy("exported_date", "desc")
              .limit(1)
              .executeTakeFirst();
            if (
              latestExport &&
              latestExport.exported_date >= oldestExportDate &&
              latestExport.exported_date <= budgetDate &&
              !latestExport.includes_id
            ) {
              await trx
                .updateTable("demands")
                .set(invalidKeyUpdate(now))
                .where("id", "=", demand.id)
                .execute();
              invalidKeysMarked += 1;
              skippedInBatch += 1;
              continue;
            }
          }
        } else {
          const alreadyCovered = await isMediaDemandCoveredInTx(trx, {
            mediaId: demand.media_id,
            season: demand.season,
            namespaceGroup: demand.namespace_group,
          });
          if (alreadyCovered) {
            await trx
              .updateTable("demands")
              .set({
                status: "fulfilled",
                lease_expires_at: null,
                updated_at: now,
              })
              .where("id", "=", demand.id)
              .execute();
            skippedInBatch += 1;
            continue;
          }
        }

        const supersededJobIds = await lockJobsHoldingExpiredDemandInTx(trx, demand);
        if (supersededJobIds === null) {
          busyJobDemandIds.add(demand.id);
          skippedInBatch += 1;
          continue;
        }
        supersededByDemand.set(demand.id, supersededJobIds);

        const leaseExpiresAt = new Date(now.getTime() + config.leaseDurationMs);
        const targetNamespaces = tier3ByGroup[demand.namespace_group];

        // Other seasons of the same media join this job (#239): the agent then looks at each
        // platform for one show once per job instead of in parallel runs.
        const batch: (typeof demand)[] = [demand];
        const maxSeasons = config.maxSeasonsPerJob ?? DEFAULT_EXPLORATION_MAX_SEASONS_PER_JOB;
        if (demand.namespace_group === "platform" && demand.media_id !== null && maxSeasons > 1) {
          const siblings = await trx
            .selectFrom("demands")
            .selectAll()
            .where("media_id", "=", demand.media_id)
            .where("namespace_group", "=", "platform")
            .where("id", "!=", demand.id)
            .where((eb) => eligibleDemand(eb, now))
            .orderBy("season", (ob) => ob.asc().nullsFirst())
            .orderBy("id", "asc")
            .forUpdate()
            .skipLocked()
            .execute();
          for (const sibling of siblings) {
            if (batch.length >= maxSeasons) break;
            if (claimedIds.has(sibling.id) || busyJobDemandIds.has(sibling.id)) continue;
            if (
              await isMediaDemandCoveredInTx(trx, {
                mediaId: demand.media_id,
                season: sibling.season,
                namespaceGroup: "platform",
              })
            ) {
              await trx
                .updateTable("demands")
                .set({ status: "fulfilled", lease_expires_at: null, updated_at: now })
                .where("id", "=", sibling.id)
                .execute();
              claimedIds.add(sibling.id);
              continue;
            }
            const siblingSuperseded = await lockJobsHoldingExpiredDemandInTx(trx, sibling);
            if (siblingSuperseded === null) {
              busyJobDemandIds.add(sibling.id);
              continue;
            }
            supersededByDemand.set(sibling.id, siblingSuperseded);
            batch.push(sibling);
          }
          // Earlier seasons first: a later season's run then sees what the earlier ones mapped.
          batch.sort(
            (a, b) =>
              (a.season ?? -1) - (b.season ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );
        }

        if (demand.namespace_group === "platform" && demand.media_id !== null) {
          exploringMediaIds.add(demand.media_id);
        }
        const seasonDemands: ExplorationSeasonDemand[] = [];
        for (const member of batch) {
          claimedIds.add(member.id);
          seasonDemands.push({
            demandId: member.id,
            season: member.season,
            demandLeaseGeneration: await leaseDemandForExplorationInTx(
              trx,
              member,
              supersededByDemand.get(member.id) ?? [],
              leaseExpiresAt,
              now,
            ),
          });
        }
        const lead = seasonDemands[0]!;

        const payload: ExplorationJobPayload = {
          demandId: lead.demandId,
          mediaId: demand.media_id,
          externalKey: demand.external_key,
          season: lead.season,
          namespaceGroup: demand.namespace_group,
          targetNamespaces: [...targetNamespaces],
          demandLeaseGeneration: lead.demandLeaseGeneration,
          ...(seasonDemands.length > 1 ? { seasonDemands } : {}),
        };

        const enqueued = await enqueueJob(trx, {
          jobType: EXPLORATION_JOB_TYPE,
          priority: Math.max(...batch.map((member) => member.demand_count)),
          dedupeKey: `${EXPLORATION_JOB_TYPE}:${lead.demandId}:gen:${lead.demandLeaseGeneration}`,
          runAfter: now,
          maxAttempts: config.jobMaxAttempts,
          payload: payload as unknown as Record<string, unknown>,
        });

        scheduledJobs.push(enqueued.job);
        consumedDelta += 1;
      }

      if (skippedInBatch === 0) {
        break;
      }
    }

    const consumedAfter = consumedBefore + consumedDelta;
    if (consumedDelta > 0) {
      await trx
        .updateTable("exploration_daily_budget")
        .set({
          consumed: consumedAfter,
          updated_at: now,
        })
        .where("budget_date", "=", budgetDate)
        .execute();
    }

    return {
      budgetDate,
      dailyBudget: config.dailyBudget,
      consumedBefore,
      consumedAfter,
      remainingBudget: Math.max(0, config.dailyBudget - consumedAfter),
      invalidKeysMarked,
      scheduledCount: scheduledJobs.length,
      jobs: scheduledJobs,
    };
  });
}

export async function verifyExternalKeyInCatalog(
  externalKey: string,
  deps: CatalogVerifierDeps,
): Promise<CatalogVerificationResult> {
  const parsed = parseCatalogTargetKey(externalKey);
  if (!parsed) {
    return { status: "not_found", reason: "unsupported_or_invalid_catalog_key" };
  }

  const resolved = await resolveCatalogTargetSnapshot(parsed.canonicalKey, deps.outbound, {
    ...deps.catalogConfig,
    tmdb: deps.catalogConfig?.tmdb ?? deps.tmdbConfig,
    tmdbGateway: deps.catalogConfig?.tmdbGateway ?? deps.tmdbGateway,
  });

  if (resolved.status === "transient_error") {
    return {
      status: "transient_error",
      reason: resolved.reason,
      ...(resolved.retryAfterMs !== undefined ? { retryAfterMs: resolved.retryAfterMs } : {}),
    };
  }

  if (resolved.status === "not_found" || resolved.status === "invalid_key") {
    return {
      status: "not_found",
      reason: resolved.reason ?? `${parsed.namespace}_not_found`,
    };
  }

  const target = resolved.target;
  return {
    status: "found",
    canonicalKey: target.canonicalKey,
    aliases: target.evidence.aliases,
    mediaType: target.type,
    baseline: target.baseline,
    snapshot: target.snapshot,
    ...(Object.keys(target.externalIds).length > 0 ? { externalIds: target.externalIds } : {}),
    initialAssociation: target.initialAssociation,
  };
}

async function findExistingMediaIdByExternalKey(
  db: DbExecutor,
  externalKey: string,
): Promise<string | null> {
  const parsed = parseExternalKey(externalKey);
  if (!parsed) {
    return null;
  }

  if (isExternalIdNamespace(parsed.namespace)) {
    const ext = await db
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select("media_id")
      .where("namespace", "=", parsed.namespace)
      .where("native_id", "=", parsed.nativeId)
      .where("status", "=", "confirmed")
      .$if(db.isTransaction, (qb) => qb.forShare())
      .executeTakeFirst();
    if (ext) {
      return resolveCanonicalMediaIdInTx(db, ext.media_id);
    }
  }

  if (isAssociationNamespace(parsed.namespace)) {
    const assocs = await db
      .selectFrom("associations")
      .select("media_id")
      .where("is_external_id", "=", false)
      .where("namespace", "=", parsed.namespace)
      .where("native_id", "=", parsed.nativeId)
      .where("status", "=", "confirmed")
      .orderBy("created_at")
      .orderBy("id")
      .$if(db.isTransaction, (qb) => qb.forShare())
      .execute();
    for (const assoc of assocs) {
      const canonical = await resolveCanonicalMediaIdInTx(db, assoc.media_id);
      if (canonical) {
        return canonical;
      }
    }
  }

  return null;
}

async function loadExplorationTargetMedia(
  db: DbExecutor,
  mediaId: string,
): Promise<ExplorationTargetMedia | null> {
  const canonicalId = await resolveCanonicalMediaIdInTx(db, mediaId);
  if (!canonicalId) {
    return null;
  }

  const [mediaRow, externalIdRows] = await Promise.all([
    db
      .selectFrom("media")
      .select(["id", "type", "baseline", "title", "original_title", "year", "seasons"])
      .where("id", "=", canonicalId)
      .executeTakeFirst(),
    db
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .select(["namespace", "native_id", "locked"])
      .where("media_id", "=", canonicalId)
      .orderBy("namespace", "asc")
      .orderBy("native_id", "asc")
      .$narrowType<{ namespace: ExternalIdNamespaceRow }>()
      .execute(),
  ]);

  if (!mediaRow) {
    return null;
  }

  return {
    id: mediaRow.id,
    type: mediaRow.type,
    baseline: mediaRow.baseline,
    snapshot: {
      title: mediaRow.title,
      originalTitle: mediaRow.original_title,
      year: mediaRow.year,
      type: mediaRow.type,
      seasons: parseSeasonsSnapshotJson(mediaRow.seasons),
    },
    externalIds: externalIdRows.map((row) => ({
      namespace: row.namespace,
      nativeId: row.native_id,
      ...(row.locked ? { locked: true } : {}),
    })),
  };
}

/** Puts the demand a job leased back to `open` after `delayMs`, fenced by its lease generation. */
async function releaseLeasedDemand(
  db: DbExecutor,
  payload: Pick<ExplorationJobPayload, "demandId" | "demandLeaseGeneration">,
  now: Date,
  delayMs: number,
): Promise<void> {
  await db
    .updateTable("demands")
    .set({
      status: "open",
      next_eligible_at: new Date(now.getTime() + delayMs),
      lease_expires_at: null,
      updated_at: now,
    })
    .where("id", "=", payload.demandId)
    .where("status", "=", "leased")
    .where("lease_generation", "=", payload.demandLeaseGeneration)
    .execute();
}

/**
 * Renews the demand leases exploration jobs hold to at least `leaseExpiresAt`, when a job is
 * claimed or its message is delivered. The scheduler takes back a demand whose lease ran out and
 * fails the job holding it; a lease fixed when the job was first scheduled ran out while the job
 * waited in the queue or ran a later attempt (#284). Called after the job rows are taken, and
 * takes the demands in id order (see `ADVISORY_LOCK_CLASSES`). A demand no longer leased under
 * the job's generation is left alone.
 */
export async function renewExplorationDemandLeasesInTx(
  trx: Transaction<Database>,
  input: { payloads: readonly Record<string, unknown>[]; leaseExpiresAt: Date; now: Date },
): Promise<void> {
  const demands = input.payloads
    .flatMap((raw) => {
      const payload = parseExplorationJobPayload(raw);
      return payload ? jobSeasonDemands(payload) : [];
    })
    .sort((a, b) => (a.demandId < b.demandId ? -1 : a.demandId > b.demandId ? 1 : 0));
  for (const demand of demands) {
    await trx
      .updateTable("demands")
      .set({
        lease_expires_at: sql<Date>`greatest(lease_expires_at, ${input.leaseExpiresAt}::timestamptz)`,
        updated_at: input.now,
      })
      .where("id", "=", demand.demandId)
      .where("status", "=", "leased")
      .where("lease_generation", "=", demand.demandLeaseGeneration)
      .execute();
  }
}

/**
 * Called by the worker after an exploration job failed for good. Without it the demand stays
 * `leased` until its lease expires, and the scheduler re-leases it (charging the daily budget)
 * every lease period for as long as the failure repeats.
 */
export async function releaseDemandAfterFailedExploration(
  db: Db,
  input: {
    payload: Record<string, unknown>;
    now: Date;
    config?: Partial<ExplorationSchedulerConfig>;
  },
): Promise<void> {
  const payload = parseExplorationJobPayload(input.payload);
  if (!payload) {
    return;
  }
  const delayMs =
    resolveExplorationSchedulerConfig(input.config).transientRetryDelayMs ??
    DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS;
  for (const demand of jobSeasonDemands(payload)) {
    await releaseLeasedDemand(db, demand, input.now, delayMs);
  }
}

function parseExplorationJobPayload(raw: Record<string, unknown>): ExplorationJobPayload | null {
  const demandId = typeof raw.demandId === "string" && isUuid(raw.demandId) ? raw.demandId : null;
  if (!demandId) {
    return null;
  }

  const mediaId =
    raw.mediaId === null || raw.mediaId === undefined
      ? null
      : typeof raw.mediaId === "string" && isUuid(raw.mediaId)
        ? raw.mediaId
        : undefined;
  if (mediaId === undefined) {
    return null;
  }

  const externalKey =
    raw.externalKey === null || raw.externalKey === undefined
      ? null
      : typeof raw.externalKey === "string" && raw.externalKey.trim().length > 0
        ? raw.externalKey.trim()
        : undefined;
  if (externalKey === undefined) {
    return null;
  }

  const season =
    raw.season === null || raw.season === undefined
      ? null
      : typeof raw.season === "number" && Number.isInteger(raw.season) && raw.season >= 0
        ? raw.season
        : undefined;
  if (season === undefined) {
    return null;
  }

  const namespaceGroup =
    raw.namespaceGroup === "platform" || raw.namespaceGroup === "catalog"
      ? raw.namespaceGroup
      : null;
  if (!namespaceGroup) {
    return null;
  }

  const demandLeaseGeneration =
    typeof raw.demandLeaseGeneration === "number" &&
    Number.isInteger(raw.demandLeaseGeneration) &&
    raw.demandLeaseGeneration > 0
      ? raw.demandLeaseGeneration
      : null;
  if (demandLeaseGeneration === null) {
    return null;
  }

  if (!Array.isArray(raw.targetNamespaces)) {
    return null;
  }
  const targetNamespaces: Namespace[] = [];
  for (const item of raw.targetNamespaces) {
    if (typeof item === "string") {
      targetNamespaces.push(item as Namespace);
    }
  }

  // Jobs queued before #239 have no seasonDemands: they hold the one demand above.
  const seasonDemands: ExplorationSeasonDemand[] = [];
  if (Array.isArray(raw.seasonDemands)) {
    for (const item of raw.seasonDemands as unknown[]) {
      const entry = item as Record<string, unknown> | null;
      if (
        entry &&
        typeof entry.demandId === "string" &&
        isUuid(entry.demandId) &&
        (entry.season === null ||
          (typeof entry.season === "number" &&
            Number.isInteger(entry.season) &&
            entry.season >= 0)) &&
        typeof entry.demandLeaseGeneration === "number" &&
        Number.isInteger(entry.demandLeaseGeneration) &&
        entry.demandLeaseGeneration > 0
      ) {
        seasonDemands.push({
          demandId: entry.demandId,
          season: entry.season as number | null,
          demandLeaseGeneration: entry.demandLeaseGeneration,
        });
      }
    }
  }

  return {
    demandId,
    mediaId,
    externalKey,
    season,
    namespaceGroup,
    targetNamespaces,
    demandLeaseGeneration,
    ...(seasonDemands.length > 1 ? { seasonDemands } : {}),
  };
}

/** The demands a job holds: every season of a batched job, else its one demand. */
function jobSeasonDemands(payload: ExplorationJobPayload): ExplorationSeasonDemand[] {
  return payload.seasonDemands && payload.seasonDemands.length > 0
    ? payload.seasonDemands
    : [
        {
          demandId: payload.demandId,
          season: payload.season,
          demandLeaseGeneration: payload.demandLeaseGeneration,
        },
      ];
}

export function createExplorationJobHandler(
  options: ExplorationJobHandlerOptions = {},
): JobHandler {
  const adapterRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();
  const config = resolveExplorationSchedulerConfig(options.config);
  const catalogVerifier = options.catalogVerifier ?? verifyExternalKeyInCatalog;

  return async (ctx): Promise<JobExecutionOutcome> => {
    const payload = parseExplorationJobPayload(ctx.job.payload);
    if (!payload) {
      return {
        status: "failed",
        errorMessage: "exploration job payload is invalid",
      };
    }

    if (payload.seasonDemands && payload.mediaId !== null) {
      return runSeasonBatch(ctx, payload, payload.mediaId, payload.seasonDemands, {
        adapterRegistry,
        config,
        options,
      });
    }

    const currentDemand = await ctx.db
      .selectFrom("demands")
      .selectAll()
      .where("id", "=", payload.demandId)
      .executeTakeFirst();

    if (
      !currentDemand ||
      currentDemand.status !== "leased" ||
      currentDemand.lease_generation !== payload.demandLeaseGeneration
    ) {
      return {
        status: "completed",
        result: {
          demandId: payload.demandId,
          skipped: true,
          reason: "stale_demand_lease",
        },
      };
    }

    const tier3Allowed = new Set(
      getExplorationTargetNamespaces(adapterRegistry, payload.namespaceGroup),
    );
    const effectiveTargetNamespaces = payload.targetNamespaces.filter((ns) => tier3Allowed.has(ns));
    if (effectiveTargetNamespaces.length === 0) {
      return {
        status: "completed",
        result: {
          demandId: payload.demandId,
          skipped: true,
          reason: "no_tier3_targets",
        },
        async onCommit(trx) {
          await trx
            .updateTable("demands")
            .set({
              status: "open",
              lease_expires_at: null,
              updated_at: ctx.now,
            })
            .where("id", "=", payload.demandId)
            .where("status", "=", "leased")
            .where("lease_generation", "=", payload.demandLeaseGeneration)
            .execute();
        },
      };
    }

    if (!options.executor) {
      return {
        status: "failed",
        errorMessage: "No exploration executor configured",
      };
    }

    let activeDemandId = currentDemand.id;
    let activeDemandLeaseGeneration = currentDemand.lease_generation;
    let activeSeason = currentDemand.season;
    let activeMediaId = currentDemand.media_id;

    // Lazy media creation & non-TMDB/TMDB existence verification at exploration start
    if (activeMediaId === null) {
      const externalKey = currentDemand.external_key;
      if (!externalKey) {
        return {
          status: "completed",
          result: {
            demandId: activeDemandId,
            status: "invalid_key",
            reason: "missing_external_key",
          },
          async onCommit(trx) {
            await trx
              .updateTable("demands")
              .set(invalidKeyUpdate(ctx.now))
              .where("id", "=", activeDemandId)
              .where("status", "=", "leased")
              .where("lease_generation", "=", activeDemandLeaseGeneration)
              .execute();
          },
        };
      }

      const existingMediaId = await findExistingMediaIdByExternalKey(ctx.db, externalKey);
      let verifiedCatalog: Extract<CatalogVerificationResult, { status: "found" }> | null = null;
      let annualParent: AnnualPartParentMatch | null = null;

      if (!existingMediaId) {
        const tmdbGateway =
          options.tmdbGateway ??
          options.catalogConfig?.tmdbGateway ??
          createTmdbGateway(ctx.outbound, options.catalogConfig?.tmdb ?? options.tmdbConfig);
        const verification = await catalogVerifier(externalKey, {
          outbound: ctx.outbound,
          adapterRegistry,
          tmdbGateway,
          tmdbConfig: options.catalogConfig?.tmdb ?? options.tmdbConfig,
          catalogConfig: options.catalogConfig,
        });

        if (verification.status === "transient_error") {
          // Release the demand with a backoff. A job retry would keep it `leased` until the lease
          // expired, and every re-lease charges the daily budget again while the outage lasts.
          const delayMs = Math.max(
            config.transientRetryDelayMs ?? DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS,
            verification.retryAfterMs ?? 0,
          );
          return {
            status: "completed",
            result: {
              demandId: activeDemandId,
              status: "transient_error",
              reason: verification.reason,
            },
            async onCommit(trx) {
              await releaseLeasedDemand(trx, payload, ctx.now, delayMs);
            },
          };
        }

        if (verification.status === "not_found") {
          return {
            status: "completed",
            result: {
              demandId: activeDemandId,
              externalKey,
              status: "invalid_key",
              reason: verification.reason ?? "catalog_not_found",
            },
            async onCommit(trx) {
              await trx
                .updateTable("demands")
                .set(invalidKeyUpdate(ctx.now))
                .where("id", "=", activeDemandId)
                .where("status", "=", "leased")
                .where("lease_generation", "=", activeDemandLeaseGeneration)
                .execute();
            },
          };
        }

        verifiedCatalog = verification;
        // A 「年番N」 entry joins its parent series' media rather than an orphan (#249); on any doubt,
        // a TMDB failure included, it gets its own media as before.
        annualParent = await findAnnualPartParent(ctx.db, verification, tmdbGateway).catch(
          () => null,
        );
      }

      const mergeTxResult = await ctx.db.transaction().execute(async (trx) => {
        // Double-check both job and demand leases inside transaction before creating media
        const lockedJob = await trx
          .selectFrom("background_jobs")
          .select(["id", "status", "lease_generation"])
          .where("id", "=", ctx.job.id)
          .where("status", "=", "leased")
          .where("lease_generation", "=", ctx.job.leaseGeneration)
          .forUpdate()
          .executeTakeFirst();

        if (!lockedJob) {
          return { kind: "stale" as const };
        }

        // Every key the merge below can consume, so its demand rows are locked here in id order.
        const lockedDemands = await lockDemandWithExternalKeyDemandsInTx(trx, {
          demandId: activeDemandId,
          externalKeys: [
            externalKey,
            ...(verifiedCatalog
              ? [
                  verifiedCatalog.canonicalKey ?? externalKey,
                  ...Object.entries(verifiedCatalog.externalIds ?? {}).flatMap(
                    ([namespace, nativeId]) => (nativeId ? [`${namespace}:${nativeId}`] : []),
                  ),
                  ...(verifiedCatalog.initialAssociation
                    ? [formatExternalKey(verifiedCatalog.initialAssociation)]
                    : []),
                ]
              : []),
          ],
        });
        const lockedDemand = lockedDemands.find(
          (row) =>
            row.id === activeDemandId &&
            row.status === "leased" &&
            row.lease_generation === activeDemandLeaseGeneration,
        );

        if (!lockedDemand) {
          return { kind: "stale" as const };
        }

        await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_KEY, externalKey);

        const parsedCatalogKey = parseCatalogTargetKey(externalKey);
        const initAssoc: CatalogTargetInitialAssociation | null =
          verifiedCatalog && verifiedCatalog.initialAssociation !== undefined
            ? verifiedCatalog.initialAssociation
            : parsedCatalogKey &&
                (parsedCatalogKey.namespace === "douban" ||
                  parsedCatalogKey.namespace === "bangumi")
              ? {
                  namespace: parsedCatalogKey.namespace,
                  nativeId: parsedCatalogKey.nativeId,
                }
              : null;

        const deferUnverifiedTarget = async () => {
          const count = lockedDemand.not_found_count + 1;
          const delay = computeNotFoundBackoffSeconds(count, config.notFoundBackoffSeconds);
          await trx
            .updateTable("demands")
            .set({
              status: "not_found",
              not_found_count: count,
              lease_expires_at: null,
              last_explored_at: ctx.now,
              updated_at: ctx.now,
              next_eligible_at: new Date(ctx.now.getTime() + delay * 1000),
            })
            .where("id", "=", lockedDemand.id)
            .execute();
          return { kind: "unverified_catalog_target" as const };
        };

        const mediaForDemandKey = await findExistingMediaIdByExternalKey(trx, externalKey);
        let resolvedMediaId = mediaForDemandKey;
        let annualPlacement: CatalogEntrySeasonPlacement | null = null;
        if (!resolvedMediaId && !verifiedCatalog) return { kind: "stale" as const };
        if (!resolvedMediaId && verifiedCatalog) {
          // The initial association's namespace lock before the reused row, as approval takes them.
          const reusable = await findReusableMediaForPrefetchedCatalogInTx(
            trx,
            {
              canonicalKey: verifiedCatalog.canonicalKey ?? externalKey,
              aliases: verifiedCatalog.aliases,
              type: verifiedCatalog.mediaType,
              snapshot: verifiedCatalog.snapshot,
              externalIds: verifiedCatalog.externalIds ?? {},
            },
            initAssoc ? [initAssoc.namespace] : [],
          );
          resolvedMediaId = reusable?.id ?? null;
          if (initAssoc) {
            const seed = await trx
              .selectFrom("associations")
              .select(["id", "media_id", "needs_review", "locked"])
              .where("is_external_id", "=", false)
              .where("namespace", "=", initAssoc.namespace)
              .where("native_id", "=", initAssoc.nativeId)
              .where("status", "=", "seed_unconfirmed")
              .orderBy("locked")
              .orderBy("needs_review")
              .orderBy("id")
              .limit(1)
              .executeTakeFirst();
            if (seed) {
              if (!seed.locked && !seed.needs_review)
                await enqueueSeedEvidenceCheckForAssociation(trx, {
                  associationId: seed.id,
                  mediaId: seed.media_id,
                  now: ctx.now,
                });
              return deferUnverifiedTarget();
            }
          }
          // No media holds the entry's keys: a 「年番N」 entry reuses its parent series' media,
          // placed on the parent's range, when the match still holds under lock (#249).
          if (!resolvedMediaId && annualParent && initAssoc) {
            // Merge and namespace locks before the parent's row (see ADVISORY_LOCK_CLASSES, #251).
            const parentId = annualParent.mediaId;
            await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, parentId);
            await acquireAdvisoryLock(
              trx,
              ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE,
              `${parentId}:${initAssoc.namespace}`,
            );
            const parent = await lockAnnualPartParentInTx(trx, verifiedCatalog, annualParent);
            if (parent) {
              resolvedMediaId = parent.id;
              annualPlacement = parent.placement;
            }
          }
          await sql`savepoint resolve_catalog_identity`.execute(trx);
        }

        const bindMedia = async (existingId: string | null) => {
          const media =
            existingId !== null
              ? await trx
                  .selectFrom("media")
                  .select(["id", "type", "baseline", "seasons"])
                  .where("id", "=", existingId)
                  .executeTakeFirstOrThrow()
              : await trx
                  .insertInto("media")
                  .values({
                    type: verifiedCatalog!.mediaType,
                    baseline: verifiedCatalog!.baseline,
                    title: verifiedCatalog!.snapshot.title,
                    original_title: verifiedCatalog!.snapshot.originalTitle,
                    year: verifiedCatalog!.snapshot.year,
                    seasons: JSON.stringify(verifiedCatalog!.snapshot.seasons),
                  })
                  .returning(["id", "type", "baseline", "seasons"])
                  .executeTakeFirstOrThrow();
          const keys = new Set<string>();
          if (!mediaForDemandKey && verifiedCatalog) {
            const { ownedKeys, hasConflict } = await backfillMissingExternalIdsInTx(trx, {
              mediaId: media.id,
              externalIds: verifiedCatalog.externalIds ?? {},
            });
            for (const key of ownedKeys) keys.add(key);
            if (initAssoc) {
              if (
                hasConflict ||
                !(await ensureInitialCatalogAssociationInTx(
                  trx,
                  media,
                  initAssoc,
                  verifiedCatalog.snapshot,
                  existingId !== null,
                  ctx.now,
                  existingId !== null ? annualPlacement : null,
                ))
              )
                return { media, keys, bound: false };
              keys.add(formatExternalKey(initAssoc));
            }
          }
          return { media, keys, bound: true };
        };

        let binding = await bindMedia(resolvedMediaId);
        if (!binding.bound && annualPlacement) {
          // The parent can't take the part (年番1's open end still claims the range): the entry
          // gets its own media as before, and catalog exploration may merge it later (#241).
          await sql`rollback to savepoint resolve_catalog_identity`.execute(trx);
          annualPlacement = null;
          binding = await bindMedia(null);
        }
        if (!binding.bound) {
          await sql`rollback to savepoint resolve_catalog_identity`.execute(trx);
          return deferUnverifiedTarget();
        }
        const { media, keys: mergeExternalKeys } = binding;
        resolvedMediaId = media.id;
        const mediaSeasons = parseSeasonsSnapshotJson(media.seasons);
        const mediaType = media.type;
        if (!mediaForDemandKey && verifiedCatalog) {
          // Catalog aliases can consume a demand only after their canonical key is bound.
          if (!mergeExternalKeys.has(verifiedCatalog.canonicalKey ?? externalKey)) {
            await sql`rollback to savepoint resolve_catalog_identity`.execute(trx);
            const retryMs =
              config.transientRetryDelayMs ?? DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS;
            await trx
              .updateTable("demands")
              .set({
                status: "open",
                next_eligible_at: new Date(ctx.now.getTime() + retryMs),
                lease_expires_at: null,
                updated_at: ctx.now,
              })
              .where("id", "=", lockedDemand.id)
              .execute();
            return { kind: "unresolved_catalog_identity" as const };
          }
        }
        mergeExternalKeys.add(externalKey);

        const regularSeasons = extractRegularTvSeasons(mediaSeasons ?? []);
        let targetSeason: number | null;
        if (mediaType === "movie") {
          targetSeason = null;
        } else if (lockedDemand.season !== null) {
          targetSeason = lockedDemand.season;
        } else if (regularSeasons.length > 0) {
          targetSeason = regularSeasons[0]!;
        } else {
          targetSeason = null;
        }

        // Check whether target media demand is already actively leased by another exploration
        let existingTargetQuery = trx
          .selectFrom("demands")
          .select(["id", "status", "lease_expires_at"])
          .where("media_id", "=", resolvedMediaId)
          .where("namespace_group", "=", lockedDemand.namespace_group);
        existingTargetQuery =
          targetSeason === null
            ? existingTargetQuery.where("season", "is", null)
            : existingTargetQuery.where("season", "=", targetSeason);
        const existingTargetBeforeMerge = await existingTargetQuery.executeTakeFirst();
        const targetAlreadyActivelyLeased = Boolean(
          existingTargetBeforeMerge &&
          existingTargetBeforeMerge.status === "leased" &&
          existingTargetBeforeMerge.lease_expires_at &&
          existingTargetBeforeMerge.lease_expires_at.getTime() > ctx.now.getTime(),
        );

        const merged = await mergeExternalKeyDemandsIntoMedia(trx, {
          mediaId: resolvedMediaId,
          externalKeys: [...mergeExternalKeys],
          seasons: mediaSeasons,
          mediaType,
          now: ctx.now,
        });

        const mergedTarget = merged.demands.find(
          (item) =>
            item.namespaceGroup === lockedDemand.namespace_group && item.season === targetSeason,
        );

        if (targetAlreadyActivelyLeased || !mergedTarget) {
          return {
            kind: "merged_into_active" as const,
            mediaId: resolvedMediaId,
          };
        }

        if (
          await isMediaDemandCoveredInTx(trx, {
            mediaId: resolvedMediaId,
            season: targetSeason,
            namespaceGroup: lockedDemand.namespace_group,
          })
        ) {
          await trx
            .updateTable("demands")
            .set({
              status: "fulfilled",
              lease_expires_at: null,
              updated_at: ctx.now,
            })
            .where("id", "=", mergedTarget.id)
            .where("status", "!=", "fulfilled")
            .execute();
          return {
            kind: "already_covered" as const,
            mediaId: resolvedMediaId,
            demandId: mergedTarget.id,
          };
        }

        const leaseExpiresAt =
          lockedDemand.lease_expires_at ?? new Date(ctx.now.getTime() + config.leaseDurationMs);

        const leasedTarget = await trx
          .updateTable("demands")
          .set({
            status: "leased",
            lease_generation: sql<number>`lease_generation + 1`,
            lease_expires_at: leaseExpiresAt,
            updated_at: ctx.now,
          })
          .where("id", "=", mergedTarget.id)
          .returning(["id", "lease_generation", "season"])
          .executeTakeFirstOrThrow();

        const updatedPayload: ExplorationJobPayload = {
          ...payload,
          demandId: leasedTarget.id,
          mediaId: resolvedMediaId,
          externalKey: null,
          season: leasedTarget.season,
          demandLeaseGeneration: leasedTarget.lease_generation,
        };

        await trx
          .updateTable("background_jobs")
          .set({
            payload: JSON.stringify(updatedPayload),
            updated_at: ctx.now,
          })
          .where("id", "=", ctx.job.id)
          .where("status", "=", "leased")
          .where("lease_generation", "=", ctx.job.leaseGeneration)
          .execute();

        return {
          kind: "ready" as const,
          mediaId: resolvedMediaId,
          demandId: leasedTarget.id,
          demandLeaseGeneration: leasedTarget.lease_generation,
          season: leasedTarget.season,
        };
      });

      if (
        mergeTxResult.kind === "unverified_catalog_target" ||
        mergeTxResult.kind === "unresolved_catalog_identity"
      ) {
        return {
          status: "completed",
          result: { demandId: activeDemandId, externalKey, reason: mergeTxResult.kind },
        };
      }

      if (mergeTxResult.kind === "stale") {
        return {
          status: "completed",
          result: {
            demandId: activeDemandId,
            skipped: true,
            reason: "stale_lease_before_media_create",
          },
        };
      }

      if (mergeTxResult.kind === "merged_into_active") {
        return {
          status: "completed",
          result: {
            demandId: activeDemandId,
            mediaId: mergeTxResult.mediaId,
            skipped: true,
            reason: "merged_into_active_media_demand",
          },
        };
      }

      if (mergeTxResult.kind === "already_covered") {
        return {
          status: "completed",
          result: {
            demandId: mergeTxResult.demandId,
            mediaId: mergeTxResult.mediaId,
            skipped: true,
            reason: "already_covered",
          },
        };
      }

      activeMediaId = mergeTxResult.mediaId;
      activeDemandId = mergeTxResult.demandId;
      activeDemandLeaseGeneration = mergeTxResult.demandLeaseGeneration;
      activeSeason = mergeTxResult.season;
    }

    const targetMedia = await loadExplorationTargetMedia(ctx.db, activeMediaId);
    if (!targetMedia) {
      return {
        status: "completed",
        result: {
          demandId: activeDemandId,
          status: "invalid_key",
          reason: "media_not_found",
        },
        async onCommit(trx) {
          await trx
            .updateTable("demands")
            .set(invalidKeyUpdate(ctx.now))
            .where("id", "=", activeDemandId)
            .where("status", "=", "leased")
            .where("lease_generation", "=", activeDemandLeaseGeneration)
            .execute();
        },
      };
    }

    const execStartMs = Date.now();
    let execResult: ExplorationExecutionResult;
    try {
      execResult = await options.executor({
        db: ctx.db,
        outbound: ctx.outbound,
        adapterRegistry,
        jobId: ctx.job.id,
        jobLeaseGeneration: ctx.job.leaseGeneration,
        demandId: activeDemandId,
        demandLeaseGeneration: activeDemandLeaseGeneration,
        media: targetMedia,
        season: activeSeason,
        namespaceGroup: payload.namespaceGroup,
        targetNamespaces: effectiveTargetNamespaces,
        tmdbGateway:
          options.tmdbGateway ??
          options.catalogConfig?.tmdbGateway ??
          createTmdbGateway(ctx.outbound, options.catalogConfig?.tmdb ?? options.tmdbConfig),
        now: ctx.now,
      });
    } catch (error) {
      // A media merge deletes the source media's demands; a run still writing for one of them
      // hits this foreign key. The demand lives on in the merge target, so end like a stale lease.
      if (isMergedDemandError(error)) {
        return {
          status: "completed",
          result: { demandId: activeDemandId, skipped: true, reason: "stale_demand_lease" },
        };
      }
      throw error;
    }
    const durationMs = execResult.durationMs ?? Math.max(0, Date.now() - execStartMs);

    const outcomes = execResult.platformOutcomes;
    const { demandOutcome } = classifyPlatformOutcomes(outcomes);

    return {
      status: "completed",
      result: {
        demandId: activeDemandId,
        mediaId: targetMedia.id,
        season: activeSeason,
        namespaceGroup: payload.namespaceGroup,
        targetNamespaces: effectiveTargetNamespaces,
        demandOutcome,
        platformOutcomes: outcomes,
        durationMs,
        ...runUsage(execResult),
      },
      async onCommit(trx) {
        const canonicalMediaId = await lockCanonicalMediaInTx(trx, targetMedia.id);
        await settleExploredDemandInTx(trx, {
          demandId: activeDemandId,
          demandLeaseGeneration: activeDemandLeaseGeneration,
          season: activeSeason,
          namespaceGroup: payload.namespaceGroup,
          targetMediaId: targetMedia.id,
          canonicalMediaId,
          outcomes,
          now: ctx.now,
          config,
          writePlatformChecks: true,
        });
      },
    };
  };
}

interface SeasonRun {
  demandId: string;
  demandLeaseGeneration: number;
  season: number | null;
  outcomes: readonly PlatformExplorationOutcome[];
  demandOutcome: ReturnType<typeof classifyPlatformOutcomes>["demandOutcome"];
  durationMs: number;
  tokens?: number;
  steps?: number;
}

/** A media merge deletes the source media's demands; a run still writing for one hits this key. */
function isMergedDemandError(error: unknown): boolean {
  return (
    (error as { code?: unknown })?.code === "23503" &&
    (error as { constraint?: unknown }).constraint === "change_requests_demand_id_fkey"
  );
}

/**
 * A platform job holding several seasons of one media (#239). The seasons run one after another
 * in this job, each with its own demand lease, agent run and settlement, so no two runs search the
 * platforms for one show at once and a later season sees what the earlier ones mapped. The runs
 * share the job's wall clock (`batchTimeBudgetMs`); the job stops starting seasons when it is
 * nearly spent and hands the rest back for the next tick.
 */
async function runSeasonBatch(
  ctx: JobExecutionContext,
  payload: ExplorationJobPayload,
  mediaId: string,
  seasonDemands: readonly ExplorationSeasonDemand[],
  deps: {
    adapterRegistry: AdapterRegistry;
    config: ExplorationSchedulerConfig;
    options: ExplorationJobHandlerOptions;
  },
): Promise<JobExecutionOutcome> {
  const { adapterRegistry, config, options } = deps;
  const tier3Allowed = new Set(
    getExplorationTargetNamespaces(adapterRegistry, payload.namespaceGroup),
  );
  const targetNamespaces = payload.targetNamespaces.filter((ns) => tier3Allowed.has(ns));
  if (targetNamespaces.length === 0) {
    return {
      status: "completed",
      result: { demandId: payload.demandId, skipped: true, reason: "no_tier3_targets" },
      async onCommit(trx) {
        for (const demand of seasonDemands) {
          await releaseLeasedDemand(trx, demand, ctx.now, 0);
        }
      },
    };
  }
  if (!options.executor) {
    return { status: "failed", errorMessage: "No exploration executor configured" };
  }

  const batchBudgetMs = config.batchTimeBudgetMs ?? DEFAULT_EXPLORATION_BATCH_TIME_BUDGET_MS;
  const batchStartMs = Date.now();
  const tmdbGateway =
    options.tmdbGateway ??
    options.catalogConfig?.tmdbGateway ??
    createTmdbGateway(ctx.outbound, options.catalogConfig?.tmdb ?? options.tmdbConfig);

  const runs: SeasonRun[] = [];
  const covered: ExplorationSeasonDemand[] = [];
  const deferred: ExplorationSeasonDemand[] = [];
  const invalid: ExplorationSeasonDemand[] = [];
  const stale: ExplorationSeasonDemand[] = [];

  for (const ref of seasonDemands) {
    const demand = await ctx.db
      .selectFrom("demands")
      .select(["status", "lease_generation", "media_id"])
      .where("id", "=", ref.demandId)
      .executeTakeFirst();
    if (
      !demand ||
      demand.status !== "leased" ||
      demand.lease_generation !== ref.demandLeaseGeneration
    ) {
      stale.push(ref);
      continue;
    }
    const remainingMs = batchBudgetMs - (Date.now() - batchStartMs);
    // A media merge moved the demand, or the job's time is nearly spent: the next tick takes it.
    if (demand.media_id !== mediaId || (runs.length > 0 && remainingMs < MIN_SEASON_RUN_MS)) {
      deferred.push(ref);
      continue;
    }
    // An earlier season's collection may already cover this one.
    if (
      await isMediaDemandCoveredInTx(ctx.db, {
        mediaId,
        season: ref.season,
        namespaceGroup: payload.namespaceGroup,
      })
    ) {
      covered.push(ref);
      continue;
    }
    // Read per season: an earlier season's run may have changed the media.
    const targetMedia = await loadExplorationTargetMedia(ctx.db, mediaId);
    if (!targetMedia) {
      invalid.push(ref);
      continue;
    }

    const runStartMs = Date.now();
    let outcomes: readonly PlatformExplorationOutcome[];
    let durationMs: number | undefined;
    let usage: ReturnType<typeof runUsage> = {};
    try {
      const execResult = await options.executor({
        db: ctx.db,
        outbound: ctx.outbound,
        adapterRegistry,
        jobId: ctx.job.id,
        jobLeaseGeneration: ctx.job.leaseGeneration,
        demandId: ref.demandId,
        demandLeaseGeneration: ref.demandLeaseGeneration,
        media: targetMedia,
        season: ref.season,
        namespaceGroup: payload.namespaceGroup,
        targetNamespaces,
        tmdbGateway,
        now: ctx.now,
        timeBudgetMs: Math.max(0, remainingMs),
        submissionScope: ref.demandId,
      });
      outcomes = execResult.platformOutcomes;
      durationMs = execResult.durationMs;
      usage = runUsage(execResult);
    } catch (error) {
      if (isMergedDemandError(error)) {
        stale.push(ref);
        continue;
      }
      // Nothing settled yet: fail the job as a single run would, and the worker retries it.
      if (runs.length === 0) {
        throw error;
      }
      // Keep what the earlier seasons found; this one is tried again after the transient delay.
      const reason = error instanceof Error ? error.message : String(error);
      outcomes = targetNamespaces.map((namespace) => ({
        namespace,
        status: "transient_error" as const,
        reason,
      }));
    }
    runs.push({
      demandId: ref.demandId,
      demandLeaseGeneration: ref.demandLeaseGeneration,
      season: ref.season,
      outcomes,
      demandOutcome: classifyPlatformOutcomes(outcomes).demandOutcome,
      durationMs: durationMs ?? Math.max(0, Date.now() - runStartMs),
      ...usage,
    });
  }

  const settleSkipped = async (trx: Transaction<Database>) => {
    for (const ref of covered) {
      await trx
        .updateTable("demands")
        .set({ status: "fulfilled", lease_expires_at: null, updated_at: ctx.now })
        .where("id", "=", ref.demandId)
        .where("status", "=", "leased")
        .where("lease_generation", "=", ref.demandLeaseGeneration)
        .execute();
    }
    for (const ref of invalid) {
      await trx
        .updateTable("demands")
        .set(invalidKeyUpdate(ctx.now))
        .where("id", "=", ref.demandId)
        .where("status", "=", "leased")
        .where("lease_generation", "=", ref.demandLeaseGeneration)
        .execute();
    }
    // Not explored: eligible again at once, with no not-found count.
    for (const ref of deferred) {
      await releaseLeasedDemand(trx, ref, ctx.now, 0);
    }
  };
  const skippedSeasons = {
    ...(covered.length > 0 ? { coveredSeasons: covered.map((ref) => ref.season) } : {}),
    ...(deferred.length > 0 ? { deferredSeasons: deferred.map((ref) => ref.season) } : {}),
    ...(stale.length > 0 ? { staleSeasons: stale.map((ref) => ref.season) } : {}),
  };

  if (runs.length === 0) {
    return {
      status: "completed",
      result: {
        demandId: payload.demandId,
        mediaId,
        skipped: true,
        reason:
          covered.length > 0
            ? "already_covered"
            : invalid.length > 0
              ? "media_not_found"
              : deferred.length > 0
                ? "deferred"
                : "stale_demand_lease",
        ...skippedSeasons,
      },
      onCommit: settleSkipped,
    };
  }

  const first = runs[0]!;
  return {
    status: "completed",
    result: {
      // The first run's fields keep the single-run shape for readers that predate batching.
      demandId: first.demandId,
      mediaId,
      season: first.season,
      seasons: runs.map((run) => run.season),
      namespaceGroup: payload.namespaceGroup,
      targetNamespaces,
      demandOutcome: first.demandOutcome,
      platformOutcomes: runs.flatMap((run) =>
        run.outcomes.map((outcome) => ({ ...outcome, season: run.season })),
      ),
      seasonRuns: runs.map((run) => ({
        demandId: run.demandId,
        season: run.season,
        demandOutcome: run.demandOutcome,
        platformOutcomes: run.outcomes,
        durationMs: run.durationMs,
        ...runUsage(run),
      })),
      ...skippedSeasons,
      durationMs: Math.max(0, Date.now() - batchStartMs),
    },
    async onCommit(trx) {
      const canonicalMediaId = await lockCanonicalMediaInTx(trx, mediaId);
      // The job's demands in id order before the platform checks, as a single-season commit
      // takes its demand before its checks (#283).
      await trx
        .selectFrom("demands")
        .select("id")
        .where(
          "id",
          "in",
          seasonDemands.map((demand) => demand.demandId),
        )
        .orderBy("id")
        .forUpdate()
        .execute();
      // A platform is checked once for the job, not once per season that missed it.
      await writePlatformNotFoundChecksInTx(trx, {
        mediaId: canonicalMediaId,
        namespaces: runs.flatMap((run) => checkedNotFoundNamespaces(run.outcomes)),
        now: ctx.now,
        config,
      });
      for (const run of runs) {
        await settleExploredDemandInTx(trx, {
          demandId: run.demandId,
          demandLeaseGeneration: run.demandLeaseGeneration,
          season: run.season,
          namespaceGroup: payload.namespaceGroup,
          targetMediaId: mediaId,
          canonicalMediaId,
          outcomes: run.outcomes,
          now: ctx.now,
          config,
          writePlatformChecks: false,
        });
      }
      await settleSkipped(trx);
    },
  };
}

function runUsage(r: Pick<ExplorationExecutionResult, "tokens" | "steps">) {
  return {
    ...(r.tokens !== undefined ? { tokens: r.tokens } : {}),
    ...(r.steps !== undefined ? { steps: r.steps } : {}),
  };
}

function classifyPlatformOutcomes(outcomes: readonly PlatformExplorationOutcome[]) {
  const hasDirectWrite = outcomes.some((o) => o.status === "submitted" && o.directWrite);
  const hasAlreadyConfirmed = outcomes.some((o) => o.status === "already_confirmed");
  const hasSubmitted = outcomes.some((o) => o.status === "submitted" && !o.directWrite);
  const hasTransientError = outcomes.some((o) => o.status === "transient_error");
  const hasNotFound = outcomes.some((o) => o.status === "not_found");

  let demandOutcome: "rejected" | "submitted" | "not_found" | "transient_error";
  if (hasSubmitted && !hasTransientError) {
    demandOutcome = "submitted";
  } else if (!hasTransientError && outcomes.some((o) => o.status === "rejected")) {
    demandOutcome = "rejected";
  } else if (hasNotFound && !hasSubmitted && !hasTransientError) {
    demandOutcome = "not_found";
  } else if (hasAlreadyConfirmed && !hasTransientError && !hasNotFound) {
    demandOutcome = "submitted";
  } else {
    demandOutcome = "transient_error";
  }
  return { demandOutcome, hasDirectWrite, hasAlreadyConfirmed, hasSubmitted, hasNotFound };
}

/**
 * Key-share locks the media a run explored, following merge redirects, and returns the canonical
 * id. The platform_checks insert takes this lock through its foreign key; taking it before the
 * demand matches mergeMediaInTx (media FOR UPDATE, then its demands), the other way round each
 * waits on the other (#187). A merge the lock waited on redirects the media, so resolve again
 * until the locked row is still canonical.
 */
async function lockCanonicalMediaInTx(trx: Transaction<Database>, mediaId: string) {
  const resolveCanonical = async () => (await resolveCanonicalMediaIdInTx(trx, mediaId)) ?? mediaId;
  let canonicalMediaId = await resolveCanonical();
  for (;;) {
    await trx
      .selectFrom("media")
      .select("id")
      .where("id", "=", canonicalMediaId)
      .forKeyShare()
      .execute();
    const resolved = await resolveCanonical();
    if (resolved === canonicalMediaId) return canonicalMediaId;
    canonicalMediaId = resolved;
  }
}

/** Records the platforms a run genuinely searched and found nothing on, once each. */
async function writePlatformNotFoundChecksInTx(
  trx: Transaction<Database>,
  input: {
    mediaId: string;
    namespaces: Iterable<Namespace>;
    now: Date;
    config: ExplorationSchedulerConfig;
  },
): Promise<void> {
  // Sorted, so two commits on one media take these rows in the same order (#283).
  for (const namespace of [...new Set(input.namespaces)].sort()) {
    if (!isPlatformNamespace(namespace)) {
      continue;
    }
    // Upsert: two demands of one media (season 1 and 2) can finish together, and a
    // select-then-insert would hit the unique key and roll the whole commit back.
    const existingCheck = await trx
      .selectFrom("platform_checks")
      .select("attempt_count")
      .where("media_id", "=", input.mediaId)
      .where("platform", "=", namespace)
      .forUpdate()
      .executeTakeFirst();
    const nextAttempt = (existingCheck?.attempt_count ?? 0) + 1;
    const backoffSec = computeNotFoundBackoffSeconds(
      nextAttempt,
      input.config.notFoundBackoffSeconds,
    );
    const nextRetryAt = new Date(input.now.getTime() + backoffSec * 1000);
    await trx
      .insertInto("platform_checks")
      .values({
        media_id: input.mediaId,
        platform: namespace,
        status: "not_found",
        checked_at: input.now,
        attempt_count: nextAttempt,
        next_retry_at: nextRetryAt,
        created_at: input.now,
        updated_at: input.now,
      })
      .onConflict((oc) =>
        oc.columns(["media_id", "platform"]).doUpdateSet({
          status: "not_found",
          checked_at: input.now,
          attempt_count: sql<number>`platform_checks.attempt_count + 1`,
          next_retry_at: nextRetryAt,
          updated_at: input.now,
        }),
      )
      .execute();
  }
}

/**
 * Settles one demand after its run, in the job's commit: fulfilled, waiting on its change
 * requests, not found with backoff, or open again after a transient error. A demand no longer
 * leased under this run's generation is left alone.
 */
async function settleExploredDemandInTx(
  trx: Transaction<Database>,
  input: {
    demandId: string;
    demandLeaseGeneration: number;
    season: number | null;
    namespaceGroup: NamespaceGroup;
    targetMediaId: string;
    canonicalMediaId: string;
    outcomes: readonly PlatformExplorationOutcome[];
    now: Date;
    config: ExplorationSchedulerConfig;
    /** False when the job writes the platform checks of all its seasons at once. */
    writePlatformChecks: boolean;
  },
): Promise<void> {
  const { canonicalMediaId, config, now, outcomes } = input;
  const { demandOutcome, hasDirectWrite, hasAlreadyConfirmed, hasSubmitted, hasNotFound } =
    classifyPlatformOutcomes(outcomes);
  const lockedDemand = await trx
    .selectFrom("demands")
    .selectAll()
    .where("id", "=", input.demandId)
    .where("status", "=", "leased")
    .where("lease_generation", "=", input.demandLeaseGeneration)
    .forUpdate()
    .executeTakeFirst();

  if (!lockedDemand) {
    return;
  }

  // Write platform_checks ONLY for genuinely searched & confirmed not_found platforms
  if (input.writePlatformChecks) {
    await writePlatformNotFoundChecksInTx(trx, {
      mediaId: canonicalMediaId,
      namespaces: checkedNotFoundNamespaces(outcomes),
      now,
      config,
    });
  }

  const updateLeasedDemand = () =>
    trx
      .updateTable("demands")
      .where("id", "=", lockedDemand.id)
      .where("status", "=", "leased")
      .where("lease_generation", "=", input.demandLeaseGeneration);

  if (
    (hasDirectWrite || hasAlreadyConfirmed) &&
    (await isMediaDemandCoveredInTx(trx, {
      mediaId: canonicalMediaId,
      season: input.season,
      namespaceGroup: input.namespaceGroup,
    }))
  ) {
    await updateLeasedDemand()
      .set({
        status: "fulfilled",
        last_explored_at: now,
        lease_expires_at: null,
        updated_at: now,
      })
      .execute();
    return;
  }

  // If exploration merged a duplicate media during TMDB resolution without exploring platforms yet,
  // reopen the migrated platform demand on canonicalMediaId immediately with zero transient backoff.
  if (hasDirectWrite && canonicalMediaId !== input.targetMediaId && !hasSubmitted && !hasNotFound) {
    await updateLeasedDemand()
      .set({
        media_id: canonicalMediaId,
        status: "open",
        next_eligible_at: now,
        lease_expires_at: null,
        updated_at: now,
      })
      .execute();
    return;
  }

  const corrected = await hasCorrectionForDemandRoundInTx(trx, lockedDemand);
  if (corrected || demandOutcome === "submitted" || demandOutcome === "rejected") {
    await settleDemandAfterSubmissionInTx(
      trx,
      { ...lockedDemand, media_id: canonicalMediaId },
      now,
      corrected,
    );
    return;
  }

  if (demandOutcome === "not_found") {
    const newNotFoundCount = lockedDemand.not_found_count + 1;
    const backoffSec = computeNotFoundBackoffSeconds(
      newNotFoundCount,
      config.notFoundBackoffSeconds,
    );
    await updateLeasedDemand()
      .set({
        status: "not_found",
        not_found_count: newNotFoundCount,
        next_eligible_at: new Date(now.getTime() + backoffSec * 1000),
        last_explored_at: now,
        lease_expires_at: null,
        updated_at: now,
      })
      .execute();
    return;
  }

  // Transient error: do NOT mark not_found, do NOT increment not_found_count, reset to open
  let transientDelayMs =
    config.transientRetryDelayMs ?? DEFAULT_EXPLORATION_TRANSIENT_RETRY_DELAY_MS;
  for (const outcome of outcomes) {
    if (
      outcome.status === "transient_error" &&
      outcome.retryAfterMs !== undefined &&
      outcome.retryAfterMs > transientDelayMs
    ) {
      transientDelayMs = outcome.retryAfterMs;
    }
  }
  await updateLeasedDemand()
    .set({
      status: "open",
      next_eligible_at: new Date(now.getTime() + transientDelayMs),
      lease_expires_at: null,
      updated_at: now,
    })
    .execute();
}

/** Adds model tokens the agent spent to today's budget row (UTC day of `now`). */
export async function recordExplorationTokens(db: Db, now: Date, tokens: number): Promise<void> {
  if (!(tokens > 0)) {
    return;
  }
  await db
    .insertInto("exploration_daily_budget")
    .values({
      budget_date: formatUtcDate(now),
      consumed: 0,
      tokens_used: String(tokens),
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.column("budget_date").doUpdateSet({
        tokens_used: sql`exploration_daily_budget.tokens_used + ${tokens}`,
        updated_at: now,
      }),
    )
    .execute();
}
