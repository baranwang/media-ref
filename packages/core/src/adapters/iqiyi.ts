import type { MediaType } from "@media-ref/client";
import { createHash } from "node:crypto";
import type { ExternalHttpResponse, OutboundClient } from "../outbound.ts";
import { selectBroadcastEpisodes } from "./variety.ts";
import {
  AdapterTransientError,
  InvalidNativeIdError,
  type AdapterSearchCandidate,
  type AdapterSearchQuery,
  type AdapterSearchResult,
  type CollectionEvidenceResult,
  type FeatureEpisode,
  type ParsedNativeIdInput,
  type Tier3Adapter,
  collectionCredits,
  personNames,
} from "./types.ts";

/**
 * iQIYI (`iqiyi`) Platform Adapter (Tier 1, Tier 2 & Tier 3).
 *
 * Canonical ID (`canonicalId`):
 * - Numeric `qipuId` / `albumId` string matching `/^[1-9]\d{5,}$/` (typically 9-16 digits):
 *   - Multi-episode collections (TV drama, anime, documentary, variety, kids) use `albumId`,
 *     whose digits end in `01` (e.g. `5328486914190101` for 狂飙, `202861101` for 航海王).
 *   - Single movies use `tvId` (which `video/video/baseinfo` also returns as `albumId === tvId`),
 *     whose digits end in `00` (e.g. `923452300` for 流浪地球, `7292991076670500` for 流浪地球2).
 *
 * Tier 1 URL & ID Conversion Rules:
 * - Bare numeric `albumId` (`/^[1-9]\d{5,}$/`, not ending in `00`) -> canonical directly (no
 *   outbound call). A bare `00` tvId may be one TV episode, so it is normalized via
 *   `video/video/baseinfo` -> `data.albumId` (a movie returns its own tvId).
 * - Album URLs (`https://www.iqiyi.com/a_<hash>.html`, `https://m.iqiyi.com/a_<hash>.html`,
 *   `http://iqiyi.com/a_<hash>.html`, or bare `a_<hash>`):
 *   - Fetch desktop SSR HTML `https://www.iqiyi.com/a_<hash>.html` via `OutboundClient`
 *     (`kind: "platform"`, `namespace: "iqiyi"`), extracting `"albumId"` (or fallback `"qipuId"`).
 * - Video / share URLs (`https://www.iqiyi.com/v_<hash>.html`, `https://m.iqiyi.com/v_<hash>.html`,
 *   `http://iqiyi.com/v_<hash>.html`, or bare `v_<hash>`):
 *   - Desktop `www.iqiyi.com/v_<hash>.html` returns a 48 KB SPA shell without IDs, so rewrite host
 *     to mobile SSR `https://m.iqiyi.com/v_<hash>.html` with a mobile User-Agent.
 *   - Extract the page's own `"qipuId"` (from its `loadInfo` / `videoInfo` record, else the first
 *     `"qipuId"` / `"tvId"`) and normalize via
 *     `GET https://pcw-api.iqiyi.com/video/video/baseinfo/<qipuId>` -> `data.albumId`. A bare
 *     `"albumId"` is used only when no qipuId exists: the page's first `"albumId"` usually belongs
 *     to a recommended title, not the page's video.
 * - Unrecognized hosts/paths, non-album/video URLs, HTTP 404/410, or pages lacking a valid
 *   `albumId` / `qipuId` throw `InvalidNativeIdError`.
 *
 * Tier 2 Metadata & Feature Episodes (`fetchCollection`):
 * - TV/series albums:
 *   - `GET https://pcw-api.iqiyi.com/album/album/baseinfo/<id>` for title, `channelId`, and premiere
 *     year from `firstVideo.period` or CST (`UTC+8`) year of `publishTime` (never `data.period`
 *     on TV albums, because `data.period` holds the latest episode air date). An album of one
 *     film-length feature takes the album's `publishTime` year when that is earlier (#582).
 *   - `GET https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=<id>&page=<p>&size=50` paginating
 *     `data.epsodelist` and keeping only `contentType === 1` feature episodes. When every episode
 *     has a distinct positive `order` (its episode number) the list is sorted by it, and a gap in
 *     those numbers (a taken-down episode) leaves `featureEpisodeCount` null.
 *   - avlistinfo can answer `A00003` for one album at every page that reaches a bad row (拔刺,
 *     #342). The list then comes from the `selector_bk` block of the signed `lw/base_info` page
 *     for the album's first episode (`content_type === 1`, numbered by `album_order`). When that
 *     page has no list for the album, the album is found with no feature episodes and an unknown
 *     count, so the gate rejects the mapping instead of retrying it forever.
 * - Movies (`id` ending in `00`, or fallback when `album/album/baseinfo` returns `A00001`):
 *   - `GET https://pcw-api.iqiyi.com/video/video/baseinfo/<id>` for title, `channelId`, release
 *     year (`period` / `publishTime`), and 1 feature item.
 *
 * Tier 3 Search (`search`, Ticket #30):
 * - Unauthenticated `GET https://search.video.iqiyi.com/o?if=html5&key=<keyword>&pageNum=<page>&pageSize=<size>&site=iqiyi`.
 * - Parses `data.docinfos[].albumDocInfo`, filtering strictly to `siteId === "iqiyi"` and valid
 *   numeric `albumId` / `qipu_id`, deduplicating by `canonicalId`, and mapping `channel`,
 *   `releaseDate`, and `itemTotalNumber`.
 */

const IQIYI_ALLOWED_HOSTS = new Set(["iqiyi.com", "www.iqiyi.com", "m.iqiyi.com"]);

const BARE_QIPU_PATTERN = /^[1-9]\d{5,}$/;
const BARE_ALBUM_HASH_PATTERN = /^a_([A-Za-z0-9]{4,})$/;
const BARE_VIDEO_HASH_PATTERN = /^v_([A-Za-z0-9]{4,})$/;

const URL_ALBUM_PATH_PATTERN = /^\/a_([A-Za-z0-9]+)\.html$/;
const URL_VIDEO_PATH_PATTERN = /^\/v_([A-Za-z0-9]+)\.html$/;

