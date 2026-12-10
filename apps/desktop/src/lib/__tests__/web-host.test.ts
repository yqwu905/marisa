import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord, AppSettings, WebHostStatus } from "@marisa/shared";
import { TAURI_EVENTS } from "@marisa/shared";
import {
  applyProjectSessionsSnapshot,
  beginSessionSnapshot,
  createInFlightEpochGuard,
  createSessionStatusTracker,
  endSessionSnapshot,
} from "../../state/storeReconcile";
import { SettingsView } from "../../components/SettingsView";
import { WebLoginCard } from "../../components/WebLoginGate";
import {
  buildWebHostConfigInput,
  buildWebHostStopInput,
  extractWebHostDraft,
  hasUnsavedWebHostDraft,
  mergeWebHostDraftOnStatusChange,
  reconcileWebHostDraftAfterSave,
} from "../settingsDraft";
import { copyText, randomId } from "../browserCompat";
import { invokeCmd, isWebHostRuntime } from "../tauri";
import {
  checkWebAuthStatus,
  getWebAuthSnapshot,
  loginWebHost,
  logoutWebHost,
  resetWebClientForTests,
  setInitialHandshakeTimeoutForTests,
  subscribeWebAuth,
  subscribeWebResync,
  subscribeWebTerminalError,
  webInvoke,
  webListenEvent,
} from "../webClient";

const sampleSettings: AppSettings = {
  defaultUpstreamProxyMode: "direct",
  defaultUpstreamProxyUrl: null,
  proxyNoProxy: "",
  verifySsl: true,
  defaultApprovalMode: "smart",
  smartApprovalModel: null,
  sidecarIdleTimeoutSec: 300,
  autoCheckUpdates: true,
  includePrereleaseUpdates: false,
  themeMode: "dark",
  sidebarProjectMode: "all",
  notifyOnApproval: true,
  notifyOnCompletion: true,
  webSearchProvider: null,
};

const baseWebHostStatus: WebHostStatus = {
  enabled: true,
  running: true,
  listenAddr: "0.0.0.0",
  port: 14200,
  boundAddr: "0.0.0.0:14200",
  urls: ["http://127.0.0.1:14200", "http://192.168.1.20:14200"],
  hasPassword: true,
  connectedClients: 2,
  lastError: null,
};

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
  resetWebClientForTests();
  if (originalDocument === undefined) {
    // @ts-expect-error restore missing DOM global in Node environment
    delete globalThis.document;
  } else {
    globalThis.document = originalDocument;
  }
  if (originalWindow === undefined) {
    // @ts-expect-error restore missing DOM global in Node environment
    delete globalThis.window;
  } else {
    globalThis.window = originalWindow;
  }
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  vi.restoreAllMocks();
});

function setWebHostMeta(enabled: boolean): void {
  // @ts-expect-error minimal document stub for Node runtime tests
  globalThis.document = {
    querySelector: (selector: string) =>
      enabled && selector === 'meta[name="marisa-web-host"][content="1"]'
        ? { getAttribute: () => "1" }
        : null,
  };
}

