import { proto, type MediaDocument } from "@media-ref/client";
import type * as internalProto from "@media-ref/client/internal";
import { describe, expect, test } from "vite-plus/test";
import { formatAiringSeasonLabel, formatSegmentEpisodeLabel } from "../src/lib/format.ts";
import { buildReviewCoveragePreview } from "../src/lib/review-preview.ts";
import {
  apiKeyFromProto,
  changeRequestFromGetResponse,
  changeRequestFromProto,
  commentContent,
  commentThreadFrom,
  explorationFromProto,
  explorationResultText,
  explorationScopeText,
  mediaItemFrom,
  OTHER_USAGE_SERIES,
  stackHeights,
  usageByKey,
} from "../src/lib/mappers.ts";

test("whole-media platform associations span every season in the all-seasons view", () => {
  // Only the fields the mapper reads.
  const document = {
    media: {
      id: "m1",
      type: "tv",
      baseline: "tmdb",
      snapshot: {
        title: "T",
        seasons: [
          { season: 1, episodeCount: 10 },
          { season: 2, episodeCount: 12 },
        ],
      },
    },
    variants: [],
    externalIds: [],
    associations: [
      { id: "a1", namespace: "tencent", nativeId: "abc", segments: [], status: "active" },
    ],
  } as unknown as MediaDocument;

  const row = mediaItemFrom("m1", document, null)!.platformRows[0]!;
  expect(row.allSeasonSegments).toMatchObject([{ start: 1, end: 2, nativeId: "abc" }]);
});

test("a Douban entry moved to season 7 shows in that season's catalog view, not season 1 (#212)", () => {
  const seg = (season: number) => ({
    season,
    episodeStart: 1,
    episodeEnd: 8,
    targetEpisodeStart: 1,
    baseline: "tmdb",
  });
  const document = {
    media: {
      id: "m1",
      type: "tv",
      baseline: "tmdb",
      snapshot: {
        title: "奔跑吧·特别篇",
        seasons: Array.from({ length: 7 }, (_, i) => ({ season: i + 1, episodeCount: 10 })),
      },
    },
    variants: [],
    externalIds: [],
    associations: [
      // 黄河篇 on season 1, and 大湾区篇 after MoveAssociationSegments put it on season 7.
      { id: "d1", namespace: "douban", nativeId: "35000001", segments: [seg(1)] },
      { id: "d7", namespace: "douban", nativeId: "38993119", segments: [seg(7)] },
    ],
  } as unknown as MediaDocument;

  const douban = mediaItemFrom("m1", document, null)!.catalogRows.find(
    (row) => row.namespace === "douban",
  )!;
  expect(douban.segmentsBySeason?.[7]?.map((bar) => bar.nativeId)).toEqual(["38993119"]);
  expect(douban.segmentsBySeason?.[1]?.map((bar) => bar.nativeId)).toEqual(["35000001"]);
});

test("an open-ended run stops at the page's own episode count", () => {
  // TMDB puts all 59 episodes in season 1; the Douban entry holds the first 24.
  const seg = (episodeStart: number, nonLinear = false) => ({
    season: 1,
    episodeStart,
    episodeEnd: null,
    targetEpisodeStart: 1,
    baseline: "tmdb",
    nonLinear,
  });
  const document = {
    media: {
      id: "m1",
      type: "tv",
      baseline: "tmdb",
      snapshot: { title: "T", seasons: [{ season: 1, episodeCount: 59 }] },
    },
    variants: [],
    externalIds: [],
    associations: [
      { id: "d1", namespace: "douban", nativeId: "1", segments: [seg(1)], episodeCount: 24 },
      { id: "d2", namespace: "douban", nativeId: "2", segments: [seg(25)], episodeCount: 99 },
      { id: "d3", namespace: "douban", nativeId: "3", segments: [seg(48)] },
      { id: "d4", namespace: "douban", nativeId: "4", segments: [seg(1, true)], episodeCount: 12 },
    ],
  } as unknown as MediaDocument;

  const bars = mediaItemFrom("m1", document, null)!.catalogRows[0]!.segmentsBySeason![1]!;
  expect(bars.map((b) => [b.nativeId, b.start, b.end])).toEqual([
    ["1", 1, 24], // capped by the page
    ["4", 1, 59], // out of order: only the page as a whole is known
    ["2", 25, 59], // the season ends first
    ["3", 48, 59], // page size unknown
  ]);
});

