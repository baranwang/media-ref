import {
  approveChangeRequestInTransaction,
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  CATALOG_SEASON_STALE_SEGMENT_REASON,
  convergeDuplicateMedia,
  createCatalogSeasonRecheckJobHandler,
  createChangeRequest,
  enqueueCatalogSeasonRechecks,
  staleOwnSeasonSegment,
  verifyAndAutoMergeDuplicateMedia,
  type ResolveCatalogTargetResult,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// Production state on 2026-12-23 of the media in #549 and #550, segments included.
type Baseline = "tmdb" | "douban";
/** season, first episode, last episode, position of the first episode, baseline, flags (NL, ?). */
type Seg = [number, number, number | null, number, Baseline, string?];
interface Assoc {
  namespace: "douban" | "bilibili" | "iqiyi" | "tencent";
  nativeId: string;
  segments: Seg[];
  status?: "confirmed" | "seed_unconfirmed";
  locked?: boolean;
  needsReview?: boolean;
}
interface Media {
  type?: "tv" | "movie";
  title: string;
  originalTitle?: string | null;
  baseline: Baseline;
  year: number | null;
  /** season, episode count, air year. */
  seasons: Array<[number, number, number | null]>;
  associations: Assoc[];
  ids?: Partial<Record<"tmdb" | "imdb", string>>;
}
const NOW = new Date("2026-12-23T21:11:00Z");
const seasonsOf = (rows: Media["seasons"]) =>
  rows.map(([season, episodeCount, airYear]) => ({ season, episodeCount, airYear }));
const stored = ([season, episodeStart, episodeEnd, position, baseline, flags]: Seg) => ({
  season,
  episodeStart,
  episodeEnd,
  targetEpisodeStart: position,
  baseline,
  nonLinear: flags?.includes("NL") ?? false,
  needsReview: flags?.includes("?") ?? false,
});

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

async function create(db: Db, media: Media) {
  const { id: mediaId } = await db
    .insertInto("media")
    .values({
      type: media.type ?? "tv",
      baseline: media.baseline,
      title: media.title,
      original_title: media.originalTitle ?? null,
      year: media.year,
      seasons: JSON.stringify(seasonsOf(media.seasons)),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  for (const [namespace, nativeId] of Object.entries(media.ids ?? {}))
    await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        namespace: namespace as "tmdb",
        native_id: nativeId,
        is_external_id: true,
        status: "confirmed",
        source: "sync",
      })
      .execute();
  for (const a of media.associations) {
    const variant =
      a.namespace === "douban"
        ? null
        : await db
            .insertInto("variants")
            .values({
              media_id: mediaId,
              platform: a.namespace,
              description: a.nativeId,
              is_default: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow();
    const association = await db
      .insertInto("associations")
      .values({
        media_id: mediaId,
        variant_id: variant?.id ?? null,
        namespace: a.namespace,
        native_id: a.nativeId,
        status: a.status ?? "confirmed",
        locked: a.locked ?? false,
        needs_review: a.needsReview ?? false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const segments = a.segments.map(stored);
    const revision = await db
      .insertInto("association_revisions")
      .values({
        association_id: association.id,
        revision_number: 1,
        status: a.status ?? "confirmed",
        variant_id: variant?.id ?? null,
        segments: JSON.stringify(segments),
        reason: "initial_catalog_target",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("associations")
      .set({ current_revision_id: revision.id })
      .where("id", "=", association.id)
      .execute();
    if (segments.length > 0)
      await db
        .insertInto("segments")
        .values(
          segments.map((s) => ({
            association_id: association.id,
            season: s.season,
            episode_start: s.episodeStart,
            episode_end: s.episodeEnd,
            target_episode_start: s.targetEpisodeStart,
            baseline: s.baseline,
            non_linear: s.nonLinear,
            needs_review: s.needsReview,
          })),
        )
        .execute();
  }
  return mediaId;
}

/** Non-delisted entries by native ID, with their status and segments: 「confirmed S6 E1- @1 douban NL」. */
async function entries(db: Db, mediaId: string) {
  const rows = await db
    .selectFrom("associations as a")
    .leftJoin("segments as s", "s.association_id", "a.id")
    .select([
      "a.native_id",
      "a.status",
      "s.season",
      "s.episode_start",
      "s.episode_end",
      "s.target_episode_start",
      "s.baseline",
      "s.non_linear",
      "s.needs_review",
    ])
    .where("a.media_id", "=", mediaId)
    .where("a.is_external_id", "=", false)
    .orderBy("s.season")
    .orderBy("s.episode_start")
    .execute();
  const out: Record<string, string> = {};
  for (const r of rows)
    out[r.native_id] =
      (out[r.native_id] ?? r.status) +
      (r.season === null
        ? ""
        : ` S${r.season} E${r.episode_start}-${r.episode_end ?? ""} @${r.target_episode_start} ${r.baseline}` +
          `${r.non_linear ? " NL" : ""}${r.needs_review ? " ?" : ""}`);
  return out;
}

const mergedInto = async (db: Db, id: string) =>
  (
    await db
      .selectFrom("media")
      .select("merged_into_media_id")
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).merged_into_media_id;

const lastReason = async (db: Db, nativeId: string) =>
  (
    await db
      .selectFrom("associations as a")
      .innerJoin("association_revisions as r", "r.id", "a.current_revision_id")
      .select(["r.reason", "r.revision_number", "r.segments"])
      .where("a.native_id", "=", nativeId)
      .executeTakeFirstOrThrow()
  ).reason;

/** As exploration merges: the orphan matched by the parent's own ID, with TMDB's titles. */
const merge = (
  db: Db,
  orphan: string,
  parent: string,
  target: Media,
  options: {
    matched?: { namespace: string; nativeId: string } | null;
    tmdbSeasons?: Media["seasons"];
  } = {},
) =>
  verifyAndAutoMergeDuplicateMedia(db, {
    mediaIdA: orphan,
    mediaIdB: parent,
    actorUserId: null,
    reason: `exploration_external_id_match:imdb:${target.ids!.imdb}`,
    extraTitlesByMediaId: new Map([[orphan, [target.title, target.originalTitle]]]),
    targetTmdbSeasons: {
      nativeId: target.ids!.tmdb!,
      seasons: seasonsOf(options.tmdbSeasons ?? target.seasons),
    },
    matchedExternalId:
      options.matched === undefined
        ? { namespace: "imdb", nativeId: target.ids!.imdb! }
        : options.matched,
    now: NOW,
  });

/** The alert exploration left when the merge was blocked, and its retry against TMDB. */
async function retryAlert(db: Db, orphan: string, parent: string, target: Media) {
  await db
    .insertInto("review_alerts")
    .values({
      alert_type: "agent_external_id_conflict",
      media_id: orphan,
      status: "open" as const,
      details: JSON.stringify({
        namespace: "imdb",
        nativeId: target.ids!.imdb,
        otherMediaId: parent,
        claimantMediaId: orphan,
        matchedBy: { identityChain: "title" },
        autoMergeBlockedReason: "conflicting_catalog_association:douban",
        autoMergeCheckedAt: "2026-12-22T20:28:03.000Z",
        autoMergeAttempts: 1,
      }),
    })
    .execute();
  const unexpected = () => {
    throw new Error("unexpected TMDB call");
  };
  const type = target.type ?? "tv";
  const gateway: TmdbGateway = {
    findByImdbId: async () => [{ type, id: target.ids!.tmdb!.split(":")[1]! }],
    fetchMediaSnapshotAndExternalIds: async () => ({
      type,
      snapshot: {
        type,
        title: target.title,
        originalTitle: target.originalTitle ?? null,
        year: target.year,
        seasons: seasonsOf(target.seasons),
      },
      externalIds: { tmdb: target.ids!.tmdb!, imdb: target.ids!.imdb!, tvdb: null, trakt: null },
    }),
    fetchChanges: unexpected,
    search: unexpected,
    searchTrakt: unexpected,
    lookupTrakt: unexpected,
    fetchSeasonEpisodes: unexpected,
    fetchEpisodeImdbId: unexpected,
  };
  return convergeDuplicateMedia(db, { now: NOW, tmdbGateway: gateway });
}

const DOLL: Media = {
  title: "法医秦明之玩偶",
  originalTitle: "法医秦明之玩偶",
  baseline: "tmdb",
  year: null,
  seasons: [[1, 1, null]],
  ids: { tmdb: "tv:288974", imdb: "tt37113313" },
  // The 2022 show of 12 集.
  associations: [
    {
      namespace: "douban",
      nativeId: "36318460",
      status: "seed_unconfirmed",
      segments: [[1, 1, null, 1, "tmdb"]],
    },
  ],
};
const dollOrphan = (more: Partial<Media> = {}): Media => ({
  title: "法医秦明之玩偶",
  baseline: "douban",
  year: 2026,
  seasons: [[1, 30, 2026]],
  associations: [
    { namespace: "douban", nativeId: "36640240", segments: [[1, 1, 30, 1, "douban"]] },
  ],
  ...more,
});
const film = (
  title: string,
  originalTitle: string,
  year: number,
  nativeId: string,
  more: Partial<Media> = {},
): Media => ({
  type: "movie",
  title,
  originalTitle,
  baseline: "douban",
  year,
  seasons: [],
  associations: [{ namespace: "douban", nativeId, segments: [] }],
  ...more,
});
const seeded = (nativeId: string, more: Partial<Assoc> = {}): Assoc => ({
  namespace: "douban",
  nativeId,
  status: "seed_unconfirmed",
  segments: [],
  ...more,
});
const ASSASSINATION = film(
  "剧场版 暗杀教室 我们的时光",
  "劇場版「暗殺教室」みんなの時間",
  2026,
  "",
  {
    baseline: "tmdb",
    ids: { tmdb: "movie:1542877", imdb: "tt38649153" },
    // 「药屋少女的呢喃」's film.
    associations: [seeded("37806695")],
  },
);
const FURIOSA = film("疯狂的麦克斯：狂暴女神", "Furiosa: A Mad Max Saga", 2024, "", {
  baseline: "tmdb",
  ids: { tmdb: "movie:786892", imdb: "tt12037194" },
  // 「疯狂的麦克斯6」 (2030).
  associations: [seeded("26635029")],
});
const furiosaOrphan = film("疯狂的麦克斯：狂暴女神", "Furiosa: A Mad Max Saga", 2024, "34996127", {
  associations: [
    { namespace: "douban", nativeId: "34996127", segments: [] },
    { namespace: "iqiyi", nativeId: "6234132158282700", segments: [] },
    { namespace: "tencent", nativeId: "mzc00200l58fsf4", segments: [] },
  ],
});

describe("a confirmed entry displaces a wrong seed where no season placement is needed (#549)", () => {
  const samples: Array<[string, Media, Media, string, Record<string, string>]> = [
    [
      "法医秦明之玩偶, 2026 on Douban",
      dollOrphan(),
      DOLL,
      "36318460",
      { "36640240": "confirmed S1 E1-30 @1 douban ?" },
    ],
    [
      "法医秦明之玩偶, now 2028",
      dollOrphan({ year: 2028, seasons: [[1, 30, 2028]] }),
      DOLL,
      "36318460",
      { "36640240": "confirmed S1 E1-30 @1 douban ?" },
    ],
    [
      "剧场版 暗杀教室, alike only by original title without punctuation",
      film("剧场版 暗杀教室 大家的时间", "劇場版 暗殺教室 みんなの時間", 2026, "37937442"),
      ASSASSINATION,
      "37806695",
      { "37937442": "confirmed" },
    ],
    [
      "疯狂的麦克斯：狂暴女神, with its platforms",
      furiosaOrphan,
      FURIOSA,
      "26635029",
      {
        "34996127": "confirmed",
        "6234132158282700": "confirmed",
        mzc00200l58fsf4: "confirmed",
      },
    ],
  ];
  const expectMerged = async (
    db: Db,
    [orphan, parent]: [string, string],
    seedId: string,
    expected: Record<string, string>,
  ) => {
    expect(await mergedInto(db, orphan)).toBe(parent);
    expect(await entries(db, parent)).toEqual({ ...expected, [seedId]: "delisted" });
    expect(await lastReason(db, seedId)).toBe(`media_merge_displaced_unconfirmed_seed:${orphan}`);
  };

  test.each(samples)("%s: exploration merges it", async (_, orphan, parent, seedId, expected) => {
    const db = await setupDb();
    const ids: [string, string] = [await create(db, orphan), await create(db, parent)];
    expect(await merge(db, ...ids, parent)).toMatchObject({ merged: true });
    await expectMerged(db, ids, seedId, expected);
  });

  test.each(samples)(
    "%s: the alert's retry merges it",
    async (_, orphan, parent, seedId, expected) => {
      const db = await setupDb();
      const ids: [string, string] = [await create(db, orphan), await create(db, parent)];
      expect((await retryAlert(db, ...ids, parent)).mergedCount).toBe(1);
      await expectMerged(db, ids, seedId, expected);
    },
  );

  type Case = [string, Media, Media, Parameters<typeof merge>[4]?];
  const withEntry = (media: Media, more: Partial<Assoc>): Media => ({
    ...media,
    associations: media.associations.map((a) => (a.namespace === "douban" ? { ...a, ...more } : a)),
  });
  const dated = (more: Partial<Media>): Media => ({ ...DOLL, ...more });
  const cases: Case[] = [
    ["matched by title and year alone", furiosaOrphan, FURIOSA, { matched: null }],
    [
      "an ID the parent doesn't hold",
      furiosaOrphan,
      FURIOSA,
      { matched: { namespace: "imdb", nativeId: "tt1392190" } },
    ],
    // 「后室」 b48729d2 against e90fe45f, whose entry 36235977 is confirmed.
    [
      "a confirmed entry on the parent",
      film("后室", "Backrooms", 2026, "38548923"),
      film("后室", "Backrooms", 2026, "", {
        baseline: "tmdb",
        ids: { tmdb: "movie:1083381", imdb: "tt26657236" },
        associations: [seeded("36235977", { status: "confirmed" })],
      }),
    ],
    ["a locked seed", furiosaOrphan, withEntry(FURIOSA, { locked: true })],
    ["an entry itself under review", withEntry(furiosaOrphan, { needsReview: true }), FURIOSA],
    [
      "a parent of several seasons, the entry on none of them",
      dollOrphan(),
      dated({
        seasons: [
          [1, 1, null],
          [2, 12, 2024],
        ],
      }),
    ],
    [
      "a second season only TMDB lists yet",
      dollOrphan(),
      DOLL,
      {
        tmdbSeasons: [
          [1, 1, null],
          [2, 1, null],
        ],
      },
    ],
    ["a season dated another year", dollOrphan(), dated({ seasons: [[1, 20, 2025]] })],
    ["a parent dated another year", dollOrphan(), dated({ year: 2025 })],
    [
      "a season of more episodes, which may hold several entries (【我推的孩子】)",
      dollOrphan({
        title: "【我推的孩子】",
        year: 2023,
        seasons: [[1, 11, 2023]],
      }),
      dated({
        title: "【我推的孩子】",
        year: 2023,
        seasons: [
          [0, 2, 2023],
          [1, 35, 2023],
        ],
      }),
    ],
    ["a title naming a later season", dollOrphan({ title: "法医秦明之玩偶 第二季" }), DOLL],
    ["a title ending in a number", dollOrphan({ title: "法医秦明之玩偶2" }), DOLL],
    ["a title naming a second part", dollOrphan({ title: "法医秦明之玩偶（下）" }), DOLL],
  ];
  test.each(cases)("%s blocks it as before", async (_, orphan, parent, options) => {
    const db = await setupDb();
    const [orphanId, parentId] = [await create(db, orphan), await create(db, parent)];
    const before = await entries(db, parentId);
    const result = await merge(db, orphanId, parentId, parent, options);
    expect(result).toMatchObject({
      merged: false,
      blockReason:
        before["26635029"] && parent.associations[0]!.locked
          ? "locked_association"
          : "conflicting_catalog_association:douban",
    });
    expect(await mergedInto(db, orphanId)).toBeNull();
    expect(await entries(db, parentId)).toEqual(before);
  });
});

const FORGED_SEASONS: Media["seasons"] = [
  [0, 15, 2018],
  [1, 8, 2015],
  [2, 10, 2016],
  [3, 16, 2016],
  [4, 23, 2017],
  [5, 39, 2018],
  [6, 30, 2019],
];
const forged = (sixth: Seg[], ...more: Assoc[]): Media => ({
  title: "锻刀大赛",
  originalTitle: "Forged in Fire",
  baseline: "douban",
  year: 2015,
  seasons: FORGED_SEASONS,
  ids: { tmdb: "tv:62884", imdb: "tt4680444" },
  associations: [
    { namespace: "douban", nativeId: "26765023", segments: [[2, 1, 10, 1, "douban"]] },
    { namespace: "douban", nativeId: "34809222", segments: sixth },
    ...more,
  ],
});
const FORGED_FIRST: Media = {
  title: "锻刀大赛 第一季",
  originalTitle: "Forged in Fire Season 1",
  baseline: "douban",
  year: 2015,
  seasons: [[1, 8, 2015]],
  associations: [
    { namespace: "douban", nativeId: "26430068", segments: [[1, 1, 8, 1, "douban"]] },
    { namespace: "bilibili", nativeId: "ss45452", segments: [[1, 1, 8, 1, "douban"]] },
  ],
};
const STALE_SIXTH: Seg[] = [
  [1, 1, 26, 1, "douban", "?"],
  [6, 1, null, 1, "douban", "NL"],
];

describe("an approval replaces a catalog entry's own season 1 (#550)", () => {
  /** An automatic approval of `segments` for an entry or collection the media already holds. */
  async function approve(media: Media, nativeId: string, segments: Seg[]) {
    const db = await setupDb();
    const mediaId = await create(db, media);
    const held = media.associations.find((a) => a.nativeId === nativeId)!;
    await db
      .insertInto("user")
      .values({
        id: "submitter-550",
        name: "Submitter",
        email: "submitter-550@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const cr = await createChangeRequest(db, {
      submitterUserId: "submitter-550",
      targetExternalKey: `media:${mediaId}`,
      namespace: held.namespace,
      nativeId,
      ...(held.namespace === "douban" ? {} : { variantDescription: nativeId }),
      segments: segments.map((s) => {
        const { episodeEnd, needsReview: _, ...rest } = stored(s);
        return { ...rest, ...(episodeEnd === null ? {} : { episodeEnd }) };
      }),
      initialStatus: "pending_evidence",
      now: NOW,
    });
    await db.transaction().execute((trx) =>
      approveChangeRequestInTransaction(trx, {
        changeRequestId: cr.id,
        reviewerUserId: null,
        reason: "conflict_auto_replaced",
        prefetchedCatalog: null,
        allowedStatuses: ["pending_evidence"],
        enforceUnlockedCheck: true,
        now: NOW,
      }),
    );
    return (await entries(db, mediaId))[nativeId];
  }

  test("锻刀大赛 第六季 is on S6 alone, its old S1 flagged or not", async () => {
    for (const flags of ["?", ""])
      expect(
        await approve(forged([[1, 1, 26, 1, "douban", flags]]), "34809222", [
          [6, 1, null, 1, "douban", "NL"],
        ]),
      ).toBe("confirmed S6 E1- @1 douban NL");
  });

  test("so is one whose season TMDB listed shorter (一路前行 第三季), or a bounded one as long", async () => {
    const media = (seasons: Media["seasons"]): Media => ({
      title: "一路前行",
      baseline: "douban",
      year: 2023,
      seasons,
      associations: [
        { namespace: "douban", nativeId: "37459364", segments: [[1, 1, 8, 1, "douban"]] },
      ],
    });
    const seasons: Media["seasons"] = [
      [1, 10, 2023],
      [2, 10, 2025],
      [3, 6, 2026],
    ];
    expect(await approve(media(seasons), "37459364", [[3, 1, null, 1, "douban", "NL"]])).toBe(
      "confirmed S3 E1- @1 douban NL",
    );
    expect(await approve(media(seasons), "37459364", [[2, 1, 10, 1, "douban", "NL"]])).toBe(
      "confirmed S2 E1-10 @1 douban NL",
    );
    // Shorter than the entry: the rest of its episodes may be elsewhere.
    expect(await approve(media(seasons), "37459364", [[3, 1, 6, 1, "douban", "NL"]])).toBe(
      "confirmed S1 E1-8 @1 douban S3 E1-6 @1 douban NL",
    );
  });

  test("an entry that spans seasons (幽游白书) keeps the ones the request doesn't name", async () => {
    const yuyu: Media = {
      title: "幽游白书",
      baseline: "tmdb",
      year: 1992,
      seasons: [
        [1, 25, 1992],
        [2, 41, 1993],
        [3, 28, 1994],
        [4, 18, 1994],
      ],
      associations: [
        {
          namespace: "douban",
          nativeId: "1465792",
          segments: [
            [1, 1, 25, 1, "tmdb"],
            [2, 1, 41, 26, "tmdb"],
            [3, 1, 28, 67, "tmdb"],
            [4, 1, 18, 95, "tmdb"],
          ],
        },
      ],
    };
    const rest = "S2 E1-41 @26 tmdb S3 E1-28 @67 tmdb S4 E1-18 @95 tmdb";
    expect(await approve(yuyu, "1465792", [[1, 1, null, 1, "tmdb", "NL"]])).toBe(
      `confirmed S1 E1- @1 tmdb NL ${rest}`,
    );
    expect(await approve(yuyu, "1465792", [[2, 1, null, 26, "tmdb", "NL"]])).toBe(
      "confirmed S1 E1-25 @1 tmdb S2 E1- @26 tmdb NL S3 E1-28 @67 tmdb S4 E1-18 @95 tmdb",
    );
  });

  test("a platform collection keeps its other season, whose positions a non-linear one doesn't take", async () => {
    const media = forged([[6, 1, 26, 1, "douban"]], {
      namespace: "bilibili",
      nativeId: "ss218520",
      segments: [[1, 1, 8, 1, "douban"]],
    });
    expect(await approve(media, "ss218520", [[5, 1, null, 1, "douban", "NL"]])).toBe(
      "confirmed S1 E1-8 @1 douban S5 E1- @1 douban NL",
    );
  });
});

describe("the season re-check drops a stale own season 1 already written (#550)", () => {
  /** One sweep of the job over the media's candidates, with Douban's answer for the entry. */
  async function recheck(db: Db, nativeId: string, title: string, year: number, count: number) {
    await enqueueCatalogSeasonRechecks(db, { now: NOW });
    const association = await db
      .selectFrom("associations")
      .select("id")
      .where("native_id", "=", nativeId)
      .executeTakeFirstOrThrow();
    const jobs = await db
      .selectFrom("background_jobs")
      .select(["id", "payload"])
      .where("job_type", "=", CATALOG_SEASON_RECHECK_JOB_TYPE)
      .execute();
    const job = jobs.find(
      (j) => (j.payload as { associationId: string }).associationId === association.id,
    );
    if (!job) return null;
    const handler = createCatalogSeasonRecheckJobHandler({
      resolveCatalogEntry: async (key) =>
        ({
          status: "found",
          target: {
            canonicalKey: key,
            type: "tv",
            snapshot: {
              title,
              originalTitle: null,
              year,
              seasons: [{ season: 1, episodeCount: count, airYear: year }],
            },
            externalIds: {},
          },
        }) as unknown as ResolveCatalogTargetResult,
    });
    return handler({ db, job, now: NOW, outbound: {} } as unknown as Parameters<typeof handler>[0]);
  }

  async function orphanDemand(db: Db, mediaId: string, parentId: string) {
    const later = new Date(NOW.getTime() + 20 * 86_400_000);
    const { id } = await db
      .insertInto("demands")
      .values({
        media_id: mediaId,
        namespace_group: "catalog",
        status: "not_found",
        not_found_count: 5,
        last_explored_at: NOW,
        next_eligible_at: later,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: mediaId,
        status: "resolved" as const,
        details: JSON.stringify({
          namespace: "imdb",
          nativeId: "tt4680444",
          otherMediaId: parentId,
          claimantMediaId: mediaId,
          autoMergeBlockedReason: "season_episode_count_mismatch",
          lastAutoMergeBlockedReason: "conflicting_catalog_association:douban",
        }),
      })
      .execute();
    return async () =>
      (
        await db
          .selectFrom("demands")
          .select("next_eligible_at")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).next_eligible_at;
  }

  test("锻刀大赛 第六季 keeps S6; the first season, due again, merges onto S1", async () => {
    const db = await setupDb();
    const parentMedia = forged(STALE_SIXTH);
    const parent = await create(db, parentMedia);
    const orphan = await create(db, FORGED_FIRST);
    const nextEligible = await orphanDemand(db, orphan, parent);
    // Before the re-check the stale segment still blocks.
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });

    expect(await recheck(db, "34809222", "锻刀大赛 第六季", 2019, 26)).toMatchObject({
      status: "completed",
      result: { outcome: "dropped_stale_own_season", season: 6, requeuedDemands: 1 },
    });
    expect((await entries(db, parent))["34809222"]).toBe("confirmed S6 E1- @1 douban NL");
    expect(await lastReason(db, "34809222")).toBe(
      `${CATALOG_SEASON_STALE_SEGMENT_REASON}: title_season: 「锻刀大赛 第六季」 (2019, 26 episodes) is season 6 of the media's douban seasons, not also its own season 1 / douban`,
    );
    expect(await nextEligible()).toEqual(NOW);

    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({ merged: true });
    expect(await entries(db, parent)).toEqual({
      "26430068": "confirmed S1 E1-8 @1 douban",
      "26765023": "confirmed S2 E1-10 @1 douban",
      "34809222": "confirmed S6 E1- @1 douban NL",
      ss45452: "confirmed S1 E1-8 @1 douban",
    });
  });

  test("another confirmed first season on the parent still blocks it", async () => {
    const db = await setupDb();
    const parentMedia = forged([[6, 1, null, 1, "douban", "NL"]], {
      namespace: "douban",
      nativeId: "99999999",
      segments: [[1, 1, 8, 1, "douban"]],
    });
    const [orphan, parent] = [await create(db, FORGED_FIRST), await create(db, parentMedia)];
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });
  });

  test("one in Douban's baseline beside TMDB's season (现在就出发 第三季), the later one flagged too", async () => {
    const db = await setupDb();
    const media = await create(db, {
      title: "现在就出发",
      baseline: "tmdb",
      year: 2023,
      seasons: [
        [1, 20, 2023],
        [2, 20, 2024],
        [3, 47, 2025],
      ],
      ids: { tmdb: "tv:231620" },
      associations: [
        {
          namespace: "douban",
          nativeId: "37407388",
          segments: [
            [1, 1, 10, 1, "douban", "?"],
            [3, 1, null, 1, "tmdb", "NL?"],
          ],
        },
      ],
    });
    expect(await recheck(db, "37407388", "现在就出发 第三季", 2025, 10)).toMatchObject({
      result: { outcome: "dropped_stale_own_season", season: 3 },
    });
    expect(await entries(db, media)).toEqual({ "37407388": "confirmed S3 E1- @1 tmdb NL ?" });
  });

  test("both segments on TMDB's seasons of TMDB-baseline media", async () => {
    const db = await setupDb();
    const media = await create(db, {
      ...forged([
        [1, 1, 26, 1, "tmdb", "?"],
        [6, 1, null, 1, "tmdb", "NL"],
      ]),
      baseline: "tmdb",
    });
    expect(await recheck(db, "34809222", "锻刀大赛 第六季", 2019, 26)).toMatchObject({
      result: { outcome: "dropped_stale_own_season", season: 6 },
    });
    expect((await entries(db, media))["34809222"]).toBe("confirmed S6 E1- @1 tmdb NL");
  });

  test("without a season in its title, the placement rules must name the later season", async () => {
    for (const [year, count, dropped] of [
      [2019, 30, true],
      [2019, 26, false],
    ] as const) {
      const db = await setupDb();
      // The entry's own segment in another baseline: the year and count rule applies to it.
      const media = await create(db, {
        ...forged([
          [1, 1, count, 1, "douban", "?"],
          [6, 1, null, 1, "tmdb", "NL"],
        ]),
        baseline: "tmdb",
        ids: {},
      });
      await recheck(db, "34809222", "铸剑师", year, count);
      expect((await entries(db, media))["34809222"]).toBe(
        `confirmed ${dropped ? "" : `S1 E1-${count} @1 douban ? `}S6 E1- @1 tmdb NL`,
      );
    }
  });

  test("a title naming another season, a locked entry, and one that spans seasons stay", async () => {
    const db = await setupDb();
    const media = await create(db, forged(STALE_SIXTH));
    expect(await recheck(db, "34809222", "锻刀大赛 第一季", 2015, 26)).toMatchObject({
      result: { outcome: "kept", reason: "title_names_other_season" },
    });
    expect((await entries(db, media))["34809222"]).toBe(
      "confirmed S1 E1-26 @1 douban ? S6 E1- @1 douban NL",
    );

    const locked = await setupDb();
    const lockedMedia = forged(STALE_SIXTH);
    lockedMedia.associations[1]!.locked = true;
    await create(locked, lockedMedia);
    expect(await recheck(locked, "34809222", "锻刀大赛 第六季", 2019, 26)).toBeNull();

    const segs = (...rows: Seg[]) => staleOwnSeasonSegment(rows.map(stored), "tmdb");
    expect(segs([1, 1, 26, 1, "tmdb", "?"], [6, 1, null, 1, "tmdb", "NL"])).toEqual({ season: 6 });
    // 我的奇怪朋友: S1 E1–12, S2 E1–12 at position 13.
    expect(segs([1, 1, 12, 1, "tmdb", "?"], [2, 1, 12, 13, "tmdb"])).toBeNull();
    // Not flagged, reaching further than the later one, or on another baseline's season.
    expect(segs([1, 1, 26, 1, "tmdb"], [6, 1, null, 1, "tmdb", "NL"])).toBeNull();
    expect(segs([1, 1, 26, 1, "tmdb", "?"], [6, 1, 20, 1, "tmdb", "NL"])).toBeNull();
    expect(segs([1, 1, 26, 1, "tmdb", "?"], [6, 1, null, 1, "douban", "NL"])).toBeNull();
  });
});