describe("WebHostDraft helpers", () => {
  it("tracks unsaved changes and password update/clear semantics", () => {
    const initial = extractWebHostDraft(baseWebHostStatus);
    expect(hasUnsavedWebHostDraft(initial, baseWebHostStatus)).toBe(false);
    expect(buildWebHostConfigInput(initial, true)).toEqual({
      enabled: true,
      listenAddr: "0.0.0.0",
      port: 14200,
    });

    const withNewPassword = { ...initial, passwordInput: "secret123" };
    expect(hasUnsavedWebHostDraft(withNewPassword, baseWebHostStatus)).toBe(true);
    expect(buildWebHostConfigInput(withNewPassword, true)).toEqual({
      enabled: true,
      listenAddr: "0.0.0.0",
      port: 14200,
      password: "secret123",
    });

    const cleared = { ...initial, clearPassword: true };
    expect(hasUnsavedWebHostDraft(cleared, baseWebHostStatus)).toBe(true);
    expect(buildWebHostConfigInput(cleared, true)).toEqual({
      enabled: true,
      listenAddr: "0.0.0.0",
      port: 14200,
      password: "",
    });

    const passwordlessStatus: WebHostStatus = {
      ...baseWebHostStatus,
      hasPassword: false,
    };
    expect(hasUnsavedWebHostDraft(cleared, passwordlessStatus)).toBe(false);
  });

  it("merges external status changes without clobbering unrelated unsaved edits", () => {
    const draft = {
      ...extractWebHostDraft(baseWebHostStatus),
      listenAddr: "127.0.0.1",
      passwordInput: "draft-pass",
    };
    const nextStatus: WebHostStatus = {
      ...baseWebHostStatus,
      connectedClients: 5,
    };
    const merged = mergeWebHostDraftOnStatusChange(
      draft,
      baseWebHostStatus,
      nextStatus
    );
    expect(merged).toBe(draft);
    expect(merged.listenAddr).toBe("127.0.0.1");
    expect(merged.passwordInput).toBe("draft-pass");
  });

  it("builds stop payload from persisted status and preserves concurrent edits after save", () => {
    expect(buildWebHostStopInput(baseWebHostStatus)).toEqual({
      enabled: false,
      listenAddr: "0.0.0.0",
      port: 14200,
    });

    const submitted = {
      listenAddr: "127.0.0.1",
      port: 15000,
      passwordInput: "pw-1",
      clearPassword: false,
      dirtyListenAddr: true,
      dirtyPort: true,
    };
    const editedWhileSaving = {
      ...submitted,
      port: 16000,
      passwordInput: "pw-2",
      dirtyPort: true,
    };
    const savedStatus: WebHostStatus = {
      ...baseWebHostStatus,
      listenAddr: "127.0.0.1",
      port: 15000,
    };
    const reconciled = reconcileWebHostDraftAfterSave(
      editedWhileSaving,
      submitted,
      savedStatus
    );
    expect(reconciled).toEqual({
      listenAddr: "127.0.0.1",
      port: 16000,
      passwordInput: "pw-2",
      clearPassword: false,
      dirtyListenAddr: false,
      dirtyPort: true,
    });

    const unchanged = reconcileWebHostDraftAfterSave(
      submitted,
      submitted,
      savedStatus
    );
    expect(unchanged).toEqual({
      listenAddr: "127.0.0.1",
      port: 15000,
      passwordInput: "",
      clearPassword: false,
      dirtyListenAddr: false,
      dirtyPort: false,
    });

    // Both arrival orders (event before save response AND save response before event)
    // preserve concurrent edits INCLUDING reverting port back to the previous value (14200).
    const prevPersisted: WebHostStatus = {
      ...baseWebHostStatus,
      listenAddr: "127.0.0.1",
      port: 14200,
      hasPassword: false,
    };
    const nextPersisted: WebHostStatus = {
      ...prevPersisted,
      port: 15000,
      hasPassword: true,
    };
    const revertedWhileSaving = {
      ...submitted,
      port: 14200,
      passwordInput: "pw-2",
      dirtyPort: true,
    };
    // Order A: web-host-status event arrives before save response
    const afterEventFirst = mergeWebHostDraftOnStatusChange(
      revertedWhileSaving,
      prevPersisted,
      nextPersisted
    );
    const afterResponseSecond = reconcileWebHostDraftAfterSave(
      afterEventFirst,
      submitted,
      nextPersisted
    );
    expect(afterResponseSecond).toEqual({
      listenAddr: "127.0.0.1",
      port: 14200,
      passwordInput: "pw-2",
      clearPassword: false,
      dirtyListenAddr: false,
      dirtyPort: true,
    });
    // Order B: save response arrives before web-host-status event
    const afterResponseFirst = reconcileWebHostDraftAfterSave(
      revertedWhileSaving,
      submitted,
      nextPersisted
    );
    const afterEventSecond = mergeWebHostDraftOnStatusChange(
      afterResponseFirst,
      prevPersisted,
      nextPersisted
    );
    expect(afterEventSecond).toEqual({
      listenAddr: "127.0.0.1",
      port: 14200,
      passwordInput: "pw-2",
      clearPassword: false,
      dirtyListenAddr: false,
      dirtyPort: true,
    });
  });
});

