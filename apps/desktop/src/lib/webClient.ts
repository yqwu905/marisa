import {
  TAURI_EVENTS,
  type TauriCommandMap,
  type TauriEventPayloadMap,
  type TerminalSessionInfo,
} from "@marisa/shared";
import { sanitizeLinkHref } from "./markdownPipeline";

export type WebAuthState = "checking" | "unauthenticated" | "authenticated";
export type WebConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface WebAuthSnapshot {
  state: WebAuthState;
  passwordRequired: boolean;
  version: string | null;
  reason: string | null;
}

type AuthListener = (snapshot: WebAuthSnapshot) => void;
type ConnectionListener = (state: WebConnectionState) => void;
type ResyncListener = () => void;
type TerminalErrorListener = (event: {
  terminalId: string;
  error: string;
}) => void;

const WEB_CLIENT_HEADER = "X-Marisa-Client";
const WEB_CLIENT_ID_HEADER = "X-Marisa-Web-Client-Id";
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
let initialHandshakeTimeoutMs = 1500;

let authSnapshot: WebAuthSnapshot = {
  state: "checking",
  passwordRequired: false,
  version: null,
  reason: null,
};
let authEpoch = 0;
let connectionState: WebConnectionState = "disconnected";
let socket: WebSocket | null = null;
let socketClientId: string | null = null;
let socketAuthAllowed = false;
let lastServerResyncSeq = 0;
let lastResyncActiveTerminals: Set<string> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let hasConnectedOnce = false;
let intentionallyClosed = false;

const authListeners = new Set<AuthListener>();
const connectionListeners = new Set<ConnectionListener>();
const resyncListeners = new Set<ResyncListener>();
const terminalErrorListeners = new Set<TerminalErrorListener>();
const clientIdWaiters = new Set<(clientId: string | null) => void>();
const openedWebTerminals = new Map<string, number>();
const recentlyClosedWebTerminals = new Set<string>();
const eventListeners = new Map<
  keyof TauriEventPayloadMap,
  Set<(payload: never) => void>
>();
const terminalWriteQueues = new Map<string, Promise<void>>();

function closeTrackedWebTerminals(): void {
  if (openedWebTerminals.size === 0) return;
  const ids = [...openedWebTerminals.keys()];
  openedWebTerminals.clear();
  for (const terminalId of ids) {
    dispatchEvent(TAURI_EVENTS.TERMINAL_CLOSED, {
      terminalId,
      exitCode: null,
    });
  }
}

function resolveClientIdWaiters(clientId: string | null): void {
  if (clientIdWaiters.size === 0) return;
  for (const resolve of [...clientIdWaiters]) {
    resolve(clientId);
  }
  clientIdWaiters.clear();
}

async function waitForWebClientId(timeoutMs = 5000): Promise<string | null> {
  if (socketClientId) return socketClientId;
  if (socketAuthAllowed || authSnapshot.state === "authenticated") {
    connectWebSocket();
  }
  if (typeof WebSocket === "undefined" || !socket) {
    return null;
  }
  if (timeoutMs <= 0) {
    return socketClientId;
  }
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (id: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clientIdWaiters.delete(finish);
      resolve(id);
    };
    const timer = setTimeout(() => finish(socketClientId), timeoutMs);
    clientIdWaiters.add(finish);
  });
}

function emitAuthSnapshot(next: WebAuthSnapshot): void {
  authSnapshot = next;
  for (const listener of [...authListeners]) {
    listener(authSnapshot);
  }
}

function emitConnectionState(next: WebConnectionState): void {
  if (connectionState === next) return;
  connectionState = next;
  for (const listener of [...connectionListeners]) {
    listener(connectionState);
  }
}

function emitResync(): void {
  for (const listener of [...resyncListeners]) {
    listener();
  }
}

