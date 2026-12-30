import {
  approveChangeRequestInTransaction,
  DOUBAN_API,
  locateCatalogEntryPremiere,
  CATALOG_SEASON_RECHECK_JOB_TYPE,
  CATALOG_SEASON_STALE_SEGMENT_REASON,
  convergeDuplicateMedia,
  createCatalogSeasonRecheckJobHandler,
  createChangeRequest,
  enqueueCatalogSeasonRechecks,
  staleOwnSeasonSegment,
  verifyAndAutoMergeDuplicateMedia,
  type CatalogEntryPremiere,
  type ResolveCatalogTargetResult,
  type TmdbGateway,
} from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

DOUBAN_API.apiKey = "test-douban-key";
DOUBAN_API.minIntervalMs = 0;
DOUBAN_API.retryDelayMs = 0;

// Production state on 2026-12-23 of the media in #549 and #550, segments included.
type Baseline = "tmdb" | "douban";
/** season, first episode, last episode, position of the first episode, baseline, flags (NL, ?). */
type Seg = [number, number, number | null, number, Baseline, string?];
interface Assoc {
  namespace: "douban" | "bilibili" | "iqiyi" | "tencent" | "youku";
  nativeId: string;
  segments: Seg[];
  status?: "confirmed" | "seed_unconfirmed";
  locked?: boolean;
  needsReview?: boolean;
  /** The collection's variant, shared by a platform's seasons; its own by default. */
  variant?: string;
  /** Its current revision's reason, when not the one a catalog entry's first record has. */
  reason?: string;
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
  const variants = new Map<string, { id: string }>();
  for (const a of media.associations) {
    const variantKey = `${a.namespace}:${a.variant ?? a.nativeId}`;
    const variant =
      a.namespace === "douban"
        ? null
        : (variants.get(variantKey) ??
          (await db
            .insertInto("variants")
            .values({
              media_id: mediaId,
              platform: a.namespace,
              description: a.variant ?? a.nativeId,
              is_default: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()));
    if (variant) variants.set(variantKey, variant);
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
        reason: a.reason ?? "initial_catalog_target",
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
    /** Where the orphan's entry premiered on the series. */
    premiere?: CatalogEntryPremiere | null;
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
      ...(options.premiere ? { entryPremieres: { [orphan]: options.premiere } } : {}),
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

/** One sweep of the job over the media's candidates, with Douban's answer for the entry. */
async function recheck(
  db: Db,
  nativeId: string,
  title: string,
  year: number,
  count: number,
  more: {
    originalTitle?: string;
    premiereDates?: string[];
    /** The series TMDB lists: its ID, its seasons and the air dates of their episodes. */
    tmdb?: {
      id: string;
      seasons: Media["seasons"];
      episodes?: Record<number, (string | null)[]>;
    };
    /** The Douban subject the IMDb ID of the premiere season's episode 1 leads to. */
    openerSubject?: string;
  } = {},
) {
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
  const { tmdb } = more;
  const handler = createCatalogSeasonRecheckJobHandler({
    ...(tmdb && {
      tmdbGateway: {
        fetchMediaSnapshotAndExternalIds: async () => ({
          type: "tv",
          snapshot: {
            type: "tv",
            title,
            originalTitle: null,
            year,
            seasons: seasonsOf(tmdb.seasons),
          },
          externalIds: { tmdb: tmdb.id, imdb: null, tvdb: null, trakt: null },
        }),
        fetchSeasonEpisodes: async (_: string, season: number) =>
          (tmdb.episodes?.[season] ?? []).map((airDate, i) => ({
            episode: i + 1,
            title: `${i + 1}`,
            airDate,
          })),
        fetchEpisodeImdbId: async () => (more.openerSubject ? "tt0000001" : null),
      } as unknown as TmdbGateway,
    }),
    resolveCatalogEntry: async (key) =>
      ({
        status: "found",
        target: {
          canonicalKey: key,
          type: "tv",
          snapshot: {
            title,
            originalTitle: more.originalTitle ?? null,
            year,
            seasons: [{ season: 1, episodeCount: count, airYear: year }],
          },
          externalIds: {},
          premiereDates: more.premiereDates ?? [],
        },
      }) as unknown as ResolveCatalogTargetResult,
  });
  const outbound = {
    fetchExternal: async ({ url }: { url: string }) => ({
      status: 200,
      url,
      headers: {},
      body: JSON.stringify(
        new URL(url).pathname.endsWith("/desc")
          ? { html: "<td>IMDb</td><td>tt0000001</td>" }
          : { subjects: { items: [{ target_type: "movie", target_id: more.openerSubject }] } },
      ),
    }),
  };
  return handler({ db, job, now: NOW, outbound } as unknown as Parameters<typeof handler>[0]);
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

describe("the season re-check drops a stale own season 1 already written (#550)", () => {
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

const ROAD_SEASONS: Media["seasons"] = [
  [0, 2, 2023],
  [1, 10, 2023],
  [2, 10, 2025],
  [3, 8, 2026],
];
// Every collection of a platform is in its one variant.
const road = (
  namespace: Assoc["namespace"],
  nativeId: string,
  segments: Seg[],
  more: Partial<Assoc> = {},
): Assoc => ({
  namespace,
  nativeId,
  segments,
  variant: "原声",
  reason: "evidence_gate_passed",
  ...more,
});
/** 「一路前行」 030fd667 on 2026-12-24, tv:239261. */
const ROAD: Media = {
  title: "一路前行",
  originalTitle: "一路前行",
  baseline: "douban",
  year: 2023,
  seasons: ROAD_SEASONS,
  ids: { tmdb: "tv:239261" },
  associations: [
    road("bilibili", "ss341586", [[3, 1, null, 1, "tmdb", "?"]]),
    road("bilibili", "ss341636", [[2, 1, 10, 1, "douban"]]),
    { namespace: "douban", nativeId: "37021621", segments: [[2, 1, 10, 1, "douban"]] },
    road("douban", "37459364", [
      [1, 1, 8, 1, "douban", "?"],
      [3, 1, null, 1, "douban", "NL?"],
    ]),
    road("iqiyi", "5026070389621101", [[1, 1, 5, 1, "douban", "?"]]),
    road("iqiyi", "7880176475725301", [[2, 1, 10, 1, "douban"]]),
    road("tencent", "mzc002003j23q4z", [[3, 1, null, 1, "douban", "?"]]),
    road("tencent", "mzc00200cppzmz1", [[2, 1, 10, 1, "douban"]]),
    road("youku", "aace039f6d3d46998052", [[2, 1, 10, 1, "douban"]]),
    road("youku", "fecffe95fda24518b7aa", [[3, 1, null, 1, "tmdb", "?"]]),
  ],
};
/** e64a799c, its first season. */
const ROAD_FIRST: Media = {
  title: "一路前行",
  baseline: "douban",
  year: 2023,
  seasons: [[1, 10, 2023]],
  associations: [
    { namespace: "douban", nativeId: "36193769", segments: [[1, 1, 10, 1, "douban"]] },
    road("bilibili", "ss46591", [[1, 1, 10, 1, "douban"]]),
    road("iqiyi", "8955078711642601", [[1, 1, 10, 1, "douban"]]),
    road("tencent", "mzc00200lzo36xc", [[1, 1, 10, 1, "douban"]]),
  ],
};

test("一路前行: with 第三季 off S1, the first season merges in with its platforms (#550)", async () => {
  const db = await setupDb();
  const [parent, orphan] = [await create(db, ROAD), await create(db, ROAD_FIRST)];
  const matched = { matched: { namespace: "tmdb", nativeId: "tv:239261" } };
  expect(await merge(db, orphan, parent, ROAD, matched)).toMatchObject({
    merged: false,
    blockReason: "conflicting_catalog_association:douban",
  });
  expect(await recheck(db, "37459364", "一路前行 第三季", 2026, 8)).toMatchObject({
    result: { outcome: "dropped_stale_own_season", season: 3 },
  });
  expect(await merge(db, orphan, parent, ROAD, matched)).toMatchObject({ merged: true });
  // iQIYI's 「第三季」 is still flagged on S1 E1–5: the first season's collection keeps a variant of
  // its own beside it.
  expect(await entries(db, parent)).toMatchObject({
    "36193769": "confirmed S1 E1-10 @1 douban",
    "37021621": "confirmed S2 E1-10 @1 douban",
    "37459364": "confirmed S3 E1- @1 douban NL ?",
    ss46591: "confirmed S1 E1-10 @1 douban",
    "8955078711642601": "confirmed S1 E1-10 @1 douban",
    mzc00200lzo36xc: "confirmed S1 E1-10 @1 douban",
  });
});

const UNFORTUNATE_SEASONS: Media["seasons"] = [
  [1, 8, 2017],
  [2, 10, 2018],
  [3, 7, 2019],
];
const days = (date: string, count: number) => Array.from({ length: count }, () => date);
const UNFORTUNATE_TMDB = {
  id: "tv:65294",
  seasons: UNFORTUNATE_SEASONS,
  episodes: {
    1: days("2017-01-13", 8),
    2: days("2018-03-30", 10),
    3: days("2019-01-01", 7),
  },
};
/** 「雷蒙·斯尼奇的不幸历险」 4b9f1619. */
const unfortunate = (...more: Assoc[]): Media => ({
  title: "雷蒙·斯尼奇的不幸历险",
  originalTitle: "A Series of Unfortunate Events",
  baseline: "douban",
  year: 2017,
  seasons: UNFORTUNATE_SEASONS,
  ids: { tmdb: "tv:65294", imdb: "tt4834206" },
  associations: [
    { namespace: "douban", nativeId: "26995598", segments: [[1, 1, 8, 1, "douban", "?"]] },
    { namespace: "douban", nativeId: "27011468", segments: [[3, 1, 7, 1, "douban"]] },
    ...more,
  ],
});

describe("a later season its title and premiere name leaves S1 at a near count (#550)", () => {
  const SECOND = {
    originalTitle: "A Series of Unfortunate Events Season 2",
    premiereDates: ["2018-03-30"],
    tmdb: UNFORTUNATE_TMDB,
  };

  test("雷蒙·斯尼奇的不幸历险 第二季 covers S2, flagged; the first season merges onto S1", async () => {
    const db = await setupDb();
    const parentMedia = unfortunate();
    const parent = await create(db, parentMedia);
    const orphan = await create(db, {
      title: "雷蒙·斯尼奇的不幸历险 第一季",
      originalTitle: "A Series of Unfortunate Events Season 1",
      baseline: "douban",
      year: 2017,
      seasons: [[1, 8, 2017]],
      associations: [
        { namespace: "douban", nativeId: "26253566", segments: [[1, 1, 8, 1, "douban"]] },
      ],
    });
    const nextEligible = await orphanDemand(db, orphan, parent);
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({
      blockReason: "conflicting_catalog_association:douban",
    });
    expect(
      await recheck(db, "26995598", "雷蒙·斯尼奇的不幸历险 第二季", 2018, 8, SECOND),
    ).toMatchObject({
      result: {
        outcome: "moved",
        placed: { season: 2, rule: "split_episodes" },
        requeuedDemands: 1,
      },
    });
    expect((await entries(db, parent))["26995598"]).toBe("confirmed S2 E1-10 @1 douban NL ?");
    expect(await lastReason(db, "26995598")).toContain(
      "premiered 2018-03-30, TMDB S2 E1 aired 2018-03-30",
    );
    expect(await nextEligible()).toEqual(NOW);
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({ merged: true });
    expect(await entries(db, parent)).toEqual({
      "26253566": "confirmed S1 E1-8 @1 douban",
      "26995598": "confirmed S2 E1-10 @1 douban NL ?",
      "27011468": "confirmed S3 E1-7 @1 douban",
    });
  });

  type More = NonNullable<Parameters<typeof recheck>[5]>;
  const cases: Array<[string, Media, [string, number, number], More]> = [
    [
      "a premiere on another day",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      { ...SECOND, premiereDates: ["2018-05-30"] },
    ],
    [
      "no premiere date",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      { ...SECOND, premiereDates: [] },
    ],
    [
      "a premiere on another season than the title's",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      { ...SECOND, premiereDates: ["2019-01-01"] },
    ],
    [
      "an original title naming another season",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      { ...SECOND, originalTitle: "A Series of Unfortunate Events Season 3" },
    ],
    [
      "only a bare number",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险2", 2018, 8],
      { ...SECOND, originalTitle: undefined },
    ],
    ["another year", unfortunate(), ["雷蒙·斯尼奇的不幸历险 第二季", 2017, 8], SECOND],
    ["half as many again", unfortunate(), ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 6], SECOND],
    [
      "seasons that are not TMDB's",
      unfortunate(),
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      {
        ...SECOND,
        tmdb: {
          ...UNFORTUNATE_TMDB,
          seasons: [[1, 9, 2017], ...UNFORTUNATE_SEASONS.slice(1)],
        },
      },
    ],
    [
      "media without the series' TMDB ID",
      { ...unfortunate(), ids: {} },
      ["雷蒙·斯尼奇的不幸历险 第二季", 2018, 8],
      SECOND,
    ],
  ];
  test.each(cases)("%s leaves it", async (_, media, [title, year, count], more) => {
    const db = await setupDb();
    const id = await create(db, media);
    expect(await recheck(db, "26995598", title, year, count, more)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });
    expect((await entries(db, id))["26995598"]).toBe("confirmed S1 E1-8 @1 douban ?");
  });

  test("a part of a season goes by the parts rule alone, which leaves it (#548)", async () => {
    const db = await setupDb();
    const id = await create(db, unfortunate());
    expect(
      await recheck(db, "26995598", "雷蒙·斯尼奇的不幸历险 第二季 Part.2", 2018, 8, {
        ...SECOND,
        originalTitle: undefined,
      }),
    ).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("part_premiere_mismatch"),
    });
    expect((await entries(db, id))["26995598"]).toBe("confirmed S1 E1-8 @1 douban ?");
  });

  test("another entry on S2 keeps it out", async () => {
    const db = await setupDb();
    const id = await create(
      db,
      unfortunate({
        namespace: "douban",
        nativeId: "99999999",
        segments: [[2, 1, 10, 1, "douban"]],
      }),
    );
    expect(
      await recheck(db, "26995598", "雷蒙·斯尼奇的不幸历险 第二季", 2018, 8, SECOND),
    ).toMatchObject({
      status: "failed",
      errorMessage: expect.stringContaining("catalog_season_recheck_blocked"),
    });
    expect((await entries(db, id))["26995598"]).toBe("confirmed S1 E1-8 @1 douban ?");
  });
});

const SENSE8_SEASONS: Media["seasons"] = [
  [1, 12, 2015],
  [2, 12, 2016],
];
/** tv:61664's S2: 「圣诞特别篇」, ten episodes released at once, the finale a year later. */
const SENSE8_SECOND = ["2016-12-23", ...days("2017-05-05", 10), "2018-06-08"];
/** 「超感猎杀」 c16e7428 on 2026-12-30, built from its 第二季. */
const sense8 = (more: Partial<Media> = {}, ...entries: Assoc[]): Media => ({
  title: "超感猎杀",
  originalTitle: "Sense8",
  baseline: "douban",
  year: 2015,
  seasons: SENSE8_SEASONS,
  ids: { tmdb: "tv:61664", imdb: "tt2431438" },
  associations: [
    { namespace: "douban", nativeId: "26588239", segments: [[1, 1, 10, 1, "douban", "?"]] },
    ...entries,
  ],
  ...more,
});

describe("a later season TMDB opens with a special leaves S1 for its own episodes (#626)", () => {
  type More = NonNullable<Parameters<typeof recheck>[5]>;
  const tmdb = (second: (string | null)[] = SENSE8_SECOND, seasons = SENSE8_SEASONS) => ({
    id: "tv:61664",
    seasons,
    episodes: { 1: days("2015-06-05", 12), 2: second },
  });
  const SECOND: More = {
    originalTitle: "Sense8 Season 2",
    premiereDates: ["2017-05-05"],
    tmdb: tmdb(),
    // 「超感猎杀：圣诞特别篇」 (2016), a film on Douban.
    openerSubject: "26926703",
  };
  const TITLE = "超感猎杀 第二季";

  test("超感猎杀 第二季 is S2 E2–11; the first season, due again, merges onto S1", async () => {
    const db = await setupDb();
    const parentMedia = sense8();
    const parent = await create(db, parentMedia);
    const orphan = await create(db, {
      title: "超感猎杀 第一季",
      originalTitle: "Sense8 Season 1",
      baseline: "douban",
      year: 2015,
      seasons: [[1, 12, 2015]],
      associations: [
        { namespace: "douban", nativeId: "23011215", segments: [[1, 1, 12, 1, "douban"]] },
      ],
    });
    const nextEligible = await orphanDemand(db, orphan, parent);
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });
    expect(await recheck(db, "26588239", TITLE, 2017, 10, SECOND)).toMatchObject({
      status: "completed",
      result: {
        outcome: "moved",
        placed: { season: 2, rule: "named_season_after_opener" },
        premiere: { season: 2, firstEpisode: 2, imdbConflict: "26926703" },
        requeuedDemands: 1,
      },
    });
    expect((await entries(db, parent))["26588239"]).toBe("confirmed S2 E2-11 @1 douban");
    expect(await lastReason(db, "26588239")).toContain(
      "premiered 2017-05-05, TMDB S2 E2 aired 2017-05-05: 「超感猎杀 第二季」 (2017, 10 episodes) is E2–11 of season 2",
    );
    expect(await nextEligible()).toEqual(NOW);
    expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({ merged: true });
    expect(await entries(db, parent)).toEqual({
      "23011215": "confirmed S1 E1-12 @1 douban",
      "26588239": "confirmed S2 E2-11 @1 douban",
    });
  });

  test("without a finale after its batch it still ends at the season's last episode", async () => {
    const db = await setupDb();
    const seasons: Media["seasons"] = [
      [1, 12, 2015],
      [2, 11, 2016],
    ];
    const id = await create(db, sense8({ seasons }));
    await recheck(db, "26588239", TITLE, 2017, 10, {
      ...SECOND,
      tmdb: tmdb(SENSE8_SECOND.slice(0, 11), seasons),
    });
    expect((await entries(db, id))["26588239"]).toBe("confirmed S2 E2-11 @1 douban");
  });

  const other = (second: (string | null)[]): More => ({ ...SECOND, tmdb: tmdb(second) });
  const cases: Array<[string, [string, number, number], More, Media?]> = [
    ["one episode fewer than the batch", [TITLE, 2017, 9], SECOND],
    ["one episode more, the finale's", [TITLE, 2017, 11], SECOND],
    ["another year", [TITLE, 2016, 10], SECOND],
    ["a title naming another season", ["超感猎杀 第三季", 2017, 10], SECOND],
    [
      "an original title naming another season",
      [TITLE, 2017, 10],
      { ...SECOND, originalTitle: "Sense8 Season 3" },
    ],
    ["only a bare number", ["超感猎杀2", 2017, 10], { ...SECOND, originalTitle: undefined }],
    ["no premiere date", [TITLE, 2017, 10], { ...SECOND, premiereDates: [] }],
    [
      "episodes that run on into the season's rest",
      [TITLE, 2017, 10],
      other(["2016-12-23", ...days("2017-05-05", 10), "2017-05-12"]),
    ],
    [
      "an opener right before the batch",
      [TITLE, 2017, 10],
      other(["2017-04-28", ...days("2017-05-05", 10), "2018-06-08"]),
    ],
    [
      "a break inside the batch",
      [TITLE, 2017, 10],
      other(["2016-12-23", ...days("2017-05-05", 5), ...days("2017-09-05", 5), "2018-06-08"]),
    ],
    [
      "an undated finale",
      [TITLE, 2017, 10],
      other(["2016-12-23", ...days("2017-05-05", 10), null]),
    ],
    [
      "an undated opener",
      [TITLE, 2017, 10],
      other([null, ...days("2017-05-05", 10), "2018-06-08"]),
    ],
    [
      "a premiere on episode 3",
      [TITLE, 2017, 10],
      other(["2016-12-23", "2016-12-24", ...days("2017-05-05", 10)]),
    ],
    ["episodes TMDB lists only in part", [TITLE, 2017, 10], other(SENSE8_SECOND.slice(0, 11))],
    [
      "another season of the entry's year and count",
      [TITLE, 2017, 10],
      { ...SECOND, tmdb: tmdb(SENSE8_SECOND, [...SENSE8_SEASONS, [3, 10, 2017]]) },
    ],
    [
      "seasons that are not TMDB's",
      [TITLE, 2017, 10],
      {
        ...SECOND,
        tmdb: tmdb(SENSE8_SECOND, [
          [1, 13, 2015],
          [2, 12, 2016],
        ]),
      },
    ],
    [
      "media without the series' TMDB ID",
      [TITLE, 2017, 10],
      SECOND,
      sense8({ ids: { imdb: "tt2431438" } }),
    ],
  ];
  test.each(cases)("%s leaves it", async (_, [title, year, count], more, media = sense8()) => {
    const db = await setupDb();
    const segments: Seg[] = [[1, 1, count, 1, "douban", "?"]];
    const id = await create(db, {
      ...media,
      associations: [{ ...media.associations[0]!, segments }],
    });
    expect(await recheck(db, "26588239", title, year, count, more)).toMatchObject({
      status: "completed",
      result: { outcome: "kept", reason: "no_single_season" },
    });
    expect((await entries(db, id))["26588239"]).toBe(`confirmed S1 E1-${count} @1 douban ?`);
  });

  test("an entry mapped only in part stays", async () => {
    const db = await setupDb();
    const media = sense8();
    media.associations[0]!.segments = [[1, 1, 8, 1, "douban", "?"]];
    const id = await create(db, media);
    expect(await recheck(db, "26588239", TITLE, 2017, 10, SECOND)).toMatchObject({
      result: { outcome: "kept" },
    });
    expect((await entries(db, id))["26588239"]).toBe("confirmed S1 E1-8 @1 douban ?");
  });

  test.each([undefined, "26588239"])(
    "an opener Douban isn't known to file apart (%s) waits for the next check",
    async (openerSubject) => {
      const db = await setupDb();
      const id = await create(db, sense8());
      expect(
        await recheck(db, "26588239", TITLE, 2017, 10, { ...SECOND, openerSubject }),
      ).toMatchObject({
        status: "failed",
        errorMessage: "catalog_season_recheck_opener_unverified: S2 E1",
      });
      expect((await entries(db, id))["26588239"]).toBe("confirmed S1 E1-10 @1 douban ?");
    },
  );

  test("another entry on those episodes keeps it out; one on the opener does not", async () => {
    for (const [segment, moves] of [
      [[2, 1, 12, 1, "douban"], false],
      [[2, 1, 1, 1, "douban"], true],
    ] as [Seg, boolean][]) {
      const db = await setupDb();
      const id = await create(
        db,
        sense8({}, { namespace: "douban", nativeId: "99999999", segments: [segment] }),
      );
      expect(await recheck(db, "26588239", TITLE, 2017, 10, SECOND)).toMatchObject(
        moves
          ? { status: "completed", result: { outcome: "moved" } }
          : {
              status: "failed",
              errorMessage: expect.stringContaining("catalog_season_recheck_blocked"),
            },
      );
      expect((await entries(db, id))["26588239"]).toBe(
        moves ? "confirmed S2 E2-11 @1 douban" : "confirmed S1 E1-10 @1 douban ?",
      );
    }
  });
});

const CHALLENGE_SEASONS: Media["seasons"] = [
  [1, 10, 2023],
  [2, 9, 2025],
];
/** 「鱿鱼游戏：真人挑战赛」 c84646f2, first built from its unreleased 第三季. */
const challenge = (third: Partial<Assoc> = {}, more: Partial<Media> = {}): Media => ({
  title: "鱿鱼游戏：真人挑战赛",
  originalTitle: "Squid Game: The Challenge",
  baseline: "douban",
  year: 2023,
  seasons: CHALLENGE_SEASONS,
  ids: { tmdb: "tv:204082", imdb: "tt28104766" },
  associations: [
    { namespace: "douban", nativeId: "36678284", segments: [[2, 1, 9, 1, "douban"]] },
    {
      namespace: "douban",
      nativeId: "37430809",
      segments: [[1, 1, null, 1, "douban", "?"]],
      ...third,
    },
  ],
  ...more,
});

describe("an unreleased season TMDB doesn't list yet leaves S1 (#550)", () => {
  const THIRD = {
    originalTitle: "Squid Game: The Challenge Season 3",
    tmdb: { id: "tv:204082", seasons: CHALLENGE_SEASONS },
  };
  const TITLE = "鱿鱼游戏：真人挑战赛 第三季";

  test.each([2026, 2027])(
    "鱿鱼游戏：真人挑战赛 第三季 (%i, 0 集) is S3, flagged; the first season merges onto S1",
    async (year) => {
      const db = await setupDb();
      const parentMedia = challenge();
      const parent = await create(db, parentMedia);
      const orphan = await create(db, {
        title: "鱿鱼游戏：真人挑战赛 第一季",
        originalTitle: "Squid Game: The Challenge Season 1",
        baseline: "douban",
        year: 2023,
        seasons: [[1, 10, 2023]],
        associations: [
          { namespace: "douban", nativeId: "35930261", segments: [[1, 1, 10, 1, "douban"]] },
        ],
      });
      const nextEligible = await orphanDemand(db, orphan, parent);
      expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({
        blockReason: "conflicting_catalog_association:douban",
      });
      expect(await recheck(db, "37430809", TITLE, year, 0, THIRD)).toMatchObject({
        result: { outcome: "moved", placed: { season: 3 }, requeuedDemands: 1 },
      });
      expect(await lastReason(db, "37430809")).toContain("is season 3");
      expect(await nextEligible()).toEqual(NOW);
      expect(await merge(db, orphan, parent, parentMedia)).toMatchObject({ merged: true });
      expect(await entries(db, parent)).toEqual({
        "35930261": "confirmed S1 E1-10 @1 douban",
        "36678284": "confirmed S2 E1-9 @1 douban",
        "37430809": "confirmed S3 E1- @1 douban ?",
      });
    },
  );

  type More = NonNullable<Parameters<typeof recheck>[5]>;
  const cases: Array<[string, Media, [string, number, number], More?]> = [
    ["an entry with episodes", challenge(), [TITLE, 2026, 9]],
    ["a year already past", challenge({}, { seasons: CHALLENGE_SEASONS }), [TITLE, 2025, 0]],
    ["a season after a gap", challenge(), ["鱿鱼游戏：真人挑战赛 第四季", 2027, 0]],
    [
      "a bare number",
      challenge(),
      ["鱿鱼游戏：真人挑战赛3", 2027, 0],
      { originalTitle: undefined },
    ],
    ["a premiere already past", challenge(), [TITLE, 2026, 0], { premiereDates: ["2026-12-01"] }],
    ["an approved segment", challenge({ reason: "evidence_gate_passed" }), [TITLE, 2027, 0]],
    ["a bounded segment", challenge({ segments: [[1, 1, 9, 1, "douban", "?"]] }), [TITLE, 2027, 0]],
    [
      "seasons that are not TMDB's",
      challenge(),
      [TITLE, 2027, 0],
      {
        tmdb: {
          id: "tv:204082",
          seasons: [
            [1, 10, 2023],
            [2, 10, 2025],
          ],
        },
      },
    ],
    [
      "a third season TMDB already lists",
      challenge(),
      [TITLE, 2027, 0],
      { tmdb: { id: "tv:204082", seasons: [...CHALLENGE_SEASONS, [3, 10, 2027]] } },
    ],
    ["media without the series' TMDB ID", challenge({}, { ids: {} }), [TITLE, 2027, 0]],
  ];
  test.each(cases)("%s leaves it", async (_, media, [title, year, count], more) => {
    const db = await setupDb();
    const id = await create(db, media);
    const before = await entries(db, id);
    expect(await recheck(db, "37430809", title, year, count, { ...THIRD, ...more })).toMatchObject({
      status: "completed",
      result: { outcome: "kept" },
    });
    expect(await entries(db, id)).toEqual(before);
  });

  test("once TMDB lists the season, it stays there", async () => {
    const db = await setupDb();
    const seasons: Media["seasons"] = [...CHALLENGE_SEASONS, [3, 9, 2027]];
    const id = await create(
      db,
      challenge({ segments: [[3, 1, null, 1, "douban", "?"]] }, { seasons }),
    );
    await recheck(db, "37430809", TITLE, 2027, 9, {
      ...THIRD,
      tmdb: { id: "tv:204082", seasons },
    });
    expect((await entries(db, id))["37430809"]).toBe("confirmed S3 E1- @1 douban ?");
  });
});

describe("an entry that is exactly its series' first air batch displaces the seed (#549)", () => {
  // tv:203737's S1 as TMDB dates it: three seasons numbered on in one.
  const OSHI_DATES = [
    ...["04-12", "04-19", "04-26", "05-03", "05-10", "05-17", "05-24"].map((d) => `2023-${d}`),
    ...["06-07", "06-14", "06-21", "06-28"].map((d) => `2023-${d}`),
    ...["07-03", "07-10", "07-17", "07-24", "07-31", "08-07", "08-14"].map((d) => `2024-${d}`),
    ...["08-21", "08-28", "09-11", "09-18", "09-25", "10-06"].map((d) => `2024-${d}`),
    ...["01-14", "01-21", "01-28", "02-04", "02-11", "02-18"].map((d) => `2026-${d}`),
    ...["02-25", "03-04", "03-11", "03-18", "03-25"].map((d) => `2026-${d}`),
  ];
  const premiereOn = (dates: (string | null)[], date = "2023-04-12") =>
    locateCatalogEntryPremiere(
      [date],
      new Map([[1, dates.map((airDate, i) => ({ episode: i + 1, airDate, title: `${i + 1}` }))]]),
      NOW.getTime(),
    );
  const OSHI: Media = {
    title: "【我推的孩子】",
    originalTitle: "【推しの子】",
    baseline: "tmdb",
    year: 2023,
    seasons: [
      [0, 2, 2023],
      [1, 35, 2023],
    ],
    ids: { tmdb: "tv:203737", imdb: "tt21030032" },
    // 「【我推的孩子】 第三季」 (2026), really E25–35.
    associations: [seeded("37066636", { segments: [[1, 1, null, 1, "tmdb"]] })],
  };
  const oshiOrphan = (more: Partial<Media> = {}, count = 11): Media => ({
    title: "【我推的孩子】",
    originalTitle: "【推しの子】",
    baseline: "douban",
    year: 2023,
    seasons: [[1, count, 2023]],
    associations: [
      { namespace: "douban", nativeId: "35936775", segments: [[1, 1, count, 1, "douban"]] },
    ],
    ...more,
  });

  test("【我推的孩子】 (11 集) is S1 E1–11 of 35", async () => {
    expect(OSHI_DATES).toHaveLength(35);
    const premiere = premiereOn(OSHI_DATES);
    expect(premiere).toMatchObject({ season: 1, firstEpisode: 1, firstBatchEpisodes: 11 });
    const db = await setupDb();
    const [orphan, parent] = [await create(db, oshiOrphan()), await create(db, OSHI)];
    expect(await merge(db, orphan, parent, OSHI, { premiere })).toMatchObject({ merged: true });
    expect(await entries(db, parent)).toEqual({
      "35936775": "confirmed S1 E1-11 @1 tmdb",
      "37066636": "delisted",
    });
  });

  const withConfirmed: Media = {
    ...OSHI,
    associations: [{ ...OSHI.associations[0]!, status: "confirmed" }],
  };
  const cases: Array<[string, Media, Media, CatalogEntryPremiere | null, Media["seasons"]?]> = [
    ["no premiere", oshiOrphan(), OSHI, null],
    ["a premiere on a later batch", oshiOrphan(), OSHI, premiereOn(OSHI_DATES, "2024-07-03")],
    ["a break after another count", oshiOrphan({}, 9), OSHI, premiereOn(OSHI_DATES)],
    [
      "no break between the seasons",
      oshiOrphan(),
      OSHI,
      premiereOn(
        OSHI_DATES.map((_, i) =>
          new Date(Date.UTC(2023, 3, 12 + 7 * i)).toISOString().slice(0, 10),
        ),
      ),
    ],
    [
      "an undated episode in the batch",
      oshiOrphan(),
      OSHI,
      premiereOn(OSHI_DATES.map((d, i) => (i === 5 ? null : d))),
    ],
    [
      "a title naming a second part",
      oshiOrphan({ title: "【我推的孩子】（下）" }),
      OSHI,
      premiereOn(OSHI_DATES),
    ],
    [
      "a title ending in a number",
      oshiOrphan({ title: "【我推的孩子】2" }),
      OSHI,
      premiereOn(OSHI_DATES),
    ],
    ["a confirmed entry on the parent", oshiOrphan(), withConfirmed, premiereOn(OSHI_DATES)],
    [
      "a second season on TMDB",
      oshiOrphan(),
      OSHI,
      premiereOn(OSHI_DATES),
      [...OSHI.seasons, [2, 12, 2027]],
    ],
  ];
  test.each(cases)("%s blocks it as before", async (_, orphan, parent, premiere, tmdbSeasons) => {
    const db = await setupDb();
    const [orphanId, parentId] = [await create(db, orphan), await create(db, parent)];
    const before = await entries(db, parentId);
    expect(
      await merge(db, orphanId, parentId, parent, {
        premiere,
        ...(tmdbSeasons ? { tmdbSeasons } : {}),
      }),
    ).toMatchObject({
      merged: false,
      blockReason: "conflicting_catalog_association:douban",
    });
    expect(await entries(db, parentId)).toEqual(before);
  });
});
