import { PLATFORM_NAMESPACES, type PlatformNamespace } from "@media-ref/client";
import Storage from "expo-sqlite/kv-store";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Linking } from "react-native";

// Everything here stays on the phone; nothing needs an account.

const listeners = new Set<() => void>();
const cache = new Map<string, unknown>();

function read<T>(key: string, fallback: T): T {
  if (!cache.has(key)) {
    const raw = Storage.getItemSync(key);
    cache.set(key, raw ? (JSON.parse(raw) as T) : fallback);
  }
  return cache.get(key) as T;
}

function write(key: string, value: unknown) {
  cache.set(key, value);
  Storage.setItemSync(key, JSON.stringify(value));
  for (const l of listeners) l();
}

function useStored<T>(key: string, fallback: T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => read(key, fallback),
  );
}

export interface RecentItem {
  id: string;
  title: string;
  meta: string;
  posterUrl: string | null;
}

const RECENT = "recent";
const NO_RECENT: RecentItem[] = [];

export const useRecent = () => useStored(RECENT, NO_RECENT);

export function addRecent(item: RecentItem) {
  write(RECENT, [item, ...read(RECENT, NO_RECENT).filter((r) => r.id !== item.id)].slice(0, 12));
}

// URL schemes the platform apps register (also listed in app.json LSApplicationQueriesSchemes).
export const PLATFORM_SCHEMES: Record<PlatformNamespace, string> = {
  bilibili: "bilibili",
  tencent: "tenvideo",
  iqiyi: "iqiyi",
  youku: "youku",
  mgtv: "imgotv",
};

const OVERRIDES = "my-platforms";
const NO_OVERRIDES: Partial<Record<PlatformNamespace, boolean>> = {};

export function setPlatformEnabled(ns: PlatformNamespace, enabled: boolean) {
  write(OVERRIDES, { ...read(OVERRIDES, NO_OVERRIDES), [ns]: enabled });
}

/** "Your platforms": installed apps, unless the user switched one on or off by hand. */
export function useMyPlatforms() {
  const overrides = useStored(OVERRIDES, NO_OVERRIDES);
  const [installed, setInstalled] = useState<ReadonlySet<PlatformNamespace>>(new Set());
  useEffect(() => {
    void Promise.all(
      PLATFORM_NAMESPACES.map(async (ns) =>
        (await Linking.canOpenURL(`${PLATFORM_SCHEMES[ns]}://`).catch(() => false)) ? ns : null,
      ),
    ).then((found) => setInstalled(new Set(found.filter((ns) => ns !== null))));
  }, []);
  const mine = new Set(PLATFORM_NAMESPACES.filter((ns) => overrides[ns] ?? installed.has(ns)));
  return { mine, installed };
}