describe("SettingsView Web Host section & WebLoginCard", () => {
  const makeSettingsProps = () => ({
    activeTab: "general" as const,
    onChangeTab: () => {},
    settings: sampleSettings,
    models: [],
    modelCatalog: new Map(),
    builtinModels: [],
    modelSettings: { proxy: { mode: null, url: null }, builtinProviders: {}, customProviders: [] },
    onRefreshModels: async () => {},
    onSaveModels: async () => ({ proxy: { mode: null, url: null }, builtinProviders: {}, customProviders: [] }),
    skillsRevision: 0,
    onGetSkillsOverview: async () => ({
      marisaSkillsDir: "",
      piSkillsDir: null,
      skills: [],
      extraPaths: [],
      diagnostics: [],
    }),
    onReadSkillContent: async () => {
      throw new Error("unused");
    },
    onCreateSkill: async () => {
      throw new Error("unused");
    },
    onUpdateSkill: async () => {
      throw new Error("unused");
    },
    onDeleteSkill: async () => false,
    onSetSkillEnabled: async () => ({
      marisaSkillsDir: "",
      piSkillsDir: null,
      skills: [],
      extraPaths: [],
      diagnostics: [],
    }),
    onSaveSkillExtraPaths: async () => ({
      marisaSkillsDir: "",
      piSkillsDir: null,
      skills: [],
      extraPaths: [],
      diagnostics: [],
    }),
    mcpRevision: 0,
    onGetMcpSettings: async () => ({
      configPath: "",
      exists: false,
      revision: "rev-0",
      servers: [],
      errors: [],
      rawJson: "",
    }),
    onSaveMcpServer: async () => ({
      configPath: "",
      exists: false,
      revision: "rev-0",
      servers: [],
      errors: [],
      rawJson: "",
    }),
    onDeleteMcpServer: async () => ({
      configPath: "",
      exists: false,
      revision: "rev-0",
      servers: [],
      errors: [],
      rawJson: "",
    }),
    onSetMcpServerEnabled: async () => ({
      configPath: "",
      exists: false,
      revision: "rev-0",
      servers: [],
      errors: [],
      rawJson: "",
    }),
    onImportMcpJson: async () => ({
      configPath: "",
      exists: false,
      revision: "rev-0",
      servers: [],
      errors: [],
      rawJson: "",
    }),
    onTestMcpServer: async () => {
      throw new Error("unused");
    },
    updateState: null,
    webHostStatus: baseWebHostStatus,
    onSaveWebHostConfig: async () => baseWebHostStatus,
    onSaveSettings: async () => {},
    onCheckForUpdates: async () => {},
    onOpenUpdateModal: () => {},
    servers: [],
    onCreateServer: async () => {
      throw new Error("unused");
    },
    onUpdateServer: async () => {
      throw new Error("unused");
    },
    onDeleteServer: async () => {},
    onConnectServer: async () => {
      throw new Error("unused");
    },
    onDisconnectServer: async () => {
      throw new Error("unused");
    },
    onDeployServer: async () => {
      throw new Error("unused");
    },
    onDiscoverSshConfig: async () => ({
      configPath: "",
      exists: false,
      hosts: [],
      warnings: [],
    }),
    onImportSshConfig: async () => ({
      created: [],
      updated: [],
      skipped: [],
      errors: [],
    }),
  });

  it("renders Web Host controls in desktop mode and hides them in web mode", () => {
    setWebHostMeta(false);
    expect(isWebHostRuntime()).toBe(false);
    const desktopHtml = renderToStaticMarkup(
      React.createElement(SettingsView, makeSettingsProps())
    );
    expect(desktopHtml).toContain("网页服务");
    expect(desktopHtml).toContain("启用网页服务");
    expect(desktopHtml).toContain("监听地址");
    expect(desktopHtml).toContain("端口");
    expect(desktopHtml).toContain("访问密码");
    expect(desktopHtml).toContain("http://192.168.1.20:14200");
    expect(desktopHtml).toContain("清除");
    expect(desktopHtml).toContain("软件更新");

    setWebHostMeta(true);
    expect(isWebHostRuntime()).toBe(true);
    const webHtml = renderToStaticMarkup(
      React.createElement(SettingsView, makeSettingsProps())
    );
    expect(webHtml).not.toContain("网页服务");
    expect(webHtml).not.toContain("桌面通知");
    expect(webHtml).not.toContain("软件更新");
  });

  it("renders minimal WebLoginCard for password and unreachable states", () => {
    const loginHtml = renderToStaticMarkup(
      React.createElement(WebLoginCard, {
        onRetry: async () => {},
        onLogin: async () => {},
      })
    );
    expect(loginHtml).toContain("Marisa");
    expect(loginHtml).toContain("登录");
    expect(loginHtml).toContain('placeholder="密码"');

    const offlineHtml = renderToStaticMarkup(
      React.createElement(WebLoginCard, {
        unreachable: true,
        onRetry: async () => {},
        onLogin: async () => {},
      })
    );
    expect(offlineHtml).toContain("连接已断开");
    expect(offlineHtml).toContain("重新连接");
  });
});

