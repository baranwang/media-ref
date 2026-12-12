import {
  convergeDuplicateMedia,
  createFakeOutboundClient,
  createTmdbGateway,
  mergeMedia,
  type TmdbGateway,
} from "@media-ref/core";
import { createTestDb, type TestDbHandle } from "@media-ref/db/testing";
import { afterEach, expect, test } from "vite-plus/test";

const at = (hours: number) => new Date(Date.UTC(2026, 11, 12, hours));
let handle: TestDbHandle | undefined;

afterEach(async () => {
  await handle?.cleanup();
  handle = undefined;
});

async function pair(basis: "tvdb" | "trakt") {
  handle = await createTestDb();
  const db = handle.writeDb;
  const media = await db
    .insertInto("media")
    .values(
      (["douban", "tmdb", "douban"] as const).map((baseline) => ({
        type: "movie" as const,
        baseline,
        title: "Same Film",
        year: 1999,
      })),
    )
    .returning("id")
    .execute();
  const claimant = media[0]!.id;
  const holder = media[1]!.id;
  const third = media[2]!.id;
  await db
    .insertInto("associations")
    .values([
      {
        media_id: claimant,
        namespace: basis,
        native_id: "movie:42",
        is_external_id: true,
        status: "confirmed",
      },
      {
        media_id: holder,
        namespace: "tmdb",
        native_id: "movie:550",
        is_external_id: true,
        status: "confirmed",
      },
    ])
    .execute();
  const proof = {
    namespace: "tmdb",
    nativeId: "movie:550",
    otherMediaId: holder,
    matchedBy: basis === "tvdb" ? { tvdb: "42" } : { trakt: "movie:42" },
  };
  const alert = async (details: Record<string, unknown> = {}, closed = false) =>
    db
      .insertInto("review_alerts")
      .values({
        media_id: claimant,
        alert_type: "agent_external_id_conflict",
        status: closed ? "resolved" : "open",
        resolved_at: closed ? at(-1) : null,
        details: JSON.stringify({ ...proof, ...details }),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  const alerts = () => db.selectFrom("review_alerts").selectAll().execute();
  const unmerged = () =>
    db.selectFrom("media").select("id").where("merged_into_media_id", "is", null).execute();
  return { db, claimant, holder, third, alert, alerts, unmerged };
}

function gateway(
  options: {
    tvdbResults?: unknown;
    forward?: Record<string, number | string>;
    traktLookup?: number | null;
    traktImdb?: string;
    traktMatches?: Array<{ trakt: number; tmdb?: number }>;
    duringFetch?: () => Promise<void>;
  } = {},
) {
  const outbound = createFakeOutboundClient({
    async fetchExternal(request) {
      const path = new URL(request.url).pathname;
      const response = (data: unknown) => ({
        url: request.url,
        status: 200,
        headers: {},
        body: JSON.stringify(data),
      });
      if (path.endsWith("/find/42")) {
        if (options.tvdbResults === null) throw new Error("TVDB lookup timed out");
        return response(options.tvdbResults ?? { movie_results: [{ id: 550 }] });
      }
      if (path.endsWith("/movies/42")) {
        return response({
          title: "Same Film",
          ids: { trakt: 42, tmdb: options.traktLookup, imdb: options.traktImdb },
        });
      }
      if (path.endsWith("/search/tmdb/550")) {
        return response(
          options.traktMatches?.map((ids) => ({ type: "movie", movie: { ids } })) ?? [],
        );
      }
      if (!path.endsWith("/movie/550")) throw new Error(`Unexpected call to ${path}`);
      await options.duringFetch?.();
      return response({
        id: 550,
        title: "Same Film",
        release_date: "1999-03-01",
        external_ids: options.forward ?? { tvdb_id: 42 },
      });
    },
  });
  return createTmdbGateway(outbound, { syncTrakt: options.traktLookup !== undefined });
}

test.each([
  { label: "no reverse lookup capability", results: undefined, reason: null },
  { label: "transient reverse lookup failure", results: null, reason: "tmdb_lookup_failed" },
  { label: "missing reverse evidence", results: {}, reason: "incomplete_catalog_evidence" },
  {
    label: "two films",
    results: { movie_results: [{ id: 550 }, { id: 551 }] },
    reason: "ambiguous_tmdb_find",
  },
  {
    label: "a hidden episode hit",
    results: { movie_results: [{ id: 550 }], tv_episode_results: [{ id: 50 }] },
    reason: "ambiguous_tmdb_find",
  },
  {
    label: "another TMDB owner",
    results: { movie_results: [{ id: 551 }] },
    reason: "stale_merge_evidence",
  },
])("TVDB evidence with $label", async ({ results, reason }) => {
  const { db, alert, alerts, unmerged } = await pair("tvdb");
  await alert();
  const tmdbGateway: TmdbGateway = gateway({ tvdbResults: results });
  if (results === undefined) delete tmdbGateway.findByTvdbId;
  const outcome = await convergeDuplicateMedia(db, { tmdbGateway, now: at(0) });
  expect(outcome).toMatchObject({ inspectedPairs: 1, mergedCount: reason ? 0 : 1 });
  if (reason) {
    const retry = reason === "tmdb_lookup_failed" || reason === "incomplete_catalog_evidence";
    expect(await alerts()).toMatchObject([
      {
        status: retry ? "open" : "resolved",
        details: { lastAutoMergeBlockedReason: reason },
      },
    ]);
    expect(await unmerged()).toHaveLength(3);
  }
});

test.each([
  { label: "explicit reciprocal IDs", match: 550, hits: [{ trakt: 42, tmdb: 550 }], reason: null },
  {
    label: "a missing TMDB ID",
    match: 550,
    hits: [{ trakt: 42 }],
    reason: "incomplete_catalog_evidence",
  },
  {
    label: "a missing reverse ID",
    match: null,
    hits: [{ trakt: 42, tmdb: 550 }],
    reason: "incomplete_catalog_evidence",
  },
  {
    label: "a different reverse ID",
    match: 551,
    hits: [{ trakt: 42, tmdb: 550 }],
    reason: "stale_merge_evidence",
  },
  {
    label: "two Trakt IDs",
    match: 550,
    hits: [
      { trakt: 42, tmdb: 550 },
      { trakt: 43, tmdb: 550 },
    ],
    reason: "conflicting_catalog_evidence",
  },
  {
    label: "two TMDB IDs",
    match: 550,
    hits: [
      { trakt: 42, tmdb: 550 },
      { trakt: 42, tmdb: 551 },
    ],
    reason: "conflicting_catalog_evidence",
  },
  {
    label: "Trakt disabled and no forward evidence",
    match: undefined,
    hits: [],
    reason: "catalog_lookup_unavailable",
  },
])("Trakt evidence with $label", async ({ match, hits, reason }) => {
  const { db, alert, alerts, unmerged } = await pair("trakt");
  await alert();
  const tmdbGateway = gateway({ traktLookup: match, traktMatches: hits });
  const run = (hours: number) => convergeDuplicateMedia(db, { tmdbGateway, now: at(hours) });
  expect(await run(0)).toMatchObject({ inspectedPairs: 1, mergedCount: reason ? 0 : 1 });
  if (reason === "incomplete_catalog_evidence") {
    expect(await alerts()).toMatchObject([{ status: "open" }]);
    expect((await run(1)).inspectedPairs).toBe(1);
    expect((await run(7)).inspectedPairs).toBe(1);
  }
  expect((await run(48)).inspectedPairs).toBe(0);
  expect(await alerts()).toMatchObject([
    {
      status: "resolved",
      ...(reason && { details: { lastAutoMergeBlockedReason: reason } }),
    },
  ]);
  expect(await unmerged()).toHaveLength(reason ? 3 : 2);
});

test("a shared Trakt and TMDB pair cannot override conflicting IMDb IDs", async () => {
  const { db, alert, alerts, unmerged } = await pair("trakt");
  await alert();
  const tmdbGateway = gateway({
    traktLookup: 550,
    traktImdb: "tt0123456",
    forward: { imdb_id: "tt0654321", trakt_id: 42 },
  });
  expect((await convergeDuplicateMedia(db, { tmdbGateway })).mergedCount).toBe(0);
  expect(await alerts()).toMatchObject([
    {
      status: "resolved",
      details: { lastAutoMergeBlockedReason: "conflicting_catalog_evidence" },
    },
  ]);
  expect(await unmerged()).toHaveLength(3);
});

test.each(["trakt", "tvdb"] as const)(
  "a %s ID transferred during the fetch cannot authorize a merge",
  async (basis) => {
    const { db, alert, alerts, unmerged, third } = await pair(basis);
    await alert();
    const tmdbGateway = gateway({
      forward: { [`${basis}_id`]: 42 },
      async duringFetch() {
        await db
          .updateTable("associations")
          .set({ media_id: third })
          .where("namespace", "=", basis)
          .execute();
      },
    });
    expect(await convergeDuplicateMedia(db, { tmdbGateway })).toMatchObject({
      inspectedPairs: 1,
      mergedCount: 0,
    });
    expect(await alerts()).toMatchObject([
      {
        status: "resolved",
        details: { lastAutoMergeBlockedReason: "stale_merge_evidence" },
      },
    ]);
    expect(await unmerged()).toHaveLength(3);
  },
);

test("a legacy alert cannot follow the claimant's ID through a merge to a third film", async () => {
  const { db, alert, alerts, unmerged, claimant, third } = await pair("tvdb");
  await alert();
  await mergeMedia(db, {
    sourceMediaId: claimant,
    targetMediaId: third,
    actorUserId: null,
    reason: "prior merge",
  });
  expect(await convergeDuplicateMedia(db, { tmdbGateway: gateway() })).toMatchObject({
    inspectedPairs: 0,
    mergedCount: 0,
  });
  expect(await alerts()).toMatchObject([
    {
      status: "resolved",
      media_id: third,
      details: { claimantMediaId: claimant, lastAutoMergeBlockedReason: "stale_merge_evidence" },
    },
  ]);
  expect(await unmerged()).toHaveLength(2);
});

test("an overdue legacy alert with a high attempt count starts a bounded round", async () => {
  const { db, alert, alerts } = await pair("tvdb");
  await alert({ autoMergeCheckedAt: at(-24).toISOString(), autoMergeAttempts: 8 });
  const tmdbGateway = gateway({ tvdbResults: null });
  for (const hours of [0, 1, 7]) {
    expect((await convergeDuplicateMedia(db, { tmdbGateway, now: at(hours) })).inspectedPairs).toBe(
      1,
    );
  }
  expect(await alerts()).toMatchObject([
    {
      status: "resolved",
      details: {
        previousAutoMergeAttempts: 8,
        autoMergeAttempts: 3,
        lastAutoMergeBlockedReason: "tmdb_lookup_failed",
      },
    },
  ]);
});

test.each(["tvdb", "trakt"] as const)(
  "the %s replay is linked, bounded and safe across concurrent sweeps",
  async (basis) => {
    const { db, alert, alerts, unmerged } = await pair(basis);
    const old = await alert(
      {
        autoMergeAttempts: 6,
        autoMergeCheckedAt: at(-1).toISOString(),
        autoMergeBlockedReason: basis === "tvdb" ? "invalid_alert_target" : "title_mismatch",
        ...(basis === "trakt" && { lastAutoMergeBlockedReason: "invalid_alert_target" }),
      },
      true,
    );
    const tmdbGateway = gateway({ forward: { [`${basis}_id`]: 55 } });
    const run = (hours: number) =>
      convergeDuplicateMedia(db, { tmdbGateway, batchSize: 1, now: at(hours) });
    const sweeps = await Promise.all([run(0), run(0)]);
    expect(sweeps.reduce((sum, result) => sum + result.inspectedPairs, 0)).toBe(1);
    expect((await run(72)).inspectedPairs).toBe(0);
    const rows = await alerts();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === old.id)).toEqual(old);
    expect(rows.find((row) => row.id !== old.id)).toMatchObject({
      status: "resolved",
      details: {
        replayedFrom: [old.id],
        autoMergeAttempts: 1,
        lastAutoMergeBlockedReason: "stale_merge_evidence",
      },
    });
    expect(await unmerged()).toHaveLength(3);
  },
);

