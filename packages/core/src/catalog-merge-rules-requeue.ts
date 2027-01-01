/**
 * Explores catalog demands again after the merge and season-placement rules change (#493).
 *
 * Catalog exploration is where an orphan season's media meets its series: the exploration agent
 * merges it, places it on a season, or records a conflict (`exploration-agent.ts`,
 * `duplicate-merge-policy.ts`, `duplicate-merge.ts`, `tmdb-sync.ts`). A demand explored under rules
 * that could not merge or place it settles as `not_found` and backs off for up to 30 days
 * (`computeNotFoundBackoffSeconds`). Nothing else reads it again: it has no open alert, and no
 * re-check job covers it. So a rule fix would reach it only a month later.
 *
 * Each time `CATALOG_MERGE_RULES_VERSION` goes up, the first sweep records when that version took
 * effect in `sync_state`. Every sweep then moves the next batch of catalog demands that are
 * `not_found`, last explored before that time and still backing off, to be eligible now; the
 * scheduler leases them within its daily budget as it does any other due demand. `not_found_count`
 * stays as it is, so a demand the new rules still can't settle backs off further than before:
 * no retry loop. A demand moved once is due (and no longer backing off) until it is explored again,
 * after which it was explored under the current version: each demand moves at most once per
 * version, with no cursor to keep.
 */
import type { Db } from "@media-ref/db";
import { sql } from "kysely";

