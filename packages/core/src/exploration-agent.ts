/**
 * Exploration agent (`@media-ref/core`), ADR 0002: discover → judge → gate.
 *
 * 1. **Discover** (no model): `discoverCandidates` asks 360kan, Douban "where to watch" and iQIYI /
 *    Youku search once per job; client leads add their own IDs. Every candidate is fetched with the
 *    platform adapter's `fetchCollection`, so only collections someone fetched can be submitted.
 * 2. **Fast path**: a single fetched candidate that already passes Evidence Gate Step 1 with the
 *    default segments is submitted without calling the model.
 * 3. **Agent** (model): every platform still open (with or without candidates) goes into one
 *    session with open tools (`exploration-tools.ts`): catalog/platform search, lookups, link
 *    resolution, web search, `get_collection`. Each platform ends with `submit_mapping` or
 *    `mark_not_found`.
 * 4. **Gate** (code): a submission must name a collection fetched in this job, and its segments must
 *    fit inside that collection's fetched episode list; then the normal change-request Evidence Gate runs.
 *
 * One job shares one wall-clock budget, step limit and token budget; each platform reports its own
 * outcome, and the session's tokens are added to the day's budget.
 * All model calls go through `OutboundClient.invokeModel` (magpie).
 */

import {
  EXTERNAL_ID_NAMESPACES,
  formatExternalKey,
  isPlatformNamespace,
  normalizeSegments,
  type Namespace,
  type SegmentInput,
} from "@media-ref/client";
import type { Database, Db } from "@media-ref/db";
import { sql, type Selectable, type Transaction } from "kysely";
import { fetchBangumiSubjectMetadata } from "./adapters/bangumi.ts";
import { fetchDoubanFrodo } from "./adapters/douban-api.ts";
import {
  AdapterTransientError,
  createDefaultAdapterRegistry,
  isTier2Adapter,
  isTier3Adapter,
  type AdapterRegistry,
  type CollectionInfo,
  type Tier2Adapter,
  type Tier3Adapter,
} from "./adapters/index.ts";
import { lastAiredEpisode, seasonCoverageConflict } from "./season-coverage.ts";
import {
  fetchSeriesEpisodeAirDates,
  findCatalogEntryPremiere,
  withCatalogEntryPremieres,
} from "./catalog-entry-premiere.ts";
import { parseDoubanPremiereDates } from "./adapters/douban.ts";
import {
  checkWholeSeasonAlternative,
  createEpisodeEvidence,
  EpisodeFetchError,
} from "./episode-evidence.ts";
import {
  discoverCandidates,
  lookupDoubanSeasonSubject,
  type DiscoveryMediaInput,
  type DiscoveryResult,
} from "./discovery/candidates.ts";
import {
  collectNormalizedTitleCandidates,
  evaluateEvidenceGate,
  isNonOriginalVariantDescription,
  NON_OVERRIDABLE_CONFLICT_CODES,
  type EvidenceGateConflict,
  normalizeTitleForComparison,
  stripTrailingQualifiers,
  type CatalogEvidence,
} from "./evidence-gate.ts";
import type {
  ExplorationExecutionContext,
  ExplorationExecutionResult,
  ExplorationExecutor,
  ExplorationTargetMedia,
  PlatformExplorationOutcome,
} from "./exploration-scheduler.ts";
import {
  fulfillCoveredCatalogDemandsInTx,
  isCoveredByAssociationsInTx,
  missingListedPlatformsInTx,
  isNamespaceCoveredInTx,
} from "./demands.ts";
import {
  findSharedCatalogDuplicateMediaIdsInTx,
  verifyAndAutoMergeDuplicateMedia,
  verifyAndAutoMergeDuplicateMediaInTx,
} from "./duplicate-merge.ts";
import {
  firstSeriesSeasonTitle,
  isSplitEpisodeCount,
  isTrailingExtraEpisodeCount,
  loadMediaMergeCandidateSnapshotInTx,
  placeCatalogEntryByPremiere,
  placeCatalogEntrySeason,
  placeNamedArcPart,
  type PremierePlacementResult,
  placeTargetCatalogEntryOnTmdb,
  placesOnUndatedNamedSeason,
  renamedSeasonOfEntry,
  resolveCanonicalMediaIdInTx,
  namedPartSeason,
  titlesWithoutPlacedArcPart,
  titleBeforeBareSeasonNumber,
  titleSeasonNumber,
  titleSeasonSuffix,
  isTitleNumberedSeasonName,
  isTitlePlacedSeasonName,
  tmdbSeasonNamePlacement,
  tmdbSeasonStructure,
} from "./duplicate-merge-policy.ts";
import {
  ANNUAL_PART_SUFFIX,
  annualPartFillsHeldGap,
  annualPartFollowsHeldParts,
  planAnnualPartOnParent,
} from "./annual-part.ts";
import {
  comparableExternalId,
  IDENTITY_NAMESPACES,
  recordExplorationConflict,
  type TmdbIdentityId,
} from "./external-id-conflict.ts";
import { loadCatalogEvidenceForMedia } from "./invalidation.ts";
import { listLeadsForTarget, type Lead } from "./leads.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import {
  createChangeRequest,
  MediaServiceError,
  validateSubmissionOnSharedCollection,
} from "./media-service.ts";
import { recordExplorationTokens } from "./exploration-scheduler.ts";
import {
  placeCatalogEntryOnOwnTmdbSeriesInTx,
  placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx,
} from "./tmdb-sync.ts";
import {
  buildCatalogLookupTools,
  buildQueryTools,
  runQueryTool,
  type ToolContext,
} from "./exploration-tools.ts";
import {
  parseTmdbNativeId,
  type ParsedTmdbNativeId,
  type TmdbGateway,
  type TmdbIdentityDetails,
} from "./tmdb.ts";
import {
  BUDGET_EXCEEDED,
  PARALLEL_LOOKUPS_RULE,
  createSessionBudget,
  runToolSession,
  type SessionBudget,
  type SessionUsage,
} from "./agent-session.ts";
import {
  DEFAULT_AI_MODEL,
  raceWithAbortSignal,
  type ModelMessage,
  type ModelToolCall,
  type ModelToolDefinition,
  type OutboundClient,
} from "./outbound.ts";

export const EXPLORATION_AGENT_USER_ID = "system:exploration-agent";
export const EXPLORATION_AGENT_USER_EMAIL = "exploration-agent@system.mediaref.internal";
export const EXPLORATION_AGENT_USER_NAME = "Exploration Agent";
export const DEFAULT_EXPLORATION_MAX_STEPS = 64;
export const DEFAULT_EXPLORATION_MAX_DURATION_MS = 5 * 60_000;
/** Model tokens (input + output, summed over turns) one job's agent session may spend. */
export const DEFAULT_EXPLORATION_MAX_TASK_TOKENS = 2_000_000;
export const DEFAULT_EXPLORATION_VARIANT_DESCRIPTION = "原声";

const MAX_LEADS_IN_PROMPT = 5;
/** Earlier submissions of one platform offered again as candidates (#346). */
const MAX_PREVIOUS_SUBMISSIONS = 5;
/**
 * Rejections that say nothing against the collection being this media's season: the check could
 * not run, a finale could not be verified, or a concurrent write got in first. Its collection is
 * offered again as a candidate (#346). Identity and mapping rejections (type, year, title,
 * episode count, segments) are not: they judged the collection itself.
 */
const RETRYABLE_REJECTIONS: readonly string[] = [
  "season_finale_unverified",
  "segment_split_installment_unverified",
  "evidence_unavailable",
  "catalog_not_found",
  "concurrent_association_write",
];
/** Candidates fetched per platform; discovery already filters, this bounds the worst case. */
const MAX_CANDIDATES_PER_PLATFORM = 4;

export interface ExplorationAgentConfig {
  model?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  temperature?: number;
  maxTokens?: number;
  maxTaskTokens?: number;
  /** Let the model use its provider's built-in web search too (default true). */
  webSearch?: boolean;
  adapterRegistry?: AdapterRegistry;
  clockMs?: () => number;
  /** Test seam; defaults to `discoverCandidates`. */
  discover?: typeof discoverCandidates;
}

export interface ResolvedExplorationAgentConfig {
  model: string;
  maxSteps: number;
  maxDurationMs: number;
  temperature: number;
  maxTokens: number;
  maxTaskTokens: number;
  webSearch: boolean;
}

export function resolveExplorationAgentConfig(
  partial: ExplorationAgentConfig = {},
): ResolvedExplorationAgentConfig {
  const model =
    typeof partial.model === "string" && partial.model.trim().length > 0
      ? partial.model.trim()
      : DEFAULT_AI_MODEL;
  const maxSteps =
    partial.maxSteps !== undefined && Number.isInteger(partial.maxSteps) && partial.maxSteps > 0
      ? partial.maxSteps
      : DEFAULT_EXPLORATION_MAX_STEPS;
  const maxDurationMs =
    partial.maxDurationMs !== undefined &&
    Number.isFinite(partial.maxDurationMs) &&
    partial.maxDurationMs > 0
      ? partial.maxDurationMs
      : DEFAULT_EXPLORATION_MAX_DURATION_MS;
  const temperature =
    partial.temperature !== undefined && Number.isFinite(partial.temperature)
      ? partial.temperature
      : 0;
  const maxTokens =
    partial.maxTokens !== undefined && Number.isInteger(partial.maxTokens) && partial.maxTokens > 0
      ? partial.maxTokens
      : 8192;
  const maxTaskTokens =
    partial.maxTaskTokens !== undefined &&
    Number.isFinite(partial.maxTaskTokens) &&
    partial.maxTaskTokens > 0
      ? partial.maxTaskTokens
      : DEFAULT_EXPLORATION_MAX_TASK_TOKENS;

  return {
    model,
    maxSteps,
    maxDurationMs,
    temperature,
    maxTokens,
    maxTaskTokens,
    webSearch: partial.webSearch !== false,
  };
}

/**
 * Ensures the system exploration agent submitter user row exists in `"user"`.
 * Uses `role: "user"` (NOT `"reviewer"`) so every agent submission passes through
 * the exact same Evidence Gate as human contributors.
 */
