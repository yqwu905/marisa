import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord, AppSettings, Project } from "@marisa/shared";
import { SettingsView } from "../../components/SettingsView";
import { invokeCmd } from "../tauri";
import {
  acquireNotificationModalBlock,
  evaluateNotificationNavigation,
  executeVerifiedNotificationNavigation,
  getNotificationModalBlockCount,
  isNewerNotificationClick,
  shouldRetryFailedNotificationClick,
  subscribeNotificationModalBlock,
} from "../notifications";
import {
  beginPendingInstantPatch,
  createSerializedSettingsUpdater,
  extractGeneralDraft,
  finishPendingInstantPatch,
  hasUnsavedGeneralDraft,
  mergeGeneralDraftOnSettingsChange,
  resolveInstantValue,
  type PendingInstantMap,
} from "../settingsDraft";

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
  notifyOnCompletion: false,
  webSearchProvider: null,
};

const sampleProject: Project = {
  id: "proj-1",
  name: "Marisa",
  description: "",
  defaultModel: null,
  defaultApprovalMode: "smart",
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
};

const makeSession = (
  id: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord => ({
  id,
  projectId: "proj-1",
  scope: "folder",
  folderId: "fld-1",
  parentSessionId: null,
  linkedTaskId: null,
  title: "主会话",
  model: null,
  thinkingLevel: null,
  approvalMode: "smart",
  status: "idle",
  nodeHost: "local",
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
  ...overrides,
});

describe("desktop notification settings and draft isolation", () => {
  it("defaults notification settings to enabled and persists updates in preview mock", async () => {
    const initial = await invokeCmd("get_settings", {});
    expect(initial.notifyOnApproval).toBe(true);
    expect(initial.notifyOnCompletion).toBe(true);
    expect(await invokeCmd("get_pending_notification_click", {})).toBeNull();
    expect(await invokeCmd("ack_notification_click", { id: 1 })).toBe(true);

    try {
      const updated = await invokeCmd("update_settings", {
        settings: {
          notifyOnApproval: false,
          notifyOnCompletion: false,
        },
      });
      expect(updated.notifyOnApproval).toBe(false);
      expect(updated.notifyOnCompletion).toBe(false);
    } finally {
      await invokeCmd("update_settings", {
        settings: {
          notifyOnApproval: initial.notifyOnApproval,
          notifyOnCompletion: initial.notifyOnCompletion,
        },
      });
    }
  });

  it("serializes rapid settings writes so slower earlier responses never overwrite newer toggles", async () => {
    let persisted: AppSettings = { ...sampleSettings, notifyOnApproval: true };
    const started: Partial<AppSettings>[] = [];
    const resolvers: Array<() => void> = [];

    const update = createSerializedSettingsUpdater(
      (patch) => {
        started.push(patch);
        return new Promise<AppSettings>((resolve) => {
          resolvers.push(() => {
            persisted = { ...persisted, ...patch };
            resolve({ ...persisted });
          });
        });
      },
      (updated) => {
        persisted = updated;
      }
    );

    const first = update({ notifyOnApproval: false });
    const second = update({ notifyOnApproval: true });

    // Second request must not even dispatch until the first resolves
    await Promise.resolve();
    expect(started).toEqual([{ notifyOnApproval: false }]);

    resolvers[0]();
    await first;
    await Promise.resolve();
    expect(started).toEqual([
      { notifyOnApproval: false },
      { notifyOnApproval: true },
    ]);

    resolvers[1]();
    await second;
    expect(persisted.notifyOnApproval).toBe(true);
  });

  it("continues processing queued settings updates after a failed write", async () => {
    let applied: AppSettings = { ...sampleSettings, notifyOnCompletion: false };
    let call = 0;
    const update = createSerializedSettingsUpdater(
      async (patch) => {
        call += 1;
        if (call === 1) {
          throw new Error("disk full");
        }
        return { ...applied, ...patch };
      },
      (next) => {
        applied = next;
      }
    );

    const failing = update({ notifyOnApproval: false });
    const succeeding = update({ notifyOnCompletion: true });

    await expect(failing).rejects.toThrow("disk full");
    await expect(succeeding).resolves.toMatchObject({ notifyOnCompletion: true });
    expect(applied.notifyOnApproval).toBe(true);
    expect(applied.notifyOnCompletion).toBe(true);
  });

  it("preserves unsaved general settings draft when toggling instant notification switches", () => {
    const initialDraft = extractGeneralDraft(sampleSettings);
    const editedDraft = {
      ...initialDraft,
      defaultApprovalMode: "ask" as const,
      defaultUpstreamProxyMode: "custom" as const,
      defaultUpstreamProxyUrl: "http://127.0.0.1:9999",
    };

    const afterToggle: AppSettings = {
      ...sampleSettings,
      notifyOnApproval: false,
      notifyOnCompletion: true,
    };
    const merged = mergeGeneralDraftOnSettingsChange(
      editedDraft,
      sampleSettings,
      afterToggle
    );
    expect(merged).toEqual(editedDraft);
    expect(hasUnsavedGeneralDraft(merged, afterToggle)).toBe(true);

    const afterGeneralSave: AppSettings = {
      ...afterToggle,
      defaultApprovalMode: "ask",
    };
    const mergedAfterSave = mergeGeneralDraftOnSettingsChange(
      merged,
      afterToggle,
      afterGeneralSave
    );
    expect(mergedAfterSave.defaultApprovalMode).toBe("ask");
    expect(mergedAfterSave.defaultUpstreamProxyUrl).toBe("http://127.0.0.1:9999");
  });

  it("applies optimistic instant switch state and rolls back cleanly on save failure", () => {
    let pending: PendingInstantMap = {};

    pending = beginPendingInstantPatch(pending, { notifyOnApproval: false }, 1);
    expect(
      resolveInstantValue(sampleSettings, pending, "notifyOnApproval", true)
    ).toBe(false);

    pending = finishPendingInstantPatch(pending, { notifyOnApproval: false }, 1);
    expect(
      resolveInstantValue(sampleSettings, pending, "notifyOnApproval", true)
    ).toBe(true);

    pending = beginPendingInstantPatch(pending, { notifyOnCompletion: true }, 2);
    pending = beginPendingInstantPatch(pending, { notifyOnCompletion: false }, 3);
    pending = finishPendingInstantPatch(pending, { notifyOnCompletion: true }, 2);
    expect(
      resolveInstantValue(sampleSettings, pending, "notifyOnCompletion", true)
    ).toBe(false);
    pending = finishPendingInstantPatch(pending, { notifyOnCompletion: false }, 3);
    expect(pending.notifyOnCompletion).toBeUndefined();
  });

  it("renders concise notification switches in general settings without explanatory text", () => {
    const html = renderToStaticMarkup(
      React.createElement(SettingsView, {
        activeTab: "general",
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
      })
    );

    expect(html).toContain("桌面通知");
    expect(html).toContain('aria-label="审批与确认"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="对话完成"');
    expect(html).toContain('aria-checked="false"');
  });
});

describe("desktop notification click navigation", () => {
  const rootSession = makeSession("sess-root");
  const subSession = makeSession("sess-sub", {
    scope: "subagent",
    parentSessionId: "sess-root",
  });

  it("tracks imperative dialog modal blocks cleanly with idempotent release", () => {
    const seen: number[] = [];
    const unsubscribe = subscribeNotificationModalBlock((n) => seen.push(n));
    expect(getNotificationModalBlockCount()).toBe(0);

    const releaseA = acquireNotificationModalBlock();
    const releaseB = acquireNotificationModalBlock();
    expect(getNotificationModalBlockCount()).toBe(2);

    releaseA();
    releaseA();
    expect(getNotificationModalBlockCount()).toBe(1);

    releaseB();
    expect(getNotificationModalBlockCount()).toBe(0);
    unsubscribe();
    expect(seen).toEqual([0, 1, 2, 1, 0]);
  });

  it("defers clicks during cold-start loading or while modals overlay chat", () => {
    expect(
      evaluateNotificationNavigation(
        { id: 1, projectId: "proj-1", sessionId: "sess-root" },
        {
          loading: true,
          modalBlocking: false,
          projects: [],
          activeProjectId: null,
          projectDataLoading: true,
          sessions: [],
          sessionsByProject: {},
        }
      )
    ).toEqual({ kind: "defer" });

    expect(
      evaluateNotificationNavigation(
        { id: 2, projectId: "proj-1", sessionId: "sess-root" },
        {
          loading: false,
          modalBlocking: true,
          projects: [sampleProject],
          activeProjectId: "proj-1",
          projectDataLoading: false,
          sessions: [rootSession],
          sessionsByProject: { "proj-1": [rootSession] },
        }
      )
    ).toEqual({ kind: "defer" });
  });

  it("deduplicates click IDs across event stream and pending click pickup", () => {
    expect(
      isNewerNotificationClick(
        { id: 5, projectId: "proj-1", sessionId: "sess-root" },
        5,
        null
      )
    ).toBe(false);
    expect(
      isNewerNotificationClick(
        { id: 4, projectId: "proj-1", sessionId: "sess-root" },
        null,
        { id: 5, projectId: "proj-1", sessionId: "sess-root" }
      )
    ).toBe(false);
    expect(
      isNewerNotificationClick(
        { id: 6, projectId: "proj-1", sessionId: "sess-root" },
        5,
        null
      )
    ).toBe(true);
  });

  it("defers navigation if a modal opens while async session verification is in flight", async () => {
    const otherProject: Project = { ...sampleProject, id: "proj-2", name: "Other" };
    const otherSession = makeSession("sess-other", { projectId: "proj-2" });
    const decision = evaluateNotificationNavigation(
      { id: 20, projectId: "proj-2", sessionId: "sess-other" },
      {
        loading: false,
        modalBlocking: false,
        projects: [sampleProject, otherProject],
        activeProjectId: "proj-1",
        projectDataLoading: false,
        sessions: [rootSession],
        sessionsByProject: { "proj-1": [rootSession] },
      }
    );
    expect(decision.kind).toBe("navigate");
    if (decision.kind !== "navigate") return;

    let modalOpen = false;
    let resolveSessions!: (rows: AgentSessionRecord[]) => void;
    const selectProjectSession = vi.fn();
    const openChatTab = vi.fn();

    const run = executeVerifiedNotificationNavigation(decision, {
      fetchProjectSessions: () =>
        new Promise<AgentSessionRecord[]>((resolve) => {
          resolveSessions = resolve;
        }),
      selectProjectSession,
      openChatTab,
      isCurrentRequest: () => true,
      isModalBlocking: () => modalOpen || getNotificationModalBlockCount() > 0,
    });

    // User opens a modal while list_sessions is still pending (including imperative <dialog>
    // before React re-renders its subscribed state)
    const releaseDialogBlock = acquireNotificationModalBlock();
    resolveSessions([otherSession]);
    await expect(run).resolves.toBe("deferred");
    expect(selectProjectSession).not.toHaveBeenCalled();
    expect(openChatTab).not.toHaveBeenCalled();

    // After closing the modal, retrying succeeds and navigates
    releaseDialogBlock();
    await expect(
      executeVerifiedNotificationNavigation(decision, {
        fetchProjectSessions: async () => [otherSession],
        selectProjectSession,
        openChatTab,
        isCurrentRequest: () => true,
        isModalBlocking: () => modalOpen || getNotificationModalBlockCount() > 0,
      })
    ).resolves.toBe("navigated");
    expect(selectProjectSession).toHaveBeenCalledWith("proj-2", "sess-other");
    expect(openChatTab).toHaveBeenCalledTimes(1);
  });

  it("verifies with server when prefetch failed or cache is stale, and drops truly deleted sessions", async () => {
    const otherProject: Project = { ...sampleProject, id: "proj-2", name: "Other" };
    const otherSession = makeSession("sess-other", { projectId: "proj-2" });

    const decisionUncached = evaluateNotificationNavigation(
      { id: 10, projectId: "proj-2", sessionId: "sess-other" },
      {
        loading: false,
        modalBlocking: false,
        projects: [sampleProject, otherProject],
        activeProjectId: "proj-1",
        projectDataLoading: false,
        sessions: [rootSession],
        sessionsByProject: { "proj-1": [rootSession] },
      }
    );
    expect(decisionUncached).toEqual({
      kind: "navigate",
      projectId: "proj-2",
      sessionId: "sess-other",
      verifyWithServer: true,
    });

    const selectProjectSession = vi.fn();
    const openChatTab = vi.fn();

    if (decisionUncached.kind === "navigate") {
      await expect(
        executeVerifiedNotificationNavigation(decisionUncached, {
          fetchProjectSessions: async () => [otherSession],
          selectProjectSession,
          openChatTab,
          isCurrentRequest: () => true,
          isModalBlocking: () => false,
        })
      ).resolves.toBe("navigated");
      expect(selectProjectSession).toHaveBeenCalledWith("proj-2", "sess-other");
      expect(openChatTab).toHaveBeenCalledTimes(1);
    }

    const decisionDeleted = evaluateNotificationNavigation(
      { id: 11, projectId: "proj-1", sessionId: "sess-gone" },
      {
        loading: false,
        modalBlocking: false,
        projects: [sampleProject],
        activeProjectId: "proj-1",
        projectDataLoading: false,
        sessions: [],
        sessionsByProject: { "proj-1": [] },
      }
    );
    expect(decisionDeleted.kind).toBe("navigate");
    if (decisionDeleted.kind === "navigate") {
      const select2 = vi.fn();
      const open2 = vi.fn();
      await expect(
        executeVerifiedNotificationNavigation(decisionDeleted, {
          fetchProjectSessions: async () => [rootSession],
          selectProjectSession: select2,
          openChatTab: open2,
          isCurrentRequest: () => true,
          isModalBlocking: () => false,
        })
      ).resolves.toBe("ignored");
      expect(select2).not.toHaveBeenCalled();
      expect(open2).not.toHaveBeenCalled();
    }

    // Transient list_sessions failure preserves the pending click without acking,
    // then succeeds once session loading recovers.
    if (decisionUncached.kind === "navigate") {
      const select3 = vi.fn();
      const open3 = vi.fn();
      await expect(
        executeVerifiedNotificationNavigation(decisionUncached, {
          fetchProjectSessions: async () => {
            throw new Error("temporary ipc error");
          },
          selectProjectSession: select3,
          openChatTab: open3,
          isCurrentRequest: () => true,
          isModalBlocking: () => false,
        })
      ).resolves.toBe("failed");
      expect(select3).not.toHaveBeenCalled();
      expect(open3).not.toHaveBeenCalled();

      await expect(
        executeVerifiedNotificationNavigation(decisionUncached, {
          fetchProjectSessions: async () => [otherSession],
          selectProjectSession: select3,
          openChatTab: open3,
          isCurrentRequest: () => true,
          isModalBlocking: () => false,
        })
      ).resolves.toBe("navigated");
      expect(select3).toHaveBeenCalledWith("proj-2", "sess-other");
      expect(open3).toHaveBeenCalledTimes(1);
    }

    expect(
      evaluateNotificationNavigation(
        { id: 12, projectId: "proj-1", sessionId: "sess-sub" },
        {
          loading: false,
          modalBlocking: false,
          projects: [sampleProject],
          activeProjectId: "proj-1",
          projectDataLoading: false,
          sessions: [rootSession, subSession],
          sessionsByProject: { "proj-1": [rootSession, subSession] },
        }
      )
    ).toEqual({ kind: "ignore" });
  });

  it("retries failed verification immediately if session data refreshed mid-flight, and supersedes older clicks when a newer ignored click arrives", async () => {
    expect(shouldRetryFailedNotificationClick(3, 3)).toBe(false);
    expect(shouldRetryFailedNotificationClick(3, 4)).toBe(true);

    const otherProject: Project = { ...sampleProject, id: "proj-2", name: "Other" };
    const otherSession = makeSession("sess-other", { projectId: "proj-2" });
    const decisionA = evaluateNotificationNavigation(
      { id: 30, projectId: "proj-2", sessionId: "sess-other" },
      {
        loading: false,
        modalBlocking: false,
        projects: [sampleProject, otherProject],
        activeProjectId: "proj-1",
        projectDataLoading: false,
        sessions: [rootSession],
        sessionsByProject: { "proj-1": [rootSession] },
      }
    );
    expect(decisionA.kind).toBe("navigate");
    if (decisionA.kind !== "navigate") return;

    let currentSeq = 1;
    const seqForA = currentSeq;
    let resolveA!: (rows: AgentSessionRecord[]) => void;
    const selectA = vi.fn();
    const openA = vi.fn();

    const runA = executeVerifiedNotificationNavigation(decisionA, {
      fetchProjectSessions: () =>
        new Promise<AgentSessionRecord[]>((resolve) => {
          resolveA = resolve;
        }),
      selectProjectSession: selectA,
      openChatTab: openA,
      isCurrentRequest: () => currentSeq === seqForA,
      isModalBlocking: () => false,
    });

    // Newer click B arrives for a deleted project -> ignored, advancing sequence
    const decisionB = evaluateNotificationNavigation(
      { id: 31, projectId: "proj-deleted", sessionId: "sess-x" },
      {
        loading: false,
        modalBlocking: false,
        projects: [sampleProject, otherProject],
        activeProjectId: "proj-1",
        projectDataLoading: false,
        sessions: [rootSession],
        sessionsByProject: { "proj-1": [rootSession] },
      }
    );
    expect(decisionB).toEqual({ kind: "ignore" });
    currentSeq += 1;

    // A resolves afterwards and must be treated as superseded without navigating
    resolveA([otherSession]);
    await expect(runA).resolves.toBe("superseded");
    expect(selectA).not.toHaveBeenCalled();
    expect(openA).not.toHaveBeenCalled();
  });
});
