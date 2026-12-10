import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, type BashSpawnHook } from "@earendil-works/pi-coding-agent";
import { MODEL_THINKING_LEVELS, type CustomModelGateway, type RemoteProxyConfig } from "@marisa/shared";

import { runtimeProxyEnv } from "./net.js";

export const CUSTOM_PROVIDER_PREFIX = "marisa-custom-";
const customGateway = new WeakMap<ModelRuntime, CustomModelGateway>();
const gatewayKey = "marisa-gateway";

export function syncCustomModels(runtime: ModelRuntime, config: CustomModelGateway | null) {
  const previous = customGateway.get(runtime);
  if ((!config && !previous) || isDeepStrictEqual(previous, config)) return;
  const providers = config?.providers ?? [];
  for (const provider of previous?.providers ?? []) {
    if (!providers.some(item => item.id === provider.id && item.models.length)) runtime.unregisterProvider(provider.id);
  }
  if (config) customGateway.set(runtime, config);
  else customGateway.delete(runtime);
  for (const provider of providers) {
    if (!provider.models.length || isDeepStrictEqual(provider, previous?.providers.find(item => item.id === provider.id))) continue;
    runtime.registerProvider(provider.id, {
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: "openai-completions",
      apiKey: gatewayKey,
      models: provider.models.map(model => ({
        id: model.id,
        name: model.name,
        input: model.modalities,
        reasoning: model.thinkingLevels.some(level => level !== "off"),
        thinkingLevelMap: Object.fromEntries(MODEL_THINKING_LEVELS.filter(level => level !== "off").map(level =>
          [level, model.thinkingLevels.includes(level) ? level : null])),
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: { supportsStore: false, maxTokensField: provider.maxTokensField },
      })),
    });
  }
}

export function customThinkingLevel(runtime: ModelRuntime, model?: { provider: string; id: string }) {
  return customGateway.get(runtime)?.providers.find(provider => provider.id === model?.provider)
    ?.models.find(item => item.id === model?.id)?.defaultThinkingLevel;
}

function customModelListed(runtime: ModelRuntime, model: { provider: string; id: string }) {
  if (!model.provider.startsWith(CUSTOM_PROVIDER_PREFIX)) return true;
  return customGateway.get(runtime)?.providers.some(provider =>
    provider.id === model.provider && provider.enabled && provider.models.some(item => item.id === model.id && item.enabled));
}

function customOptions(runtime: ModelRuntime, model: { provider: string; id: string }) {
  if (!model.provider.startsWith(CUSTOM_PROVIDER_PREFIX)) return undefined;
  const config = customGateway.get(runtime);
  if (!config || !runtime.getModel(model.provider, model.id)) {
    throw new Error("Custom model unavailable: " + model.provider + "/" + model.id);
  }
  return { apiKey: gatewayKey, fetch: gatewayFetch(model.provider, config), transport: "sse" as const };
}

function localOptions(runtime: ModelRuntime, model: { provider: string; id: string; api: string }, env?: Record<string, string>) {
  const custom = customOptions(runtime, model);
  if (custom) return custom;
  const config = customGateway.get(runtime);
  if (!config?.proxyBuiltin) {
    const proxy = runtimeProxyEnv();
    if (model.api === "openai-codex-responses" && proxy) return { transport: "sse" as const };
    if (model.api === "bedrock-converse-stream" && proxy) return { env: { ...env, ...proxy } };
    return undefined;
  }
  // Virtual models resolve to another model through streamSimple before sending a request.
  if (model.api === "pi-virtual") return undefined;
  if (!httpApis.has(model.api)) throw new Error("Model proxy is unavailable for " + model.provider + "/" + model.id);
  return { fetch: gatewayFetch(model.provider, config, true), transport: "sse" as const };
}

