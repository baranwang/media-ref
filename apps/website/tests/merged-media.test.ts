import { QueryClient } from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import {
  mergedIntoMediaIdFrom,
  mergedMediaRedirectTarget,
  parseMergedFromParam,
} from "#/lib/merged-media";
import type { MediaItem } from "#/lib/types";
import { Route } from "#/routes/media.$mediaId";

// The route module reads media through `#/lib/queries`; stub it so the loader runs without the API.
const { fetchMediaDetail } = vi.hoisted(() => ({
  fetchMediaDetail: vi.fn<(id: string) => Promise<MediaItem | null>>(),
}));
vi.mock("#/lib/queries", () => ({
  mediaDetailQuery: (id: string) => ({
    queryKey: ["media", id],
    queryFn: () => fetchMediaDetail(id),
  }),
  associationRevisionsQuery: () => ({ queryKey: ["revisions"], queryFn: () => [] }),
}));

const SOURCE_ID = "9aafe2bf-c316-402b-af73-d5d29422b21f";
const CANONICAL_ID = "401698c3-1268-47b4-8c53-6405bad20f0d";

function mediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: CANONICAL_ID,
    mediaId: CANONICAL_ID,
    catalogKey: "tmdb:tv:1",
    type: "tv",
    category: "tv",
    title: "奔跑吧·特别篇",
    originalTitle: null,
    yearRange: "",
    year: null,
    region: "",
    statusLabel: "",
    genres: [],
    synopsis: "",
    credits: [],
    posterUrl: null,
    backdropUrl: null,
    baseline: "tmdb",
    seasons: [],
    platformRows: [],
    catalogRows: [],
    ...overrides,
  };
}

describe("mergedIntoMediaIdFrom", () => {
  test("returns the canonical id when the requested media id was merged", () => {
    expect(
      mergedIntoMediaIdFrom({ requestedMediaId: SOURCE_ID, canonicalMediaId: CANONICAL_ID }),
    ).toBe(CANONICAL_ID);
  });

  test("returns undefined for an unmerged media id or a non-media-id lookup", () => {
    expect(
      mergedIntoMediaIdFrom({ requestedMediaId: CANONICAL_ID, canonicalMediaId: CANONICAL_ID }),
    ).toBeUndefined();
    expect(mergedIntoMediaIdFrom({})).toBeUndefined();
  });
});

describe("mergedMediaRedirectTarget", () => {
  test("redirects a merged source id to the canonical id", () => {
    const item = mediaItem({ id: SOURCE_ID, mergedIntoMediaId: CANONICAL_ID });
    expect(mergedMediaRedirectTarget(SOURCE_ID, item)).toBe(CANONICAL_ID);
  });

  test("does not redirect unmerged media, catalog keys or missing media", () => {
    expect(mergedMediaRedirectTarget(CANONICAL_ID, mediaItem())).toBeNull();
    expect(mergedMediaRedirectTarget("tmdb:tv:1", mediaItem({ id: "tmdb:tv:1" }))).toBeNull();
    expect(mergedMediaRedirectTarget(SOURCE_ID, null)).toBeNull();
  });
});

describe("parseMergedFromParam", () => {
  test("accepts media UUIDs only", () => {
    expect(parseMergedFromParam(SOURCE_ID)).toBe(SOURCE_ID);
    expect(parseMergedFromParam(SOURCE_ID.toUpperCase())).toBe(SOURCE_ID);
    expect(parseMergedFromParam("javascript:alert(1)")).toBeUndefined();
    expect(parseMergedFromParam(42)).toBeUndefined();
  });
});

describe("/media/$mediaId loader", () => {
  beforeEach(() => {
    fetchMediaDetail.mockReset();
  });

  async function runLoader(mediaId: string) {
    const loader = Route.options.loader as unknown as (ctx: {
      context: { queryClient: QueryClient };
      params: { mediaId: string };
    }) => Promise<MediaItem | null>;
    return loader({ context: { queryClient: new QueryClient() }, params: { mediaId } });
  }

  test("301-redirects a merged media id to the canonical media page", async () => {
    fetchMediaDetail.mockResolvedValue(
      mediaItem({ id: SOURCE_ID, mergedIntoMediaId: CANONICAL_ID }),
    );

    const thrown = await runLoader(SOURCE_ID).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isRedirect(thrown)).toBe(true);
    const redirect = thrown as Response & {
      options: { to: string; params: { mediaId: string }; search: (prev: object) => object };
    };
    expect(redirect.status).toBe(301);
    expect(redirect.options.to).toBe("/media/$mediaId");
    expect(redirect.options.params).toEqual({ mediaId: CANONICAL_ID });
    expect(redirect.options.search({ season: 2 })).toEqual({ season: 2, mergedFrom: SOURCE_ID });
  });

  test("renders an unmerged media id in place", async () => {
    const item = mediaItem();
    fetchMediaDetail.mockResolvedValue(item);

    await expect(runLoader(CANONICAL_ID)).resolves.toEqual(item);
  });

  test("renders a catalog key in place even when it resolves to a library media", async () => {
    const item = mediaItem({ id: "tmdb:tv:1" });
    fetchMediaDetail.mockResolvedValue(item);

    await expect(runLoader("tmdb:tv:1")).resolves.toEqual(item);
  });
});