describe("webClient transport & auth", () => {
  it("handles auth status, login, logout, and 401 session expiration", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return new Response(
          JSON.stringify({
            authenticated: false,
            passwordRequired: true,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/login") {
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Marisa-Client"]).toBe("web");
        const body = JSON.parse(String(init?.body)) as { password: string };
        if (body.password !== "correct") {
          return new Response(
            JSON.stringify({ ok: false, error: "密码错误" }),
            { status: 401 }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            authenticated: true,
            passwordRequired: true,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/logout") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/invoke") {
        return new Response(
          JSON.stringify({ ok: false, error: "未登录或会话已失效" }),
          { status: 401 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const status = await checkWebAuthStatus();
    expect(status.state).toBe("unauthenticated");
    expect(status.passwordRequired).toBe(true);

    await expect(loginWebHost("wrong")).rejects.toThrow("密码错误");
    const loggedIn = await loginWebHost("correct");
    expect(loggedIn.state).toBe("authenticated");

    await expect(webInvoke("list_projects", {})).rejects.toThrow(
      "未登录或会话已失效"
    );
    expect(getWebAuthSnapshot().state).toBe("unauthenticated");

    await loginWebHost("correct");
    const states: string[] = [];
    const unsub = subscribeWebAuth((snap) => states.push(snap.state));
    await logoutWebHost();
    unsub();
    expect(states).toContain("unauthenticated");

    // Failed logout keeps session authenticated so UI can surface an error and retry
    await loginWebHost("correct");
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: "服务不可用" }), {
        status: 503,
      })
    ) as typeof fetch;
    await expect(logoutWebHost()).rejects.toThrow("服务不可用");
    expect(getWebAuthSnapshot().state).toBe("authenticated");
  });

  it("handles open_external_url locally and serializes write_terminal over HTTP fallback", async () => {
    const openSpy = vi.fn();
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
      open: openSpy,
    } as unknown as Window & typeof globalThis;

    await expect(
      webInvoke("open_external_url", { url: "https://example.com/docs" })
    ).resolves.toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/docs",
      "_blank",
      "noopener,noreferrer"
    );
    await expect(
      webInvoke("open_external_url", { url: "javascript:alert(1)" })
    ).rejects.toThrow();

    const receivedOrder: string[] = [];
    const resolvers: Array<() => void> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as {
        command: string;
        args: { data: string };
      };
      receivedOrder.push(parsed.args.data);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      return new Response(JSON.stringify({ ok: true, data: true }), {
        status: 200,
      });
    }) as typeof fetch;

    const p1 = webInvoke("write_terminal", { terminalId: "t1", data: "a" });
    const p2 = webInvoke("write_terminal", { terminalId: "t1", data: "b" });
    const p3 = webInvoke("write_terminal", { terminalId: "t1", data: "c" });

    // Only the first write should be in-flight before resolving
    await vi.waitFor(() => expect(receivedOrder).toEqual(["a"]));
    resolvers.shift()?.();
    await vi.waitFor(() => expect(receivedOrder).toEqual(["a", "b"]));
    resolvers.shift()?.();
    await vi.waitFor(() => expect(receivedOrder).toEqual(["a", "b", "c"]));
    resolvers.shift()?.();
    await Promise.all([p1, p2, p3]);
  });

  it("dispatches WebSocket events and handles resync and auth_revoked", async () => {
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.OPEN;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const sockets: FakeWebSocket[] = [];
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
    } as unknown as Window & typeof globalThis;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    let statusCalls = 0;
    setInitialHandshakeTimeoutForTests(0);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        statusCalls += 1;
        return new Response(
          JSON.stringify({
            authenticated: statusCalls <= 2,
            passwordRequired: statusCalls > 2,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/invoke") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              id: "term-1",
              folderId: "fld-1",
              locationType: "local",
              nodeHost: "local",
              cwd: "/tmp",
              cols: 80,
              rows: 24,
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await checkWebAuthStatus();
    expect(sockets.length).toBe(1);
    const ws = sockets[0];

    const receivedEvents: unknown[] = [];
    const unlisten = await webListenEvent(TAURI_EVENTS.STATE_CHANGED, (evt) => {
      receivedEvents.push(evt);
    });
    const closedTerminals: Array<{ terminalId: string; exitCode: number | null }> = [];
    const unlistenTermClosed = await webListenEvent(
      TAURI_EVENTS.TERMINAL_CLOSED,
      (evt) => {
        closedTerminals.push(evt);
      }
    );
    let resyncCount = 0;
    const unsubResync = subscribeWebResync(() => {
      resyncCount += 1;
    });

    ws.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-1" }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "event",
        event: TAURI_EVENTS.STATE_CHANGED,
        payload: { scope: "sessions", projectId: "proj-1" },
      }),
    });
    ws.onmessage?.({ data: JSON.stringify({ type: "resync" }) });

    expect(receivedEvents).toEqual([{ scope: "sessions", projectId: "proj-1" }]);
    expect(resyncCount).toBe(1);

    // Open terminal then send writes over open WS
    await webInvoke("open_terminal", { folderId: "fld-1", cols: 80, rows: 24 });
    await expect(
      webInvoke("write_terminal", { terminalId: "term-1", data: "ls\n" })
    ).resolves.toBe(true);
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: "terminal_write",
      terminalId: "term-1",
      data: "ls\n",
    });

    // Disconnecting socket emits synthetic terminal-closed and refuses dead writes
    ws.onclose?.();
    expect(closedTerminals).toEqual([{ terminalId: "term-1", exitCode: null }]);

    // Re-open fresh socket and verify dead terminal writes return false instead of silently sending
    sockets.length = 0;
    await checkWebAuthStatus();
    const ws2 = sockets[0];
    ws2.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-2" }),
    });
    await expect(
      webInvoke("write_terminal", { terminalId: "term-1", data: "echo dead\n" })
    ).resolves.toBe(false);
    expect(ws2.sent.length).toBe(0);

    // auth_revoked re-checks status and drops to unauthenticated
    ws2.onmessage?.({
      data: JSON.stringify({ type: "auth_revoked", reason: "password_changed" }),
    });
    await vi.waitFor(() =>
      expect(getWebAuthSnapshot().state).toBe("unauthenticated")
    );
    unlisten();
    unlistenTermClosed();
    unsubResync();
  });

  it("waits for WebSocket clientId before invoking open_terminal and surfaces 403 host blocks", async () => {
    setInitialHandshakeTimeoutForTests(0);
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    const sockets: FakeWebSocket[] = [];
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
    } as unknown as Window & typeof globalThis;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    let capturedClientIdHeader: string | undefined;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            passwordRequired: false,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/invoke") {
        const headers = init?.headers as Record<string, string>;
        capturedClientIdHeader = headers["X-Marisa-Web-Client-Id"];
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              id: "term-9",
              folderId: "fld-1",
              locationType: "local",
              nodeHost: "local",
              cwd: "/tmp",
              cols: 80,
              rows: 24,
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await checkWebAuthStatus();
    expect(sockets.length).toBe(1);

    const openPromise = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "ws-client-42" }),
    });
    const info = await openPromise;
    expect(info.id).toBe("term-9");
    expect(capturedClientIdHeader).toBe("ws-client-42");

    // 403 direct-host refusal surfaces the exact server message
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: "请使用监听 IP 地址或 localhost 访问免密网页",
        }),
        { status: 403 }
      )
    ) as typeof fetch;
    const blocked = await checkWebAuthStatus();
    expect(blocked.state).toBe("unauthenticated");
    expect(blocked.reason).toBe("请使用监听 IP 地址或 localhost 访问免密网页");
  });

  it("ignores stale 401 after re-login, rejects late open_terminal on new WS, and reconciles resync/errors", async () => {
    setInitialHandshakeTimeoutForTests(0);
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.OPEN;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const sockets: FakeWebSocket[] = [];
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
    } as unknown as Window & typeof globalThis;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    let resolveStaleInvoke!: (res: Response) => void;
    let resolveLateTerminal!: (res: Response) => void;
    let invokeCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            passwordRequired: true,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/login") {
        return new Response(
          JSON.stringify({
            ok: true,
            authenticated: true,
            passwordRequired: true,
            version: "0.5.0",
          }),
          { status: 200 }
        );
      }
      if (url === "/api/invoke") {
        const body = JSON.parse(String(init?.body)) as { command: string };
        invokeCount += 1;
        if (body.command === "list_projects") {
          return new Promise<Response>((resolve) => {
            resolveStaleInvoke = resolve;
          });
        }
        if (body.command === "open_terminal") {
          return new Promise<Response>((resolve) => {
            resolveLateTerminal = resolve;
          });
        }
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await checkWebAuthStatus();
    const ws1 = sockets[0];
    ws1.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-old" }),
    });

    // Start an invoke before re-login, then re-login before the old invoke returns 401
    const staleInvoke = webInvoke("list_projects", {});
    await vi.waitFor(() => expect(invokeCount).toBe(1));
    await loginWebHost("pw");
    resolveStaleInvoke(
      new Response(JSON.stringify({ ok: false, error: "expired" }), {
        status: 401,
      })
    );
    await expect(staleInvoke).rejects.toThrow("expired");
    // Fresh login remains authenticated!
    expect(getWebAuthSnapshot().state).toBe("authenticated");

    // Start open_terminal on ws1, reconnect to ws2 before open_terminal resolves
    const closedEvents: string[] = [];
    const unlistenClosed = await webListenEvent(
      TAURI_EVENTS.TERMINAL_CLOSED,
      (evt) => {
        closedEvents.push(evt.terminalId);
      }
    );
    const termErrors: Array<{ terminalId: string; error: string }> = [];
    const unsubErr = subscribeWebTerminalError((evt) => termErrors.push(evt));

    const lateOpen = webInvoke("open_terminal", {
      folderId: "f1",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(invokeCount).toBe(2));
    // Reconnect under new clientId before open_terminal response returns
    ws1.onclose?.();
    await checkWebAuthStatus();
    const ws2 = sockets[sockets.length - 1];
    ws2.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-new" }),
    });
    resolveLateTerminal(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-stale",
            folderId: "f1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200 }
      )
    );
    await lateOpen;
    expect(closedEvents).toContain("term-stale");
    await expect(
      webInvoke("write_terminal", { terminalId: "term-stale", data: "hi" })
    ).resolves.toBe(false);

    // resync with activeTerminalIds closes omitted terminals and terminal_error delivers errors
    const openOnWs2 = webInvoke("open_terminal", {
      folderId: "f1",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(invokeCount).toBe(3));
    resolveLateTerminal(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-live",
            folderId: "f1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200 }
      )
    );
    await openOnWs2;

    ws2.onmessage?.({
      data: JSON.stringify({
        type: "terminal_error",
        terminalId: "term-live",
        error: "terminal input queue is full",
      }),
    });
    expect(termErrors).toEqual([
      { terminalId: "term-live", error: "terminal input queue is full" },
    ]);

    ws2.onmessage?.({
      data: JSON.stringify({
        type: "resync",
        activeTerminalIds: [],
      }),
    });
    expect(closedEvents).toContain("term-live");

    unlistenClosed();
    unsubErr();
  });

  it("ignores stale reconnect probe status after a fresh login", async () => {
    vi.useFakeTimers();
    try {
      setInitialHandshakeTimeoutForTests(0);
      class FakeWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        readyState = FakeWebSocket.OPEN;
        onopen: (() => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(public url: string) {
          sockets.push(this);
        }
        send() {}
        close() {
          this.readyState = 3;
        }
      }
      const sockets: FakeWebSocket[] = [];
      globalThis.window = {
        location: { protocol: "http:", host: "127.0.0.1:14200" },
      } as unknown as Window & typeof globalThis;
      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

      let statusCalls = 0;
      let resolveProbeStatus!: (res: Response) => void;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/status") {
          statusCalls += 1;
          if (statusCalls === 1) {
            return new Response(
              JSON.stringify({
                authenticated: true,
                passwordRequired: true,
                version: "0.5.0",
              }),
              { status: 200 }
            );
          }
          return new Promise<Response>((resolve) => {
            resolveProbeStatus = resolve;
          });
        }
        if (url === "/api/auth/login") {
          return new Response(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              version: "0.5.0",
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      await checkWebAuthStatus();
      sockets[0].onclose?.();
      await vi.advanceTimersByTimeAsync(1100);
      expect(statusCalls).toBe(2);

      // Fresh login completes while reconnect probe is still in flight
      await loginWebHost("new-pw");
      const freshSocket = sockets[sockets.length - 1];
      expect(getWebAuthSnapshot().state).toBe("authenticated");

      // Stale probe returns authenticated: false; must NOT drop fresh login or close freshSocket
      resolveProbeStatus(
        new Response(
          JSON.stringify({
            authenticated: false,
            passwordRequired: true,
            version: "0.5.0",
          }),
          { status: 200 }
        )
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(getWebAuthSnapshot().state).toBe("authenticated");
      expect(freshSocket.readyState).toBe(FakeWebSocket.OPEN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale checkWebAuthStatus from auth_revoked after a 401 and fresh login", async () => {
    setInitialHandshakeTimeoutForTests(0);
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    const sockets: FakeWebSocket[] = [];
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
    } as unknown as Window & typeof globalThis;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    let statusCall = 0;
    let resolveRevokedStatus!: (res: Response) => void;
    let resolveOldRpc!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        statusCall += 1;
        if (statusCall === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                authenticated: true,
                passwordRequired: true,
                version: "0.5.0",
              }),
              { status: 200 }
            )
          );
        }
        return new Promise<Response>((resolve) => {
          resolveRevokedStatus = resolve;
        });
      }
      if (url === "/api/invoke") {
        return new Promise<Response>((resolve) => {
          resolveOldRpc = resolve;
        });
      }
      if (url === "/api/auth/login") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              version: "0.5.0",
            }),
            { status: 200 }
          )
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await checkWebAuthStatus();
    expect(sockets.length).toBe(1);
    const oldWs = sockets[0];
    oldWs.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-old" }),
    });

    // Start an RPC on the old session, then receive auth_revoked (triggering delayed status check)
    const oldRpc = webInvoke("list_projects", {});
    oldWs.onmessage?.({
      data: JSON.stringify({ type: "auth_revoked", reason: "revoked" }),
    });
    await vi.waitFor(() => expect(statusCall).toBe(2));

    // Old RPC returns 401, moving UI to unauthenticated; user logs in and connects fresh socket
    resolveOldRpc(
      new Response(JSON.stringify({ ok: false, error: "未登录" }), { status: 401 })
    );
    await expect(oldRpc).rejects.toThrow();
    expect(getWebAuthSnapshot().state).toBe("unauthenticated");

    await loginWebHost("fresh-pw");
    expect(sockets.length).toBe(2);
    const freshWs = sockets[1];
    freshWs.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-new" }),
    });
    expect(getWebAuthSnapshot().state).toBe("authenticated");
    expect(freshWs.readyState).toBe(FakeWebSocket.OPEN);

    // Delayed status response from auth_revoked finally arrives with authenticated: false
    resolveRevokedStatus(
      new Response(
        JSON.stringify({
          authenticated: false,
          passwordRequired: true,
          version: "0.5.0",
        }),
        { status: 200 }
      )
    );
    await Promise.resolve();
    await Promise.resolve();

    // Must NOT drop fresh login or close freshWs
    expect(getWebAuthSnapshot().state).toBe("authenticated");
    expect(freshWs.readyState).toBe(FakeWebSocket.OPEN);
  });

  it("closes late open_terminal responses excluded by an in-flight resync or early terminal-closed", async () => {
    setInitialHandshakeTimeoutForTests(0);
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.OPEN;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const sockets: FakeWebSocket[] = [];
    globalThis.window = {
      location: { protocol: "http:", host: "127.0.0.1:14200" },
    } as unknown as Window & typeof globalThis;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const pendingOpenResolvers: Array<(res: Response) => void> = [];
    const closedInvokes: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              authenticated: true,
              passwordRequired: false,
              version: "0.5.0",
            }),
            { status: 200 }
          )
        );
      }
      if (url === "/api/invoke") {
        const parsed = JSON.parse(String(init?.body)) as {
          command: string;
          args: { terminalId?: string };
        };
        if (parsed.command === "open_terminal") {
          return new Promise<Response>((resolve) => {
            pendingOpenResolvers.push(resolve);
          });
        }
        if (parsed.command === "close_terminal") {
          closedInvokes.push(String(parsed.args.terminalId));
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, data: false }), {
              status: 200,
            })
          );
        }
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await checkWebAuthStatus();
    const ws = sockets[0];
    ws.onmessage?.({
      data: JSON.stringify({ type: "connected", clientId: "cid-1" }),
    });

    const closedEvents: Array<{ terminalId: string; exitCode: number | null }> = [];
    const unlisten = await webListenEvent(TAURI_EVENTS.TERMINAL_CLOSED, (ev) => {
      closedEvents.push(ev);
    });

    // Case 1: three open_terminal calls in flight around resyncSeq=1:
    // - term-exited reserved before resync (header 0) and excluded from activeTerminalIds -> closed
    // - term-alive reserved before resync (header 0) and present in activeTerminalIds -> alive
    // - term-opened-after reserved AFTER resync (header 1) -> must stay alive (no false close!)
    const openExited = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    const openAlive = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    const openAfterResync = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(pendingOpenResolvers.length).toBe(3));

    ws.onmessage?.({
      data: JSON.stringify({
        type: "resync",
        resyncSeq: 1,
        activeTerminalIds: ["term-alive"],
      }),
    });

    pendingOpenResolvers[0](
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-exited",
            folderId: "fld-1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200, headers: { "X-Marisa-Resync-Seq": "0" } }
      )
    );
    pendingOpenResolvers[1](
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-alive",
            folderId: "fld-1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200, headers: { "X-Marisa-Resync-Seq": "0" } }
      )
    );
    pendingOpenResolvers[2](
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-opened-after",
            folderId: "fld-1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200, headers: { "X-Marisa-Resync-Seq": "1" } }
      )
    );
    await Promise.all([openExited, openAlive, openAfterResync]);

    // term-exited must emit synthetic TERMINAL_CLOSED and reject writes without speculative close_terminal
    expect(closedEvents).toEqual([{ terminalId: "term-exited", exitCode: null }]);
    expect(closedInvokes).toEqual([]);
    await expect(
      webInvoke("write_terminal", { terminalId: "term-exited", data: "ls\n" })
    ).resolves.toBe(false);
    // term-alive and term-opened-after must BOTH stay active and writable
    await expect(
      webInvoke("write_terminal", { terminalId: "term-alive", data: "ok\n" })
    ).resolves.toBe(true);
    await expect(
      webInvoke("write_terminal", {
        terminalId: "term-opened-after",
        data: "fresh\n",
      })
    ).resolves.toBe(true);
    expect(ws.sent.length).toBe(2);

    // Case 2: normal terminal-closed arrives before HTTP open_terminal response resolves
    const openEarlyClosed = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(pendingOpenResolvers.length).toBe(4));
    ws.onmessage?.({
      data: JSON.stringify({
        type: "event",
        event: TAURI_EVENTS.TERMINAL_CLOSED,
        payload: { terminalId: "term-early-closed", exitCode: 0 },
      }),
    });
    pendingOpenResolvers[3](
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-early-closed",
            folderId: "fld-1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200, headers: { "X-Marisa-Resync-Seq": "1" } }
      )
    );
    await openEarlyClosed;
    await expect(
      webInvoke("write_terminal", {
        terminalId: "term-early-closed",
        data: "ls\n",
      })
    ).resolves.toBe(false);
    expect(
      closedEvents.filter((e) => e.terminalId === "term-early-closed")
    ).toEqual([{ terminalId: "term-early-closed", exitCode: 0 }]);

    // Case 3: HTTP response (X-Marisa-Resync-Seq: 2) arrives BEFORE delayed WS resyncSeq=2
    // frame (which was generated before reservation). Must stay alive until resyncSeq > 2.
    const openBeforeDelayedResync = webInvoke("open_terminal", {
      folderId: "fld-1",
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(pendingOpenResolvers.length).toBe(5));
    pendingOpenResolvers[4](
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            id: "term-seq2",
            folderId: "fld-1",
            locationType: "local",
            nodeHost: "local",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
          },
        }),
        { status: 200, headers: { "X-Marisa-Resync-Seq": "2" } }
      )
    );
    await openBeforeDelayedResync;

    ws.onmessage?.({
      data: JSON.stringify({
        type: "resync",
        resyncSeq: 2,
        activeTerminalIds: ["term-alive"],
      }),
    });
    expect(
      closedEvents.filter((e) => e.terminalId === "term-seq2")
    ).toEqual([]);
    await expect(
      webInvoke("write_terminal", { terminalId: "term-seq2", data: "still-ok\n" })
    ).resolves.toBe(true);

    // Strictly newer resyncSeq=3 excluding term-seq2 DOES close it
    ws.onmessage?.({
      data: JSON.stringify({
        type: "resync",
        resyncSeq: 3,
        activeTerminalIds: ["term-alive"],
      }),
    });
    expect(
      closedEvents.filter((e) => e.terminalId === "term-seq2")
    ).toEqual([{ terminalId: "term-seq2", exitCode: null }]);
    await expect(
      webInvoke("write_terminal", { terminalId: "term-seq2", data: "gone\n" })
    ).resolves.toBe(false);

    unlisten();
  });
});