export function installLocalModelGateway(runtime: ModelRuntime) {
  const available = runtime.getAvailable.bind(runtime);
  const snapshot = runtime.getAvailableSnapshot.bind(runtime);
  runtime.getAvailable = async (provider, options) => (await available(provider, options)).filter(model => customModelListed(runtime, model));
  runtime.getAvailableSnapshot = () => snapshot().filter(model => customModelListed(runtime, model));
  const simple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => simple(model, context, { ...options, ...localOptions(runtime, model, options?.env) });
  const stream = runtime.stream.bind(runtime);
  runtime.stream = (model, context, options) => stream(model, context, Object.assign({}, options, localOptions(runtime, model, options?.env)));
  return runtime;
}

export function bashProxyHook(config?: RemoteProxyConfig | null): BashSpawnHook {
  return context => {
    if (!config?.proxyBashEnabled || !config.httpProxyUrl) return context;
    const env = { ...context.env };
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[key] = env[key.toLowerCase()] = config.httpProxyUrl;
    }
    env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost";
    return { ...context, env };
  };
}

// Bun 1.3 implements even node:http ClientRequest using its native fetch and
// consults process proxy settings. Reserve loopback in Bun's bypass list before
// starting a gateway request. Keep inherited exclusions and bash proxy settings.
function bypassLoopbackInBun() {
  if (!process.versions.bun) return;
  const inherited = process.env.no_proxy || process.env.NO_PROXY || "";
  const exclusions = new Set(["127.0.0.1", "::1", "[::1]", "localhost", ...inherited.split(/[\s,]+/).filter(Boolean)]);
  const value = exclusions.has("*") ? "*" : [...exclusions].join(",");
  process.env.no_proxy = process.env.NO_PROXY = value;
}

export function gatewayFetch(
  provider: string,
  config: Pick<RemoteProxyConfig, "llmGatewayUrl" | "llmGatewayToken">,
  preserveAuth = false,
): typeof fetch {
  if (!config.llmGatewayUrl || !config.llmGatewayToken) throw new Error("Missing remote LLM gateway credentials");
  const base = new URL(config.llmGatewayUrl);
  if (!["http:", "https:"].includes(base.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash) throw new Error("Expected a loopback LLM gateway");
  const prefix = base.pathname.replace(/\/$/, "") + "/llm/" + encodeURIComponent(provider) + "/";
  const token = config.llmGatewayToken;
  return async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("proxy-authorization");
    if (!preserveAuth) {
      for (const key of ["authorization", "x-api-key", "api-key", "x-goog-api-key", "chatgpt-account-id"]) headers.delete(key);
    }
    headers.set("X-Marisa-Gateway-Token", token);
    headers.set("accept-encoding", "identity");
    bypassLoopbackInBun();
    // Bun 1.3 can truncate large chunked ClientRequest uploads.
    const body = request.body && process.versions.bun ? Buffer.from(await request.arrayBuffer()) : undefined;
    if (body) {
      request.signal.throwIfAborted();
      headers.delete("transfer-encoding");
      headers.set("content-length", String(body.byteLength));
    }
    return new Promise<Response>((resolve, reject) => {
      let response: IncomingMessage | undefined;
      const send = base.protocol === "http:" ? httpRequest : httpsRequest;
      const hostname = base.hostname === "[::1]" ? "::1" : "127.0.0.1";
      const outgoing = send({
        hostname, port: base.port || undefined, path: prefix + encodeURIComponent(request.url),
        method: request.method, headers: Object.fromEntries(headers), agent: false,
        servername: base.hostname === "localhost" ? "localhost" : undefined,
      }, incoming => {
        response = incoming;
        incoming.once("close", cleanup);
        const status = incoming.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && incoming.headers.location) {
          incoming.destroy();
          reject(new Error("Gateway redirects are forbidden"));
          return;
        }
        const headers = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        const noBody = request.method === "HEAD" || [204, 205, 304].includes(status);
        if (noBody) incoming.resume();
        try {
          resolve(new Response(noBody ? null : Readable.toWeb(incoming), { status, statusText: incoming.statusMessage, headers }));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      });
      const abort = () => {
        const reason = request.signal.reason ?? new Error("Gateway request aborted");
        response?.destroy(reason);
        outgoing.destroy();
        reject(reason);
      };
      request.signal.addEventListener("abort", abort, { once: true });
      // Bun can emit ClientRequest.close as soon as the upload finishes, even
      // while still waiting for headers. Keep cancellation until the response ends.
      function cleanup() { request.signal.removeEventListener("abort", abort); }
      outgoing.on("error", error => { cleanup(); reject(error); });
      if (body) outgoing.end(body);
      else if (request.body) void pipeline(Readable.fromWeb(request.body), outgoing).catch(reject);
      else outgoing.end();
    });
  };
}

