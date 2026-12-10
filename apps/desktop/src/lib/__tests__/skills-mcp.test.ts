import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AppSettings,
  ManagedSkillItem,
  McpConnectionTestResult,
  McpServerEntryConfig,
  McpSettingsOverview,
  SkillsOverview,
} from "@marisa/shared";
import { McpSettingsPanel } from "../../components/McpSettingsPanel";
import { SettingsView } from "../../components/SettingsView";
import { SkillsPanel } from "../../components/SkillsPanel";
import {
  buildSaveMcpServerInput,
  createEmptyMcpServerDraft,
  filterMcpServers,
  filterSkills,
  formatMcpEndpoint,
  hasInheritedHeadersAcrossOrigin,
  hasJsonCrossOriginInheritedHeaders,
  keyValueRowsToRecord,
  mcpServerToDraft,
  reconcileMcpDeleteCompletion,
  reconcileMcpJsonApplyCompletion,
  reconcileMcpSaveCompletion,
  reconcileSkillSaveCompletion,
  shouldSyncSkillsPathsDraft,
  validateSkillName,
} from "../skillsAndMcp";
import { invokeCmd } from "../tauri";

function stripHtmlText(html: string): string {
  return html
    .replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/g, " ")
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/g, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function assertNoExplanatoryCopy(html: string) {
  const visible = stripHtmlText(html);
  // Rule 4: no parenthetical explanations or long helper guidance sentences
  expect(visible).not.toMatch(/[（(][^）)\n]{4,}[）)]/);
  expect(visible).not.toMatch(/可用于|提示：|说明：|请在下方|支持以下|注意：/);
}