describe("a whole season mapped open-ended on a season still airing (#390)", () => {
  // 此刻的生活: Douban counts 30 episodes; Tencent is up to episode 18 so far.
  const seg = (season: number, episodeStart = 1, targetEpisodeStart = 1) => ({
    season,
    episodeStart,
    episodeEnd: null,
    targetEpisodeStart,
    baseline: "douban",
    nonLinear: false,
  });
  const document = (segments: ReturnType<typeof seg>[], episodeCount = 18) =>
    ({
      media: {
        id: "m1",
        type: "tv",
        baseline: "douban",
        snapshot: {
          title: "此刻的生活",
          seasons: [
            { season: 1, episodeCount: 30 },
            { season: 2, episodeCount: 30 },
          ],
        },
      },
      variants: [],
      externalIds: [],
      associations: [
        {
          id: "a1",
          namespace: "tencent",
          nativeId: "mzc00200twnytas",
          status: "active",
          segments,
          episodeCount,
        },
      ],
    }) as unknown as MediaDocument;
  const detail = (status: string) => ({
    status,
    seasons: [],
    genres: [],
    regions: [],
    credits: [],
  });
  const bars = (doc: MediaDocument, status: string, season: number) =>
    mediaItemFrom("m1", doc, detail(status) as never)!.platformRows[0]!.segmentsBySeason[season]!;

  test("the bar spans the season and notes how far the platform has got", () => {
    const [bar] = bars(document([seg(2)]), "ongoing", 2);
    expect(bar).toMatchObject({ start: 1, end: 30, airedThrough: 18 });
    expect(formatAiringSeasonLabel(bar!.airedThrough!)).toBe("整季 · 连载中（已更新至第 18 集）");
  });

  test("a finished season the platform holds only part of stays cut to the page", () => {
    const [ended] = bars(document([seg(2)]), "ended", 2);
    expect(ended).toMatchObject({ start: 1, end: 18 });
    expect(ended).not.toHaveProperty("airedThrough");
    // Only the last season of a series still airing is airing.
    const [earlier] = bars(document([seg(1)]), "ongoing", 1);
    expect(earlier).toMatchObject({ start: 1, end: 18 });
    expect(earlier).not.toHaveProperty("airedThrough");
  });

  test("runs that do not start the season stay cut to the page", () => {
    expect(bars(document([seg(2, 13)]), "ongoing", 2)).toEqual([
      expect.not.objectContaining({ airedThrough: expect.anything() }),
    ]);
    expect(bars(document([seg(2, 1, 13)]), "ongoing", 2)[0]).toMatchObject({ start: 1, end: 6 });
  });

  test("a page holding the whole season is drawn as before", () => {
    const [bar] = bars(document([seg(2)], 30), "ongoing", 2);
    expect(bar).toMatchObject({ start: 1, end: 30 });
    expect(bar).not.toHaveProperty("airedThrough");
  });
});

test("auto-check list shows Step 1 and Step 2 conflicts together when Step 1 fails", () => {
  // Only the fields the mapper reads; Step 2 now runs even when Step 1 fails.
  const cr = {
    id: "cr1",
    namespace: "bilibili",
    nativeId: "ss1",
    rawNativeId: "ss1",
    segments: [],
    evidence: {
      gate: {
        decision: "needs_review",
        step1: {
          decision: "needs_review",
          matchedBy: "fields",
          fieldChecks: { title: "mismatch" },
        },
        step2: {
          decision: "needs_review",
          conflicts: [{ step: 2, code: "segment_season_not_found", message: "Season 9 not found" }],
        },
      },
    },
  } as unknown as Parameters<typeof changeRequestFromProto>[0];

  expect(changeRequestFromProto(cr).checks).toMatchObject([
    { id: "cr1-title", title: "片名对不上", status: "failed" },
    { id: "cr1-step2-0", title: "资料站没有这一季", status: "needs_confirm" },
  ]);
});

// Only the fields the mapper reads.
const reviewedCr = (overrides: Record<string, unknown>) =>
  ({
    id: "cr2",
    namespace: "bilibili",
    nativeId: "ss1",
    rawNativeId: "ss1",
    segments: [{ season: 1, episodeStart: 1, episodeEnd: 12, targetEpisodeStart: 1 }],
    createdAt: "2026-11-01T00:00:00Z",
    reviewedAt: "2026-11-01T01:00:00Z",
    ...overrides,
  }) as unknown as Parameters<typeof changeRequestFromProto>[0];