/**
 * The version of the orphan-season merge, season placement and merge-conflict rules catalog
 * exploration applies. Raise it in any PR that changes those rules (AGENTS.md), so catalog demands
 * that fell into `not_found` under the older rules are explored once more. External-ID conflict
 * alerts use it too (`CONFLICT_RULE_VERSION`), so a conflict the new rules still block is recorded
 * again.
 * - 1: the rules as of #478, #484 and #485 (orphan seasons attached to confirmed TMDB parents, near
 *   titles with season numbers, rivals lacking the named season); the backlog before #493.
 * - 2: a season its title names at exactly its count, dated a year off on TMDB, placed on a
 *   confirmed parent (`named_season_adjacent_year`, #497); seasons sharing one platform
 *   collection merged side by side, not blocked as `disjoint_collection_positions` (#499).
 * - 3: one season's episodes split between parent and orphan in one platform collection, in order,
 *   merged side by side, not blocked as `disjoint_collection_positions` (#510); a season its title
 *   names, of its year, matched to its parent by an IMDb/TVDB ID the parent holds confirmed, placed
 *   whole non-linear where TMDB counts it in segments short of twice the entry's, not
 *   `named_season_count_mismatch` (#511).
 * - 4: segments TMDB sync flagged only because their airing season grew are no longer flagged, and
 *   the flags already set are cleared (`grown-season-segment-flags.ts`), so one season split between
 *   parent and orphan (#510) joins where the parent's positions were hidden by such flags (#514).
 * - 5: an entry whose title names its season explicitly is no longer placed on another season by
 *   its year and count alone (`same_year_and_count`, `airing_same_year`), and one both its title
 *   and original title name, a year off at its count, is placed there though another season shares
 *   its year (`named_season_adjacent_year`, #517).
 * - 6: seasons sharing one platform collection also merge side by side on a parent in the Douban or
 *   Bangumi baseline whose seasons are proven to be those of the TMDB series it holds, not blocked
 *   as `disjoint_collection_positions` (`collectionJoinOnHeldSeries`, #524).
 * - 7: an entry titled as TMDB names the season it is placed on (「奇妙萌可之奇迹公主」, tv:136915's
 *   S7) passes the title check on a confirmed parent, not `title_mismatch` (#527).
 * - 8: segments the review agent approved place the entry when the approval merges its media (#540);
 *   a season its title names, of its year, up to five episodes short of TMDB's count, placed whole
 *   non-linear on a series matched by ID (`namedSeasonNearCount`, #542); a single-season parent
 *   whose own entry is confirmed on a later TMDB season, or one episode over the season its title's
 *   number names, moves there first, so the series' other seasons merge (`ownEntryOnHeldSeries`,
 *   `targetEntryOnTmdb`, #543).
 * - 9: a later part of the season its title names (「第三季 Part 2」) goes in that season's free
 *   episodes, at the one its premiere aired as or right after all the earlier parts, and nowhere
 *   else (`placeNamedSeasonPart`, #548); a season its title names, of its year at exactly its count,
 *   over a premiere on another season of that year with another count, not
 *   `premiere_title_season_conflict` (`exactNamedSeason`, #551), or at the same count when the
 *   target's own entry on the premiere's season, next to it, is 「第k季」 of that number
 *   (`CatalogEntryPremiere.seasonHolder`); a season TMDB lists undated between seasons of the
 *   entry's year, beside others of its year and count (`namedSeasonUndatedCount`, #551); and a
 *   show renamed to the start of its old name (「奔跑吧兄弟」 → 「奔跑吧」, `renamedSeasonNumber`, #554).
 * - 10: a confirmed film entry, or the entry of a series' only season, matched by an ID the target
 *   holds confirmed, displaces an unconfirmed seed there though no season placement is needed
 *   (`outweighsSeedUnplaced`, #549); a later season's entry no longer keeps its own `season 1`
 *   segment on the target, over the real first season (`replacesWholeEntrySegment`, and
 *   `CATALOG_SEASON_RULES_VERSION` 6 for the ones already written, #550). An entry that premiered
 *   with S1 E1 of its series' only season and is exactly its first air batch is that season's
 *   E1–E(N) (`isFirstBatchOfOnlySeason`, #549).
 * - 11: an unreleased entry of unknown count on the last season its title names, which TMDB lists
 *   but doesn't date yet, on a confirmed parent, is no longer refused as `year_mismatch` at
 *   submission, merge or conflict retry (`placesOnUndatedNamedSeason`, #576).
 * - 12: on a confirmed parent, an entry titled with the number and subtitle in its TMDB season's
 *   name passes the title check (「晚酌的流派5：秋・冬篇」, #583), as does 「X1 第N季」 on its verified
 *   range after the parent's earlier part (#584); same-title shows are told apart from a season of
 *   two or three episodes by the season the title names (#585); the parent's title and a bare
 *   number place on that undated season at a count no other season has (#586), without
 *   `year_mismatch` when another title or name matches too (#590).
 * - 13: a season its title names that TMDB lacks, on the season TMDB calls 「Part N」, of its year
 *   and count (`namedPartSeason`, #596).
 * - 14: a TMDB entry of the parent's show that splits its seasons otherwise, with IMDb/TVDB IDs of
 *   its own, no longer makes the season the title names on the parent ambiguous
 *   (`isSameWorkSplitOtherwise`, #614).
 * - 15: on a confirmed parent, a search cut short no longer blocks a season TMDB names by the
 *   entry's title and number after a rename (`renamedSeasonOfEntry`, #625);
 *   the first of two seasons TMDB folds into one, numbered higher by its title, is that season's
 *   first year's run, not `premiere_title_season_conflict` (`isFirstRunOfRenumberedSeason`, #627);
 *   an unreleased entry Douban gives a count already is on the last season its title names, which
 *   TMDB lists with neither date nor episode (`namedSeasonAnnounced`, #628); a
 *   later part of an arc goes on the one open range of its count in the season TMDB names after the
 *   arc (`placeNamedArcPart`, #629); an
 *   approved film's runtime with seconds on one side and whole minutes on the other agrees when
 *   under a minute apart (`filmCreditsAgree`, #623).
 * - 16: a catalog's film runtime is read with its hours and seconds (`parseRuntimeMinutes`, #623):
 *   「2小时20分钟」 was compared as 20 minutes, 「4分31秒」 not at all.
 * - 17: on a confirmed parent, a search cut short no longer blocks a 「年番N」 on the range after the
 *   parts the parent already has (`isAnnualPartOfConfirmedParent`, #638); a later season goes in
 *   the gap of its count its title's number points to, as TMDB's date of the gap's first episode
 *   confirms, where several gaps are of that count or the one season TMDB numbers on began in an
 *   earlier year (`placeInDatedGap`, #639).
 * - 18: on a confirmed parent, a search cut short no longer blocks an entry of unknown count on the
 *   season both its title and its premiere say (#664), nor one on the season TMDB names by its
 *   title and number after a rename that Douban dates up to a week earlier (#665); an unreleased
 *   season with one title and no credits passes when the parent holds every season before it under
 *   that title (`continuesHeldSeasons`, #666); a 「年番N」 on the range its alias names right after
 *   the parent's earlier parts, in any regular season, is no longer ambiguous beside same-title
 *   shows too short for it (`annualPartFillsHeldGap`, #667).
 */
