import {
  approveChangeRequestInTransaction,
  convergeDuplicateMedia,
  createChangeRequest,
  verifyAndAutoMergeDuplicateMedia,
  type CatalogEntryPremiere,
  type TmdbGateway,
  type TmdbSeasonStructure,
} from "@media-ref/core";
import type { Db, JsonObject } from "@media-ref/db";
import { createTestDb } from "@media-ref/db/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";

// Production state on 2026-12-22 of the media in #540, #542 and #543, segments included.
type Baseline = "tmdb" | "douban";
/** season, first episode, last episode, position of the first episode, baseline, non-linear. */
type Seg = [number, number, number | null, number, Baseline, boolean?];
interface Assoc {
  namespace: "douban" | "bilibili" | "youku" | "iqiyi" | "tencent" | "mgtv";
  nativeId: string;
  segments: Seg[];
  status?: "confirmed" | "seed_unconfirmed";
  variant?: string;
}
interface Media {
  title: string;
  originalTitle?: string;
  baseline: Baseline;
  year: number;
  /** season, episode count, air year. */
  seasons: Array<[number, number, number | null]>;
  associations: Assoc[];
  ids?: Partial<Record<"tmdb" | "imdb" | "tvdb", string>>;
}
const NOW = new Date("2026-12-23T01:00:00Z");
const seasonsOf = (rows: Media["seasons"]) =>
  rows.map(([season, episodeCount, airYear]) => ({ season, episodeCount, airYear }));

async function setupDb() {
  const handle = await createTestDb();
  onTestFinished(() => handle.cleanup());
  return handle.writeDb;
}