describe("applyProjectSessionsSnapshot active session preservation", () => {
  const makeSession = (id: string): AgentSessionRecord => ({
    id,
    projectId: "proj-1",
    scope: "project",
    folderId: null,
    parentSessionId: null,
    linkedTaskId: null,
    title: id,
    status: "idle",
    approvalMode: "smart",
    model: null,
    thinkingLevel: null,
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });

  it("never clears activeSessionId or returns stale sessions when superseded by resync", () => {
    const guard = createInFlightEpochGuard();
    const tracker = createSessionStatusTracker();

    // Incremental fetch starts before session S exists
    const staleEpoch = guard.begin("proj-1", true);
    const staleSnap = beginSessionSnapshot(tracker);

    // Resync full refresh starts, adds session S, and user selects S
    const resyncEpoch = guard.begin("proj-1", true);
    const resyncSnap = beginSessionSnapshot(tracker);
    const sessionS = makeSession("sess-S");

    const resyncResult = applyProjectSessionsSnapshot({
      guard,
      tracker,
      projectId: "proj-1",
      sessionEpoch: resyncEpoch,
      startSeq: resyncSnap.startSeq,
      incoming: [sessionS],
      currentSessions: [],
      activeProjectId: "proj-1",
      activeSessionId: null,
    });
    guard.end("proj-1");
    endSessionSnapshot(tracker, resyncSnap.token);

    expect(resyncResult.applied).toBe(true);
    expect(resyncResult.sessions.map((s) => s.id)).toEqual(["sess-S"]);

    // User selects S, then delayed incremental snapshot (without S) resolves
    const staleResult = applyProjectSessionsSnapshot({
      guard,
      tracker,
      projectId: "proj-1",
      sessionEpoch: staleEpoch,
      startSeq: staleSnap.startSeq,
      incoming: [],
      currentSessions: resyncResult.sessions,
      activeProjectId: "proj-1",
      activeSessionId: "sess-S",
    });
    guard.end("proj-1");
    endSessionSnapshot(tracker, staleSnap.token);

    expect(staleResult.applied).toBe(false);
    expect(staleResult.clearActiveSession).toBe(false);
    expect(staleResult.sessions.map((s) => s.id)).toEqual(["sess-S"]);

    // Current snapshot confirming S was deleted clears activeSessionId
    const deleteEpoch = guard.begin("proj-1", true);
    const deleteSnap = beginSessionSnapshot(tracker);
    const deleteResult = applyProjectSessionsSnapshot({
      guard,
      tracker,
      projectId: "proj-1",
      sessionEpoch: deleteEpoch,
      startSeq: deleteSnap.startSeq,
      incoming: [],
      currentSessions: resyncResult.sessions,
      activeProjectId: "proj-1",
      activeSessionId: "sess-S",
    });
    guard.end("proj-1");
    endSessionSnapshot(tracker, deleteSnap.token);

    expect(deleteResult.applied).toBe(true);
    expect(deleteResult.clearActiveSession).toBe(true);
    expect(deleteResult.sessions).toEqual([]);
  });
});

