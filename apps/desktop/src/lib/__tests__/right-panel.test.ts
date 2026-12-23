import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RightPanelTriggerBar } from "../../components/RightPanelTriggerBar";
import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, FileEntry, ProjectFolder } from "@marisa/shared";
import {
  clearDraftIfUnchanged,
  deriveSideChatTitle,
  folderCacheKey,
  isSideChatDetachedError,
  isSideChatSession,
  isStandardSession,
  makeDiffPopoutId,
  makeFilePopoutId,
  mergeRestoredDraft,
  nextTerminalLabel,
  parseBtwCommand,
  readStoredRightPanelState,
  resolveNotificationSessionTarget,
  resolveTargetFolder,
  RIGHT_PANEL_STORAGE_KEYS,
  shouldShowRightPanel,
  toggleRightPanelState,
  transferDraft,
  writeStoredRightPanelState,
  type TerminalInstance,
} from "../rightPanel";
import { parseUnifiedDiff } from "../../components/UnifiedDiffBlock";
import { entryMatchesFileTreeFilter } from "../../components/FileTreePanel";
import { sideChatDraftKey } from "../../components/SideChatPanel";
import {
  beginSessionSnapshot,
  createSessionStatusTracker,
  endSessionSnapshot,
  pruneSessionList,
  reconcileSessionSnapshot,
  recordSessionsDeleted,
  recordSessionStatusEvent,
  resolveDeletedSessionIds,
} from "../../state/storeReconcile";

