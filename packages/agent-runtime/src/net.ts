import type { McpFetch } from "@earendil-works/pi-mcp";

/**
 * Outbound HTTP for the runtime itself (web search, MCP servers), never for Pi's file tools.
 * Rust resolves the desktop proxy chain and passes a loopback forward proxy URL in
 * `proxyConfig.fetchProxyUrl`; without one the runtime connects directly, exactly like
 * before. Bun reaches the proxy through `fetch`'s own option, Node through undici.
 */
const bun = typeof (globalThis as { Bun?: unknown }).Bun === "object";

type Dispatcher = { close?(): Promise<void> };
const DISPATCHER_LIMIT = 16;
const dispatchers = new Map<string, Promise<Dispatcher | undefined>>();

async function createDispatcher(proxyUrl: string): Promise<Dispatcher | undefined> {
  try {
    // Keep the specifier dynamic so the Bun binary never bundles Node-only undici.
    const specifier = "undici";
    const undici = await import(specifier);
    return new undici.ProxyAgent(proxyUrl) as Dispatcher;
  } catch {
    return undefined;
  }
}

function dispatcherFor(proxyUrl: string) {
  const cached = dispatchers.get(proxyUrl);
  if (cached) return cached;
  const created = createDispatcher(proxyUrl);
  dispatchers.set(proxyUrl, created);
  for (const [stale, pending] of dispatchers) {
    if (dispatchers.size <= DISPATCHER_LIMIT) break;
    dispatchers.delete(stale);
    void pending.then(dispatcher => dispatcher?.close?.()).catch(() => {});
  }
  return created;
}

export function runtimeFetch(proxyUrl?: string | null): McpFetch {
  if (!proxyUrl) return (input, init) => fetch(input, init);
  if (bun) {
    // Bun applies NO_PROXY to an explicit proxy as well; the resolver in Rust already
    // decided which hosts bypass it, so the loopback URL always applies here.
    return (input, init) => fetch(input, { ...init, proxy: proxyUrl, respectNoProxy: false } as RequestInit);
  }
  return async (input, init) => {
    const dispatcher = await dispatcherFor(proxyUrl);
    return dispatcher ? fetch(input, { ...init, dispatcher } as RequestInit) : fetch(input, init);
  };
}
