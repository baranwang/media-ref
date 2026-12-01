import type { ChangeRequestLink } from "./change-request-link";
import type {
  ChangeRequestStatus,
  MediaType,
  Namespace,
  PlatformNamespace,
} from "@media-ref/client";
import type { MediaCategory } from "@media-ref/ui/lib/media";

export type {
  CatalogDirectoryRow,
  CoverageSegment,
  MediaCategory,
  MediaItem,
  MediaSeasonInfo,
  PlatformVariantRow,
} from "@media-ref/ui/lib/media";

/** A title on a list/grid. `id` is the route param for `/media/$mediaId`. */
export interface CardItem {
  id: string;
  /** Set when the title exists in MediaRef. */
  mediaId: string | null;
  /** Catalog key, e.g. `tmdb:tv:1429`; also the change-request target for new titles. */
  key: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  type: MediaType;
  category: MediaCategory;
  posterUrl: string | null;
  platforms: PlatformNamespace[];
}

export interface DemandItem {
  id: string;
  card: CardItem;
  demandCount: number;
  season: number | null;
  lastDemandedAt: string;
}

export type ExplorationStatus =
  | "approved"
  | "covered"
  | "in_review"
  | "rejected"
  | "not_found"
  | "retry"
  | "searching";

export interface ExplorationPlatformView {
  namespace: Namespace;
  /** Set in a job that explored several seasons of one media (#239). */
  season: number | null;
  status: ExplorationStatus;
  reason: string | null;
  changeRequestId: string | null;
  liveChangeRequestId: string | null;
}

export interface ExplorationItem {
  id: string;
  card: CardItem;
  season: number | null;
  /** Every season the job explored; one search of each platform covers them all. */
  seasons: number[];
  startedAt: string;
  finishedAt: string | null;
  platforms: ExplorationPlatformView[];
}

export interface ExplorationPage {
  running: ExplorationItem[];
  recent: ExplorationItem[];
  summary: { explored: number; found: number; approved: number; inReview: number } | null;
  nextBefore: string | null;
}

export interface AutoCheckItem {
  id: string;
  title: string;
  detail: string;
  status: "passed" | "needs_confirm" | "failed";
}

export interface ChangeRequestTimelineStep {
  label: string;
  time: string;
  detail: string;
  state: "done" | "current" | "pending";
}

export interface ChangeRequestSegmentView {
  season: number;
  start: number;
  end: number | null;
  targetStart: number;
  nonLinear?: boolean;
}

/** What the review agent concluded, from `evidence.reviewAgent`. */
/** A comment on a change request, or the review agent's reply, in the thread. */
export interface CommentItem {
  id: string;
  byAgent: boolean;
  author: string;
  content: string;
  createdAt: string;
  /** A person's comment no agent reply has answered yet. */
  waiting: boolean;
}

export interface ReviewAgentView {
  /** keep and revoke* are its answers to comments on an approved request. */
  verdict:
    | "approve"
    | "reject"
    | "reject_with_correction"
    | "keep"
    | "revoke"
    | "revoke_with_correction";
  /** One per conflict code it explained. */
  reasons: { code: string; reason: string }[];
  opinion: string | null;
  /** The corrected season and segments when it rejected with a correction. */
  correction: { season: number; segments: ChangeRequestSegmentView[] } | null;
}

export interface ChangeRequestItem {
  id: string;
  status: ChangeRequestStatus;
  /** Media in the library, when the target already exists. */
  mediaId: string | null;
  /** Change-request target key (catalog key or media id). */
  targetKey: string;
  namespace: Namespace;
  nativeId: string;
  pageLink: ChangeRequestLink | null;
  /** Title of the platform page, from the evidence check. */
  pageTitle: string | null;
  pageEpisodeCount: number | null;
  variantId: string | null;
  variantLabel: string | null;
  segments: ChangeRequestSegmentView[];
  replacesAssociationId?: string | null;
  conflictReason: string | null;
  decisionReason: string | null;
  /** Null when the evidence gate approved it automatically. */
  reviewerUserId: string | null;
  /** The review agent approved or rejected it (not a human reviewer). */
  reviewedByAgent: boolean;
  reviewAgent: ReviewAgentView | null;
  submitterUserId: string;
  createdAt: string;
  reviewedAt: string | null;
  checks: AutoCheckItem[];
  timeline: ChangeRequestTimelineStep[];
  /**
   * Another approved change request whose mapping of this collection is live (only from
   * GetChangeRequest; undefined in lists).
   */
  liveChangeRequestId?: string | null;
}

export interface ReviewAlertItem {
  id: string;
  alertType: string;
  namespace: Namespace | null;
  badge: string;
  severity: "destructive" | "warning";
  title: string;
  description: string;
  createdAt: string;
  mediaId: string | null;
  associationId: string | null;
}

export interface ApiKeyItem {
  id: string;
  name: string;
  prefix: string;
  canSubmit: boolean;
  canReview: boolean;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export interface ApiTrendDay {
  /** `MM-DD` */
  date: string;
  found: number;
  notFound: number;
  submitted: number;
}

export interface ApiUsageKeyDay extends ApiTrendDay {
  keyId: string;
}

export interface ApiUsageClient {
  keyId: string;
  /** `get_media` | `batch_get_media` | `create_change_request`, or empty for older records. */
  endpoint: string;
  /** First User-Agent product token, or empty. */
  client: string;
  count: number;
}
