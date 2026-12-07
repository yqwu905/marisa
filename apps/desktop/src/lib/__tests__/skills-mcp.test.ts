import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AppSettings, ManagedSkillItem, McpServerEntryConfig } from "@marisa/shared";
import { SettingsView } from "../../components/SettingsView";
import {
  buildSaveMcpServerInput,
  createEmptyMcpServerDraft,
  filterMcpServers,
  filterSkills,
  formatMcpEndpoint,
  keyValueRowsToRecord,
  mcpServerToDraft,
  validateSkillName,
} from "../skillsAndMcp";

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

  it("validates stdio and http MCP server drafts and detects namespace collisions", () => {
    const stdioDraft = {
      ...createEmptyMcpServerDraft(),
      name: "fs-tools",
      command: "npx",
      args: [
        { id: "a1", value: "-y" },
        { id: "a2", value: "@modelcontextprotocol/server-filesystem" },
      ],
      env: [{ id: "e1", key: "NODE_ENV", value: "production" }],
    };

    const okStdio = buildSaveMcpServerInput(stdioDraft, ["other-server"]);
    expect(okStdio.error).toBeNull();
    expect(okStdio.input).toMatchObject({
      name: "fs-tools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      env: { NODE_ENV: "production" },
      exposure: "direct",
      timeout: 60,
    });

    // Namespace collision (- vs _)
    const collision = buildSaveMcpServerInput(stdioDraft, ["fs_tools"]);
    expect(collision.input).toBeNull();
    expect(collision.error).toContain("fs_tools");

    // HTTP validation
    const httpDraft = {
      ...createEmptyMcpServerDraft(),
      name: "docs",
      transport: "http" as const,
      url: "https://mcp.example.com/mcp",
      exposure: "deferred" as const,
      headers: [{ id: "h1", key: "Authorization", value: "Bearer ${DOCS_TOKEN}" }],
    };
    const okHttp = buildSaveMcpServerInput(httpDraft, []);
    expect(okHttp.error).toBeNull();
    expect(okHttp.input).toMatchObject({
      name: "docs",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      exposure: "deferred",
      headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
    });

    const badHttp = buildSaveMcpServerInput(
      { ...httpDraft, url: "ftp://example.com" },
      []
    );
    expect(badHttp.input).toBeNull();
    expect(badHttp.error).toBeTruthy();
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
    expect(draft.hasOAuth).toBe(true);
    expect(draft.toolExposureCount).toBe(2);
    expect(formatMcpEndpoint(server)).toBe("https://api.githubcopilot.com/mcp/");
    expect(filterMcpServers([server], "copilot")).toHaveLength(1);
    expect(filterMcpServers([server], "nonexistent")).toHaveLength(0);
  });

  it("renders Skills and MCP tabs in SettingsView without explanatory copy", () => {
    const sampleSettings: AppSettings = {
      defaultUpstreamProxyMode: "system",
      defaultUpstreamProxyUrl: null,
      defaultApprovalMode: "smart",
      smartApprovalModel: null,
      sidecarIdleTimeoutSec: 300,
      autoCheckUpdates: true,
      includePrereleaseUpdates: false,
      themeMode: "dark",
      sidebarProjectMode: "all",
      notifyOnApproval: true,
      notifyOnCompletion: true,
    };

    const baseProps = {
      onChangeTab: () => {},
      settings: sampleSettings,
      models: [],
      modelCatalog: new Map(),
      builtinModels: [],
      modelSettings: { builtinProviders: {}, customProviders: [] },
      onRefreshModels: async () => {},
      onSaveModels: async () => ({ builtinProviders: {}, customProviders: [] }),
      skillsRevision: 0,
      onGetSkillsOverview: async () => ({
        marisaSkillsDir: "~/.marisa/skills",
        piSkillsDir: "~/.pi/agent/skills",
        skills: [],
        extraPaths: [],
        diagnostics: [],
      }),
      onReadSkillContent: async () => ({
        id: "",
        filePath: "",
        content: "",
        editable: false,
      }),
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
        configPath: "~/.pi/agent/mcp.json",
        exists: false,
        servers: [],
        errors: [],
        rawJson: '{\n  "mcpServers": {}\n}\n',
      }),
      onSaveMcpServer: async () => ({
        configPath: "",
        exists: false,
        servers: [],
        errors: [],
        rawJson: "",
      }),
      onDeleteMcpServer: async () => ({
        configPath: "",
        exists: false,
        servers: [],
        errors: [],
        rawJson: "",
      }),
      onSetMcpServerEnabled: async () => ({
        configPath: "",
        exists: false,
        servers: [],
        errors: [],
        rawJson: "",
      }),
      onImportMcpJson: async () => ({
        configPath: "",
        exists: false,
        servers: [],
        errors: [],
        rawJson: "",
      }),
      onTestMcpServer: async () => ({
        name: "demo",
        status: "connected" as const,
        tools: [],
        hasResources: false,
        durationMs: 10,
      }),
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
    };

    const skillsHtml = renderToStaticMarkup(
      React.createElement(SettingsView, { ...baseProps, activeTab: "skills" })
    );
    expect(skillsHtml).toContain("Skills");
    expect(skillsHtml).toContain("MCP");
    expect(skillsHtml).toContain("新建 Skill");
    expect(skillsHtml).toContain("自定义目录");
    expect(skillsHtml).toContain("搜索 Skill");

    const mcpHtml = renderToStaticMarkup(
      React.createElement(SettingsView, { ...baseProps, activeTab: "mcp" })
    );
    expect(mcpHtml).toContain("新增服务器");
    expect(mcpHtml).toContain("JSON 配置");
    expect(mcpHtml).toContain("搜索 MCP");
  });
});