test.each([
  [
    "bilibili",
    "ss38221",
    "https://example.invalid/page",
    "https://www.bilibili.com/bangumi/play/ss38221",
  ],
  [
    "bilibili",
    "ss38221",
    "https://www.bilibili.com/bangumi/play/ss9",
    "https://www.bilibili.com/bangumi/play/ss38221",
  ],
  ["tencent", "https://example.invalid/unrecognized", "https://example.invalid/unrecognized", null],
  ["tvdb", "episode:123", "123", "https://thetvdb.com/dereferrer/episode/123"],
  ["tvdb", "series:123", "123", "https://thetvdb.com/dereferrer/series/123"],
  ["tvdb", "series:123", "https://thetvdb.com/dereferrer/episode/123", null],
  ["tvdb", "123", "123", null],
  ["tvdb", "123", "https://thetvdb.com/dereferrer/episode/456", null],
  ["tvdb", "123", "https://thetvdb.com/series/123", null],
  ["tvdb", "123", "https://example.invalid/dereferrer/episode/123", null],
  ["tvdb", "123", "http://thetvdb.com/dereferrer/episode/123", null],
  [
    "iqiyi",
    "5328486914190101",
    "https://www.iqiyi.com/v_xkt6z3z798.html",
    "https://www.iqiyi.com/a_1fkgtbddd2x.html",
  ],
  [
    "iqiyi",
    "923452300",
    "https://www.iqiyi.com/v_19rrfe142o.html",
    "https://www.iqiyi.com/v_19rrfe142o.html",
  ],
] as const)(
  "maps stored %s ID %s and input %s without trusting the raw URL",
  (namespace, nativeId, rawNativeId, href) => {
    const cr = reviewedCr({ namespace, nativeId, rawNativeId });
    const expected = href ? { source: "entry", href } : null;
    expect(changeRequestFromProto(cr).pageLink).toEqual(expected);
    expect(
      changeRequestFromGetResponse({ changeRequest: cr } as proto.GetChangeRequestResponse)
        ?.pageLink,
    ).toEqual(expected);
  },
);

test.each([
  ["https://www.thetvdb.com/series/sample/episodes/123?lang=en#title", "episode"],
  ["https://thetvdb.com/dereferrer/series/123?lang=en", "series"],
  ["https://thetvdb.com/dereferrer/episode/123", "episode"],
])(
  "an explicit TVDB entry matching a bare ID is only a submitted link: %s",
  (rawNativeId, kind) => {
    const cr = changeRequestFromProto(
      reviewedCr({ namespace: "tvdb", nativeId: "123", rawNativeId }),
    );
    expect(cr.nativeId).toBe("123");
    expect(cr.pageLink).toEqual({
      source: "submission",
      href: `https://thetvdb.com/dereferrer/${kind}/123`,
    });
  },
);

test("a legacy TVDB URL cannot override evidence for the entry or borrow a type from its parent media", () => {
  const entry = {
    namespace: "tvdb",
    nativeId: "123",
    rawNativeId: "https://thetvdb.com/dereferrer/episode/123",
  };
  const collection = { namespace: "tvdb", canonicalId: "123", mediaType: "movie" };
  expect(
    changeRequestFromProto(reviewedCr({ ...entry, evidence: { collection } })).pageLink,
  ).toBeNull();
  expect(
    changeRequestFromProto(
      reviewedCr({ ...entry, rawNativeId: "123", evidence: { catalog: collection } }),
    ).pageLink,
  ).toBeNull();
  expect(
    changeRequestFromProto(
      reviewedCr({
        ...entry,
        rawNativeId: "123",
        evidence: { collection: { ...collection, mediaType: "tv" } },
      }),
    ).pageLink,
  ).toBeNull();
});

test("only the upstream-resolved episode for this iQiyi collection replaces its canonical album link", () => {
  const nativeId = "5328486914190101";
  const resolvedPage = { namespace: "iqiyi", nativeId, kind: "video_page", id: "xkt6z3z798" };
  const cr = { namespace: "iqiyi", nativeId, rawNativeId: "https://example.invalid/page" };
  const display = (proof: typeof resolvedPage) =>
    changeRequestFromProto(reviewedCr({ ...cr, evidence: { resolvedPage: proof } })).pageLink;
  expect(display(resolvedPage)).toEqual({
    source: "entry",
    href: "https://www.iqiyi.com/v_xkt6z3z798.html",
  });
  expect(display({ ...resolvedPage, nativeId: "923452300" })).toEqual({
    source: "entry",
    href: "https://www.iqiyi.com/a_1fkgtbddd2x.html",
  });
});

