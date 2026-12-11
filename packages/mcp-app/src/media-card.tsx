import { Badge } from "@media-ref/ui/components/badge";
import { NAMESPACE_LABELS, BrandLogo, NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import { Button } from "@media-ref/ui/components/button";
import { CoverageLegend, CoverageTrack } from "@media-ref/ui/components/coverage-bar";
import { Skeleton } from "@media-ref/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@media-ref/ui/components/tabs";
import { buildExternalUrl, type MediaItem } from "@media-ref/ui/lib/media";
import { cn } from "@media-ref/ui/lib/utils";
import type { Namespace } from "@media-ref/client";
import { useState, type ReactNode } from "react";
import { absoluteImageUrl, WEBSITE_ORIGIN } from "./poster.ts";

type Open = (url: string) => void;

function Row({
  logo,
  name,
  meta,
  mono,
  link,
  onOpen,
  children,
}: {
  logo: Namespace;
  name: string;
  meta?: string;
  mono?: boolean;
  link: { label: string; url: string };
  onOpen: Open;
  children: ReactNode;
}) {
  return (
    <li className="flex min-h-11 items-center gap-3 px-3 py-1.5">
      <div className="flex w-32 shrink-0 items-center gap-2">
        <NamespaceLogo namespace={logo} className="size-6 shrink-0" />
        <div className="min-w-0">
          <div className="truncate text-xs font-medium">{name}</div>
          {meta && (
            <div className={cn("truncate text-xs text-muted-foreground", mono && "font-mono")}>
              {meta}
            </div>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">{children}</div>
      <button
        type="button"
        onClick={() => onOpen(link.url)}
        className="w-12 shrink-0 text-right text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {link.label}
      </button>
    </li>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-end justify-between gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

const Matrix = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y overflow-hidden rounded-xl border bg-card">{children}</ul>
);

/** One title: hero, season tabs, where to watch, catalogs, link to the full page. */
export function MediaCardTitle({
  item,
  requestedSeason,
  onOpen,
}: {
  item: MediaItem;
  requestedSeason?: number;
  onOpen: Open;
}) {
  const isMovie = item.type === "movie";
  const [season, setSeason] = useState(
    item.seasons.some((s) => s.season === requestedSeason) ? requestedSeason! : item.defaultSeason,
  );
  const total = isMovie
    ? 1
    : Math.max(item.seasons.find((s) => s.season === season)?.episodeCount ?? 1, 1);
  const key = isMovie ? 0 : (season ?? 0);
  const url = (ns: Namespace, id: string) => buildExternalUrl(ns, id, item.type);

  // As on the website: a platform with nothing for this season has no page to link to.
  const platformRows = item.platformRows
    .map((row) => ({ row, segments: row.segmentsBySeason[key] ?? [] }))
    .filter((r) => r.segments.length > 0);
  const catalogRows = item.catalogRows
    .map((row) => ({ row, segments: row.segmentsBySeason?.[key] ?? [] }))
    .filter((r) => r.row.wholeMediaNativeId || r.segments.length > 0);
  const platforms = [...new Set(item.platformRows.map((r) => r.namespace))];
  const backdrop = absoluteImageUrl(item.backdropUrl);
  const poster = absoluteImageUrl(item.posterUrl);
  const kicker = [
    isMovie ? "电影" : "剧集",
    item.yearRange,
    item.region,
    !isMovie && item.seasons.length > 0
      ? `${item.seasons.length} 季 · ${item.totalEpisodes ?? 0} 集`
      : "",
    item.statusLabel,
  ].filter(Boolean);

  return (
    <article className="overflow-hidden rounded-2xl border bg-background">
      <header className="relative isolate flex items-end gap-4 overflow-hidden px-5 pt-5 pb-4">
        {backdrop && (
          <>
            <img
              src={backdrop}
              alt=""
              referrerPolicy="no-referrer"
              className="absolute inset-0 -z-10 size-full object-cover opacity-35"
            />
            <div className="absolute inset-0 -z-10 bg-linear-to-r from-background via-background/60 to-background/15" />
            <div className="absolute inset-0 -z-10 bg-linear-to-b from-transparent from-30% to-background" />
          </>
        )}
        <div className="aspect-2/3 w-20 shrink-0 overflow-hidden rounded-lg bg-muted shadow-md">
          {poster && (
            <img
              src={poster}
              alt={item.title}
              referrerPolicy="no-referrer"
              className="size-full object-cover"
            />
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-xs text-muted-foreground">{kicker.join(" · ")}</p>
          <h1 className="text-2xl leading-tight font-bold">{item.title}</h1>
          {item.originalTitle && item.originalTitle !== item.title && (
            <p className="truncate text-xs text-muted-foreground">{item.originalTitle}</p>
          )}
          <div className="flex items-center gap-1.5 pt-2 text-xs text-muted-foreground">
            {platforms.map((ns) => (
              <NamespaceLogo key={ns} namespace={ns} className="size-4.5" />
            ))}
            {platforms.length > 0 ? `${platforms.length} 个平台可看` : "还没有平台记录"}
          </div>
        </div>
      </header>

      <div className="flex flex-col gap-5 px-5 pt-1 pb-5">
        {!isMovie && item.seasons.length > 1 && (
          <Tabs value={String(season)} onValueChange={(v) => setSeason(Number(v))}>
            <TabsList className="no-scrollbar max-w-full justify-start overflow-x-auto">
              {item.seasons.map((s) => (
                <TabsTrigger
                  key={s.season}
                  value={String(s.season)}
                  className="shrink-0 gap-1.5 px-3"
                >
                  <span>第 {s.season} 季</span>
                  <span className="font-mono text-2xs text-muted-foreground">{s.episodeCount}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}

        <Section
          title="在哪看"
          aside={
            !isMovie &&
            platformRows.length > 0 && (
              <CoverageLegend
                upcoming={platformRows.some((r) =>
                  r.segments.some((s) => s.airedThrough !== undefined),
                )}
              />
            )
          }
        >
          {platformRows.length > 0 ? (
            <Matrix>
              {platformRows.map(({ row, segments }) => (
                <Row
                  key={row.id}
                  logo={row.namespace}
                  name={NAMESPACE_LABELS[row.namespace]}
                  meta={row.label}
                  link={{ label: "去看 ↗", url: url(row.namespace, segments[0]!.nativeId) }}
                  onOpen={onOpen}
                >
                  {isMovie ? (
                    <MovieEntry
                      title={segments[0]!.title}
                      pending={segments[0]!.status === "pending"}
                    />
                  ) : (
                    <CoverageTrack
                      total={total}
                      segments={segments}
                      compact
                      onSegmentClick={(seg) => onOpen(url(row.namespace, seg.nativeId))}
                    />
                  )}
                </Row>
              ))}
            </Matrix>
          ) : (
            <div className="flex flex-col gap-0.5 rounded-xl border px-3 py-3">
              <p className="text-xs font-medium">
                {item.platformRows.length > 0
                  ? `第 ${season} 季还没在任何平台确认到`
                  : `还没在任何平台确认到这部${isMovie ? "电影" : "剧"}`}
              </p>
              <p className="text-xs text-muted-foreground">
                这次查询已经记下，探索 agent 会去各平台找，找到并核对后这里就会出现。
              </p>
            </div>
          )}
        </Section>

        {catalogRows.length > 0 && (
          <Section title="资料目录">
            <Matrix>
              {catalogRows.map(({ row, segments }) => {
                const whole = row.wholeMediaEntries?.[0];
                const onlyWhole = segments.length === 0;
                return (
                  <Row
                    key={row.id}
                    logo={row.namespace}
                    name={NAMESPACE_LABELS[row.namespace]}
                    meta={
                      onlyWhole ? row.wholeMediaNativeId : row.isBaseline ? "基准" : row.roleLabel
                    }
                    mono={onlyWhole}
                    link={{
                      label: "打开 ↗",
                      url: url(row.namespace, row.wholeMediaNativeId ?? segments[0]!.nativeId),
                    }}
                    onOpen={onOpen}
                  >
                    {isMovie ? (
                      <MovieEntry title={whole?.title ?? segments[0]?.title ?? ""} />
                    ) : (
                      <CoverageTrack
                        total={total}
                        compact
                        segments={
                          onlyWhole
                            ? [
                                {
                                  id: `${row.id}-whole`,
                                  title: "整部",
                                  nativeId: row.wholeMediaNativeId!,
                                  start: 1,
                                  end: total,
                                  status: "muted",
                                },
                              ]
                            : segments
                        }
                        onSegmentClick={(seg) => onOpen(url(row.namespace, seg.nativeId))}
                      />
                    )}
                  </Row>
                );
              })}
            </Matrix>
          </Section>
        )}
      </div>

      <footer className="flex items-center justify-between gap-3 border-t bg-card px-5 py-3">
        <BrandLogo size="small" />
        <Button
          variant="outline"
          size="sm"
          onClick={() => onOpen(`${WEBSITE_ORIGIN}/media/${item.mediaId ?? item.id}`)}
        >
          在 MediaRef 查看完整页面 ↗
        </Button>
      </footer>
    </article>
  );
}

function MovieEntry({ title, pending }: { title: string; pending?: boolean }) {
  return (
    <>
      <span className="truncate text-xs">{title}</span>
      {pending && <Badge variant="warning">待审核</Badge>}
    </>
  );
}

export function MediaCardSkeleton() {
  const rows = (n: number) => (
    <div className="divide-y overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="flex h-11 items-center gap-3 px-3">
          <Skeleton className="size-6 rounded-md" />
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-5 flex-1" />
          <Skeleton className="h-3 w-9" />
        </div>
      ))}
    </div>
  );
  return (
    <div className="flex flex-col gap-5 rounded-2xl border bg-background p-5" aria-busy="true">
      <div className="flex items-end gap-4">
        <Skeleton className="aspect-2/3 w-20 rounded-lg" />
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-3 w-48" />
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-3 w-40" />
          <Skeleton className="h-3 w-28" />
        </div>
      </div>
      <Skeleton className="h-3.5 w-16" />
      {rows(4)}
      <Skeleton className="h-3.5 w-16" />
      {rows(3)}
      <p className="text-xs text-muted-foreground">正在查询 MediaRef…</p>
    </div>
  );
}