const IQIYI_DESKTOP_ALBUM_BASE = "https://www.iqiyi.com";
const IQIYI_MOBILE_VIDEO_BASE = "https://m.iqiyi.com";
const IQIYI_ALBUM_BASEINFO_API = "https://pcw-api.iqiyi.com/album/album/baseinfo";
const IQIYI_ALBUM_AVLIST_API = "https://pcw-api.iqiyi.com/albums/album/avlistinfo";
const IQIYI_VIDEO_BASEINFO_API = "https://pcw-api.iqiyi.com/video/video/baseinfo";
const IQIYI_SEARCH_API = "https://search.video.iqiyi.com/o";
/** " search key is invalid ": a blocked word or too long a keyword, the same on every request. */
const IQIYI_SEARCH_KEYWORD_REFUSED_CODE = "A00004";

const IQIYI_AVLIST_PAGE_SIZE = 50;
const IQIYI_MAX_AVLIST_PAGES = 100;
const IQIYI_SEARCH_DEFAULT_PAGE_SIZE = 10;
const IQIYI_SEARCH_MAX_PAGE_SIZE = 20;
/** Above the 45-55 minutes of a documentary episode, so a series with one episode up is no film. */
const IQIYI_FILM_MIN_DURATION_SECONDS = 60 * 60;
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

const IQIYI_TV_CHANNEL_NAMES = new Set(["电视剧", "纪录片", "动漫", "综艺", "儿童", "少儿"]);

const IQIYI_API_HEADERS: Record<string, string> = {
  referer: "https://www.iqiyi.com/",
  accept: "application/json",
};

const IQIYI_DESKTOP_HTML_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  referer: "https://www.iqiyi.com/",
};

const IQIYI_MOBILE_HTML_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  referer: "https://m.iqiyi.com/",
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parsePositiveIdString(value: unknown): string | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && /^[1-9]\d*$/.test(value.trim()) ? value.trim() : null;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

function parseQipuId(value: unknown): string | null {
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value) && value >= 100_000) {
      return String(value);
    }
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (BARE_QIPU_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function parseFourDigitYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return raw >= 1800 && raw <= 3000 ? raw : null;
  }
  if (typeof raw !== "string") {
    return null;
  }
  const match = raw.trim().match(/^(\d{4})/);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  return Number.isInteger(year) && year >= 1800 && year <= 3000 ? year : null;
}

function parseTimestampYearCst(raw: unknown): number | null {
  let num: number | null = null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    num = raw;
  } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      num = parsed;
    }
  }
  if (num === null) {
    return null;
  }
  const ms = num > 1e11 ? num : num > 1e8 ? num * 1000 : null;
  if (ms === null) {
    return null;
  }
  const date = new Date(ms + CST_OFFSET_MS);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const year = date.getUTCFullYear();
  return year >= 1800 && year <= 3000 ? year : null;
}

function parseDateString(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const hyphenMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (hyphenMatch) {
    return `${hyphenMatch[1]}-${hyphenMatch[2]}-${hyphenMatch[3]}`;
  }
  const compactMatch = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compactMatch) {
    return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  }
  return null;
}

function parseTimestampDateCst(raw: unknown): string | null {
  let num: number | null = null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    num = raw;
  } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      num = parsed;
    }
  }
  if (num === null) {
    return null;
  }
  const ms = num > 1e11 ? num : num > 1e8 ? num * 1000 : null;
  if (ms === null) {
    return null;
  }
  const date = new Date(ms + CST_OFFSET_MS);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

function parseDurationSeconds(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.round(secs) : null;
  }
  const parts = trimmed.split(":");
  if (parts.length === 2 || parts.length === 3) {
    const nums = parts.map((p) => Number(p));
    if (nums.every((n) => Number.isInteger(n) && n >= 0)) {
      const total =
        parts.length === 3 ? nums[0]! * 3600 + nums[1]! * 60 + nums[2]! : nums[0]! * 60 + nums[1]!;
      return total > 0 ? total : null;
    }
  }
  return null;
}

/** 纪录片, 动漫 and 儿童 hold films as well as series: their tv names the channel, not the form. */
const IQIYI_GENRE_CHANNELS: ReadonlySet<number> = new Set([3, 4, 15]);

function isIqiyiGenreChannel(rawChannelId: unknown): boolean {
  const channelId =
    typeof rawChannelId === "number" ? rawChannelId : parsePositiveInt(rawChannelId);
  return channelId !== null && IQIYI_GENRE_CHANNELS.has(channelId);
}

function mapIqiyiMediaType(rawChannelId: unknown): MediaType | null {
  const channelId =
    typeof rawChannelId === "number" ? rawChannelId : parsePositiveInt(rawChannelId);
  if (channelId === null) {
    return null;
  }
  if (channelId === 1) {
    return "movie";
  }
  if (
    channelId === 2 ||
    channelId === 3 ||
    channelId === 4 ||
    channelId === 6 ||
    channelId === 15
  ) {
    return "tv";
  }
  return null;
}

function parseRetryAfterMs(headers: Record<string, string>): number | undefined {
  const raw = headers["retry-after"];
  if (!raw) {
    return undefined;
  }
  const seconds = Number.parseInt(raw.trim(), 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds * 1000;
  }
  return undefined;
}

function parseHttpUrl(raw: unknown): string | null {
  const value = nonEmptyString(raw);
  if (!value) {
    return null;
  }
  return /^https?:\/\//i.test(value) ? value : null;
}

function mapIqiyiSearchChannel(rawChannel: unknown): MediaType | null {
  if (typeof rawChannel === "number") {
    return mapIqiyiMediaType(rawChannel);
  }
  const raw = nonEmptyString(rawChannel);
  if (!raw) {
    return null;
  }
  const parts = raw.split(/[,，]/).map((part) => part.trim());
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const mappedId = mapIqiyiMediaType(parts[i]);
    if (mappedId !== null) {
      return mappedId;
    }
  }
  const label = parts[0];
  if (label === "电影") {
    return "movie";
  }
  if (label && IQIYI_TV_CHANNEL_NAMES.has(label)) {
    return "tv";
  }
  return null;
}

function isFeatureContentType(rawContentType: unknown): boolean {
  return rawContentType === 1 || rawContentType === "1";
}

function collectAliases(data: Record<string, unknown>, primaryTitle: string): string[] {
  const seen = new Set<string>([primaryTitle]);
  const aliases: string[] = [];

  const addCandidate = (value: unknown) => {
    const str = nonEmptyString(value);
    if (!str || seen.has(str)) {
      return;
    }
    seen.add(str);
    aliases.push(str);
  };

  addCandidate(data.englishName);
  addCandidate(data.originName);
  addCandidate(data.originalName);
  addCandidate(data.secondTitle);

  const rawAlias = nonEmptyString(data.alias);
  if (rawAlias) {
    addCandidate(rawAlias);
    for (const part of rawAlias.split(/[/／、,，|;；]/)) {
      addCandidate(part);
    }
  }

  return aliases;
}

