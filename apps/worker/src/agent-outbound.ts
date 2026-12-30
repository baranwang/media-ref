import { BlockList } from "node:net";
import {
  createLiveOutboundClient,
  type OutboundClient,
  type OutboundProxyConfig,
} from "@media-ref/core";

const internalIPs = new BlockList();
internalIPs.addSubnet("10.0.0.0", 8);
internalIPs.addSubnet("100.64.0.0", 10);
internalIPs.addSubnet("127.0.0.0", 8);
internalIPs.addSubnet("172.16.0.0", 12);
internalIPs.addSubnet("192.168.0.0", 16);
internalIPs.addAddress("::1", "ipv6");
internalIPs.addSubnet("fc00::", 7, "ipv6");

function isInternalHost(host: string): boolean {
  if (host.startsWith("[")) return internalIPs.check(host.slice(1, -1), "ipv6");
  if (internalIPs.check(host)) return true;
  const labels = host.split(".");
  return (
    (labels.length === 1 || ["internal", "local", "localhost"].includes(labels.at(-1)!)) &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(label))
  );
}

const apiKeyHeaders = ["trakt-api-key", "x-api-key", "proxy-authorization"];

function hasApiKey(headers: Headers): boolean {
  return apiKeyHeaders.some((name) => headers.has(name));
}

const directFetch: typeof fetch = (input, init) => {
  const options = { ...init, proxy: false };
  if (options.redirect !== "manual" && hasApiKey(new Headers(options.headers))) {
    options.redirect = "error";
  }
  return fetch(input, options);
};

function privateOrigin(env: NodeJS.ProcessEnv, key: "MAGPIE_BASE_URL" | "HK_EGRESS_URL") {
  const raw = env[key]?.trim() ?? "";
  const gateway = URL.parse(raw);
  if (
    !gateway ||
    !/^https?:\/\/(?:[\w.-]+|\[[\da-f:.]+\])(?::\d+)?\/?$/i.test(raw) ||
    gateway.port === "0" ||
    !isInternalHost(gateway.hostname)
  ) {
    throw new Error(`${key} must be an internal HTTP(S) origin`);
  }
  return gateway.origin;
}

function routes(names?: string): OutboundProxyConfig {
  const config: OutboundProxyConfig = Object.create(null);
  for (const item of names?.split(",") ?? []) {
    const name = item.trim();
    if (name) config[name] = { mode: "egress" };
  }
  return config;
}

export function createAgentOutbound(env: NodeJS.ProcessEnv): OutboundClient {
  const gateway = privateOrigin(env, "MAGPIE_BASE_URL");
  const apiKey = env.MAGPIE_GATEWAY_KEY?.trim();
  if (!apiKey) throw new Error("MAGPIE_GATEWAY_KEY is required");

  const proxyConfig = routes(env.WARP_NAMESPACES);
  const client = createLiveOutboundClient({
    aiModel: env.AI_MODEL?.trim() || undefined,
    fetchImpl: directFetch,
    magpie: {
      apiKey,
      fetcher: {
        fetch(input, init) {
          const { pathname, search } = new URL(input);
          return directFetch(`${gateway}${pathname}${search}`, {
            ...init,
            redirect: "error",
          });
        },
      },
    },
    proxyConfig,
    egressFetcher: {
      fetch(input, init) {
        const headers = new Headers(init?.headers);
        const host = headers.get("x-egress-host");
        if (!host) throw new Error("Missing x-egress-host");
        headers.delete("x-egress-host");
        const { pathname, search } = new URL(input);
        const target = `https://${host}${pathname}${search}`;
        const options = {
          ...init,
          headers,
          proxy: { url: "http://warp-proxy:1080", respectNoProxy: false },
        };
        return fetch(target, options);
      },
    },
  });

  const hk = routes(env.HK_NAMESPACES);
  if (Object.keys(hk).length === 0) return client;
  for (const name of Object.keys(hk)) {
    if (proxyConfig[name]) throw new Error(`Conflicting HK and WARP routes for ${name}`);
  }
  const origin = privateOrigin(env, "HK_EGRESS_URL");
  const relay = createLiveOutboundClient({
    proxyConfig: hk,
    egressFetcher: {
      fetch(input, init) {
        const { pathname, search } = new URL(input);
        const headers = new Headers(init?.headers);
        headers.delete("x-hk-service");
        return directFetch(`${origin}${pathname}${search}`, { ...init, headers });
      },
    },
  });
  return {
    ...client,
    fetchExternal: (request) => (hk[request.namespace] ? relay : client).fetchExternal(request),
  };
}