test("review agent approval shows the agent and its per-conflict reasons", () => {
  const cr = changeRequestFromProto(
    reviewedCr({
      status: proto.ChangeRequestStatus.APPROVED,
      reviewerUserId: "system:review-agent",
      decisionReason: "title_mismatch: 平台用了别名",
      evidence: {
        reviewAgent: {
          verdict: "approve",
          reasons: [{ code: "title_mismatch", reason: "平台用了别名" }],
          opinion: null,
        },
      },
    }),
  );

  expect(cr.reviewedByAgent).toBe(true);
  expect(cr.reviewAgent).toEqual({
    verdict: "approve",
    reasons: [{ code: "title_mismatch", reason: "平台用了别名" }],
    opinion: null,
    correction: null,
  });
  expect(cr.timeline.at(-1)).toMatchObject({
    label: "已生效",
    detail: "审核 agent 已批准，关联已经生效",
  });
});

test("review agent rejection with a correction shows the corrected season and segments", () => {
  const cr = changeRequestFromProto(
    reviewedCr({
      status: proto.ChangeRequestStatus.REJECTED,
      reviewerUserId: "system:review-agent",
      evidence: {
        reviewAgent: {
          verdict: "reject_with_correction",
          reasons: [{ code: "segment_season_not_found", reason: "这是第二季" }],
          opinion: null,
          correction: {
            season: 2,
            segments: [
              { season: 2, episodeStart: 1, episodeEnd: 6, targetEpisodeStart: 1 },
              { season: 2, episodeStart: 7, episodeEnd: null, targetEpisodeStart: 8 },
            ],
          },
        },
      },
    }),
  );

  expect(cr.reviewedByAgent).toBe(true);
  expect(cr.reviewAgent?.correction).toEqual({
    season: 2,
    segments: [
      { season: 2, start: 1, end: 6, targetStart: 1 },
      { season: 2, start: 7, end: null, targetStart: 8 },
    ],
  });
  expect(cr.timeline.at(-1)).toMatchObject({
    label: "已驳回",
    detail: "审核 agent 驳回并改正为第 2 季，会按改正重新提交",
  });
});

test("a plain review agent rejection shows the agent and its reason", () => {
  const cr = changeRequestFromProto(
    reviewedCr({
      status: proto.ChangeRequestStatus.REJECTED,
      reviewerUserId: "system:review-agent",
      decisionReason: "集数对不上",
      evidence: {
        reviewAgent: { verdict: "reject", reasons: [], opinion: "集数对不上" },
      },
    }),
  );

  expect(cr.reviewedByAgent).toBe(true);
  expect(cr.reviewAgent).toMatchObject({ verdict: "reject", opinion: "集数对不上" });
  expect(cr.timeline.at(-1)).toMatchObject({
    label: "已驳回",
    detail: "审核 agent 驳回：集数对不上",
  });
});

test("a change request in needs_review waits for the review agent", () => {
  const cr = changeRequestFromProto(
    reviewedCr({ status: proto.ChangeRequestStatus.NEEDS_REVIEW, reviewedAt: undefined }),
  );

  expect(cr.timeline.map((s) => s.detail)).toEqual([
    "变更单已提交",
    "有拿不准的地方，已转交审核 agent",
    "等审核 agent 判定通过或驳回",
  ]);
});

test("comments and the review agent's replies read as one thread, oldest first; a comment no reply answers is still waiting", () => {
  const comment = (fields: Partial<proto.ChangeRequestComment>) =>
    fields as unknown as proto.ChangeRequestComment;
  const thread = commentThreadFrom([
    comment({
      id: "r1",
      authorUserId: "system:review-agent",
      authorName: "Review Agent",
      content: "结论：通过，关联已生效。",
      replyToIds: ["c1"],
      createdAt: "2026-11-27T08:05:00.000Z",
    }),
    comment({
      id: "c2",
      authorUserId: "u2",
      authorName: "小王",
      content: "驳回：第 7 集起错开一位",
      replyToIds: [],
      createdAt: "2026-11-27T09:00:00.000Z",
    }),
    comment({
      id: "c1",
      authorUserId: "u1",
      authorName: "小李",
      content: "通过：多出来的是中章",
      replyToIds: [],
      createdAt: "2026-11-27T08:00:00.000Z",
    }),
  ]);

  expect(thread).toEqual([
    {
      id: "c1",
      byAgent: false,
      author: "小李",
      content: "通过：多出来的是中章",
      createdAt: "2026-11-27T08:00:00.000Z",
      waiting: false,
    },
    {
      id: "r1",
      byAgent: true,
      author: "审核 agent",
      content: "结论：通过，关联已生效。",
      createdAt: "2026-11-27T08:05:00.000Z",
      waiting: false,
    },
    {
      id: "c2",
      byAgent: false,
      author: "小王",
      content: "驳回：第 7 集起错开一位",
      createdAt: "2026-11-27T09:00:00.000Z",
      waiting: true,
    },
  ]);
});

