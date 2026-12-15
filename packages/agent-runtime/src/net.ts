import type { McpFetch } from "@earendil-works/pi-mcp";
import type { RuntimeRpcMethods } from "@marisa/shared";

type NetworkConfig = RuntimeRpcMethods["runtime.configureNetwork"]["params"];
type Dispatcher = { close(): Promise<void> };
const bun = typeof (globalThis as { Bun?: unknown }).Bun === "object";
const DISPATCHER_LIMIT = 16;
const loopbackHosts = ["localhost", "127.0.0.1", "[::1]"];
export const LOOPBACK_BYPASS = loopbackHosts.join(",");
const dispatchers = new Map<string, Promise<Dispatcher>>();
let configuration: NetworkConfig | undefined;
let nativeFetch: typeof fetch | undefined;

async function createDispatcher(proxyUrl: string | undefined, verifySsl: boolean) {
  // Keep the specifier dynamic so the Bun binary never bundles Node-only undici.
  const specifier = "undici";
  const { Agent, Dispatcher1Wrapper, ProxyAgent } = await import(specifier);
  const tls = { rejectUnauthorized: verifySsl };
  const dispatcher = proxyUrl
    ? new ProxyAgent({ uri: proxyUrl, requestTls: tls, proxyTls: tls })
    : new Agent({ connect: tls });
  // Node 24 ships the older dispatcher callback interface with its native fetch.
  return new Dispatcher1Wrapper(dispatcher) as Dispatcher;
}

function dispatcherFor(proxyUrl: string | undefined, verifySsl: boolean) {
  const key = JSON.stringify([proxyUrl, verifySsl]);
  const cached = dispatchers.get(key);
  if (cached) return cached;
  const created = createDispatcher(proxyUrl, verifySsl);
  dispatchers.set(key, created);
  void created.catch(() => {
    if (dispatchers.get(key) === created) dispatchers.delete(key);
  });
  for (const [stale, pending] of dispatchers) {
    if (dispatchers.size <= DISPATCHER_LIMIT) break;
    dispatchers.delete(stale);
    void pending.then(dispatcher => dispatcher.close()).catch(() => {});
  }
  return created;
}

async function fetchWithNetwork(input: Parameters<typeof fetch>[0], init?: RequestInit, proxyOverride?: string | null) {
  const base = nativeFetch ?? globalThis.fetch;
  const verifySsl = configuration?.verifySsl ?? true;
  const url = new URL(input instanceof Request ? input.url : input);
  const loopback = loopbackHosts.includes(url.hostname);
  const proxy = loopback ? undefined : proxyOverride || configuration?.fetchProxyUrl || undefined;
  if (!configuration && !proxy) return base(input, init);
  if (bun) {
    // The desktop matcher handles NO_PROXY. Pass the TLS option explicitly on
    // each fetch so switching it also switches Bun's connection policy.
    return base(input, {
      ...init, proxy, respectNoProxy: !proxy, tls: { rejectUnauthorized: verifySsl },
    } as RequestInit);
  }
  const dispatcher = await dispatcherFor(proxy, verifySsl);
  return base(input, { ...init, dispatcher } as RequestInit);
}

export function configureRuntimeNetwork(config: NetworkConfig) {
  if (typeof config.verifySsl !== "boolean") throw new Error("Invalid SSL verification setting");
  if (config.fetchProxyUrl) {
    const proxy = new URL(config.fetchProxyUrl);
    if (proxy.protocol !== "http:" || proxy.hostname !== "127.0.0.1" || !proxy.port) {
      throw new Error("Expected a loopback runtime proxy");
    }
  }
  configuration = { ...config };
  if (!nativeFetch) {
    nativeFetch = globalThis.fetch;
    // Pi's OAuth exchanges and provider discovery call global fetch directly.
    globalThis.fetch = (input, init) => fetchWithNetwork(input, init);
  }
  // Also cover TLS sockets opened by SDKs through native HTTPS adapters.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = config.verifySsl ? "1" : "0";
}

export function runtimeProxyEnv(): Record<string, string> | undefined {
  if (!configuration) return undefined;
  const proxy = configuration.fetchProxyUrl;
  if (!proxy) return undefined;
  return { http_proxy: proxy, https_proxy: proxy, no_proxy: LOOPBACK_BYPASS };
}

export function runtimeFetch(proxyUrl?: string | null): McpFetch {
  return (input, init) => fetchWithNetwork(input, init, proxyUrl);
}
