// Stands in for apps/website/src/lib/server-fns.ts (aliased in remotion.config.ts).
// Pages read their data from a QueryClient pre-filled with snapshots. A call here is either a page's own
// refetch timer (harmless: it never settles, so the snapshot stays on screen) or a missing snapshot.
export type BrowseFilter = "all" | "movie" | "tv" | "anime";
export type ExplorationFilter = "all" | "found" | "not_found";

const missing = (name: string) => (): Promise<never> => {
  console.warn(`${name} called: refetch, or a query with no snapshot`);
  return new Promise(() => {});
};

export const fetchTrending = missing("fetchTrending");
export const fetchDemands = missing("fetchDemands");
export const fetchExplorationActivity = missing("fetchExplorationActivity");
export const fetchSearch = missing("fetchSearch");
export const fetchMediaDetail = missing("fetchMediaDetail");
export const fetchCardsByKey = missing("fetchCardsByKey");
