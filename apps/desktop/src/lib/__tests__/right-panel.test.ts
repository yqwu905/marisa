import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, ProjectFolder } from "@marisa/shared";
import {
  deriveSideChatTitle,
  isSideChatSession,
  isStandardSession,
  makeDiffPopoutId,
  makeFilePopoutId,
  nextTerminalLabel,
  parseBtwCommand,
  readStoredRightPanelState,
  resolveTargetFolder,
  RIGHT_PANEL_STORAGE_KEYS,
  shouldShowRightPanel,
  toggleRightPanelState,
  writeStoredRightPanelState,
  type TerminalInstance,
} from "../rightPanel";
import { parseUnifiedDiff } from "../../components/UnifiedDiffBlock";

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

  it("derives concise Side Chat titles", () => {
    expect(deriveSideChatTitle("  检查   SSH 重连逻辑  ")).toBe(
      "检查 SSH 重连逻辑"
    );
    expect(deriveSideChatTitle("")).toBe("Side Chat");
    const long = "这是一个非常长的问题用来验证标题截断逻辑是否正常运作不会撑破侧栏标签";
    const derived = deriveSideChatTitle(long);
    expect(derived.endsWith("…")).toBe(true);
    expect(Array.from(derived).length).toBe(29);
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

    // Clicking active icon collapses
    expect(
      toggleRightPanelState({ open: true, panel: "diff" }, "diff", "chat")
    ).toEqual({ open: false, panel: "diff", switchToChat: false });

    // Clicking another icon switches directly
    expect(
      toggleRightPanelState({ open: true, panel: "diff" }, "sidechat", "chat")
    ).toEqual({ open: true, panel: "sidechat", switchToChat: false });

    // Clicking while on blocked tab returns to chat and opens target panel
    expect(
      toggleRightPanelState(
        { open: true, panel: "diff" },
        "diff",
        "settings"
      )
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

    map.set(RIGHT_PANEL_STORAGE_KEYS.active, "invalid-panel");
    expect(readStoredRightPanelState(storage)).toEqual({
      open: false,
      panel: "tasks",
    });
  });

  it("parses combined staged and unstaged unified diffs accurately", () => {
    const combined = [
      "diff --git a/foo.ts b/foo.ts",
      "index 111..222 100644",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1;",
      "+const a = 2;",
      " export { a };",
      "diff --git a/foo.ts b/foo.ts",
      "index 222..333 100644",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,3 @@",
      " const a = 2;",
      "+const b = 3;",
      " export { a };",
    ].join("\n");
    const parsed = parseUnifiedDiff(combined);
    const kinds = parsed.map((l) => l.kind);
    expect(kinds.filter((k) => k === "hunk")).toHaveLength(2);
    expect(kinds.filter((k) => k === "meta")).toHaveLength(8);
    const secondAdd = parsed.find((l) => l.text === "+const b = 3;");
    expect(secondAdd?.kind).toBe("add");
    expect(secondAdd?.newLine).toBe(2);
  });
});