describe("skillsAndMcp helpers", () => {
  it("validates skill names against Agent Skills slug rules", () => {
    expect(validateSkillName("code-review")).toBeNull();
    expect(validateSkillName("pdf2text")).toBeNull();
    expect(validateSkillName("")).not.toBeNull();
    expect(validateSkillName("CodeReview")).not.toBeNull();
    expect(validateSkillName("-leading")).not.toBeNull();
    expect(validateSkillName("trailing-")).not.toBeNull();
    expect(validateSkillName("double--hyphen")).not.toBeNull();
    expect(validateSkillName("../escape")).not.toBeNull();
    expect(validateSkillName("a".repeat(65))).not.toBeNull();
  });

  it("filters skills by query and source", () => {
    const skills: ManagedSkillItem[] = [
      {
        id: "/home/.marisa/skills/review/SKILL.md",
        name: "review",
        description: "Review pull requests",
        source: "marisa",
        filePath: "/home/.marisa/skills/review/SKILL.md",
        baseDir: "/home/.marisa/skills/review",
        enabled: true,
        disableModelInvocation: false,
        editable: true,
        deletable: true,
        supportingFiles: [],
      },
      {
        id: "/home/.claude/skills/deploy/SKILL.md",
        name: "deploy",
        description: "Deploy staging services",
        source: "claude",
        filePath: "/home/.claude/skills/deploy/SKILL.md",
        baseDir: "/home/.claude/skills/deploy",
        enabled: false,
        disableModelInvocation: true,
        editable: true,
        deletable: false,
        supportingFiles: ["scripts/run.sh"],
      },
    ];

    expect(filterSkills(skills, "", "all")).toHaveLength(2);
    expect(filterSkills(skills, "", "claude").map((s) => s.name)).toEqual(["deploy"]);
    expect(filterSkills(skills, "staging", "all").map((s) => s.name)).toEqual(["deploy"]);
    expect(filterSkills(skills, "pull", "marisa").map((s) => s.name)).toEqual(["review"]);
    expect(filterSkills(skills, "pull", "claude")).toHaveLength(0);
  });

  it("converts and validates key-value rows", () => {
    expect(
      keyValueRowsToRecord(
        [
          { id: "1", key: "API_KEY", value: "${SECRET}" },
          { id: "2", key: "", value: "" },
        ],
        { rejectEqualsInKey: true, label: "环境变量" }
      )
    ).toEqual({ record: { API_KEY: "${SECRET}" }, error: null });

    expect(
      keyValueRowsToRecord(
        [{ id: "1", key: "BAD=KEY", value: "1" }],
        { rejectEqualsInKey: true, label: "环境变量" }
      ).error
    ).toBeTruthy();

    expect(
      keyValueRowsToRecord(
        [
          { id: "1", key: "X-Token", value: "a" },
          { id: "2", key: "X-Token", value: "b" },
        ],
        { label: "请求 Header" }
      ).error
    ).toBeTruthy();
  });

  it("validates stdio and http MCP server drafts, fractional timeouts, empty args, and cross-origin headers", () => {
    const stdioDraft = {
      ...createEmptyMcpServerDraft(),
      name: "fs-tools",
      timeout: "1.5",
      command: "npx",
      args: [
        { id: "a1", value: "-y" },
        { id: "a2", value: "" },
        { id: "a3", value: "@modelcontextprotocol/server-filesystem" },
      ],
      env: [{ id: "e1", key: "NODE_ENV", value: "production" }],
    };

    const okStdio = buildSaveMcpServerInput(stdioDraft, ["other-server"]);
    expect(okStdio.error).toBeNull();
    expect(okStdio.input).toMatchObject({
      name: "fs-tools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "", "@modelcontextprotocol/server-filesystem"],
      env: { NODE_ENV: "production" },
      exposure: "direct",
      timeout: 1.5,
    });

    // Reject out-of-range timeouts
    expect(
      buildSaveMcpServerInput({ ...stdioDraft, timeout: "0.5" }, []).input
    ).toBeNull();
    expect(
      buildSaveMcpServerInput({ ...stdioDraft, timeout: "3601" }, []).input
    ).toBeNull();

    // Namespace collision (- vs _)
    const collision = buildSaveMcpServerInput(stdioDraft, ["fs_tools"]);
    expect(collision.input).toBeNull();
    expect(collision.error).toContain("fs_tools");

    // Cross-origin inherited header protection
    const savedHttp: McpServerEntryConfig = {
      name: "docs",
      transport: "http",
      enabled: true,
      exposure: "deferred",
      url: "https://old.example.com/mcp",
      headers: { Authorization: "Bearer secret-token" },
    };
    const editedOrigin = {
      ...mcpServerToDraft(savedHttp),
      url: "https://new.example.com/mcp",
    };
    expect(hasInheritedHeadersAcrossOrigin(editedOrigin)).toBe(true);
    expect(buildSaveMcpServerInput(editedOrigin, ["docs"]).input).toBeNull();

    // Explicit confirmation allows cross-origin forwarding
    const confirmedOrigin = buildSaveMcpServerInput(
      { ...editedOrigin, allowCrossOriginHeaders: true },
      ["docs"]
    );
    expect(confirmedOrigin.error).toBeNull();
    expect(confirmedOrigin.input?.allowCrossOriginHeaders).toBe(true);

    // Same origin path edit does not block
    const sameOriginEdit = {
      ...mcpServerToDraft(savedHttp),
      url: "https://old.example.com:443/v2/mcp",
    };
    expect(hasInheritedHeadersAcrossOrigin(sameOriginEdit)).toBe(false);
    expect(buildSaveMcpServerInput(sameOriginEdit, ["docs"]).error).toBeNull();

    // Replacing header value on new origin does not block
    const reenteredHeader = {
      ...editedOrigin,
      headers: [{ id: "h1", key: "Authorization", value: "Bearer new-token" }],
    };
    expect(hasInheritedHeadersAcrossOrigin(reenteredHeader)).toBe(false);
    expect(buildSaveMcpServerInput(reenteredHeader, ["docs"]).error).toBeNull();

    // JSON editor cross-origin inherited header (OWS-normalized) & auth.provider detection
    expect(
      hasJsonCrossOriginInheritedHeaders(
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://new.example.com/mcp",
              headers: { authorization: "  Bearer secret-token\t" },
            },
          },
        }),
        [savedHttp]
      )
    ).toBe(true);
    expect(
      hasJsonCrossOriginInheritedHeaders(
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://new.example.com/mcp",
              auth: { provider: "anthropic" },
            },
          },
        }),
        [{ ...savedHttp, headers: {}, authProvider: "anthropic" }]
      )
    ).toBe(true);
    expect(
      hasJsonCrossOriginInheritedHeaders(
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://new.example.com/mcp",
              headers: { Authorization: "Bearer fresh-token" },
            },
          },
        }),
        [savedHttp]
      )
    ).toBe(false);
  });

  it("round-trips McpServerEntryConfig through draft and formats endpoints", () => {
    const server: McpServerEntryConfig = {
      name: "github",
      transport: "http",
      enabled: true,
      exposure: "deferred",
      description: "GitHub MCP",
      timeout: 45,
      protocol: "2026-07-28",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { "X-Team": "core" },
      hasOAuth: true,
      toolExposureCount: 2,
    };

    const draft = mcpServerToDraft(server);
    expect(draft.originalName).toBe("github");
    expect(draft.originalUrl).toBe("https://api.githubcopilot.com/mcp/");
    expect(draft.hasOAuth).toBe(true);
    expect(draft.toolExposureCount).toBe(2);
    expect(formatMcpEndpoint(server)).toBe("https://api.githubcopilot.com/mcp/");
    expect(filterMcpServers([server], "copilot")).toHaveLength(1);
    expect(filterMcpServers([server], "nonexistent")).toHaveLength(0);
  });

  it("guards in-flight save, delete, and JSON apply responses against stale overwrites", async () => {
    // Background overview sync must not overwrite open or dirty custom paths draft
    expect(shouldSyncSkillsPathsDraft("paths", false)).toBe(false);
    expect(shouldSyncSkillsPathsDraft("detail", true)).toBe(false);
    expect(shouldSyncSkillsPathsDraft("detail", false)).toBe(true);

    // Delayed skill save: user keeps typing before save resolves -> keep newer draft, no false saved notice
    let resolveSave!: () => void;
    const pendingSave = new Promise<void>((r) => {
      resolveSave = r;
    });
    const originEditorVersion = 3;
    let currentEditorVersion = 3;
    const saveTask = pendingSave.then(() =>
      reconcileSkillSaveCompletion({
        originSkillId: "skill-a",
        originSelectionSeq: 1,
        currentSelectionSeq: 1,
        currentSkillId: "skill-a",
        currentRelPath: null,
        originEditorVersion,
        currentEditorVersion,
      })
    );
    currentEditorVersion = 4; // User typed while save was in flight
    resolveSave();
    expect(await saveTask).toEqual({
      applyLoadedContent: true,
      showSavedNotice: false,
    });

    // Delayed skill save after switching to another skill -> ignore completely
    expect(
      reconcileSkillSaveCompletion({
        originSkillId: "skill-a",
        originSelectionSeq: 1,
        currentSelectionSeq: 2,
        currentSkillId: "skill-b",
        currentRelPath: null,
        originEditorVersion: 3,
        currentEditorVersion: 3,
      })
    ).toEqual({ applyLoadedContent: false, showSavedNotice: false });

    // Delayed MCP save after user switched away -> ignore
    expect(
      reconcileMcpSaveCompletion({
        originSelectionSeq: 5,
        currentSelectionSeq: 6,
        originDraftVersion: 10,
        currentDraftVersion: 10,
      })
    ).toBe("ignore");

    // Delayed MCP save while user typed more on same form -> update origin metadata only
    expect(
      reconcileMcpSaveCompletion({
        originSelectionSeq: 5,
        currentSelectionSeq: 5,
        originDraftVersion: 10,
        currentDraftVersion: 12,
      })
    ).toBe("update_origin_only");

    // Delayed MCP delete after user navigated to another server -> keep current selection
    expect(
      reconcileMcpDeleteCompletion({
        deletingName: "alpha",
        currentPanelMode: { kind: "edit", serverName: "beta" },
      })
    ).toBe(false);
    expect(
      reconcileMcpDeleteCompletion({
        deletingName: "alpha",
        currentPanelMode: { kind: "edit", serverName: "alpha" },
      })
    ).toBe(true);

    // Delayed JSON apply while user continued editing -> preserve edits and advance base revision
    expect(
      reconcileMcpJsonApplyCompletion({
        originSelectionSeq: 2,
        currentSelectionSeq: 2,
        originJsonVersion: 7,
        currentJsonVersion: 8,
      })
    ).toBe("advance_base_revision");
    expect(
      reconcileMcpJsonApplyCompletion({
        originSelectionSeq: 2,
        currentSelectionSeq: 2,
        originJsonVersion: 7,
        currentJsonVersion: 7,
      })
    ).toBe("reset_to_saved");
    expect(
      reconcileMcpJsonApplyCompletion({
        originSelectionSeq: 2,
        currentSelectionSeq: 3,
        originJsonVersion: 7,
        currentJsonVersion: 7,
      })
    ).toBe("ignore");
  });

  it("enforces production-parity validation in browser-preview mocks", async () => {
    const skillsOverview = await invokeCmd("get_skills_overview", {});
    const commitSkill = skillsOverview.skills.find((s) => s.name === "commit")!;
    const readOnlySkill = skillsOverview.skills.find(
      (s) => s.name === "readonly-guide"
    )!;
    expect(commitSkill.supportingFiles).toContain("checklist.md");

    const checklist = await invokeCmd("read_skill_content", {
      id: commitSkill.id,
      relativePath: "checklist.md",
    });
    expect(checklist.content).toContain("# Checklist");
    expect(checklist.editable).toBe(false);

    await expect(
      invokeCmd("read_skill_content", { id: commitSkill.id, relativePath: ".env" })
    ).rejects.toThrow();
    await expect(
      invokeCmd("read_skill_content", { id: commitSkill.id, relativePath: "Skill.MD" })
    ).rejects.toThrow();
    await expect(
      invokeCmd("read_skill_content", { id: commitSkill.id, relativePath: "sub/skill.md" })
    ).rejects.toThrow();
    await expect(
      invokeCmd("read_skill_content", {
        id: commitSkill.id,
        relativePath: "NODE_MODULES/a.js",
      })
    ).rejects.toThrow();
    await expect(
      invokeCmd("read_skill_content", { id: commitSkill.id, relativePath: "missing.md" })
    ).rejects.toThrow();

    // Production parity: reject read-only edit, invalid frontmatter edit, and non-deletable delete
    await expect(
      invokeCmd("update_skill", {
        input: {
          id: readOnlySkill.id,
          content: "---\nname: readonly-guide\ndescription: x\n---\nbody",
        },
      })
    ).rejects.toThrow();
    await expect(
      invokeCmd("update_skill", {
        input: { id: commitSkill.id, content: "missing frontmatter" },
      })
    ).rejects.toThrow();
    await expect(
      invokeCmd("delete_skill", { id: readOnlySkill.id })
    ).rejects.toThrow();

    const mcpBefore = await invokeCmd("get_mcp_settings", {});
    expect(mcpBefore.revision).toBeTruthy();

    // Reject typed save with contradictory stdio + HTTP fields
    await expect(
      invokeCmd("save_mcp_server", {
        input: {
          name: "mixed-typed",
          transport: "http",
          enabled: true,
          exposure: "direct",
          url: "https://example.com/mcp",
          command: "npx",
        },
      })
    ).rejects.toThrow();

    // Reject legacy SSE
    await expect(
      invokeCmd("import_mcp_json", {
        input: {
          mode: "merge",
          json: JSON.stringify({
            mcpServers: { old: { type: "sse", url: "https://example.com/sse" } },
          }),
        },
      })
    ).rejects.toThrow(/SSE/);

    // Reject contradictory stdio + url
    await expect(
      invokeCmd("import_mcp_json", {
        input: {
          mode: "merge",
          json: JSON.stringify({
            mcpServers: {
              mixed: { type: "stdio", command: "npx", url: "https://example.com/mcp" },
            },
          }),
        },
      })
    ).rejects.toThrow();

    // Reject missing or stale expectedRevision on replace
    await expect(
      invokeCmd("import_mcp_json", {
        input: {
          mode: "replace",
          json: JSON.stringify({ mcpServers: {} }),
        },
      })
    ).rejects.toThrow();
    await expect(
      invokeCmd("import_mcp_json", {
        input: {
          mode: "replace",
          expectedRevision: "stale-revision",
          json: JSON.stringify({ mcpServers: {} }),
        },
      })
    ).rejects.toThrow();

    // Cross-origin JSON merge rejects unchanged inherited headers unless confirmed
    const savedRemote = await invokeCmd("save_mcp_server", {
      input: {
        name: "remote-json-check",
        transport: "http",
        enabled: true,
        exposure: "deferred",
        url: "https://a.example.com/mcp",
        headers: { Authorization: "Bearer secret" },
      },
    });
    expect(savedRemote.servers.some((s) => s.name === "remote-json-check")).toBe(true);
    await expect(
      invokeCmd("import_mcp_json", {
        input: {
          mode: "merge",
          json: JSON.stringify({
            mcpServers: {
              "remote-json-check": {
                url: "https://b.example.com/mcp",
                headers: { Authorization: "Bearer secret" },
              },
            },
          }),
        },
      })
    ).rejects.toThrow();
    await invokeCmd("delete_mcp_server", { name: "remote-json-check" });

    // Test connection reports failed and needs_auth states accurately
    const failedTest = await invokeCmd("test_mcp_server", {
      input: {
        name: "bad-cli",
        server: {
          name: "bad-cli",
          transport: "stdio",
          enabled: true,
          exposure: "direct",
          command: "missing-binary",
        },
      },
    });
    expect(failedTest.status).toBe("failed");

    const authTest = await invokeCmd("test_mcp_server", {
      input: {
        name: "oauth-api",
        server: {
          name: "oauth-api",
          transport: "http",
          enabled: true,
          exposure: "deferred",
          url: "https://oauth.example.com/mcp",
        },
      },
    });
    expect(authTest.status).toBe("needs_auth");
  });

  it("renders loaded SkillsPanel and McpSettingsPanel screens cleanly without explanatory copy", () => {
    const sampleSkill: ManagedSkillItem = {
      id: "/Users/me/.marisa/skills/review/SKILL.md",
      name: "review",
      description: "Review pull requests",
      source: "marisa",
      filePath: "/Users/me/.marisa/skills/review/SKILL.md",
      baseDir: "/Users/me/.marisa/skills/review",
      enabled: true,
      disableModelInvocation: false,
      editable: true,
      deletable: true,
      supportingFiles: ["checklist.md"],
      shadowedBy: "/Users/me/.pi/agent/skills/review/SKILL.md",
    };

    const skillsOverview: SkillsOverview = {
      marisaSkillsDir: "/Users/me/.marisa/skills",
      piSkillsDir: "/Users/me/.pi/agent/skills",
      skills: [sampleSkill],
      extraPaths: [
        {
          path: "~/extra-skills",
          resolvedPath: "/Users/me/extra-skills",
          exists: true,
          source: "marisa",
        },
        {
          path: "~/pi-extra",
          resolvedPath: "/Users/me/pi-extra",
          exists: false,
          source: "pi_settings",
        },
      ],
      diagnostics: [
        {
          filePath: "/Users/me/.marisa/skills/broken/SKILL.md",
          source: "marisa",
          message: "缺少 description",
        },
      ],
    };

    const skillsCallbacks = {
      revision: 0,
      onGetOverview: async () => skillsOverview,
      onReadContent: async () => ({
        id: sampleSkill.id,
        filePath: sampleSkill.filePath,
        content: "---\nname: review\ndescription: Review\n---\n\nBody",
        editable: true,
      }),
      onCreateSkill: async () => sampleSkill,
      onUpdateSkill: async () => sampleSkill,
      onDeleteSkill: async () => true,
      onSetSkillEnabled: async () => skillsOverview,
      onSaveExtraPaths: async () => skillsOverview,
    };

    const skillsDetailHtml = renderToStaticMarkup(
      React.createElement(SkillsPanel, {
        ...skillsCallbacks,
        initialState: {
          overview: skillsOverview,
          loading: false,
          panelMode: { kind: "detail", skillId: sampleSkill.id },
          loadedFile: {
            id: sampleSkill.id,
            filePath: sampleSkill.filePath,
            content: "---\nname: review\ndescription: Review\n---\n\nBody",
            editable: true,
          },
        },
      })
    );
    expect(skillsDetailHtml).toContain("checklist.md");
    expect(skillsDetailHtml).toContain("异常文件 · 1");
    assertNoExplanatoryCopy(skillsDetailHtml);

    const skillsNewHtml = renderToStaticMarkup(
      React.createElement(SkillsPanel, {
        ...skillsCallbacks,
        initialState: {
          overview: skillsOverview,
          loading: false,
          panelMode: { kind: "new" },
        },
      })
    );
    expect(skillsNewHtml).toContain("新建 Skill");
    assertNoExplanatoryCopy(skillsNewHtml);

    const skillsPathsHtml = renderToStaticMarkup(
      React.createElement(SkillsPanel, {
        ...skillsCallbacks,
        initialState: {
          overview: skillsOverview,
          loading: false,
          panelMode: { kind: "paths" },
          pathsDraft: ["~/extra-skills"],
        },
      })
    );
    expect(skillsPathsHtml).toContain("~/extra-skills");
    expect(skillsPathsHtml).toContain("Pi 配置路径");
    assertNoExplanatoryCopy(skillsPathsHtml);

    const skillsEmptyHtml = renderToStaticMarkup(
      React.createElement(SkillsPanel, {
        ...skillsCallbacks,
        initialState: {
          overview: { ...skillsOverview, skills: [], diagnostics: [] },
          loading: false,
          panelMode: { kind: "empty" },
        },
      })
    );
    expect(skillsEmptyHtml).toContain("暂无 Skills");
    assertNoExplanatoryCopy(skillsEmptyHtml);

    const stdioServer: McpServerEntryConfig = {
      name: "fs",
      transport: "stdio",
      enabled: true,
      exposure: "direct",
      command: "npx",
      args: ["-y", "server"],
      env: { API_KEY: "secret" },
    };
    const httpServer: McpServerEntryConfig = {
      name: "docs",
      transport: "http",
      enabled: true,
      exposure: "deferred",
      url: "https://old.example.com/mcp",
      headers: { Authorization: "Bearer token" },
      hasOAuth: true,
    };
    const mcpOverview: McpSettingsOverview = {
      configPath: "/Users/me/.pi/agent/mcp.json",
      exists: true,
      revision: "rev-2",
      servers: [stdioServer, httpServer],
      errors: [],
      rawJson: '{\n  "mcpServers": {}\n}\n',
    };
    const connectedResult: McpConnectionTestResult = {
      name: "fs",
      status: "connected",
      tools: [
        {
          name: "read_file",
          description: "Read file",
          readOnlyHint: true,
        },
      ],
      hasResources: true,
      durationMs: 25,
    };
    const mcpCallbacks = {
      revision: 0,
      onGetSettings: async () => mcpOverview,
      onSaveServer: async () => mcpOverview,
      onDeleteServer: async () => mcpOverview,
      onSetServerEnabled: async () => mcpOverview,
      onImportJson: async () => mcpOverview,
      onTestServer: async () => connectedResult,
    };

    const mcpStdioHtml = renderToStaticMarkup(
      React.createElement(McpSettingsPanel, {
        ...mcpCallbacks,
        initialState: {
          overview: mcpOverview,
          loading: false,
          panelMode: { kind: "edit", serverName: "fs" },
          draft: mcpServerToDraft(stdioServer),
          testResults: { fs: connectedResult },
        },
      })
    );
    expect(mcpStdioHtml).toContain("read_file");
    expect(mcpStdioHtml).toContain("已连接");
    assertNoExplanatoryCopy(mcpStdioHtml);

    const mcpHttpCrossOriginHtml = renderToStaticMarkup(
      React.createElement(McpSettingsPanel, {
        ...mcpCallbacks,
        initialState: {
          overview: mcpOverview,
          loading: false,
          panelMode: { kind: "edit", serverName: "docs" },
          draft: {
            ...mcpServerToDraft(httpServer),
            url: "https://new.example.com/mcp",
          },
        },
      })
    );
    expect(mcpHttpCrossOriginHtml).toContain("地址源已变更");
    expect(mcpHttpCrossOriginHtml).toContain("沿用原请求头");
    expect(mcpHttpCrossOriginHtml).toContain("清除原请求头");
    assertNoExplanatoryCopy(mcpHttpCrossOriginHtml);

    const mcpJsonConflictHtml = renderToStaticMarkup(
      React.createElement(McpSettingsPanel, {
        ...mcpCallbacks,
        initialState: {
          overview: mcpOverview,
          loading: false,
          panelMode: { kind: "json" },
          jsonMode: "replace",
          jsonText: '{\n  "mcpServers": {}\n}\n',
          jsonBaseRevision: "rev-1",
          jsonDirty: true,
        },
      })
    );
    expect(mcpJsonConflictHtml).toContain("配置已更新");
    expect(mcpJsonConflictHtml).toContain("重新加载");
    assertNoExplanatoryCopy(mcpJsonConflictHtml);

    const mcpJsonCrossOriginHtml = renderToStaticMarkup(
      React.createElement(McpSettingsPanel, {
        ...mcpCallbacks,
        initialState: {
          overview: mcpOverview,
          loading: false,
          panelMode: { kind: "json" },
          jsonMode: "replace",
          jsonText: JSON.stringify({
            mcpServers: {
              docs: {
                url: "https://other.example.com/mcp",
                headers: { Authorization: "Bearer token" },
              },
            },
          }),
          jsonBaseRevision: "rev-2",
          jsonDirty: true,
        },
      })
    );
    expect(mcpJsonCrossOriginHtml).toContain("地址源已变更");
    expect(mcpJsonCrossOriginHtml).toContain("沿用原请求头");
    assertNoExplanatoryCopy(mcpJsonCrossOriginHtml);

    // Replace apply button stays disabled before a base revision has loaded
    const mcpJsonUnloadedHtml = renderToStaticMarkup(
      React.createElement(McpSettingsPanel, {
        ...mcpCallbacks,
        initialState: {
          overview: null,
          loading: true,
          panelMode: { kind: "json" },
          jsonMode: "replace",
          jsonText: '{"mcpServers":{}}',
          jsonBaseRevision: null,
        },
      })
    );
    expect(mcpJsonUnloadedHtml).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    assertNoExplanatoryCopy(mcpJsonUnloadedHtml);

    const sampleSettings: AppSettings = {
      defaultUpstreamProxyMode: "system",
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
    const settingsHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        activeTab: "mcp",
        onChangeTab: () => {},
        settings: sampleSettings,
        models: [],
        modelCatalog: new Map(),
        builtinModels: [],
        modelSettings: { proxy: { mode: null, url: null }, builtinProviders: {}, customProviders: [] },
        onRefreshModels: async () => {},
        onSaveModels: async () => ({ proxy: { mode: null, url: null }, builtinProviders: {}, customProviders: [] }),
        skillsRevision: 0,
        onGetSkillsOverview: skillsCallbacks.onGetOverview,
        onReadSkillContent: skillsCallbacks.onReadContent,
        onCreateSkill: skillsCallbacks.onCreateSkill,
        onUpdateSkill: skillsCallbacks.onUpdateSkill,
        onDeleteSkill: skillsCallbacks.onDeleteSkill,
        onSetSkillEnabled: skillsCallbacks.onSetSkillEnabled,
        onSaveSkillExtraPaths: skillsCallbacks.onSaveExtraPaths,
        mcpRevision: 0,
        onGetMcpSettings: mcpCallbacks.onGetSettings,
        onSaveMcpServer: mcpCallbacks.onSaveServer,
        onDeleteMcpServer: mcpCallbacks.onDeleteServer,
        onSetMcpServerEnabled: mcpCallbacks.onSetServerEnabled,
        onImportMcpJson: mcpCallbacks.onImportJson,
        onTestMcpServer: mcpCallbacks.onTestServer,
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
    expect(settingsHtml).toContain("Skills");
    expect(settingsHtml).toContain("MCP");
    assertNoExplanatoryCopy(settingsHtml);
  });
});
