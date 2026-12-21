import { isExternalIdNamespace, type ExternalIdNamespace, type MediaType } from "@media-ref/client";
import type { Database, Db, JsonObject } from "@media-ref/db";
import { sql, type Transaction } from "kysely";
import { parseCatalogTargetKey } from "./catalog-gateway.ts";
import { CATALOG_MERGE_RULES_VERSION } from "./catalog-merge-rules-requeue.ts";
import type { CatalogEntryRange } from "./duplicate-merge-policy.ts";
import { acquireAdvisoryLock, ADVISORY_LOCK_CLASSES } from "./locks.ts";
import { isUuid } from "./media-service.ts";
import { parseTmdbNativeId, type TmdbGateway } from "./tmdb.ts";
import { REVIEW_ALERT_TYPES } from "./tmdb-sync.ts";

export const IDENTITY_NAMESPACES = ["imdb", "tvdb", "trakt"] as const;
export type TmdbIdentityId = (typeof IDENTITY_NAMESPACES)[number];
/**
 * The version of the rules a conflict alert was last checked under. It is the merge rules' version
 * (AGENTS.md), so raising `CATALOG_MERGE_RULES_VERSION` raises both: `saveConflict` skips a conflict
 * whose resolved alert has the same evidence, block reason and version, so left behind (as at 2
 * through #499–#517) it hid conflicts the new rules still block (#524).
 *
 * Raising it reopens nothing. A resolved alert stays resolved; a new one is written only when
 * exploration meets the conflict again, which the requeue does once per version for each demand,
 * and at most once per version, evidence and block reason. An open alert that has used its attempts
 * gets one more round of them (`collectOpenAlerts`).
 */
export const CONFLICT_RULE_VERSION = CATALOG_MERGE_RULES_VERSION;

export function comparableExternalId(
  namespace: ExternalIdNamespace,
  raw: string | null,
  type: MediaType,
): string | null {
  if (!raw) return null;
  const id = raw.trim().toLowerCase();
  if (namespace === "tvdb") {
    const ref = parseCatalogTargetKey(`tvdb:${id}`);
    if (ref?.namespace === "tvdb" && (!ref.mediaTypeHint || ref.mediaTypeHint === type))
      return ref.tvdbId;
  }
  if (namespace === "trakt" && /^[1-9]\d*$/.test(id))
    return `${type === "movie" ? "movie" : "show"}:${id}`;
  return id;
}

function encodeConflictMatch(
  basis: TmdbIdentityId | "title",
  source: Record<TmdbIdentityId, string | null>,
  title: string,
): Record<string, string> {
  return basis === "title" ? { identityChain: title } : { [basis]: source[basis]! };
}

export interface AlertRow {
  id: string;
  media_id: string | null;
  details: JsonObject;
}

function parseMatch(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length !== 1) return null;
  const [key, nativeId] = entries[0]!;
  if (typeof nativeId !== "string" || !nativeId.trim()) return null;
  if (key === "identityChain") return "title";
  const namespace = IDENTITY_NAMESPACES.find((name) => name === key);
  if (
    !namespace ||
    parseCatalogTargetKey(`${namespace}:${nativeId}`)?.nativeId !== nativeId ||
    (namespace === "trakt" && !/^(?:(?:movie|show):)?[1-9]\d*$/.test(nativeId))
  )
    return null;
  return { namespace, nativeId };
}