function folder(id: string, alias: string): ProjectFolder {
  return {
    id,
    projectId: "proj-1",
    alias,
    locationType: "local",
    sshServerId: null,
    path: `/workspace/${alias}`,
    description: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function session(overrides: Partial<AgentSessionRecord>): AgentSessionRecord {
  return {
    id: "sess-1",
    projectId: "proj-1",
    scope: "folder",
    folderId: "f1",
    parentSessionId: null,
    linkedTaskId: null,
    sessionKind: "standard",
    title: "Session",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("rightPanel helpers", () => {
  it("parses /btw slash commands cleanly", () => {
    expect(parseBtwCommand("/btw 为什么改成只读？")).toEqual({
      isBtw: true,
      prompt: "为什么改成只读？",
    });
    expect(parseBtwCommand("  /BTW   line1\nline2  ")).toEqual({
      isBtw: true,
      prompt: "line1\nline2",
    });
    expect(parseBtwCommand("/btw")).toEqual({ isBtw: true, prompt: "" });
    expect(parseBtwCommand("/btwx hello")).toEqual({
      isBtw: false,
      prompt: "",
    });
    expect(parseBtwCommand("请解释 /btw")).toEqual({
      isBtw: false,
      prompt: "",
    });
  });

  it("derives concise 32-char Side Chat titles matching Rust auto-title", () => {
    expect(deriveSideChatTitle("  检查   SSH 重连逻辑  ")).toBe(
      "检查 SSH 重连逻辑"
    );
    expect(deriveSideChatTitle("")).toBe("Side Chat");
    const exact32 = "a".repeat(32);
    expect(deriveSideChatTitle(exact32)).toBe(exact32);
    const over32 = "这是一个非常长的问题用来验证标题截断逻辑是否正常运作并且超过三十二个字符";
    const derived = deriveSideChatTitle(over32);
    expect(derived.endsWith("…")).toBe(true);
    expect(Array.from(derived).length).toBe(33);
  });

  it("resolves target folder with manual override, session binding, and fallback", () => {
    const f1 = folder("f1", "web");
    const f2 = folder("f2", "api");
    expect(resolveTargetFolder([], null, null)).toBeNull();
    expect(resolveTargetFolder([f1, f2], { folderId: "f2" }, null)?.id).toBe(
      "f2"
    );
    expect(resolveTargetFolder([f1, f2], { folderId: "f2" }, "f1")?.id).toBe(
      "f1"
    );
    expect(
      resolveTargetFolder([f1, f2], { folderId: "f2" }, "missing")?.id
    ).toBe("f2");
    expect(resolveTargetFolder([f1, f2], { folderId: null }, null)?.id).toBe(
      "f1"
    );
    expect(folderCacheKey(f1)).not.toBe(folderCacheKey(f2));
  });

  it("controls visibility across center tabs and T3-style toggle clicks", () => {
    expect(shouldShowRightPanel(true, true, "chat")).toBe(true);
    expect(
      shouldShowRightPanel(true, true, makeFilePopoutId("f1", "src/App.tsx"))
    ).toBe(true);
    expect(shouldShowRightPanel(true, true, makeDiffPopoutId("f1"))).toBe(true);
    expect(shouldShowRightPanel(true, true, "tasks")).toBe(false);
    expect(shouldShowRightPanel(true, true, "settings")).toBe(false);
    expect(shouldShowRightPanel(true, true, "token-stats")).toBe(false);
    expect(shouldShowRightPanel(true, false, "chat")).toBe(false);
    expect(shouldShowRightPanel(false, true, "chat")).toBe(false);

    expect(
      toggleRightPanelState({ open: true, panel: "diff" }, "diff", "chat")
    ).toEqual({ open: false, panel: "diff", switchToChat: false });

    expect(
      toggleRightPanelState({ open: true, panel: "diff" }, "sidechat", "chat")
    ).toEqual({ open: true, panel: "sidechat", switchToChat: false });

    expect(
      toggleRightPanelState({ open: true, panel: "diff" }, "diff", "settings")
    ).toEqual({ open: true, panel: "diff", switchToChat: true });
  });

  it("classifies standard, subagent, and side_chat sessions", () => {
    const base = {
      scope: "folder",
      sessionKind: undefined,
    } as Pick<AgentSessionRecord, "scope" | "sessionKind">;
    expect(isStandardSession(base)).toBe(true);
    expect(isSideChatSession(base)).toBe(false);

    const side = {
      scope: "folder",
      sessionKind: "side_chat",
    } as Pick<AgentSessionRecord, "scope" | "sessionKind">;
    expect(isStandardSession(side)).toBe(false);
    expect(isSideChatSession(side)).toBe(true);

    const sub = {
      scope: "subagent",
      sessionKind: "standard",
    } as Pick<AgentSessionRecord, "scope" | "sessionKind">;
    expect(isStandardSession(sub)).toBe(false);
    expect(isSideChatSession(sub)).toBe(false);
  });

  it("routes notification clicks for a Side Chat to its parent session and Side Chat tab", () => {
    const main = session({ id: "main-1", sessionKind: "standard", parentSessionId: null });
    const sc = session({ id: "sc-1", sessionKind: "side_chat", parentSessionId: "main-1" });
    expect(resolveNotificationSessionTarget([main, sc], "sc-1")).toEqual({
      mainSessionId: "main-1",
      sideChatId: "sc-1",
    });
    expect(resolveNotificationSessionTarget([main, sc], "main-1")).toEqual({
      mainSessionId: "main-1",
      sideChatId: null,
    });
  });

  it("preserves promoted sessionKind and parentSessionId against stale snapshots", () => {
    const tracker = createSessionStatusTracker();
    const staleSideChat = session({
      id: "sc-1",
      sessionKind: "side_chat",
      parentSessionId: "main-1",
      title: "Side Chat",
    });
    const promoted = session({
      id: "sc-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Promoted",
    });

    const lease = beginSessionSnapshot(tracker);
    // Promotion commits after snapshot started
    recordSessionStatusEvent(tracker, promoted.id, true);
    const merged = reconcileSessionSnapshot(
      tracker,
      [promoted],
      [staleSideChat],
      "proj-1",
      lease.startSeq
    );
    endSessionSnapshot(tracker, lease.token);

    expect(merged).toHaveLength(1);
    expect(merged[0].sessionKind).toBe("standard");
    expect(merged[0].parentSessionId).toBeNull();
    expect(merged[0].title).toBe("Promoted");
  });

  it("keeps a promoted Side Chat visible even when its former parent is deleted during a stale refresh", () => {
    const tracker = createSessionStatusTracker();
    const staleParent = session({
      id: "main-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Main",
    });
    const staleSideChat = session({
      id: "sc-1",
      sessionKind: "side_chat",
      parentSessionId: "main-1",
      title: "Side Chat",
    });
    const promoted = session({
      id: "sc-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Promoted",
    });

    const lease = beginSessionSnapshot(tracker);
    // 1. Promote Side Chat while snapshot is in flight
    recordSessionStatusEvent(tracker, promoted.id, true);
    // 2. Delete former parent while snapshot is still in flight
    recordSessionsDeleted(tracker, ["main-1"]);
    // 3. Stale snapshot (containing old parent link) finishes
    const merged = reconcileSessionSnapshot(
      tracker,
      [promoted],
      [staleParent, staleSideChat],
      "proj-1",
      lease.startSeq
    );
    endSessionSnapshot(tracker, lease.token);

    expect(merged.map((s) => s.id)).toEqual(["sc-1"]);
    expect(merged[0].sessionKind).toBe("standard");
    expect(merged[0].parentSessionId).toBeNull();
  });

  it("keeps a promoted Side Chat visible even when prev cache still holds the deleted former parent link", () => {
    const tracker = createSessionStatusTracker();
    const staleCachedSideChat = session({
      id: "sc-1",
      sessionKind: "side_chat",
      parentSessionId: "main-1",
      title: "Side Chat",
    });
    const freshPromoted = session({
      id: "sc-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Promoted Elsewhere",
    });

    // Former parent was deleted locally; cache still has stale side_chat link
    recordSessionsDeleted(tracker, ["main-1"]);
    const lease = beginSessionSnapshot(tracker);
    // Fresh snapshot from backend already reflects promotion (parentSessionId: null)
    const merged = reconcileSessionSnapshot(
      tracker,
      [staleCachedSideChat],
      [freshPromoted],
      "proj-1",
      lease.startSeq
    );
    endSessionSnapshot(tracker, lease.token);

    expect(merged.map((s) => s.id)).toEqual(["sc-1"]);
    expect(merged[0].sessionKind).toBe("standard");
    expect(merged[0].parentSessionId).toBeNull();
  });

  it("does not tombstone a concurrently promoted Side Chat when deleting its former parent using exact backend IDs", () => {
    const tracker = createSessionStatusTracker();
    const cachedParent = session({
      id: "main-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Main",
    });
    const staleCachedSideChat = session({
      id: "sc-1",
      sessionKind: "side_chat",
      parentSessionId: "main-1",
      title: "Side Chat",
    });
    const freshPromoted = session({
      id: "sc-1",
      sessionKind: "standard",
      parentSessionId: null,
      title: "Promoted Elsewhere",
    });

    // Backend atomic delete_session only deleted main-1 (sc-1 survived promotion).
    const deletedIds = resolveDeletedSessionIds(
      ["main-1"],
      {
        sessions: [cachedParent, staleCachedSideChat],
        sessionsByProject: { "proj-1": [cachedParent, staleCachedSideChat] },
        subagentsByParent: {},
      },
      true
    );
    expect(Array.from(deletedIds)).toEqual(["main-1"]);
    recordSessionsDeleted(tracker, deletedIds);
    const afterPrune = pruneSessionList(
      [cachedParent, staleCachedSideChat],
      deletedIds,
      true
    );
    expect(afterPrune.map((s) => s.id)).toEqual(["sc-1"]);

    // Subsequent fresh snapshot reflects the promoted chat and must stay visible.
    const lease = beginSessionSnapshot(tracker);
    const merged = reconcileSessionSnapshot(
      tracker,
      afterPrune,
      [freshPromoted],
      "proj-1",
      lease.startSeq
    );
    endSessionSnapshot(tracker, lease.token);
    expect(merged.map((s) => s.id)).toEqual(["sc-1"]);
    expect(merged[0].sessionKind).toBe("standard");
    expect(merged[0].parentSessionId).toBeNull();
  });

  it("handles prototype-named directories safely in file tree filtering", () => {
    const map = new Map<string, FileEntry[]>();
    const ctorDir: FileEntry = {
      name: "constructor",
      path: "constructor",
      isDir: true,
      sizeBytes: 0,
      modifiedAt: null,
    };
    const protoDir: FileEntry = {
      name: "__proto__",
      path: "__proto__",
      isDir: true,
      sizeBytes: 0,
      modifiedAt: null,
    };
    const toStringFile: FileEntry = {
      name: "toString.ts",
      path: "constructor/toString.ts",
      isDir: false,
      sizeBytes: 12,
      modifiedAt: null,
    };
    map.set("", [ctorDir, protoDir]);
    map.set("constructor", [toStringFile]);

    expect(entryMatchesFileTreeFilter(ctorDir, map, "tostring")).toBe(true);
    expect(entryMatchesFileTreeFilter(protoDir, map, "tostring")).toBe(false);
  });

  it("isolates Side Chat draft keys across threads and main sessions", () => {
    expect(sideChatDraftKey(null, null)).toBe("");
    expect(sideChatDraftKey("main-1", null)).toBe("new:main-1");
    expect(sideChatDraftKey("main-2", null)).toBe("new:main-2");
    expect(sideChatDraftKey("main-1", "sc-1")).not.toBe(
      sideChatDraftKey("main-1", "sc-2")
    );
    expect(sideChatDraftKey("main-1", "sc-1")).not.toBe(
      sideChatDraftKey("main-2", "sc-1")
    );
  });

  it("restores failed drafts without overwriting newer typed text", () => {
    expect(mergeRestoredDraft(undefined, "first prompt")).toBe("first prompt");
    expect(mergeRestoredDraft("   ", "first prompt")).toBe("first prompt");
    expect(mergeRestoredDraft("first prompt", "first prompt")).toBe(
      "first prompt"
    );
    expect(mergeRestoredDraft("newer draft", "first prompt")).toBe(
      "first prompt\nnewer draft"
    );

    const drafts = new Map<string, string>([
      ["new:main-1", "original"],
      ["side:main-1:sc-1", "edited while creating"],
    ]);
    const clearedOriginal = clearDraftIfUnchanged(
      drafts,
      "new:main-1",
      "original"
    );
    expect(clearedOriginal.has("new:main-1")).toBe(false);
    const preservedEdited = clearDraftIfUnchanged(
      drafts,
      "side:main-1:sc-1",
      "original"
    );
    expect(preservedEdited.get("side:main-1:sc-1")).toBe("edited while creating");

    // Text typed under pre-creation key transfers cleanly to the newly created Side Chat key
    const midCreate = new Map<string, string>([["new:main-1", "typed during create"]]);
    const transferred = transferDraft(midCreate, "new:main-1", "side:main-1:sc-1");
    expect(transferred.has("new:main-1")).toBe(false);
    expect(transferred.get("side:main-1:sc-1")).toBe("typed during create");
    expect(
      mergeRestoredDraft(transferred.get("side:main-1:sc-1"), "failed first prompt")
    ).toBe("failed first prompt\ntyped during create");

    // Pre-admission detachment restores to preCreateKey and adopts into any surviving chat
    // revealed by refresh without clobbering that chat's own draft.
    const detachedStage = new Map<string, string>([
      ["side:main-1:sc-1", "typed during create"],
      ["side:main-1:sc-2", "existing surviving draft"],
    ]);
    const movedToPreCreate = transferDraft(
      detachedStage,
      "side:main-1:sc-1",
      "new:main-1"
    );
    movedToPreCreate.set(
      "new:main-1",
      mergeRestoredDraft(movedToPreCreate.get("new:main-1"), "failed first prompt")
    );
    const adoptedBySurviving = transferDraft(
      movedToPreCreate,
      "new:main-1",
      "side:main-1:sc-2"
    );
    expect(adoptedBySurviving.has("new:main-1")).toBe(false);
    expect(adoptedBySurviving.get("side:main-1:sc-2")).toBe(
      "failed first prompt\ntyped during create\nexisting surviving draft"
    );

    // Detached/promoted errors are recognized so drafts return to a visible composer
    expect(
      isSideChatDetachedError(new Error("Session role changed; reload before sending"))
    ).toBe(true);
    expect(isSideChatDetachedError(new Error("Expected a Side Chat"))).toBe(true);
    expect(isSideChatDetachedError(new Error("sessions record not found"))).toBe(true);
    expect(isSideChatDetachedError(new Error("upstream 502 bad gateway"))).toBe(false);
  });

  it("assigns monotonic reusable terminal labels per folder", () => {
    const f1 = folder("f1", "web");
    const f2 = folder("f2", "gpu");
    const list: TerminalInstance[] = [
      { id: "t1", folder: f1, label: "web #1" },
      { id: "t2", folder: f1, label: "web #2" },
      { id: "t3", folder: f2, label: "gpu #1" },
    ];
    expect(nextTerminalLabel(list, f1)).toBe("web #3");
    expect(nextTerminalLabel(list, f2)).toBe("gpu #2");
    expect(nextTerminalLabel([list[1]], f1)).toBe("web #1");
  });

  it("keeps Git, memory, schedules, artifacts and agents accessible without active runs", () => {
    const render = (memoryCount: number | undefined) => renderToStaticMarkup(
      createElement(RightPanelTriggerBar, {
        open: true,
        activePanel: "artifacts",
        taskCount: 0,
        terminalCount: 0,
        gitDirtyCount: 0,
        sideChatCount: 0,
        sideChatRunning: false,
        memoryCount,
        onSelectPanel: () => {},
      })
    );
    expect(render(undefined)).not.toContain('aria-label="记忆"');
    const html = render(0);
    for (const title of ["文件目录", "Git", "记忆", "定时任务", "产物", "子 Agent"]) {
      expect(html).toContain(`aria-label="${title}"`);
    }
    expect(html).toContain('aria-label="产物" aria-pressed="true"');
    expect(html).not.toContain("工作台");
  });

  it("persists and restores right panel state safely", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    expect(readStoredRightPanelState(storage)).toEqual({
      open: true,
      panel: "tasks",
    });

    writeStoredRightPanelState({ open: false, panel: "sidechat" }, storage);
    expect(map.get(RIGHT_PANEL_STORAGE_KEYS.open)).toBe("false");
    expect(map.get(RIGHT_PANEL_STORAGE_KEYS.active)).toBe("sidechat");
    expect(readStoredRightPanelState(storage)).toEqual({
      open: false,
      panel: "sidechat",
    });

    for (const panel of ["schedules", "artifacts"] as const) {
      writeStoredRightPanelState({ open: true, panel }, storage);
      expect(readStoredRightPanelState(storage)).toEqual({ open: true, panel });
    }
    map.set(RIGHT_PANEL_STORAGE_KEYS.open, "false");
    map.set(RIGHT_PANEL_STORAGE_KEYS.active, "invalid-panel");
    expect(readStoredRightPanelState(storage)).toEqual({
      open: false,
      panel: "tasks",
    });
  });

  it("parses combined staged/unstaged diffs, +++/--- edits, and @@@ conflict hunks accurately", () => {
    const combined = [
      "diff --git a/foo.ts b/foo.ts",
      "index 111..222 100644",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,2 @@",
      "---old-marker",
      "+++new-marker",
      " export { a };",
      "diff --git a/foo.ts b/foo.ts",
      "index 222..333 100644",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,3 @@",
      " +++new-marker",
      "+const b = 3;",
      " export { a };",
    ].join("\n");
    const parsed = parseUnifiedDiff(combined);
    const delMarker = parsed.find((l) => l.text === "---old-marker");
    const addMarker = parsed.find((l) => l.text === "+++new-marker");
    expect(delMarker).toEqual({
      kind: "del",
      oldLine: 1,
      newLine: null,
      text: "---old-marker",
    });
    expect(addMarker).toEqual({
      kind: "add",
      oldLine: null,
      newLine: 1,
      text: "+++new-marker",
    });
    const secondAdd = parsed.find((l) => l.text === "+const b = 3;");
    expect(secondAdd?.kind).toBe("add");
    expect(secondAdd?.newLine).toBe(2);

    const conflict = [
      "diff --cc conflict.txt",
      "index 111,222..000",
      "--- a/conflict.txt",
      "+++ b/conflict.txt",
      "@@@ -1,2 -1,2 +1,5 @@@",
      "  common",
      "++<<<<<<< HEAD",
      " +ours",
      "++=======",
      "+ theirs",
      "++>>>>>>> branch",
    ].join("\n");
    const parsedConflict = parseUnifiedDiff(conflict);
    expect(parsedConflict.some((l) => l.kind === "hunk" && l.text.startsWith("@@@"))).toBe(true);
    expect(parsedConflict.filter((l) => l.kind === "add")).toHaveLength(5);
    expect(parsedConflict.find((l) => l.text === "  common")?.kind).toBe("context");
  });
});
