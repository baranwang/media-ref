import { TooltipProvider } from "@media-ref/ui/components/tooltip";
import {
  hydrate,
  QueryClient,
  QueryClientProvider,
  type DehydratedState,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { continueRender, delayRender, staticFile } from "remotion";

import { SiteFooter } from "../../../website/src/components/site-footer";
import { AppStoreProvider } from "../../../website/src/lib/app-store";
import { Route as IndexRoute } from "../../../website/src/routes/index";
import { Route as ExplorationRoute } from "../../../website/src/routes/exploration";
import { Route as MediaRoute } from "../../../website/src/routes/media.$mediaId";
import imageManifest from "./image-manifest.json";

// The live site's own pages, rendered from a query-cache snapshot (captured from the live site's TanStack Query cache in a browser) instead of the API.
// Mirrors __root.tsx's layout; the document shell and analytics are left out.
const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: () => (
    <TooltipProvider>
      <AppStoreProvider>
        <div className="flex min-h-svh flex-col">
          <div className="flex flex-1 flex-col">
            <Outlet />
          </div>
          <SiteFooter />
        </div>
      </AppStoreProvider>
    </TooltipProvider>
  ),
});

// Same wiring routeTree.gen.ts does for these three file routes.
const routeTree = rootRoute.addChildren([
  IndexRoute.update({ id: "/", path: "/", getParentRoute: () => rootRoute } as never),
  ExplorationRoute.update({
    id: "/exploration",
    path: "/exploration",
    getParentRoute: () => rootRoute,
  } as never),
  MediaRoute.update({
    id: "/media/$mediaId",
    path: "/media/$mediaId",
    getParentRoute: () => rootRoute,
  } as never),
] as never);

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const IMAGE_MAP = imageManifest as Record<string, string>;

// Rewrites a snapshot so it shows what the site showed at capture time: image URLs point at the
// local copies (absolute, so the site's displayImageUrl still accepts them), and ISO timestamps move
// forward by the time elapsed since capture, keeping relative times ("11 小时前") true to the capture.
function prepareSnapshot(snapshot: DehydratedState): DehydratedState {
  const captured = Date.parse(
    String((snapshot as { _source?: string })._source)
      .split(" ")
      .at(-1) ?? "",
  );
  const shift = Number.isNaN(captured) ? 0 : Date.now() - captured;
  const origin = typeof window === "undefined" ? "http://localhost" : window.location.href;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (IMAGE_MAP[v]) return new URL(staticFile(IMAGE_MAP[v]), origin).href;
      if (ISO_TIME.test(v)) return new Date(Date.parse(v) + shift).toISOString();
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(snapshot) as DehydratedState;
}

function createSite(path: string, snapshot: DehydratedState) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchInterval: false } },
  });
  // Stamp the snapshot as fresh: queries carry their own staleTime, and a stale one would refetch through the never-settling stub.
  const now = Date.now();
  const prepared = prepareSnapshot(snapshot);
  hydrate(queryClient, {
    ...prepared,
    queries: prepared.queries.map((q) => ({ ...q, state: { ...q.state, dataUpdatedAt: now } })),
  });
  const router = createRouter({
    routeTree: routeTree as never,
    context: { queryClient } as never,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return { queryClient, router, handle: delayRender(`site ${path}`) };
}

const SEARCH_INPUT = 'input[aria-label="搜索媒体或粘贴链接"]';

/** A page of mediaref.org at `path`, laid out at the site's 1920 CSS px width. `paste` types a URL into the search box and waits for its dropdown. */
export const SitePage = ({
  path,
  snapshot,
  paste,
}: {
  path: string;
  snapshot: DehydratedState;
  paste?: string;
}) => {
  const [{ queryClient, router, handle }] = useState(() => createSite(path, snapshot));
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    // The nav and hero search boxes share a label; the hero one is the taller.
    const hero = (): HTMLInputElement | undefined =>
      [...(ref.current?.querySelectorAll<HTMLInputElement>(SEARCH_INPUT) ?? [])].sort(
        (a, b) => b.offsetHeight - a.offsetHeight,
      )[0];
    const started = Date.now();
    const ready = () => {
      const el = ref.current;
      // Lazy images below the fold never start loading in a headless frame, so load them all now.
      const imgs = el ? [...el.querySelectorAll("img")] : [];
      imgs.forEach((img) => (img.loading = "eager"));
      const loaded = imgs.every((img) => img.complete);
      const dropdown = paste ? el?.querySelector('[role="listbox"] button') : true;
      if ((loaded && dropdown) || Date.now() - started > 12000) {
        if (!(loaded && dropdown))
          console.warn(`[site] ${path} not settled: loaded=${loaded} dropdown=${!!dropdown}`);
        continueRender(handle);
      } else timer = setTimeout(ready, 50);
    };
    void router.load().then(() => {
      if (paste) {
        const input = hero();
        if (input) {
          input.focus();
          // React tracks the value itself; set it through the native setter so its onChange fires.
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
            input,
            paste,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      timer = setTimeout(ready, 0);
    });
    return () => clearTimeout(timer);
  }, [paste, router, handle]);

  return (
    <div
      ref={ref}
      className="dark bg-background font-sans text-foreground antialiased"
      style={{ width: 1920 }}
    >
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>
    </div>
  );
};