async function addAssociation(db: Db, mediaId: string, a: Assoc, variants: Map<string, string>) {
  let variantId: string | null = null;
  if (a.namespace !== "douban") {
    const key = `${a.namespace}:${a.variant ?? "standard"}`;
    variantId = variants.get(key) ?? null;
    if (!variantId) {
      const variant = await db
        .insertInto("variants")
        .values({
          media_id: mediaId,
          platform: a.namespace,
          description: a.variant ?? "standard",
          is_default: !a.variant,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      variantId = variant.id;
      variants.set(key, variantId);
    }
  }
  const association = await db
    .insertInto("associations")
    .values({
      media_id: mediaId,
      variant_id: variantId,
      namespace: a.namespace,
      native_id: a.nativeId,
      status: a.status ?? "confirmed",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (a.segments.length > 0)
    await db
      .insertInto("segments")
      .values(
        a.segments.map(([season, start, end, position, baseline, nonLinear]) => ({
          association_id: association.id,
          season,
          episode_start: start,
          episode_end: end,
          target_episode_start: position,
          baseline,
          non_linear: nonLinear ?? false,
        })),
      )
      .execute();
}

async function create(db: Db, media: Media) {
  const row = await db
    .insertInto("media")
    .values({
      type: "tv",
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
        media_id: row.id,
        namespace: namespace as "tmdb",
        native_id: nativeId,
        is_external_id: true,
        status: "confirmed",
        source: "agent",
      })
      .execute();
  const variants = new Map<string, string>();
  for (const a of media.associations) await addAssociation(db, row.id, a, variants);
  return row.id;
}

/** Active segments by native ID: 「S3 E1-5 @2 douban」, 「NL」 non-linear, 「?」 flagged for review. */
async function segments(db: Db, mediaId: string) {
  const rows = await db
    .selectFrom("associations as a")
    .innerJoin("segments as s", "s.association_id", "a.id")
    .select([
      "a.native_id",
      "s.season",
      "s.episode_start",
      "s.episode_end",
      "s.target_episode_start",
      "s.baseline",
      "s.non_linear",
      "s.needs_review",
    ])
    .where("a.media_id", "=", mediaId)
    .where("a.status", "!=", "delisted")
    .orderBy("s.season")
    .orderBy("s.episode_start")
    .execute();
  const out: Record<string, string[]> = {};
  for (const r of rows)
    (out[r.native_id] ??= []).push(
      `S${r.season} E${r.episode_start}-${r.episode_end ?? ""} @${r.target_episode_start} ${r.baseline}` +
        `${r.non_linear ? " NL" : ""}${r.needs_review ? " ?" : ""}`,
    );
  return out;
}

const mediaRow = (db: Db, id: string) =>
  db
    .selectFrom("media")
    .select(["baseline", "seasons", "merged_into_media_id"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

const single = (
  title: string,
  nativeId: string,
  year: number,
  episodes: number,
  more: Partial<Media> = {},
): Media => ({
  title,
  baseline: "douban",
  year,
  seasons: [[1, episodes, year]],
  associations: [{ namespace: "douban", nativeId, segments: [[1, 1, episodes, 1, "douban"]] }],
  ...more,
});
const withAssociations = (media: Media, ...more: Assoc[]): Media => ({
  ...media,
  associations: [...media.associations, ...more],
});

function mergeWith(structure: TmdbSeasonStructure, title: string) {
  return (
    db: Db,
    orphan: string,
    parent: string,
    matched: { namespace: string; nativeId: string } | null = {
      namespace: "tmdb",
      nativeId: structure.nativeId,
    },
  ) =>
    verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphan,
      mediaIdB: parent,
      actorUserId: null,
      reason: "exploration_external_id_match",
      extraTitlesByMediaId: new Map([[orphan, [title]]]),
      targetTmdbSeasons: structure,
      matchedExternalId: matched,
      now: NOW,
    });
}

async function expectApart(db: Db, orphan: string, parent: string, before: unknown) {
  expect((await mediaRow(db, orphan)).merged_into_media_id).toBeNull();
  expect([
    await mediaRow(db, parent),
    await segments(db, parent),
    await segments(db, orphan),
  ]).toEqual(before);
}
const stateOf = async (db: Db, orphan: string, parent: string) => [
  await mediaRow(db, parent),
  await segments(db, parent),
  await segments(db, orphan),
];

describe("segments the review agent approved place the entry in the merge (#540)", () => {
  const NO9_SEASONS: Media["seasons"] = [
    [0, 3, 2016],
    [1, 6, 2014],
    [2, 6, 2015],
    [3, 5, 2017],
    [4, 6, 2018],
    [5, 6, 2020],
    [6, 6, 2021],
    [7, 6, 2022],
    [8, 6, 2022],
    [9, 6, 2024],
  ];
  const NO9: Media = {
    title: "9号秘事",
    originalTitle: "Inside No. 9",
    baseline: "douban",
    year: 2014,
    seasons: NO9_SEASONS,
    ids: { tmdb: "tv:61746", imdb: "tt2674806" },
    associations: [
      ["20452350", 1],
      ["26341777", 2],
      ["26961208", 4],
      ["30142227", 5],
      ["34988709", 6],
      ["34988710", 7],
      ["35919996", 8],
      ["35919997", 9],
    ].map(([nativeId, season]) => ({
      namespace: "douban",
      nativeId: String(nativeId),
      segments: [[Number(season), 1, 6, 1, "douban"]],
    })),
  };
  const NO9_THIRD = withAssociations(
    single("9号秘事 第三季", "26647711", 2016, 6, { originalTitle: "Inside No. 9 Season 3" }),
    { namespace: "bilibili", nativeId: "ss34932", segments: [[1, 1, 3, 1, "douban"]] },
    { namespace: "youku", nativeId: "1ec0b575d30511e6b9bb", segments: [[1, 1, 3, 1, "douban"]] },
  );
  const NO9_REASONS = [
    "year_mismatch",
    "segment_year_mismatch",
    "target_episode_start_mismatch",
    "segment_episode_count_mismatch",
  ];

  // The parent's S1, S6 … S25 as TMDB lists them; the seasons between don't matter here.
  const POKEMON_SEASONS: Media["seasons"] = [
    [1, 82, 1997],
    [6, 40, 2002],
    [17, 48, 2013],
    [18, 45, 2014],
    [19, 49, 2015],
    [20, 43, 2016],
    [25, 57, 2021],
  ];
  const POKEMON: Media = {
    title: "宝可梦",
    originalTitle: "ポケットモンスター",
    baseline: "tmdb",
    year: 1997,
    seasons: POKEMON_SEASONS,
    ids: { tmdb: "tv:60572", imdb: "tt0168366" },
    associations: [
      { namespace: "douban", nativeId: "4925435", segments: [[1, 1, 144, 1, "douban"]] },
      { namespace: "douban", nativeId: "24845534", segments: [[17, 1, 92, 1, "tmdb"]] },
      { namespace: "douban", nativeId: "26909366", segments: [[20, 1, 146, 1, "tmdb"]] },
    ],
  };
  const XYZ = withAssociations(
    single("精灵宝可梦XY&Z", "30328915", 2015, 47, { originalTitle: "ポケットモンスター XY&Z" }),
    { namespace: "bilibili", nativeId: "ss5692", segments: [[1, 1, 47, 1, "douban"]] },
  );

  interface Request {
    parent: Media;
    orphan: Media;
    segments: Seg[];
    reasons: string[];
    /** The review agent's verdict; null when it didn't review the request. */
    verdict?: "approve" | null;
    pending?: { namespace: "youku"; nativeId: string; segments: Seg[] };
    /** TMDB's seasons where the parent lists others. */
    tmdbSeasons?: Media["seasons"];
    /** What another writer confirmed after the request was submitted. */
    later?: { parentEntry?: Assoc; orphanTmdb?: string; segments?: Seg[] };
    /** TMDB's season names, and where the entry premiered on the series (ADR 0009). */
    seasonNames?: Record<number, string>;
    premiere?: CatalogEntryPremiere;
  }
  const NO9_REQUEST: Request = {
    parent: NO9,
    orphan: NO9_THIRD,
    segments: [[3, 1, 5, 2, "douban"]],
    reasons: NO9_REASONS,
  };
  const XYZ_REQUEST: Request = {
    parent: POKEMON,
    orphan: XYZ,
    segments: [[19, 1, 47, 1, "tmdb"]],
    reasons: ["title_mismatch"],
  };

  async function approve(request: Request) {
    const db = await setupDb();
    const parent = await create(db, request.parent);
    const orphan = await create(db, request.orphan);
    const userId = "submitter-540";
    await db
      .insertInto("user")
      .values({
        id: userId,
        name: "Submitter",
        email: "submitter-540@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const toInput = (segs: Seg[]) =>
      segs.map(([season, start, end, position, baseline, nonLinear]) => ({
        season,
        episodeStart: start,
        ...(end === null ? {} : { episodeEnd: end }),
        targetEpisodeStart: position,
        baseline,
        nonLinear: nonLinear ?? false,
      }));
    if (request.pending)
      await createChangeRequest(db, {
        submitterUserId: userId,
        targetExternalKey: `media:${orphan}`,
        namespace: request.pending.namespace,
        nativeId: request.pending.nativeId,
        variantDescription: "clips",
        segments: toInput(request.pending.segments),
        initialStatus: "needs_review",
        now: NOW,
      });
    const entry = request.orphan.associations[0]!;
    const cr = await createChangeRequest(db, {
      submitterUserId: userId,
      targetExternalKey: `tmdb:${request.parent.ids!.tmdb}`,
      namespace: "douban",
      nativeId: entry.nativeId,
      segments: toInput(request.segments),
      initialStatus: "needs_review",
      now: NOW,
    });
    expect(cr.mediaId).toBe(parent);
    const { parentEntry, orphanTmdb, segments: laterSegments } = request.later ?? {};
    if (parentEntry) await addAssociation(db, parent, parentEntry, new Map());
    if (orphanTmdb)
      await db
        .insertInto("associations")
        .values({
          media_id: orphan,
          namespace: "tmdb",
          native_id: orphanTmdb,
          is_external_id: true,
          status: "confirmed",
        })
        .execute();
    if (laterSegments)
      await db
        .updateTable("change_requests")
        .set({
          segments: JSON.stringify(
            laterSegments.map(([season, start, end, position, baseline, nonLinear]) => ({
              season,
              episodeStart: start,
              episodeEnd: end,
              targetEpisodeStart: position,
              baseline,
              nonLinear: nonLinear ?? false,
              needsReview: false,
            })),
          ),
        })
        .where("id", "=", cr.id)
        .execute();
    const evidence: JsonObject = {
      collection: {
        title: request.orphan.title,
        originalTitle: request.orphan.originalTitle ?? null,
        year: request.orphan.year,
        mediaType: "tv",
        aliases: [],
      },
      ...(request.verdict === null
        ? {}
        : {
            reviewAgent: {
              verdict: "approve",
              concluded: "approve",
              reasons: request.reasons.map((code) => ({ code, reason: "已逐项核实" })),
            },
          }),
    };
    const before = await stateOf(db, orphan, parent);
    const run = () =>
      db.transaction().execute((trx) =>
        approveChangeRequestInTransaction(trx, {
          changeRequestId: cr.id,
          reviewerUserId: null,
          evidence,
          prefetchedCatalog: null,
          targetTmdbSeasons: {
            nativeId: request.parent.ids!.tmdb!,
            seasons: seasonsOf(request.tmdbSeasons ?? request.parent.seasons),
            titles: [request.parent.title, request.parent.originalTitle],
            ...(request.seasonNames ? { seasonNames: request.seasonNames } : {}),
            ...(request.premiere ? { entryPremieres: { [orphan]: request.premiere } } : {}),
          },
          now: NOW,
        }),
      );
    return { db, parent, orphan, before, run };
  }

  // #554: production state on 2026-12-24. tv:98031's S1–S4 are 「奔跑吧兄弟 第N季」, S5 on 「奔跑吧
  // 第N季」 from 1 again, so 「奔跑吧 第二季」 is S6, on whose first day (2018-04-13) it premiered.
  const RUNNING: Request = {
    parent: {
      title: "奔跑吧",
      originalTitle: "奔跑吧",
      baseline: "douban",
      year: 2014,
      seasons: [
        [0, 117, 2015],
        [1, 15, 2014],
        [2, 12, 2015],
        [3, 12, 2015],
        [4, 12, 2016],
        [5, 12, 2017],
        [6, 12, 2018],
        [7, 12, 2019],
        [14, 12, 2026],
      ],
      ids: { tmdb: "tv:98031", imdb: "tt4325992" },
      associations: [
        { namespace: "douban", nativeId: "26279203", segments: [[2, 1, 12, 1, "douban"]] },
        { namespace: "douban", nativeId: "26438888", segments: [[3, 1, 12, 1, "douban"]] },
        { namespace: "douban", nativeId: "26710402", segments: [[4, 1, 12, 1, "douban"]] },
        { namespace: "bilibili", nativeId: "ss33795", segments: [[4, 1, 12, 1, "douban"]] },
      ],
    },
    orphan: withAssociations(
      single("奔跑吧 第二季", "30156227", 2018, 13),
      {
        namespace: "bilibili",
        nativeId: "ss34038",
        segments: [
          [1, 1, 8, 1, "douban"],
          [1, 10, 12, 9, "douban"],
        ],
      },
      { namespace: "youku", nativeId: "efbfbd62efbfbd32d5a9", segments: [[1, 1, 13, 1, "douban"]] },
    ),
    segments: [[6, 1, 12, 1, "douban"]],
    reasons: ["segment_episode_count_mismatch"],
    seasonNames: {
      ...Object.fromEntries([1, 2, 3, 4].map((n) => [n, `奔跑吧兄弟 第${n}季`])),
      ...Object.fromEntries([5, 6, 7, 14].map((n) => [n, `奔跑吧 第${n - 4}季`])),
    },
    premiere: { season: 6, firstEpisode: 1, premiereDate: "2018-04-13", airDate: "2018-04-13" },
  };

  test("奔跑吧 第二季 merges onto S6 E1–12 of the series renamed at S5 (#554)", async () => {
    const { db, parent, orphan, run } = await approve(RUNNING);
    await run();
    expect((await mediaRow(db, orphan)).merged_into_media_id).toBe(parent);
    expect((await mediaRow(db, parent)).baseline).toBe("douban");
    expect(await segments(db, parent)).toMatchObject({
      "30156227": ["S6 E1-12 @1 douban"],
      ss34038: ["S6 E1-8 @1 douban", "S6 E10-12 @9 douban"],
      efbfbd62efbfbd32d5a9: ["S6 E1-12 @1 douban"],
      ss33795: ["S4 E1-12 @1 douban"],
    });
  });

  test("奔跑吧 第三季 dated on S6's first day still contradicts its title (#554)", async () => {
    const { db, parent, orphan, before, run } = await approve({
      ...RUNNING,
      orphan: single("奔跑吧 第三季", "30156227", 2018, 13),
    });
    await expect(run()).rejects.toThrow("premiere_title_season_conflict");
    await expectApart(db, orphan, parent, before);
  });

  test("9号秘事 第三季 merges onto S3 E1–5, its special at position 1 left out", async () => {
    const { db, parent, orphan, run } = await approve(NO9_REQUEST);
    expect((await run()).changeRequest.status).toBe("approved");
    expect((await mediaRow(db, orphan)).merged_into_media_id).toBe(parent);
    expect(await segments(db, parent)).toMatchObject({
      "20452350": ["S1 E1-6 @1 douban"],
      "26647711": ["S3 E1-5 @2 douban"],
      // The collections' episode 1 is the special too: only their E2–3 are S3's.
      ss34932: ["S3 E1-2 @2 douban"],
      "1ec0b575d30511e6b9bb": ["S3 E1-2 @2 douban"],
      "26961208": ["S4 E1-6 @1 douban"],
    });
    // Cutting a collection's segment leaves a revision that says why.
    const revision = await db
      .selectFrom("association_revisions as r")
      .innerJoin("associations as a", "a.current_revision_id", "r.id")
      .select(["r.reason", "r.segments"])
      .where("a.native_id", "=", "ss34932")
      .executeTakeFirstOrThrow();
    expect(revision.reason).toContain("approved_segments: S3");
    expect(revision.segments).toMatchObject([
      { season: 3, episodeStart: 1, episodeEnd: 2, targetEpisodeStart: 2 },
    ]);
  });

  test("精灵宝可梦XY&Z merges onto S19 E1–47 of 宝可梦", async () => {
    const { db, parent, orphan, run } = await approve(XYZ_REQUEST);
    expect((await run()).changeRequest.status).toBe("approved");
    expect((await mediaRow(db, orphan)).merged_into_media_id).toBe(parent);
    expect(await segments(db, parent)).toMatchObject({
      "4925435": ["S1 E1-144 @1 douban ?"],
      "30328915": ["S19 E1-47 @1 tmdb"],
      ss5692: ["S19 E1-47 @1 tmdb"],
    });
  });

  test.each<[string, Request, string]>([
    [
      "another confirmed Douban entry on overlapping episodes of S19",
      {
        ...XYZ_REQUEST,
        later: {
          parentEntry: {
            namespace: "douban",
            nativeId: "9000001",
            segments: [[19, 40, 49, 1, "tmdb"]],
          },
        },
      },
      "",
    ],
    [
      "an orphan holding another TMDB series",
      { ...XYZ_REQUEST, later: { orphanTmdb: "tv:999999" } },
      "conflicting_external_id:tmdb",
    ],
    [
      "titles the review agent didn't bridge",
      { ...XYZ_REQUEST, reasons: ["episode_count_mismatch"] },
      "title_mismatch",
    ],
    ["no review by the agent", { ...NO9_REQUEST, verdict: null }, "season_air_year_mismatch"],
    [
      "an entry years off the approved season",
      { ...NO9_REQUEST, later: { segments: [[6, 1, 5, 2, "douban"]] } },
      "",
    ],
    [
      "a collection holding only the special the segments leave out",
      {
        ...NO9_REQUEST,
        orphan: withAssociations(NO9_THIRD, {
          namespace: "iqiyi",
          nativeId: "900002",
          segments: [[1, 1, 1, 1, "douban"]],
        }),
      },
      "approved_segments_leave_unmapped",
    ],
    [
      "a pending request for only that special",
      {
        ...NO9_REQUEST,
        pending: { namespace: "youku", nativeId: "special540", segments: [[1, 1, 1, 1, "douban"]] },
      },
      "approved_segments_leave_unmapped",
    ],
  ])("with %s, nothing merges", async (_, request, reason) => {
    const { db, parent, orphan, before, run } = await approve(request);
    await expect(run()).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      ...(reason ? { mergeBlockReason: reason } : {}),
    });
    await expectApart(db, orphan, parent, before);
  });

  test("segments in the numbering the merge moves the parent off are refused (#543)", async () => {
    const { db, parent, orphan, before, run } = await approve({
      parent: {
        title: "奔跑吧 第十季",
        baseline: "douban",
        year: 2026,
        seasons: [[1, 12, 2026]],
        ids: { tmdb: "tv:98031" },
        associations: [
          { namespace: "douban", nativeId: "38363866", segments: [[14, 1, null, 1, "tmdb"]] },
        ],
      },
      orphan: single("奔跑吧 第十三季", "9000009", 2025, 13),
      tmdbSeasons: [
        [1, 15, 2014],
        [13, 13, 2025],
        [14, 12, 2026],
      ],
      segments: [[13, 1, 13, 1, "douban"]],
      later: { segments: [[1, 1, 13, 1, "douban"]] },
      reasons: ["title_mismatch"],
    });
    await expect(run()).rejects.toMatchObject({
      code: "SEGMENT_OVERLAP",
      mergeBlockReason: "target_numbering_changed",
    });
    await expectApart(db, orphan, parent, before);
  });
});

describe("a season its title names, a few episodes short of TMDB's count (#542)", () => {
  interface Case {
    series: string;
    parent: Media;
    orphan: Media;
    matched: { namespace: string; nativeId: string };
    season: number;
  }
  const entries = (rows: Array<[string, Seg]>): Assoc[] =>
    rows.map(([nativeId, seg]) => ({ namespace: "douban", nativeId, segments: [seg] }));
  const DETECTIVE: Case = {
    series: "名侦探学院",
    parent: {
      title: "名侦探学院",
      originalTitle: "名侦探学院",
      baseline: "douban",
      year: 2019,
      seasons: [
        [0, 157, 2020],
        [1, 17, 2019],
        [2, 15, 2020],
        [3, 17, 2020],
        [4, 17, 2021],
        [5, 18, 2021],
        [6, 15, 2022],
      ],
      ids: { tmdb: "tv:114473" },
      associations: [
        ...entries([
          ["34889671", [1, 1, 17, 1, "douban"]],
          ["35023781", [2, 1, 14, 1, "douban"]],
          ["35240870", [3, 1, 16, 1, "douban"]],
          ["35622251", [5, 1, null, 1, "douban", true]],
          ["36171582", [6, 1, null, 1, "douban", true]],
        ]),
        { namespace: "mgtv", nativeId: "367139", segments: [[4, 1, 17, 1, "douban"]] },
      ],
    },
    orphan: single("明星大侦探之名侦探学院 第四季", "35400235", 2021, 12),
    matched: { namespace: "tmdb", nativeId: "tv:114473" },
    season: 4,
  };
  const CHARLIE: Case = {
    series: "查莉成长日记",
    parent: {
      title: "查莉成长日记",
      originalTitle: "Good Luck Charlie",
      baseline: "douban",
      year: 2010,
      seasons: [
        [0, 1, 2011],
        [1, 26, 2010],
        [2, 30, 2011],
        [3, 23, 2012],
        [4, 20, 2013],
      ],
      ids: { tmdb: "tv:21641", imdb: "tt1415889" },
      associations: entries([
        ["4762901", [1, 1, 26, 1, "douban"]],
        ["5993972", [2, 1, 30, 1, "douban"]],
        ["23693905", [4, 1, 20, 1, "douban"]],
      ]),
    },
    orphan: single("查莉成长日记 第三季", "10759879", 2012, 21, {
      originalTitle: "Good Luck Charlie Season 3",
    }),
    matched: { namespace: "imdb", nativeId: "tt1415889" },
    season: 3,
  };
  const ESCAPE: Case = {
    series: "密室大逃脱大神版",
    parent: {
      title: "密室大逃脱大神版 第八季",
      baseline: "douban",
      year: 2026,
      seasons: [
        [0, 109, 2021],
        [1, 13, 2019],
        [2, 13, 2020],
        [3, 14, 2021],
        [4, 15, 2022],
        [8, 27, 2026],
      ],
      ids: { tmdb: "tv:109096" },
      associations: entries([
        ["35135353", [1, 1, 13, 1, "douban"]],
        ["35126067", [2, 1, 12, 1, "douban"]],
        ["35983228", [4, 1, 15, 1, "douban"]],
        ["38554758", [8, 1, null, 1, "douban"]],
      ]),
    },
    orphan: withAssociations(single("密室大逃脱大神版 第三季", "35461568", 2021, 12), {
      namespace: "mgtv",
      nativeId: "368455",
      segments: [
        [1, 1, 8, 2, "douban"],
        [1, 9, 12, 11, "douban"],
      ],
    }),
    matched: { namespace: "tmdb", nativeId: "tv:109096" },
    season: 3,
  };

  const run = async (
    c: Case,
    tmdbSeasons = c.parent.seasons,
    matched: Case["matched"] | null = c.matched,
  ) => {
    const db = await setupDb();
    const parent = await create(db, c.parent);
    const orphan = await create(db, c.orphan);
    const before = await stateOf(db, orphan, parent);
    const structure = { nativeId: c.parent.ids!.tmdb!, seasons: seasonsOf(tmdbSeasons) };
    const outcome = await mergeWith(structure, c.series)(db, orphan, parent, matched);
    return { db, parent, orphan, before, outcome };
  };

  test.each([
    ["明星大侦探之名侦探学院 第四季", DETECTIVE],
    ["查莉成长日记 第三季", CHARLIE],
    ["密室大逃脱大神版 第三季", ESCAPE],
  ])("%s covers its season whole, non-linear", async (_, c) => {
    const { db, parent, orphan, before, outcome } = await run(c);
    expect(outcome).toMatchObject({ merged: true, targetMediaId: parent });
    expect((await mediaRow(db, orphan)).merged_into_media_id).toBe(parent);
    const after = await segments(db, parent);
    expect(after[c.orphan.associations[0]!.nativeId]).toEqual([`S${c.season} E1- @1 douban NL`]);
    // The parent's own rows stay as they were.
    expect(after).toMatchObject(before[1] as object);
    expect(await mediaRow(db, parent)).toMatchObject({ seasons: seasonsOf(c.parent.seasons) });
    // A collection holding parts of the entry has no proven positions on that season: flagged.
    if (c === ESCAPE)
      expect(after["368455"]).toEqual(["S3 E1-8 @2 douban NL ?", "S3 E9-12 @11 douban NL ?"]);
  });

  const withOrphan = (c: Case, orphan: Partial<Media>): Case => ({
    ...c,
    orphan: { ...c.orphan, ...orphan },
  });
  test.each<[string, Case, { matched?: null; tmdb?: Media["seasons"] }?]>([
    ["another year", withOrphan(CHARLIE, { year: 2011, seasons: [[1, 21, 2011]] })],
    ["no matched ID", CHARLIE, { matched: null }],
    [
      "an ID the parent doesn't hold",
      { ...CHARLIE, matched: { namespace: "imdb", nativeId: "tt1" } },
    ],
    [
      "a bare season number",
      withOrphan(CHARLIE, { title: "查莉成长日记3", originalTitle: undefined }),
    ],
    [
      "titles naming two seasons",
      withOrphan(CHARLIE, { originalTitle: "Good Luck Charlie Season 4" }),
    ],
    ["a part of the season", withOrphan(CHARLIE, { title: "查莉成长日记 第三季 Part.2" })],
    ["more than five episodes apart", withOrphan(CHARLIE, { seasons: [[1, 17, 2012]] })],
    [
      "half as many episodes again",
      withOrphan(DETECTIVE, { seasons: [[1, 10, 2021]] }),
      {
        tmdb: DETECTIVE.parent.seasons.map((s) => (s[0] === 4 ? [4, 15, 2021] : s)),
      },
    ],
    [
      "more episodes than TMDB's S4 beside another season of its year",
      withOrphan(DETECTIVE, {
        seasons: [[1, 19, 2021]],
      }),
    ],
    [
      "a confirmed Douban entry already on S3",
      {
        ...CHARLIE,
        parent: withAssociations(CHARLIE.parent, {
          namespace: "douban",
          nativeId: "9000003",
          segments: [[3, 1, 23, 1, "douban"]],
        }),
      },
    ],
    ["another TMDB series on the orphan", withOrphan(CHARLIE, { ids: { tmdb: "tv:999999" } })],
    [
      "S3 of another count on TMDB than the parent lists",
      CHARLIE,
      { tmdb: CHARLIE.parent.seasons.map((s) => (s[0] === 3 ? [3, 24, 2012] : s)) },
    ],
  ])("stays apart with %s", async (_, c, options = {}) => {
    const { db, parent, orphan, before, outcome } = await run(
      c,
      options.tmdb,
      options.matched === undefined ? c.matched : options.matched,
    );
    expect(outcome.merged).toBe(false);
    await expectApart(db, orphan, parent, before);
  });
});

describe("a single-season parent that is a later season of the series it holds (#543)", () => {
  const RUN_SEASONS: Media["seasons"] = [
    [0, 117, 2015],
    [1, 15, 2014],
    [2, 12, 2015],
    [3, 12, 2015],
    [4, 12, 2016],
    [5, 12, 2017],
    [6, 12, 2018],
    [7, 12, 2019],
    [8, 12, 2020],
    [9, 13, 2021],
    [10, 12, 2022],
    [11, 12, 2023],
    [12, 12, 2024],
    [13, 13, 2025],
    [14, 12, 2026],
  ];
  const RUN: TmdbSeasonStructure = {
    nativeId: "tv:98031",
    seasons: seasonsOf(RUN_SEASONS),
    titles: ["奔跑吧", "奔跑吧"],
  };
  // Its own entry and Tencent's collection were approved on TMDB's S14; iQIYI's still says S1.
  const RUN_PARENT: Media = {
    title: "奔跑吧 第十季",
    baseline: "douban",
    year: 2026,
    seasons: [[1, 12, 2026]],
    ids: { tmdb: "tv:98031", imdb: "tt4325992" },
    associations: [
      { namespace: "douban", nativeId: "38363866", segments: [[14, 1, null, 1, "tmdb"]] },
      { namespace: "iqiyi", nativeId: "8755339415567901", segments: [[1, 1, 12, 1, "douban"]] },
      { namespace: "tencent", nativeId: "mzc002001mel3nv", segments: [[14, 1, null, 1, "tmdb"]] },
    ],
  };
  const BROTHERS_1 = withAssociations(single("奔跑吧兄弟 第一季", "25899362", 2014, 16), {
    namespace: "bilibili",
    nativeId: "ss33930",
    segments: [[1, 1, 16, 1, "douban"]],
  });
  const BROTHERS_3 = single("奔跑吧兄弟 第三季", "26438888", 2015, 12);
  const BROTHERS_4 = withAssociations(single("奔跑吧兄弟 第四季", "26710402", 2016, 12), {
    namespace: "mgtv",
    nativeId: "292487",
    segments: [
      [1, 1, 3, 1, "douban"],
      [1, 5, 9, 4, "douban"],
      [1, 11, 12, 9, "douban"],
    ],
  });
  const mergeRun = mergeWith(RUN, "奔跑吧");
  const IMDB = { namespace: "imdb", nativeId: "tt4325992" };
  const WHOLE_RUN = {
    "25899362": ["S1 E1-16 @1 tmdb"],
    ss33930: ["S1 E1-16 @1 tmdb"],
    "26438888": ["S3 E1-12 @1 tmdb"],
    "26710402": ["S4 E1-12 @1 tmdb"],
    "292487": ["S4 E1-3 @1 tmdb", "S4 E5-9 @4 tmdb", "S4 E11-12 @9 tmdb"],
    "38363866": ["S14 E1- @1 tmdb"],
    "8755339415567901": ["S14 E1-12 @1 tmdb"],
    mzc002001mel3nv: ["S14 E1- @1 tmdb"],
  };

  test.each([
    ["in order", [BROTHERS_1, BROTHERS_3, BROTHERS_4]],
    ["last first", [BROTHERS_4, BROTHERS_3, BROTHERS_1]],
  ])("奔跑吧兄弟 第一、三、四季 join 奔跑吧 第十季, moved whole to S14, %s", async (_, orphans) => {
    const db = await setupDb();
    const parent = await create(db, RUN_PARENT);
    for (const media of orphans) {
      const orphan = await create(db, media);
      expect(await mergeRun(db, orphan, parent, IMDB)).toMatchObject({
        merged: true,
        targetMediaId: parent,
        mergeResult: { flaggedSegmentCount: 0 },
      });
    }
    expect(await segments(db, parent)).toEqual(WHOLE_RUN);
    expect(await mediaRow(db, parent)).toMatchObject({ baseline: "tmdb", seasons: RUN.seasons });
  });

  test("the parent's pending request on its own season 1 moves to S14 with it", async () => {
    const db = await setupDb();
    const parent = await create(db, RUN_PARENT);
    const orphan = await create(db, BROTHERS_3);
    await db
      .insertInto("user")
      .values({
        id: "submitter-543",
        name: "Submitter",
        email: "submitter-543@example.com",
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .execute();
    const request = await db
      .insertInto("change_requests")
      .values({
        media_id: parent,
        target_external_key: `media:${parent}`,
        namespace: "youku",
        native_id: "dbfe5da9899349c6a9dc",
        raw_native_id: "dbfe5da9899349c6a9dc",
        variant_description: "standard",
        segments: JSON.stringify([
          { season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1, baseline: "douban" },
        ]),
        status: "needs_review",
        submitter_type: "human",
        submitter_user_id: "submitter-543",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await mergeRun(db, orphan, parent, IMDB)).toMatchObject({ merged: true });
    expect(
      await db
        .selectFrom("change_requests")
        .select(["status", "segments"])
        .where("id", "=", request.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "pending_evidence",
      segments: [{ season: 14, episodeStart: 1, episodeEnd: 12, baseline: "tmdb" }],
    });
  });

  const parentWith = (entry: Seg, more: Partial<Media> = {}): Media => ({
    ...RUN_PARENT,
    associations: [
      { ...RUN_PARENT.associations[0]!, segments: [entry] },
      ...RUN_PARENT.associations.slice(1),
    ],
    ...more,
  });
  test.each<[string, Media, Media]>([
    // Without the approved S14 mapping nothing says which season 「第十季」 of 2026 is.
    ["a parent whose entry is only its own S1", parentWith([1, 1, 12, 1, "douban"]), BROTHERS_3],
    [
      "a parent entry S14 doesn't count alike",
      parentWith([14, 1, null, 1, "tmdb"], { seasons: [[1, 11, 2026]] }),
      BROTHERS_3,
    ],
    [
      "a parent entry of another year than S14",
      parentWith([14, 1, null, 1, "tmdb"], { year: 2025, seasons: [[1, 12, 2025]] }),
      BROTHERS_3,
    ],
    ["a non-linear parent entry", parentWith([14, 1, null, 1, "tmdb", true]), BROTHERS_3],
    [
      "a second entry on the parent",
      withAssociations(RUN_PARENT, {
        namespace: "douban",
        nativeId: "9000004",
        segments: [[13, 1, 13, 1, "tmdb"]],
      }),
      BROTHERS_3,
    ],
    [
      "a collection covering the whole parent",
      withAssociations(RUN_PARENT, { namespace: "bilibili", nativeId: "ss9000005", segments: [] }),
      BROTHERS_3,
    ],
    [
      "two collections of one variant meeting on S14",
      withAssociations(RUN_PARENT, {
        namespace: "tencent",
        nativeId: "mzc9000006",
        segments: [[1, 1, 12, 1, "douban"]],
      }),
      BROTHERS_3,
    ],
    ["a season TMDB doesn't list", RUN_PARENT, single("奔跑吧兄弟 第三季", "26438888", 2010, 12)],
    ["the parent's own season again", RUN_PARENT, single("奔跑吧 第十季", "9000007", 2026, 12)],
    [
      "another title",
      RUN_PARENT,
      single("神烦警探(加拿大版)", "9000008", 2015, 12, {
        originalTitle: "Brooklyn Nine-Nine (CA) Season 3",
      }),
    ],
  ])("%s keeps both apart and unmoved", async (_, parentMedia, orphanMedia) => {
    const db = await setupDb();
    const parent = await create(db, parentMedia);
    const orphan = await create(db, orphanMedia);
    const before = await stateOf(db, orphan, parent);
    // The orphan's own titles only: a namesake's are not the series'.
    const outcome = await verifyAndAutoMergeDuplicateMedia(db, {
      mediaIdA: orphan,
      mediaIdB: parent,
      actorUserId: null,
      reason: "exploration_external_id_match",
      ...(orphanMedia.title.startsWith("奔跑吧")
        ? { extraTitlesByMediaId: new Map([[orphan, ["奔跑吧"]]]) }
        : {}),
      targetTmdbSeasons: RUN,
      matchedExternalId: IMDB,
      now: NOW,
    });
    expect(outcome.merged).toBe(false);
    await expectApart(db, orphan, parent, before);
  });

  // TMDB lists the 2009 OVA's three episodes as S2; Douban counts four.
  const LOLI: TmdbSeasonStructure = {
    nativeId: "tv:46179",
    seasons: seasonsOf([
      [1, 12, 2007],
      [2, 3, 2009],
      [3, 3, 2011],
    ]),
    titles: ["萝莉的时间", "こどものじかん"],
  };
  const LOLI_PARENT = single("萝莉的时间2", "3543718", 2009, 4, {
    originalTitle: "こどものじかん 2学期",
    ids: { tmdb: "tv:46179", tvdb: "80811" },
  });
  const LOLI_FIRST = single("萝莉的时间", "2331102", 2007, 12, { originalTitle: "こどものじかん" });
  const mergeLoli = (structure: TmdbSeasonStructure) => mergeWith(structure, "萝莉的时间");

  test("萝莉的时间 takes S1 beside 萝莉的时间2, moved to S2 and flagged", async () => {
    const db = await setupDb();
    const parent = await create(db, LOLI_PARENT);
    const orphan = await create(db, LOLI_FIRST);
    expect(await mergeLoli(LOLI)(db, orphan, parent)).toMatchObject({ merged: true });
    expect(await segments(db, parent)).toEqual({
      "2331102": ["S1 E1-12 @1 douban"],
      "3543718": ["S2 E1-4 @1 douban ?"],
    });
    expect((await mediaRow(db, parent)).seasons).toEqual(LOLI.seasons);
  });

  test.each<[string, Media, Media["seasons"]]>([
    [
      "TMDB's S2 of another year",
      LOLI_PARENT,
      [
        [1, 12, 2007],
        [2, 3, 2010],
      ],
    ],
    [
      "another season of 2009 beside S2",
      LOLI_PARENT,
      [
        [1, 12, 2007],
        [2, 3, 2009],
        [3, 4, 2009],
      ],
    ],
    [
      "S2 two episodes short",
      LOLI_PARENT,
      [
        [1, 12, 2007],
        [2, 2, 2009],
      ],
    ],
    ["no S2 on TMDB", LOLI_PARENT, [[1, 12, 2007]]],
    [
      "a parent whose title names no season",
      { ...LOLI_PARENT, title: "萝莉的时间" },
      [
        [1, 12, 2007],
        [2, 3, 2009],
      ],
    ],
  ])("萝莉的时间2 stays S1 of its own media with %s", async (_, parentMedia, tmdbSeasons) => {
    const db = await setupDb();
    const parent = await create(db, parentMedia);
    const orphan = await create(db, LOLI_FIRST);
    const before = await stateOf(db, orphan, parent);
    const outcome = await mergeLoli({ ...LOLI, seasons: seasonsOf(tmdbSeasons) })(
      db,
      orphan,
      parent,
    );
    expect(outcome.merged).toBe(false);
    await expectApart(db, orphan, parent, before);
  });

  test("神烦警探(加拿大版) of 2021 doesn't join the 2013 series' parent", async () => {
    const db = await setupDb();
    const seasons: Media["seasons"] = [
      [1, 22, 2013],
      [2, 23, 2014],
      [8, 9, 2021],
    ];
    const parent = await create(
      db,
      single("神烦警探 第八季", "30318100", 2021, 9, {
        originalTitle: "Brooklyn Nine-Nine Season 8",
        ids: { tmdb: "tv:48891" },
        associations: [
          { namespace: "douban", nativeId: "30318100", segments: [[8, 1, null, 1, "tmdb"]] },
        ],
      }),
    );
    const structure = { nativeId: "tv:48891", seasons: seasonsOf(seasons) };
    for (const episodes of [0, 8, 9]) {
      const remake = await create(
        db,
        single("神烦警探(加拿大版)", `35000${episodes}`, 2021, episodes, {
          originalTitle: "Escouade 99",
          associations: [
            {
              namespace: "douban",
              nativeId: `35000${episodes}`,
              segments: [[1, 1, null, 1, "douban"]],
            },
          ],
        }),
      );
      const before = await stateOf(db, remake, parent);
      const outcome = await verifyAndAutoMergeDuplicateMedia(db, {
        mediaIdA: remake,
        mediaIdB: parent,
        actorUserId: null,
        reason: "converge",
        targetTmdbSeasons: structure,
        now: NOW,
      });
      expect(outcome.merged).toBe(false);
      await expectApart(db, remake, parent, before);
    }
  });

  test("the retry of an open alert merges 萝莉的时间 too", async () => {
    const db = await setupDb();
    const parent = await create(db, LOLI_PARENT);
    const orphan = await create(db, LOLI_FIRST);
    await db
      .insertInto("review_alerts")
      .values({
        alert_type: "agent_external_id_conflict",
        media_id: orphan,
        status: "open",
        details: JSON.stringify({
          namespace: "tmdb",
          nativeId: "tv:46179",
          otherMediaId: parent,
          matchedBy: { identityChain: "萝莉的时间" },
          autoMergeBlockedReason: "season_episode_count_mismatch",
          autoMergeCheckedAt: "2026-12-22T14:12:33.000Z",
          autoMergeAttempts: 1,
        }),
      })
      .execute();
    const unexpected = () => {
      throw new Error("unexpected TMDB call");
    };
    const gateway: TmdbGateway = {
      findByImdbId: unexpected,
      async fetchMediaSnapshotAndExternalIds() {
        return {
          type: "tv",
          snapshot: {
            type: "tv",
            title: "萝莉的时间",
            originalTitle: "こどものじかん",
            year: 2007,
            seasons: [...LOLI.seasons],
          },
          externalIds: { tmdb: "tv:46179", imdb: null, tvdb: null, trakt: null },
          aliases: [],
        };
      },
      fetchChanges: unexpected,
      search: unexpected,
      searchTrakt: unexpected,
      lookupTrakt: unexpected,
      fetchSeasonEpisodes: unexpected,
      fetchEpisodeImdbId: unexpected,
    };
    const result = await convergeDuplicateMedia(db, { tmdbGateway: gateway, now: NOW });
    expect(result.mergedPairs).toMatchObject([{ sourceMediaId: orphan, targetMediaId: parent }]);
    expect(await segments(db, parent)).toEqual({
      "2331102": ["S1 E1-12 @1 douban"],
      "3543718": ["S2 E1-4 @1 douban ?"],
    });
  });
});