test("the 通过 and 驳回 shortcuts send a comment that starts with 「通过：」 or 「驳回：」", () => {
  expect(commentContent("  多出来的是中章 ", "approve")).toBe("通过：多出来的是中章");
  expect(commentContent("", "reject")).toBe("驳回：");
  expect(commentContent("驳回：季号错了", "reject")).toBe("驳回：季号错了");
  expect(commentContent("  这是第二季 ")).toBe("这是第二季");
});

test("a rejected change request carries the other request its collection went live through", () => {
  const cr = changeRequestFromGetResponse({
    changeRequest: reviewedCr({ status: proto.ChangeRequestStatus.REJECTED }),
    liveChangeRequestId: "cr-live",
  } as unknown as Parameters<typeof changeRequestFromGetResponse>[0]);

  expect(cr?.status).toBe("rejected");
  expect(cr?.liveChangeRequestId).toBe("cr-live");
  expect(
    changeRequestFromGetResponse({
      changeRequest: reviewedCr({ status: proto.ChangeRequestStatus.REJECTED }),
    } as unknown as Parameters<typeof changeRequestFromGetResponse>[0])?.liveChangeRequestId,
  ).toBeNull();
});

test("maps API key summaries with lastUsedAt from GetApiUsage", () => {
  const lastUsed = new Map([["key-1", "2026-11-27T08:00:00.000Z"]]);
  const key = (overrides: Record<string, unknown>) =>
    ({
      id: "key-1",
      name: "Danmu Universal",
      prefix: "mref_",
      start: "mref_pnHVRf",
      enabled: true,
      canSubmit: true,
      createdAt: "2026-11-26T10:00:00.000Z",
      ...overrides,
    }) as unknown as internalProto.ApiKeySummary;

  expect(apiKeyFromProto(key({}), lastUsed)).toEqual({
    id: "key-1",
    name: "Danmu Universal",
    prefix: "mref_pnHVRf••••",
    canSubmit: true,
    createdAt: "2026-11-26T10:00:00.000Z",
    expiresAt: null,
    lastUsedAt: "2026-11-27T08:00:00.000Z",
  });
  expect(apiKeyFromProto(key({ id: "key-2", name: undefined }), lastUsed)).toMatchObject({
    id: "key-2",
    name: "未命名密钥",
    lastUsedAt: null,
  });
});

test("keeps a visible sliver for small non-zero chart segments without overflowing 100%", () => {
  expect(stackHeights([0, 0, 0], 10)).toEqual([0, 0, 0]);
  expect(stackHeights([5, 5], 0)).toEqual([0, 0]);
  expect(stackHeights([1, 1, 1], 1000)).toEqual([1.5, 1.5, 1.5]);

  const maxed = stackHeights([1, 998, 1], 1000);
  expect(maxed[0]).toBe(1.5);
  expect(maxed[2]).toBe(1.5);
  expect(maxed.reduce((sum, pct) => sum + pct, 0)).toBeCloseTo(100, 6);
});

test("usageByKey ranks keys by total, folds the tail into one series and zero-fills dates", () => {
  const day = (date: string, keyId: string, found: number) => ({
    date,
    keyId,
    found,
    notFound: 0,
    submitted: 0,
  });
  const names = new Map([
    ["a", "Jellyfin"],
    ["b", "脚本"],
    ["c", "Kodi"],
  ]);
  const rows = [
    day("11-29", "a", 1),
    day("11-30", "b", 10),
    day("11-30", "c", 2),
    day("11-01", "a", 99),
  ];

  // Room for every key: no "other" series.
  const all = usageByKey(rows, ["11-29", "11-30"], names);
  expect(all.series).toEqual([
    { id: "a", name: "Jellyfin", total: 100 },
    { id: "b", name: "脚本", total: 10 },
    { id: "c", name: "Kodi", total: 2 },
  ]);

  const folded = usageByKey(rows, ["11-29", "11-30"], names, 1);
  expect(folded.series.map((s) => [s.id, s.total])).toEqual([
    ["a", 100],
    [OTHER_USAGE_SERIES, 12],
  ]);
  expect(folded.series[1]?.name).toBe("其他 2 把密钥");
  // The 11-01 row is outside the axis and only counts toward totals.
  expect(folded.days).toEqual([
    { date: "11-29", values: [1, 0] },
    { date: "11-30", values: [0, 12] },
  ]);

  // A single extra key is shown by name rather than as "其他 1 把密钥".
  expect(usageByKey(rows, ["11-30"], names, 2).series.map((s) => s.id)).toEqual(["a", "b", "c"]);
});

