import { useCallback, useEffect, useRef, useState } from "react";

// shortcut: in-memory cache for the app's lifetime, refreshed only by `reload`; move to a query
// library once screens need background refetching or invalidation.
const cache = new Map<string, unknown>();

type LoadState<T> = { data?: T; error?: unknown; loading: boolean };

/** Loads `key` once per app session; screens sharing a key share the result. */
export function useLoad<T>(
  key: string,
  load: () => Promise<T>,
): LoadState<T> & { refreshing: boolean; reload: () => Promise<void> } {
  // Tagged with the key it belongs to, so a late result never lands on another key's screen.
  const [tagged, setTagged] = useState<LoadState<T> & { key: string }>(() =>
    cache.has(key) ? { key, data: cache.get(key) as T, loading: false } : { key, loading: true },
  );
  const state: LoadState<T> = tagged.key === key ? tagged : { loading: true };
  // The key being pulled to refresh: its current data stays on screen until the new data lands.
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const latest = useRef({ key, load });
  latest.current = { key, load };

  const fetchInto = useCallback(async (k: string, run: () => Promise<T>) => {
    try {
      const data = await run();
      cache.set(k, data);
      if (latest.current.key === k) setTagged({ key: k, data, loading: false });
    } catch (error) {
      // A failed refresh keeps the data already shown; with nothing shown, show the error.
      if (latest.current.key === k)
        setTagged((s) =>
          s.key === k && s.data !== undefined ? s : { key: k, error, loading: false },
        );
    }
  }, []);

  useEffect(() => {
    if (cache.has(key)) {
      setTagged({ key, data: cache.get(key) as T, loading: false });
      return;
    }
    setTagged({ key, loading: true });
    void fetchInto(key, load);
    // `load` is keyed by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const hasData = state.data !== undefined;
  const reload = useCallback(async () => {
    cache.delete(key);
    if (hasData) setRefreshingKey(key);
    else setTagged({ key, loading: true });
    await fetchInto(key, latest.current.load);
    setRefreshingKey((k) => (k === key ? null : k));
  }, [key, hasData, fetchInto]);

  return { ...state, refreshing: refreshingKey === key, reload };
}