export async function ensureExplorationAgentUser(dbWrite: Db): Promise<string> {
  await dbWrite
    .insertInto("user")
    .values({
      id: EXPLORATION_AGENT_USER_ID,
      name: EXPLORATION_AGENT_USER_NAME,
      email: EXPLORATION_AGENT_USER_EMAIL,
      emailVerified: true,
      image: null,
      role: "user",
      reputation: 0,
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();

  return EXPLORATION_AGENT_USER_ID;
}

/**
 * Derives the idempotent `change_requests.task_id` UUID for a `(jobId, namespace)` pair.
 * - Single-platform exploration tasks use `jobId` directly, guaranteeing 1 change request per task.
 * - Multi-platform exploration tasks derive a deterministic RFC 4122 UUID from `(jobId, namespace)`
 *   so duplicate deliveries never create duplicate change requests while allowing one submission
 *   per target platform.
 * - A season of a job holding several seasons (#239) passes its demand as `scope`: the UUID is
 *   derived from `(jobId, scope, namespace)`, so each season submits its own request per platform
 *   and a redelivery still finds it.
 */
export async function deriveExplorationTaskId(
  jobId: string,
  namespace: Namespace,
  totalTargets: number,
  scope?: string,
): Promise<string> {
  if (totalTargets <= 1 && scope === undefined) {
    return jobId;
  }

  const bytes = new TextEncoder().encode(
    scope === undefined
      ? `media-ref:exploration:${jobId}:${namespace}`
      : `media-ref:exploration:${jobId}:${scope}:${namespace}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  // Format first 16 bytes as RFC 4122 UUID (version 5 / variant 10xx)
  const uuidBytes = digest.slice(0, 16);
  uuidBytes[6] = (uuidBytes[6]! & 0x0f) | 0x50;
  uuidBytes[8] = (uuidBytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(uuidBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function selectTargetExternalKeyForMedia(media: ExplorationTargetMedia): string {
  const byNamespace = new Map<string, string>();
  for (const ext of media.externalIds) {
    if (!byNamespace.has(ext.namespace)) {
      byNamespace.set(ext.namespace, formatExternalKey(ext));
    }
  }
  for (const preferred of EXTERNAL_ID_NAMESPACES) {
    const key = byNamespace.get(preferred);
    if (key) {
      return key;
    }
  }
  return media.id;
}

async function loadLeadsContext(
  db: Db,
  media: ExplorationTargetMedia,
  namespace: Namespace,
  season: number | null,
): Promise<Lead[]> {
  const keys = media.externalIds.map((ext) => formatExternalKey(ext));
  if (keys.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const collected: Lead[] = [];

  for (const key of keys) {
    const seasonLeads =
      season !== null
        ? await listLeadsForTarget(db, {
            targetExternalKey: key,
            namespace,
            season,
            limit: MAX_LEADS_IN_PROMPT,
          })
        : [];
    const generalLeads = await listLeadsForTarget(db, {
      targetExternalKey: key,
      namespace,
      season: null,
      limit: MAX_LEADS_IN_PROMPT,
    });

    for (const lead of [...seasonLeads, ...generalLeads]) {
      if (seen.has(lead.id)) {
        continue;
      }
      seen.add(lead.id);
      collected.push(lead);
      if (collected.length >= MAX_LEADS_IN_PROMPT) {
        return collected;
      }
    }
  }

  return collected;
}

/**
 * Collections submitted before for this media (or a media merged into it), season and platform,
 * whose latest request for the season was rejected only for a reason in `RETRYABLE_REJECTIONS`,
 * newest first. Every agent submission
 * leaves a change request, so this also covers earlier jobs' submitted outcomes.
 *
 * The season is read from the request's own segments, whatever their baseline: a media whose
 * baseline switched (Douban to TMDB) keeps its earlier requests' Douban seasons. A collection of
 * another season still fails the gate's year and episode checks like any candidate.
 */
async function loadPreviousSubmissions(
  db: Db,
  media: Pick<ExplorationTargetMedia, "id" | "externalIds">,
  namespace: Namespace,
  season: number | null,
): Promise<Array<{ nativeId: string; rejectedFor: string }>> {
  const mediaIds = [media.id];
  for (let frontier = [media.id], hop = 0; frontier.length > 0 && hop < 10; hop += 1) {
    const merged = await db
      .selectFrom("media")
      .select("id")
      .where("merged_into_media_id", "in", frontier)
      .where("id", "not in", mediaIds)
      .execute();
    frontier = merged.map((m) => m.id);
    mediaIds.push(...frontier);
  }
  const keys = [
    ...media.externalIds.map((ext) => formatExternalKey(ext)),
    ...mediaIds.map((id) => `media:${id}`),
  ];
  const rows = await db
    .selectFrom("change_requests")
    .select(["native_id", "status", "conflict_reason", "segments"])
    .where("namespace", "=", namespace)
    .where((eb) => eb.or([eb("media_id", "in", mediaIds), eb("target_external_key", "in", keys)]))
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  // Only each collection's latest request for the season counts: a later identity rejection, or
  // a request still pending or approved, outweighs an earlier retryable rejection.
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const segments = Array.isArray(row.segments) ? row.segments : [];
    const ofSeason =
      season === null ? segments.length === 0 : segments.some((seg) => seg.season === season);
    if (ofSeason && !latest.has(row.native_id)) {
      latest.set(row.native_id, row);
    }
  }
  return [...latest.values()]
    .flatMap((row) =>
      row.status === "rejected" &&
      row.conflict_reason !== null &&
      RETRYABLE_REJECTIONS.includes(row.conflict_reason)
        ? [{ nativeId: row.native_id, rejectedFor: row.conflict_reason }]
        : [],
    )
    .slice(0, MAX_PREVIOUS_SUBMISSIONS);
}

async function resolveAgentVariantSubmission(
  db: Db,
  mediaId: string,
  namespace: Namespace,
  rawVariantDescription: unknown,
): Promise<{
  variantId: string | null;
  variantDescription: string | null;
  setDefaultVariant: boolean;
}> {
  if (!isPlatformNamespace(namespace)) {
    return {
      variantId: null,
      variantDescription: null,
      setDefaultVariant: false,
    };
  }

  const requestedDescription =
    typeof rawVariantDescription === "string" && rawVariantDescription.trim().length > 0
      ? rawVariantDescription.trim()
      : null;

  // Spec #1 US #68: agent ALWAYS prefers original audio as default.
  // Non-original variants (dubs / recuts) MUST NEVER be marked as default.
  if (requestedDescription !== null && isNonOriginalVariantDescription(requestedDescription)) {
    return {
      variantId: null,
      variantDescription: requestedDescription,
      setDefaultVariant: false,
    };
  }

  // If an original-audio default variant already exists for (media, platform),
  // reuse it when the agent did not ask for a distinct variant label so multi-season
  // associations stay grouped under the same default original variant.
  const existingDefault = await db
    .selectFrom("variants")
    .select(["id", "description"])
    .where("media_id", "=", mediaId)
    .where("platform", "=", namespace)
    .where("is_default", "=", true)
    .executeTakeFirst();

  if (
    existingDefault &&
    !isNonOriginalVariantDescription(existingDefault.description) &&
    (requestedDescription === null || requestedDescription === existingDefault.description)
  ) {
    return {
      variantId: existingDefault.id,
      variantDescription: existingDefault.description,
      setDefaultVariant: true,
    };
  }

  return {
    variantId: null,
    variantDescription: requestedDescription ?? DEFAULT_EXPLORATION_VARIANT_DESCRIPTION,
    setDefaultVariant: true,
  };
}

type CollectionAdapter = Tier2Adapter | Tier3Adapter;

interface Candidate {
  info: CollectionInfo;
  sources: string[];
  lead?: { segments: SegmentInput[]; variantDescription: string | null };
  /** Why an earlier submission of this collection was rejected (`previous_submission`). */
  previouslyRejectedFor?: string;
}

interface FetchedCandidate extends Candidate {
  defaultPasses: boolean;
  openPasses: boolean;
  suggestedSegments?: SegmentInput[];
  suggestedPasses: boolean;
}

function toDiscoveryInput(
  media: ExplorationTargetMedia,
  season: number | null,
  doubanId: string | null,
  seasonImdbId: string | null,
): DiscoveryMediaInput {
  const externalIds: Partial<Record<Namespace, string>> = {};
  for (const ext of media.externalIds) {
    externalIds[ext.namespace] ??= ext.nativeId;
  }
  if (doubanId) {
    externalIds.douban = doubanId;
  }
  return {
    title: media.snapshot.title,
    originalTitle: media.snapshot.originalTitle,
    year: media.snapshot.year,
    mediaType: media.type,
    season,
    externalIds,
    seasonImdbId,
  };
}

/** Segments used when nobody says otherwise: the requested season mapped 1:1. */
function defaultSegments(
  media: ExplorationTargetMedia,
  season: number | null,
  airing: AiringSeason | null,
): SegmentInput[] {
  if (media.type === "movie" || media.baseline === null || season === null) {
    return [];
  }
  const snap = media.snapshot.seasons.find((s) => s.season === season);
  return [
    {
      season,
      episodeStart: 1,
      episodeEnd:
        (airing?.season !== season || airing.aired === null) && snap && snap.episodeCount > 0
          ? snap.episodeCount
          : null,
      targetEpisodeStart: 1,
      baseline: media.baseline,
    },
  ];
}

function parseModelSegments(
  raw: unknown,
  media: ExplorationTargetMedia,
  fallback: SegmentInput[],
): SegmentInput[] {
  if (media.type === "movie" || media.baseline === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return fallback;
  }
  const num = (v: unknown, fallback: number) => (typeof v === "number" ? v : fallback);
  return raw.flatMap((item): SegmentInput[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return [];
    }
    const rec = item as Record<string, unknown>;
    return [
      {
        season: num(rec.season, NaN),
        episodeStart: num(rec.episodeStart, NaN),
        episodeEnd:
          rec.episodeEnd === undefined || rec.episodeEnd === null ? null : num(rec.episodeEnd, NaN),
        targetEpisodeStart: num(rec.targetEpisodeStart, 1),
        baseline: media.baseline!,
        nonLinear: rec.nonLinear === true,
      },
    ];
  });
}

/**
 * Evidence door: every linear segment must land inside the collection's fetched feature episodes
 * (with an open end resolved against its baseline season length, or for a season still airing
 * against the episodes aired so far, none before its premiere). Non-linear segments map the
 * season at collection level rather than 1:1 to episode indexes, requiring only a non-empty
 * collection and valid segment bounds. Returns a reason when a segment does not fit.
 *
 * `placeholderListing` names the newest season when the catalog gives it no year and lists only
 * undated placeholders (a new TMDB entry, get_catalog_season's undatedListing) or no episode at all
 * (emptySeason: 天宝伏妖录 tmdb:tv:105644 season 3, #539): on a collection with no
 * feature episode yet (trailers only), an open end over the whole season from position 1 is a season
 * not released yet and holds no position (心诉 tmdb:tv:279405 on 爱奇艺: #496).
 */
export function checkSegmentsFitCollection(
  segments: readonly SegmentInput[],
  info: CollectionInfo,
  seasonEpisodeCount: (season: number) => number | null,
  lastAired: (season: number) => number | null = () => null,
  placeholderListing: (season: number) => boolean = () => false,
): string | null {
  const available = info.featureEpisodes.length;
  for (const seg of segments) {
    if (!Number.isInteger(seg.season) || seg.season < 0) {
      return "season must be a non-negative integer";
    }
    const start = seg.episodeStart ?? 1;
    if (!Number.isInteger(start) || start < 1) {
      return "episodeStart must be a positive integer";
    }
    const targetStart = seg.targetEpisodeStart ?? 1;
    if (!Number.isInteger(targetStart) || targetStart < 1) {
      return "targetEpisodeStart must be a positive integer";
    }
    const rawEnd = seg.episodeEnd ?? null;
    if (rawEnd !== null && (!Number.isInteger(rawEnd) || rawEnd < start)) {
      return "episodeEnd must not be before episodeStart";
    }
    const count = seasonEpisodeCount(seg.season);
    const seasonCount = count !== null && count > 0 ? count : null;
    if (seasonCount !== null) {
      if (start > seasonCount) {
        return `episodeStart ${start} exceeds season ${seg.season} length ${seasonCount}`;
      }
      if (rawEnd !== null && rawEnd > seasonCount) {
        return `episodeEnd ${rawEnd} exceeds season ${seg.season} length ${seasonCount}`;
      }
    }
    if (seg.nonLinear) {
      if (available === 0) {
        return `${info.canonicalId} has 0 fetched feature episodes`;
      }
      continue;
    }
    let end = rawEnd;
    if (end === null) {
      if (start === 1 && targetStart === 1 && available === 0 && placeholderListing(seg.season)) {
        continue;
      }
      const aired = lastAired(seg.season);
      // None of its episodes has aired (a season not yet premiered): nothing may sit there yet, so
      // a collection already holding episodes from its first position is another season's.
      if (aired !== null && aired < start) {
        if (available >= targetStart) {
          return `season ${seg.season} has not aired episode ${start}, but ${info.canonicalId} already has ${available} feature episodes from position ${targetStart}`;
        }
        continue;
      }
      end = aired === null ? seasonCount : aired;
      if (end === null) {
        return `episodeEnd is required: season ${seg.season} has no known episode count`;
      }
    }
    const span = end - start;
    if (!Number.isInteger(span) || span < 0) {
      return "episodeEnd must not be before episodeStart";
    }
    const lastTarget = targetStart + span;
    if (lastTarget > available) {
      return `segment reaches collection episode ${lastTarget}, but ${info.canonicalId} has ${available} fetched feature episodes`;
    }
  }
  return null;
}

/**
 * A season still airing is mapped open-ended so the mapping grows with it. The model sometimes
 * stops its last segment at the aired count anyway (a split season); open that end here.
 */
export function openAiringEnd(
  segments: SegmentInput[],
  airing: AiringSeason | null,
): SegmentInput[] {
  if (!airing || airing.aired === null || airing.aired < 1) return segments;
  const last = segments
    .filter((s) => s.season === airing.season && !s.nonLinear)
    .reduce<SegmentInput | null>(
      (max, s) => (!max || (s.episodeStart ?? 1) > (max.episodeStart ?? 1) ? s : max),
      null,
    );
  if (!last || last.episodeEnd == null || last.episodeEnd < airing.aired) return segments;
  return segments.map((s) => (s === last ? { ...s, episodeEnd: null } : s));
}

/** Platform positions [first, last] a segment covers; last is Infinity when its season's length is unknown. */
function platformPositions(
  seg: SegmentInput,
  seasonEpisodeCount: (season: number) => number | null,
): [number, number] {
  const start = seg.episodeStart ?? 1;
  const target = seg.targetEpisodeStart ?? 1;
  const end = seg.episodeEnd ?? seasonEpisodeCount(seg.season);
  return [target, end ? target + end - start : Infinity];
}

/** An already-mapped season of a collection and the platform positions it holds. */
interface MappedSeason {
  season: number;
  positions: [number, number] | null;
}

/**
 * Seasons each collection of this media on `namespace` already holds, for collections that do
 * not hold `season`. Whole-media requests (season null) are not checked.
 *
 * Only segments in the media's own baseline count: a season number in another baseline is not a
 * season of this media's catalog. Older Douban-seeded data put later-season entries and their
 * collections on a TMDB-baseline series as their own `season 1 / douban` (#306): 「大江大河2」's
 * collections sat on S1 E1–39 / douban, so the agent took TMDB S2's collections for season 1's.
 * Such a collection is left to the conflict check when the submission is reviewed.
 */
async function loadMappedSeasons(
  db: Db,
  media: ExplorationTargetMedia,
  namespace: Namespace,
  season: number | null,
): Promise<Map<string, MappedSeason[]>> {
  const mapped = new Map<string, MappedSeason[]>();
  if (season === null) {
    return mapped;
  }
  const rows = await db
    .selectFrom("associations")
    .innerJoin("segments", "segments.association_id", "associations.id")
    .select([
      "associations.native_id",
      "segments.season",
      "segments.episode_start",
      "segments.episode_end",
      "segments.target_episode_start",
      "segments.non_linear",
    ])
    .where("associations.media_id", "=", media.id)
    .where("associations.namespace", "=", namespace)
    .where("associations.status", "=", "confirmed")
    .$if(media.baseline !== null, (qb) => qb.where("segments.baseline", "=", media.baseline!))
    .orderBy("segments.season")
    .orderBy("segments.target_episode_start")
    .execute();
  for (const row of rows) {
    const positions = row.non_linear
      ? null
      : platformPositions(
          {
            season: row.season,
            episodeStart: row.episode_start,
            episodeEnd: row.episode_end,
            targetEpisodeStart: row.target_episode_start,
          } as SegmentInput,
          (s) => seasonLength(media, s),
        );
    mapped.set(row.native_id, [
      ...(mapped.get(row.native_id) ?? []),
      { season: row.season, positions },
    ]);
  }
  for (const [id, seasons] of mapped) {
    if (seasons.some((s) => s.season === season)) {
      mapped.delete(id);
    }
  }
  return mapped;
}

function seasonLength(media: ExplorationTargetMedia, season: number): number | null {
  const count = media.snapshot.seasons.find((s) => s.season === season)?.episodeCount;
  return count && count > 0 ? count : null;
}

/**
 * Seasons approving a submission would drop from the collection's existing association: those
 * it does not restate whose platform positions it claims (see `mergeApprovedSegments`).
 */
function lostSeasons(
  target: Pick<OpenTarget, "mappedSeasons">,
  media: ExplorationTargetMedia,
  canonicalId: string,
  segments: readonly SegmentInput[],
): number[] {
  const restated = new Set(segments.map((s) => s.season));
  const claimed = segments
    .filter((s) => !s.nonLinear)
    .map((s) => platformPositions(s, (x) => seasonLength(media, x)));
  const lost = (target.mappedSeasons.get(canonicalId) ?? []).filter(
    ({ season, positions }) =>
      !restated.has(season) &&
      positions &&
      claimed.some(([c, d]) => positions[0] <= d && c <= positions[1]),
  );
  return [...new Set(lost.map((s) => s.season))];
}

function summarizeCandidate(target: OpenTarget, candidate: FetchedCandidate) {
  const { info, suggestedSegments } = candidate;
  const mappedTo = target.mappedSeasons.get(info.canonicalId);
  return {
    ...(mappedTo ? { alreadyMappedToSeasons: mappedTo } : {}),
    canonicalId: info.canonicalId,
    title: info.title,
    originalTitle: info.originalTitle ?? null,
    year: info.year,
    mediaType: info.mediaType,
    featureEpisodeCount: info.featureEpisodes.length,
    sources: candidate.sources,
    ...(candidate.previouslyRejectedFor
      ? { previouslyRejectedFor: candidate.previouslyRejectedFor }
      : {}),
    passesAutomaticCheckWithDefaultMapping: candidate.defaultPasses,
    ...(suggestedSegments
      ? {
          suggestedMapping: {
            segments: suggestedSegments.map((s) => ({
              season: s.season,
              episodeStart: s.episodeStart,
              episodeEnd: s.episodeEnd,
              targetEpisodeStart: s.targetEpisodeStart,
              ...(s.nonLinear ? { nonLinear: true } : {}),
            })),
            passesAutomaticCheck: candidate.suggestedPasses,
            variantDescription: candidate.lead?.variantDescription ?? null,
          },
        }
      : {}),
  };
}

function buildAgentSystemPrompt(namespaces: readonly Namespace[]): string {
  return [
    `You find the target media's collection on each of these namespaces: ${namespaces.join(", ")}.`,
    "Rules:",
    "1. Each namespace needs exactly one conclusion: submit_mapping or mark_not_found.",
    "   Conclude target.requestedSeason only. The other entries of target.seasons are context: a collection of the requested season is the answer even when a newer season exists. NEVER reject it for not being another season.",
    "2. Only collections fetched with get_collection (or already listed as candidates) can be submitted.",
    "   Search results, web pages and links are leads: resolve and fetch them before submitting.",
    "3. Leads: Douban's platform links, 360kan's play links, platform search, web search.",
    "   A previous_submission candidate was submitted for this media and season before and rejected only for previouslyRejectedFor, which says nothing against it being this season: judge it again like any candidate.",
    "   A namespace with no candidates and no search_platform is not checked yet: look for it through 360kan, Douban and web search before mark_not_found.",
    "   Douban has one subject per TV season. Video platforms often split or merge seasons.",
    "4. Check title, year, media type and episode count against the target. Prefer original audio over dubs or recuts; when a platform has only a dub, submit it with variantDescription naming the dub.",
    "5. A collection may hold several seasons, or a season may be split; express that with linear segments when episodes correspond 1:1.",
    "   A platform position is the index in the collection's feature list, not the number in the title. An extra in the list pushes later positions on; one entry holding two episodes (01-02) pulls them back:",
    "   map the first of the pair to that entry, leave the second unmapped, and start the next segment at the following position (e.g. episodes 1–1 at position 1, 3–49 at position 2).",
    "   When episode counts differ because the platform and catalog count variety broadcasts/extras differently (e.g. platform has 第1期上..第10期下 = 20 while TMDB includes 先导片/加更 = 47, and the collection spans the whole season),",
    "   NEVER truncate to a shorter linear prefix like 1..20; inspect get_catalog_season + get_collection and submit { season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true }.",
    "   Match a substantive finale subtitle or final broadcast installment before claiming the whole season. Platform publication dates can be delayed. Map only the verified finite range for Part 1, using nonLinear when its episodes are grouped differently.",
    "   target.airingSeason is a season still airing: a collection holding the episodes aired so far is the whole season, so submit { season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }. NEVER cut it to the aired count.",
    "   lastAiredEpisode 0 means the season has not premiered: a collection of the right title, year and type with no episodes yet is that season; submit it the same way.",
    "   lastAiredEpisode null means the catalog cannot tell whether the season is still airing: a collection of the same work (title, year, type) still releasing fewer episodes than the season length is that season; submit it the same way.",
    "   undatedListing or emptySeason (from get_catalog_season) on target.requestedSeason, when it is the newest season and its airYear is null, means the season has not been released yet. This work's own official page for that season with featureEpisodeCount 0 (only trailers or extras, or nothing yet) is that season once you confirm the identity (title and type match; the cast, directors or synopsis match, or the web confirms it): submit { season, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 }. The missing episodes and a missing or placeholder year (e.g. 2049) are then expected: NEVER reject it as recut_or_short or mark_not_found for them.",
    "   Only an unreleased season is excused this way. A season that has aired or finished is not covered by a page with featureEpisodeCount 0, and commentary, fan content, or trailers of another work or another season are never this season's page.",
    "   Holding fewer episodes than the season length, or none yet, is never by itself a reason for mark_not_found while the season airs or has not premiered.",
    "6. passesAutomaticCheckWithDefaultMapping is a hint from a deterministic check, not a decision.",
    "   alreadyMappedToSeasons lists seasons of this media the collection already holds, with their platform positions:",
    "   it is not this season's unless it really holds both; then map this season onto positions those seasons do not use.",
    "   suggestedMapping gives a review correction or a verified whole-season mapping for split installments. Use its segments unless the evidence says otherwise.",
    "7. mark_not_found only after you looked: the platform may simply not carry it, which is common.",
    "   Include rejectedCandidates for each collection that passes with the default mapping, a suggested mapping or an open end while airing. Explain the mismatch, such as another season, a recut or animation for live action.",
    "8. Steps and tokens are limited; stop searching a namespace once the evidence is clear.",
    `   ${PARALLEL_LOOKUPS_RULE}`,
  ].join("\n");
}

function buildAgentUserPrompt(
  media: ExplorationTargetMedia,
  season: number | null,
  airing: AiringSeason | null,
  targets: ReadonlyArray<{
    namespace: Namespace;
    candidates: ReturnType<typeof summarizeCandidate>[];
  }>,
): string {
  const payload = {
    target: {
      type: media.type,
      title: media.snapshot.title,
      originalTitle: media.snapshot.originalTitle,
      year: media.snapshot.year,
      requestedSeason: season,
      seasons: media.snapshot.seasons,
      ...(airing
        ? { airingSeason: { season: airing.season, lastAiredEpisode: airing.aired } }
        : {}),
      externalIds: Object.fromEntries(media.externalIds.map((e) => [e.namespace, e.nativeId])),
    },
    namespaces: targets,
  };
  return `Find the matching collections:\n${JSON.stringify(payload, null, 2)}`;
}

const CONCLUSION_TOOLS: ReadonlySet<string> = new Set(["submit_mapping", "mark_not_found"]);

/** What may still make a collection that fits the requested season another work. */
const REJECTION_MISMATCHES: readonly string[] = [
  "different_work",
  "other_season",
  "recut_or_short",
  "dub_or_variant",
  "media_type",
];

function fittingCandidates(run: JobRun, target: OpenTarget): string[] {
  return [...target.fetched.values()]
    .filter(
      ({ info, defaultPasses, openPasses, suggestedSegments, suggestedPasses }) =>
        (suggestedPasses &&
          suggestedSegments &&
          !lostSeasons(target, run.ctx.media, info.canonicalId, suggestedSegments).length) ||
        (defaultPasses &&
          !lostSeasons(target, run.ctx.media, info.canonicalId, run.baseSegments).length) ||
        (openPasses &&
          run.openSegments &&
          !lostSeasons(target, run.ctx.media, info.canonicalId, run.openSegments).length),
    )
    .map(({ info }) => info.canonicalId);
}

class PlatformTransient extends Error {
  constructor(
    readonly reason: string,
    readonly retryAfterMs?: number,
  ) {
    super(reason);
  }
}

/** Candidate IDs for one namespace, and the failure (if any) that makes "none" inconclusive. */
interface NamespaceCandidates {
  sourcesById: Map<string, string[]>;
  /** Which source failed and how, kept in the outcome so re-runs can be traced to it. */
  sourceErrored: string | null;
}

/**
 * `doubanConfirmed`: the season's confirmed Douban subject lists its own links, so on a platform
 * it lists, search hits are not candidates at all (#130). Elsewhere every source counts.
 * `doubanSeasonUnknown`: discovery could not look the season's own Douban subject up.
 */
function platformCandidates(
  discovery: DiscoveryResult,
  namespace: Namespace,
  doubanConfirmed: boolean,
  doubanSeasonUnknown: boolean,
): NamespaceCandidates {
  const fromDouban = (c: DiscoveryResult["candidates"][number]) =>
    c.sources.some((s) => s.source === "douban");
  const doubanOnly =
    doubanConfirmed && discovery.candidates.some((c) => c.namespace === namespace && fromDouban(c));
  const sourcesById = new Map<string, string[]>();
  for (const c of discovery.candidates) {
    if (c.namespace === namespace && (!doubanOnly || fromDouban(c))) {
      sourcesById.set(
        c.canonicalId,
        c.sources.map((s) => s.source),
      );
    }
  }
  return {
    sourcesById,
    // A source error, or a link for this platform that could not be resolved for now, means
    // the absence of candidates is not evidence of absence.
    sourceErrored: doubanSeasonUnknown
      ? "douban_season_unknown"
      : (discovery.sources.flatMap((s) =>
          s.status === "error" ? [`${s.source}: ${s.reason}`] : [],
        )[0] ??
        discovery.dropped.find(
          (d) => d.namespace === namespace && d.reason.startsWith("canonicalize_transient:"),
        )?.reason ??
        null),
  };
}

/**
 * The media's Douban subject when the library already names one, confirmed or seeded (unverified).
 * Platform discovery reads its "where to watch" without the rate-limited IMDb lookup; the links
 * found there still pass the gate like any candidate.
 */
async function knownDoubanSubject(
  db: Db,
  mediaId: string,
  season: number | null,
): Promise<{ nativeId: string; confirmed: boolean } | null> {
  const rows = await db
    .selectFrom("associations")
    .select(["id", "native_id", "status"])
    .where("media_id", "=", mediaId)
    .where("namespace", "=", "douban")
    .where("status", "in", ["confirmed", "seed_unconfirmed"])
    .execute();
  if (rows.length === 0) {
    return null;
  }
  // Douban has one subject per TV season: only an association covering the season (or the whole
  // media, i.e. no segments) is this season's subject.
  const segments = await db
    .selectFrom("segments")
    .select(["association_id", "season"])
    .where(
      "association_id",
      "in",
      rows.map((r) => r.id),
    )
    .execute();
  const covering = rows.filter((r) => {
    const own = segments.filter((seg) => seg.association_id === r.id);
    return season === null || own.length === 0 || own.some((seg) => seg.season === season);
  });
  const row = covering.find((r) => r.status === "confirmed") ?? covering[0];
  return row ? { nativeId: row.native_id, confirmed: row.status === "confirmed" } : null;
}

/**
 * Douban candidates: the season's subject found by IMDb ID (see lookupDoubanSeasonSubject).
 * `seasonImdbId` undefined: TMDB failed, so the season's own subject may have been missed.
 */
async function doubanCandidates(
  media: ExplorationTargetMedia,
  outbound: OutboundClient,
  seasonImdbId: string | null | undefined,
): Promise<NamespaceCandidates> {
  const imdbId = media.externalIds.find((e) => e.namespace === "imdb")?.nativeId;
  const sourcesById = new Map<string, string[]>();
  try {
    const found = await lookupDoubanSeasonSubject({ imdbId, seasonImdbId }, outbound);
    if (found) {
      sourcesById.set(found.subjectId, [
        found.via === "season_imdb" ? "douban_season_imdb" : "douban_imdb",
      ]);
    }
    return {
      sourcesById,
      sourceErrored: seasonImdbId === undefined ? "douban_season_unknown" : null,
    };
  } catch (error) {
    return {
      sourcesById,
      sourceErrored: `douban: ${error instanceof Error ? error.message : "lookup_failed"}`,
    };
  }
}

/** A namespace still without a conclusion after discovery and the fast path. */
interface OpenTarget {
  namespace: Namespace;
  adapter: CollectionAdapter;
  taskId: string;
  fetched: Map<string, FetchedCandidate>;
  /**
   * Collections this media already has on the namespace for other seasons, by canonical ID. Approving
   * a mapping drops those seasons where it claims their platform positions without restating them.
   */
  mappedSeasons: Map<string, MappedSeason[]>;
  /** A failing source or fetch, and how: "not found" is then not evidence of absence. */
  discoveryErrored: string | null;
  transient: PlatformTransient | null;
  /** Collection IDs offered before the session (discovery, leads, earlier submissions). */
  candidateCount: number;
  /** Collections the session looked up that the platform definitively does not have. */
  negativeLookups: number;
}

/** What every namespace of one job shares: the time budget and the gate checks. */
interface JobRun {
  ctx: ExplorationExecutionContext;
  budget: SessionBudget;
  checkCoverage(
    info: CollectionInfo,
    segments: readonly SegmentInput[],
  ): Promise<ReturnType<typeof seasonCoverageConflict>>;
  loadSeason: ReturnType<typeof createEpisodeEvidence>["loadSeason"];
  assess(candidate: Candidate): Promise<FetchedCandidate>;
  /** The gate's conflicts on a mapping, as the evidence check will find them. */
  gateConflicts(
    info: CollectionInfo,
    segments: readonly SegmentInput[],
  ): Promise<readonly EvidenceGateConflict[]>;
  segmentMisfit(info: CollectionInfo, segments: readonly SegmentInput[]): string | null;
  baseSegments: SegmentInput[];
  /** The requested season mapped open-ended while its airing state is unknown, else null. */
  openSegments: SegmentInput[] | null;
  airing: AiringSeason | null;
}

/**
 * The media's last season while it is still airing, and the last of its episodes that aired;
 * `aired` null when the catalog cannot tell whether that recent season is still airing.
 */
interface AiringSeason {
  season: number;
  aired: number | null;
  /**
   * The catalog gives the season no year and lists only undated placeholders (get_catalog_season's
   * undatedListing: #496), or lists and counts no episode in it (emptySeason: #539, #541).
   */
  placeholderListing?: true;
}

/**
 * IMDb ID of the requested season's first episode, under which Douban files that season's subject
 * (seasons > 1; season 1 is under the series ID). null when there is none, undefined when TMDB failed.
 */
async function loadSeasonImdbId(
  ctx: ExplorationExecutionContext,
  catalog: CatalogEvidence,
  budget: SessionBudget,
): Promise<string | null | undefined> {
  const tmdbTvId = catalog.namespace === "tmdb" && catalog.canonicalId.match(/^tv:(\d+)$/)?.[1];
  if (!tmdbTvId || ctx.season === null || ctx.season < 2) return null;
  try {
    return await raceWithAbortSignal(
      ctx.tmdbGateway.fetchEpisodeImdbId(tmdbTvId, ctx.season, 1, budget.signal),
      budget.signal,
      BUDGET_EXCEEDED,
    );
  } catch {
    return undefined;
  }
}

async function loadAiringSeason(
  ctx: ExplorationExecutionContext,
  catalog: CatalogEvidence,
  loadSeason: JobRun["loadSeason"],
): Promise<AiringSeason | null> {
  const tmdbTvId = catalog.namespace === "tmdb" && catalog.canonicalId.match(/^tv:(\d+)$/)?.[1];
  const season = Math.max(0, ...catalog.seasons.map((s) => s.season));
  if (ctx.media.type === "movie" || season < 1 || (ctx.season !== null && ctx.season !== season))
    return null;
  // A season from this year or last that no catalog dates may still be airing (#198); an older one
  // keeps the finished-season rules.
  const airYear = catalog.seasons.find((s) => s.season === season)?.airYear ?? null;
  const unknown =
    airYear === null || airYear >= ctx.now.getUTCFullYear() - 1 ? { season, aired: null } : null;
  if (!tmdbTvId) return unknown;
  try {
    const loaded = await loadSeason(season);
    const episodes = loaded ?? [];
    const aired = lastAiredEpisode(episodes, ctx.now);
    if (aired !== null) return { season, aired };
    // null with a dated past broadcast is a finished season; with none, TMDB cannot tell.
    const today = ctx.now.toISOString().slice(0, 10);
    if (episodes.some((ep) => ep.airDate !== null && ep.airDate < today)) return null;
    // An empty list says so only when TMDB answered it and counts no episode either.
    const count = catalog.seasons.find((s) => s.season === season)?.episodeCount ?? 0;
    const placeholders =
      airYear === null &&
      (episodes.length > 0
        ? episodes.every((ep) => ep.airDate === null)
        : loaded !== null && count <= 0);
    return unknown && placeholders ? { ...unknown, placeholderListing: true } : unknown;
  } catch {
    return unknown;
  }
}

async function createJobRun(
  ctx: ExplorationExecutionContext,
  catalog: CatalogEvidence,
  budget: SessionBudget,
): Promise<JobRun> {
  const episodes = createEpisodeEvidence(
    {
      fetchSeasonEpisodes: (tvId, season) =>
        raceWithAbortSignal(
          ctx.tmdbGateway.fetchSeasonEpisodes(tvId, season, budget.signal),
          budget.signal,
          BUDGET_EXCEEDED,
        ),
    },
    catalog,
    ctx.now,
  );
  const airing = await loadAiringSeason(ctx, catalog, episodes.loadSeason);
  const segmentMisfit = (info: CollectionInfo, segments: readonly SegmentInput[]) =>
    checkSegmentsFitCollection(
      segments,
      info,
      (season) => seasonLength(ctx.media, season),
      // Airing state unknown: an open end covers the episodes released so far, at least one.
      (season) =>
        season !== airing?.season
          ? null
          : (airing.aired ??
            (info.featureEpisodes.length > 0 ? info.featureEpisodes.length : null)),
      (season) => season === airing?.season && airing.placeholderListing === true,
    );
  const baseSegments = defaultSegments(ctx.media, ctx.season, airing);
  const openSegments =
    airing?.aired === null
      ? defaultSegments(ctx.media, ctx.season, { season: airing.season, aired: 0 })
      : null;
  const check = async (info: CollectionInfo, segments: readonly SegmentInput[]) =>
    evaluateEvidenceGate({
      catalog: await episodes.forCollection(info, segments),
      collection: info,
      segments: normalizeSegments(segments),
    });
  const passes = async (info: CollectionInfo, segments: SegmentInput[]) =>
    !segmentMisfit(info, segments) && (await check(info, segments)).decision === "pass";
  return {
    ctx,
    budget,
    segmentMisfit,
    loadSeason: episodes.loadSeason,
    async assess(candidate) {
      const { info, lead } = candidate;
      const checked = checkWholeSeasonAlternative({
        catalog: await episodes.forCollection(info, baseSegments),
        collection: info,
        segments: normalizeSegments(baseSegments),
      });
      const alternate = checked.rechecked?.decision === "pass" ? checked.segments : undefined;
      return {
        ...candidate,
        suggestedSegments: lead?.segments ?? alternate,
        defaultPasses:
          !alternate && checked.gate.decision === "pass" && !segmentMisfit(info, baseSegments),
        openPasses: openSegments !== null && (await passes(info, openSegments)),
        suggestedPasses: lead
          ? await passes(info, lead.segments)
          : alternate !== undefined && !segmentMisfit(info, alternate),
      };
    },
    async checkCoverage(info, segments) {
      if (catalog.namespace !== "tmdb") return null;
      return seasonCoverageConflict(await episodes.forCollection(info, segments), info, segments);
    },
    gateConflicts: async (info, segments) => (await check(info, segments)).conflicts,
    baseSegments,
    openSegments,
    airing,
  };
}

function transientOutcome(
  run: JobRun,
  target: Pick<OpenTarget, "namespace" | "transient">,
  fallback: string,
): PlatformExplorationOutcome {
  const t = target.transient;
  return {
    namespace: target.namespace,
    status: "transient_error",
    reason: run.budget.expired() ? BUDGET_EXCEEDED : (t?.reason ?? fallback),
    ...(t?.retryAfterMs !== undefined ? { retryAfterMs: t.retryAfterMs } : {}),
  };
}

/**
 * "None found": inconclusive while a source or fetch failed for this namespace. With no candidate
 * at all and no collection looked up on a video platform that has no search of its own, nothing
 * was checked: the demand backs off, but the platform is not recorded as not carrying the media
 * (#346). A lookup the platform answered "no such collection" is a check.
 */
function notFoundOutcome(
  run: JobRun,
  target: OpenTarget,
  reason: string,
): PlatformExplorationOutcome {
  if (target.transient || target.discoveryErrored) {
    return transientOutcome(
      run,
      target,
      target.discoveryErrored
        ? `discovery_source_error: ${target.discoveryErrored}`
        : "discovery_source_error",
    );
  }
  if (
    isPlatformNamespace(target.namespace) &&
    target.candidateCount === 0 &&
    target.negativeLookups === 0 &&
    target.fetched.size === 0 &&
    !isTier3Adapter(target.adapter)
  ) {
    return {
      namespace: target.namespace,
      status: "not_found",
      reason: `${reason} (unsearched: no candidates, and ${target.namespace} has no search)`,
      unsearched: true,
    };
  }
  return { namespace: target.namespace, status: "not_found", reason };
}

async function submitMapping(
  run: JobRun,
  target: OpenTarget,
  info: CollectionInfo,
  segments: SegmentInput[],
  rawVariantDescription: unknown,
  /** The model resubmitted a mapping whose finale could not be verified: let the review judge it. */
  finaleToReview = false,
): Promise<PlatformExplorationOutcome | { error: string; message: string; sharedWith?: unknown }> {
  const { ctx } = run;
  const namespace = target.namespace;
  if (run.budget.expired()) return transientOutcome(run, target, BUDGET_EXCEEDED);
  try {
    const conflict = await run.checkCoverage(info, segments);
    // The evidence check finds an unverified finale again and holds the request for the review
    // agent, which may verify it; refused outright, the model marked the season not found.
    if (conflict && !(finaleToReview && conflict.code === "season_finale_unverified")) {
      return {
        error: conflict.code.toUpperCase(),
        message:
          conflict.code === "season_finale_unverified"
            ? `${conflict.message} If the collection does hold the whole season, submit the same mapping again: the review agent then checks the finale.`
            : conflict.message,
      };
    }
  } catch (error) {
    target.transient = new PlatformTransient(
      error instanceof Error ? error.message : "catalog_unavailable",
    );
    return transientOutcome(run, target, "catalog_unavailable");
  }
  if (run.budget.expired()) return transientOutcome(run, target, BUDGET_EXCEEDED);
  await ensureExplorationAgentUser(ctx.db);
  const variant = await resolveAgentVariantSubmission(
    ctx.db,
    ctx.media.id,
    namespace,
    rawVariantDescription,
  );
  if (run.budget.expired()) return transientOutcome(run, target, BUDGET_EXCEEDED);
  try {
    const cr = await createChangeRequest(
      ctx.db,
      {
        submitterUserId: EXPLORATION_AGENT_USER_ID,
        submitterKeyId: null,
        submitterType: "agent",
        taskId: target.taskId,
        demandId: ctx.demandId,
        targetExternalKey: selectTargetExternalKeyForMedia(ctx.media),
        namespace,
        nativeId: info.canonicalId,
        variantId: variant.variantId,
        variantDescription: variant.variantDescription,
        setDefaultVariant: variant.setDefaultVariant,
        segments,
        now: ctx.now,
      },
      { adapterRegistry: ctx.adapterRegistry, outbound: run.budget.outbound, now: ctx.now },
    );
    return { namespace, status: "submitted", changeRequestId: cr.id, nativeId: cr.nativeId };
  } catch (error) {
    if (error instanceof MediaServiceError) {
      if (error.code === "NO_CHANGE") {
        return { namespace, status: "already_confirmed", reason: "already_confirmed" };
      }
      // Another demand's run already submitted the same mapping: that request answers this one too.
      // Refused, the model kept resubmitting it until the session ran out (22 sessions on 2026-12-06).
      if (error.code === "DUPLICATE_CHANGE_REQUEST") {
        const pendingId = error.message.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
        return {
          namespace,
          status: "submitted",
          nativeId: info.canonicalId,
          reason: "duplicate_of_pending_request",
          ...(pendingId ? { changeRequestId: pendingId } : {}),
        };
      }
      if (error.code === "PLATFORM_UPSTREAM_ERROR") {
        target.transient = new PlatformTransient(error.message);
      }
      if (error.code === "SEGMENT_OVERLAP") {
        const sharedWith = await describeSharedCollection(ctx.db, namespace, info, ctx.media.id);
        if (sharedWith.length > 0) {
          return {
            error: error.code,
            message: `${error.message}. Other media already use this collection (sharedWith, positions are platform positions). On a shared collection every segment needs an explicit episodeEnd, nonLinear is not allowed, and a whole-media mapping (a movie) cannot fit: use only positions no other media holds, or mark_not_found when this media has none of its own.`,
            sharedWith,
          };
        }
      }
      return { error: error.code, message: error.message };
    }
    throw error;
  }
}

/**
 * The other media on a collection and the platform positions each holds, for a refused submission:
 * without them the model kept retrying blind (222 refusals in 44 sessions on 2026-12-06).
 */
async function describeSharedCollection(
  db: Db,
  namespace: Namespace,
  info: CollectionInfo,
  mediaId: string,
) {
  // A whole-media candidate ([]) clashes with any other media, so the check always lists them.
  const shared = await validateSubmissionOnSharedCollection(
    db,
    namespace,
    info.canonicalId,
    mediaId,
    [],
  );
  const others = "otherMediaOnCollection" in shared ? shared.otherMediaOnCollection : [];
  if (others.length === 0) return [];
  const titles = await db
    .selectFrom("media")
    .select(["id", "title", "year"])
    .where(
      "id",
      "in",
      others.map((o) => o.mediaId),
    )
    .execute();
  return others.map((o) => {
    const media = titles.find((m) => m.id === o.mediaId);
    return {
      title: media?.title ?? null,
      year: media?.year ?? null,
      positions:
        o.segments.length === 0
          ? "whole collection"
          : o.segments.map((seg) => [
              seg.targetEpisodeStart,
              seg.episodeEnd === null
                ? null
                : seg.targetEpisodeStart + seg.episodeEnd - seg.episodeStart,
            ]),
    };
  });
}

const isVouched = (sources: readonly string[]) =>
  sources.includes("douban") ||
  sources.includes("client_lead") ||
  sources.includes("previous_submission");

/**
 * Discovery candidates and client leads are fetched; exactly one that the gate would already
 * accept is submitted without the model (fast path). Anything else stays open for the agent.
 */
async function prepareTarget(
  run: JobRun,
  adapter: CollectionAdapter,
  candidates: NamespaceCandidates,
): Promise<{ outcome: PlatformExplorationOutcome } | { open: OpenTarget }> {
  const { ctx, budget } = run;
  const namespace = adapter.namespace;
  const taskId = await deriveExplorationTaskId(
    ctx.jobId,
    namespace,
    ctx.targetNamespaces.length,
    ctx.submissionScope,
  );

  // Never submit twice for one platform: not on a redelivered job (same task id), and not on a
  // later job for the same demand while an earlier submission is still being checked or reviewed.
  const existingCr = await ctx.db
    .selectFrom("change_requests")
    .select(["id", "native_id", "status"])
    .where((eb) =>
      eb.or([
        eb("task_id", "=", taskId),
        eb.and([
          eb("demand_id", "=", ctx.demandId),
          eb("namespace", "=", namespace),
          eb("status", "in", ["pending_evidence", "needs_review"]),
        ]),
      ]),
    )
    .executeTakeFirst();
  if (existingCr) {
    if (existingCr.status === "closed") {
      return { outcome: { namespace, status: "already_confirmed", reason: "already_confirmed" } };
    }
    if (existingCr.status === "rejected") {
      return {
        outcome: {
          namespace,
          status: "rejected",
          reason: "previous_request_rejected",
          changeRequestId: existingCr.id,
        },
      };
    }
    return {
      outcome: {
        namespace,
        status: "submitted",
        changeRequestId: existingCr.id,
        nativeId: existingCr.native_id,
      },
    };
  }

  // Skip platforms whose confirmed association already covers the requested movie or season.
  if (
    (isPlatformNamespace(namespace) || namespace === "douban" || namespace === "bangumi") &&
    (await isNamespaceCoveredInTx(ctx.db, {
      mediaId: ctx.media.id,
      namespace,
      season: ctx.season,
    }))
  ) {
    return {
      outcome: {
        namespace,
        status: "already_confirmed",
        reason: "already_confirmed",
      },
    };
  }

  const target: OpenTarget = {
    namespace,
    adapter,
    taskId,
    fetched: new Map(),
    mappedSeasons: await loadMappedSeasons(ctx.db, ctx.media, namespace, ctx.season),
    discoveryErrored: candidates.sourceErrored,
    transient: null,
    candidateCount: 0,
    negativeLookups: 0,
  };

  // Candidate IDs: discovery plus client leads (untrusted, but they still go through fetch).
  const sourcesById = new Map(candidates.sourcesById);
  const suggestedById = new Map<string, NonNullable<Candidate["lead"]>>();
  const leads = await loadLeadsContext(ctx.db, ctx.media, namespace, ctx.season);
  for (const lead of leads) {
    try {
      const id = await adapter.canonicalize(lead.nativeId, budget.outbound);
      sourcesById.set(id, [...(sourcesById.get(id) ?? []), "client_lead"]);
      // Leads come newest first: the latest correction wins.
      if (lead.segments && ctx.media.baseline && !suggestedById.has(id)) {
        const baseline = ctx.media.baseline;
        suggestedById.set(id, {
          segments: lead.segments.map((s) => ({ ...s, baseline })),
          variantDescription: lead.variantDescription,
        });
      }
    } catch {
      // An unusable lead is just skipped.
    }
  }
  // Collections this media's season was submitted with before, rejected for a reason that says
  // nothing against them (#346): a platform without search may have no other way to find them.
  const previouslyRejectedFor = new Map<string, string>();
  for (const previous of await loadPreviousSubmissions(ctx.db, ctx.media, namespace, ctx.season)) {
    try {
      const id = await adapter.canonicalize(previous.nativeId, budget.outbound);
      if (!sourcesById.get(id)?.includes("previous_submission")) {
        sourcesById.set(id, [...(sourcesById.get(id) ?? []), "previous_submission"]);
        previouslyRejectedFor.set(id, previous.rejectedFor);
      }
    } catch {
      // An ID the platform no longer reads is skipped, as a lead is.
    }
  }
  target.candidateCount = sourcesById.size;

  // Douban's "where to watch" (reached by the media's Douban or IMDb ID) and client leads name a
  // collection directly; search hits only resemble the title, so they must not use up the slots.
  const ordered = [...sourcesById].sort(
    ([, a], [, b]) => Number(isVouched(b)) - Number(isVouched(a)),
  );
  for (const [id, sources] of ordered.slice(0, MAX_CANDIDATES_PER_PLATFORM)) {
    if (budget.expired()) {
      return { outcome: transientOutcome(run, target, BUDGET_EXCEEDED) };
    }
    try {
      const evidence = await adapter.fetchCollection(id, budget.outbound);
      if (evidence.status === "found") {
        const rejectedFor = previouslyRejectedFor.get(id);
        target.fetched.set(
          evidence.info.canonicalId,
          await run.assess({
            info: evidence.info,
            sources,
            ...(rejectedFor ? { previouslyRejectedFor: rejectedFor } : {}),
            lead: suggestedById.get(id),
          }),
        );
      } else if (evidence.status === "transient_error") {
        target.transient = new PlatformTransient(evidence.reason, evidence.retryAfterMs);
      }
    } catch (error) {
      if (budget.expired()) {
        return { outcome: transientOutcome(run, target, BUDGET_EXCEEDED) };
      }
      if (error instanceof EpisodeFetchError) {
        target.transient = new PlatformTransient(error.message);
        continue;
      }
      if (error instanceof AdapterTransientError) {
        target.transient = new PlatformTransient(error.reason, error.retryAfterMs);
        continue;
      }
      throw error;
    }
  }

  // Fast path: the others failed the same check (title, year, type or episode count). A
  // candidate a review corrected is checked, and submitted, with its corrected segments.
  const mapping = (c: FetchedCandidate) => c.suggestedSegments ?? run.baseSegments;
  const passing: FetchedCandidate[] = [];
  for (const candidate of target.fetched.values()) {
    const segments = mapping(candidate);
    if (lostSeasons(target, ctx.media, candidate.info.canonicalId, segments).length) continue;
    if (candidate.suggestedSegments ? candidate.suggestedPasses : candidate.defaultPasses)
      passing.push(candidate);
  }
  // Several passing (e.g. two albums of one show): the one Douban lists for this media wins.
  const fromDouban = passing.filter((c) => c.sources.includes("douban"));
  const chosen = passing.length === 1 ? passing[0] : fromDouban.length === 1 ? fromDouban[0] : null;
  if (chosen) {
    const result = await submitMapping(
      run,
      target,
      chosen.info,
      mapping(chosen),
      chosen.lead?.variantDescription ?? undefined,
    );
    if ("status" in result) {
      return { outcome: result };
    }
  }
  return { open: target };
}

/**
 * One model session for every open namespace of the job, with the open tools. Each namespace is
 * concluded by `submit_mapping` (a fetched collection only, segments inside its episodes) or
 * `mark_not_found`. Steps, tokens and wall-clock time are bounded for the whole session.
 */
async function runAgentSession(
  run: JobRun,
  targets: OpenTarget[],
  config: ResolvedExplorationAgentConfig,
  usage: SessionUsage,
): Promise<PlatformExplorationOutcome[]> {
  const { ctx, budget } = run;
  const byNamespace = new Map(targets.map((t) => [t.namespace, t]));
  const outcomes = new Map<Namespace, PlatformExplorationOutcome>();
  const open = () => targets.filter((t) => !outcomes.has(t.namespace));
  const settleRest = (conclude: (t: OpenTarget) => PlatformExplorationOutcome) => {
    for (const t of open()) {
      outcomes.set(t.namespace, conclude(t));
    }
    return targets.map((t) => outcomes.get(t.namespace)!);
  };

  const toolCtx: ToolContext = {
    outbound: budget.outbound,
    registry: ctx.adapterRegistry,
    tmdb: ctx.tmdbGateway,
    collectionNamespaces: targets.map((t) => t.namespace),
    now: ctx.now,
    seasons: ctx.media.snapshot.seasons,
    tmdbTvId:
      ctx.media.baseline === "tmdb"
        ? (ctx.media.externalIds
            .find((e) => e.namespace === "tmdb")
            ?.nativeId.match(/^tv:(\d+)$/)?.[1] ?? null)
        : null,
    loadSeason: run.loadSeason,
    register: async (info, source) => {
      const target = byNamespace.get(info.namespace);
      if (!target) return { passesAutomaticCheckWithDefaultMapping: false };
      const known = target.fetched.get(info.canonicalId);
      try {
        const candidate = await run.assess({
          ...known,
          info,
          sources: known?.sources.includes(source)
            ? known.sources
            : [...(known?.sources ?? []), source],
        });
        target.fetched.set(info.canonicalId, candidate);
        const { suggestedMapping } = summarizeCandidate(target, candidate);
        return {
          passesAutomaticCheckWithDefaultMapping:
            candidate.defaultPasses &&
            lostSeasons(target, run.ctx.media, info.canonicalId, run.baseSegments).length === 0,
          ...(suggestedMapping ? { suggestedMapping } : {}),
        };
      } catch (error) {
        if (!(error instanceof EpisodeFetchError)) throw error;
        target.transient = new PlatformTransient(error.message);
        throw new AdapterTransientError(info.namespace, error.message);
      }
    },
    noteTransient: (namespace, reason) => {
      const target = byNamespace.get(namespace);
      if (target) {
        target.transient = new PlatformTransient(reason);
      }
    },
    noteNotFound: (namespace) => {
      const target = byNamespace.get(namespace);
      if (target) {
        target.negativeLookups += 1;
      }
    },
  };
  const namespaceParam = { type: "string", enum: targets.map((t) => t.namespace) };
  const tools: ModelToolDefinition[] = [
    ...buildQueryTools(toolCtx),
    {
      name: "submit_mapping",
      description:
        "Conclude a namespace with a fetched collection. For TV, linear segments map baseline episodes episodeStart..episodeEnd of `season` to collection episodes targetEpisodeStart onward. Omit segments to map the requested season 1:1. Set nonLinear: true with { episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1 } when a collection holds the full season whose episode granularity differs from the baseline catalog (e.g. variety shows where TMDB counts extras/prologues alongside broadcast parts); never truncate a full season to a shorter linear prefix unless the collection genuinely stops at that episode. A season still airing keeps episodeEnd: null.",
      parameters: {
        type: "object",
        properties: {
          namespace: namespaceParam,
          canonicalId: { type: "string", description: "canonicalId of a fetched collection." },
          variantDescription: {
            type: "string",
            description: 'Variant label, "原声" for original audio (default).',
          },
          segments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                season: { type: "integer" },
                episodeStart: { type: "integer" },
                episodeEnd: { type: ["integer", "null"] },
                targetEpisodeStart: { type: "integer" },
                nonLinear: {
                  type: "boolean",
                  description:
                    "True when the segment links the collection at season level without 1:1 episode mapping (e.g. variety shows).",
                },
              },
              required: ["season", "episodeStart", "targetEpisodeStart"],
            },
          },
        },
        required: ["namespace", "canonicalId"],
      },
    },
    {
      name: "mark_not_found",
      description:
        "Conclude that the namespace does not carry the target media's requested season. Every fetched collection that fits the requested season must be listed in rejectedCandidates with what makes it another work.",
      parameters: {
        type: "object",
        properties: {
          namespace: namespaceParam,
          reason: { type: "string" },
          rejectedCandidates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                canonicalId: { type: "string" },
                mismatch: { type: "string", enum: [...REJECTION_MISMATCHES] },
                detail: { type: "string", description: "The evidence, e.g. the differing title." },
              },
              required: ["canonicalId", "mismatch", "detail"],
            },
          },
        },
        required: ["namespace"],
      },
    },
  ];

  const messages: ModelMessage[] = [
    { role: "system", content: buildAgentSystemPrompt(targets.map((t) => t.namespace)) },
    {
      role: "user",
      content: buildAgentUserPrompt(
        ctx.media,
        ctx.season,
        run.airing,
        targets.map((t) => ({
          namespace: t.namespace,
          candidates: [...t.fetched.values()].map((c) => summarizeCandidate(t, c)),
        })),
      ),
    },
  ];
  // Mappings whose gate conflicts the model was already shown once.
  const gateWarned = new Set<string>();
  // Mappings refused once because their season's finale could not be verified.
  const finaleWarned = new Set<string>();
  // Namespaces whose dub-only "not found" came back once.
  const dubWarned = new Set<Namespace>();
  const conclude = async (call: ModelToolCall): Promise<unknown> => {
    const args = call.arguments ?? {};
    const target =
      typeof args.namespace === "string" ? byNamespace.get(args.namespace as Namespace) : undefined;
    if (!target || outcomes.has(target.namespace)) {
      return {
        ok: false,
        error: target ? "ALREADY_CONCLUDED" : "UNKNOWN_NAMESPACE",
        open: open().map((t) => t.namespace),
      };
    }

    if (call.name === "mark_not_found") {
      const rejected = new Map(
        (Array.isArray(args.rejectedCandidates) ? args.rejectedCandidates : []).flatMap((r) => {
          const { canonicalId, mismatch, detail } = (r ?? {}) as Record<string, unknown>;
          return typeof canonicalId === "string" &&
            typeof mismatch === "string" &&
            REJECTION_MISMATCHES.includes(mismatch) &&
            typeof detail === "string" &&
            detail.trim()
            ? [[canonicalId.trim(), `${mismatch}: ${detail.trim()}`] as const]
            : [];
        }),
      );
      // A dub of the requested season is still this season on the platform: left out only beside
      // the original, which would be submitted instead. Told once, as an eval miss showed.
      const dubs = [...rejected]
        .filter(([id, why]) => why.startsWith("dub_or_variant:") && target.fetched.has(id))
        .map(([id]) => id);
      if (dubs.length > 0 && !dubWarned.has(target.namespace)) {
        dubWarned.add(target.namespace);
        return {
          ok: false,
          error: "DUB_IS_A_VARIANT",
          candidates: dubs,
          message: `${dubs.join(", ")}: a dubbed or variant collection of the requested season is still this season on ${target.namespace}. Submit it with variantDescription naming the version (e.g. 中文配音). Leave it out only when ${target.namespace} also has the original-audio collection, and submit that one instead; if it is in fact another season or work, reject it with that mismatch.`,
        };
      }
      // A collection that already fits the requested season is not "not found" (#198, #199).
      const unexplained = fittingCandidates(run, target).filter((id) => !rejected.has(id));
      if (unexplained.length > 0) {
        return {
          ok: false,
          error: "REQUESTED_SEASON_CANDIDATE_FITS",
          candidates: unexplained,
          message: `${unexplained.join(", ")} fits requested season ${ctx.season ?? "(whole media)"}: title, year, type and episodes pass the automatic check. Submit it (episodeEnd: null while the season airs or has not premiered). Fewer episodes than the season length, or a newer season existing, is no reason to reject it. Only if it is another work, list it in rejectedCandidates with the mismatch.`,
        };
      }
      const base =
        typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim()
          : "no_matching_candidate";
      const reason = rejected.size
        ? `${base} (rejected ${[...rejected].map(([id, why]) => `${id}: ${why}`).join("; ")})`
        : base;
      outcomes.set(target.namespace, notFoundOutcome(run, target, reason));
      return { ok: true, open: open().map((t) => t.namespace) };
    }

    const candidate =
      typeof args.canonicalId === "string"
        ? target.fetched.get(args.canonicalId.trim())
        : undefined;
    if (!candidate) {
      return {
        ok: false,
        error: "UNKNOWN_CANDIDATE",
        message: "Fetch the collection with get_collection before submitting it.",
      };
    }
    const segments = openAiringEnd(
      parseModelSegments(args.segments, ctx.media, run.baseSegments),
      run.airing,
    );
    const misfit = run.segmentMisfit(candidate.info, segments);
    if (misfit) {
      return { ok: false, error: "SEGMENTS_OUTSIDE_COLLECTION", message: misfit };
    }
    const lost = lostSeasons(target, ctx.media, candidate.info.canonicalId, segments);
    if (lost.length > 0) {
      return {
        ok: false,
        error: "ALREADY_MAPPED_TO_OTHER_SEASON",
        message: `${candidate.info.canonicalId} already holds season ${lost.join(", ")} of this media on the platform positions these segments use. A collection holding only another season is not this season; if it holds both, put this season on the positions the others do not use, or restate segments for all of them.`,
      };
    }
    // The gate runs here first, as the evidence check will: a conflict no review may
    // approve over is refused outright, and the others come back once so the model can fix the
    // segments; resubmitted unchanged, the request goes to the review agent with them.
    let conflicts;
    try {
      conflicts = await run.gateConflicts(candidate.info, segments);
    } catch (error) {
      if (!(error instanceof EpisodeFetchError)) throw error;
      target.transient = new PlatformTransient(error.message);
      return { ok: false, error: "UPSTREAM_UNAVAILABLE", message: error.message };
    }
    // A type mismatch can still be explained by runtimes the evidence check loads and this catalog
    // lacks (a three-film collection of 我们的父辈): it comes back once like the others instead.
    const blocking = conflicts.filter(
      (c) => NON_OVERRIDABLE_CONFLICT_CODES.has(c.code) && c.code !== "media_type_mismatch",
    );
    const describe = (list: readonly EvidenceGateConflict[]) =>
      list.map((c) => ({ code: c.code, message: c.message }));
    if (blocking.length > 0) {
      return {
        ok: false,
        error: "GATE_NON_OVERRIDABLE",
        conflicts: describe(blocking),
        message:
          "No review may approve this mapping. Fix the segments if they are wrong; otherwise this collection is not the target: submit another or mark_not_found.",
      };
    }
    const attempt = `${candidate.info.canonicalId}:${JSON.stringify(segments)}`;
    if (conflicts.length > 0 && !gateWarned.has(attempt)) {
      gateWarned.add(attempt);
      return {
        ok: false,
        error: "GATE_CONFLICTS",
        conflicts: describe(conflicts),
        message:
          "The automatic check will not pass this mapping; the review agent will judge these conflicts. Fix the segments if they are wrong, choose another collection, or submit the same mapping again to send it to review.",
      };
    }
    const result = await submitMapping(
      run,
      target,
      candidate.info,
      segments,
      args.variantDescription,
      // Already told once, by the gate's own check or by this one.
      finaleWarned.has(attempt) ||
        (gateWarned.has(attempt) && conflicts.some((c) => c.code === "season_finale_unverified")),
    );
    if ("status" in result) {
      outcomes.set(target.namespace, result);
      return { ok: true, open: open().map((t) => t.namespace) };
    }
    if (result.error === "SEASON_FINALE_UNVERIFIED") finaleWarned.add(attempt);
    return { ok: false, ...result };
  };

  const stop = await runToolSession({
    budget,
    config,
    usage,
    messages,
    tools,
    conclusionToolNames: CONCLUSION_TOOLS,
    sessionId: ctx.jobId,
    runQuery: (name, args) => runQueryTool(toolCtx, name, args),
    wrapUpMessage: () =>
      [
        "The time, step or token budget is almost used up. Stop searching.",
        `Conclude every open namespace now (${open()
          .map((t) => t.namespace)
          .join(", ")}): submit_mapping for a collection you already fetched and checked,`,
        "or mark_not_found if you found no match. Only the conclusion tools are left.",
      ].join(" "),
    wrapUpRefusal: "No more searching: conclude with submit_mapping or mark_not_found.",
    // A text-only turn mid-run used to end the job as transient and re-run it whole (~9% of jobs).
    noDecisionNudge: () =>
      `You stopped before concluding every namespace. End now by calling submit_mapping or mark_not_found for each namespace still open: ${open()
        .map((t) => t.namespace)
        .join(", ")}.`,
    conclude,
    done: () => open().length === 0,
  });
  // An unfinished namespace is settled as transient (the whole job runs again later) or, once
  // the steps or tokens are spent, as not found.
  switch (stop.kind) {
    case "concluded":
      return targets.map((t) => outcomes.get(t.namespace)!);
    case "time_up":
      return settleRest((t) => transientOutcome(run, t, BUDGET_EXCEEDED));
    case "tokens_exhausted":
      return settleRest((t) => notFoundOutcome(run, t, "token_budget_exhausted"));
    case "steps_exhausted":
      return settleRest((t) => notFoundOutcome(run, t, "max_steps_exhausted"));
    case "no_decision":
      // A model that stops without deciding is a failed run, not evidence of absence.
      return settleRest((t) => transientOutcome(run, t, "model_finished_without_decision"));
    case "model_error":
      return settleRest((t) => transientOutcome(run, t, stop.reason));
  }
}