test("a replay spanning two batches skips malformed evidence and merges only the proven pair", async () => {
  const { db, alert, alerts, claimant, holder } = await pair("tvdb");
  const closed = { lastAutoMergeBlockedReason: "invalid_alert_target" };
  const malformed = await alert(
    { ...closed, catalogEntryPlacement: { mediaId: holder, season: 2, firstEpisode: 3 } },
    true,
  );
  const valid = await alert(closed, true);
  const tmdbGateway = gateway();
  const run = () => convergeDuplicateMedia(db, { tmdbGateway, batchSize: 1 });
  const first = await run();
  const second = await run();
  expect([...first.mergedPairs, ...second.mergedPairs]).toEqual([
    expect.objectContaining({ sourceMediaId: claimant, targetMediaId: holder }),
  ]);
  expect((await run()).inspectedPairs).toBe(0);
  const rows = await alerts();
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(expect.arrayContaining([malformed, valid]));
  expect(rows.find((row) => row.id !== malformed.id && row.id !== valid.id)).toMatchObject({
    status: "resolved",
    details: { replayedFrom: [valid.id], autoMergeAttempts: 1 },
  });
});

test("replay reuses only an open alert with the same pair and proof, leaving the old verdict intact", async () => {
  const { db, alert, alerts } = await pair("tvdb");
  const old = await alert({ lastAutoMergeBlockedReason: "invalid_alert_target" }, true);
  const recent = { autoMergeCheckedAt: at(0).toISOString() };
  const title = await alert({ ...recent, matchedBy: { identityChain: "Same Film" } });
  const open = await alert(recent);
  const tmdbGateway = gateway();
  expect((await convergeDuplicateMedia(db, { tmdbGateway, now: at(0) })).inspectedPairs).toBe(0);
  const rows = await alerts();
  expect(rows).toHaveLength(3);
  expect(rows).toContainEqual(old);
  expect(rows).toContainEqual(title);
  expect(rows.find((row) => row.id === open.id)?.details).toMatchObject({ replayedFrom: [old.id] });
  expect((await convergeDuplicateMedia(db, { tmdbGateway, now: at(1) })).mergedCount).toBe(1);
  expect(await alerts()).toContainEqual(old);
});

test("a malformed or superseded alert cannot send a historical conflict to a third media", async () => {
  const { db, alert, alerts, third } = await pair("tvdb");
  const closed = { lastAutoMergeBlockedReason: "invalid_alert_target" };
  const stale = await alert(closed, true);
  const malformed = await alert(
    { ...closed, otherMediaId: third, matchedBy: { tvdb: "bad" } },
    true,
  );
  const ambiguous = await alert(
    { ...closed, otherMediaId: third, matchedBy: { tvdb: "42", imdb: "tt0137523" } },
    true,
  );
  await db
    .updateTable("associations")
    .set({ media_id: third })
    .where("namespace", "=", "tmdb")
    .execute();
  expect((await convergeDuplicateMedia(db, { tmdbGateway: gateway() })).inspectedPairs).toBe(0);
  const rows = await alerts();
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(expect.arrayContaining([stale, malformed, ambiguous]));
});