// Restrict gateway traffic to Pi HTTP adapters that honor the per-request fetch.
// Bedrock's SDK, for example, has a separate signing and transport stack.
const httpApis = new Set(["openai-completions", "openai-responses", "openai-codex-responses", "anthropic-messages",
  "google-generative-ai", "mistral-conversations", "google-vertex", "azure-openai-responses", "pi-messages"]);

export async function remoteModelRuntime(config?: RemoteProxyConfig | null) {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  const enabled = !!config?.llmGatewayUrl && !!config.llmGatewayToken;
  const catalog = config?.availableModels;
  const authenticated = catalog?.filter(m => m.hasAuth);
  const providers = authenticated && new Set(authenticated.map(m => m.provider));
  const modelIds = authenticated && new Set(authenticated.map(m => m.provider + "/" + m.id));
  const registeredCustom = (provider: string) => customGateway.get(runtime)?.providers.some(item => item.id === provider);
  const allowed = (provider: string) => enabled && (provider.startsWith(CUSTOM_PROVIDER_PREFIX)
    ? !!registeredCustom(provider) : !providers || providers.has(provider));
  const modelAllowed = (model: { provider: string; api: string; id: string }) =>
    allowed(model.provider) && httpApis.has(model.api) && (model.provider.startsWith(CUSTOM_PROVIDER_PREFIX)
      ? !!runtime.getModel(model.provider, model.id) : !modelIds || modelIds.has(model.provider + "/" + model.id));
  // Own this SDK instance per session. Supplying a credential store alone still lets
  // Pi probe ambient cloud credentials. All runtime auth queries go to this snapshot.
  runtime.getAuth = async target => {
    const available = typeof target === "string" ? allowed(target) : modelAllowed(target);
    return available ? { auth: { apiKey: gatewayKey }, source: "Marisa gateway" } : undefined;
  };
  runtime.checkAuth = async provider => allowed(provider) ? { type: "api_key", source: "Marisa gateway" } : undefined;
  runtime.hasConfiguredAuth = allowed;
  const listed = (model: { provider: string; api: string; id: string }) =>
    modelAllowed(model) && customModelListed(runtime, model);
  runtime.getAvailableSnapshot = () => runtime.getModels().filter(listed);
  runtime.getAvailable = async provider => runtime.getModels(provider).filter(listed);
  const optionsFor = (model: { provider: string; api: string; id: string }) => {
    const custom = customOptions(runtime, model);
    if (custom) return custom;
    const { provider, api } = model;
    if (!modelAllowed(model)) throw new Error("Remote LLM gateway is unavailable for " + provider + "/" + model.id);
    // The Codex adapter parses an account claim before it opens an HTTP stream.
    // Both placeholder headers are removed by gatewayFetch before transmission.
    const claim = { "https://api.openai.com/auth": { chatgpt_account_id: "gateway" } };
    const apiKey = api === "openai-codex-responses"
      ? "e30." + Buffer.from(JSON.stringify(claim)).toString("base64url") + ".placeholder" : gatewayKey;
    return { apiKey, fetch: gatewayFetch(provider, config!), transport: "sse" as const };
  };
  // Both complete variants delegate to their corresponding stream method, including
  // compaction and the approval judge. Leave the process-wide fetch untouched.
  const simple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) =>
    simple(model, context, { ...options, ...optionsFor(model) });
  const stream = runtime.stream.bind(runtime);
  runtime.stream = (model, context, options) =>
    stream(model, context, Object.assign({}, options, optionsFor(model)));
  return runtime;
}