type TmdbIdentityMatch = { matchedBy: TmdbIdentityId | "title" } | { reason: string };
type TmdbFindResults = Partial<
  Record<TmdbIdentityId, { hits: readonly ParsedTmdbNativeId[]; count: number }>
>;

interface TmdbLookupSourceContext {
  externalIds: Record<TmdbIdentityId, string | null>;
  storedIds: ReadonlyMap<Namespace, string>;
  year: number | null;
  aliases: string[];
  directors: string[];
  studios: string[];
  cast: string[];
  seasons: Array<{ airYear?: number | null; episodeCount: number | null }>;
  catalogSources: Array<{ namespace: "douban" | "bangumi"; id: string }>;
  /** The Douban entry's premiere dates (`CollectionInfo.premiereDates`, ADR 0009), when one is linked. */
  premiereDates?: readonly string[];
  /** Whether Douban files the one linked entry under 动画; absent when that isn't known. */
  animation?: boolean;
}

const UNCONFIGURED_MODEL_PATTERN =
  /Outbound model transport is not configured|Unexpected outbound model invocation without a stubbed handler/;

function normalizePersonOrStudioName(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s・·．.,\-_'":;!?()（）「」『』【】]/g, "");
}

function intersectNormalizedNames(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  const setB = new Set(b.map(normalizePersonOrStudioName).filter((s) => s.length >= 2));
  let hits = 0;
  const counted = new Set<string>();
  for (const item of a) {
    const norm = normalizePersonOrStudioName(item);
    if (norm.length >= 2 && setB.has(norm) && !counted.has(norm)) {
      counted.add(norm);
      hits += 1;
    }
  }
  return hits;
}