test("catalogRows merges authority externalIds (tmdb, tvdb, imdb, trakt) with catalog associations in CATALOG_ORDER", () => {
  const movieDoc = {
    media: {
      id: "m-avengers",
      type: "movie",
      baseline: "tmdb",
      snapshot: { title: "复仇者联盟", originalTitle: "The Avengers", year: 2012, seasons: [] },
    },
    variants: [],
    externalIds: [
      { namespace: "trakt", nativeId: "movie:727" },
      { namespace: "imdb", nativeId: "tt0848228" },
      { namespace: "tmdb", nativeId: "movie:24428" },
    ],
    associations: [
      {
        id: "assoc-douban",
        namespace: "douban",
        nativeId: "1866479",
        title: "复仇者联盟",
        segments: [],
        status: "confirmed",
      },
    ],
  } as unknown as MediaDocument;

  const movieItem = mediaItemFrom("tmdb:movie:24428", movieDoc, null)!;
  expect(movieItem.catalogRows).toEqual([
    {
      id: "catalog:tmdb",
      namespace: "tmdb",
      isBaseline: true,
      roleLabel: "基准",
      wholeMediaNativeId: "movie:24428",
      wholeMediaLabel: "整部 · movie:24428",
      wholeMediaEntries: [
        {
          id: "external-id:tmdb:movie:24428",
          nativeId: "movie:24428",
          title: "movie:24428",
          status: "confirmed",
          isExternalId: true,
        },
      ],
    },
    {
      id: "catalog:imdb",
      namespace: "imdb",
      isBaseline: false,
      roleLabel: "1 个条目",
      wholeMediaNativeId: "tt0848228",
      wholeMediaLabel: "整部 · tt0848228",
      wholeMediaEntries: [
        {
          id: "external-id:imdb:tt0848228",
          nativeId: "tt0848228",
          title: "tt0848228",
          status: "confirmed",
          isExternalId: true,
        },
      ],
    },
    {
      id: "catalog:trakt",
      namespace: "trakt",
      isBaseline: false,
      roleLabel: "1 个条目",
      wholeMediaNativeId: "movie:727",
      wholeMediaLabel: "整部 · movie:727",
      wholeMediaEntries: [
        {
          id: "external-id:trakt:movie:727",
          nativeId: "movie:727",
          title: "movie:727",
          status: "confirmed",
          isExternalId: true,
        },
      ],
    },
    {
      id: "catalog:douban",
      namespace: "douban",
      isBaseline: false,
      roleLabel: "1 个条目",
      wholeMediaNativeId: "1866479",
      wholeMediaLabel: "整部 · 复仇者联盟",
      wholeMediaEntries: [
        {
          id: "assoc-douban-whole",
          nativeId: "1866479",
          title: "复仇者联盟",
          status: "confirmed",
          associationId: "assoc-douban",
        },
      ],
    },
  ]);

  const withPending = {
    ...movieDoc,
    associations: [
      ...movieDoc.associations,
      {
        id: "change-request:cr-imdb",
        namespace: "imdb",
        nativeId: "tt0000001",
        variantId: null,
        status: "confirmed",
        unconfirmed: true,
        changeRequestId: "cr-imdb",
        segments: [],
      },
    ],
  } as unknown as MediaDocument;
  const movieWithPending = mediaItemFrom("m-avengers", withPending, null)!;
  expect(movieWithPending.catalogRows.find((r) => r.namespace === "imdb")).toMatchObject({
    wholeMediaNativeId: "tt0848228",
    roleLabel: "2 个条目",
  });
  const pendingCr = changeRequestFromProto(
    reviewedCr({
      id: "cr-imdb",
      namespace: "imdb",
      nativeId: "tt0000001",
      rawNativeId: "tt0000001",
      segments: [],
    }),
  );
  expect(buildReviewCoveragePreview(pendingCr, movieWithPending)).toMatchObject({
    season: 0,
    existingSegments: [{ nativeId: "tt0848228", status: "confirmed", start: 1, end: 1 }],
    afterSegments: [
      { nativeId: "tt0848228", status: "confirmed" },
      { nativeId: "tt0000001", status: "pending", changeRequestId: "cr-imdb" },
    ],
    otherPendingCount: 0,
  });

  const tvDoc = {
    media: {
      id: "m-aot",
      type: "tv",
      baseline: "tmdb",
      snapshot: {
        title: "进击的巨人",
        originalTitle: "進撃の巨人",
        year: 2013,
        seasons: [
          { season: 1, episodeCount: 25 },
          { season: 2, episodeCount: 12 },
        ],
      },
    },
    variants: [],
    externalIds: [
      { namespace: "tmdb", nativeId: "tv:1429" },
      { namespace: "tvdb", nativeId: "267440" },
      { namespace: "imdb", nativeId: "tt2560140" },
      { namespace: "trakt", nativeId: "show:1417" },
    ],
    associations: [
      {
        id: "assoc-imdb-ep",
        namespace: "imdb",
        nativeId: "tt2822876",
        status: "confirmed",
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 1, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
      },
      {
        id: "assoc-douban-s1",
        namespace: "douban",
        nativeId: "26647087",
        status: "confirmed",
        segments: [
          { season: 1, episodeStart: 1, episodeEnd: 25, targetEpisodeStart: 1, baseline: "tmdb" },
        ],
      },
      {
        id: "assoc-bgm-delisted",
        namespace: "bangumi",
        nativeId: "55770",
        status: "delisted",
        segments: [],
      },
    ],
  } as unknown as MediaDocument;

  const tvItem = mediaItemFrom("tmdb:tv:1429", tvDoc, null)!;
  expect(tvItem.catalogRows.map((r) => r.namespace)).toEqual([
    "tmdb",
    "tvdb",
    "imdb",
    "trakt",
    "douban",
  ]);
  expect(tvItem.catalogRows[2]).toMatchObject({
    namespace: "imdb",
    roleLabel: "整部 + 季",
    wholeMediaNativeId: "tt2560140",
    wholeMediaLabel: "整部 · tt2560140",
  });
  expect(tvItem.catalogRows[2]?.segmentsBySeason?.[1]).toHaveLength(1);
});

