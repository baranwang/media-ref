import { useEffect, useState } from "react";

// shortcut: in-memory cache for the app's lifetime with no refresh; move to a query library once
// screens need refetching or invalidation.
const cache = new Map<string, unknown>();

type LoadState<T> = { data?: T; error?: unknown; loading: boolean };

/** Loads `key` once per app session; screens sharing a key share the result. */
export function useLoad<T>(key: string, load: () => Promise<T>): LoadState<T> {
  const [state, setState] = useState<LoadState<T>>(() =>
    cache.has(key) ? { data: cache.get(key) as T, loading: false } : { loading: true },
  );
  useEffect(() => {
    if (cache.has(key)) {
      setState({ data: cache.get(key) as T, loading: false });
      return;
    }
    let live = true;
    setState({ loading: true });
    load().then(
      (data) => {
        cache.set(key, data);
        if (live) setState({ data, loading: false });
      },
      (error: unknown) => live && setState({ error, loading: false }),
    );
    return () => {
      live = false;
    };
    // `load` is keyed by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}