async function loadDoubanSubjectSummary(
  subjectId: string,
  outbound: OutboundClient,
): Promise<{
  aliases: string[];
  directors: string[];
  cast: string[];
  imdbId: string | null;
  year: number | null;
  episodeCount: number | null;
  premiereDates: string[];
  animation: boolean | null;
} | null> {
  try {
    const res = await fetchDoubanFrodo(outbound, `/subject/${subjectId}`, { kind: "catalog" });
    if (res.status < 200 || res.status >= 300) {
      return null;
    }
    const d = JSON.parse(res.body) as Record<string, unknown>;
    const pickNames = (raw: unknown, limit: number) =>
      Array.isArray(raw)
        ? raw.slice(0, limit).flatMap((x) => {
            const name = (x as Record<string, unknown> | null)?.name;
            return typeof name === "string" && name.trim() ? [name.trim()] : [];
          })
        : [];
    const aliases: string[] = [];
    for (const field of [d.title, d.original_title]) {
      if (typeof field === "string" && field.trim()) aliases.push(field.trim());
    }
    if (Array.isArray(d.aka)) {
      for (const a of d.aka) {
        if (typeof a === "string" && a.trim()) aliases.push(a.trim());
      }
    }
    const rawImdb =
      typeof d.imdb === "string" ? d.imdb : typeof d.imdb_id === "string" ? d.imdb_id : null;
    const imdbId = rawImdb && /^tt\d+$/i.test(rawImdb.trim()) ? rawImdb.trim().toLowerCase() : null;
    const rawYear = typeof d.year === "string" || typeof d.year === "number" ? Number(d.year) : NaN;
    const rawEps =
      typeof d.episodes_count === "number"
        ? d.episodes_count
        : typeof d.episodes_count === "string"
          ? Number(d.episodes_count)
          : NaN;
    return {
      aliases,
      directors: pickNames(d.directors, 5),
      cast: pickNames(d.actors, 10),
      imdbId,
      year: Number.isInteger(rawYear) && rawYear > 1800 ? rawYear : null,
      episodeCount: Number.isInteger(rawEps) && rawEps > 0 ? rawEps : null,
      premiereDates: parseDoubanPremiereDates(d),
      animation: Array.isArray(d.genres) && d.genres.length > 0 ? d.genres.includes("动画") : null,
    };
  } catch {
    return null;
  }
}

async function loadTmdbLookupSourceContext(
  ctx: ExplorationExecutionContext,
  externalIds: ReadonlyMap<Namespace, string>,
): Promise<TmdbLookupSourceContext | null> {
  const ext = (ns: TmdbIdentityId) =>
    comparableExternalId(ns, externalIds.get(ns) ?? null, ctx.media.type);
  let imdbId = ext("imdb");
  const tvdbId = ext("tvdb");
  const traktId = ext("trakt");

  const catalogRows = await ctx.db
    .selectFrom("associations")
    .select(["namespace", "native_id"])
    .where("media_id", "=", ctx.media.id)
    .where("is_external_id", "=", false)
    .where("status", "=", "confirmed")
    .where("namespace", "in", ["douban", "bangumi"])
    .limit(2)
    .execute();

  const aliases: string[] = [];
  const directors: string[] = [];
  const studios: string[] = [];
  const cast: string[] = [];
  let sourceYear: number | null = ctx.media.snapshot.year;
  const seasons: TmdbLookupSourceContext["seasons"] = ctx.media.snapshot.seasons.filter(
    (s) => s.season > 0,
  );

  const catalogSources: Array<{ namespace: "douban" | "bangumi"; id: string }> = [];
  const premiereDates: string[] = [];
  let animation: boolean | null = null;
  for (const row of catalogRows) {
    const ns = row.namespace === "douban" || row.namespace === "bangumi" ? row.namespace : null;
    if (!ns) continue;
    catalogSources.push({ namespace: ns, id: row.native_id });

    if (ns === "bangumi") {
      const bgm = await fetchBangumiSubjectMetadata(row.native_id, ctx.outbound).catch(() => null);
      if (bgm?.status === "found") {
        const s = bgm.subject;
        aliases.push(s.title, ...(s.originalTitle ? [s.originalTitle] : []), ...s.aliases);
        directors.push(...s.directors);
        studios.push(...s.studios);
        if (imdbId && s.imdbId && imdbId !== s.imdbId) return null;
        imdbId ??= s.imdbId;
        sourceYear ??= s.year;
        seasons.push({ airYear: s.year, episodeCount: s.episodeCount });
      }
    } else {
      const douban = await loadDoubanSubjectSummary(row.native_id, ctx.outbound);
      if (douban) {
        aliases.push(...douban.aliases);
        directors.push(...douban.directors);
        cast.push(...douban.cast);
        animation = douban.animation;
        if (imdbId && douban.imdbId && imdbId !== douban.imdbId) return null;
        imdbId ??= douban.imdbId;
        sourceYear ??= douban.year;
        seasons.push({ airYear: douban.year, episodeCount: douban.episodeCount });
        if (ctx.media.type === "tv") premiereDates.push(...douban.premiereDates);
      }
    }
  }

  return {
    externalIds: { imdb: imdbId, tvdb: tvdbId, trakt: traktId },
    storedIds: externalIds,
    year: sourceYear,
    aliases: [...new Set(aliases.filter((a) => a.trim().length > 0))],
    directors: [...new Set(directors)],
    studios: [...new Set(studios)],
    cast: [...new Set(cast)],
    seasons,
    catalogSources,
    // Only one entry's dates say where that entry premiered.
    ...(catalogSources.length === 1 && premiereDates.length > 0 ? { premiereDates } : {}),
    ...(catalogSources.length === 1 && animation !== null ? { animation } : {}),
  };
}

/**
 * A per-season entry's title without the season number it ends in, when the candidate series
 * lists that season with the entry's air year and episode count (#326): 「深夜食堂3」 (2014, 10 集)
 * is 「深夜食堂」 on tv:47008, whose S3 is 2014's 10 episodes; 「古畑任三郎 3rd season」 is
 * 「古畑任三郎」 on tv:9573 S3. TMDB rarely lists 「X3」 as a title of its own. A series without that
 * season, or with it in another year or count, keeps the whole title: 「2046」 is no season of
 * anything, and a same-name remake from another year is another work.
 */
function titleWithoutPlacedSeasonSuffix(
  media: ExplorationTargetMedia,
  title: string | null,
  candidate: TmdbIdentityDetails,
): string | null {
  const suffix = titleSeasonSuffix(title);
  if (media.type !== "tv" || !suffix) return null;
  const placed = placeTargetCatalogEntryOnTmdb(
    { baseline: media.baseline, seasons: media.snapshot.seasons, title },
    candidate.snapshot.seasons,
  );
  return placed?.season === suffix.season ? suffix.base : null;
}

function countMatchedIndependentTitles(
  media: ExplorationTargetMedia,
  source: TmdbLookupSourceContext,
  candidate: TmdbIdentityDetails,
  /** The target is a verified yearly part of the candidate: its 「年番N」 is not part of the title. */
  annualPart = false,
): number {
  const groupByForm = new Map<string, Set<string>>();
  const collect = (
    titles: readonly (string | null)[],
    year: number | null,
    alsoAs: (title: string | null) => string | null = () => null,
  ) => {
    const catalogForms = new Set<string>();
    for (const title of titles) {
      const forms = collectNormalizedTitleCandidates(title, null, undefined, year);
      const also = alsoAs(title);
      if (also)
        for (const form of collectNormalizedTitleCandidates(also, null, undefined, year))
          forms.add(form);
      const group = new Set(forms);
      // An alias can repeat either the full title or its qualifier-stripped form.
      for (const form of forms) {
        catalogForms.add(form);
        for (const equivalent of groupByForm.get(form) ?? []) {
          group.add(equivalent);
        }
      }
      for (const form of group) groupByForm.set(form, group);
    }
    return catalogForms;
  };
  const targetTitles = [media.snapshot.title, media.snapshot.originalTitle, ...source.aliases];
  const targetForms = collect(
    annualPart
      ? targetTitles.map((t) => (t ? t.replace(ANNUAL_PART_SUFFIX, "").trim() || t : t))
      : targetTitles,
    source.year,
    (title) => titleWithoutPlacedSeasonSuffix(media, title, candidate),
  );
  const candidateForms = collect(
    [candidate.snapshot.title, candidate.snapshot.originalTitle, ...candidate.aliases],
    candidate.snapshot.year,
  );
  const matchedGroups = new Set<Set<string>>();
  for (const form of targetForms) {
    if (candidateForms.has(form)) matchedGroups.add(groupByForm.get(form)!);
  }
  return matchedGroups.size;
}

/**
 * Whether TMDB lists the air year and episode count of every one of `candidate`'s regular seasons.
 * A season with either missing (TMDB's parse leaves a missing count 0) could still be the entry's,
 * so such a rival can't be ruled out.
 */
function listsAllSeasonYearsAndCounts(candidate: TmdbIdentityDetails): boolean {
  const regular = candidate.snapshot.seasons.filter((s) => s.season > 0);
  return regular.length > 0 && regular.every((s) => s.airYear != null && s.episodeCount > 0);
}

/** Whether `candidate` lists a regular season with the air year and episode count of one of `seasons`. */
function listsSeasonOfYearAndCount(
  candidate: TmdbIdentityDetails,
  seasons: readonly { airYear?: number | null; episodeCount: number | null }[],
): boolean {
  return candidate.snapshot.seasons.some(
    (s) =>
      s.season > 0 &&
      s.airYear != null &&
      seasons.some((t) => t.airYear === s.airYear && t.episodeCount === s.episodeCount),
  );
}

/** Counts this close may be one season counted two ways: a special or a finale more or less. */
const NEAR_SEASON_EPISODES = 5;

/**
 * Whether no season of a same-title `rival` could be the yearly part `entry` (#667), once the part
 * fills its range on the parent: 「斗破苍穹 年番2」 (2023, 53 集) is neither the live-action tv:81500
 * (2018, 45 集) nor tv:241007 (2023, 34). Every regular season of the rival must be dated and
 * counted, and shorter than the entry by more than `NEAR_SEASON_EPISODES`, as must be all those
 * within a year of it together: TMDB may split the part in two. `over` tells whether a season has
 * ended; one within a year of the entry, or after it, that hasn't may still grow to its count.
 */
async function isTooShortForAnnualPart(
  rival: TmdbIdentityDetails,
  entry: { airYear: number; episodeCount: number },
  over: (season: number) => Promise<boolean>,
): Promise<boolean> {
  if (!listsAllSeasonYearsAndCounts(rival)) return false;
  const regular = rival.snapshot.seasons.filter((s) => s.season > 0);
  const short = (count: number) => count < entry.episodeCount - NEAR_SEASON_EPISODES;
  const near = regular.filter((s) => s.airYear! >= entry.airYear - 1);
  if (!regular.every((s) => short(s.episodeCount))) return false;
  if (!short(near.reduce((sum, s) => sum + s.episodeCount, 0))) return false;
  for (const s of near) if (!(await over(s.season))) return false;
  return true;
}

/**
 * Whether TMDB lists `rival` as a show nothing of which has aired: no year, and no regular season
 * but undated ones of a single placeholder episode at most. It has no later season to announce:
 * 「剑来 第三季」 is not the live-action tv:290684 (#666).
 */
function hasOnlyPlaceholderSeasons(rival: TmdbIdentityDetails): boolean {
  const regular = rival.snapshot.seasons.filter((s) => s.season > 0);
  return (
    rival.snapshot.year == null &&
    regular.length === 1 &&
    regular[0]!.season === 1 &&
    regular[0]!.airYear == null &&
    regular[0]!.episodeCount <= 1
  );
}

/** Two TMDB entries listing this many regular seasons of the same years and counts list one show (#447). */
const MIN_SAME_SEASON_TABLE_SEASONS = 3;

/** A matching season with fewer episodes than this is too common to corroborate identity. */
const MIN_IDENTITY_SEASON_EPISODES = 4;

/**
 * Whether a same-title `rival` is another show than the one holding a season too short to
 * corroborate identity (#585), entry `entry`, by the season its title names: 「维兰德 第二季」
 * (2010, 3 集) is tv:7263's S2, not the Swedish tv:31766, whose S2 is 2009's 13 episodes. Stricter
 * than `namedSeasonRulesOut`, as three episodes prove little: the rival lists every regular
 * season's year and count, none with the entry's count within a year of it, and its season of that
 * number differs in both. A year apart takes a count that no split or miscount explains; a rival
 * without that season is not ruled out.
 */
function shortNamedSeasonRulesOut(
  rival: TmdbIdentityDetails,
  entry: { airYear: number; episodeCount: number },
  named: number,
): boolean {
  if (!listsAllSeasonYearsAndCounts(rival)) return false;
  const regular = rival.snapshot.seasons.filter((s) => s.season > 0);
  const gap = (s: { airYear?: number | null }) => Math.abs(s.airYear! - entry.airYear);
  if (regular.some((s) => s.episodeCount === entry.episodeCount && gap(s) <= 1)) return false;
  const season = regular.find((s) => s.season === named);
  if (!season || gap(season) === 0 || season.episodeCount === entry.episodeCount) return false;
  return gap(season) >= 2 || season.episodeCount > 3 * entry.episodeCount;
}

/**
 * A TMDB name that only marks the entry as one to delete: 「重复」, 「Duplicate」, 「删除」. TMDB users
 * leave such entries behind when they add a show twice (tv:328951 「重复」 beside tv:323204
 * 《卧底厨神》, #414); they name no work of their own.
 */
const TMDB_PLACEHOLDER_NAME =
  /^(?:请|請|待)?(?:重复|重複|删除|刪除)(?:条目|條目)?$|^(?:please )?(?:duplicated?|dupe?|delete[d]?)(?: entry)?$/iu;

/** An episode name that is only its number: 「第3集」, 「第 3 话」, 「Episode 3」, 「3」. */
const GENERIC_EPISODE_NAME =
  /^(?:第\s*[\d一二三四五六七八九十百零〇]+\s*[集话話期回]|(?:episode|ep\.?)\s*\d+|\d+)$/iu;

/** NFKC first, so full-width 「第１集」/「Episode １」 count as numbered names too. */
function isGenericEpisodeName(title: string): boolean {
  return GENERIC_EPISODE_NAME.test(title.normalize("NFKC").trim());
}

function hasTmdbPlaceholderName(candidate: TmdbIdentityDetails): boolean {
  return [candidate.snapshot.title, candidate.snapshot.originalTitle].some((title) => {
    const bare = title
      ?.trim()
      .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "")
      .replace(/\s+/gu, " ");
    return !!bare && TMDB_PLACEHOLDER_NAME.test(bare);
  });
}

/** Whether `rival` lists an IMDb or TVDB ID that `candidate` doesn't: an entry of its own. */
function hasOwnExternalIds(rival: TmdbIdentityDetails, candidate: TmdbIdentityDetails): boolean {
  return (["imdb", "tvdb"] as const).some(
    (ns) => !!rival.externalIds[ns] && rival.externalIds[ns] !== candidate.externalIds[ns],
  );
}

/**
 * A season marker ending a title in any script: 「第二季」, 「Season 2」, 「2nd season」, the Russian
 * 「2 сезон」 / 「сезон 2」 (#474).
 */
const ANY_SCRIPT_SEASON_SUFFIX =
  /[\s\p{P}]*(?:第\s*[0-9一二三四五六七八九十]{1,3}\s*季|season\s*\d{1,2}|\d{1,2}(?:st|nd|rd|th)?\s+season|\d{1,2}\s*сезон|сезон\s*\d{1,2})$/iu;

/** Punctuation that sets a subtitle apart from its title: 「切尔诺贝利·禁区-无人原样而归」. */
const SUBTITLE_SEPARATOR = /[\p{P}\p{S}]/gu;

/**
 * Whether the entry and `candidate` name one work by titles that differ only as one series' titles
 * do (#474): the original titles are the same without their season markers, case and punctuation
 * aside (「чернобыль зона отчуждения 2 сезон」 and 「Чернобыль. Зона отчуждения」), or one title is
 * another and a subtitle set apart by punctuation (「切尔诺贝利·禁区-无人原样而归」 is 「切尔诺贝利：禁区」
 * and 「无人原样而归」). A bare number, 「S2」 or roman numeral that is the placed `season` (from 2 on)
 * is a season marker too, at the end of the entry's title or before its subtitle (#482):
 * 「玉琳成长日记3」 placed on S3 is 「玉琳成长日记」, and 「来吧！营业中2：星之沙龙」 placed on S2 is
 * 「来吧！营业中」 and 「星之沙龙」. Any other number stays: 「银翼杀手2049」 is a title. Never enough by
 * itself: the caller wants the season placed on the parent's confirmed series, with the entry's
 * year and count.
 */
function hasNearTitle(
  media: ExplorationTargetMedia,
  source: TmdbLookupSourceContext,
  candidate: TmdbIdentityDetails,
  season: number | null = null,
): boolean {
  const key = (title: string) => normalizeTitleForComparison(title);
  const withoutSeasonNumber = (title: string) => {
    if (season === null || season < 2) return title;
    const suffix = titleSeasonSuffix(title);
    return suffix && !suffix.explicit && suffix.season === season && key(suffix.base).length >= 2
      ? suffix.base
      : title;
  };
  const strip = (title: string | null | undefined) =>
    title ? title.trim().replace(ANY_SCRIPT_SEASON_SUFFIX, "").trim() : "";
  const bareOwn = (title: string | null | undefined) => withoutSeasonNumber(strip(title));
  const ownOriginal = key(bareOwn(media.snapshot.originalTitle));
  if (ownOriginal.length >= 2 && ownOriginal === key(strip(candidate.snapshot.originalTitle)))
    return true;
  const own = [media.snapshot.title, media.snapshot.originalTitle, ...source.aliases].map(strip);
  const theirs = [
    candidate.snapshot.title,
    candidate.snapshot.originalTitle,
    ...candidate.aliases,
  ].map(strip);
  // Only the entry's own titles lose a bare season number: it is the season placed.
  const sameWithoutNumber = (a: string, b: string) => {
    const bareKey = key(withoutSeasonNumber(a));
    return bareKey !== key(a) && bareKey.length >= 2 && bareKey === key(b);
  };
  const withSubtitle = (long: string, short: string, ownLong: boolean) => {
    const shortKey = key(short);
    if (shortKey.length < 4) return false;
    for (const { index } of long.matchAll(SUBTITLE_SEPARATOR)) {
      const head = long.slice(0, index);
      if (key(head) !== shortKey && !(ownLong && key(withoutSeasonNumber(head)) === shortKey))
        continue;
      // A year or number after it is no subtitle: 「某剧 (2019)」 is that year's 「某剧」.
      const subtitle = key(long.slice(index + 1));
      return subtitle.length >= 2 && !/^\d+$/u.test(subtitle);
    }
    return false;
  };
  return own.some((a) =>
    theirs.some(
      (b) => sameWithoutNumber(a, b) || withSubtitle(a, b, true) || withSubtitle(b, a, false),
    ),
  );
}

/**
 * Whether `candidate`'s season `season` is the entry's by air year and episode count, as the
 * placement rules count them: the same count, the entry's episodes in parts, or one trailing extra
 * episode (「玉琳成长日记3」, 50 集 in 2006, is tv:52723's S3 of 51, #482), or the season the title
 * names a year off at its exact count (`named_season_adjacent_year`, #497).
 */
function placedSeasonOfYearAndCount(
  media: ExplorationTargetMedia,
  candidate: TmdbIdentityDetails,
  season: number | null,
): boolean {
  const own = media.snapshot.seasons.filter((s) => s.season > 0);
  if (season === null || own.length !== 1) return false;
  const entry = own[0]!;
  const placed = candidate.snapshot.seasons.find((s) => s.season === season && s.season > 0);
  if (!placed || placed.airYear == null) return false;
  if (placed.episodeCount < MIN_IDENTITY_SEASON_EPISODES) return false;
  // A year off only for the season the title names at its exact count, no other season in the way
  // (「海底小纵队 第三季」, 2014, 20 集 → tv:37472 S3, 2013, 20, #497): the placement rule decides.
  if (placed.airYear !== entry.airYear)
    return (
      placeCatalogEntrySeason(
        {
          baseline: media.baseline,
          seasons: media.snapshot.seasons,
          title: media.snapshot.title,
          originalTitle: media.snapshot.originalTitle,
        },
        { baseline: "tmdb", seasons: candidate.snapshot.seasons, confirmedSeries: true },
      )?.rule === "named_season_adjacent_year" && placed.episodeCount === entry.episodeCount
    );
  return (
    placed.episodeCount === entry.episodeCount ||
    isSplitEpisodeCount(entry.episodeCount, placed.episodeCount) ||
    isTrailingExtraEpisodeCount(entry.episodeCount, placed.episodeCount)
  );
}

/**
 * Whether the entry's title or original title is TMDB's own name for the season it was submitted as
 * (`isTitlePlacedSeasonName`, #527): Douban's 「奇妙萌可之奇迹公主」 is tv:136915 「奇妙萌可」's S7 of
 * that name. So is the series' title with the number and subtitle that name carries, on a season of
 * exactly the entry's year and count (`isTitleNumberedSeasonName`, #583): 「晚酌的流派5：秋・冬篇」
 * is tv:202396's S7 「第 5 季 秋冬篇」. Like a near title, never enough by itself.
 */
function isNamedAsPlacedSeason(
  media: ExplorationTargetMedia,
  candidate: TmdbIdentityDetails,
  season: number | null,
): boolean {
  if (season === null || !candidate.seasonNames) return false;
  const names = {
    names: candidate.seasonNames,
    seriesTitles: [candidate.snapshot.title, candidate.snapshot.originalTitle],
  };
  const own = media.snapshot.seasons.filter((s) => s.season > 0);
  const placed = candidate.snapshot.seasons.find((s) => s.season === season);
  const exact =
    own.length === 1 &&
    placed?.airYear != null &&
    placed.airYear === own[0]!.airYear &&
    placed.episodeCount === own[0]!.episodeCount;
  return [media.snapshot.title, media.snapshot.originalTitle].some(
    (title) =>
      isTitlePlacedSeasonName(title, season, names) ||
      (exact && isTitleNumberedSeasonName(title, season, names)),
  );
}

function evaluateTmdbIdentityMatch(
  media: ExplorationTargetMedia,
  source: TmdbLookupSourceContext,
  finds: TmdbFindResults,
  candidate: TmdbIdentityDetails,
  /**
   * The agent named which season of the candidate this per-season entry is, and the placement
   * rules reach the same season: TMDB may list its episodes in parts (12 期 as 23 上/下, #225).
   */
  placedSeason = false,
  /**
   * The entry is an episode range of one candidate season whose first episode aired in the entry's
   * year (a 年番, #241), or an arc's part its placement dated so (#629): that year check replaces the whole-show one, which a later 年番 fails.
   */
  rangeVerified = false,
  /**
   * The placed season is on a series another media holds confirmed: the parent's link lets a near
   * title (`hasNearTitle`) through to the other evidence (#474).
   */
  parentSeries = false,
  /**
   * The season the entry was submitted as: its year and count, with the placement rules' counts,
   * and a bare number naming it in the title count for a near title (#482).
   */
  season: number | null = null,
  /**
   * The placed season is one TMDB doesn't date yet, for an unreleased entry (#576) or one of
   * exactly its count that a bare number names (#590): a year gap to the seasons it does date
   * passes when another title or name matches too.
   */
  undatedSeason = false,
  /**
   * The parent holds every earlier season of the entry's own numbering (`continuesHeldSeasons`,
   * #666): with the undated season, that stands in for another title or name.
   */
  continuesHeld = false,
): TmdbIdentityMatch {
  if (candidate.type !== media.type) return { reason: "type_mismatch" };

  let sharedId: TmdbIdentityId | undefined;
  for (const ns of IDENTITY_NAMESPACES) {
    const expected = source.externalIds[ns];
    const actual = comparableExternalId(ns, candidate.externalIds[ns], media.type);
    const found = finds[ns];
    if (expected && actual && expected !== actual) return { reason: "external_id_conflict" };
    if (
      found?.count &&
      !found.hits.some((ref) => `${ref.type}:${ref.id}` === candidate.externalIds.tmdb)
    ) {
      return { reason: "external_id_conflict" };
    }
    if (expected && expected === actual && (found?.count ?? 0) <= 1) sharedId ??= ns;
  }
  if (sharedId) return { matchedBy: sharedId };

  const titleCount = countMatchedIndependentTitles(media, source, candidate, rangeVerified);
  const { year, seasons } = candidate.snapshot;
  const sameSeason =
    media.type === "tv" &&
    seasons.some(
      (s) =>
        s.season > 0 &&
        s.airYear != null &&
        s.episodeCount >= MIN_IDENTITY_SEASON_EPISODES &&
        source.seasons.some(
          (target) => target.airYear === s.airYear && target.episodeCount === s.episodeCount,
        ),
    );
  // A season placed on the parent's confirmed series, of the entry's own year and count (#474), or
  // the submitted season of its year with its count as placement counts it (#482), lets a near
  // title, or the submitted season's own TMDB name (#527), through to the other evidence; anything
  // else whose titles differ is another work.
  if (
    titleCount === 0 &&
    !(
      placedSeason &&
      parentSeries &&
      (((sameSeason || placedSeasonOfYearAndCount(media, candidate, season)) &&
        hasNearTitle(media, source, candidate, season)) ||
        (placedSeasonOfYearAndCount(media, candidate, season) &&
          isNamedAsPlacedSeason(media, candidate, season)))
    )
  )
    return { reason: "title_mismatch" };
  const targetYears = [source.year, ...source.seasons.map((s) => s.airYear)].filter(
    (y) => y != null,
  );
  const candidateYears = [year, ...seasons.map((s) => s.airYear)].filter((y) => y != null);
  const sharesPeople =
    intersectNormalizedNames(source.directors, candidate.directorsAndCreators) > 0 ||
    intersectNormalizedNames(source.cast, candidate.cast) >= 2;
  if (
    !rangeVerified &&
    targetYears.length &&
    candidateYears.length &&
    !targetYears.some((y) => candidateYears.some((cy) => Math.abs(y - cy) <= 1)) &&
    // One title is not enough without the year: a remake could share it. Nor is a studio.
    !(
      undatedSeason &&
      placedSeason &&
      parentSeries &&
      titleCount > 0 &&
      (titleCount >= 2 || sharesPeople || continuesHeld)
    )
  ) {
    return { reason: "year_mismatch" };
  }

  if (
    titleCount >= 2 ||
    sameSeason ||
    placedSeason ||
    sharesPeople ||
    intersectNormalizedNames(source.studios, candidate.productionCompanies) > 0
  ) {
    return { matchedBy: "title" };
  }
  return { reason: "insufficient_identity_evidence" };
}