test("exploration activity maps covered platforms and formats unambiguous summary text", () => {
  const mapped = explorationFromProto({
    id: "job-1",
    card: {
      key: "tmdb:movie:24428",
      mediaId: "m1",
      type: 1,
      title: "复仇者联盟",
      year: 2012,
      platforms: [],
    },
    startedAt: "2026-11-27T08:00:00.000Z",
    finishedAt: "2026-11-27T08:01:00.000Z",
    platforms: [
      {
        namespace: "iqiyi",
        status: "covered",
        reason: "此前提交时库里已有收录，当前已在库中生效",
        changeRequestId: "cr-rejected",
        liveChangeRequestId: "cr-live",
      },
      {
        namespace: "youku",
        status: "covered",
        reason: "此前已在库中收录",
      },
      {
        namespace: "bilibili",
        status: "covered",
        reason: "此前已在库中收录",
      },
      {
        namespace: "mgtv",
        status: "not_found",
        reason: "找到的合集都不是这部作品",
      },
      {
        namespace: "tencent",
        status: "approved",
        changeRequestId: "cr-tencent",
      },
    ],
  } as unknown as Parameters<typeof explorationFromProto>[0])!;

  expect(mapped.platforms[0]).toMatchObject({
    namespace: "iqiyi",
    status: "covered",
    changeRequestId: "cr-rejected",
    liveChangeRequestId: "cr-live",
  });

  const labels: Record<string, string> = {
    iqiyi: "爱奇艺",
    youku: "优酷",
    bilibili: "哔哩哔哩",
    mgtv: "芒果 TV",
    tencent: "腾讯视频",
  };
  expect(explorationResultText(mapped, (ns) => labels[ns] ?? ns)).toBe(
    "找到腾讯视频上的正片，已生效；爱奇艺、优酷、哔哩哔哩在库中已收录",
  );
});

