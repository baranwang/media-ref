import type { NormalizedSegment, SegmentInput } from "@media-ref/client";
import type { CollectionInfo } from "./adapters/index.ts";
import {
  evaluateEvidenceGate,
  mappedSplitSeasons,
  type CatalogEvidence,
  type EvaluateEvidenceGateInput,
} from "./evidence-gate.ts";
import { lastAiredEpisode, seasonCoverageScopes, type SeasonEpisode } from "./season-coverage.ts";
import type { TmdbGateway } from "./tmdb.ts";

export class EpisodeFetchError extends Error {
  constructor(
    readonly season: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "catalog_episodes_unavailable", { cause });
  }
}

export function createEpisodeEvidence(
  gateway: Pick<TmdbGateway, "fetchSeasonEpisodes">,
  catalog: CatalogEvidence,
  now: Date,
) {
  const tvId = catalog.namespace === "tmdb" && catalog.canonicalId.match(/^tv:(\d+)$/)?.[1];
  const requests = new Map<number, Promise<readonly SeasonEpisode[] | null>>();
  async function loadSeason(season: number) {
    if (!tvId) return null;
    const existing = catalog.seasonEpisodes?.[season];
    if (existing) return existing;
    let pending = requests.get(season);
    if (!pending) {
      pending = gateway.fetchSeasonEpisodes(tvId, season);
      requests.set(season, pending);
    }
    return pending;
  }

  async function forCollection(
    collection: CollectionInfo,
    segments: readonly SegmentInput[],
    purpose: "gate" | "recheck" | "invalidation" = "gate",
  ): Promise<CatalogEvidence> {
    if (!tvId || segments.length === 0) return catalog;
    const required =
      purpose === "invalidation"
        ? new Set<number>()
        : mappedSplitSeasons(catalog, collection, segments);
    if (purpose === "gate") {
      for (const scope of seasonCoverageScopes(catalog, collection.namespace, segments))
        required.add(scope.season);
    }
    if (purpose === "recheck" && segments.every((segment) => segment.baseline === "tmdb")) {
      for (const segment of segments) required.add(segment.season);
    }
    const seasons = new Set(required);
    const premieres = new Set<number>();
    if (purpose !== "recheck") {
      for (const segment of segments) {
        if (
          collection.mediaType === "movie" ||
          (purpose === "gate" && (segment.episodeStart ?? 1) > 1)
        )
          seasons.add(segment.season);
        if (
          collection.featureEpisodeCount === 0 &&
          !segment.nonLinear &&
          segment.episodeEnd == null
        ) {
          seasons.add(segment.season);
          premieres.add(segment.season);
        }
      }
    }
    const seasonEpisodes: Record<number, readonly SeasonEpisode[]> = { ...catalog.seasonEpisodes };
    const unaired = new Set(catalog.unairedSeasons);
    for (const season of seasons) {
      try {
        const episodes = (await loadSeason(season)) ?? [];
        seasonEpisodes[season] = episodes;
        if (premieres.has(season) && lastAiredEpisode(episodes, now) === 0) unaired.add(season);
      } catch (error) {
        if (required.has(season) || premieres.has(season))
          throw new EpisodeFetchError(season, error);
      }
    }
    return {
      ...catalog,
      seasonEpisodes,
      checkedAt: now.toISOString(),
      ...(unaired.size ? { unairedSeasons: [...unaired] } : {}),
    };
  }

  return { forCollection, loadSeason };
}

export function checkWholeSeasonAlternative(
  input: EvaluateEvidenceGateInput & { segments: NormalizedSegment[] },
) {
  const original = evaluateEvidenceGate(input);
  const [segment] = input.segments;
  const split = original.conflicts.find(
    ({ code }) =>
      code === "segment_split_installment_entries" ||
      code === "segment_split_installment_unverified",
  );
  const count = input.catalog.seasons.find(
    (season) => season.season === segment?.season,
  )?.episodeCount;
  if (
    split?.code !== "segment_split_installment_entries" ||
    !segment ||
    input.segments.length !== 1 ||
    segment.nonLinear ||
    segment.episodeStart !== 1 ||
    segment.targetEpisodeStart !== 1 ||
    segment.baseline !== input.catalog.namespace ||
    (segment.episodeEnd !== null && segment.episodeEnd !== count) ||
    input.collection.featureEpisodeCount !== input.collection.featureEpisodes.length ||
    original.conflicts.some(
      ({ code }) => code !== split.code && code !== "segment_episode_count_mismatch",
    )
  )
    return { gate: original, segments: input.segments, split };
  const alternative = [{ ...segment, nonLinear: true }];
  const rechecked = evaluateEvidenceGate({ ...input, segments: alternative });
  if (rechecked.decision !== "pass") {
    return { gate: original, segments: input.segments, split, rechecked };
  }
  return { gate: rechecked, segments: alternative, split, rechecked };
}