function buildTmdbSearchQueries(
  media: ExplorationTargetMedia,
  source: TmdbLookupSourceContext,
): string[] {
  const year = media.snapshot.year ?? source.year;
  const raw = [
    media.snapshot.title,
    stripTrailingQualifiers(media.snapshot.title, year),
    media.snapshot.originalTitle,
    media.snapshot.originalTitle
      ? stripTrailingQualifiers(media.snapshot.originalTitle, year)
      : null,
    ...source.aliases.flatMap((a) => [a, stripTrailingQualifiers(a, year)]),
  ];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const item of raw) {
    if (!item) continue;
    const trimmed = item.trim();
    if (trimmed.length < 2) continue;
    const key = normalizeTitleForComparison(trimmed) || trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(trimmed);
    if (queries.length >= 6) break;
  }
  return queries;
}

/** A later part of a TMDB-named arc on the series' holder, or why it goes nowhere (#629). */
interface ArcPartPlacement {
  result: NonNullable<ReturnType<typeof placeNamedArcPart>>;
  seriesTitle: string;
}

type TmdbExplorationStepResult = PlatformExplorationOutcome & { mergedIntoMediaId?: string };
type ExternalIdClaim = Pick<
  Selectable<Database["associations"]>,
  "native_id" | "status" | "needs_review"
>;

function isConfirmedId(row: ExternalIdClaim) {
  return row.status === "confirmed" && !row.needs_review;
}

function existingTmdbOutcome(row: ExternalIdClaim): TmdbExplorationStepResult {
  return isConfirmedId(row)
    ? { namespace: "tmdb", status: "submitted", nativeId: row.native_id, directWrite: true }
    : { namespace: "tmdb", status: "not_found", reason: "external_id_conflict" };
}

async function redirectedTmdbOutcome(db: Db, mediaId: string): Promise<TmdbExplorationStepResult> {
  const targetTmdb = await db
    .selectFrom("associations")
    .where("is_external_id", "=", true)
    .select(["native_id", "status", "needs_review"])
    .where("media_id", "=", mediaId)
    .where("namespace", "=", "tmdb")
    .where("status", "!=", "delisted")
    .executeTakeFirst();
  if (targetTmdb) return { ...existingTmdbOutcome(targetTmdb), mergedIntoMediaId: mediaId };
  return {
    namespace: "tmdb",
    mergedIntoMediaId: mediaId,
    status: "transient_error",
    reason: "merged_target_missing_tmdb",
  };
}

async function writeTmdbExternalIdsInTx(
  ctx: ExplorationExecutionContext,
  entry: TmdbIdentityDetails,
  source: TmdbLookupSourceContext,
  basis: TmdbIdentityId | "title",
  budget?: SessionBudget,
  /** The entry's verified episode range in one season of `entry` (#241). */
  entryRange: { season: number; firstEpisode: number } | null = null,
): Promise<TmdbExplorationStepResult> {
  const namespace = "tmdb";
  const sourceIds = source.externalIds;
  const catalogEntryPlacement = entryRange ? { mediaId: ctx.media.id, ...entryRange } : null;
  // Where the explored Douban entry premiered on the series, for its merge into a holder of the
  // series or its own placement on it (ADR 0009). A verified 年番 range decides on its own.
  const doubanSources = source.catalogSources.filter((c) => c.namespace === "douban");
  let seriesSeasons = tmdbSeasonStructure(entry);
  if (
    !entryRange &&
    entry.type === "tv" &&
    ctx.media.baseline === "douban" &&
    doubanSources.length === 1 &&
    (!budget || !budget.expired())
  )
    seriesSeasons =
      (await withCatalogEntryPremieres(
        seriesSeasons,
        [{ mediaId: ctx.media.id, doubanId: doubanSources[0]!.id }],
        { tmdb: ctx.tmdbGateway, outbound: ctx.outbound, signal: budget?.signal, db: ctx.db },
      )) ?? seriesSeasons;
  const submitted = {
    namespace,
    status: "submitted",
    nativeId: entry.externalIds.tmdb,
    directWrite: true,
  } as const;
  // Check IMDb ownership before any TMDB or secondary ID insert.
  const namespaces = ["imdb", "tmdb", "tvdb", "trakt"] as const;
  const refs = namespaces.flatMap((ns) => {
    const nativeId = entry.externalIds[ns];
    return nativeId ? [{ ns, nativeId }] : [];
  });

  const write = async (trx: Transaction<Database>): Promise<TmdbExplorationStepResult> => {
    const mediaId = ctx.media.id;
    const authorities = trx
      .selectFrom("associations")
      .where("is_external_id", "=", true)
      .where("namespace", "in", namespaces)
      .select(["id", "namespace", "media_id", "native_id", "locked", "status", "needs_review"])
      .$narrowType<{ namespace: (typeof namespaces)[number] }>();
    const claims = authorities.where((eb) =>
      eb.or(
        refs.map(({ ns, nativeId }) =>
          eb.and([eb("namespace", "=", ns), eb("native_id", "=", nativeId)]),
        ),
      ),
    );
    const owners = new Set([mediaId, ...(await claims.execute()).map((row) => row.media_id)]);
    for (const id of owners) {
      const canonical = await resolveCanonicalMediaIdInTx(trx, id);
      if (canonical) owners.add(canonical);
    }
    // Lock in the duplicate merger's order, then recheck ownership before any writes. The merge
    // locks come before the namespace locks, as on approval (see ADVISORY_LOCK_CLASSES); a claim
    // made before the namespace lock fails the recheck below as stale_merge_evidence (#251).
    const ownerIds = [...owners].sort();
    for (const id of ownerIds)
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, id);
    for (const { ns, nativeId } of refs) {
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_NAMESPACE, `${mediaId}:${ns}`);
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.EXTERNAL_ID_KEY, `${ns}:${nativeId}`);
    }
    await trx
      .selectFrom("media")
      .select("id")
      .where("id", "in", ownerIds)
      .orderBy("id")
      .forUpdate()
      .execute();
    if (budget?.expired()) throw new Error(BUDGET_EXCEEDED);
    const canonical = await resolveCanonicalMediaIdInTx(trx, mediaId);
    if (!canonical) return { namespace, status: "transient_error", reason: "media_not_found" };
    if (canonical !== mediaId) return redirectedTmdbOutcome(trx, canonical);

    const liveIds = await authorities
      .where("media_id", "in", ownerIds)
      .orderBy("id")
      .forUpdate()
      .execute();
    const originalId = basis !== "title" && source.storedIds.get(basis);
    if (
      originalId &&
      !liveIds.some(
        (row) =>
          row.media_id === mediaId &&
          row.namespace === basis &&
          row.native_id === originalId &&
          isConfirmedId(row),
      )
    ) {
      return { namespace, status: "transient_error", reason: "stale_merge_evidence" };
    }
    const ownTmdb = liveIds.find((row) => row.media_id === mediaId && row.namespace === "tmdb");
    // A concurrent TMDB claim wins; none of the discarded candidate's IDs follow it.
    if (ownTmdb && ownTmdb.native_id !== submitted.nativeId) return existingTmdbOutcome(ownTmdb);
    const conflictingId = (id: string) =>
      liveIds.find((row) => {
        const ns = row.namespace;
        const expected = entry.externalIds[ns] ?? (ns === "tmdb" ? null : sourceIds[ns]);
        return (
          row.media_id === id &&
          expected &&
          comparableExternalId(ns, row.native_id, entry.type) !==
            comparableExternalId(ns, expected, entry.type)
        );
      });
    if (conflictingId(mediaId))
      return { namespace, status: "not_found", reason: "external_id_conflict" };

    const recordConflict = (
      ns: (typeof namespaces)[number],
      nativeId: string,
      otherMediaId: string,
      blockReason: string,
    ) =>
      recordExplorationConflict(
        trx,
        { mediaId, other: otherMediaId, namespace: ns, nativeId, catalogEntryPlacement },
        {
          basis,
          sourceIds,
          title: ctx.media.snapshot.title,
          blockReason,
          now: ctx.now,
          jobId: ctx.jobId,
        },
      );
    for (const row of await claims.execute()) {
      if (!isConfirmedId(row)) {
        return { namespace, status: "not_found", reason: "external_id_conflict" };
      }
      const holder = await resolveCanonicalMediaIdInTx(trx, row.media_id);
      if (!holder || !owners.has(holder) || !owners.has(row.media_id)) {
        return { namespace, status: "transient_error", reason: "stale_merge_evidence" };
      }
      const conflict = conflictingId(holder) ?? conflictingId(row.media_id);
      if (conflict) {
        const reason = conflict.locked ? "locked_external_id_conflict" : "conflicting_external_id";
        await recordConflict(
          row.namespace,
          row.native_id,
          holder,
          `${reason}:${conflict.namespace}`,
        );
        return {
          namespace,
          status: "not_found",
          reason: row.namespace === "tmdb" ? "tmdb_id_on_other_media" : "external_id_conflict",
        };
      }
    }

    for (const { ns, nativeId } of refs) {
      // A preceding merge can transfer more than the ID that identified the duplicate.
      const held = await authorities
        .where("namespace", "=", ns)
        .where((eb) => eb.or([eb("media_id", "=", mediaId), eb("native_id", "=", nativeId)]))
        .execute();
      if (held.some((row) => row.media_id === mediaId)) continue;
      const other = held.find((row) => row.native_id === nativeId);
      if (other) {
        const canonicalOtherId = await resolveCanonicalMediaIdInTx(trx, other.media_id);
        if (!canonicalOtherId || !owners.has(canonicalOtherId) || !owners.has(other.media_id)) {
          throw new Error("stale_merge_evidence");
        }
        if (canonicalOtherId === mediaId) {
          await trx
            .updateTable("associations")
            .where("is_external_id", "=", true)
            .set({ media_id: mediaId, source: "agent", updated_at: ctx.now })
            .where("id", "=", other.id)
            .execute();
          continue;
        }

        const mergeAttempt = await verifyAndAutoMergeDuplicateMediaInTx(trx, {
          mediaIdA: mediaId,
          mediaIdB: canonicalOtherId,
          actorUserId: EXPLORATION_AGENT_USER_ID,
          reason: `exploration_external_id_match:${ns}:${nativeId}`,
          // The lookup verified this entry for the explored media. The holder needs independent titles.
          extraTitlesByMediaId: new Map([
            [mediaId, [entry.snapshot.title, entry.snapshot.originalTitle, ...entry.aliases]],
          ]),
          acquireMergeLocks: false,
          catalogEntryPlacement,
          // A holder of this series' TMDB ID places the entry on the series' seasons (#262).
          targetTmdbSeasons: seriesSeasons,
          // The series' own ID the holder has: an IMDb/TVDB match is strong identity (#511).
          matchedExternalId: { namespace: ns, nativeId },
          now: ctx.now,
        });

        if (mergeAttempt.merged) {
          if (mergeAttempt.targetMediaId !== mediaId) {
            return redirectedTmdbOutcome(trx, mergeAttempt.targetMediaId);
          }
          // `other` merged into `mediaId`; confirm whether `(ns, nativeId)` is now held by `mediaId`
          const nowHeld = await trx
            .selectFrom("associations")
            .where("is_external_id", "=", true)
            .select("id")
            .where("media_id", "=", mediaId)
            .where("namespace", "=", ns)
            .executeTakeFirst();
          if (nowHeld) {
            continue;
          }
        } else {
          await recordConflict(ns, nativeId, canonicalOtherId, mergeAttempt.blockReason);
          if (ns === "tmdb" || ns === "imdb") {
            return {
              namespace,
              status: "not_found",
              reason: ns === "tmdb" ? "tmdb_id_on_other_media" : "external_id_conflict",
            };
          }
          continue;
        }
      }
      if (ns === "imdb") continue;
      await trx
        .insertInto("associations")
        .values({
          media_id: mediaId,
          namespace: ns,
          native_id: nativeId,
          status: "confirmed",
          is_external_id: true,
          source: "agent",
        })
        .execute();
    }
    // Nobody held the series' ID, so this media is the series now: its 年番 segments go where the
    // verified range puts them, as a merge would have put them (#241). A later season's entry
    // (「干杯酒吧 第九季」) goes to the season its title, TMDB season name, or year and count name,
    // or it would stay the series' season 1 and block the real one from merging in (#386).
    if (entryRange) {
      await placeCatalogEntryOnOwnTmdbSeriesInTx(trx, {
        mediaId,
        season: entryRange.season,
        firstEpisode: entryRange.firstEpisode,
        tmdbSeasons: entry.snapshot.seasons,
        actorUserId: EXPLORATION_AGENT_USER_ID,
        now: ctx.now,
      });
    } else if (entry.type === "tv") {
      await placeLaterSeasonCatalogEntryOnOwnTmdbSeriesInTx(trx, {
        mediaId,
        tmdb: seriesSeasons,
        actorUserId: EXPLORATION_AGENT_USER_ID,
        now: ctx.now,
      });
    }
    await fulfillCoveredCatalogDemandsInTx(trx, { mediaId, now: ctx.now });
    return submitted;
  };
  return ctx.db.connection().execute(
    (db) =>
      db.transaction().execute(async (trx) => {
        if (budget) {
          const remaining = Math.ceil(budget.remainingMs());
          if (remaining <= 0) throw new Error(BUDGET_EXCEEDED);
          await sql`select set_config('transaction_timeout', ${String(remaining)}, true)`.execute(
            trx,
          );
        }
        const result = await write(trx);
        // Redirects and conflict alerts can also wait for merge locks before returning.
        if (budget?.expired()) throw new Error(BUDGET_EXCEEDED);
        return result;
      }),
    { signal: budget?.signal },
  );
}

async function withinTmdbBudget<T>(budget: SessionBudget, read: () => Promise<T>): Promise<T> {
  if (budget.expired()) throw new Error(BUDGET_EXCEEDED);
  const result = await raceWithAbortSignal(read(), budget.signal, BUDGET_EXCEEDED);
  if (budget.expired()) throw new Error(BUDGET_EXCEEDED);
  return result;
}