function extractNamedIdFromHtml(
  html: string,
  fieldName: "albumId" | "qipuId" | "tvId",
): string | null {
  const patterns = [
    new RegExp(`["']${fieldName}["']\\s*:\\s*["']?([1-9]\\d{5,})["']?(?=[\\s,}\\];&]|$)`, "g"),
    new RegExp(
      `\\\\"${fieldName}\\\\"\\s*:\\s*(?:\\\\")?([1-9]\\d{5,})(?:\\\\")?(?=[\\s,}\\];\\\\]|$)`,
      "g",
    ),
    new RegExp(
      `(?<![A-Za-z0-9_$])${fieldName}\\s*[:=]\\s*["']?([1-9]\\d{5,})["']?(?=[\\s,}\\];&]|$)`,
      "g",
    ),
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const candidate = match[1];
      if (candidate && BARE_QIPU_PATTERN.test(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function parseIqiyiApiEnvelope(
  response: ExternalHttpResponse,
):
  | { ok: true; code: string; data: unknown; errMsg: string | null }
  | { ok: false; transientReason: string } {
  if (response.status === 404) {
    return { ok: true, code: "A00001", data: null, errMsg: "http_404" };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, transientReason: `http_${response.status}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return { ok: false, transientReason: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, transientReason: "unexpected_payload" };
  }

  const record = parsed as Record<string, unknown>;
  const code = nonEmptyString(record.code);
  if (!code) {
    return { ok: false, transientReason: "missing_code" };
  }

  return {
    ok: true,
    code,
    data: record.data,
    errMsg: nonEmptyString(record.errMsg) ?? nonEmptyString(record.msg),
  };
}

function isIqiyiNotFoundCode(code: string): boolean {
  return code === "A00001" || code === "A00004";
}

export function parseIqiyiInput(raw: string): ParsedNativeIdInput | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (BARE_QIPU_PATTERN.test(trimmed)) {
    // A `00` id is a video tvId: a movie (its own album) or one TV episode, told apart only upstream.
    return { kind: "qipu", id: trimmed, canonicalId: trimmed.endsWith("00") ? null : trimmed };
  }

  const bareAlbumMatch = trimmed.match(BARE_ALBUM_HASH_PATTERN);
  if (bareAlbumMatch) {
    return { kind: "album_page", id: bareAlbumMatch[1]!, canonicalId: null };
  }

  const bareVideoMatch = trimmed.match(BARE_VIDEO_HASH_PATTERN);
  if (bareVideoMatch) {
    return { kind: "video_page", id: bareVideoMatch[1]!, canonicalId: null };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return null;
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (!IQIYI_ALLOWED_HOSTS.has(host)) {
    return null;
  }

  const pathname = parsedUrl.pathname;
  const albumMatch = pathname.match(URL_ALBUM_PATH_PATTERN);
  if (albumMatch) {
    return { kind: "album_page", id: albumMatch[1]!, canonicalId: null };
  }

  const videoMatch = pathname.match(URL_VIDEO_PATH_PATTERN);
  if (videoMatch) {
    return { kind: "video_page", id: videoMatch[1]!, canonicalId: null };
  }

  return null;
}

async function normalizeVideoQipuIdToAlbumId(
  rawInput: string,
  qipuId: string,
  outbound: OutboundClient,
): Promise<string> {
  const url = `${IQIYI_VIDEO_BASEINFO_API}/${encodeURIComponent(qipuId)}`;
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_API_HEADERS,
    });
  } catch (error) {
    throw new AdapterTransientError(
      "iqiyi",
      error instanceof Error ? error.message : "Failed to fetch iQIYI video baseinfo",
    );
  }

  const envelope = parseIqiyiApiEnvelope(response);
  if (!envelope.ok) {
    throw new AdapterTransientError("iqiyi", envelope.transientReason);
  }
  if (isIqiyiNotFoundCode(envelope.code)) {
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      envelope.errMsg ?? `iQIYI video ${qipuId} not found`,
    );
  }
  if (envelope.code !== "A00000") {
    throw new AdapterTransientError("iqiyi", `iqiyi_code_${envelope.code}`);
  }

  const data = asRecord(envelope.data);
  const albumId = data ? parseQipuId(data.albumId) : null;
  if (!albumId) {
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      `iQIYI video ${qipuId} baseinfo did not contain a valid albumId`,
    );
  }

  return albumId;
}

async function resolveAlbumPageToCanonicalId(
  rawInput: string,
  albumHash: string,
  outbound: OutboundClient,
): Promise<string> {
  const url = `${IQIYI_DESKTOP_ALBUM_BASE}/a_${encodeURIComponent(albumHash)}.html`;
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_DESKTOP_HTML_HEADERS,
    });
  } catch (error) {
    throw new AdapterTransientError(
      "iqiyi",
      error instanceof Error ? error.message : "Failed to fetch iQIYI album page",
    );
  }

  if (response.status === 404 || response.status === 410) {
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      `iQIYI album page returned HTTP ${response.status}`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new AdapterTransientError("iqiyi", `http_${response.status}`);
  }

  const albumId =
    extractNamedIdFromHtml(response.body, "albumId") ??
    extractNamedIdFromHtml(response.body, "qipuId");

  if (!albumId) {
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      "iQIYI album page did not contain a valid albumId or qipuId",
    );
  }

  return albumId;
}

async function resolveVideoPageToCanonicalId(
  rawInput: string,
  videoHash: string,
  outbound: OutboundClient,
): Promise<string> {
  // Rewrite www.iqiyi.com / iqiyi.com to m.iqiyi.com because desktop /v_<hash>.html returns
  // a 48 KB SPA shell without IDs, whereas mobile SSR embeds albumId and qipuId.
  const url = `${IQIYI_MOBILE_VIDEO_BASE}/v_${encodeURIComponent(videoHash)}.html`;
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_MOBILE_HTML_HEADERS,
    });
  } catch (error) {
    throw new AdapterTransientError(
      "iqiyi",
      error instanceof Error ? error.message : "Failed to fetch iQIYI mobile video page",
    );
  }

  if (response.status === 404 || response.status === 410) {
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      `iQIYI video page returned HTTP ${response.status}`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new AdapterTransientError("iqiyi", `http_${response.status}`);
  }

  // The page also embeds recommended titles with their own `albumId`s (功夫 and X战警2 both list
  // 三生三世十里桃花 `732669800` first), so resolve the page's own video: its `loadInfo` /
  // `videoInfo` qipuId, normalized through video/baseinfo. A bare `albumId` is a last resort.
  const ownRecordAt = response.body.search(/["\\]*(?:loadInfo|videoInfo)["\\]*\s*:\s*\{/);
  const ownRecord = ownRecordAt >= 0 ? response.body.slice(ownRecordAt) : "";
  const qipuId =
    extractNamedIdFromHtml(ownRecord, "qipuId") ??
    extractNamedIdFromHtml(response.body, "qipuId") ??
    extractNamedIdFromHtml(response.body, "tvId");
  if (!qipuId) {
    const albumId = extractNamedIdFromHtml(response.body, "albumId");
    if (albumId) {
      return albumId;
    }
    throw new InvalidNativeIdError(
      "iqiyi",
      rawInput,
      "iQIYI video page did not contain a valid albumId or qipuId",
    );
  }

  return normalizeVideoQipuIdToAlbumId(rawInput, qipuId, outbound);
}

type FetchAvListResult =
  | { status: "ok"; episodes: FeatureEpisode[] | null; numberingGap: boolean }
  // avlistinfo cannot list this album; another source has to (#342).
  | { status: "unavailable"; reason: string }
  | { status: "transient_error"; reason: string };

type EpisodeListResult = Exclude<FetchAvListResult, { status: "unavailable" }>;

// avlistinfo's backend fails on some albums with this code at every page that reaches a bad row
// (拔刺: size=50 never answers, size=5 stops at page 4), so retrying it does not help.
const IQIYI_AVLIST_UNAVAILABLE_CODE = "A00003";

const IQIYI_LW_BASE_INFO_API = "https://www.iqiyi.com/prelw/tvg/v2/lw/base_info";
// Public signing secret of iQIYI's web client for the lw/tvg endpoints.
const IQIYI_LW_SECRET = "howcuteitis";
const IQIYI_PREVIEW_MARK = 17;

function signIqiyiLwParams(params: Record<string, string>): string {
  const base = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return createHash("md5")
    .update(`${base}&secret_key=${IQIYI_LW_SECRET}`)
    .digest("hex")
    .toUpperCase();
}

async function fetchIqiyiJson(
  url: string,
  outbound: OutboundClient,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; reason: string }> {
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_API_HEADERS,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "iqiyi_request_failed" };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, reason: `http_${response.status}` };
  }
  try {
    const parsed = asRecord(JSON.parse(response.body));
    return parsed ? { ok: true, data: parsed } : { ok: false, reason: "unexpected_payload" };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

/** Follows a page URL named by an lw response, only to iQIYI over HTTPS. */
async function fetchIqiyiLinkedJson(
  raw: string,
  outbound: OutboundClient,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; reason: string }> {
  const next = URL.parse(raw);
  if (!next || next.protocol !== "https:" || !/(^|\.)iqiyi\.com$/i.test(next.hostname)) {
    return { ok: false, reason: "unexpected_episode_page_url" };
  }
  return fetchIqiyiJson(next.toString(), outbound);
}

/** The blocks of the signed `lw/base_info` page iQIYI's web player shows for one episode. */
async function fetchLwBaseInfoBlocks(
  tvId: string,
  outbound: OutboundClient,
): Promise<{ ok: true; blocks: Record<string, unknown>[] } | { ok: false; reason: string }> {
  const params: Record<string, string> = {
    entity_id: tvId,
    device_id: "qd5fwuaj4hunxxdgzwkcqmefeb3ww5hx",
    auth_cookie: "",
    user_id: "0",
    vip_type: "-1",
    vip_status: "0",
    conduit_id: "",
    pcv: "13.082.22866",
    app_version: "13.082.22866",
    ext: "",
    app_mode: "standard",
    scale: "100",
    timestamp: String(Date.now()),
    src: "pca_tvg",
    os: "",
    ad_ext: '{"r":"2.2.0-ares6-pure"}',
  };
  params.sign = signIqiyiLwParams(params);
  const page = await fetchIqiyiJson(
    `${IQIYI_LW_BASE_INFO_API}?${new URLSearchParams(params).toString()}`,
    outbound,
  );
  if (!page.ok) {
    return page;
  }
  if (page.data.status_code !== 0) {
    return { ok: false, reason: `iqiyi_lw_status_${String(page.data.status_code)}` };
  }
  const tabs = asRecord(asRecord(page.data.data)?.template)?.tabs;
  const blocks = (Array.isArray(tabs) ? tabs : []).flatMap((tab) => {
    const b = asRecord(tab)?.blocks;
    return Array.isArray(b) ? b : [];
  });
  return { ok: true, blocks: blocks.map(asRecord).filter((b) => b !== null) };
}

/** One album's group in an lw selector block (`entity_id` is the album id). */
function findLwAlbumGroup(
  blocks: Record<string, unknown>[],
  bkId: string,
  albumId: string,
): Record<string, unknown> | null {
  const selector = blocks.find((b) => b.bk_id === bkId);
  const groups = asRecord(selector?.data)?.data;
  return (
    (Array.isArray(groups) ? groups : [])
      .map(asRecord)
      .find((g) => g !== null && String(g.entity_id) === albumId) ?? null
  );
}

/**
 * Broadcast list of a variety album: the lw page's `source_selector_bk` block has one group per
 * album (usually per year); the album's own group is either inline or a signed selector URL.
 */
async function varietySelectorEpisodes(
  albumId: string,
  blocks: Record<string, unknown>[],
  outbound: OutboundClient,
): Promise<
  { status: "ok"; episodes: FeatureEpisode[] } | { status: "transient_error"; reason: string }
> {
  const group = findLwAlbumGroup(blocks, "source_selector_bk", albumId);
  if (!group) {
    return { status: "ok", episodes: [] };
  }

  let rows: unknown = group.videos;
  if (typeof rows === "string") {
    const groupPage = await fetchIqiyiLinkedJson(rows, outbound);
    if (!groupPage.ok) {
      return { status: "transient_error", reason: groupPage.reason };
    }
    rows = asRecord(groupPage.data.data)?.videos;
  }

  const episodes: FeatureEpisode[] = [];
  const seen = new Set<string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const items = asRecord(row)?.data;
    for (const raw of Array.isArray(items) ? items : []) {
      const item = asRecord(raw);
      const id = parsePositiveIdString(item?.qipu_id);
      if (!item || !id || seen.has(id) || item.mark_type_show === IQIYI_PREVIEW_MARK) {
        continue;
      }
      seen.add(id);
      const label = nonEmptyString(item.phase_title) ?? nonEmptyString(item.short_display_name);
      const longTitle = nonEmptyString(item.title);
      const date = nonEmptyString(item.publish_date)?.match(/^(\d{4})(\d{2})(\d{2})$/);
      episodes.push({
        index: episodes.length + 1,
        nativeEpisodeId: id,
        ...(label ? { title: label } : {}),
        ...(longTitle ? { longTitle } : {}),
        airDate: date ? `${date[1]}-${date[2]}-${date[3]}` : null,
      });
    }
  }
  return { status: "ok", episodes };
}

/** A variety album this short may be one event in parts, whose lengths tell it from a series. */
const IQIYI_MAX_EVENT_ENTRIES = 4;

/**
 * The entries with their lengths from each video's baseinfo: the variety selector lists none, and
 * a one-night event in 上 / 中 / 下 is checked against the catalog's runtime (#613). Only for a list
 * of at most IQIYI_MAX_EVENT_ENTRIES. A video iQIYI answers for without a length keeps none.
 */
async function withVideoDurations(
  episodes: FeatureEpisode[],
  outbound: OutboundClient,
): Promise<
  { status: "ok"; episodes: FeatureEpisode[] } | { status: "transient_error"; reason: string }
> {
  if (episodes.length < 2 || episodes.length > IQIYI_MAX_EVENT_ENTRIES) {
    return { status: "ok", episodes };
  }
  const pages = await Promise.all(
    episodes.map((ep) =>
      fetchIqiyiJson(`${IQIYI_VIDEO_BASEINFO_API}/${ep.nativeEpisodeId}`, outbound),
    ),
  );
  const timed: FeatureEpisode[] = [];
  for (const [i, page] of pages.entries()) {
    if (!page.ok) return { status: "transient_error", reason: page.reason };
    // A busy API answers 200 with an error code: that is no answer about the length.
    const code = nonEmptyString(page.data.code) ?? "missing_code";
    if (code !== "A00000" && !isIqiyiNotFoundCode(code)) {
      return { status: "transient_error", reason: `iqiyi_code_${code}` };
    }
    const durationSeconds = parseDurationSeconds(asRecord(page.data.data)?.duration);
    timed.push({ ...episodes[i]!, ...(durationSeconds === null ? {} : { durationSeconds }) });
  }
  return { status: "ok", episodes: timed };
}

/**
 * Episode list of a drama-like album from the lw page's `selector_bk` block (the web player's
 * 选集): the album's group holds `feature_paged`, its episodes paged by range ("1-50", "51-100",
 * listed in order by `page_keys`), inline or behind a signed selector URL. Previews sit among the
 * features with `content_type` 3. `episodes: null` means the page has no list for the album.
 */
async function albumSelectorEpisodes(
  albumId: string,
  blocks: Record<string, unknown>[],
  outbound: OutboundClient,
): Promise<EpisodeListResult> {
  const group = findLwAlbumGroup(blocks, "selector_bk", albumId);
  if (!group) {
    return { status: "ok", episodes: null, numberingGap: false };
  }
  let videos: unknown = group.videos;
  if (typeof videos === "string") {
    const groupPage = await fetchIqiyiLinkedJson(videos, outbound);
    if (!groupPage.ok) {
      return { status: "transient_error", reason: groupPage.reason };
    }
    videos = asRecord(groupPage.data.data)?.videos;
  }
  const paged = asRecord(asRecord(videos)?.feature_paged);
  if (!paged) {
    return { status: "ok", episodes: null, numberingGap: false };
  }
  const pageKeys = asRecord(videos)?.page_keys;
  const keys = Array.isArray(pageKeys) ? pageKeys.map(String) : Object.keys(paged);

  const episodes: FeatureEpisode[] = [];
  const orders: (number | null)[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const items = paged[key];
    for (const raw of Array.isArray(items) ? items : []) {
      const item = asRecord(raw);
      if (!item || !isFeatureContentType(item.content_type)) {
        continue;
      }
      const nativeEpisodeId = parseQipuId(item.qipu_id);
      if (nativeEpisodeId) {
        if (seen.has(nativeEpisodeId)) {
          continue;
        }
        seen.add(nativeEpisodeId);
      }
      const order = parsePositiveInt(item.album_order);
      const title =
        nonEmptyString(item.short_title) ??
        nonEmptyString(item.title) ??
        (order !== null ? String(order) : null);
      const longTitle = nonEmptyString(item.title);
      orders.push(order);
      episodes.push({
        index: episodes.length + 1,
        ...(nativeEpisodeId ? { nativeEpisodeId } : {}),
        ...(title ? { title } : {}),
        ...(longTitle && longTitle !== title ? { longTitle } : {}),
        airDate: null,
      });
    }
  }
  return { status: "ok", ...numberEpisodesByOrder(episodes, orders) };
}

/**
 * `order` is the episode number ("第N集") only when every episode has a distinct positive one;
 * otherwise (all 0, or one value shared by the parts of one episode) the listed order stands.
 */
function numberEpisodesByOrder(
  episodes: FeatureEpisode[],
  orders: (number | null)[],
): { episodes: FeatureEpisode[]; numberingGap: boolean } {
  if (orders.some((order) => order === null) || new Set(orders).size !== orders.length) {
    return { episodes, numberingGap: false };
  }
  const numbered = episodes
    .map((episode, i) => ({ episode, order: orders[i]! }))
    .toSorted((a, b) => a.order - b.order);
  return {
    episodes: numbered.map(({ episode }, i) => ({ ...episode, index: i + 1 })),
    // A taken-down episode keeps its number out of the list (熊出没全集 skips 第523集), so the
    // episodes after it no longer sit at their own number.
    numberingGap: numbered.some(({ order }, i) => i > 0 && order !== numbered[i - 1]!.order + 1),
  };
}

async function fetchAlbumFeatureEpisodes(
  albumId: string,
  outbound: OutboundClient,
): Promise<FetchAvListResult> {
  const episodes: FeatureEpisode[] = [];
  const orders: (number | null)[] = [];
  const seenEpisodeIds = new Set<string>();
  let totalRawItemsSeen = 0;
  let sawValidEpisodeList = false;

  for (let page = 1; page <= IQIYI_MAX_AVLIST_PAGES; page += 1) {
    const url = `${IQIYI_ALBUM_AVLIST_API}?aid=${encodeURIComponent(albumId)}&page=${page}&size=${IQIYI_AVLIST_PAGE_SIZE}`;
    let response: ExternalHttpResponse;
    try {
      response = await outbound.fetchExternal({
        kind: "platform",
        namespace: "iqiyi",
        url,
        method: "GET",
        headers: IQIYI_API_HEADERS,
      });
    } catch (error) {
      return {
        status: "transient_error",
        reason: error instanceof Error ? error.message : "iqiyi_avlist_request_failed",
      };
    }

    const envelope = parseIqiyiApiEnvelope(response);
    if (!envelope.ok) {
      return { status: "transient_error", reason: envelope.transientReason };
    }
    if (isIqiyiNotFoundCode(envelope.code)) {
      return { status: "ok", episodes: null, numberingGap: false };
    }
    if (envelope.code === IQIYI_AVLIST_UNAVAILABLE_CODE) {
      return { status: "unavailable", reason: `iqiyi_code_${envelope.code}` };
    }
    if (envelope.code !== "A00000") {
      return { status: "transient_error", reason: `iqiyi_code_${envelope.code}` };
    }

    const data = asRecord(envelope.data);
    if (!data) {
      return { status: "ok", episodes: null, numberingGap: false };
    }

    const rawList = Array.isArray(data.epsodelist)
      ? data.epsodelist
      : Array.isArray(data.episodelist)
        ? data.episodelist
        : null;
    if (!rawList) {
      break;
    }

    sawValidEpisodeList = true;
    totalRawItemsSeen += rawList.length;

    for (const item of rawList) {
      const ep = asRecord(item);
      if (!ep) {
        continue;
      }
      if (!isFeatureContentType(ep.contentType)) {
        continue;
      }

      const nativeEpisodeId = parseQipuId(ep.tvId ?? ep.qipuId);
      if (nativeEpisodeId) {
        if (seenEpisodeIds.has(nativeEpisodeId)) {
          continue;
        }
        seenEpisodeIds.add(nativeEpisodeId);
      }

      const order = parsePositiveInt(ep.order);
      const title =
        nonEmptyString(ep.shortTitle) ??
        nonEmptyString(ep.name) ??
        (order !== null ? String(order) : null);
      const longTitle = nonEmptyString(ep.name);

      orders.push(order);
      episodes.push({
        index: episodes.length + 1,
        ...(nativeEpisodeId ? { nativeEpisodeId } : {}),
        ...(title ? { title } : {}),
        ...(longTitle && longTitle !== title ? { longTitle } : {}),
        durationSeconds: parseDurationSeconds(ep.duration),
        airDate: parseDateString(ep.period) ?? parseTimestampDateCst(ep.publishTime),
      });
    }

    // iQIYI answers hasMore: false on every page of a long album (航海王: 24 pages), so total wins.
    const hasMore =
      typeof data.total === "number" && Number.isFinite(data.total)
        ? totalRawItemsSeen < data.total
        : data.hasMore === true;

    if (!hasMore || rawList.length === 0) {
      break;
    }
  }

  if (!sawValidEpisodeList) {
    return { status: "ok", episodes: null, numberingGap: false };
  }
  return { status: "ok", ...numberEpisodesByOrder(episodes, orders) };
}

/**
 * Whether an album is one film: a single film-length feature in 电影 or a genre channel. Its video's
 * `period` can be the day iQIYI listed it (名侦探柯南：侦探们的镇魂歌: 2016-11-01), while the album's
 * `publishTime` holds the release (2006-04-15), so the earlier year is the film's (#582). A series'
 * `publishTime` can be a placeholder years off its first episode, so it never overrides that one.
 */
function isSingleFilmAlbum(
  rawChannelId: unknown,
  featureEpisodeCount: number | null,
  featureEpisodes: readonly FeatureEpisode[],
): boolean {
  return (
    (mapIqiyiMediaType(rawChannelId) === "movie" || isIqiyiGenreChannel(rawChannelId)) &&
    featureEpisodeCount === 1 &&
    (featureEpisodes[0]?.durationSeconds ?? 0) >= IQIYI_FILM_MIN_DURATION_SECONDS
  );
}

async function fetchAlbumCollection(
  canonicalId: string,
  outbound: OutboundClient,
): Promise<CollectionEvidenceResult> {
  const url = `${IQIYI_ALBUM_BASEINFO_API}/${encodeURIComponent(canonicalId)}`;
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_API_HEADERS,
    });
  } catch (error) {
    return {
      status: "transient_error",
      reason: error instanceof Error ? error.message : "iqiyi_album_request_failed",
    };
  }

  const envelope = parseIqiyiApiEnvelope(response);
  if (!envelope.ok) {
    return { status: "transient_error", reason: envelope.transientReason };
  }
  if (isIqiyiNotFoundCode(envelope.code)) {
    return {
      status: "not_found",
      reason: envelope.errMsg ?? `iqiyi_code_${envelope.code}`,
    };
  }
  if (envelope.code !== "A00000") {
    return { status: "transient_error", reason: `iqiyi_code_${envelope.code}` };
  }

  const data = asRecord(envelope.data);
  if (!data) {
    return { status: "transient_error", reason: "missing_data" };
  }

  const title = nonEmptyString(data.name);
  if (!title) {
    return { status: "transient_error", reason: "missing_title" };
  }

  const mediaType = mapIqiyiMediaType(data.channelId);
  const firstVideo = asRecord(data.firstVideo);
  // CRITICAL: For TV albums, data.period is the *latest* episode air date, NOT the premiere year!
  // Only use firstVideo.period / publishTime for TV; allow data.period only for movies (channelId === 1).
  const albumYear = parseTimestampYearCst(data.publishTime);
  const listedYear =
    parseFourDigitYear(firstVideo?.period) ??
    parseTimestampYearCst(firstVideo?.publishTime) ??
    albumYear ??
    (mediaType === "movie" ? parseFourDigitYear(data.period) : null);

  const sampleTvId =
    parsePositiveIdString(firstVideo?.tvId) ??
    parsePositiveIdString(asRecord(data.latestVideo)?.tvId);
  const avList = await fetchAlbumFeatureEpisodes(canonicalId, outbound);
  if (avList.status === "transient_error") {
    return { status: "transient_error", reason: avList.reason };
  }
  let lwBlocks: Record<string, unknown>[] | null = null;
  let avListResult: EpisodeListResult;
  if (avList.status === "unavailable") {
    // The web player's own 选集 lists the album instead. Without it the count stays unknown, which
    // the gate rejects: a code that answers the same every time is not worth retrying (#342).
    avListResult = { status: "ok", episodes: null, numberingGap: false };
    if (sampleTvId) {
      const page = await fetchLwBaseInfoBlocks(sampleTvId, outbound);
      if (!page.ok) {
        return { status: "transient_error", reason: page.reason };
      }
      lwBlocks = page.blocks;
      avListResult = await albumSelectorEpisodes(canonicalId, lwBlocks, outbound);
      if (avListResult.status === "transient_error") {
        return { status: "transient_error", reason: avListResult.reason };
      }
    }
  } else {
    avListResult = avList;
  }

  let featureEpisodes = avListResult.episodes ?? [];
  // Variety albums list no feature episodes here; their broadcasts live in the source selector.
  if (featureEpisodes.length === 0 && mediaType !== "movie" && sampleTvId) {
    if (!lwBlocks) {
      const page = await fetchLwBaseInfoBlocks(sampleTvId, outbound);
      if (!page.ok) {
        return { status: "transient_error", reason: page.reason };
      }
      lwBlocks = page.blocks;
    }
    const variety = await varietySelectorEpisodes(canonicalId, lwBlocks, outbound);
    if (variety.status === "transient_error") {
      return { status: "transient_error", reason: variety.reason };
    }
    const timed = await withVideoDurations(variety.episodes, outbound);
    if (timed.status === "transient_error") {
      return { status: "transient_error", reason: timed.reason };
    }
    featureEpisodes = timed.episodes;
  }
  featureEpisodes = selectBroadcastEpisodes(featureEpisodes);
  const featureEpisodeCount =
    featureEpisodes.length > 0 && !avListResult.numberingGap ? featureEpisodes.length : null;
  const year =
    albumYear !== null &&
    listedYear !== null &&
    albumYear < listedYear &&
    isSingleFilmAlbum(data.channelId, featureEpisodeCount, featureEpisodes)
      ? albumYear
      : listedYear;
  const aliases = collectAliases(data, title);
  const originalTitle = nonEmptyString(data.originName) ?? nonEmptyString(data.originalName);

  return {
    status: "found",
    info: {
      namespace: "iqiyi",
      canonicalId,
      title,
      ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      year,
      mediaType,
      ...(isIqiyiGenreChannel(data.channelId) ? { mediaTypeFromGenre: true } : {}),
      featureEpisodeCount,
      featureEpisodes,
      ...iqiyiCredits(data),
    },
  };
}

/** Cast, directors and synopsis from a baseinfo `people` / `description` (album and video alike). */
function iqiyiCredits(data: Record<string, unknown>) {
  const people = asRecord(data.people);
  return collectionCredits({
    cast: personNames(people?.main_charactor),
    directors: personNames(people?.director),
    synopsis: data.description,
  });
}

async function fetchMovieVideoCollection(
  canonicalId: string,
  outbound: OutboundClient,
): Promise<CollectionEvidenceResult> {
  const url = `${IQIYI_VIDEO_BASEINFO_API}/${encodeURIComponent(canonicalId)}`;
  let response: ExternalHttpResponse;
  try {
    response = await outbound.fetchExternal({
      kind: "platform",
      namespace: "iqiyi",
      url,
      method: "GET",
      headers: IQIYI_API_HEADERS,
    });
  } catch (error) {
    return {
      status: "transient_error",
      reason: error instanceof Error ? error.message : "iqiyi_video_request_failed",
    };
  }

  const envelope = parseIqiyiApiEnvelope(response);
  if (!envelope.ok) {
    return { status: "transient_error", reason: envelope.transientReason };
  }
  if (isIqiyiNotFoundCode(envelope.code)) {
    return {
      status: "not_found",
      reason: envelope.errMsg ?? `iqiyi_code_${envelope.code}`,
    };
  }
  if (envelope.code !== "A00000") {
    return { status: "transient_error", reason: `iqiyi_code_${envelope.code}` };
  }

  const data = asRecord(envelope.data);
  if (!data) {
    return { status: "transient_error", reason: "missing_data" };
  }

  // If this video belongs to a different multi-episode album (e.g. a bare TV episode tvId),
  // it is NOT a collection canonical ID.
  const returnedAlbumId = parseQipuId(data.albumId);
  if (returnedAlbumId !== null && returnedAlbumId !== canonicalId) {
    return { status: "not_found", reason: "not_a_collection_id" };
  }

  const title = nonEmptyString(data.name);
  if (!title) {
    return { status: "transient_error", reason: "missing_title" };
  }

  // User uploads (compilations, commentary clips) are not the work itself. They carry the
  // uploader's id and "RUGC"/"UGC" — but so do features studios and distributors list on their
  // own accounts, sometimes as "PPC". Only licensed content can sit behind VIP, so a paid video
  // or a "PPC" one is never treated as an upload.
  const videoType = nonEmptyString(data.videoType)?.toUpperCase() ?? "";
  const paid =
    (typeof data.payMark === "number" && data.payMark > 0) ||
    (Array.isArray(data.vipType) && data.vipType.length > 0);
  if (
    !paid &&
    (videoType.includes("UGC") || (videoType !== "PPC" && parseQipuId(data.userId) !== null))
  ) {
    return { status: "not_found", reason: "user_upload" };
  }

  const mediaType = mapIqiyiMediaType(data.channelId);
  const year = parseFourDigitYear(data.period) ?? parseTimestampYearCst(data.publishTime);

  const isFeature =
    (data.contentType === undefined || isFeatureContentType(data.contentType)) &&
    data.videoCount !== 0;
  const nativeEpisodeId = parseQipuId(data.tvId ?? data.qipuId) ?? canonicalId;
  const featureEpisodes: FeatureEpisode[] = isFeature
    ? [
        {
          index: 1,
          nativeEpisodeId,
          title,
          durationSeconds: parseDurationSeconds(data.duration),
          airDate: parseDateString(data.period) ?? parseTimestampDateCst(data.publishTime),
        },
      ]
    : [];
  const featureEpisodeCount = featureEpisodes.length > 0 ? featureEpisodes.length : null;
  const aliases = collectAliases(data, title);
  const originalTitle = nonEmptyString(data.originName) ?? nonEmptyString(data.originalName);

  return {
    status: "found",
    info: {
      namespace: "iqiyi",
      canonicalId,
      title,
      ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      year,
      mediaType,
      ...(isIqiyiGenreChannel(data.channelId) ? { mediaTypeFromGenre: true } : {}),
      featureEpisodeCount,
      featureEpisodes,
      ...iqiyiCredits(data),
    },
  };
}

export const iqiyiAdapter: Tier3Adapter<"iqiyi"> = {
  namespace: "iqiyi",
  tier: 3,

  parseInput: parseIqiyiInput,

  async canonicalize(raw, outbound) {
    const parsed = parseIqiyiInput(raw);
    if (!parsed) {
      throw new InvalidNativeIdError(
        "iqiyi",
        raw,
        "Expected iQIYI numeric qipuId/albumId or iqiyi.com a_<hash>.html / v_<hash>.html URL",
      );
    }

    if (parsed.canonicalId !== null) {
      return parsed.canonicalId;
    }

    if (parsed.kind === "qipu") {
      return normalizeVideoQipuIdToAlbumId(raw, parsed.id, outbound);
    }

    if (parsed.kind === "album_page") {
      return resolveAlbumPageToCanonicalId(raw, parsed.id, outbound);
    }

    if (parsed.kind === "video_page") {
      return resolveVideoPageToCanonicalId(raw, parsed.id, outbound);
    }

    throw new InvalidNativeIdError("iqiyi", raw, "Unsupported iQIYI input kind");
  },

  async fetchCollection(canonicalId, outbound): Promise<CollectionEvidenceResult> {
    const trimmed = canonicalId.trim();
    if (!BARE_QIPU_PATTERN.test(trimmed)) {
      return { status: "not_found", reason: "invalid_canonical_id" };
    }

    // Movie canonical IDs end in `00` and live on video/video/baseinfo (album/album/baseinfo returns A00001).
    if (trimmed.endsWith("00")) {
      return fetchMovieVideoCollection(trimmed, outbound);
    }

    const albumResult = await fetchAlbumCollection(trimmed, outbound);
    if (albumResult.status === "not_found") {
      return fetchMovieVideoCollection(trimmed, outbound);
    }
    return albumResult;
  },

  async search(query: AdapterSearchQuery, outbound: OutboundClient): Promise<AdapterSearchResult> {
    const keyword = query.title.trim();
    if (keyword.length === 0) {
      return { status: "ok", candidates: [] };
    }

    const page =
      query.page !== undefined && Number.isInteger(query.page) && query.page > 0 ? query.page : 1;
    const limit =
      query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0
        ? query.limit
        : null;
    const pageSize =
      limit !== null ? Math.min(limit, IQIYI_SEARCH_MAX_PAGE_SIZE) : IQIYI_SEARCH_DEFAULT_PAGE_SIZE;

    const url = `${IQIYI_SEARCH_API}?if=html5&key=${encodeURIComponent(keyword)}&pageNum=${page}&pageSize=${pageSize}&site=iqiyi`;

    let response: ExternalHttpResponse;
    try {
      response = await outbound.fetchExternal({
        kind: "platform",
        namespace: "iqiyi",
        url,
        method: "GET",
        headers: IQIYI_API_HEADERS,
      });
    } catch (error) {
      return {
        status: "transient_error",
        reason: error instanceof Error ? error.message : "iqiyi_search_request_failed",
      };
    }

    if (response.status < 200 || response.status >= 300) {
      const retryAfterMs =
        response.status === 429 ? parseRetryAfterMs(response.headers) : undefined;
      return {
        status: "transient_error",
        reason: `http_${response.status}`,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      return {
        status: "transient_error",
        reason: "invalid_json",
      };
    }

    const root = asRecord(parsed);
    if (!root) {
      return {
        status: "transient_error",
        reason: "unexpected_payload",
      };
    }

    const code = nonEmptyString(root.code);
    if (!code) {
      return {
        status: "transient_error",
        reason: "missing_code",
      };
    }
    if (code === IQIYI_SEARCH_KEYWORD_REFUSED_CODE) {
      return { status: "refused", reason: `iqiyi_code_${code}` };
    }
    if (code !== "A00000") {
      return {
        status: "transient_error",
        reason: `iqiyi_code_${code}`,
      };
    }

    const data = asRecord(root.data);
    if (!data) {
      return { status: "ok", candidates: [] };
    }

    if (typeof data.code === "number" && data.code !== 0) {
      return {
        status: "transient_error",
        reason: `iqiyi_search_data_code_${data.code}`,
      };
    }

    const rawDocInfos = data.docinfos;
    if (!Array.isArray(rawDocInfos)) {
      return { status: "ok", candidates: [] };
    }

    const seenCanonicalIds = new Set<string>();
    const candidates: AdapterSearchCandidate[] = [];

    for (const rawDoc of rawDocInfos) {
      const doc = asRecord(rawDoc);
      const album = asRecord(doc?.albumDocInfo);
      if (!doc || !album) {
        continue;
      }

      const siteId = nonEmptyString(album.siteId)?.toLowerCase();
      if (siteId !== "iqiyi") {
        continue;
      }

      // Old albums keep a legacy `albumId` (爱情公寓4: 616467) whose episode list is empty;
      // `qipu_id` is the current album ID (151646701) the rest of iQIYI uses.
      const canonicalId =
        parseQipuId(album.qipu_id) ?? parseQipuId(album.albumId) ?? parseQipuId(doc.qipu_id);
      if (!canonicalId || seenCanonicalIds.has(canonicalId)) {
        continue;
      }

      const title = nonEmptyString(album.albumTitle);
      if (!title) {
        continue;
      }

      seenCanonicalIds.add(canonicalId);

      const originalTitle = nonEmptyString(album.albumEnglishTitle);
      const year = parseFourDigitYear(album.releaseDate);
      const mediaType = mapIqiyiSearchChannel(album.channel);
      const episodeCount = parsePositiveInt(album.itemTotalNumber);
      const itemUrl = parseHttpUrl(album.albumLink);

      candidates.push({
        canonicalId,
        title,
        ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
        year,
        mediaType,
        episodeCount,
        ...(itemUrl ? { url: itemUrl } : {}),
      });

      if (limit !== null && candidates.length >= limit) {
        break;
      }
    }

    return { status: "ok", candidates };
  },
};
