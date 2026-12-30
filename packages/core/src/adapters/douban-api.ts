import type { ExternalHttpRequest, ExternalHttpResponse, OutboundClient } from "../outbound.ts";

/**
 * Douban search and subject requests share a pacing window.
 *
 * Douban answers bursts with HTTP 400, so every request in this isolate waits for its slot.
 * shortcut: per-isolate config and pacing; a shared limiter (Durable Object) if isolates collide.
 */
// Douban's public mini program apikey for Frodo.
const DOUBAN_PUBLIC_API_KEY = "0ac44ae016490db2204ce0a042db2916";

export const DOUBAN_API: {
  apiKey: string | undefined;
  minIntervalMs: number;
  retryDelayMs: number;
} = {
  apiKey: DOUBAN_PUBLIC_API_KEY,
  minIntervalMs: 1200,
  retryDelayMs: 3000,
};

export const DOUBAN_FRODO_BASE_URL = "https://frodo.douban.com/api/v2";
const MINI_PROGRAM_HEADERS = {
  referer: "https://servicewechat.com/wx2f9b06c1de1ccfca/99/page-frame.html",
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Mac MacWechat/WMPF MacWechat/3.8.7(0x13080712) UnifiedPCMacWechat(0xf264101d) XWEB/16390",
};

const RATE_LIMIT_STATUSES = new Set([400, 403, 429]);
let nextSlotMs = 0;

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function requireApiKey(): string {
  if (!DOUBAN_API.apiKey) {
    throw new Error("Douban frodo apiKey is not configured");
  }
  return DOUBAN_API.apiKey;
}

async function paced(outbound: OutboundClient, request: ExternalHttpRequest) {
  const now = Date.now();
  const slot = Math.max(now, nextSlotMs);
  nextSlotMs = slot + DOUBAN_API.minIntervalMs;
  await sleep(slot - now);
  return outbound.fetchExternal(request);
}

/** Subject reads are retried once on a rate-limit answer. */
export async function fetchDoubanPaced(
  outbound: OutboundClient,
  request: ExternalHttpRequest,
): Promise<ExternalHttpResponse> {
  const first = await paced(outbound, request);
  if (!RATE_LIMIT_STATUSES.has(first.status)) {
    return first;
  }
  await sleep(DOUBAN_API.retryDelayMs);
  return paced(outbound, request);
}

/** GET a frodo path (`/subject/1292000`) with the apiKey and mini program headers. */
export function fetchDoubanFrodo(
  outbound: OutboundClient,
  path: string,
  options: { kind: ExternalHttpRequest["kind"]; baseUrl?: string; timeoutMs?: number },
): Promise<ExternalHttpResponse> {
  const url = new URL(`${(options.baseUrl ?? DOUBAN_FRODO_BASE_URL).replace(/\/+$/, "")}${path}`);
  url.searchParams.set("apiKey", requireApiKey());
  return fetchDoubanPaced(outbound, {
    kind: options.kind,
    namespace: "douban",
    url: url.toString(),
    method: "GET",
    headers: { ...MINI_PROGRAM_HEADERS, accept: "application/json" },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export function searchDoubanByImdb(outbound: OutboundClient, imdbId: string) {
  const params = new URLSearchParams({
    alt: "json",
    apikey: requireApiKey(),
    count: "20",
    need_types: "0",
    q: imdbId,
    start: "0",
    type: "movie",
  });
  // Search can require login. Leave a refusal to the scheduler instead of repeating it immediately.
  return paced(outbound, {
    kind: "platform",
    namespace: "douban",
    method: "GET",
    url: `${DOUBAN_FRODO_BASE_URL}/search/subjects?${params.toString()}`,
    headers: { ...MINI_PROGRAM_HEADERS },
  });
}
