import { TaskMentions, TaskText, taskOptions } from "../../components/TaskMentions";
import { ExperimentContext } from "../experiments";
import { parseTaskText, taskLink, updateTaskText } from "../taskText";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AgentSessionRecord,
  ProjectExperiment,
  ProjectFolder,
  ProjectTask,
  PromptReference,
  SkillCatalogItem,
  SshServer,
  WorkspacePathCandidate,
} from "@marisa/shared";
import {
  applyMentionSelection,
  applySlashSelection,
  buildMentionOptions,
  buildSlashOptions,
  detectComposerTrigger,
  MAX_PROMPT_REFERENCES,
  isComposerDraftEmpty,
  createEmptyComposerDraft,
  mergeRestoredComposerDraft,
  parseCompactCommand,
  parseUserMessageDecorations,
  reconcileTrackedReferences,
  reconcileTrackedSkill,
  removeTrackedReference,
  removeTrackedSkill,
  stripMessageDecorationsForTitle,
  transferComposerDraft,
  type ComposerDraft,
} from "../composer";
import { UserMessageContent } from "../../components/UserMessageContent";

const FOLDERS: ProjectFolder[] = [
  {
    id: "fld-web",
    projectId: "proj-1",
    alias: "web-client",
    locationType: "local",
    sshServerId: null,
    path: "/Users/dev/web-client",
    description: "Frontend",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    id: "fld-gpu",
    projectId: "proj-1",
    alias: "gpu-trainer",
    locationType: "ssh",
    sshServerId: "srv-1",
    path: "/data/trainer",
    description: "Trainer",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const SERVERS: SshServer[] = [
  {
    id: "srv-1",
    name: "gpu-box",
    host: "10.0.0.10",
    port: 22,
    username: "dev",
    authMethod: "key",
    privateKeyPath: null,
    hasStoredSecret: false,
    os: "linux",
    arch: "x86_64",
    notes: "",
    proxyEnabled: true,
    proxyBashEnabled: false,
    upstreamProxyMode: "system",
    upstreamProxyUrl: null,
    defaultApprovalMode: "smart",
    status: "connected",
    deployedAgentVersion: "0.3.0",
    lastError: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const SESSIONS: AgentSessionRecord[] = [
  {
    id: "sess-current",
    projectId: "proj-1",
    scope: "folder",
    folderId: "fld-web",
    parentSessionId: null,
    linkedTaskId: null,
    title: "当前会话",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  },
  {
    id: "sess-other",
    projectId: "proj-1",
    scope: "project",
    folderId: null,
    parentSessionId: null,
    linkedTaskId: null,
    title: "登录架构重构",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
  },
  {
    id: "sess-side",
    sessionKind: "side_chat",
    projectId: "proj-1",
    scope: "folder",
    folderId: "fld-web",
    parentSessionId: "sess-other",
    linkedTaskId: null,
    title: "临时追问",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-04T00:00:00Z",
  },
  {
    id: "sess-sub",
    projectId: "proj-1",
    scope: "subagent",
    folderId: "fld-web",
    parentSessionId: "sess-current",
    linkedTaskId: null,
    title: "内部子代理",
    model: null,
    thinkingLevel: null,
    approvalMode: "smart",
    status: "idle",
    nodeHost: "local",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-05T00:00:00Z",
  },
];

const TASKS: ProjectTask[] = [
  {
    id: "task-1",
    key: "TASK-1",
    projectId: "proj-1",
    parentTaskId: null,
    title: "修复流式渲染抖动",
    description: "避免消息闪烁",
    status: "in_progress",
    priority: "high",
    blockedBy: [],
    folderIds: ["fld-web"],
    sessionIds: [],
    mentionedSessionIds: [],
    updatedSessionIds: [],
    notes: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const REMOTE_PATHS: WorkspacePathCandidate[] = [
  {
    folderId: "fld-web",
    folderAlias: "web-client",
    locationType: "local",
    path: "src/components",
    name: "components",
    isDir: true,
  },
  {
    folderId: "fld-web",
    folderAlias: "web-client",
    locationType: "local",
    path: "src/App.tsx",
    name: "App.tsx",
    isDir: false,
  },
  {
    folderId: "fld-gpu",
    folderAlias: "gpu-trainer",
    locationType: "ssh",
    path: "train.py",
    name: "train.py",
    isDir: false,
  },
];

const SKILLS: SkillCatalogItem[] = [
  {
    id: "folder:local:/Users/dev/web-client/.pi/skills/review/SKILL.md",
    name: "review",
    description: "Review local changes",
    scope: "folder",
    folderId: "fld-web",
    folderAlias: "web-client",
    filePath: "/Users/dev/web-client/.pi/skills/review/SKILL.md",
    baseDir: "/Users/dev/web-client/.pi/skills/review",
    nodeHost: "local",
  },
  {
    id: "user:local:/Users/dev/.pi/agent/skills/commit/SKILL.md",
    name: "commit",
    description: "Create a clean git commit",
    scope: "user",
    folderId: null,
    folderAlias: null,
    filePath: "/Users/dev/.pi/agent/skills/commit/SKILL.md",
    baseDir: "/Users/dev/.pi/agent/skills/commit",
    nodeHost: "local",
  },
];

describe("detectComposerTrigger", () => {
  it("selects a user skill for /btw and keeps its identity when the prefix is stripped", () => {
    const text = "/btw /com changes";
    expect(detectComposerTrigger(text, 9)).toBeNull();
    const trigger = detectComposerTrigger(text, 9, true)!;
    expect(trigger).toEqual({ kind: "slash", start: 5, end: 9, query: "com" });
    const option = buildSlashOptions({ query: "com", skills: SKILLS, allowBtw: false })[0]!;
    const { nextText, nextSkill } = applySlashSelection(text, trigger, option);
    expect(nextText).toBe("/btw /commit changes");
    expect(nextSkill?.skill.id).toBe(SKILLS[1]!.id);
    expect(reconcileTrackedSkill(nextText, nextSkill)).toEqual(nextSkill);
    expect(reconcileTrackedSkill(nextText.slice(5), nextSkill)).toEqual(nextSkill);
    expect(removeTrackedSkill(nextText, nextSkill).nextText).toBe("/btw changes");
    expect(detectComposerTrigger("/btw see /usr", 13, true)).toBeNull();
  });

  it("detects leading slash commands and skills only on the first token", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({
      kind: "slash",
      start: 0,
      end: 1,
      query: "",
    });
    expect(detectComposerTrigger("  /rev", 6)).toEqual({
      kind: "slash",
      start: 2,
      end: 6,
      query: "rev",
    });
    expect(detectComposerTrigger("/review hello", 4)).toEqual({
      kind: "slash",
      start: 0,
      end: 7,
      query: "rev",
    });
    expect(detectComposerTrigger("/review hello", 13)).toBeNull();
    expect(detectComposerTrigger("see /usr/bin", 12)).toBeNull();
  });

  it("detects inline @ mentions including after CJK text, while ignoring email addresses", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({
      kind: "mention",
      start: 0,
      end: 1,
      query: "",
    });
    expect(detectComposerTrigger("请看看@App", 7)).toEqual({
      kind: "mention",
      start: 3,
      end: 7,
      query: "App",
    });
    expect(detectComposerTrigger("（@TASK-1", 8)).toEqual({
      kind: "mention",
      start: 1,
      end: 8,
      query: "TASK-1",
    });
    expect(detectComposerTrigger("contact user@example.com", 24)).toBeNull();
    expect(detectComposerTrigger("check @src/App.tsx next", 13)).toEqual({
      kind: "mention",
      start: 6,
      end: 18,
      query: "src/Ap",
    });
  });
});

describe("mention and slash selection lifecycle", () => {
  it("inserts mention tokens, deduplicates, reconciles edits, and removes cleanly", () => {
    const fileRef: PromptReference = {
      kind: "file",
      folderId: "fld-web",
      folderAlias: "web-client",
      path: "src/App.tsx",
    };
    const trigger = detectComposerTrigger("查看 @App", 7)!;
    const first = applyMentionSelection("查看 @App", trigger, fileRef, false, []);
    expect(first.nextText).toBe("查看 @web-client/src/App.tsx ");
    expect(first.nextCaret).toBe(first.nextText.length);
    expect(first.nextReferences).toHaveLength(1);

    // Backspacing breaks token -> automatically pruned
    const pruned = reconcileTrackedReferences(
      "查看 @web-client/src/App.ts",
      first.nextReferences
    );
    expect(pruned).toEqual([]);

    // Explicit chip removal strips inline token cleanly
    const removed = removeTrackedReference(
      first.nextText,
      first.nextReferences,
      first.nextReferences[0]!.key
    );
    expect(removed.nextText).toBe("查看 ");
    expect(removed.nextReferences).toEqual([]);
  });

  it("applies, reconciles, and removes slash skill selections", () => {
    const options = buildSlashOptions({
      query: "rev",
      skills: SKILLS,
      allowBtw: true,
    });
    expect(options).toHaveLength(1);
    expect(options[0]!.kind).toBe("skill");

    const trigger = detectComposerTrigger("/rev 检查变更", 4)!;
    const applied = applySlashSelection("/rev 检查变更", trigger, options[0]!);
    expect(applied.nextText).toBe("/review 检查变更");
    expect(applied.nextCaret).toBe("/review ".length);
    // Caret advances past existing space so trigger closes cleanly (no Enter loop)
    expect(detectComposerTrigger(applied.nextText, applied.nextCaret)).toBeNull();
    expect(applied.nextSkill?.skill.name).toBe("review");

    expect(
      reconcileTrackedSkill("/review 检查变更", applied.nextSkill)?.skill.name
    ).toBe("review");
    expect(
      reconcileTrackedSkill("/skill:review 检查变更", applied.nextSkill)?.skill.name
    ).toBe("review");
    expect(reconcileTrackedSkill("/rev 检查变更", applied.nextSkill)).toBeNull();

    const cleared = removeTrackedSkill(applied.nextText, applied.nextSkill);
    expect(cleared.nextText).toBe("检查变更");
    expect(cleared.nextSkill).toBeNull();
  });
});

describe("/compact", () => {
  it("recognizes only a leading command with optional multiline focus", () => {
    expect(parseCompactCommand("/compact")).toBe("");
    expect(parseCompactCommand("  /COMPACT  保留决策\n和后续任务  ")).toBe("保留决策\n和后续任务");
    for (const text of ["/compactly", "/compact/foo", "解释 /compact", "/skill:compact", "/btw /compact"]) {
      expect(parseCompactCommand(text)).toBeNull();
    }
  });

  it("completes the command separately from a skill of the same name", () => {
    const skills = [{ ...SKILLS[0]!, name: "compact" }];
    const base = { skills, query: "comp", allowBtw: false };
    const options = buildSlashOptions({ ...base, allowCompact: true });
    expect(options.map(o => o.command)).toEqual(["/compact", "/skill:compact"]);
    expect(applySlashSelection("/comp", { start: 0, end: 5 }, options[0]!)).toMatchObject({
      nextText: "/compact ", nextSkill: null,
    });
    expect(buildSlashOptions(base).map(o => o.command)).toEqual(["/skill:compact"]);
  });
});

describe("buildMentionOptions and buildSlashOptions", () => {
  it.each(["task", "all"] as const)(
    "puts completed tasks last in %s mentions before applying limits",
    (category) => {
      const done: ProjectTask = {
        ...TASKS[0]!,
        id: "finished",
        key: "TASK",
        status: "done",
      };
      const options = (query: string, tasks: ProjectTask[]) =>
        buildMentionOptions({
          query,
          category,
          folders: FOLDERS,
          servers: SERVERS,
          sessions: SESSIONS,
          tasks,
          currentSessionId: "sess-current",
          preferredFolderId: "fld-web",
          remotePaths: REMOTE_PATHS,
        });

      for (const query of ["", "TASK"]) {
        const items = options(query, [done, ...TASKS]);
        expect(items.at(-1)?.key).toBe("task:finished");
        const statuses = items.flatMap((item) =>
          item.category === "task" ? [item.status] : []
        );
        expect(statuses).toEqual(["in_progress", "done"]);
      }

      const finished = Array.from({ length: 40 }, (_, i) => ({
        ...done,
        id: `finished-${i}`,
      }));
      const items = options("", [...finished, ...TASKS]);
      const firstTask = items.find((item) => item.category === "task");
      expect(firstTask?.key).toBe("task:task-1");
    }
  );

  it("includes files, folders, same-project non-current sessions, and tasks", () => {
    const all = buildMentionOptions({
      query: "",
      category: "all",
      folders: FOLDERS,
      servers: SERVERS,
      sessions: SESSIONS,
      tasks: TASKS,
      currentSessionId: "sess-current",
      preferredFolderId: "fld-web",
      remotePaths: REMOTE_PATHS,
    });

    const categories = new Set(all.map((o) => o.category));
    expect(categories).toEqual(new Set(["file", "folder", "session", "task"]));

    // Excludes current session and internal subagents; puts standard sessions before side chats
    const sessionIds = all
      .filter((o) => o.reference.kind === "session")
      .map((o) => (o.reference.kind === "session" ? o.reference.sessionId : ""));
    expect(sessionIds).toEqual(["sess-other", "sess-side"]);

    // Includes both project root folders and subdirectories under folder tab
    const folderOpts = buildMentionOptions({
      query: "",
      category: "folder",
      folders: FOLDERS,
      servers: SERVERS,
      sessions: SESSIONS,
      tasks: TASKS,
      currentSessionId: "sess-current",
      preferredFolderId: "fld-web",
      remotePaths: REMOTE_PATHS,
    });
    expect(folderOpts.some((o) => o.isRootFolder && o.label === "web-client")).toBe(true);
    expect(
      folderOpts.some(
        (o) =>
          o.reference.kind === "folder" && o.reference.path === "src/components"
      )
    ).toBe(true);
  });

  it("matches /btw only when allowBtw is true and matches /skill:<name> queries", () => {
    const withBtw = buildSlashOptions({
      query: "",
      skills: SKILLS,
      allowBtw: true,
    });
    expect(withBtw[0]?.kind).toBe("btw");

    const withoutBtw = buildSlashOptions({
      query: "",
      skills: SKILLS,
      allowBtw: false,
    });
    expect(withoutBtw.every((o) => o.kind === "skill")).toBe(true);

    const prefixed = buildSlashOptions({
      query: "skill:com",
      skills: SKILLS,
      allowBtw: true,
    });
    expect(prefixed).toHaveLength(1);
    expect(prefixed[0]?.label).toBe("/commit");
  });
});

describe("parseUserMessageDecorations and UserMessageContent", () => {
  it("parses expanded <skill> and <marisa_context> wrappers cleanly", () => {
    const refs: PromptReference[] = [
      {
        kind: "file",
        folderId: "fld-web",
        folderAlias: "web-client",
        path: "src/App.tsx",
      },
      {
        kind: "task",
        taskId: "task-1",
        key: "TASK-1",
        title: "修复流式渲染抖动",
      },
    ];
    const wire = [
      '<skill name="review" location="/Users/dev/.pi/skills/review/SKILL.md">',
      "References are relative to /Users/dev/.pi/skills/review.",
      "",
      "Check diffs carefully even if they contain <\\/skill>.",
      "</skill>",
      "",
      "<marisa_context>",
      `<!--marisa_refs:${JSON.stringify({ refs })}-->`,
      '<reference kind="file" folder="web-client" path="src/App.tsx">',
      "export const App = () => null;",
      "</reference>",
      "</marisa_context>",
      "",
      "请结合 @TASK-1 检查 @web-client/src/App.tsx",
    ].join("\n");

    const parsed = parseUserMessageDecorations(wire);
    expect(parsed.skill).toEqual({
      name: "review",
      location: "/Users/dev/.pi/skills/review/SKILL.md",
    });
    expect(parsed.references).toEqual(refs);
    expect(parsed.body).toBe("请结合 @TASK-1 检查 @web-client/src/App.tsx");
    expect(stripMessageDecorationsForTitle(wire)).toBe(
      "请结合 @TASK-1 检查 @web-client/src/App.tsx"
    );

    const html = renderToStaticMarkup(
      React.createElement(UserMessageContent, { content: wire })
    );
    expect(html).toContain("/review");
    expect(html).toContain("web-client/src/App.tsx");
    expect(html).toContain("TASK-1 修复流式渲染抖动");
    expect(html).not.toContain("Check diffs carefully");
    expect(html).not.toContain("marisa_refs");
  });

  it("leaves plain user messages untouched including raw XML examples and malformed manifests", () => {
    const plain = "直接问一个普通问题";
    expect(parseUserMessageDecorations(plain)).toEqual({
      skill: null,
      references: [],
      body: plain,
    });

    const xmlExample = "<marisa_context>\n<item>demo</item>\n</marisa_context>";
    expect(parseUserMessageDecorations(xmlExample)).toEqual({
      skill: null,
      references: [],
      body: xmlExample,
    });

    const malformed =
      "<marisa_context>\n<!--marisa_refs:{broken-->\nbody\n</marisa_context>";
    expect(parseUserMessageDecorations(malformed)).toEqual({
      skill: null,
      references: [],
      body: malformed,
    });

    const plainSkillTag = '<skill name="demo" location="/tmp/x">\nhello\n</skill>';
    expect(parseUserMessageDecorations(plainSkillTag)).toEqual({
      skill: null,
      references: [],
      body: plainSkillTag,
    });

    // Single-newline separator after closing tag must NOT be stripped (parity with Rust wire_separator_len)
    const singleNewlineCtx =
      '<marisa_context>\n<!--marisa_refs:{"refs":[]}-->\n</marisa_context>\nnot blank separated';
    expect(parseUserMessageDecorations(singleNewlineCtx)).toEqual({
      skill: null,
      references: [],
      body: singleNewlineCtx,
    });

    // Pure /skill:<name> normalizes to /<name> for Side Chat title parity with Rust
    expect(stripMessageDecorationsForTitle("/skill:review")).toBe("/review");
  });

  it("enforces token boundaries for mention pruning/removal and caps reference count", () => {
    const taskRef: PromptReference = {
      kind: "task",
      taskId: "task-1",
      key: "TASK-1",
      title: "修复流式渲染抖动",
    };
    const trigger = detectComposerTrigger("查看 @TASK next", 8)!;
    const selected = applyMentionSelection("查看 @TASK next", trigger, taskRef, false, []);
    expect(selected.nextText).toBe("查看 @TASK-1 next");
    expect(selected.nextCaret).toBe("查看 @TASK-1 ".length);
    expect(detectComposerTrigger(selected.nextText, selected.nextCaret)).toBeNull();

    // Extending @TASK-1 -> @TASK-10 must prune TASK-1 instead of keeping it or corrupting text
    expect(
      reconcileTrackedReferences("查看 @TASK-10 next", selected.nextReferences)
    ).toEqual([]);
    const safeRemoval = removeTrackedReference(
      "查看 @TASK-10 next",
      selected.nextReferences,
      selected.nextReferences[0]!.key
    );
    expect(safeRemoval.nextText).toBe("查看 @TASK-10 next");

    // Prefix-overlapping file paths: @src/App.ts vs @src/App.tsx
    const tsRef: PromptReference = {
      kind: "file",
      folderId: "fld-web",
      folderAlias: "web-client",
      path: "src/App.ts",
    };
    const fileSel = applyMentionSelection(
      "@App",
      detectComposerTrigger("@App", 4)!,
      tsRef,
      true,
      []
    );
    expect(
      reconcileTrackedReferences("@src/App.tsx ", fileSel.nextReferences)
    ).toEqual([]);

    // Reference cap enforcement
    let draftText = fileSel.nextText;
    let tracked = fileSel.nextReferences;
    for (let i = 1; i < MAX_PROMPT_REFERENCES; i += 1) {
      const ref: PromptReference = {
        kind: "file",
        folderId: "fld-web",
        folderAlias: "web-client",
        path: `src/file-${i}.ts`,
      };
      const res = applyMentionSelection(
        `${draftText}@f`,
        { start: draftText.length, end: draftText.length + 2 },
        ref,
        true,
        tracked
      );
      expect(res.limitReached).toBe(false);
      draftText = res.nextText;
      tracked = res.nextReferences;
    }
    const overflow = applyMentionSelection(
      `${draftText}@extra`,
      { start: draftText.length, end: draftText.length + 6 },
      {
        kind: "file",
        folderId: "fld-web",
        folderAlias: "web-client",
        path: "src/overflow.ts",
      },
      true,
      tracked
    );
    expect(overflow.limitReached).toBe(true);
    expect(overflow.nextReferences).toHaveLength(MAX_PROMPT_REFERENCES);
  });

  it("does not leak non-matching tasks into @ search and keeps /btw concise", () => {
    const unmatched = buildMentionOptions({
      query: "zzzz_nonexistent_file",
      category: "all",
      folders: FOLDERS,
      servers: SERVERS,
      sessions: SESSIONS,
      tasks: TASKS,
      currentSessionId: "sess-current",
      preferredFolderId: "fld-web",
      remotePaths: [],
    });
    expect(unmatched).toEqual([]);

    const btwOption = buildSlashOptions({
      query: "btw",
      skills: SKILLS,
      allowBtw: true,
    })[0];
    expect(btwOption).toEqual({
      key: "cmd:btw",
      kind: "btw",
      command: "/btw",
      label: "/btw",
    });
  });

  it("preserves text, references, and active skill across draft restore and transfer", () => {
    const ref: PromptReference = {
      kind: "file",
      folderId: "fld-web",
      folderAlias: "web-client",
      path: "src/App.tsx",
    };
    const draftA: ComposerDraft = {
      text: "/review 看看 @web-client/src/App.tsx",
      references: [
        { key: "file:fld-web:src/App.tsx", token: "@web-client/src/App.tsx", reference: ref },
      ],
      activeSkill: { token: "/review", skill: SKILLS[0]! },
    };

    const restored = mergeRestoredComposerDraft(undefined, draftA);
    expect(restored.text).toBe(draftA.text);
    expect(restored.references).toEqual(draftA.references);
    expect(restored.activeSkill).toEqual(draftA.activeSkill);

    const map = new Map<string, ComposerDraft>([["new:main", draftA]]);
    const moved = transferComposerDraft(map, "new:main", "side:main:s1");
    expect(moved.has("new:main")).toBe(false);
    expect(moved.get("side:main:s1")).toEqual(draftA);

    // Failed plain message restoring onto a newly drafted /skill preserves the new activeSkill
    const failedPlain: ComposerDraft = {
      text: "earlier failed prompt",
      references: [],
      activeSkill: null,
    };
    const mergedSkillKept = mergeRestoredComposerDraft(draftA, failedPlain);
    expect(mergedSkillKept.text).toBe(
      "/review 看看 @web-client/src/App.tsx\nearlier failed prompt"
    );
    expect(mergedSkillKept.activeSkill).toEqual(draftA.activeSkill);
    expect(mergedSkillKept.references).toEqual(draftA.references);

    // Toolbar-padded leading slash `/ Explain this issue` preserves `Explain` when selecting `/review`
    const slashTrigger = detectComposerTrigger("/ Explain this issue", 1)!;
    const slashOpt = buildSlashOptions({ query: "rev", skills: SKILLS, allowBtw: false })[0]!;
    const slashApplied = applySlashSelection("/ Explain this issue", slashTrigger, slashOpt);
    expect(slashApplied.nextText).toBe("/review Explain this issue");
    expect(detectComposerTrigger(slashApplied.nextText, slashApplied.nextCaret)).toBeNull();

    // Toolbar-padded inline mention `Explain @ this` preserves `this` when selecting a file
    const mentionTrigger = detectComposerTrigger("Explain @ this", 9)!;
    const mentionApplied = applyMentionSelection("Explain @ this", mentionTrigger, ref, true, []);
    expect(mentionApplied.nextText).toBe("Explain @src/App.tsx this");
    expect(detectComposerTrigger(mentionApplied.nextText, mentionApplied.nextCaret)).toBeNull();
  });
});

it("retains image-only drafts and merges failed submissions ahead of new images", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "first" };
  const first = { ...createEmptyComposerDraft(), images: [image] };
  const second = { ...createEmptyComposerDraft(), images: [{ ...image, data: "next" }] };
  expect(isComposerDraftEmpty(first)).toBe(false);
  expect(mergeRestoredComposerDraft(undefined, first).images).toEqual([image]);
  expect(mergeRestoredComposerDraft(second, first).images).toEqual([image, second.images[0]]);
});

describe("experiment mentions", () => {
  const experiment: ProjectExperiment = {
    id: "experiment-7", key: "EXP-7", name: "消融实验", projectId: "proj-1",
    status: "completed", parentId: null, machine: "gpu1", conclusion: "有效",
    swanLabUrl: "", metrics: { loss: 0.2 },
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
  const sources = {
    sessions: SESSIONS, servers: SERVERS, folders: FOLDERS, tasks: TASKS,
    experiments: [experiment], openTask: () => {}, openExperiment: () => {},
  };

  it("searches by key or name and retains IDs through chat selection and history", () => {
    const params = {
      ...sources, currentSessionId: null, preferredFolderId: null, remotePaths: [],
      category: "all" as const, query: "exp-7",
    };
    expect(buildMentionOptions({ ...params, experiments: null })).toEqual([]);
    const [option] = buildMentionOptions(params);
    expect(option?.key).toBe("experiment:experiment-7");
    expect(buildMentionOptions({ ...params, category: "experiment", query: "消融" })[0]?.reference)
      .toEqual(option?.reference);
    const input = "查看 @消融";
    const selected = applyMentionSelection(
      input, detectComposerTrigger(input, input.length)!, option!.reference, true, []
    );
    expect(selected.nextText).toBe("查看 @EXP-7 ");
    const refs = selected.nextReferences.map((item) => item.reference);
    const wire = `<marisa_context>\n<!--marisa_refs:${JSON.stringify({ refs })}-->\nprivate\n</marisa_context>\n\n${selected.nextText}`;
    expect(parseUserMessageDecorations(wire).references).toEqual([
      { kind: "experiment", experimentId: experiment.id, key: "EXP-7", title: "消融实验" },
    ]);
    const html = renderToStaticMarkup(
      React.createElement(ExperimentContext.Provider, { value: sources },
        React.createElement(UserMessageContent, { content: wire }))
    );
    expect(html).toContain("<button");
    expect(html).toContain("EXP-7 消融实验");
    expect(html).not.toContain("private");
  });

  it("keeps a task link across edits and renders it as text when disabled", () => {
    const disabled = { ...sources, experiments: null };
    expect(taskOptions(disabled, "", "experiment")).toEqual([]);
    const [item] = taskOptions(sources, "消融", "all");
    expect(item).toMatchObject({ kind: "experiment", id: experiment.id, name: "EXP-7" });
    const raw = taskLink(item!.kind, item!.id, item!.name);
    const parsed = parseTaskText(raw);
    expect(parsed.text).toBe("@EXP-7");
    expect(updateTaskText(parsed, "复现 @EXP-7", 3)).toBe("复现 " + raw);
    const render = (experiments: ProjectExperiment[] | null) => renderToStaticMarkup(
      React.createElement(TaskMentions.Provider, { value: { ...sources, experiments } },
        React.createElement(TaskText, { value: raw }))
    );
    expect(render([experiment])).toContain('title="消融实验"');
    expect(render(null)).toBe("@EXP-7");
  });
});

describe("task field mentions", () => {
  const sources = {
    sessions: SESSIONS,
    servers: SERVERS,
    folders: FOLDERS,
    tasks: TASKS,
    openTask: () => {},
  };

  it("includes the active session, servers and other tasks", () => {
    const items = taskOptions(sources, "", "all");
    expect(new Set(items.slice(0, 3).map((item) => item.kind))).toEqual(
      new Set(["session", "server", "task"])
    );
    expect(items.some((item) => item.id === "sess-current")).toBe(true);
    expect(items.some((item) => item.id === SESSIONS.find((s) => s.scope === "subagent")?.id)).toBe(false);
    expect(taskOptions(sources, "", "task", "task-1")).toEqual([]);
  });

  it("finds servers by address without putting credentials into the option", () => {
    expect(taskOptions(sources, "10.0.0.10", "server")).toEqual([
      {
        kind: "server",
        id: "srv-1",
        name: "gpu-box",
        detail: "dev@10.0.0.10:22",
        score: 1000,
      },
    ]);
  });
});
