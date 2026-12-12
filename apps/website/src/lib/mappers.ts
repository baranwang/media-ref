import {
  fromProtoChangeRequestStatus,
  fromProtoMediaType,
  isPlatformNamespace,
  type Namespace,
  type PlatformNamespace,
  type proto,
} from "@media-ref/client";
import type * as internalProto from "@media-ref/client/internal";
import { formatDateTime } from "./format";
import type {
  ApiKeyItem,
  ApiUsageKeyDay,
  AutoCheckItem,
  CardItem,
  ChangeRequestItem,
  ChangeRequestSegmentView,
  ChangeRequestTimelineStep,
  CommentItem,
  DemandItem,
  ExplorationItem,
  ExplorationPlatformView,
  ExplorationStatus,
  ReviewAgentView,
  ReviewAlertItem,
} from "./types";
import { changeRequestLink } from "./change-request-link";
import { displayImageUrl } from "@media-ref/ui/lib/media";

export { displayImageUrl, mediaItemFrom } from "@media-ref/ui/lib/media";

/** Shows with more seasons than this get the all-seasons overview. */
export const LONG_SERIES_SEASONS = 6;

type Json = Record<string, unknown>;

function asJson(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

// ---------- Cards ----------

export function cardFromProto(card: proto.CatalogCard): CardItem {
  const type = fromProtoMediaType(card.type) ?? "tv";
  return {
    id: card.mediaId ?? card.key,
    mediaId: card.mediaId ?? null,
    key: card.key,
    title: card.title,
    originalTitle: card.originalTitle ?? null,
    year: card.year ?? null,
    type,
    category: card.isAnime ? "anime" : type,
    posterUrl: displayImageUrl(card.posterUrl),
    platforms: card.platforms.filter((p): p is PlatformNamespace => isPlatformNamespace(p)),
  };
}

export function demandFromProto(entry: proto.DemandEntry): DemandItem | null {
  if (!entry.card) return null;
  return {
    id: entry.id,
    card: cardFromProto(entry.card),
    demandCount: entry.demandCount,
    season: entry.season ?? null,
    lastDemandedAt: entry.lastDemandedAt,
  };
}

const EXPLORATION_STATUSES = new Set<ExplorationStatus>([
  "approved",
  "covered",
  "in_review",
  "rejected",
  "not_found",
  "retry",
  "searching",
]);

export function explorationFromProto(item: proto.ExplorationActivity): ExplorationItem | null {
  if (!item.card) return null;
  // Jobs from before #239 list no seasons, only `season`.
  const seasons: readonly number[] = (item.seasons as readonly number[] | undefined) ?? [];
  return {
    id: item.id,
    card: cardFromProto(item.card),
    season: item.season ?? null,
    seasons: seasons.length > 0 ? [...seasons] : item.season != null ? [item.season] : [],
    startedAt: item.startedAt,
    finishedAt: item.finishedAt ?? null,
    platforms: item.platforms.map((p) => ({
      namespace: p.namespace as Namespace,
      season: p.season ?? null,
      status: EXPLORATION_STATUSES.has(p.status as ExplorationStatus)
        ? (p.status as ExplorationStatus)
        : "retry",
      reason: p.reason ?? null,
      changeRequestId: p.changeRequestId ?? null,
      liveChangeRequestId: p.liveChangeRequestId ?? null,
    })),
  };
}

type ExplorationScope = Pick<ExplorationItem, "card" | "season"> & { seasons?: readonly number[] };

/** 「第 2 季」, or 「第 2、3、5 季」 for a job that explored several seasons of one media (#239). */
export function explorationScopeText(item: ExplorationScope): string {
  if (item.card.type === "movie") return "正片";
  const seasons = item.seasons ?? [];
  if (seasons.length > 1) return `第 ${seasons.join("、")} 季`;
  const season = seasons[0] ?? item.season;
  return season === null ? "整部" : `第 ${season} 季`;
}

/** Platform names once each: a job of several seasons has one result per season and platform. */
function uniqueNames(
  platforms: readonly ExplorationPlatformView[],
  labelFor: (ns: Namespace) => string,
): string[] {
  return [...new Set(platforms.map((p) => labelFor(p.namespace)))];
}

function formatExplorationPlatformList(
  platforms: readonly ExplorationPlatformView[],
  labelFor: (ns: Namespace) => string,
): string {
  const names = uniqueNames(platforms, labelFor);
  if (names.length <= 3) {
    return names.join("、");
  }
  return `${names.slice(0, 3).join("、")}等 ${names.length} 个平台`;
}

/** One sentence for a finished exploration job, avoiding contradictions with library coverage. */
export function explorationResultText(
  item: ExplorationScope & Pick<ExplorationItem, "platforms">,
  labelFor: (ns: Namespace) => string = (ns) => ns,
): string {
  const approvedPlatforms = item.platforms.filter((p) => p.status === "approved");
  const reviewPlatforms = item.platforms.filter((p) => p.status === "in_review");
  const approved = uniqueNames(approvedPlatforms, labelFor);
  const review = uniqueNames(
    reviewPlatforms.filter((p) => !approved.includes(labelFor(p.namespace))),
    labelFor,
  );
  const covered = item.platforms.filter((p) => p.status === "covered");
  const rejected = item.platforms.filter((p) => p.status === "rejected");
  // Of several seasons, name only those something was found for.
  const foundSeasons = [
    ...new Set(
      [...approvedPlatforms, ...reviewPlatforms].flatMap((p) =>
        p.season === null ? [] : [p.season],
      ),
    ),
  ].sort((a, b) => a - b);
  const scope = explorationScopeText(
    (item.seasons?.length ?? 0) > 1 && foundSeasons.length > 0
      ? { ...item, seasons: foundSeasons, season: foundSeasons[0]! }
      : item,
  );
  const coveredText =
    covered.length > 0 ? `${formatExplorationPlatformList(covered, labelFor)}在库中已收录` : null;

  if (approved.length > 0 || review.length > 0) {
    const names = [...approved, ...review].join("、");
    const tail =
      reviewPlatforms.length === 0
        ? "已生效"
        : approvedPlatforms.length === 0
          ? "等审核 agent 判定"
          : "部分等审核 agent 判定";
    return coveredText
      ? `找到${names}上的${scope}，${tail}；${coveredText}`
      : `找到${names}上的${scope}，${tail}`;
  }
  if (covered.length > 0) {
    return rejected.length > 0
      ? `${coveredText}（${formatExplorationPlatformList(rejected, labelFor)}的结果被驳回）`
      : coveredText!;
  }
  if (rejected.length > 0) {
    return `${formatExplorationPlatformList(rejected, labelFor)}的结果被审核驳回`;
  }
  const retry = item.platforms.filter((p) => p.status === "retry");
  if (retry.length > 0) {
    return `${uniqueNames(retry, labelFor).join("、")}这次没查完，稍后再看一次`;
  }
  const platformCount = new Set(item.platforms.map((p) => p.namespace)).size;
  return platformCount > 1 ? `${platformCount} 个平台都没有找到` : "没有找到";
}

// ---------- Media detail ----------

// ---------- Change requests ----------

const FIELD_LABELS: Record<string, string> = {
  mediaType: "类型对得上",
  year: "年份对得上",
  title: "片名对得上",
  episodeCount: "集数对得上",
};

const MISSING_FIELD_LABELS: Record<string, string> = {
  mediaType: "类型没法比对",
  year: "年份没法比对",
  title: "片名没法比对",
  episodeCount: "集数没法比对",
};

const STEP2_CONFLICT_LABELS: Record<string, string> = {
  segment_season_not_found: "资料站没有这一季",
  segment_episode_out_of_range: "集数超出这一季的范围",
  segment_year_missing: "缺少这一季的首播年份",
  segment_year_mismatch: "这一季的首播年份和平台对不上",
  segment_episode_count_missing: "平台没有可逐集对位的分集",
  segment_season_episode_count_missing: "资料站还没有这一季的集数",
  segment_episode_count_mismatch: "平台集数和提交的集数范围对不上",
  target_episode_start_mismatch: "各段在平台上的起始位置不连续",
  segment_split_installment_entries: "平台把同一期拆成几条，不能逐条对应资料站的一集",
  segment_split_installment_unverified: "资料站分集不全，无法核实同一期拆分后的对应关系",
  season_finale_unverified: "没能确认平台有这一季的最后一集",
  partial_segment_spans_full_season: "平台合集比提交的集数范围更完整",
  partial_segment_outside_prefix: "平台合集超出提交的集数范围",
  non_original_default_variant: "非原版不能设为默认版本",
};

function checksFromEvidence(id: string, evidence: Json | null): AutoCheckItem[] {
  const gate = asJson(evidence?.gate);
  const step1 = asJson(gate?.step1);
  if (!step1) return [];
  const checks: AutoCheckItem[] = [];
  if (step1.matchedBy === "shared_id") {
    checks.push({
      id: `${id}-shared-id`,
      title: "和资料站的 ID 对得上",
      detail: "平台页面上的外部 ID 和这部媒体一致",
      status: "passed",
    });
  }
  const fieldChecks = asJson(step1.fieldChecks) ?? {};
  for (const [field, label] of Object.entries(FIELD_LABELS)) {
    const status = fieldChecks[field];
    if (status === "skipped" || status === undefined) continue;
    checks.push({
      id: `${id}-${field}`,
      title:
        status === "matched"
          ? label
          : status === "missing"
            ? (MISSING_FIELD_LABELS[field] ?? label)
            : label.replace("对得上", "对不上"),
      detail:
        status === "matched"
          ? "自动核对通过"
          : status === "missing"
            ? "有一边缺这项信息，交给审核 agent 核实"
            : "平台页面和资料站不一致",
      status: status === "matched" ? "passed" : status === "missing" ? "needs_confirm" : "failed",
    });
  }
  const step2 = asJson(gate?.step2);
  const step2Conflicts = Array.isArray(step2?.conflicts) ? step2.conflicts : [];
  step2Conflicts.forEach((raw, index) => {
    const conflict = asJson(raw);
    if (!conflict) return;
    const code = typeof conflict.code === "string" ? conflict.code : "";
    checks.push({
      id: `${id}-step2-${index}`,
      title: STEP2_CONFLICT_LABELS[code] ?? "提交的集数范围和平台页面不一致",
      detail: "交给审核 agent 核实",
      status: "needs_confirm",
    });
  });
  return checks;
}

/** Same id as `REVIEW_AGENT_USER_ID` in `@media-ref/core`. */
export const REVIEW_AGENT_USER_ID = "system:review-agent";

type SegmentFields = Pick<
  proto.Segment,
  "season" | "episodeStart" | "episodeEnd" | "targetEpisodeStart"
> & { nonLinear?: boolean };

function segmentView(s: SegmentFields): ChangeRequestSegmentView {
  return {
    season: s.season,
    start: s.episodeStart,
    end: s.episodeEnd ?? null,
    targetStart: s.targetEpisodeStart,
    ...(s.nonLinear ? { nonLinear: true } : {}),
  };
}

function reviewAgentFromEvidence(evidence: Json | null): ReviewAgentView | null {
  const raw = asJson(evidence?.reviewAgent);
  const verdicts = [
    "approve",
    "reject",
    "reject_with_correction",
    "keep",
    "revoke",
    "revoke_with_correction",
  ] as const;
  const verdict = verdicts.find((v) => v === raw?.verdict);
  if (!raw || !verdict) {
    return null;
  }
  const reasons = (Array.isArray(raw.reasons) ? raw.reasons : []).flatMap((r) => {
    const reason = asJson(r);
    return typeof reason?.code === "string" && typeof reason.reason === "string"
      ? [{ code: reason.code, reason: reason.reason }]
      : [];
  });
  const correction = asJson(raw.correction);
  return {
    verdict,
    reasons,
    opinion: typeof raw.opinion === "string" ? raw.opinion : null,
    correction:
      typeof correction?.season === "number" && Array.isArray(correction.segments)
        ? {
            season: correction.season,
            segments: (correction.segments as SegmentFields[]).map(segmentView),
          }
        : null,
  };
}

function timelineFor(
  cr: proto.ChangeRequest,
  status: ChangeRequestItem["status"],
  agent: ReviewAgentView | null,
): ChangeRequestTimelineStep[] {
  const byAgent = cr.reviewerUserId === REVIEW_AGENT_USER_ID;
  const steps: ChangeRequestTimelineStep[] = [
    { label: "已提交", time: formatDateTime(cr.createdAt), detail: "变更单已提交", state: "done" },
  ];
  if (status === "pending_evidence") {
    steps.push({
      label: "自动核对",
      time: "进行中",
      detail: "正在抓取平台页面并核对",
      state: "current",
    });
    steps.push({ label: "生效", time: "", detail: "核对通过后自动生效", state: "pending" });
    return steps;
  }
  steps.push({
    label: "自动核对",
    time: "",
    detail:
      status === "needs_review"
        ? "有拿不准的地方，已转交审核 agent"
        : status === "closed"
          ? "核对完成，这个合集已经生效"
          : "核对完成",
    state: "done",
  });
  if (status === "needs_review") {
    steps.push({
      label: "待审核",
      time: "进行中",
      detail: "等审核 agent 判定通过或驳回",
      state: "current",
    });
  } else if (status === "approved") {
    steps.push({
      label: "已生效",
      time: formatDateTime(cr.reviewedAt),
      detail: byAgent
        ? "审核 agent 已批准，关联已经生效"
        : cr.reviewerUserId
          ? "审核员已批准，关联已经生效"
          : "自动核对通过，已自动生效",
      state: "done",
    });
  } else if (status === "closed") {
    steps.push({
      label: "已关闭",
      time: formatDateTime(cr.reviewedAt),
      detail: "库里已有这个合集并已生效，提交的集数都已覆盖，无需改动",
      state: "done",
    });
  } else if (status === "rejected") {
    const revoked = agent?.verdict === "revoke" || agent?.verdict === "revoke_with_correction";
    steps.push({
      label: revoked ? "已撤下" : "已驳回",
      time: formatDateTime(cr.reviewedAt),
      detail: agent?.correction
        ? `审核 agent ${revoked ? "撤下" : "驳回"}并改正为第 ${agent.correction.season} 季，会按改正重新提交`
        : revoked
          ? "审核 agent 按留言核实后撤下了这条关联"
          : byAgent
            ? `审核 agent 驳回${cr.decisionReason ? `：${cr.decisionReason}` : ""}`
            : (cr.decisionReason ?? "审核员驳回了这张变更单"),
      state: "done",
    });
  }
  return steps;
}

export function changeRequestFromProto(cr: proto.ChangeRequest): ChangeRequestItem {
  const status = fromProtoChangeRequestStatus(cr.status) ?? "needs_review";
  const evidence = asJson(cr.evidence);
  const collection = asJson(evidence?.collection);
  const namespace = cr.namespace as Namespace;
  const reviewAgent = reviewAgentFromEvidence(evidence);
  return {
    id: cr.id,
    status,
    mediaId: cr.mediaId ?? null,
    targetKey: cr.mediaId ?? targetKeyOf(cr.target),
    namespace,
    nativeId: cr.nativeId,
    pageLink: changeRequestLink(
      namespace,
      cr.nativeId,
      cr.rawNativeId,
      asJson(evidence?.resolvedPage),
      collection,
    ),
    pageTitle: typeof collection?.title === "string" ? collection.title : null,
    pageEpisodeCount:
      typeof collection?.featureEpisodeCount === "number" ? collection.featureEpisodeCount : null,
    variantId: cr.variantId ?? null,
    variantLabel: cr.variantDescription ?? null,
    segments: cr.segments.map(segmentView),
    replacesAssociationId: cr.replacesAssociationId ?? null,
    conflictReason: cr.conflictReason ?? null,
    decisionReason: cr.decisionReason ?? null,
    reviewerUserId: cr.reviewerUserId ?? null,
    reviewedByAgent: cr.reviewerUserId === REVIEW_AGENT_USER_ID,
    reviewAgent,
    submitterUserId: cr.submitterUserId,
    createdAt: cr.createdAt,
    reviewedAt: cr.reviewedAt ?? null,
    checks: checksFromEvidence(cr.id, evidence),
    timeline: timelineFor(cr, status, reviewAgent),
  };
}

/**
 * Comments and the review agent's replies as one thread, oldest first. A person's comment is
 * `waiting` until a reply answers it.
 */
export function commentThreadFrom(comments: proto.ChangeRequestComment[]): CommentItem[] {
  const answered = new Set(comments.flatMap((c) => c.replyToIds));
  return [...comments]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((c) => {
      const byAgent = c.authorUserId === REVIEW_AGENT_USER_ID;
      return {
        id: c.id,
        byAgent,
        author: byAgent ? "审核 agent" : c.authorName || "用户",
        content: c.content,
        createdAt: c.createdAt,
        waiting: !byAgent && !answered.has(c.id),
      };
    });
}

const SHORTCUT_PREFIX = { approve: "通过：", reject: "驳回：" } as const;

/** A comment's content; the 通过 and 驳回 shortcuts start it with 「通过：」 or 「驳回：」. */
export function commentContent(note: string, shortcut?: keyof typeof SHORTCUT_PREFIX): string {
  const text = note.trim();
  if (!shortcut) return text;
  const prefix = SHORTCUT_PREFIX[shortcut];
  return text.startsWith(prefix) ? text : `${prefix}${text}`;
}

/** One change request as GetChangeRequest returns it, with the request its collection went live through. */
export function changeRequestFromGetResponse(
  res: proto.GetChangeRequestResponse,
): ChangeRequestItem | null {
  return res.changeRequest
    ? {
        ...changeRequestFromProto(res.changeRequest),
        liveChangeRequestId: res.liveChangeRequestId ?? null,
      }
    : null;
}

/** Catalog key for a change-request target ref, e.g. `tmdb:tv:1429`. */
export function targetKeyOf(ref: proto.MediaRef | undefined): string {
  const id = ref?.id;
  switch (id?.case) {
    case "mediaId":
      return id.value;
    case "tmdb":
      return `tmdb:${id.value.type === 1 ? "movie" : "tv"}:${id.value.id}`;
    case "imdb":
      return `imdb:${id.value}`;
    case "douban":
      return `douban:${id.value}`;
    case "bangumi":
      return `bangumi:${id.value}`;
    case "tvdb":
      return `tvdb:${id.value.id}`;
    case "trakt":
      return `trakt:${id.value.type === 1 ? "movie" : "show"}:${id.value.id}`;
    default:
      return "";
  }
}

/** Short Chinese label for a conflict reason code, for queue tags. */
export function conflictTagFor(reason: string | null): string | null {
  if (!reason) return null;
  if (reason.includes("overlap")) return "和已有记录重叠";
  if (reason.endsWith("episode_count_missing")) return "缺少集数";
  if (reason.includes("episode")) return "集数对不上";
  if (reason.includes("year")) return "年份对不上";
  if (reason.includes("title")) return "片名对不上";
  if (reason.includes("lock")) return "挑战已锁定记录";
  if (reason === "evidence_unavailable") return "自动核对失败";
  return "自动核对有冲突";
}

// ---------- Review alerts ----------

const ALERT_LABELS: Record<
  string,
  { badge: string; title: string; severity: ReviewAlertItem["severity"] }
> = {
  locked_association_delisted: {
    badge: "页面打不开",
    title: "已锁定的播放页打不开了",
    severity: "destructive",
  },
  locked_association_challenged: {
    badge: "记录被质疑",
    title: "有人提交了和已锁定记录冲突的变更",
    severity: "warning",
  },
  agent_external_id_conflict: {
    badge: "编号冲突",
    title: "探索找到的外部编号已属于另一部媒体",
    severity: "warning",
  },
  association_content_mismatch: {
    badge: "内容不符",
    title: "播放页内容和记录不一致",
    severity: "warning",
  },
  segments_needs_review: {
    badge: "分季变化",
    title: "资料站的分季或集数变了",
    severity: "warning",
  },
  tmdb_missing_or_merged: {
    badge: "资料站缺失",
    title: "TMDB 上找不到这部媒体了",
    severity: "destructive",
  },
  seed_evidence_failed: {
    badge: "导入待核对",
    title: "导入的关联没能自动核对",
    severity: "warning",
  },
};

export function reviewAlertFromProto(alert: internalProto.ReviewAlert): ReviewAlertItem {
  const details = asJson(alert.details) ?? {};
  const label = ALERT_LABELS[alert.alertType] ?? {
    badge: "需要处理",
    title: alert.alertType,
    severity: "warning" as const,
  };
  const namespace = typeof details.namespace === "string" ? (details.namespace as Namespace) : null;
  const subject =
    typeof details.mediaTitle === "string"
      ? `《${details.mediaTitle}》`
      : namespace && typeof details.nativeId === "string"
        ? `${namespace}:${details.nativeId}`
        : "";
  const reason = typeof details.reason === "string" ? details.reason : "";
  return {
    id: alert.id,
    alertType: alert.alertType,
    namespace,
    badge: label.badge,
    severity: label.severity,
    title: subject ? `${subject} ${label.title}` : label.title,
    description: reason,
    createdAt: alert.createdAt,
    mediaId: alert.mediaId ?? null,
    associationId: alert.associationId ?? null,
  };
}

// ---------- API keys ----------

export function apiKeyFromProto(
  key: internalProto.ApiKeySummary,
  lastUsed: Map<string, string>,
): ApiKeyItem {
  return {
    id: key.id,
    name: key.name ?? "未命名密钥",
    prefix: `${key.start ?? key.prefix ?? ""}••••`,
    canSubmit: key.canSubmit,
    canReview: key.canReview,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt ?? null,
    lastUsedAt: lastUsed.get(key.id) ?? null,
  };
}

/**
 * Stacked bar segment percentages for the 14-day API usage chart. Non-zero segments keep at least
 * a 1.5% sliver; any overflow past 100% comes off the largest segment (the first one on ties).
 */
export function stackHeights(values: readonly number[], max: number): number[] {
  if (max <= 0) return values.map(() => 0);
  const pcts = values.map((value) => (value > 0 ? Math.max((value / max) * 100, 1.5) : 0));
  const excess = pcts.reduce((sum, pct) => sum + pct, 0) - 100;
  if (excess > 0) {
    const largest = pcts.indexOf(Math.max(...pcts));
    pcts[largest] = Math.max(0, pcts[largest]! - excess);
  }
  return pcts;
}

export const OTHER_USAGE_SERIES = "__other";

/**
 * Splits the per-key usage rows into chart series: the `limit` busiest keys by total, then one
 * "其他" series for the rest. `dates` fixes the x axis (zero-filled); rows for other dates are
 * ignored. Each day's `values` lines up with `series`.
 */
export function usageByKey(
  keyDays: readonly ApiUsageKeyDay[],
  dates: readonly string[],
  keyNames: ReadonlyMap<string, string>,
  limit = 5,
): {
  series: Array<{ id: string; name: string; total: number }>;
  days: Array<{ date: string; values: number[] }>;
} {
  const totals = new Map<string, number>();
  for (const row of keyDays) {
    totals.set(row.keyId, (totals.get(row.keyId) ?? 0) + row.found + row.notFound + row.submitted);
  }
  const ranked = [...totals].filter(([, total]) => total > 0).sort((a, b) => b[1] - a[1]);
  const top = ranked.length > limit + 1 ? ranked.slice(0, limit) : ranked;
  const series = top.map(([id, total]) => ({ id, name: keyNames.get(id) ?? id, total }));
  const rest = ranked.slice(top.length);
  if (rest.length > 0) {
    series.push({
      id: OTHER_USAGE_SERIES,
      name: `其他 ${rest.length} 把密钥`,
      total: rest.reduce((sum, [, total]) => sum + total, 0),
    });
  }
  const indexOf = new Map(top.map(([id], index) => [id, index]));
  const byDate = new Map(dates.map((date) => [date, series.map(() => 0)]));
  for (const row of keyDays) {
    const values = byDate.get(row.date);
    if (!values) continue;
    const index = indexOf.get(row.keyId) ?? (rest.length > 0 ? series.length - 1 : -1);
    if (index < 0) continue;
    values[index]! += row.found + row.notFound + row.submitted;
  }
  return { series, days: [...byDate].map(([date, values]) => ({ date, values })) };
}
