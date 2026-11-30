import { Alert, AlertDescription, AlertTitle } from "@media-ref/ui/components/alert";
import { Badge } from "@media-ref/ui/components/badge";
import { Button } from "@media-ref/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@media-ref/ui/components/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@media-ref/ui/components/empty";
import { Input } from "@media-ref/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@media-ref/ui/components/select";
import { Skeleton } from "@media-ref/ui/components/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@media-ref/ui/components/tabs";
import { cn } from "@media-ref/ui/lib/utils";
import { RiArrowRightUpLine } from "@remixicon/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState, type FormEvent, type ReactNode } from "react";
import type { Namespace } from "@media-ref/client";
import type * as internalProto from "@media-ref/client/internal";
import { NAMESPACE_LABELS, NamespaceLogo } from "@media-ref/ui/components/brand-logos";
import { CheckItemRow } from "#/components/check-item-row";
import { CommentComposer, CommentThread } from "#/components/comment-thread";
import {
  CoverageLegend,
  CoverageRuler,
  CoverageTrack,
} from "@media-ref/ui/components/coverage-bar";
import { TopNav } from "#/components/top-nav";
import { useAppStore } from "#/lib/app-store";
import { formatEpisodeRange, formatRelativeTime, formatSegmentEpisodeLabel } from "#/lib/format";
import { conflictTagFor } from "#/lib/mappers";
import { buildReviewCoveragePreview } from "#/lib/review-preview";
import {
  agentApprovalsQuery,
  browserClients,
  cardsByKeyQuery,
  mediaDetailQuery,
  needsReviewSegmentsQuery,
  reviewAlertsQuery,
  reviewQueueQuery,
} from "#/lib/queries";
import type { CardItem, ChangeRequestItem, CoverageSegment } from "#/lib/types";

export const Route = createFileRoute("/review")({
  component: ReviewWorkbenchPage,
});

function queueTagFor(cr: ChangeRequestItem): string | null {
  return (
    conflictTagFor(cr.conflictReason) ?? (cr.status === "pending_evidence" ? "自动核对中" : null)
  );
}

/** "第 a–b 集" spanning every bar, or non-linear whole-season summary, or "无记录". */
function spanLabel(segments: CoverageSegment[]): string {
  if (segments.length === 0) return "无记录";
  const range = formatEpisodeRange(
    Math.min(...segments.map((s) => s.start)),
    Math.max(...segments.map((s) => s.end)),
  );
  return segments.every((s) => s.nonLinear) ? `${range} · 不按集对应` : range;
}

function ErrorAlert({ title, error }: { title: string; error: Error }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  );
}