test("an exploration of several seasons reads as one job and names the seasons found (#239)", () => {
  const mapped = explorationFromProto({
    id: "job-2",
    card: {
      key: "tmdb:tv:95480",
      mediaId: "m2",
      type: 2,
      title: "Slow Horses",
      year: 2022,
      platforms: [],
    },
    season: 2,
    seasons: [2, 3, 5],
    startedAt: "2026-12-01T08:00:00.000Z",
    finishedAt: "2026-12-01T08:04:00.000Z",
    platforms: [
      { namespace: "bilibili", season: 2, status: "not_found" },
      { namespace: "iqiyi", season: 2, status: "approved", changeRequestId: "cr-2" },
      { namespace: "bilibili", season: 3, status: "not_found" },
      { namespace: "iqiyi", season: 3, status: "in_review", changeRequestId: "cr-3" },
      { namespace: "bilibili", season: 5, status: "not_found" },
      { namespace: "iqiyi", season: 5, status: "not_found" },
    ],
  } as unknown as Parameters<typeof explorationFromProto>[0])!;

  expect(mapped.seasons).toEqual([2, 3, 5]);
  expect(mapped.platforms[1]).toMatchObject({ namespace: "iqiyi", season: 2 });
  expect(explorationScopeText(mapped)).toBe("第 2、3、5 季");
  const labels: Record<string, string> = { bilibili: "哔哩哔哩", iqiyi: "爱奇艺" };
  expect(explorationResultText(mapped, (ns) => labels[ns] ?? ns)).toBe(
    "找到爱奇艺上的第 2、3 季，部分等审核 agent 判定",
  );
  expect(
    explorationResultText(
      { ...mapped, platforms: mapped.platforms.filter((p) => p.status === "not_found") },
      (ns) => labels[ns] ?? ns,
    ),
  ).toBe("2 个平台都没有找到");
});

test("propagates nonLinear on whole-season variety associations and change requests", () => {
  const document = {
    media: {
      id: "m-variety",
      type: "tv",
      baseline: "tmdb",
      snapshot: {
        title: "现在就出发",
        seasons: [
          { season: 1, episodeCount: 20 },
          { season: 3, episodeCount: 47 },
        ],
      },
    },
    variants: [],
    externalIds: [],
    associations: [
      {
        id: "a-tx",
        namespace: "tencent",
        nativeId: "mzc00200znyfa5u",
        title: "现在就出发 第3季",
        status: "active",
        segments: [
          {
            season: 3,
            episodeStart: 1,
            episodeEnd: null,
            targetEpisodeStart: 1,
            baseline: "tmdb",
            nonLinear: true,
          },
        ],
      },
    ],
  } as unknown as MediaDocument;

  const row = mediaItemFrom("m-variety", document, null)!.platformRows[0]!;
  expect(row.segmentsBySeason[3]).toEqual([
    expect.objectContaining({
      nativeId: "mzc00200znyfa5u",
      start: 1,
      end: 47,
      targetStart: 1,
      nonLinear: true,
    }),
  ]);

  const cr = changeRequestFromProto(
    reviewedCr({
      segments: [
        { season: 3, episodeStart: 1, episodeEnd: null, targetEpisodeStart: 1, nonLinear: true },
      ],
      evidence: {
        reviewAgent: {
          verdict: "revoke_with_correction",
          reasons: [],
          opinion: "整季收录，不按集对应",
          correction: {
            season: 3,
            segments: [
              {
                season: 3,
                episodeStart: 1,
                episodeEnd: null,
                targetEpisodeStart: 1,
                nonLinear: true,
              },
            ],
          },
        },
      },
    }),
  );
  expect(cr.segments).toEqual([
    { season: 3, start: 1, end: null, targetStart: 1, nonLinear: true },
  ]);
  expect(cr.reviewAgent?.correction).toEqual({
    season: 3,
    segments: [{ season: 3, start: 1, end: null, targetStart: 1, nonLinear: true }],
  });
  expect(formatSegmentEpisodeLabel(1, 47, true, 47)).toBe("整季收录 · 不按集对应");
  expect(formatSegmentEpisodeLabel(1, null, true)).toBe("整季收录 · 不按集对应");
  expect(formatSegmentEpisodeLabel(1, 20, true, 0)).toBe("第 1–20 集（不按集对应）");
  expect(formatSegmentEpisodeLabel(1, 20, true, 12)).toBe("第 1–20 集（不按集对应）");
  expect(formatSegmentEpisodeLabel(1, 20, true, 47)).toBe("第 1–20 集（不按集对应）");
  expect(formatSegmentEpisodeLabel(1, 20, false, 47)).toBe("第 1–20 集");
});