function createTmdbLookup(
  ctx: ExplorationExecutionContext,
  source: TmdbLookupSourceContext,
  finds: TmdbFindResults,
  taskBudget: SessionBudget,
) {
  // Undefined is a known hit still to inspect; null is a fetched 404.
  const candidates = new Map<string, TmdbIdentityDetails | null | undefined>();
  let truncated = false;
  const remember = (nativeId: string) => {
    if (!candidates.has(nativeId) && parseTmdbNativeId(nativeId)?.type === ctx.media.type) {
      candidates.set(nativeId, undefined);
    }
  };
  for (const { hits } of Object.values(finds)) {
    for (const hit of hits) remember(`${hit.type}:${hit.id}`);
  }
  const gateway = ctx.tmdbGateway;
  const tmdb = {
    ...gateway,
    async search(query, options) {
      const hits = await withinTmdbBudget(taskBudget, () =>
        gateway.search(query, {
          ...options,
          signal: options?.signal ?? taskBudget.signal,
          onTruncated: () => {
            if (!options?.type || options.type === ctx.media.type) truncated = true;
          },
        }),
      );
      for (const hit of hits) remember(hit.nativeId);
      return hits;
    },
    async fetchIdentityDetails(type, id, signal = taskBudget.signal) {
      const key = `${type}:${id}`;
      const cached = candidates.get(key);
      if (cached !== undefined) return cached;
      if (!parseTmdbNativeId(key)) return null;
      remember(key);
      let detail = gateway.fetchIdentityDetails
        ? await withinTmdbBudget(taskBudget, () => gateway.fetchIdentityDetails!(type, id, signal))
        : null;
      if (!detail) {
        const basic = await withinTmdbBudget(taskBudget, () =>
          gateway.fetchMediaSnapshotAndExternalIds(type, id, {
            signal,
            throwOnTraktConflict: true,
          }),
        );
        detail = basic && {
          ...basic,
          aliases: [],
          directorsAndCreators: [],
          productionCompanies: [],
          cast: [],
        };
      }
      if (detail && (detail.type !== type || detail.externalIds.tmdb !== key)) {
        throw new Error("tmdb_response_id_mismatch");
      }
      candidates.set(key, detail);
      return detail;
    },
  } satisfies TmdbGateway;

  const entrySide = {
    baseline: ctx.media.baseline,
    seasons: ctx.media.snapshot.seasons,
    title: ctx.media.snapshot.title,
    originalTitle: ctx.media.snapshot.originalTitle,
  };
  const entryCounted = ctx.media.snapshot.seasons.some((s) => s.season > 0 && s.episodeCount > 0);
  /**
   * The season of `candidate` the merge would place this per-season entry on, if any (#225).
   * `confirmedSeries`: another media already holds `candidate`'s TMDB ID, confirmed, so an entry
   * of unknown episode count may place by the season its title names (#394). The TMDB season
   * named as the entry comes first, as in the merge (`placeCatalogEntrySeasonWithTmdb`, #347):
   * 「晚酌的流派5：秋・冬篇」 (2026, 10) is tv:202396's S7 「第 5 季 秋冬篇」, though S6 「第 5 季 夏篇」
   * shares its year and count (#435).
   */
  const placeEntrySeason = (candidate: TmdbIdentityDetails, confirmedSeries = false) => {
    const names = candidate.seasonNames
      ? {
          names: candidate.seasonNames,
          seriesTitles: [candidate.snapshot.title, candidate.snapshot.originalTitle],
        }
      : null;
    const byName = names
      ? tmdbSeasonNamePlacement(entrySide, candidate.snapshot.seasons, names, true)
      : null;
    const placed =
      byName ??
      placeCatalogEntrySeason(entrySide, {
        baseline: "tmdb",
        seasons: candidate.snapshot.seasons,
        title: candidate.snapshot.title,
        confirmedSeries,
      });
    if (placed || !confirmedSeries) return placed;
    // 「第四季」 is TMDB's S3 「Part 4」 where TMDB has no season 4 (#596).
    const part = namedPartSeason(entrySide, candidate.snapshot.seasons, names);
    return part === null ? null : { season: part, rule: "same_year_and_count" as const };
  };
  /**
   * Where this per-season Douban entry's premiere places it on `candidate` (ADR 0009, #463): the
   * season whose first episode aired on the entry's premiere date, as the merge into the series'
   * holder will place it (`placeCatalogEntryByPremiere`), a refusal included. 「笑有新生2026」 (0 集,
   * from 2026-11-07) is tv:306845's S2 「2026」, whose E1 aired that day; 「创造营2020」 (10 期, from
   * 2020-05-02) is tv:102964's S3, 19 上/下 parts from that day. Like the merge, only on a series
   * another media holds confirmed (`confirmedSeries`): a premiere says which season, never whether
   * it is this show. Null when the entry has no full premiere date, nothing matches an episode 1, or
   * TMDB can't be read; the other rules then decide.
   */
  const premierePlacements = new Map<string, Promise<PremierePlacementResult>>();
  const premieres = new Map<string, ReturnType<typeof findCatalogEntryPremiere>>();
  /** The episode of `candidate` that aired on this Douban entry's premiere date, looked up once. */
  const locatePremiere = (candidate: TmdbIdentityDetails, signal: AbortSignal) => {
    const key = candidate.externalIds.tmdb ?? "";
    const parsed = parseTmdbNativeId(key);
    const doubanSources = source.catalogSources.filter((c) => c.namespace === "douban");
    const dates = source.premiereDates ?? [];
    if (parsed?.type !== "tv" || doubanSources.length !== 1 || dates.length === 0) return null;
    const cached = premieres.get(key);
    if (cached) return cached;
    const located = withinTmdbBudget(taskBudget, async () => {
      const episodes = await fetchSeriesEpisodeAirDates(
        gateway,
        parsed.id,
        candidate.snapshot.seasons.map((s) => s.season),
        signal,
      );
      return episodes
        ? findCatalogEntryPremiere(
            {
              doubanId: doubanSources[0]!.id,
              dates,
              titles: [ctx.media.snapshot.title, ctx.media.snapshot.originalTitle],
            },
            { tvId: parsed.id, episodes, seasons: candidate.snapshot.seasons },
            { tmdb: gateway, outbound: ctx.outbound, signal, db: ctx.db },
          )
        : null;
    });
    premieres.set(key, located);
    return located;
  };
  const placeEntryByPremiere = (
    candidate: TmdbIdentityDetails,
    confirmedSeries: boolean,
    signal: AbortSignal,
  ): Promise<PremierePlacementResult> => {
    const key = candidate.externalIds.tmdb ?? "";
    const parsed = parseTmdbNativeId(key);
    const doubanSources = source.catalogSources.filter((c) => c.namespace === "douban");
    const dates = source.premiereDates ?? [];
    if (
      !confirmedSeries ||
      ctx.media.type !== "tv" ||
      ctx.media.baseline !== "douban" ||
      parsed?.type !== "tv" ||
      doubanSources.length !== 1 ||
      dates.length === 0
    )
      return Promise.resolve(null);
    const cached = premierePlacements.get(key);
    if (cached) return cached;
    const placed = (async (): Promise<PremierePlacementResult> => {
      try {
        const premiere = await locatePremiere(candidate, signal);
        if (!premiere) return null;
        return placeCatalogEntryByPremiere(
          {
            baseline: ctx.media.baseline,
            seasons: ctx.media.snapshot.seasons,
            title: ctx.media.snapshot.title,
            originalTitle: ctx.media.snapshot.originalTitle,
          },
          candidate.snapshot.seasons,
          premiere,
          candidate.seasonNames
            ? {
                names: candidate.seasonNames,
                seriesTitles: [candidate.snapshot.title, candidate.snapshot.originalTitle],
              }
            : null,
        );
      } catch (error) {
        if (error instanceof Error && error.message === BUDGET_EXCEEDED) throw error;
        // TMDB unread: the other rules decide, as in the merge.
        return null;
      }
    })();
    premierePlacements.set(key, placed);
    return placed;
  };
  /**
   * Whether the placement on `candidate` is episode-count evidence of identity: the same count, or
   * the entry's episodes in parts. A season still airing (`airing_same_year`) matches any count
   * below the entry's, even an empty season, so it proves nothing about identity. Like a matching
   * season without a placement, a count below four is too small to prove anything either.
   */
  const countPlacesEntry = (candidate: TmdbIdentityDetails) => {
    const placement = placeEntrySeason(candidate);
    if (placement?.rule !== "same_year_and_count" && placement?.rule !== "split_episodes")
      return false;
    const placed = candidate.snapshot.seasons.find((s) => s.season === placement.season);
    return (placed?.episodeCount ?? 0) >= MIN_IDENTITY_SEASON_EPISODES;
  };
  /**
   * Checks that this per-season entry is episodes `firstEpisode`… of `season` of `candidate`, a
   * 年番 TMDB numbers on in one season (牧神记 年番2 → S1 E53, #241): the entry is one Douban/Bangumi
   * season, the season is a regular one that lists that episode, and the episode first aired in
   * the entry's year. Returns why not, or null.
   */
  const checkEntryRange = async (
    candidate: TmdbIdentityDetails,
    season: number,
    firstEpisode: number,
    signal: AbortSignal,
  ): Promise<string | null> => {
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    const entry = own.length === 1 && own[0]!.season === 1 ? own[0]! : null;
    if (
      (ctx.media.baseline !== "douban" && ctx.media.baseline !== "bangumi") ||
      !entry ||
      entry.airYear == null
    )
      return "The target is not one season of a Douban/Bangumi entry with a known air year.";
    if (season < 1 || !candidate.snapshot.seasons.some((s) => s.season === season))
      return "That season is not a regular season of the submitted series.";
    const parsed = parseTmdbNativeId(candidate.externalIds.tmdb ?? "");
    const episodes = parsed
      ? await withinTmdbBudget(taskBudget, () =>
          gateway.fetchSeasonEpisodes(parsed.id, season, signal),
        )
      : null;
    const first = episodes?.find((e) => e.episode === firstEpisode);
    if (!first?.airDate)
      return "TMDB lists no air date for that episode, so its year cannot be checked.";
    if (Number(first.airDate.slice(0, 4)) !== entry.airYear)
      return `Episode ${firstEpisode} first aired ${first.airDate}, not in the target's year ${entry.airYear}.`;
    return null;
  };
  /**
   * Whether `rival` could hold this entry as a yearly part as well: one of its regular seasons
   * lists an episode after its first that first aired in the entry's year. A rival with that much
   * range evidence is judged as the submission was, so a parent title without 「年番N」 or an earlier
   * start year does not rule it out (#241). With `firstEpisode`, the episode a verified 年番 starts
   * at (`isAnnualPartOfConfirmedParent`), only a season that lists that one, dated in the entry's
   * year or not at all: 「遮天」 tv:278875 (2025, 60 集) has no E105 for 年番3 (#638).
   */
  const couldHoldEntryRange = async (
    rival: TmdbIdentityDetails,
    signal: AbortSignal,
    firstEpisode: number | null = null,
  ): Promise<boolean> => {
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    const entryYear = own.length === 1 ? own[0]!.airYear : null;
    const parsed = parseTmdbNativeId(rival.externalIds.tmdb ?? "");
    if (entryYear == null || !parsed) return false;
    for (const season of rival.snapshot.seasons) {
      if (season.season < 1 || (season.airYear != null && season.airYear > entryYear)) continue;
      const episodes = await withinTmdbBudget(taskBudget, () =>
        gateway.fetchSeasonEpisodes(parsed.id, season.season, signal),
      );
      // Unknown episodes can't rule the rival out.
      if (!episodes) return true;
      if (
        episodes.some((e) =>
          firstEpisode === null
            ? e.episode > 1 && e.airDate !== null && Number(e.airDate.slice(0, 4)) === entryYear
            : e.episode === firstEpisode &&
              (e.airDate === null || Number(e.airDate.slice(0, 4)) === entryYear),
        )
      )
        return true;
    }
    return false;
  };
  const inspectUncheckedCandidates = async (budget: SessionBudget) => {
    const unchecked = [...candidates].filter(([, detail]) => detail === undefined);
    for (let i = 0; i < unchecked.length; i += 5) {
      await Promise.all(
        unchecked.slice(i, i + 5).map(([key]) => {
          const ref = parseTmdbNativeId(key)!;
          return tmdb.fetchIdentityDetails(ref.type, ref.id, budget.signal);
        }),
      );
    }
  };
  /** The season this per-season entry's title names, or null. */
  const entrySeasonNumber = () =>
    // A bare 「深夜食堂3」 names season 3 here too: the placement checks its year and count (#326).
    titleSeasonNumber(ctx.media.snapshot.title) ??
    titleSeasonNumber(ctx.media.snapshot.originalTitle) ??
    titleSeasonSuffix(ctx.media.snapshot.title)?.season ??
    titleSeasonSuffix(ctx.media.snapshot.originalTitle)?.season ??
    null;
  /**
   * Whether a same-title `rival` is shown to be another show by the season the entry's title names.
   * It is only asked once the parent's series holds the entry on that season by its own air year
   * and count, and the rival lists every regular season's year and count, none of them the entry's
   * year and count unless the rival lacks the season named (from 2 on, #483). The rival is then
   * another show when:
   * - it lists that season dated in another year than the entry (无耻之徒 第九季 2012 vs US tv:34307
   *   S9 2018, #393): a year apart is enough, so 超级宝贝JOJO 第二季 (2021) is tv:106142 S2 (2021),
   *   not the renamed re-listing tv:287759, whose S2 aired in 2020 (#414);
   * - it lacks that season: 致命女人 第二季 (2021, 10 集) is not tv:263017, a 2022 show with only
   *   S1's 24 episodes (#446);
   * - that season is of the entry's year but over, and counts episodes far from the entry's, by
   *   more than TMDB splitting each episode in parts explains: 爸爸去哪儿 第一季 (12 集) is not the
   *   Korean tv:57616, whose S1 of 2013 counts 55 and has an S2 aired in 2014; 美丽的他 第二季 (4 集) is not
   *   tv:329857, whose S2 of 2023 lists one episode aired years ago (#446).
   * In each case a last season of the entry's year still short of its count rules nothing out
   * unless its last episode aired over a year ago: a season partly aired proves nothing.
   */
  const namedSeasonRulesOut = async (rival: TmdbIdentityDetails, signal: AbortSignal) => {
    const named = entrySeasonNumber();
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    const entry = own.length === 1 ? own[0]! : null;
    if (named === null || !entry || entry.airYear == null) return false;
    const regular = rival.snapshot.seasons.filter((s) => s.season > 0);
    if (regular.length === 0) return false;
    const last = regular.reduce((a, b) => (b.season > a.season ? b : a));
    const lastShort =
      (last.airYear == null || last.airYear === entry.airYear) &&
      last.episodeCount < entry.episodeCount;
    if (
      lastShort &&
      (last.airYear == null || !(await seasonEndedYearBefore(rival, last.season, signal)))
    )
      return false;
    const season = regular.find((s) => s.season === named);
    if (!season) return true;
    if (season.airYear == null) return false;
    if (season.airYear !== entry.airYear) return true;
    if (entry.episodeCount <= 0) return false;
    const [fewer, more] = [season.episodeCount, entry.episodeCount].sort((a, b) => a - b);
    if (more! < 2 * fewer! || isSplitEpisodeCount(entry.episodeCount, season.episodeCount))
      return false;
    // A later season that began airing before this year, or a last episode over a year ago, shows
    // that season is over: a later season TMDB lists for this year or next may not have aired yet.
    const laterAired = regular.some(
      (s) => s.season > season.season && s.airYear != null && s.airYear < ctx.now.getUTCFullYear(),
    );
    if (laterAired || (season === last && lastShort)) return true;
    return seasonEndedYearBefore(rival, season.season, signal);
  };
  /**
   * Whether the entry's title or original title names a season from 2 on in so many words
   * (「第二季」, 「Season 2」), and `rival` lists no such regular season (#483). A bare 「X2」 could
   * be a show's own title, so it names nothing here.
   */
  const lacksNamedLaterSeason = (rival: TmdbIdentityDetails) => {
    const named =
      titleSeasonNumber(ctx.media.snapshot.title) ??
      titleSeasonNumber(ctx.media.snapshot.originalTitle);
    return (
      named !== null &&
      named >= 2 &&
      !rival.snapshot.seasons.some((s) => s.season > 0 && s.season === named)
    );
  };
  /**
   * Whether TMDB dates `rival`'s season `season` last episode more than a year before this check,
   * so that season no longer airs. Episodes TMDB can't list prove nothing.
   */
  const seasonEndedYearBefore = async (
    rival: TmdbIdentityDetails,
    season: number,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const parsed = parseTmdbNativeId(rival.externalIds.tmdb ?? "");
    if (!parsed) return false;
    const episodes = await withinTmdbBudget(taskBudget, () =>
      gateway.fetchSeasonEpisodes(parsed.id, season, signal),
    ).catch((error: unknown) => {
      if (error instanceof Error && error.message === BUDGET_EXCEEDED) throw error;
      return null;
    });
    if (!episodes?.length || episodes.some((e) => e.airDate === null)) return false;
    const lastAired = episodes.reduce((a, e) => (e.airDate! > a ? e.airDate! : a), "");
    const yearLater = new Date(`${lastAired.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(yearLater.getTime())) return false;
    yearLater.setUTCFullYear(yearLater.getUTCFullYear() + 1);
    return yearLater.getTime() < ctx.now.getTime();
  };
  /** Whether `candidate` is another media's confirmed TMDB ID: the parent series (#271, #394). */
  const isConfirmedParent = async (candidate: TmdbIdentityDetails) => {
    const tmdbId = candidate.externalIds.tmdb;
    if (ctx.media.type !== "tv" || !tmdbId) return false;
    const parent = await ctx.db
      .selectFrom("associations")
      .innerJoin("media", "media.id", "associations.media_id")
      .select("media.id")
      .where("associations.is_external_id", "=", true)
      .where("associations.namespace", "=", "tmdb")
      .where("associations.native_id", "=", tmdbId)
      .where("associations.status", "=", "confirmed")
      .where("associations.media_id", "!=", ctx.media.id)
      .where("media.merged_into_media_id", "is", null)
      .where("media.type", "=", ctx.media.type)
      .executeTakeFirst();
    return parent !== undefined;
  };
  const confirmedParents = new Map<string, Promise<boolean>>();
  const isConfirmedParentOnce = (candidate: TmdbIdentityDetails) => {
    const key = candidate.externalIds.tmdb ?? "";
    let held = confirmedParents.get(key);
    if (!held) confirmedParents.set(key, (held = isConfirmedParent(candidate)));
    return held;
  };
  /**
   * Whether two regular seasons, one of each series, list the same episodes: as many, each with
   * the same name and air date, all of them dated and named by more than their number (「第1话」
   * could be any show's).
   */
  const listsSameEpisodes = async (
    a: TmdbIdentityDetails,
    b: TmdbIdentityDetails,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const idA = parseTmdbNativeId(a.externalIds.tmdb ?? "");
    const idB = parseTmdbNativeId(b.externalIds.tmdb ?? "");
    if (!idA || !idB) return false;
    for (const sa of a.snapshot.seasons) {
      if (sa.season < 1 || sa.airYear == null || sa.episodeCount < MIN_IDENTITY_SEASON_EPISODES)
        continue;
      for (const sb of b.snapshot.seasons) {
        if (sb.season < 1 || sb.airYear !== sa.airYear || sb.episodeCount !== sa.episodeCount)
          continue;
        const [ea, eb] = await Promise.all(
          [
            [idA.id, sa.season],
            [idB.id, sb.season],
          ].map(([id, season]) =>
            withinTmdbBudget(taskBudget, () =>
              gateway.fetchSeasonEpisodes(id as string, season as number, signal),
            ).catch((error: unknown) => {
              // Episodes TMDB can't list prove nothing: the rival stays a rival.
              if (error instanceof Error && error.message === BUDGET_EXCEEDED) throw error;
              return null;
            }),
          ),
        );
        if (
          ea &&
          eb &&
          ea.length >= MIN_IDENTITY_SEASON_EPISODES &&
          ea.length === eb.length &&
          ea.every((e, i) => {
            const f = eb[i]!;
            return (
              e.title !== null &&
              !isGenericEpisodeName(e.title) &&
              !isGenericEpisodeName(f.title ?? "") &&
              e.airDate !== null &&
              e.episode === f.episode &&
              normalizeTitleForComparison(e.title) === normalizeTitleForComparison(f.title ?? "") &&
              e.airDate === f.airDate
            );
          })
        )
          return true;
      }
    }
    return false;
  };
  /**
   * Whether `rival`, with no cast the candidate doesn't list, lists the candidate's season table:
   * the same regular seasons, at least three, each of the same air year and episode count. TMDB's
   * second 《圆桌派》 tv:314567 lists tv:95903's eight seasons year for year and count for count,
   * its episodes named only 「第N集」 and no cast of its own (#447).
   */
  const listsSameSeasonTable = (
    candidate: TmdbIdentityDetails,
    rival: TmdbIdentityDetails,
  ): boolean => {
    if (
      rival.cast.length > 0 &&
      intersectNormalizedNames(rival.cast, candidate.cast) < rival.cast.length
    )
      return false;
    const regular = (d: TmdbIdentityDetails) =>
      d.snapshot.seasons.filter((s) => s.season > 0).sort((a, b) => a.season - b.season);
    const [a, b] = [regular(candidate), regular(rival)];
    return (
      a.length >= MIN_SAME_SEASON_TABLE_SEASONS &&
      a.length === b.length &&
      a.every((s, i) => {
        const t = b[i]!;
        return (
          s.season === t.season &&
          s.airYear != null &&
          s.airYear === t.airYear &&
          s.episodeCount > 0 &&
          s.episodeCount === t.episodeCount
        );
      })
    );
  };
  /**
   * Whether a same-title `rival` is another TMDB entry of the work `candidate` is, which the parent
   * (or a same-title media) already holds confirmed: TMDB users add a show twice and leave the
   * extra entry behind, named 「重复」 (tv:328951 beside tv:323204 《卧底厨神》, #414), or listing a
   * season episode for episode the same as one of the candidate's, or listing its whole season
   * table (#447). A rival with an IMDb or TVDB ID of its own, or with cast none of whom the
   * candidate lists, is still another work; without a confirmed holder of the candidate nothing
   * changes.
   */
  const isSameWorkDuplicate = async (
    candidate: TmdbIdentityDetails,
    rival: TmdbIdentityDetails,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (hasOwnExternalIds(rival, candidate)) return false;
    if (
      rival.cast.length > 0 &&
      candidate.cast.length > 0 &&
      intersectNormalizedNames(rival.cast, candidate.cast) === 0
    )
      return false;
    if (!(await isConfirmedParentOnce(candidate))) return false;
    return (
      hasTmdbPlaceholderName(rival) ||
      listsSameSeasonTable(candidate, rival) ||
      (await listsSameEpisodes(candidate, rival, signal))
    );
  };
  /**
   * Whether `candidate` is another media's confirmed TMDB ID (the parent series) and this
   * per-season entry lands on the season its title names, by air year and episode count. A search
   * cut short could hide a same-title show, but not one that is also linked to the parent and
   * holds that season: the parent's own link tells the series apart (老友记 第三季 → tv:1668 S3,
   * #271). The search need not be cut short: a returned same-title show is judged by the same
   * season placement below (#393).
   */
  const isPlacedSeasonOfConfirmedParent = async (candidate: TmdbIdentityDetails) => {
    const tmdbId = candidate.externalIds.tmdb;
    if (ctx.media.type !== "tv" || !tmdbId || !countPlacesEntry(candidate)) return false;
    const named = entrySeasonNumber();
    if (named === null || placeEntrySeason(candidate)?.season !== named) return false;
    return isConfirmedParentOnce(candidate);
  };
  /**
   * Whether this per-season entry, its episode count still unknown (0), lands on `candidate`'s
   * season its title names in the entry's air year, on a series another media already holds
   * confirmed (#394). The parent's own link stands in for the count no Douban 0 集 can match, so
   * it is identity evidence like a count match (我合成了全世界第3季 → tv:337644 S3, #434); the
   * merge into the parent checks the placement again. A same-title show no media holds places
   * nothing this way: 全球死考…第三季 is not tv:342276's S3 by its title alone. On such a series,
   * the season its title names at exactly its count but dated a year off the entry, with no other
   * season in the way, is the same evidence (海底小纵队 第三季, 2014, 20 集 → tv:37472 S3, 2013, 20, #497).
   */
  const namedSeasonPlacesEntry = async (candidate: TmdbIdentityDetails) => {
    if (ctx.media.type !== "tv" || !candidate.externalIds.tmdb) return false;
    // The parent's own title and the number of its undated season (#586), at exactly its count.
    if (bareNumberedSeason(candidate)) return isConfirmedParentOnce(candidate);
    const placement = placeEntrySeason(candidate, true);
    const rule = placement?.rule;
    if (rule !== "named_season_unknown_count" && rule !== "named_season_adjacent_year")
      return false;
    // One of a known count is on a season TMDB has only announced: unreleased, or it is no such
    // evidence (#628).
    if (rule === "named_season_unknown_count" && entryCounted)
      return placesOnUndatedSeason(candidate, placement!.season);
    return isConfirmedParentOnce(candidate);
  };
  /**
   * Whether this per-season Douban entry's premiere places it on `candidate`, a series another
   * media holds confirmed, on the day that season's episode 1 aired, with no refusal (#472). The
   * parent's own link stands in for identity, as for `namedSeasonPlacesEntry`: 「笑有新生2026」 (0
   * 集) premiered 2026-11-07, the day tv:306845's S2 E1 aired. A preview days earlier
   * (`leadInDays`, #475) places, but is no such evidence.
   */
  const premierePlacesEntry = async (candidate: TmdbIdentityDetails, signal: AbortSignal) => {
    if (ctx.media.type !== "tv" || !candidate.externalIds.tmdb) return false;
    const confirmed = await isConfirmedParentOnce(candidate);
    if (!confirmed) return false;
    const placed = await placeEntryByPremiere(candidate, confirmed, signal);
    return (
      placed !== null &&
      "placement" in placed &&
      placed.placement.premiere !== undefined &&
      placed.placement.premiere.leadInDays === undefined
    );
  };
  /**
   * Whether the season this entry's title names is, on `candidate`, the one TMDB calls 「Part N」
   * (`namedPartSeason`, #596), and another media holds `candidate` confirmed. That link and the
   * part's own name tell the series apart as a placed season does (`isPlacedSeasonOfConfirmedParent`),
   * so a search cut short hides no rival: a search for 「Lupin」 runs over many pages.
   */
  const isNamedPartOfConfirmedParent = async (candidate: TmdbIdentityDetails) => {
    if (ctx.media.type !== "tv" || !candidate.externalIds.tmdb || !candidate.seasonNames)
      return false;
    const { title, originalTitle, seasons } = ctx.media.snapshot;
    const part = namedPartSeason(
      { baseline: ctx.media.baseline, seasons, title, originalTitle },
      candidate.snapshot.seasons,
      { names: candidate.seasonNames, seriesTitles: [] },
    );
    return part !== null && isConfirmedParentOnce(candidate);
  };
  /**
   * Whether this Douban entry of unknown count (0) is the season of `candidate` both its title and
   * its premiere say (#664): 「菜鸟老警 第九季」 (The Rookie Season 9) premiered 2027-01-06, the day
   * tv:79744's S9 began, on a series another media holds confirmed. The titles must end in that
   * number explicitly, from 2 on. Number, year and day together tell the series apart where a
   * search cut short could hide a rival; the rivals it did return are judged as before, since
   * without a count one that hasn't listed the season yet can't be ruled out.
   */
  const isPremieredNamedSeasonOfConfirmedParent = async (
    candidate: TmdbIdentityDetails,
    season: number | null,
    signal: AbortSignal,
  ) => {
    if (season === null || season < 2 || entryCounted) return false;
    const { title, originalTitle } = ctx.media.snapshot;
    const endsInSeason = (t: string) => {
      const suffix = titleSeasonSuffix(t);
      return suffix?.explicit === true && suffix.season === season;
    };
    if (!endsInSeason(title)) return false;
    if (titleSeasonNumber(originalTitle) !== null && !endsInSeason(originalTitle!)) return false;
    const listed = candidate.snapshot.seasons.find((s) => s.season === season);
    if (listed?.airYear == null || placeEntrySeason(candidate, true)?.season !== season)
      return false;
    if (!(await premierePlacesEntry(candidate, signal))) return false;
    const placed = await placeEntryByPremiere(candidate, true, signal);
    return placed !== null && "placement" in placed && placed.placement.season === season;
  };
  /**
   * Whether this entry is a season of `candidate`, a series another media holds confirmed, that
   * TMDB names by the entry's own title and number after the show was renamed
   * (`renamedSeasonOfEntry`, #625), and premiered the day that season began, or up to a week
   * before (`leadInDays`): 「奔跑吧 第一季」 is tv:98031's S5 「奔跑吧 第1季」, and 「奔跑吧 第四季」, dated
   * 2020-05-22 on Douban, its S8 from 2020-05-29 (#665). The parent's link and the season's year, count and name tell the
   * series apart as on TMDB's own numbering (`isPlacedSeasonOfConfirmedParent`).
   */
  const isRenamedSeasonOfConfirmedParent = async (
    candidate: TmdbIdentityDetails,
    signal: AbortSignal,
  ) => {
    if (ctx.media.type !== "tv" || !candidate.seasonNames) return false;
    const season = renamedSeasonOfEntry(entrySide, candidate.snapshot.seasons, {
      names: candidate.seasonNames,
      seriesTitles: [],
    });
    if (season === null || !(await isConfirmedParentOnce(candidate))) return false;
    const placed = await placeEntryByPremiere(candidate, true, signal);
    return placed !== null && "placement" in placed && placed.placement.season === season;
  };
  /**
   * The season of `candidate`, undated on TMDB, that the bare number ending the entry's title
   * names after `candidate`'s own title (#586), and that title; null when the rules place it
   * otherwise. Only a candidate another media holds confirmed counts: the caller checks.
   */
  const bareNumberedSeason = (candidate: TmdbIdentityDetails) => {
    const numbered = titleBeforeBareSeasonNumber(ctx.media.snapshot.title);
    const placement = numbered && placeEntrySeason(candidate, true);
    return placement?.rule === "named_season_undated_count" &&
      placement.season === numbered!.season &&
      normalizeTitleForComparison(numbered!.base) ===
        normalizeTitleForComparison(candidate.snapshot.title)
      ? numbered
      : null;
  };
  /**
   * The series' title when this entry, titled 「X1 第N季」, is a later part of `candidate`, the 「X」
   * another media holds confirmed, whose one regular season runs on through every part (#584):
   * 「斗罗大陆1 第三季」 (2019, 52 集) is tv:76572 「斗罗大陆」's S1 E79–130. X alone names other shows
   * too (the 2021 live-action 「斗罗大陆」), so the parent must hold an earlier 「X1 第M季」 of the
   * same catalog, confirmed, on that season before the range; the range must fit in the season; and
   * its first episode must have aired on a premiere date of the entry (±1 day). Null otherwise.
   */
  const firstSeriesPartBase = async (
    candidate: TmdbIdentityDetails,
    range: { season: number; firstEpisode: number },
    signal: AbortSignal,
  ): Promise<string | null> => {
    const { title, originalTitle } = ctx.media.snapshot;
    const part = firstSeriesSeasonTitle(title);
    const tmdbId = parseTmdbNativeId(candidate.externalIds.tmdb ?? "");
    const catalogs = source.catalogSources.map((c) => c.namespace);
    if (!part || part.season < 2 || !tmdbId || catalogs.length !== 1) return null;
    if ((titleSeasonNumber(originalTitle) ?? part.season) !== part.season) return null;
    const base = normalizeTitleForComparison(part.base);
    if (base !== normalizeTitleForComparison(candidate.snapshot.title)) return null;
    const regular = candidate.snapshot.seasons.filter((s) => s.season > 0);
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    if (regular.length !== 1 || regular[0]!.season !== range.season || own.length !== 1)
      return null;
    const count = own[0]!.episodeCount;
    if (count <= 0 || range.firstEpisode + count - 1 > regular[0]!.episodeCount) return null;
    if (!(await isConfirmedParentOnce(candidate))) return null;
    const episodes = await withinTmdbBudget(taskBudget, () =>
      gateway.fetchSeasonEpisodes(tmdbId.id, range.season, signal),
    );
    const airDate = episodes?.find((e) => e.episode === range.firstEpisode)?.airDate;
    const aired = airDate ? Date.parse(airDate) : Number.NaN;
    if (!source.premiereDates?.some((d) => Math.abs(Date.parse(d) - aired) <= 86_400_000))
      return null;
    const earlier = await ctx.db
      .selectFrom("associations as held")
      .innerJoin("media", "media.id", "held.media_id")
      .innerJoin("associations as entry", "entry.media_id", "media.id")
      .innerJoin("segments", "segments.association_id", "entry.id")
      .select("entry.title")
      .where("held.is_external_id", "=", true)
      .where("held.namespace", "=", "tmdb")
      .where("held.native_id", "=", candidate.externalIds.tmdb!)
      .where("held.status", "=", "confirmed")
      .where("media.id", "!=", ctx.media.id)
      .where("media.merged_into_media_id", "is", null)
      .where("entry.is_external_id", "=", false)
      .where("entry.namespace", "=", catalogs[0]!)
      .where("entry.status", "=", "confirmed")
      .where("entry.needs_review", "=", false)
      .where("segments.season", "=", range.season)
      .where("segments.needs_review", "=", false)
      .where("segments.episode_start", "<", range.firstEpisode)
      .execute();
    return earlier.some((row) => {
      const held = firstSeriesSeasonTitle(row.title);
      return (
        held !== null &&
        held.season < part.season &&
        normalizeTitleForComparison(held.base) === base
      );
    })
      ? part.base
      : null;
  };
  /**
   * The season, with its year and count, that this entry's title and original title name explicitly
   * from 2 on, when `candidate`, another media's confirmed TMDB ID, lists it in the entry's year at
   * exactly its count, but one below `MIN_IDENTITY_SEASON_EPISODES` (#585). It is no evidence of
   * identity; it only lets `shortNamedSeasonRulesOut` tell same-title shows apart.
   */
  const shortNamedSeason = async (candidate: TmdbIdentityDetails) => {
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    const { airYear, episodeCount } = own[0] ?? {};
    if (ctx.media.type !== "tv" || own.length !== 1 || airYear == null) return null;
    if (episodeCount! < 2 || episodeCount! >= MIN_IDENTITY_SEASON_EPISODES) return null;
    const { title, originalTitle } = ctx.media.snapshot;
    const named = titleSeasonNumber(title) ?? titleSeasonNumber(originalTitle);
    if (named === null || named < 2 || (titleSeasonNumber(originalTitle) ?? named) !== named)
      return null;
    const placement = placeEntrySeason(candidate);
    if (placement?.rule !== "same_year_and_count" || placement.season !== named) return null;
    return (await isConfirmedParentOnce(candidate))
      ? { named, airYear, episodeCount: episodeCount! }
      : null;
  };
  /**
   * Whether `rival` is TMDB's second entry of the show `candidate` is, its seasons split and so
   * numbered otherwise (#614): tv:71446 《纸钞屋》 lists the ten episodes of tv:345514's S5 as its S3.
   * It has IMDb and TVDB IDs of its own, so `isSameWorkDuplicate` keeps it a rival. Only asked once
   * the entry is placed on the season its title names on `candidate`, the parent's confirmed
   * series (`isPlacedSeasonOfConfirmedParent`), and only when all of this holds:
   * - the entry's title or original title names season N explicitly, from 2 on, the other no other
   *   season, and `candidate`'s S N has exactly
   *   its year and count (`MIN_IDENTITY_SEASON_EPISODES` or more);
   * - both series have the same original title and share two cast members: a remake has neither,
   *   and an empty cast proves nothing;
   * - the one regular season of `rival` with that year and count has another number and lists the
   *   same episode numbers, each dated the same day, none undated or missing.
   */
  const isSameWorkSplitOtherwise = async (
    candidate: TmdbIdentityDetails,
    rival: TmdbIdentityDetails,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const { title, originalTitle } = ctx.media.snapshot;
    const named = titleSeasonNumber(title) ?? titleSeasonNumber(originalTitle);
    if (named === null || named < 2 || (titleSeasonNumber(originalTitle) ?? named) !== named)
      return false;
    const own = ctx.media.snapshot.seasons.filter((s) => s.season > 0);
    const entry = own.length === 1 ? own[0]! : null;
    if (entry?.airYear == null || entry.episodeCount < MIN_IDENTITY_SEASON_EPISODES) return false;
    const ofEntry = (d: TmdbIdentityDetails) =>
      d.snapshot.seasons.filter(
        (s) => s.season > 0 && s.airYear === entry.airYear && s.episodeCount === entry.episodeCount,
      );
    const theirs = ofEntry(rival);
    if (!ofEntry(candidate).some((s) => s.season === named)) return false;
    if (theirs.length !== 1 || theirs[0]!.season === named) return false;
    const original = normalizeTitleForComparison(candidate.snapshot.originalTitle ?? "");
    if (
      original.length < 2 ||
      original !== normalizeTitleForComparison(rival.snapshot.originalTitle ?? "") ||
      intersectNormalizedNames(rival.cast, candidate.cast) < 2
    )
      return false;
    const airDates = async (d: TmdbIdentityDetails, season: number) => {
      const parsed = parseTmdbNativeId(d.externalIds.tmdb ?? "");
      if (!parsed) return null;
      const episodes = await withinTmdbBudget(taskBudget, () =>
        gateway.fetchSeasonEpisodes(parsed.id, season, signal),
      ).catch((error: unknown) => {
        // Episodes TMDB can't list prove nothing: the rival stays a rival.
        if (error instanceof Error && error.message === BUDGET_EXCEEDED) throw error;
        return null;
      });
      if (episodes?.length !== entry.episodeCount) return null;
      const byEpisode = new Map(episodes.map((e) => [e.episode, e.airDate]));
      return Array.from({ length: entry.episodeCount }, (_, i) => byEpisode.get(i + 1) ?? null);
    };
    const [a, b] = await Promise.all([
      airDates(candidate, named),
      airDates(rival, theirs[0]!.season),
    ]);
    return !!a && !!b && a.every((date, i) => date !== null && date === b[i]);
  };
  /**
   * Whether this entry, not released yet, is `season` of `candidate`, which TMDB lists but doesn't
   * date, on a series another media holds confirmed (`placesOnUndatedNamedSeason`, #576): 「证言
   * 第二季」 (2028, 0 集) on tv:287527's S2 after S1 of 2026. Every year and count the linked
   * catalogs give must agree: none before this year or an earlier season, no episode count known,
   * or only the entry's own while TMDB lists no episode of the season (#628).
   */
  const placesOnUndatedSeason = async (candidate: TmdbIdentityDetails, season: number | null) => {
    if (season === null || ctx.media.type !== "tv") return false;
    const { seasons } = candidate.snapshot;
    const placement = placeEntrySeason(candidate, true);
    if (placement?.season !== season) return false;
    if (!placesOnUndatedNamedSeason(entrySide, placement, seasons)) return false;
    const earliest = Math.max(
      ctx.now.getUTCFullYear(),
      ...seasons.flatMap((s) => (s.season > 0 && s.airYear != null ? [s.airYear] : [])),
    );
    const years = [ctx.media.snapshot.year, source.year, ...source.seasons.map((s) => s.airYear)];
    if (years.some((y) => y != null && y < earliest)) return false;
    const own = ctx.media.snapshot.seasons.find((s) => s.season > 0)?.episodeCount ?? 0;
    if (source.seasons.some((s) => (s.episodeCount ?? 0) > 0 && s.episodeCount !== own))
      return false;
    return isConfirmedParentOnce(candidate);
  };
  /**
   * Whether `placement` puts an entry of a known count on a season TMDB lists no episode of, though
   * the entry isn't unreleased (`placesOnUndatedSeason`): a season of a year gone by has aired, and
   * its dates decide once TMDB lists them (#628).
   */
  const isStaleAnnouncedSeason = async (
    candidate: TmdbIdentityDetails,
    placement: { season: number; rule: string },
  ) =>
    placement.rule === "named_season_unknown_count" &&
    entryCounted &&
    !(await placesOnUndatedSeason(candidate, placement.season));
  /**
   * Whether a same-title `rival` could be the show of an entry submitted on an undated season
   * (#576). No year tells the two apart then, so a rival far from the entry's year counts too: one
   * whose season of that number is undated or of about the entry's year, or one that doesn't list
   * that season yet and shares as many of the entry's titles as the submission.
   */
  const couldHoldUndatedSeason = (
    rival: TmdbIdentityDetails,
    candidate: TmdbIdentityDetails,
    season: number,
  ) => {
    // A film the agent inspected holds no season, whatever its titles.
    if (rival.type !== candidate.type) return false;
    // Nor does a show whose external IDs already say it is another work.
    const identity = evaluateTmdbIdentityMatch(ctx.media, source, finds, rival);
    if ("reason" in identity && identity.reason === "external_id_conflict") return false;
    const titles = countMatchedIndependentTitles(ctx.media, source, rival);
    if (titles === 0) return false;
    const listed = rival.snapshot.seasons.find((s) => s.season === season);
    if (!listed) return titles >= countMatchedIndependentTitles(ctx.media, source, candidate);
    const entryYear = ctx.media.snapshot.seasons.find((s) => s.season > 0)?.airYear ?? null;
    return (
      listed.airYear == null || entryYear === null || Math.abs(listed.airYear - entryYear) <= 1
    );
  };
  /** The one other media that holds `candidate`'s TMDB ID confirmed, or null. */
  const loadConfirmedHolder = async (candidate: TmdbIdentityDetails) => {
    const holders = await ctx.db
      .selectFrom("associations")
      .innerJoin("media", "media.id", "associations.media_id")
      .select("media.id")
      .where("associations.is_external_id", "=", true)
      .where("associations.namespace", "=", "tmdb")
      .where("associations.native_id", "=", candidate.externalIds.tmdb ?? "")
      .where("associations.status", "=", "confirmed")
      .where("associations.media_id", "!=", ctx.media.id)
      .where("media.merged_into_media_id", "is", null)
      .where("media.type", "=", ctx.media.type)
      .execute();
    return holders.length === 1
      ? loadMediaMergeCandidateSnapshotInTx(ctx.db, holders[0]!.id)
      : null;
  };
  /**
   * Whether `range`, already checked against TMDB's dates (`checkEntryRange`), is where this
   * 「X 年番N」 belongs on `candidate`, the 「X」 another media holds confirmed on one regular season
   * (`planAnnualPartOnParent`), after the parts that media already has
   * (`annualPartFollowsHeldParts`, #638): 「遮天 年番2」 is tv:224839's S1 E53–104 after 年番1. Or,
   * on any regular season, the range its alias names right after them (`annualPartFillsHeldGap`,
   * #667): 「斗破苍穹 年番2」 is tv:79481's S5 E53–105. The
   * parent's link and the exact range tell the series apart as a placed season does
   * (`isPlacedSeasonOfConfirmedParent`): a search for 「遮天」 is always cut short. Says which of the
   * two it is, `counted` or `gap`, or null.
   */
  const isAnnualPartOfConfirmedParent = async (
    candidate: TmdbIdentityDetails,
    range: { season: number; firstEpisode: number },
  ): Promise<"counted" | "gap" | null> => {
    const holder = ctx.media.type === "tv" ? await loadConfirmedHolder(candidate) : null;
    if (!holder) return null;
    // The parent's stored seasons may lag behind TMDB's.
    const parent = { ...holder, seasons: candidate.snapshot.seasons };
    const entry = { ...entrySide, aliases: source.aliases };
    const plan = planAnnualPartOnParent(entry, parent);
    if (
      plan.ok &&
      plan.season === range.season &&
      plan.firstEpisode === range.firstEpisode &&
      annualPartFollowsHeldParts(entry, parent, plan)
    )
      return "counted";
    return annualPartFillsHeldGap(entry, parent, range) ? "gap" : null;
  };
  /**
   * Whether the media holding `candidate` has every season before this entry's in the same catalog,
   * titled as the entry is (#666): 「剑来 第三季」 (2027, 0 集) after 「剑来 第一季」 and 「剑来 第二季」 on
   * tv:259537's S1 and S2. Douban often lists an announced season with one title and no credits;
   * that the parent's own entries count up to it then says it is the same show. Only when:
   * - the entry's title, and its original title if it names a season, end in `season` explicitly,
   *   and the title before it is exactly `candidate`'s;
   * - one media holds `candidate` confirmed, on TMDB's numbering, and each season before `season`
   *   has exactly one entry of the catalog there: confirmed, unflagged, from E1, on no other
   *   season, and titled with the same title and that season's number;
   * - no entry of the catalog is on `season` itself;
   * - Douban and TMDB both say animation, or both say not: a live-action remake shares the title.
   */
  const continuesHeldSeasons = async (candidate: TmdbIdentityDetails, season: number) => {
    const { title, originalTitle } = ctx.media.snapshot;
    const own = titleSeasonSuffix(title);
    if (!own?.explicit || own.season !== season || season < 2) return false;
    if ((titleSeasonNumber(originalTitle) ?? season) !== season) return false;
    const base = normalizeTitleForComparison(own.base);
    if (base.length < 2 || base !== normalizeTitleForComparison(candidate.snapshot.title))
      return false;
    if (source.animation === undefined || source.animation !== candidate.animation) return false;
    const catalogs = source.catalogSources.map((c) => c.namespace);
    const holder = catalogs.length === 1 ? await loadConfirmedHolder(candidate) : null;
    if (holder?.baseline !== "tmdb") return false;
    const entries = holder.associations.filter((a) => a.namespace === catalogs[0]);
    const on = (n: number) => entries.filter((a) => a.segments.some((s) => s.season === n));
    // One without segments covers the whole show: it leaves no season free.
    if (entries.some((a) => a.segments.length === 0) || on(season).length > 0) return false;
    return Array.from({ length: season - 1 }, (_, i) => i + 1).every((n) => {
      const held = on(n);
      const suffix = titleSeasonSuffix(held[0]?.title);
      return (
        held.length === 1 &&
        held[0]!.status === "confirmed" &&
        held[0]!.needsReview !== true &&
        held[0]!.segments.every(
          (s) => s.season === n && s.baseline === "tmdb" && s.needsReview !== true,
        ) &&
        held[0]!.segments.some((s) => s.episodeStart === 1) &&
        suffix?.explicit === true &&
        suffix.season === n &&
        normalizeTitleForComparison(suffix.base) === base
      );
    });
  };
  const arcParts = new Map<string, Promise<ArcPartPlacement | null>>();
  /**
   * Where this entry goes on `candidate` when its title names a later part of the arc TMDB calls
   * one season, as the merge into the series' confirmed holder will place it (`placeNamedArcPart`,
   * #629): 「JOJO的奇妙冒险 石之海 Part.3」 on tv:45790's S5 「石之海篇」, E25–38 after Part.2. The
   * parent's link, the season's own name and its one open range of the entry's count are identity
   * evidence, with `seriesTitle`, the title before the arc, for the title check. Null when the
   * entry is no such part or no one media holds the series.
   */
  const placeArcPart = (
    candidate: TmdbIdentityDetails,
    signal: AbortSignal,
  ): Promise<ArcPartPlacement | null> => {
    const key = candidate.externalIds.tmdb ?? "";
    const cached = arcParts.get(key);
    if (cached) return cached;
    const placed = (async () => {
      const names = candidate.seasonNames && {
        names: candidate.seasonNames,
        seriesTitles: [candidate.snapshot.title, candidate.snapshot.originalTitle],
      };
      if (ctx.media.type !== "tv" || !names) return null;
      const arcSeason = candidate.snapshot.seasons.find(
        (s) => titlesWithoutPlacedArcPart([ctx.media.snapshot.title], s.season, names).length > 0,
      );
      if (!arcSeason) return null;
      const holder = await loadConfirmedHolder(candidate);
      if (!holder) return null;
      // TMDB unread: the open range decides, as in the merge.
      const unread = (error: unknown) => {
        if (error instanceof Error && error.message === BUDGET_EXCEEDED) throw error;
        return null;
      };
      const premiereOrNull = async () => {
        try {
          return await locatePremiere(candidate, signal);
        } catch (error) {
          return unread(error);
        }
      };
      const place = async (withEpisodes: boolean) => {
        const parsed = withEpisodes ? parseTmdbNativeId(key) : null;
        const episodes = parsed
          ? await withinTmdbBudget(taskBudget, () =>
              gateway.fetchSeasonEpisodes(parsed.id, arcSeason.season, signal),
            ).catch(unread)
          : null;
        return placeNamedArcPart(
          { ...entrySide, matchedSeriesId: true },
          holder,
          candidate.snapshot.seasons,
          names,
          await premiereOrNull(),
          episodes && { season: arcSeason.season, episodes },
        );
      };
      const first = await place(false);
      const result =
        first && !first.ok && first.reason === "episode_gap_unverified" ? await place(true) : first;
      const [seriesTitle] = titlesWithoutPlacedArcPart(
        [ctx.media.snapshot.title],
        arcSeason.season,
        names,
      );
      return result && { result, seriesTitle: seriesTitle! };
    })();
    arcParts.set(key, placed);
    return placed;
  };
  /** The title before the arc when the entry is a part placed on `season` (`placeArcPart`). */
  const arcPartSeriesTitle = async (
    candidate: TmdbIdentityDetails,
    season: number,
    signal: AbortSignal,
  ) => {
    const arc = await placeArcPart(candidate, signal);
    return arc?.result.ok && arc.result.season === season ? arc.seriesTitle : null;
  };
  const submit = async (
    candidate: TmdbIdentityDetails,
    budget = taskBudget,
    placedSeason = false,
    entryRange: { season: number; firstEpisode: number } | null = null,
    /** The season the agent named and the placement reached, for a near title (#482). */
    season: number | null = null,
  ) => {
    if (budget.expired()) throw new Error(BUDGET_EXCEEDED);
    // The entry's title without the number its placement on the parent explains (#584, #586), or
    // without the arc and part it does (#629).
    const arcSeries =
      !entryRange && placedSeason && season !== null
        ? await arcPartSeriesTitle(candidate, season, budget.signal)
        : null;
    const seriesPart = entryRange
      ? await firstSeriesPartBase(candidate, entryRange, budget.signal)
      : arcSeries;
    const numbered =
      placedSeason && season !== null && (await namedSeasonPlacesEntry(candidate))
        ? bareNumberedSeason(candidate)
        : null;
    const seriesTitle = seriesPart ?? (numbered?.season === season ? numbered!.base : null);
    const asSeriesTitle = (title: string | null) => {
      if (seriesTitle === null || !title) return title;
      if (
        normalizeTitleForComparison(title) === normalizeTitleForComparison(ctx.media.snapshot.title)
      )
        return seriesTitle;
      if (seriesPart !== null) return title;
      const bare = titleBeforeBareSeasonNumber(title);
      return bare?.season === season ? bare.base : title;
    };
    const media: ExplorationTargetMedia =
      seriesTitle === null
        ? ctx.media
        : {
            ...ctx.media,
            snapshot: {
              ...ctx.media.snapshot,
              title: seriesTitle,
              originalTitle: asSeriesTitle(ctx.media.snapshot.originalTitle),
            },
          };
    // The linked catalogs repeat the numbered title: beside the series' own it is one title, not two.
    const seriesSource: TmdbLookupSourceContext =
      seriesTitle === null
        ? source
        : { ...source, aliases: source.aliases.map((alias) => asSeriesTitle(alias) ?? alias) };
    const evaluate = async (undatedSeason: boolean, continuesHeld = false) =>
      evaluateTmdbIdentityMatch(
        media,
        seriesSource,
        finds,
        candidate,
        placedSeason,
        // An arc's part was placed by its own year against the season's or its first episode's.
        entryRange !== null || arcSeries !== null,
        placedSeason && (await isConfirmedParentOnce(candidate)),
        placedSeason ? season : null,
        undatedSeason,
        continuesHeld,
      );
    let match = await evaluate(false);
    // Only a submission whose years don't meet rests on the undated season (#576), be it named by
    // 「第N季」 or by a bare number after the parent's own title (#590).
    const undatedSeason =
      "reason" in match &&
      match.reason === "year_mismatch" &&
      placedSeason &&
      (numbered?.season === season || (await placesOnUndatedSeason(candidate, season)));
    if (undatedSeason) match = await evaluate(true);
    // One title and no credits: the parent's own earlier seasons have to lead up to it (#666).
    const continuesHeld =
      undatedSeason &&
      !numbered &&
      "reason" in match &&
      match.reason === "year_mismatch" &&
      (await continuesHeldSeasons(candidate, season!));
    if (continuesHeld) match = await evaluate(true, true);
    // On a season TMDB has only announced, a counted entry's rivals can't be told apart by the
    // season either, whatever the years (#628).
    const announcedSeason =
      placedSeason && entryCounted && !numbered && (await placesOnUndatedSeason(candidate, season));
    if ("reason" in match) return match;
    const byTitle = match.matchedBy === "title";
    let seasonPlaced = placedSeason;
    let parentPlaced = false;
    let annualPart: "counted" | "gap" | null = null;
    if (byTitle) {
      // A hit found but not yet inspected is inspected now, so it is judged as a rival (#271).
      await inspectUncheckedCandidates(budget);
      parentPlaced =
        (await isPlacedSeasonOfConfirmedParent(candidate)) ||
        (await isRenamedSeasonOfConfirmedParent(candidate, budget.signal));
      annualPart =
        entryRange === null ? null : await isAnnualPartOfConfirmedParent(candidate, entryRange);
      // An earlier part on the parent tells the series apart like a placed season does (#584).
      if (
        truncated &&
        !parentPlaced &&
        !annualPart &&
        !continuesHeld &&
        seriesPart === null &&
        !(
          placedSeason &&
          entryRange === null &&
          (await isPremieredNamedSeasonOfConfirmedParent(candidate, season, budget.signal))
        ) &&
        !(await isNamedPartOfConfirmedParent(candidate))
      )
        return { reason: "incomplete_tmdb_search" };
      // The submission now rests on its season placement, so rivals are judged on theirs too.
      if (parentPlaced) seasonPlaced = true;
    }
    const shortSeason = byTitle && !parentPlaced ? await shortNamedSeason(candidate) : null;
    for (const [key, other] of candidates) {
      if (byTitle && other === undefined) return { reason: "incomplete_tmdb_search" };
      if (!other || key === candidate.externalIds.tmdb) continue;
      // Another TMDB entry of the same work the parent holds is no rival, unless it matches by an
      // external ID the submission lacks (#414). So is one that splits the show into other seasons
      // (#614).
      if (
        byTitle &&
        ((await isSameWorkDuplicate(candidate, other, budget.signal)) ||
          (parentPlaced &&
            entryRange === null &&
            (await isSameWorkSplitOtherwise(candidate, other, budget.signal))))
      ) {
        const rival = evaluateTmdbIdentityMatch(ctx.media, source, finds, other);
        if ("matchedBy" in rival && rival.matchedBy !== "title")
          return { reason: "ambiguous_tmdb_find" };
        continue;
      }
      // A season TMDB doesn't date leaves no year to tell a same-title show apart by (#586).
      if (
        byTitle &&
        numbered &&
        other.type === candidate.type &&
        countMatchedIndependentTitles(media, seriesSource, other) > 0
      ) {
        const rival = evaluateTmdbIdentityMatch(media, seriesSource, finds, other);
        if (!("reason" in rival && rival.reason === "external_id_conflict"))
          return { reason: "ambiguous_tmdb_find" };
      }
      if (shortSeason && shortNamedSeasonRulesOut(other, shortSeason, shortSeason.named)) {
        const rival = evaluateTmdbIdentityMatch(ctx.media, source, finds, other);
        if ("matchedBy" in rival && rival.matchedBy !== "title")
          return { reason: "ambiguous_tmdb_find" };
        continue;
      }
      // No rival either: a show TMDB lists nothing aired of, beside a later season of the parent's (#666), or
      // one too short for the yearly part the parent leaves room for (#667).
      const entrySeason = ctx.media.snapshot.seasons.find((s) => s.season > 0);
      if (
        (continuesHeld && hasOnlyPlaceholderSeasons(other)) ||
        (byTitle &&
          annualPart === "gap" &&
          entrySeason?.airYear != null &&
          (await isTooShortForAnnualPart(
            other,
            { airYear: entrySeason.airYear, episodeCount: entrySeason.episodeCount },
            (n) => seasonEndedYearBefore(other, n, budget.signal),
          )))
      ) {
        const rival = evaluateTmdbIdentityMatch(ctx.media, source, finds, other);
        if ("matchedBy" in rival && rival.matchedBy !== "title")
          return { reason: "ambiguous_tmdb_find" };
        continue;
      }
      if (
        byTitle &&
        (undatedSeason || announcedSeason) &&
        couldHoldUndatedSeason(other, candidate, season!)
      )
        return { reason: "ambiguous_tmdb_find" };
      // A rival the same placement rules reach has the same evidence the submission relied on.
      // Beside a part that fills a gap, one with any episode of the entry's year counts, as well as
      // one listing the first episode undated.
      const rivalRange =
        entryRange !== null &&
        ((annualPart !== "counted" && (await couldHoldEntryRange(other, budget.signal))) ||
          (annualPart !== null &&
            (await couldHoldEntryRange(other, budget.signal, entryRange.firstEpisode))));
      // The submission holds the entry on the season its title names; a rival without that season,
      // sharing fewer of the entry's titles than the submission, reaches it only through another
      // season of the entry's year and count (#483). One sharing as many (a same-name remake,
      // 老友记 tv:311871, #271) stays a rival.
      const rivalLacksNamed =
        parentPlaced &&
        lacksNamedLaterSeason(other) &&
        countMatchedIndependentTitles(ctx.media, source, other) <
          countMatchedIndependentTitles(ctx.media, source, candidate);
      const rivalPlaced =
        (seasonPlaced &&
          !rivalLacksNamed &&
          (countPlacesEntry(other) ||
            (await namedSeasonPlacesEntry(other)) ||
            (await premierePlacesEntry(other, budget.signal)))) ||
        rivalRange;
      // The submission is the parent's confirmed series and holds the entry on the season its title
      // names. A same-title show none of whose listed seasons holds it by year and count is another
      // show: 无耻之徒 第六季 (2009, 16 集) is UK tv:1906 S6, not US tv:34307, whose S6 is 2016's 12
      // (#393), and so is one lacking that season or whose season of that number is over and counts
      // far other episodes (#446). A rival with any regular season's year or count unlisted, or with
      // a regular season of the entry's year and count that the placement rules can't pick (two of
      // them), can't be ruled out this way, unless the title names a season from 2 on that the
      // rival lacks and the rival shares fewer titles (`rivalLacksNamed`): 海豹六队 第二季 (2018, 10
      // 集) is tv:66871 S2, not the Bengali 「Six」 tv:84847, whose only season is 2018's 10 (#483).
      if (
        parentPlaced &&
        !rivalPlaced &&
        listsAllSeasonYearsAndCounts(other) &&
        (!listsSeasonOfYearAndCount(other, [...ctx.media.snapshot.seasons, ...source.seasons]) ||
          rivalLacksNamed) &&
        (await namedSeasonRulesOut(other, budget.signal))
      ) {
        const rival = evaluateTmdbIdentityMatch(ctx.media, source, finds, other);
        if ("matchedBy" in rival && rival.matchedBy !== "title")
          return { reason: "ambiguous_tmdb_find" };
        continue;
      }
      const rival = evaluateTmdbIdentityMatch(
        media,
        seriesSource,
        finds,
        other,
        rivalPlaced,
        rivalRange,
        rivalPlaced && (await isConfirmedParentOnce(other)),
        rivalPlaced ? season : null,
      );
      if ("matchedBy" in rival && (byTitle || rival.matchedBy !== "title")) {
        return { reason: "ambiguous_tmdb_find" };
      }
    }
    return writeTmdbExternalIdsInTx(ctx, candidate, source, match.matchedBy, budget, entryRange);
  };
  return {
    tmdb,
    candidates,
    submit,
    placeEntrySeason,
    placeEntryByPremiere,
    placeArcPart,
    countPlacesEntry,
    namedSeasonPlacesEntry,
    isStaleAnnouncedSeason,
    premierePlacesEntry,
    checkEntryRange,
    isConfirmedParent,
  };
}

interface ExplorationTaskBudget {
  deadlineMs: number;
  clockMs: () => number;
  usage: SessionUsage;
}

async function runTmdbAgentFallback(
  ctx: ExplorationExecutionContext,
  source: TmdbLookupSourceContext,
  lookup: ReturnType<typeof createTmdbLookup>,
  config: ResolvedExplorationAgentConfig,
  task: ExplorationTaskBudget,
  fallbackNotFoundReason: string,
): Promise<TmdbExplorationStepResult> {
  const namespace = "tmdb";
  const maxDurationMs = Math.min(config.maxDurationMs, 90_000);
  const deadlineMs = Math.min(task.deadlineMs, task.clockMs() + maxDurationMs);
  const budget = createSessionBudget(ctx.outbound, deadlineMs, task.clockMs);
  try {
    const registry = ctx.adapterRegistry ?? createDefaultAdapterRegistry();
    const baseToolCtx: ToolContext = {
      outbound: budget.outbound,
      registry,
      tmdb: lookup.tmdb,
      collectionNamespaces: [],
      register: () => false,
      noteTransient: () => {},
      seasons: ctx.media.snapshot.seasons,
      tmdbTvId: null,
    };

    const tools: ModelToolDefinition[] = [
      ...buildCatalogLookupTools(baseToolCtx),
      {
        name: "submit_tmdb_id",
        description:
          'Record the verified TMDB ID ("tv:123" or "movie:123") after inspecting it with get_catalog_entry.',
        parameters: {
          type: "object",
          properties: {
            nativeId: {
              type: "string",
              description: 'TMDB ID such as "tv:311842" or "movie:550".',
            },
            season: {
              type: "integer",
              description:
                "When the target is one season of the submitted TMDB series: that season's number on TMDB.",
            },
            episodeStart: {
              type: "integer",
              description:
                "With season, when the target is a later part of that one TMDB season numbered on from earlier parts (a 年番, 第53-104集): the TMDB episode number of the target's first episode, e.g. 53.",
            },
          },
          required: ["nativeId"],
        },
      },
      {
        name: "mark_not_found",
        description: "Conclude when TMDB truly does not have this media or identity is ambiguous.",
        parameters: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
        },
      },
    ];

    const messages: ModelMessage[] = [
      {
        role: "system",
        content: [
          "You link a media entry in MediaRef to its exact TMDB entry (`tv:<id>` or `movie:<id>`).",
          'Search TMDB (including original title, Traditional/Simplified variants, English aliases), inspect Douban/Bangumi entries or use web search to find the exact TMDB URL/ID, then ALWAYS call `get_catalog_entry(source="tmdb", id=...)` to inspect the candidate before submitting.',
          "Verify a reciprocal external ID or a title from the linked catalogs (including TMDB translations and aliases) supported by independent titles, credits or a matching season's air year and episode count. Inspect competing hits before relying on titles. If uncertain, call `mark_not_found`.",
          "A target that is one season of a series (a Douban/Bangumi entry such as 「X 第二季」 with a single season) belongs to the TMDB series when TMDB has no separate entry for it: submit the series ID with `season` set to the matching TMDB season. That season must air the same year and either have the same episode count or a count TMDB's splitting explains: each episode listed in parts (上/下), so an integer multiple of the target's count or about twice it ±1 (12 期 listed as 23 parts). An episode count of 0 means Douban doesn't list the count yet (a season just started), not a mismatch: when the title names the season (「第3季」, 「第三季」, a trailing 「3」) and that TMDB season airs in the same year, submit it with `season`; code accepts it when the TMDB series is already linked to another media in the library. A target not released yet (this year or a later one; an episode count of 0, or the count Douban expects while TMDB lists the season with 0 episodes) whose title names the season (「第二季」, 「Season 2」) and whose TMDB series, the same work by its titles or credits, lists that season without an air date (0 or placeholder episodes) as its last one is that season too: TMDB has not dated it, so there is no year to match and the earlier seasons' years are no mismatch. Submit it with `season`; do not call `mark_not_found` because TMDB can't confirm the year. Code checks that the series is already linked to another media in the library and that no earlier season aired after the target's year. The target's premiere date (Douban's 首播) is evidence too: when the TMDB series is already linked to another media in the library and the first episode of one of its seasons aired on that date, submit that season with `season` even if the counts differ, as when TMDB lists each 期 in parts (「第1期（上）」「第1期（下）」…, 10 期 as 19 episodes) or names the season by its year (「2026」) while Douban's count is still 0; code checks the date, and refuses it when the title names another season. Never submit a series for a spin-off or special (特别篇, 衍生), for a season 0 special, or for a same-title show from another year.",
          "A yearly part (年番2, 年番3 …) of a show TMDB lists as one long season numbered on across years (牧神记 年番2 is 第53-104集 of TMDB S1, 115 episodes from 2024) is that show, not a show TMDB lacks: when titles, credits and story confirm the same work, submit the series ID with `season` and `episodeStart` set to the TMDB episode the part starts at (53), found from its aliases (第53-104集), the earlier parts' episode counts or web search. Code checks that TMDB's episode episodeStart of that season first aired in the part's year. Do not call `mark_not_found` because the TMDB season's year or episode count differs from the part's. A spin-off with its own title (牧神记之延康变法) is still another work.",
          "A later part of an arc (「某剧 某篇 Part.3」, 「第3クール」) whose TMDB series numbers the whole arc on in one season named after it (「某篇」) is that season, though its count is smaller and its year may differ from the later episodes': submit the series ID with `season`. Code places it on the one range of its episode count that the earlier parts already in the library leave open.",
          "A target titled as the series and a bare number (「某剧10」 for 「某剧」) whose TMDB season of that number has the target's exact episode count but no air date is that season: submit the series ID with `season`; do not call `mark_not_found` because TMDB lists no date for it. Code checks that the series is already linked to another media in the library and that no other season has that count.",
          PARALLEL_LOOKUPS_RULE,
        ].join("\n"),
      },
      {
        role: "user",
        content: JSON.stringify(
          {
            target: {
              type: ctx.media.type,
              title: ctx.media.snapshot.title,
              originalTitle: ctx.media.snapshot.originalTitle,
              year: ctx.media.snapshot.year ?? source.year,
              seasons: ctx.media.snapshot.seasons,
              externalIds: source.externalIds,
              aliases: source.aliases,
              directors: source.directors,
              studios: source.studios,
              catalogSources: source.catalogSources,
            },
            preCheckedTmdbCandidates: [...lookup.candidates.values()]
              .filter((c) => c != null)
              .map((c) => ({
                id: c.externalIds.tmdb,
                ...c.snapshot,
                aliases: c.aliases.slice(0, 8),
                directorsAndCreators: c.directorsAndCreators,
                productionCompanies: c.productionCompanies,
                externalIds: c.externalIds,
              })),
            uncheckedTmdbIds: [...lookup.candidates]
              .filter(([, detail]) => detail === undefined)
              .map(([id]) => id),
          },
          null,
          2,
        ),
      },
    ];

    let outcome: TmdbExplorationStepResult | null = null;
    const conclude = async (call: ModelToolCall): Promise<unknown> => {
      if (outcome) {
        return { ok: false, error: "ALREADY_CONCLUDED" };
      }
      if (budget.expired()) {
        return { ok: false, error: "TIME_UP", message: "Session budget expired." };
      }
      const args = call.arguments ?? {};
      if (call.name === "mark_not_found") {
        const reason =
          typeof args.reason === "string" && args.reason.trim()
            ? args.reason.trim()
            : fallbackNotFoundReason;
        outcome = { namespace, status: "not_found", reason };
        return { ok: true };
      }
      const rawId = typeof args.nativeId === "string" ? args.nativeId.trim() : "";
      const parsed = parseTmdbNativeId(rawId);
      if (!parsed) {
        return { ok: false, error: "BAD_TMDB_ID", message: 'Use "tv:123" or "movie:123".' };
      }
      const candidate = await raceWithAbortSignal(
        lookup.tmdb.fetchIdentityDetails(parsed.type, parsed.id, budget.signal),
        budget.signal,
        BUDGET_EXCEEDED,
      );
      if (budget.expired())
        return { ok: false, error: "TIME_UP", message: "Session budget expired." };
      if (!candidate) return { ok: false, error: "NOT_FOUND_ON_TMDB" };
      const namedSeason = args.season !== undefined && args.season !== null;
      const episodeStart =
        args.episodeStart !== undefined && args.episodeStart !== null ? args.episodeStart : null;
      // A later part of the arc TMDB names a season by goes on that season's one open range, or
      // nowhere (#629): the merge derives the range again, so `episodeStart` only has to agree.
      const arc = namedSeason ? await lookup.placeArcPart(candidate, budget.signal) : null;
      if (budget.expired())
        return { ok: false, error: "TIME_UP", message: "Session budget expired." };
      if (arc) {
        const { result } = arc;
        if (
          !result.ok ||
          result.season !== args.season ||
          (episodeStart !== null && episodeStart !== result.firstEpisode)
        )
          return {
            ok: false,
            error: "SEASON_NOT_PLACEABLE",
            message: result.ok
              ? `The target's title names a later part of the arc that is TMDB season ${result.season}, whose one open range of its episodes starts at episode ${result.firstEpisode}. If that is not the target, call \`mark_not_found\`.`
              : "The target's title names a later part of the arc one TMDB season is named after, but the media that holds the series leaves no unique range of the target's episode count there in that part's place. Call `mark_not_found`.",
            ...(result.ok ? {} : { reason: result.reason }),
          };
      } else if (episodeStart !== null && episodeStart !== 1) {
        // A 年番 numbered on in one TMDB season (#241): code checks the range, the merge places it.
        if (
          !namedSeason ||
          typeof args.season !== "number" ||
          !Number.isInteger(args.season) ||
          typeof episodeStart !== "number" ||
          !Number.isInteger(episodeStart) ||
          episodeStart < 2
        ) {
          return {
            ok: false,
            error: "BAD_EPISODE_RANGE",
            message: "episodeStart needs season and must be a TMDB episode number above 1.",
          };
        }
        const notPlaceable = await lookup.checkEntryRange(
          candidate,
          args.season,
          episodeStart,
          budget.signal,
        );
        if (notPlaceable) {
          return { ok: false, error: "EPISODE_RANGE_NOT_PLACEABLE", message: notPlaceable };
        }
        const entryRange = { season: args.season, firstEpisode: episodeStart };
        const result = await lookup.submit(candidate, budget, true, entryRange);
        if (!("status" in result))
          return { ok: false, error: "IDENTITY_CHECK_FAILED", reason: result.reason };
        outcome = result;
        return { ok: true };
      }
      let placedSeason = arc !== null;
      if (namedSeason && !arc) {
        // The merge places the target's season by these rules; a season they don't reach is a guess.
        // An entry of unknown episode count places by its title's season only on a series another
        // media already holds (#394): the merge into that media checks it again.
        const confirmedSeries = await lookup.isConfirmedParent(candidate);
        // The entry's premiere on the series decides first, as in the merge (ADR 0009, #463): a
        // refusal (its title names another season, or Douban files that season elsewhere) is final.
        const byPremiere = await lookup.placeEntryByPremiere(
          candidate,
          confirmedSeries,
          budget.signal,
        );
        if (budget.expired())
          return { ok: false, error: "TIME_UP", message: "Session budget expired." };
        if (byPremiere && "refused" in byPremiere) {
          return {
            ok: false,
            error: "SEASON_NOT_PLACEABLE",
            message: `The target's premiere date places it on TMDB season ${String(byPremiere.refused.details.season)}, but ${byPremiere.refused.reason === "premiere_imdb_conflict" ? "Douban files that season's first episode under another subject" : byPremiere.refused.reason === "premiere_title_part_conflict" ? "its title names a later part of that season" : "its title names another season"}. If no season fits, call \`mark_not_found\`.`,
            reason: byPremiere.refused.reason,
          };
        }
        const placement = byPremiere
          ? byPremiere.placement
          : lookup.placeEntrySeason(candidate, confirmedSeries);
        if (
          placement === null ||
          placement.season !== args.season ||
          (await lookup.isStaleAnnouncedSeason(candidate, placement))
        ) {
          return {
            ok: false,
            error: "SEASON_NOT_PLACEABLE",
            message:
              "The target's single season does not match that TMDB season by its premiere date (the date that season's episode 1 aired, on a series already in the library), by air year and episode count (the same count, or parts of its episodes in the season its title names), nor, with its episode count still unknown (0) or TMDB listing no episode of that season yet, by the season its title names, in the same air year or not dated by TMDB yet as the last season, on a series already in the library. If no season does, call `mark_not_found`.",
          };
        }
        // Only a count match, the season its title names on the parent's confirmed series (#434),
        // or its premiere on the day that season's episode 1 aired there (#472), is identity
        // evidence; the identity check still decides the rest.
        placedSeason =
          lookup.countPlacesEntry(candidate) ||
          (await lookup.namedSeasonPlacesEntry(candidate)) ||
          (byPremiere !== null &&
            byPremiere.placement.season === args.season &&
            (await lookup.premierePlacesEntry(candidate, budget.signal)));
      }
      const result = await lookup.submit(
        candidate,
        budget,
        placedSeason,
        null,
        namedSeason && typeof args.season === "number" ? args.season : null,
      );
      if (!("status" in result))
        return { ok: false, error: "IDENTITY_CHECK_FAILED", reason: result.reason };
      outcome = result;
      return { ok: true };
    };

    const stop = await runToolSession({
      budget,
      config: {
        ...config,
        maxDurationMs,
        maxSteps: Math.min(config.maxSteps, 12),
      },
      usage: task.usage,
      messages,
      tools,
      conclusionToolNames: new Set(["submit_tmdb_id", "mark_not_found"]),
      sessionId: `${ctx.jobId}:tmdb`,
      runQuery: (name, args) => runQueryTool(baseToolCtx, name, args),
      wrapUpMessage: () =>
        "Budget is almost spent: call `submit_tmdb_id` for a verified match or `mark_not_found`.",
      wrapUpRefusal: "No more searches: call `submit_tmdb_id` or `mark_not_found`.",
      conclude,
      done: () => outcome !== null,
    });
    if (outcome) {
      return outcome;
    }
    if (budget.expired()) {
      return { namespace, status: "transient_error", reason: BUDGET_EXCEEDED };
    }
    switch (stop.kind) {
      case "time_up":
        return { namespace, status: "transient_error", reason: BUDGET_EXCEEDED };
      case "tokens_exhausted":
        return { namespace, status: "not_found", reason: "token_budget_exhausted" };
      case "steps_exhausted":
        return { namespace, status: "not_found", reason: "max_steps_exhausted" };
      case "no_decision":
        return { namespace, status: "transient_error", reason: "model_finished_without_decision" };
      case "model_error":
        if (UNCONFIGURED_MODEL_PATTERN.test(stop.reason)) {
          return { namespace, status: "not_found", reason: fallbackNotFoundReason };
        }
        return { namespace, status: "transient_error", reason: stop.reason };
      case "concluded":
        return { namespace, status: "not_found", reason: fallbackNotFoundReason };
    }
  } catch (error) {
    if (budget.expired()) return { namespace, status: "transient_error", reason: BUDGET_EXCEEDED };
    throw error;
  } finally {
    budget.dispose();
  }
}