describe("mockInvoke web host commands", () => {
  it("persists web host config and rejects invalid port in preview mock", async () => {
    setWebHostMeta(false);
    const initial = await invokeCmd("get_web_host_status", {});
    expect(initial.enabled).toBe(false);

    const started = await invokeCmd("save_web_host_config", {
      input: {
        enabled: true,
        listenAddr: "0.0.0.0",
        port: 15555,
        password: "demo",
      },
    });
    expect(started.running).toBe(true);
    expect(started.hasPassword).toBe(true);
    expect(started.urls).toContain("http://127.0.0.1:15555");

    const cleared = await invokeCmd("save_web_host_config", {
      input: {
        enabled: false,
        listenAddr: "127.0.0.1",
        port: 14200,
        password: "",
      },
    });
    expect(cleared.running).toBe(false);
    expect(cleared.hasPassword).toBe(false);

    await expect(
      invokeCmd("save_web_host_config", {
        input: { enabled: true, listenAddr: "127.0.0.1", port: 70000 },
      })
    ).rejects.toThrow();
  });
});

describe("browserCompat non-secure HTTP helpers", () => {
  it("generates RFC 4122 v4 UUIDs even when crypto.randomUUID is unavailable", () => {
    const origCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i += 1) arr[i] = (i * 17 + 3) & 0xff;
        return arr;
      },
    });
    try {
      const id = randomId();
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    } finally {
      vi.stubGlobal("crypto", origCrypto);
    }
  });

  it("falls back to document.execCommand copy when navigator.clipboard is unavailable", async () => {
    const removed: unknown[] = [];
    const execCommand = vi.fn(() => true);
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    globalThis.document = {
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn((el: unknown) => removed.push(el)),
      },
      createElement: vi.fn(() => fakeTextarea),
      execCommand,
    } as unknown as Document;
    vi.stubGlobal("navigator", {});
    try {
      await expect(copyText("http://192.168.1.20:14200")).resolves.toBe(true);
      expect(fakeTextarea.value).toBe("http://192.168.1.20:14200");
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(removed).toEqual([fakeTextarea]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