export const CATALOG_MERGE_RULES_VERSION = 18;

/** Demands moved per sweep. The scheduler's daily budget still bounds how many run. */
export const CATALOG_MERGE_RULES_REQUEUE_BATCH_SIZE = 100;

export const CATALOG_MERGE_RULES_SYNC_KEY = "catalog_merge_rules";

export interface CatalogMergeRulesRequeueResult {
  /** The version the sweep ran for; null when the stored version is newer (a rolled-back deploy). */
  version: number | null;
  /** When that version took effect: demands explored before it are moved. */
  effectiveAt: Date | null;
  requeued: number;
}

/**
 * Records when the current `CATALOG_MERGE_RULES_VERSION` took effect, then makes the next batch of
 * catalog demands that settled as `not_found` before it due now. Safe to run at any time and from
 * concurrent ticks: the sync_state row is taken for update and the demands with SKIP LOCKED.
 */
export async function requeueCatalogDemandsForMergeRules(
  db: Db,
  {
    now,
    batchSize = CATALOG_MERGE_RULES_REQUEUE_BATCH_SIZE,
    version = CATALOG_MERGE_RULES_VERSION,
  }: {
    now: Date;
    batchSize?: number;
    /** Tests only. */
    version?: number;
  },
): Promise<CatalogMergeRulesRequeueResult> {
  return db.transaction().execute(async (trx) => {
    await trx
      .insertInto("sync_state")
      .values({
        sync_key: CATALOG_MERGE_RULES_SYNC_KEY,
        last_synced_date: now.toISOString().slice(0, 10),
        metadata: JSON.stringify({ version: 0, requeued: 0 }),
        updated_at: now,
      })
      .onConflict((oc) => oc.column("sync_key").doNothing())
      .execute();
    const state = await trx
      .selectFrom("sync_state")
      .select("metadata")
      .where("sync_key", "=", CATALOG_MERGE_RULES_SYNC_KEY)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const storedVersion = typeof state.metadata.version === "number" ? state.metadata.version : 0;
    if (storedVersion > version) return { version: null, effectiveAt: null, requeued: 0 };

    const raised = storedVersion < version;
    const storedAt =
      typeof state.metadata.effectiveAt === "string" ? new Date(state.metadata.effectiveAt) : null;
    const effectiveAt = raised || !storedAt || Number.isNaN(storedAt.getTime()) ? now : storedAt;
    const requeuedBefore =
      !raised && typeof state.metadata.requeued === "number" ? state.metadata.requeued : 0;

    const due =
      batchSize > 0
        ? trx
            .selectFrom("demands")
            .select("id")
            .where("namespace_group", "=", "catalog")
            .where("status", "=", "not_found")
            // Still backing off: one already due waits for the scheduler, not for this sweep.
            .where("next_eligible_at", ">", now)
            .where((eb) =>
              eb.or([eb("last_explored_at", "is", null), eb("last_explored_at", "<", effectiveAt)]),
            )
            .orderBy(sql`last_explored_at asc nulls first`)
            .orderBy("id")
            .limit(batchSize)
            .forUpdate()
            .skipLocked()
        : null;
    const moved = due
      ? await trx
          .updateTable("demands")
          .set({ next_eligible_at: now, updated_at: now })
          .where("id", "in", due)
          .returning("id")
          .execute()
      : [];

    await trx
      .updateTable("sync_state")
      .set({
        last_synced_date: now.toISOString().slice(0, 10),
        metadata: JSON.stringify({
          version,
          effectiveAt: effectiveAt.toISOString(),
          requeued: requeuedBefore + moved.length,
          lastRunAt: now.toISOString(),
        }),
        updated_at: now,
      })
      .where("sync_key", "=", CATALOG_MERGE_RULES_SYNC_KEY)
      .execute();
    return { version, effectiveAt, requeued: moved.length };
  });
}