/**
 * Resolves the media's missing TMDB external ID after converging shared catalog duplicates (ADR 0004):
 * 1. Exact chain via IMDb or TVDB (`/find`), verifying the entry's reciprocal ID.
 * 2. Deterministic title / originalTitle / alias search with strict identity corroboration
 *    (multiple distinct script titles, directors/creators/studios/cast, or TV season episode count).
 * 3. Bounded agent fallback (`search_catalog` / `get_catalog_entry` / `search_web`), code-gated.
 */
async function exploreTmdbExternalId(
  ctx: ExplorationExecutionContext,
  config: ResolvedExplorationAgentConfig,
  task: ExplorationTaskBudget,
  budget: SessionBudget,
): Promise<TmdbExplorationStepResult> {
  const namespace = "tmdb";
  await ensureExplorationAgentUser(ctx.db);

  // Shared catalog duplicates can be verified locally even without an external ID.
  const sharedCatalogCandidates = await ctx.db
    .transaction()
    .execute((trx) => findSharedCatalogDuplicateMediaIdsInTx(trx, ctx.media.id));

  for (const candidate of sharedCatalogCandidates) {
    const mergeAttempt = await verifyAndAutoMergeDuplicateMedia(ctx.db, {
      mediaIdA: ctx.media.id,
      mediaIdB: candidate.otherMediaId,
      actorUserId: EXPLORATION_AGENT_USER_ID,
      reason: `exploration_shared_catalog:${candidate.namespace}:${candidate.nativeId}`,
      sharedCatalog: candidate,
      now: ctx.now,
    });
    if (mergeAttempt.merged && mergeAttempt.targetMediaId !== ctx.media.id) {
      return redirectedTmdbOutcome(ctx.db, mergeAttempt.targetMediaId);
    }
  }

  // A merge into the explored media can transfer any of its external IDs.
  const currentExtIds = await ctx.db
    .selectFrom("associations")
    .where("is_external_id", "=", true)
    .select(["namespace", "native_id", "status", "needs_review"])
    .where("media_id", "=", ctx.media.id)
    .where("status", "!=", "delisted")
    .execute();
  const acquiredTmdb = currentExtIds.find((row) => row.namespace === "tmdb");
  if (acquiredTmdb) return existingTmdbOutcome(acquiredTmdb);
  const externalIds = new Map(
    currentExtIds.filter(isConfirmedId).map((row) => [row.namespace, row.native_id]),
  );

  try {
    const source = await withinTmdbBudget(budget, () =>
      loadTmdbLookupSourceContext({ ...ctx, outbound: budget.outbound }, externalIds),
    );
    if (!source) return { namespace, status: "not_found", reason: "external_id_conflict" };
    let fallbackReason = source.externalIds.imdb ? "imdb_not_on_tmdb" : "no_tmdb_candidates";

    // Keep the full cardinality of each reverse lookup for every later submission.
    const finds: TmdbFindResults = {};
    for (const ns of ["imdb", "tvdb"] as const) {
      const id = source.externalIds[ns];
      if (!id) continue;
      let count = 0;
      const reportCount = (total: number) => {
        count = total;
      };
      const hits =
        ns === "imdb"
          ? await withinTmdbBudget(budget, () =>
              ctx.tmdbGateway.findByImdbId(id, reportCount, budget.signal),
            )
          : ctx.tmdbGateway.findByTvdbId
            ? await withinTmdbBudget(budget, () =>
                ctx.tmdbGateway.findByTvdbId!(id, reportCount, budget.signal),
              )
            : undefined;
      if (hits) finds[ns] = { hits, count: Math.max(count, hits.length) };
    }
    const lookup = createTmdbLookup(ctx, source, finds, budget);
    for (const ns of ["imdb", "tvdb"] as const) {
      const found = finds[ns];
      if (!found?.hits.length) continue;
      if (found.count > 1) {
        fallbackReason = "ambiguous_tmdb_find";
        continue;
      }
      const ref = found.hits[0]!;
      if (ref.type !== ctx.media.type) continue;
      const detail = await lookup.tmdb.fetchIdentityDetails(ref.type, ref.id);
      if (
        detail &&
        comparableExternalId(ns, detail.externalIds[ns], ctx.media.type) === source.externalIds[ns]
      ) {
        const result = await lookup.submit(detail);
        if ("status" in result) return result;
      } else if (ns === "imdb") {
        fallbackReason = "tmdb_imdb_mismatch";
      }
    }

    const queries = buildTmdbSearchQueries(ctx.media, source);
    const primaryYear = ctx.media.snapshot.year ?? source.year;
    let hasYearHits = false;
    if (primaryYear !== null) {
      for (const query of queries) {
        const hits = await lookup.tmdb.search(query, { type: ctx.media.type, year: primaryYear });
        if (hits.length) hasYearHits = true;
      }
    }
    if (!hasYearHits) {
      for (const query of queries.slice(0, 3))
        await lookup.tmdb.search(query, { type: ctx.media.type });
    }

    // Inspect the first hits up front; a title match inspects the rest before it is submitted.
    const unchecked = [...lookup.candidates].filter(([, detail]) => detail === undefined);
    for (const [key] of unchecked.slice(0, 5)) {
      const ref = parseTmdbNativeId(key)!;
      await lookup.tmdb.fetchIdentityDetails(ref.type, ref.id);
    }
    for (const detail of lookup.candidates.values()) {
      if (!detail) continue;
      const result = await lookup.submit(detail);
      if ("status" in result) return result;
    }
    if (lookup.candidates.size && fallbackReason === "no_tmdb_candidates")
      fallbackReason = "tmdb_identity_unverified";
    return await runTmdbAgentFallback(ctx, source, lookup, config, task, fallbackReason);
  } catch (error) {
    if (budget.expired()) return { namespace, status: "transient_error", reason: BUDGET_EXCEEDED };
    return {
      namespace,
      status: "transient_error",
      reason: error instanceof Error ? error.message : "tmdb_lookup_failed",
    };
  }
}