export function parseConflict(row: AlertRow) {
  const {
    namespace,
    nativeId,
    otherMediaId,
    conflictingMediaId,
    claimantMediaId,
    source,
    matchedBy,
  } = row.details;
  const other = otherMediaId ?? conflictingMediaId;
  if (
    !row.media_id ||
    (claimantMediaId !== undefined && claimantMediaId !== row.media_id) ||
    typeof other !== "string" ||
    !isUuid(other) ||
    other === row.media_id ||
    (conflictingMediaId !== undefined && conflictingMediaId !== other) ||
    typeof namespace !== "string" ||
    !isExternalIdNamespace(namespace) ||
    typeof nativeId !== "string" ||
    parseCatalogTargetKey(`${namespace}:${nativeId}`)?.nativeId !== nativeId
  ) {
    return null;
  }
  const match = parseMatch(matchedBy);
  if (source === "tmdb_sync") {
    if (namespace === "tmdb" || matchedBy !== undefined) return null;
  } else if (
    source !== undefined ||
    !match ||
    (match !== "title" && match.namespace === namespace)
  ) {
    return null;
  }
  const range = row.details.catalogEntryPlacement as Record<string, unknown> | undefined;
  const catalogEntryPlacement =
    range &&
    typeof range === "object" &&
    range.mediaId === row.media_id &&
    Number.isInteger(range.season) &&
    (range.season as number) > 0 &&
    Number.isInteger(range.firstEpisode) &&
    (range.firstEpisode as number) > 1
      ? {
          mediaId: row.media_id,
          season: range.season as number,
          firstEpisode: range.firstEpisode as number,
        }
      : null;
  if (range != null && !catalogEntryPlacement) return null;
  return {
    row,
    mediaId: row.media_id,
    other,
    namespace,
    nativeId,
    match: match === "title" ? null : match,
    fromHolder: match === "title" && (namespace === "tmdb" || namespace === "imdb"),
    catalogEntryPlacement,
  };
}

export type Conflict = NonNullable<ReturnType<typeof parseConflict>>;

type ConflictTarget = Pick<Conflict, "mediaId" | "other" | "namespace" | "nativeId"> & {
  catalogEntryPlacement: CatalogEntryRange | null;
};

export async function recordExplorationConflict(
  trx: Transaction<Database>,
  target: ConflictTarget,
  evidence: {
    basis: TmdbIdentityId | "title";
    sourceIds: Record<TmdbIdentityId, string | null>;
    title: string;
    blockReason: string;
    now: Date;
    jobId: string;
  },
) {
  const { basis, sourceIds, title, blockReason, now, jobId } = evidence;
  return saveConflict(trx, target, encodeConflictMatch(basis, sourceIds, title), {
    autoMergeBlockedReason: blockReason,
    autoMergeCheckedAt: now.toISOString(),
    autoMergeAttempts: 1,
    autoMergeRuleVersion: CONFLICT_RULE_VERSION,
    jobId,
  });
}