function GateMessage({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <Empty className="mt-6 rounded-xl border border-border bg-card py-16">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

type ReviewTab = "queue" | "alerts" | "agent" | "segments";

interface NeedsReviewGroup {
  key: string;
  associationId: string;
  mediaId: string;
  mediaTitle: string;
  mediaBaseline: string | undefined;
  namespace: string;
  nativeId: string;
  season: number;
  segments: internalProto.NeedsReviewSegment[];
}

/** One row per association and season: MoveAssociationSegments moves a whole season's segments. */
function groupNeedsReviewSegments(
  segments: internalProto.NeedsReviewSegment[],
): NeedsReviewGroup[] {
  const groups = new Map<string, NeedsReviewGroup>();
  for (const seg of segments) {
    const key = `${seg.associationId}:${seg.season}`;
    const group = groups.get(key) ?? {
      key,
      associationId: seg.associationId,
      mediaId: seg.mediaId,
      mediaTitle: seg.mediaTitle,
      mediaBaseline: seg.mediaBaseline,
      namespace: seg.namespace,
      nativeId: seg.nativeId,
      season: seg.season,
      segments: [],
    };
    group.segments.push(seg);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function SegmentSeasonMover({ group }: { group: NeedsReviewGroup }) {
  const queryClient = useQueryClient();
  const mediaQuery = useQuery(mediaDetailQuery(group.mediaId));
  const seasons = mediaQuery.data?.seasons ?? [];
  const [toSeason, setToSeason] = useState<string>("");
  const [reason, setReason] = useState("");

  const move = useMutation({
    mutationFn: () =>
      browserClients().reviewer.moveAssociationSegments({
        associationId: group.associationId,
        fromSeason: group.season,
        toSeason: Number(toSeason),
        reason: reason.trim(),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: needsReviewSegmentsQuery().queryKey }),
        queryClient.invalidateQueries({ queryKey: reviewAlertsQuery().queryKey }),
        queryClient.invalidateQueries({ queryKey: mediaDetailQuery(group.mediaId).queryKey }),
      ]);
    },
  });

  const target = seasons.find((s) => String(s.season) === toSeason);
  const canSubmit = toSeason !== "" && reason.trim().length > 0 && !move.isPending;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (canSubmit) move.mutate();
  };
  const namespace = group.namespace as Namespace;

  return (
    <div className="flex flex-col gap-3 px-4 py-4 sm:px-5">
      <div className="flex min-w-0 items-start gap-3.5">
        <NamespaceLogo namespace={namespace} className="mt-0.5 size-7 shrink-0" />
        <div className="min-w-0">
          <div className="text-sm font-medium wrap-break-word text-foreground">
            <Link
              to="/media/$mediaId"
              params={{ mediaId: group.mediaId }}
              className="hover:underline"
            >
              {group.mediaTitle}
            </Link>
            <span className="font-normal text-muted-foreground">
              {" "}
              · {NAMESPACE_LABELS[namespace] ?? group.namespace}{" "}
              <span className="font-mono">{group.nativeId}</span>
            </span>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            现在在第 {group.season} 季{" "}
            {group.segments
              .map(
                (s) =>
                  `${formatEpisodeRange(s.episodeStart, s.episodeEnd ?? null)}（基准 ${s.baseline}）`,
              )
              .join("、")}
            {group.mediaBaseline ? ` · 媒体基准 ${group.mediaBaseline}` : ""}
          </p>
        </div>
      </div>

      <form className="flex flex-wrap items-center gap-2" onSubmit={onSubmit}>
        <Select
          value={toSeason}
          onValueChange={(v) => {
            if (v) setToSeason(String(v));
          }}
          disabled={seasons.length === 0}
        >
          <SelectTrigger className="min-w-36" aria-label="改到哪一季">
            <SelectValue>
              {target
                ? `第 ${target.season} 季 · ${target.episodeCount} 集`
                : mediaQuery.isPending
                  ? "加载季列表…"
                  : "选择正确的季"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {seasons.map((s) => (
              <SelectItem key={s.season} value={String(s.season)}>
                第 {s.season} 季 · {s.episodeCount} 集
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className="min-w-48 flex-1"
          placeholder="为什么改：原来错在哪，对应的规则修复"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          aria-label="修改理由"
        />
        <Button type="submit" variant="outline" disabled={!canSubmit}>
          {move.isPending ? "正在改…" : "改到这一季"}
        </Button>
      </form>

      {move.isError && <ErrorAlert title="改季失败" error={move.error} />}
      {mediaQuery.isError && <ErrorAlert title="季列表加载失败" error={mediaQuery.error} />}
    </div>
  );
}

function ReviewWorkbenchPage() {
  const { user, sessionChecked } = useAppStore();
  const canReview = user?.role === "reviewer" || user?.role === "owner";
  const queryClient = useQueryClient();

  const queueQuery = useQuery({ ...reviewQueueQuery(), enabled: canReview });
  const alertsQuery = useQuery({ ...reviewAlertsQuery(), enabled: canReview });
  const agentQuery = useQuery({ ...agentApprovalsQuery(), enabled: canReview });
  const segmentsQuery = useQuery({ ...needsReviewSegmentsQuery(), enabled: canReview });
  const segmentGroups = groupNeedsReviewSegments(segmentsQuery.data?.segments ?? []);
  const pendingQueue = queueQuery.data ?? [];
  const openAlerts = alertsQuery.data ?? [];
  const agentApprovals = agentQuery.data ?? [];
  const cardsQuery = useQuery(
    cardsByKeyQuery([...pendingQueue, ...agentApprovals].map((cr) => cr.targetKey)),
  );
  const cards = cardsQuery.data ?? {};

  const resolveAlert = useMutation({
    mutationFn: (alertId: string) => browserClients().reviewer.resolveReviewAlert({ alertId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: reviewAlertsQuery().queryKey }),
  });

  const [activeTab, setActiveTab] = useState<ReviewTab>("queue");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const selectedCr = pendingQueue.find((c) => c.id === selectedId) ?? pendingQueue[0] ?? null;

  let body: ReactNode;
  if (!sessionChecked) {
    body = <Skeleton className="mt-6 h-96 w-full rounded-xl" />;
  } else if (!user) {
    body = (
      <GateMessage
        title="登录后才能审核"
        description="审核工作台只对审核员开放，请先登录。"
        action={
          <Button nativeButton={false} render={<Link to="/login" />}>
            登录
          </Button>
        }
      />
    );
  } else if (!canReview) {
    body = (
      <GateMessage
        title="没有审核权限"
        description="你的账号还不是审核员。需要审核权限请联系管理员。"
      />
    );
  } else {
    body = (
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as ReviewTab)} className="mt-6">
        <TabsList className="no-scrollbar w-full max-w-md justify-start overflow-x-auto overflow-y-hidden">
          <TabsTrigger value="queue" className="shrink-0 gap-1.5 px-3">
            <span>待审核</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {queueQuery.data?.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="alerts" className="shrink-0 gap-1.5 px-3">
            <span>告警</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {alertsQuery.data?.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="agent" className="shrink-0 gap-1.5 px-3">
            <span>审核 agent 放行</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {agentQuery.data?.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="segments" className="shrink-0 gap-1.5 px-3">
            <span>段待核对</span>
            <span className="font-mono text-2xs text-muted-foreground">
              {segmentsQuery.data?.total}
            </span>
          </TabsTrigger>
        </TabsList>

        {/* 04A: Review Queue */}
        <TabsContent value="queue" className="mt-6">
          {queueQuery.isPending ? (
            <div className="flex flex-col items-start gap-8 lg:flex-row">
              <Skeleton className="h-96 w-full shrink-0 rounded-xl lg:w-96" />
              <Skeleton className="h-96 w-full min-w-0 flex-1 rounded-xl" />
            </div>
          ) : queueQuery.isError ? (
            <ErrorAlert title="审核队列加载失败" error={queueQuery.error} />
          ) : pendingQueue.length === 0 ? (
            <Empty className="rounded-xl border border-border bg-card py-16">
              <EmptyHeader>
                <EmptyTitle>当前没有待审核的变更单</EmptyTitle>
                <EmptyDescription>所有需要人工确认的变更单都已经处理完了。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col items-start gap-8 lg:flex-row">
              {/* Left Queue List */}
              <Card className="w-full shrink-0 overflow-hidden lg:w-96">
                <CardHeader className="border-b border-border/70 pb-3">
                  <CardTitle>{pendingQueue.length} 张变更单等你处理</CardTitle>
                  <CardDescription>最新提交的在最上面</CardDescription>
                </CardHeader>
                <CardContent className="p-2">
                  <div className="flex max-h-80 flex-col gap-1 overflow-y-auto lg:max-h-none">
                    {pendingQueue.map((cr) => {
                      const card = cards[cr.targetKey];
                      const active = selectedCr?.id === cr.id;
                      const first = cr.segments[0];
                      const tag = queueTagFor(cr);
                      return (
                        <button
                          key={cr.id}
                          type="button"
                          onClick={() => {
                            setSelectedId(cr.id);
                            // Below lg the detail sits under the queue, so bring it into view.
                            if (window.matchMedia("(max-width: 1023px)").matches) {
                              document
                                .getElementById("review-detail")
                                ?.scrollIntoView({ behavior: "smooth", block: "start" });
                            }
                          }}
                          className={cn(
                            "flex w-full items-start gap-3 rounded-lg p-2.5 text-left transition-colors",
                            active ? "bg-accent ring-1 ring-border" : "hover:bg-muted/50",
                          )}
                        >
                          {card?.posterUrl && (
                            <img
                              src={card.posterUrl}
                              alt={card.title}
                              className="h-13.5 w-9 shrink-0 rounded object-cover ring-1 ring-border/70"
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm font-medium text-foreground">
                                {card?.title ?? cr.pageTitle ?? cr.nativeId}
                              </span>
                              <span className="shrink-0 text-2xs text-muted-foreground">
                                {formatRelativeTime(cr.createdAt)}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                              <NamespaceLogo namespace={cr.namespace} className="size-3.5" />
                              <span className="truncate">
                                {NAMESPACE_LABELS[cr.namespace]}
                                {first &&
                                  ` · 第 ${first.season} 季 ${formatSegmentEpisodeLabel(first.start, first.end, first.nonLinear)}`}
                              </span>
                            </div>
                            <div className="mt-1.5 flex items-center gap-2">
                              {tag && <Badge variant="warning">{tag}</Badge>}
                              <span className="truncate font-mono text-2xs text-muted-foreground">
                                {cr.submitterUserId.slice(0, 8)} 提交
                              </span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </CardContent>
              </Card>

              {/* Right Detail Inspection Pane */}
              {selectedCr && (
                <ReviewDetail
                  key={selectedCr.id}
                  cr={selectedCr}
                  card={cards[selectedCr.targetKey]}
                />
              )}
            </div>
          )}
        </TabsContent>

        {/* 04B: Review Alerts */}
        <TabsContent value="alerts" className="mt-6">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-xl leading-7 font-bold tracking-tight text-foreground">
                需要处理的告警
              </h2>
              <p className="text-sm text-muted-foreground">
                系统发现的问题，比如播放页打不开、两条记录重叠。处理完后会自动从这里消失
              </p>
            </div>

            {resolveAlert.isError && <ErrorAlert title="标记告警失败" error={resolveAlert.error} />}

            {alertsQuery.isPending ? (
              <Skeleton className="h-40 w-full rounded-xl" />
            ) : alertsQuery.isError ? (
              <ErrorAlert title="告警加载失败" error={alertsQuery.error} />
            ) : openAlerts.length === 0 ? (
              <Empty className="rounded-xl border border-border bg-card py-16">
                <EmptyHeader>
                  <EmptyTitle>所有告警都已处理</EmptyTitle>
                  <EmptyDescription>目前没有待处理的异常记录。</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="divide-y divide-border/70">
                  {openAlerts.map((alert) => (
                    <div
                      key={alert.id}
                      className="flex flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-5"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-3.5">
                        {alert.namespace && (
                          <NamespaceLogo
                            namespace={alert.namespace}
                            className="mt-0.5 size-7 shrink-0"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge
                              variant={alert.severity === "destructive" ? "destructive" : "warning"}
                            >
                              {alert.badge}
                            </Badge>
                            <span className="text-sm font-medium text-foreground">
                              {alert.title}
                            </span>
                          </div>
                          <p className="mt-1 text-xs leading-5 text-muted-foreground">
                            {alert.description}
                          </p>
                        </div>
                      </div>

                      <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:shrink-0 sm:gap-4">
                        <span className="text-xs text-muted-foreground">
                          {formatRelativeTime(alert.createdAt)}
                        </span>
                        <div className="flex items-center gap-2">
                          {alert.mediaId && (
                            <Button
                              variant="outline"
                              size="default"
                              nativeButton={false}
                              render={
                                <Link to="/media/$mediaId" params={{ mediaId: alert.mediaId }} />
                              }
                            >
                              去核对
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="default"
                            disabled={resolveAlert.isPending && resolveAlert.variables === alert.id}
                            onClick={() => resolveAlert.mutate(alert.id)}
                          >
                            标记为已处理
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        <TabsContent value="agent" className="mt-6">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-xl leading-7 font-bold tracking-tight text-foreground">
                审核 agent 放行的变更单
              </h2>
              <p className="text-sm text-muted-foreground">
                最近批准的在最上面。抽查时看它的理由，放错了到媒体页核对处理
              </p>
            </div>

            {agentQuery.isPending ? (
              <Skeleton className="h-40 w-full rounded-xl" />
            ) : agentQuery.isError ? (
              <ErrorAlert title="审核 agent 放行记录加载失败" error={agentQuery.error} />
            ) : agentApprovals.length === 0 ? (
              <Empty className="rounded-xl border border-border bg-card py-16">
                <EmptyHeader>
                  <EmptyTitle>审核 agent 还没有放行过变更单</EmptyTitle>
                  <EmptyDescription>它批准的变更单会出现在这里，方便抽查。</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="divide-y divide-border/70">
                  {agentApprovals.map((cr) => {
                    const first = cr.segments[0];
                    const mediaId = cr.mediaId ?? cards[cr.targetKey]?.id;
                    return (
                      <div
                        key={cr.id}
                        className="flex flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-5"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-3.5">
                          <NamespaceLogo
                            namespace={cr.namespace}
                            className="mt-0.5 size-7 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="text-sm font-medium wrap-break-word text-foreground">
                              {cards[cr.targetKey]?.title ?? cr.pageTitle ?? cr.nativeId}
                              <span className="font-normal text-muted-foreground">
                                {" "}
                                · {NAMESPACE_LABELS[cr.namespace]}
                                {first &&
                                  ` · 第 ${first.season} 季 ${formatSegmentEpisodeLabel(first.start, first.end, first.nonLinear)}`}
                              </span>
                            </div>
                            {cr.reviewAgent?.reasons.map((r) => (
                              <p
                                key={r.code}
                                className="mt-1 text-xs leading-5 text-muted-foreground"
                              >
                                {r.reason}
                              </p>
                            ))}
                          </div>
                        </div>

                        <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:shrink-0 sm:gap-4">
                          {cr.reviewedAt && (
                            <span className="text-xs text-muted-foreground">
                              {formatRelativeTime(cr.reviewedAt)}
                            </span>
                          )}
                          <div className="flex items-center gap-2">
                            {mediaId && (
                              <Button
                                variant="outline"
                                size="default"
                                nativeButton={false}
                                render={<Link to="/media/$mediaId" params={{ mediaId }} />}
                              >
                                去核对
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              size="default"
                              nativeButton={false}
                              render={<Link to="/change-requests/$id" params={{ id: cr.id }} />}
                            >
                              看变更单
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </TabsContent>
        <TabsContent value="segments" className="mt-6">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-xl leading-7 font-bold tracking-tight text-foreground">
                季号或基准待核对的段
              </h2>
              <p className="text-sm text-muted-foreground">
                合并媒体、切换基准或 TMDB 改季后，这些段的坐标可能不对。确认正确的季后改过去，
                会写一条关联版本记录；只能改到这部媒体已有的季
              </p>
            </div>

            {segmentsQuery.isPending ? (
              <Skeleton className="h-40 w-full rounded-xl" />
            ) : segmentsQuery.isError ? (
              <ErrorAlert title="待核对的段加载失败" error={segmentsQuery.error} />
            ) : segmentGroups.length === 0 ? (
              <Empty className="rounded-xl border border-border bg-card py-16">
                <EmptyHeader>
                  <EmptyTitle>没有待核对的段</EmptyTitle>
                  <EmptyDescription>所有段的季号和基准都和媒体一致。</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="divide-y divide-border/70">
                  {segmentGroups.map((group) => (
                    <SegmentSeasonMover key={group.key} group={group} />
                  ))}
                </div>
              </div>
            )}
          </div>
        </TabsContent>
      </Tabs>
    );
  }

  return (
    <div className="flex-1 bg-background text-foreground">
      <TopNav />

      <main className="container flex flex-col pb-20">
        {/* Page Head */}
        <section className="flex flex-col gap-2 pt-12">
          <h1 className="text-3xl leading-9 font-bold tracking-tight text-foreground">审核</h1>
          <p className="text-sm text-muted-foreground">
            自动核对拿不准、等审核 agent 判定的变更单，和告警，都在这里。
          </p>
        </section>

        {body}
      </main>
    </div>
  );
}

function ReviewDetail({ cr, card }: { cr: ChangeRequestItem; card: CardItem | undefined }) {
  // The catalog key also resolves on the detail route, so new titles still get a season length.
  const mediaQuery = useQuery({
    ...mediaDetailQuery(cr.mediaId ?? cr.targetKey),
    enabled: Boolean(cr.mediaId ?? cr.targetKey),
  });
  const media = mediaQuery.data;

  const primary = cr.segments[0];
  const {
    season,
    isMovie,
    totalSeasonEpisodes,
    variantLabel,
    existingSegments,
    afterSegments,
    otherPendingCount,
  } = buildReviewCoveragePreview(cr, media);
  const seasonLabel = isMovie ? "整部" : `第 ${season} 季`;
  const baselineCount = media?.seasons.find((s) => s.season === season)?.episodeCount ?? 0;
  const showCoverage =
    isMovie ||
    baselineCount > 0 ||
    ![...existingSegments, ...afterSegments].some((s) => s.nonLinear);

  const passedCount = cr.checks.filter((c) => c.status === "passed").length;
  const failedCount = cr.checks.filter((c) => c.status === "failed").length;
  const warnCount = cr.checks.filter((c) => c.status === "needs_confirm").length;

  const tag = queueTagFor(cr);
  const title = card?.title ?? media?.title ?? cr.pageTitle ?? cr.nativeId;
  const posterUrl = card?.posterUrl ?? media?.posterUrl;
  const detailId = cr.mediaId ?? card?.id;
  const platformLabel = `${NAMESPACE_LABELS[cr.namespace]}${variantLabel ?? ""}`;

  return (
    <div id="review-detail" className="flex w-full min-w-0 flex-1 scroll-mt-20 flex-col gap-10">
      {/* Detail Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-5">
          {posterUrl && (
            <img
              src={posterUrl}
              alt={title}
              className="h-27 w-18 shrink-0 rounded-lg object-cover ring-1 ring-border"
            />
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="text-xs text-muted-foreground">
              变更单 <span className="font-mono break-all">#{cr.id}</span> ·{" "}
              <span className="font-mono">{cr.submitterUserId.slice(0, 8)}</span> 提交于{" "}
              {formatRelativeTime(cr.createdAt)}
            </div>
            <h2 className="text-2xl leading-8 font-bold tracking-tight wrap-break-word text-foreground">
              {title} · {seasonLabel}
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <NamespaceLogo namespace={cr.namespace} className="size-4.5" />
              <span>
                {NAMESPACE_LABELS[cr.namespace]}
                {variantLabel ? ` · ${variantLabel}` : ""}
                {primary &&
                  ` · 补充${formatSegmentEpisodeLabel(primary.start, primary.end, primary.nonLinear, baselineCount)}`}
              </span>
            </div>
            {tag && (
              <div className="pt-0.5">
                <Badge variant="warning">{tag}</Badge>
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {detailId && (
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={<Link to="/media/$mediaId" params={{ mediaId: detailId }} />}
            >
              看媒体详情
            </Button>
          )}
          {cr.pageLink && (
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={<a href={cr.pageLink.href} target="_blank" rel="noreferrer" />}
            >
              {cr.pageLink.source === "submission" ? "打开提交时的链接" : "打开条目"}
              <RiArrowRightUpLine />
            </Button>
          )}
        </div>
      </div>

      {/* 通过后会怎样 (Section Head outside Card, matching Figma 04A) */}
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h3 className="text-xl leading-7 font-bold tracking-tight text-foreground">
              通过后会怎样
            </h3>
            <p className="text-sm text-muted-foreground">
              {isMovie
                ? `电影整部映射。横条是${platformLabel}收录情况`
                : baselineCount > 0
                  ? `第 ${season} 季共 ${baselineCount} 集。横条表示${platformLabel}的收录范围。`
                  : `第 ${season} 季的基准集数暂缺。`}
            </p>
          </div>
          {showCoverage && <CoverageLegend labels={["已确认", "本次提交", "未收录"]} />}
        </div>

        <Card>
          <CardContent className="flex flex-col gap-3 pt-4">
            {showCoverage && (
              <>
                <div className="flex items-center gap-3">
                  <div className="hidden w-18 shrink-0 sm:block" />
                  <div className="min-w-0 flex-1">
                    <CoverageRuler total={totalSeasonEpisodes} />
                  </div>
                </div>

                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                  <div className="text-xs sm:w-18 sm:shrink-0">
                    <div className="font-medium text-foreground">现在</div>
                    <div className="text-2xs text-muted-foreground">
                      {spanLabel(existingSegments)}
                    </div>
                  </div>
                  <div className="min-w-0 sm:flex-1">
                    <CoverageTrack total={totalSeasonEpisodes} segments={existingSegments} />
                  </div>
                </div>

                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                  <div className="text-xs sm:w-18 sm:shrink-0">
                    <div className="font-medium text-foreground">通过后</div>
                    <div className="text-2xs text-muted-foreground">{spanLabel(afterSegments)}</div>
                  </div>
                  <div className="min-w-0 sm:flex-1">
                    <CoverageTrack total={totalSeasonEpisodes} segments={afterSegments} />
                  </div>
                </div>
              </>
            )}

            {otherPendingCount > 0 && (
              <div className="flex items-center gap-3">
                <div className="hidden w-18 shrink-0 sm:block" />
                <p className="text-2xs text-muted-foreground">
                  另有 {otherPendingCount} 个同条目待审核变更单（未生效，不计入「现在」）。
                </p>
              </div>
            )}

            <div className="mt-1 border-t border-border/60 pt-3 text-xs">
              <div className="flex items-start gap-3">
                <span className="w-18 shrink-0 text-muted-foreground">提交内容</span>
                <div className="min-w-0 flex-1">
                  {cr.segments.length > 0 ? (
                    cr.segments.map((s) => (
                      <div key={`${s.season}-${s.start}`} className="font-medium text-foreground">
                        {s.nonLinear ? (
                          <>
                            {NAMESPACE_LABELS[cr.namespace]}
                            {cr.pageTitle ? `「${cr.pageTitle}」` : ""}以合集对应第 {s.season} 季（
                            {formatSegmentEpisodeLabel(
                              s.start,
                              s.end,
                              true,
                              media?.seasons.find((seasonInfo) => seasonInfo.season === s.season)
                                ?.episodeCount,
                            )}
                            ）
                          </>
                        ) : (
                          <>
                            {NAMESPACE_LABELS[cr.namespace]}
                            {cr.pageTitle ? `「${cr.pageTitle}」` : ""}页面上的
                            {formatEpisodeRange(
                              s.targetStart,
                              s.end === null ? null : s.targetStart + (s.end - s.start),
                            )}
                            ，就是第 {s.season} 季的{formatEpisodeRange(s.start, s.end)}
                          </>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="font-medium text-foreground">
                      {NAMESPACE_LABELS[cr.namespace]}
                      {cr.pageTitle ? `「${cr.pageTitle}」` : ""}关联整部作品
                    </div>
                  )}
                  <div className="mt-0.5 font-mono text-2xs break-all text-muted-foreground">
                    {cr.nativeId}
                  </div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </section>

      {/* 自动核对结果 */}
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-xl leading-7 font-bold tracking-tight text-foreground">
            自动核对结果
          </h3>
          <p className="text-sm text-muted-foreground">
            {cr.checks.length > 0 ? (
              <>
                提交后系统按固定规则逐项核对：{passedCount} 项通过
                {failedCount > 0 ? `，${failedCount} 项没通过` : ""}
                {warnCount > 0 ? `，${warnCount} 项需要你看一眼` : ""}
              </>
            ) : cr.status === "pending_evidence" ? (
              "系统正在后台拉取并核对页面与资料站信息，完成后会在这里逐项显示结果"
            ) : (
              "暂无逐项自动核对记录"
            )}
          </p>
        </div>

        <Card>
          <CardContent className="divide-y divide-border/60 pt-4">
            {cr.checks.length > 0 ? (
              cr.checks.map((chk) => <CheckItemRow key={chk.id} item={chk} showBadge={false} />)
            ) : (
              <div className="py-2 text-xs text-muted-foreground">
                {cr.decisionReason ??
                  (cr.status === "pending_evidence"
                    ? "自动核对任务处理中，请稍后刷新查看。"
                    : "该变更单未能完成逐项自动核对。")}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* 留言：人不直接决定，审核 agent 核实后照做 */}
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-xl leading-7 font-bold tracking-tight text-foreground">留言</h3>
          <p className="text-sm text-muted-foreground">
            变更单由证据门和审核 agent 判定。点「通过」「驳回」会发一条以它开头的留言，审核 agent
            核实后照做，并在变更单页回复
          </p>
        </div>

        <Card>
          <CardContent className="flex flex-col gap-6 pt-4">
            <CommentThread changeRequestId={cr.id} />
            <CommentComposer changeRequestId={cr.id} />
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