export function createExplorationAgentExecutor(
  options: ExplorationAgentConfig = {},
): ExplorationExecutor {
  const config = resolveExplorationAgentConfig(options);
  const clockMs = options.clockMs ?? (() => Date.now());
  const discover = options.discover ?? discoverCandidates;
  const defaultRegistry = options.adapterRegistry ?? createDefaultAdapterRegistry();

  return async (ctx: ExplorationExecutionContext): Promise<ExplorationExecutionResult> => {
    const startMs = clockMs();
    const registry: AdapterRegistry = ctx.adapterRegistry ?? defaultRegistry;
    const platformOutcomes: PlatformExplorationOutcome[] = [];
    const task: ExplorationTaskBudget = {
      // A season sharing its job with others (#239) also stops at the time that job has left.
      deadlineMs: startMs + Math.min(config.maxDurationMs, ctx.timeBudgetMs ?? Infinity),
      clockMs,
      usage: { tokens: 0 },
    };
    const finish = (): ExplorationExecutionResult => ({
      platformOutcomes,
      durationMs: Math.max(0, clockMs() - startMs),
      tokens: task.usage.tokens,
      steps: task.usage.steps ?? 0,
    });
    const budget = createSessionBudget(ctx.outbound, task.deadlineMs, clockMs);
    try {
      // The TMDB external ID has no adapter: it is looked up and written directly.
      const hasTmdb = ctx.media.externalIds.some((e) => e.namespace === "tmdb");
      if (ctx.targetNamespaces.includes("tmdb") && !hasTmdb) {
        const stepStartMs = clockMs();
        const { mergedIntoMediaId, ...outcome } = await exploreTmdbExternalId(
          ctx,
          config,
          task,
          budget,
        );
        platformOutcomes.push({ ...outcome, durationMs: Math.max(0, clockMs() - stepStartMs) });
        if (mergedIntoMediaId) {
          return finish();
        }
      }

      // A season already covered by a Douban/Bangumi association needs no catalog candidate.
      const catalogAssociationCovered =
        ctx.namespaceGroup === "catalog" &&
        (await isCoveredByAssociationsInTx(ctx.db, {
          mediaId: ctx.media.id,
          season: ctx.season,
          namespaceGroup: "catalog",
        }));
      // A season some platform already covers is only explored for what its Douban subject lists.
      const wanted =
        ctx.namespaceGroup === "platform"
          ? await missingListedPlatformsInTx(ctx.db, { mediaId: ctx.media.id, season: ctx.season })
          : null;
      const targets = catalogAssociationCovered
        ? []
        : ctx.targetNamespaces.flatMap((namespace) => {
            if (wanted?.length && isPlatformNamespace(namespace) && !wanted.includes(namespace))
              return [];
            const adapter = registry.get(namespace);
            return adapter && isTier2Adapter(adapter) ? [adapter] : [];
          });
      if (targets.length === 0) {
        return finish();
      }

      // After a TMDB write the snapshot and external IDs changed, so read them fresh.
      const catalog = await loadCatalogEvidenceForMedia(ctx.db, ctx.media.id);
      if (!catalog) {
        for (const a of targets) {
          platformOutcomes.push({
            namespace: a.namespace,
            status: "transient_error",
            reason: "media_snapshot_unavailable",
          });
        }
        return finish();
      }
      const doubanSubject = await knownDoubanSubject(ctx.db, ctx.media.id, ctx.season);
      const needsPlatforms = targets.some((a) => isPlatformNamespace(a.namespace));
      // Only needed to look the season's Douban subject up by IMDb ID.
      const seasonImdbId =
        targets.some((a) => a.namespace === "douban") || (needsPlatforms && !doubanSubject)
          ? await loadSeasonImdbId(ctx, catalog, budget)
          : null;
      const discovery = needsPlatforms
        ? await discover(
            toDiscoveryInput(
              ctx.media,
              ctx.season,
              doubanSubject?.nativeId ?? null,
              seasonImdbId ?? null,
            ),
            { outbound: ctx.outbound },
          )
        : null;

      const run = await createJobRun(ctx, catalog, budget);
      const open: OpenTarget[] = [];
      for (const adapter of targets) {
        const candidates =
          adapter.namespace === "douban"
            ? await doubanCandidates(ctx.media, ctx.outbound, seasonImdbId)
            : platformCandidates(
                discovery!,
                adapter.namespace,
                doubanSubject?.confirmed ?? false,
                // Discovery read the series subject only: the season's own was never checked.
                !doubanSubject && seasonImdbId === undefined,
              );
        const platformStartMs = clockMs();
        const prepared = await prepareTarget(run, adapter, candidates);
        if ("outcome" in prepared) {
          platformOutcomes.push({
            ...prepared.outcome,
            durationMs: Math.max(0, clockMs() - platformStartMs),
          });
        } else {
          open.push(prepared.open);
        }
      }
      if (open.length > 0) {
        const sessionStartMs = clockMs();
        const outcomes = await runAgentSession(run, open, config, task.usage);
        const durationMs = Math.max(0, clockMs() - sessionStartMs);
        platformOutcomes.push(...outcomes.map((o) => ({ ...o, durationMs })));
      }
    } finally {
      budget.dispose();
      await recordExplorationTokens(ctx.db, ctx.now, task.usage.tokens);
    }
    return finish();
  };
}