async function saveConflict(
  trx: Transaction<Database>,
  target: ConflictTarget,
  matchedBy: Record<string, string>,
  details: JsonObject,
  replayedFrom?: string,
) {
  const { mediaId, other, namespace, nativeId, catalogEntryPlacement } = target;
  const sameEvidence = trx
    .selectFrom("review_alerts")
    .select("id")
    .where("alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
    .where("media_id", "=", mediaId)
    .where(sql<boolean>`details ->> 'namespace' = ${namespace} and details ->> 'nativeId' = ${nativeId}
      and coalesce(details ->> 'otherMediaId', details ->> 'conflictingMediaId') = ${other}
      and coalesce(details ->> 'claimantMediaId', media_id::text) = ${mediaId}
      and not (details ? 'source')
      and details -> 'matchedBy' = ${JSON.stringify(matchedBy)}::jsonb
      and coalesce(details -> 'catalogEntryPlacement', 'null'::jsonb) = ${JSON.stringify(catalogEntryPlacement)}::jsonb`);
  const existing = await sameEvidence.where("status", "=", "open").forUpdate().executeTakeFirst();
  if (existing) {
    if (replayedFrom) {
      await trx
        .updateTable("review_alerts")
        .set({
          details: sql<JsonObject>`details || jsonb_build_object('claimantMediaId', media_id, 'replayedFrom',
          coalesce(details -> 'replayedFrom', '[]'::jsonb) || ${JSON.stringify([replayedFrom])}::jsonb)`,
        })
        .where("id", "=", existing.id)
        .where(
          sql<boolean>`not (coalesce(details -> 'replayedFrom', '[]'::jsonb) ? ${replayedFrom})`,
        )
        .execute();
    }
    return;
  }
  if (
    !replayedFrom &&
    (await sameEvidence
      .where("status", "=", "resolved")
      .where(sql<boolean>`details ->> 'autoMergeRuleVersion' = ${String(CONFLICT_RULE_VERSION)}
      and details ->> 'autoMergeBlockedReason' = ${details.autoMergeBlockedReason}`)
      .executeTakeFirst())
  )
    return;
  await trx
    .insertInto("review_alerts")
    .values({
      alert_type: REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT,
      media_id: mediaId,
      status: "open",
      details: JSON.stringify({
        namespace,
        nativeId,
        claimantMediaId: mediaId,
        otherMediaId: other,
        matchedBy,
        ...(catalogEntryPlacement ? { catalogEntryPlacement } : {}),
        ...(replayedFrom ? { replayedFrom: [replayedFrom] } : {}),
        ...details,
      }),
    })
    .execute();
}

const REPLAY_KEY = "external_id_conflict_tvdb_trakt_v1";

export async function replayMisclosedConflicts(db: Db, now: Date, limit: number) {
  await db.transaction().execute(async (trx) => {
    const state = await trx
      .selectFrom("sync_state")
      .select("metadata")
      .where("sync_key", "=", REPLAY_KEY)
      .forUpdate()
      .executeTakeFirst();
    if (state?.metadata.complete === true) return;
    const after = state?.metadata.lastId;
    let query = trx
      .selectFrom("review_alerts")
      .select(["id", "media_id", "details"])
      .where("alert_type", "=", REVIEW_ALERT_TYPES.AGENT_EXTERNAL_ID_CONFLICT)
      .where("status", "=", "resolved")
      .where(sql<boolean>`coalesce(details ->> 'lastAutoMergeBlockedReason',
          details ->> 'autoMergeBlockedReason') = 'invalid_alert_target'
        and (details -> 'matchedBy' ?| array['tvdb', 'trakt'])
        and not (details ? 'replayedFrom')`);
    if (typeof after === "string") query = query.where("id", ">", after);
    const alerts = await query.orderBy("id").limit(limit).execute();
    const progress = {
      last_synced_date: now.toISOString().slice(0, 10),
      updated_at: now,
      metadata: JSON.stringify({
        lastId: alerts.at(-1)?.id ?? after,
        complete: alerts.length < limit,
      }),
    };
    if (!state) {
      const claimed = await trx
        .insertInto("sync_state")
        .values({ sync_key: REPLAY_KEY, ...progress })
        .onConflict((builder) => builder.column("sync_key").doNothing())
        .returning("sync_key")
        .executeTakeFirst();
      if (!claimed) return;
    } else {
      await trx
        .updateTable("sync_state")
        .set(progress)
        .where("sync_key", "=", REPLAY_KEY)
        .execute();
    }
    const conflicts = alerts
      .map(parseConflict)
      .filter(
        (item): item is Conflict =>
          item?.match?.namespace === "tvdb" || item?.match?.namespace === "trakt",
      );
    const mediaIds = new Set(conflicts.flatMap((item) => [item.mediaId, item.other]));
    for (const mediaId of [...mediaIds].sort())
      await acquireAdvisoryLock(trx, ADVISORY_LOCK_CLASSES.MEDIA_MERGE, mediaId);
    for (const conflict of conflicts) {
      if (!(await loadConflictAnchor(trx, conflict))) continue;
      const match = conflict.match!;
      await saveConflict(trx, conflict, { [match.namespace]: match.nativeId }, {}, conflict.row.id);
    }
  });
}

export async function loadConflictAnchor(db: Db, conflict: Conflict) {
  const { mediaId, other, namespace, nativeId, match, fromHolder } = conflict;
  const media = db
    .selectFrom("media")
    .select(["id", "type"])
    .where("merged_into_media_id", "is", null)
    .where("id", "in", [mediaId, other])
    .orderBy("id");
  const pair = await (db.isTransaction ? media.forUpdate() : media).execute();
  if (pair.length !== 2 || pair[0]!.type !== pair[1]!.type) return null;
  const type = pair[0]!.type;
  const claims = db
    .selectFrom("associations")
    .select(["media_id", "namespace", "native_id"])
    .where("is_external_id", "=", true)
    .where("status", "=", "confirmed")
    .where("needs_review", "=", false)
    .where("media_id", "in", [mediaId, other])
    .orderBy("media_id")
    .orderBy("id");
  const ids = await (db.isTransaction ? claims.forUpdate() : claims).execute();
  if (
    !ids.some(
      (id) => id.media_id === other && id.namespace === namespace && id.native_id === nativeId,
    )
  )
    return null;
  const own = (key: ExternalIdNamespace) =>
    ids.find((id) => id.media_id === mediaId && id.namespace === key)?.native_id ?? null;
  const claimantId = match ? own(match.namespace) : null;
  if (
    match &&
    (!claimantId ||
      comparableExternalId(match.namespace, claimantId, type) !==
        comparableExternalId(match.namespace, match.nativeId, type))
  )
    return null;
  const tmdbId = namespace === "tmdb" ? nativeId : own("tmdb");
  if (!match && !fromHolder && !tmdbId) return null;
  return { type, claimantId, tmdbId };
}

type ConflictAnchor = NonNullable<Awaited<ReturnType<typeof loadConflictAnchor>>>;

export async function fetchConflictEvidence(
  conflict: Conflict,
  anchor: ConflictAnchor,
  gateway: TmdbGateway,
) {
  const { namespace, nativeId, match, fromHolder } = conflict;
  const { type, tmdbId } = anchor;
  const basis = match && comparableExternalId(match.namespace, match.nativeId, type);
  let tmdb = tmdbId ? parseTmdbNativeId(tmdbId) : null;
  const imdb =
    match?.namespace === "imdb"
      ? basis
      : namespace === "imdb" && (fromHolder || !tmdb)
        ? nativeId
        : null;
  const tvdb = match?.namespace === "tvdb" ? basis : null;
  for (const lookup of ["imdb", "tvdb"] as const) {
    const id = lookup === "imdb" ? imdb : tvdb;
    if (!id) continue;
    let count = 0;
    const reportCount = (total: number) => {
      count = total;
    };
    const hits =
      lookup === "imdb"
        ? await gateway.findByImdbId(id, reportCount)
        : await gateway.findByTvdbId?.(id, reportCount);
    if (!hits) continue;
    if (count > 1 || hits.length > 1) return { reason: "ambiguous_tmdb_find" };
    if (!hits.length) return { reason: "incomplete_catalog_evidence" };
    if (tmdb && (tmdb.id !== hits[0]!.id || tmdb.type !== hits[0]!.type))
      return { reason: "stale_merge_evidence" };
    tmdb = hits[0]!;
  }
  let traktImdb: string | undefined;
  if (match?.namespace === "trakt" && basis && gateway.canLookupTrakt !== false) {
    const hit = await gateway.lookupTrakt(basis);
    if (hit && (hit.nativeId !== basis || hit.type !== type))
      return { reason: "stale_merge_evidence" };
    const key = hit?.externalIds?.tmdb;
    if (!key) return { reason: "incomplete_catalog_evidence" };
    if (tmdb && `${tmdb.type}:${tmdb.id}` !== key) return { reason: "stale_merge_evidence" };
    traktImdb = hit.externalIds?.imdb;
    tmdb = parseTmdbNativeId(key);
  }
  if (!tmdb) return { reason: "catalog_lookup_unavailable" };
  const key = `${tmdb.type}:${tmdb.id}`;
  if (tmdb.type !== type || (tmdbId && key !== tmdbId)) return { reason: "stale_merge_evidence" };
  const fetched = await gateway.fetchMediaSnapshotAndExternalIds(type, tmdb.id, {
    throwOnTraktConflict: true,
  });
  if (!fetched || fetched.type !== type || fetched.externalIds.tmdb !== key)
    return { reason: "stale_merge_evidence" };
  if (traktImdb && fetched.externalIds.imdb && traktImdb !== fetched.externalIds.imdb)
    return { reason: "conflicting_catalog_evidence" };
  const held = fetched.externalIds[namespace];
  const corroboration =
    match && comparableExternalId(match.namespace, fetched.externalIds[match.namespace], type);
  if ((held && held !== nativeId) || (corroboration && corroboration !== basis))
    return { reason: "stale_merge_evidence" };
  if (!held || (match && !corroboration)) {
    if (
      gateway.canLookupTrakt === false &&
      (namespace === "trakt" || match?.namespace === "trakt") &&
      !fetched.externalIds.trakt
    )
      return { reason: "catalog_lookup_unavailable" };
    return { reason: "incomplete_catalog_evidence" };
  }
  return { fetched, tmdbId: tmdb.id };
}