function dispatchEvent<K extends keyof TauriEventPayloadMap>(
  eventName: K,
  payload: TauriEventPayloadMap[K]
): void {
  const listeners = eventListeners.get(eventName);
  if (!listeners) return;
  for (const handler of [...listeners]) {
    (handler as (p: TauriEventPayloadMap[K]) => void)(payload);
  }
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeWebSocket(intentional: boolean): void {
  intentionallyClosed = intentional;
  if (intentional) {
    socketAuthAllowed = false;
  }
  clearReconnectTimer();
  socketClientId = null;
  lastServerResyncSeq = 0;
  lastResyncActiveTerminals = null;
  recentlyClosedWebTerminals.clear();
  const current = socket;
  socket = null;
  if (current) {
    current.onopen = null;
    current.onmessage = null;
    current.onerror = null;
    current.onclose = null;
    try {
      current.close();
    } catch {
      // Ignore already-closed WebSocket errors
    }
  }
  closeTrackedWebTerminals();
  if (intentional) {
    reconnectAttempt = 0;
    hasConnectedOnce = false;
    resolveClientIdWaiters(null);
    emitConnectionState("disconnected");
  }
}

function buildWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/ws`;
}

function scheduleReconnect(): void {
  if (intentionallyClosed || authSnapshot.state !== "authenticated") {
    return;
  }
  clearReconnectTimer();
  const delay =
    RECONNECT_DELAYS_MS[
      Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
    ];
  reconnectAttempt += 1;
  emitConnectionState("reconnecting");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void probeAndReconnect();
  }, delay);
}

async function probeAndReconnect(): Promise<void> {
  if (intentionallyClosed || authSnapshot.state !== "authenticated") {
    return;
  }
  const probeEpoch = authEpoch;
  try {
    const res = await fetch("/api/auth/status", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (
      probeEpoch !== authEpoch ||
      intentionallyClosed ||
      authSnapshot.state !== "authenticated"
    ) {
      return;
    }
    if (!res.ok) {
      scheduleReconnect();
      return;
    }
    const status = (await res.json()) as {
      authenticated: boolean;
      passwordRequired: boolean;
      version?: string | null;
    };
    if (
      probeEpoch !== authEpoch ||
      intentionallyClosed ||
      authSnapshot.state !== "authenticated"
    ) {
      return;
    }
    if (!status.authenticated) {
      authEpoch += 1;
      closeWebSocket(true);
      emitAuthSnapshot({
        state: "unauthenticated",
        passwordRequired: status.passwordRequired,
        version: status.version ?? authSnapshot.version,
        reason: null,
      });
      return;
    }
    if (
      status.passwordRequired !== authSnapshot.passwordRequired ||
      (status.version ?? null) !== authSnapshot.version
    ) {
      emitAuthSnapshot({
        ...authSnapshot,
        passwordRequired: status.passwordRequired,
        version: status.version ?? authSnapshot.version,
      });
    }
    connectWebSocket();
  } catch {
    if (probeEpoch !== authEpoch) {
      return;
    }
    scheduleReconnect();
  }
}

function connectWebSocket(): void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    return;
  }
  if (!socketAuthAllowed && authSnapshot.state !== "authenticated") {
    return;
  }
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  intentionallyClosed = false;
  clearReconnectTimer();
  emitConnectionState(hasConnectedOnce ? "reconnecting" : "connecting");

  const ws = new WebSocket(buildWebSocketUrl());
  socket = ws;

  ws.onmessage = (event) => {
    if (socket !== ws || typeof event.data !== "string") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = msg.type;
    if (type === "connected") {
      const wasReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      reconnectAttempt = 0;
      socketClientId =
        typeof msg.clientId === "string" && msg.clientId.length > 0
          ? msg.clientId
          : null;
      resolveClientIdWaiters(socketClientId);
      emitConnectionState("connected");
      if (wasReconnect) {
        emitResync();
      }
      return;
    }
    if (type === "event" && typeof msg.event === "string") {
      if (
        msg.event === TAURI_EVENTS.TERMINAL_CLOSED &&
        msg.payload &&
        typeof (msg.payload as { terminalId?: unknown }).terminalId === "string"
      ) {
        const tid = (msg.payload as { terminalId: string }).terminalId;
        if (!openedWebTerminals.delete(tid)) {
          if (recentlyClosedWebTerminals.size >= 256) {
            const oldest = recentlyClosedWebTerminals.values().next().value;
            if (oldest !== undefined) {
              recentlyClosedWebTerminals.delete(oldest);
            }
          }
          recentlyClosedWebTerminals.add(tid);
        }
      }
      dispatchEvent(
        msg.event as keyof TauriEventPayloadMap,
        msg.payload as never
      );
      return;
    }
    if (type === "resync") {
      if (Array.isArray(msg.activeTerminalIds)) {
        const alive = new Set(
          msg.activeTerminalIds.filter(
            (v): v is string => typeof v === "string"
          )
        );
        const seq =
          typeof msg.resyncSeq === "number" && Number.isFinite(msg.resyncSeq)
            ? msg.resyncSeq
            : lastServerResyncSeq + 1;
        if (seq > lastServerResyncSeq) {
          lastServerResyncSeq = seq;
          lastResyncActiveTerminals = alive;
        }
        for (const [tid, openedSeq] of [...openedWebTerminals]) {
          if (seq > openedSeq && !alive.has(tid)) {
            openedWebTerminals.delete(tid);
            dispatchEvent(TAURI_EVENTS.TERMINAL_CLOSED, {
              terminalId: tid,
              exitCode: null,
            });
          }
        }
      }
      emitResync();
      return;
    }
    if (
      type === "terminal_error" &&
      typeof msg.terminalId === "string" &&
      typeof msg.error === "string"
    ) {
      for (const listener of [...terminalErrorListeners]) {
        listener({ terminalId: msg.terminalId, error: msg.error });
      }
      return;
    }
    if (type === "auth_revoked") {
      closeWebSocket(true);
      void checkWebAuthStatus();
    }
  };

  ws.onerror = () => {
    // onclose handles reconnection and auth probing
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    socketClientId = null;
    lastServerResyncSeq = 0;
    lastResyncActiveTerminals = null;
    recentlyClosedWebTerminals.clear();
    resolveClientIdWaiters(null);
    closeTrackedWebTerminals();
    if (
      !intentionallyClosed &&
      (socketAuthAllowed || authSnapshot.state === "authenticated")
    ) {
      scheduleReconnect();
    } else {
      emitConnectionState("disconnected");
    }
  };
}

export function getWebAuthSnapshot(): WebAuthSnapshot {
  return authSnapshot;
}

export function subscribeWebAuth(listener: AuthListener): () => void {
  authListeners.add(listener);
  return () => {
    authListeners.delete(listener);
  };
}

export function getWebConnectionSnapshot(): WebConnectionState {
  return connectionState;
}

export function subscribeWebConnection(listener: ConnectionListener): () => void {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

export function subscribeWebResync(listener: ResyncListener): () => void {
  resyncListeners.add(listener);
  return () => {
    resyncListeners.delete(listener);
  };
}

export function subscribeWebTerminalError(
  listener: TerminalErrorListener
): () => void {
  terminalErrorListeners.add(listener);
  return () => {
    terminalErrorListeners.delete(listener);
  };
}

export async function checkWebAuthStatus(): Promise<WebAuthSnapshot> {
  const requestEpoch = authEpoch;
  try {
    const res = await fetch("/api/auth/status", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (requestEpoch !== authEpoch) {
      return authSnapshot;
    }
    if (!res.ok) {
      let forbiddenReason: string | null = null;
      if (res.status === 403) {
        try {
          const body = (await res.json()) as { error?: string };
          if (typeof body.error === "string" && body.error.trim().length > 0) {
            forbiddenReason = body.error.trim();
          }
        } catch {
          // Ignore parse failure
        }
      }
      if (requestEpoch !== authEpoch) {
        return authSnapshot;
      }
      if (forbiddenReason) {
        authEpoch += 1;
        closeWebSocket(true);
        const next: WebAuthSnapshot = {
          state: "unauthenticated",
          passwordRequired: false,
          version: authSnapshot.version,
          reason: forbiddenReason,
        };
        emitAuthSnapshot(next);
        return next;
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      authenticated: boolean;
      passwordRequired: boolean;
      version?: string | null;
    };
    if (requestEpoch !== authEpoch) {
      return authSnapshot;
    }
    const next: WebAuthSnapshot = {
      state: data.authenticated ? "authenticated" : "unauthenticated",
      passwordRequired: Boolean(data.passwordRequired),
      version: data.version ?? null,
      reason: null,
    };
    if (next.state === "authenticated") {
      const authenticatedEpoch = ++authEpoch;
      socketAuthAllowed = true;
      connectWebSocket();
      if (initialHandshakeTimeoutMs > 0) {
        await waitForWebClientId(initialHandshakeTimeoutMs);
      }
      if (authEpoch !== authenticatedEpoch || !socketAuthAllowed) {
        return authSnapshot;
      }
      emitAuthSnapshot(next);
    } else {
      authEpoch += 1;
      closeWebSocket(true);
      emitAuthSnapshot(next);
    }
    return next;
  } catch {
    if (requestEpoch !== authEpoch) {
      return authSnapshot;
    }
    authEpoch += 1;
    closeWebSocket(true);
    const next: WebAuthSnapshot = {
      state: "unauthenticated",
      passwordRequired: authSnapshot.passwordRequired,
      version: authSnapshot.version,
      reason: "unreachable",
    };
    emitAuthSnapshot(next);
    return next;
  }
}

export async function loginWebHost(password: string): Promise<WebAuthSnapshot> {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      [WEB_CLIENT_HEADER]: "web",
    },
    body: JSON.stringify({ password }),
  });

  interface LoginPayload {
    ok?: boolean;
    authenticated?: boolean;
    passwordRequired?: boolean;
    version?: string | null;
    error?: string;
  }
  let payload: LoginPayload | null = null;
  try {
    payload = (await res.json()) as LoginPayload;
  } catch {
    payload = null;
  }

  if (!res.ok || !payload?.ok) {
    if (res.status === 429) {
      throw new Error(payload?.error || "请求过于频繁，请稍后再试");
    }
    throw new Error(payload?.error || "密码错误");
  }

  const next: WebAuthSnapshot = {
    state: "authenticated",
    passwordRequired: Boolean(payload.passwordRequired),
    version: payload.version ?? authSnapshot.version,
    reason: null,
  };
  const loginEpoch = ++authEpoch;
  socketAuthAllowed = true;
  connectWebSocket();
  if (initialHandshakeTimeoutMs > 0) {
    await waitForWebClientId(initialHandshakeTimeoutMs);
  }
  if (authEpoch !== loginEpoch || !socketAuthAllowed) {
    return authSnapshot;
  }
  emitAuthSnapshot(next);
  return next;
}

export async function logoutWebHost(): Promise<void> {
  const res = await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      [WEB_CLIENT_HEADER]: "web",
    },
    body: "{}",
  });
  if (!res.ok && res.status !== 401) {
    let message = "退出登录失败，请重试";
    try {
      const payload = (await res.json()) as { error?: string };
      if (typeof payload.error === "string" && payload.error.trim()) {
        message = payload.error.trim();
      }
    } catch {
      // Ignore non-JSON error body
    }
    throw new Error(message);
  }
  authEpoch += 1;
  closeWebSocket(true);
  emitAuthSnapshot({
    state: "unauthenticated",
    passwordRequired: true,
    version: authSnapshot.version,
    reason: null,
  });
}

async function postInvokeWithMeta<K extends keyof TauriCommandMap>(
  command: K,
  args: TauriCommandMap[K]["args"]
): Promise<{
  data: TauriCommandMap[K]["result"];
  resyncSeq: number | null;
}> {
  const requestEpoch = authEpoch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [WEB_CLIENT_HEADER]: "web",
  };
  if (socketClientId) {
    headers[WEB_CLIENT_ID_HEADER] = socketClientId;
  }

  const res = await fetch("/api/invoke", {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify({ command, args }),
  });

  interface InvokePayload {
    ok?: boolean;
    data?: unknown;
    error?: string;
  }
  let payload: InvokePayload | null = null;
  try {
    payload = (await res.json()) as InvokePayload;
  } catch {
    payload = null;
  }

  if (res.status === 401) {
    if (requestEpoch === authEpoch) {
      authEpoch += 1;
      closeWebSocket(true);
      emitAuthSnapshot({
        state: "unauthenticated",
        passwordRequired: true,
        version: authSnapshot.version,
        reason: null,
      });
    }
    throw new Error(payload?.error || "未登录或会话已失效");
  }

  if (!res.ok) {
    throw new Error(payload?.error || `请求失败 (${res.status})`);
  }

  if (!payload || payload.ok !== true) {
    throw new Error(payload?.error || `命令 ${String(command)} 执行失败`);
  }

  const rawResyncSeq = res.headers?.get("x-marisa-resync-seq");
  const parsedResyncSeq =
    rawResyncSeq !== null && rawResyncSeq !== undefined && /^\d+$/.test(rawResyncSeq.trim())
      ? Number(rawResyncSeq.trim())
      : null;

  return {
    data: payload.data as TauriCommandMap[K]["result"],
    resyncSeq: parsedResyncSeq,
  };
}

async function postInvoke<K extends keyof TauriCommandMap>(
  command: K,
  args: TauriCommandMap[K]["args"]
): Promise<TauriCommandMap[K]["result"]> {
  const { data } = await postInvokeWithMeta(command, args);
  return data;
}

function enqueueOrderedTerminalWrite(
  terminalId: string,
  data: string
): Promise<boolean> {
  const prev = terminalWriteQueues.get(terminalId) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() =>
      postInvoke("write_terminal", { terminalId, data })
    );
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  terminalWriteQueues.set(terminalId, tail);
  void tail.finally(() => {
    if (terminalWriteQueues.get(terminalId) === tail) {
      terminalWriteQueues.delete(terminalId);
    }
  });
  return next;
}

export async function webInvoke<K extends keyof TauriCommandMap>(
  command: K,
  args: TauriCommandMap[K]["args"]
): Promise<TauriCommandMap[K]["result"]> {
  if (command === "open_external_url") {
    const rawUrl = (args as TauriCommandMap["open_external_url"]["args"]).url;
    const safe = sanitizeLinkHref(rawUrl);
    if (!safe || safe.kind !== "external") {
      throw new Error("Unsupported external URL");
    }
    window.open(safe.href, "_blank", "noopener,noreferrer");
    return true as TauriCommandMap[K]["result"];
  }

  if (command === "get_pending_notification_click") {
    return null as TauriCommandMap[K]["result"];
  }

  if (command === "ack_notification_click") {
    return true as TauriCommandMap[K]["result"];
  }

  if (command === "open_update_release_page") {
    window.open(
      "https://github.com/yqwu905/marisa/releases",
      "_blank",
      "noopener,noreferrer"
    );
    return true as TauriCommandMap[K]["result"];
  }

  if (
    command === "open_terminal" ||
    command === "open_subscription_terminal"
  ) {
    const clientId = await waitForWebClientId();
    const { data, resyncSeq: openedResyncSeq } = await postInvokeWithMeta(
      command,
      args
    );
    const info = data as TerminalSessionInfo;
    if (info && typeof info.id === "string") {
      const closedBeforeResponse = recentlyClosedWebTerminals.delete(info.id);
      const excludedByNewerResync =
        openedResyncSeq !== null &&
        lastServerResyncSeq > openedResyncSeq &&
        lastResyncActiveTerminals !== null &&
        !lastResyncActiveTerminals.has(info.id);
      if (
        !closedBeforeResponse &&
        !excludedByNewerResync &&
        clientId &&
        socketClientId === clientId
      ) {
        openedWebTerminals.set(info.id, openedResyncSeq ?? 0);
      } else if (!closedBeforeResponse) {
        // Socket dropped/reconnected, or a resync computed strictly after this
        // terminal was reserved already pruned it as exited.
        dispatchEvent(TAURI_EVENTS.TERMINAL_CLOSED, {
          terminalId: info.id,
          exitCode: null,
        });
      }
    }
    return info as TauriCommandMap[K]["result"];
  }

  if (command === "close_terminal") {
    const { terminalId } = args as TauriCommandMap["close_terminal"]["args"];
    openedWebTerminals.delete(terminalId);
    return postInvoke(command, args);
  }

  if (command === "write_terminal") {
    const { terminalId, data } =
      args as TauriCommandMap["write_terminal"]["args"];
    if (
      socket &&
      socket.readyState === WebSocket.OPEN &&
      openedWebTerminals.has(terminalId)
    ) {
      socket.send(
        JSON.stringify({ type: "terminal_write", terminalId, data })
      );
      return true as TauriCommandMap[K]["result"];
    }
    if (socket && !openedWebTerminals.has(terminalId)) {
      return false as TauriCommandMap[K]["result"];
    }
    return (await enqueueOrderedTerminalWrite(
      terminalId,
      data
    )) as TauriCommandMap[K]["result"];
  }

  if (command === "resize_terminal") {
    const { terminalId, cols, rows } =
      args as TauriCommandMap["resize_terminal"]["args"];
    if (
      socket &&
      socket.readyState === WebSocket.OPEN &&
      openedWebTerminals.has(terminalId)
    ) {
      socket.send(
        JSON.stringify({ type: "terminal_resize", terminalId, cols, rows })
      );
      return true as TauriCommandMap[K]["result"];
    }
    if (socket && !openedWebTerminals.has(terminalId)) {
      return false as TauriCommandMap[K]["result"];
    }
  }

  return postInvoke(command, args);
}

export async function webListenEvent<K extends keyof TauriEventPayloadMap>(
  eventName: K,
  handler: (payload: TauriEventPayloadMap[K]) => void
): Promise<() => void> {
  let listeners = eventListeners.get(eventName);
  if (!listeners) {
    listeners = new Set();
    eventListeners.set(eventName, listeners);
  }
  const fn = handler as (payload: never) => void;
  listeners.add(fn);

  if (authSnapshot.state === "authenticated") {
    connectWebSocket();
  }

  return () => {
    listeners?.delete(fn);
    if (listeners && listeners.size === 0) {
      eventListeners.delete(eventName);
    }
  };
}

export function setInitialHandshakeTimeoutForTests(ms: number): void {
  initialHandshakeTimeoutMs = ms;
}

export function resetWebClientForTests(): void {
  initialHandshakeTimeoutMs = 1500;
  closeWebSocket(true);
  socketAuthAllowed = false;
  authEpoch = 0;
  lastServerResyncSeq = 0;
  lastResyncActiveTerminals = null;
  authSnapshot = {
    state: "checking",
    passwordRequired: false,
    version: null,
    reason: null,
  };
  connectionState = "disconnected";
  authListeners.clear();
  connectionListeners.clear();
  resyncListeners.clear();
  terminalErrorListeners.clear();
  clientIdWaiters.clear();
  openedWebTerminals.clear();
  recentlyClosedWebTerminals.clear();
  eventListeners.clear();
  terminalWriteQueues.clear();
}
