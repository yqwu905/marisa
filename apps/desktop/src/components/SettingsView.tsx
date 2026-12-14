import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpCircle,
  MessagesSquare,
  UserRoundCog,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Loader2,
  Plug,
  Puzzle,
  RefreshCw,
  Server,
  Settings,
  Sparkles,
} from "lucide-react";
import type {
  AppSettings,
  CreateSkillInput,
  ImportMcpJsonInput,
  ImportSshServersResult,
  ManagedSkillItem,
  McpConnectionTestResult,
  McpSettingsOverview,
  ModelCatalogItem,
  ModelSettings,
  ProxyMode,
  SaveMcpServerInput,
  SaveModelSettingsInput,
  SaveSkillPathsInput,
  SetMcpServerEnabledInput,
  SetSkillEnabledInput,
  SidebarProjectMode,
  SkillFileContent,
  SkillsOverview,
  SshConfigDiscoveryResult,
  SshImportConflictStrategy,
  SshServer,
  SshServerInput,
  TestMcpServerInput,
  ThemeMode,
  UpdateSkillInput,
  UpdateState,
  UpdateWebHostConfigInput,
  WebHostStatus,
  WebSearchProvider,
} from "@marisa/shared";
import { invokeCmd, isWebHostRuntime } from "../lib/tauri";
import { copyText } from "../lib/browserCompat";
import { GlobalAgentsPanel } from "./GlobalAgentsPanel";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { ModelPicker } from "./ModelPicker";
import { ApprovalModePicker } from "./OptionPicker";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import { PluginsPanel } from "./PluginsPanel";
import { SkillsPanel } from "./SkillsPanel";
import { SshServersPanel } from "./SshServersPanel";
import type { ModelOption } from "../lib/modelOptions";
import {
  beginPendingInstantPatch,
  buildWebHostConfigInput,
  buildWebHostStopInput,
  extractGeneralDraft,
  extractWebHostDraft,
  finishPendingInstantPatch,
  hasUnsavedGeneralDraft,
  hasUnsavedUpdateDraft,
  hasUnsavedWebHostDraft,
  mergeGeneralDraftOnSettingsChange,
  mergeWebHostDraftOnStatusChange,
  reconcileWebHostDraftAfterSave,
  resolveInstantValue,
  type GeneralSettingsDraft,
  type InstantSettingsPatch,
  type PendingInstantMap,
  type WebHostDraft,
} from "../lib/settingsDraft";

import type { Context as PanelContext } from "./panels/shared";
import { ChannelSettings } from "./panels/Channels";
import { Roles } from "./panels/Roles";

export type SettingsTabId = "general" | "models" | "agents" | "skills" | "mcp" | "plugins" | "ssh" | "roles" | "channels";

interface SettingsViewProps {
  panelContext?: PanelContext;
  sessionsByProject?: Record<string, PanelContext["sessions"]>;
  foldersByProject?: Record<string, PanelContext["folders"]>;
  activeTab: SettingsTabId;
  onChangeTab: (tab: SettingsTabId) => void;
  settings: AppSettings;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  builtinModels: ModelCatalogItem[];
  modelSettings: ModelSettings;
  onRefreshModels: () => Promise<void>;
  onSaveModels: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  skillsRevision: number;
  onGetSkillsOverview: () => Promise<SkillsOverview>;
  onReadSkillContent: (
    id: string,
    relativePath?: string | null
  ) => Promise<SkillFileContent>;
  onCreateSkill: (input: CreateSkillInput) => Promise<ManagedSkillItem>;
  onUpdateSkill: (input: UpdateSkillInput) => Promise<ManagedSkillItem>;
  onDeleteSkill: (id: string) => Promise<boolean>;
  onSetSkillEnabled: (input: SetSkillEnabledInput) => Promise<SkillsOverview>;
  onSaveSkillExtraPaths: (input: SaveSkillPathsInput) => Promise<SkillsOverview>;
  mcpRevision: number;
  onGetMcpSettings: () => Promise<McpSettingsOverview>;
  onSaveMcpServer: (input: SaveMcpServerInput) => Promise<McpSettingsOverview>;
  onDeleteMcpServer: (name: string) => Promise<McpSettingsOverview>;
  onSetMcpServerEnabled: (
    input: SetMcpServerEnabledInput
  ) => Promise<McpSettingsOverview>;
  onImportMcpJson: (input: ImportMcpJsonInput) => Promise<McpSettingsOverview>;
  onTestMcpServer: (input: TestMcpServerInput) => Promise<McpConnectionTestResult>;
  updateState: UpdateState | null;
  webHostStatus?: WebHostStatus | null;
  onSaveWebHostConfig?: (input: UpdateWebHostConfigInput) => Promise<WebHostStatus>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onCheckForUpdates: () => Promise<void>;
  onOpenUpdateModal: () => void;
  servers: SshServer[];
  onCreateServer: (input: SshServerInput) => Promise<SshServer>;
  onUpdateServer: (id: string, input: Partial<SshServerInput>) => Promise<SshServer>;
  onDeleteServer: (id: string) => Promise<void>;
  onConnectServer: (id: string) => Promise<SshServer>;
  onDisconnectServer: (id: string) => Promise<SshServer>;
  onDeployServer: (id: string, force?: boolean) => Promise<SshServer>;
  onDiscoverSshConfig: () => Promise<SshConfigDiscoveryResult>;
  onImportSshConfig: (
    inputs: SshServerInput[],
    conflictStrategy?: SshImportConflictStrategy,
    overwritePolicy?: boolean
  ) => Promise<ImportSshServersResult>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  panelContext,
  sessionsByProject = {},
  foldersByProject = {},
  activeTab,
  onChangeTab,
  settings,
  models,
  modelCatalog,
  builtinModels,
  modelSettings,
  onSaveModels,
  onRefreshModels,
  skillsRevision,
  onGetSkillsOverview,
  onReadSkillContent,
  onCreateSkill,
  onUpdateSkill,
  onDeleteSkill,
  onSetSkillEnabled,
  onSaveSkillExtraPaths,
  mcpRevision,
  onGetMcpSettings,
  onSaveMcpServer,
  onDeleteMcpServer,
  onSetMcpServerEnabled,
  onImportMcpJson,
  onTestMcpServer,
  updateState,
  webHostStatus = null,
  onSaveWebHostConfig,
  onSaveSettings,
  onCheckForUpdates,
  onOpenUpdateModal,
  servers,
  onCreateServer,
  onUpdateServer,
  onDeleteServer,
  onConnectServer,
  onDisconnectServer,
  onDeployServer,
  onDiscoverSshConfig,
  onImportSshConfig,
}) => {
  const webMode = isWebHostRuntime();
  const [form, setForm] = useState<GeneralSettingsDraft>(() =>
    extractGeneralDraft(settings)
  );
  const [webHostForm, setWebHostForm] = useState<WebHostDraft>(() =>
    extractWebHostDraft(webHostStatus)
  );
  const [pendingInstant, setPendingInstant] = useState<PendingInstantMap>({});
  const prevSettingsRef = useRef<AppSettings>(settings);
  const prevWebHostRef = useRef<WebHostStatus | null>(webHostStatus);
  const webHostStatusRef = useRef<WebHostStatus | null>(webHostStatus);
  webHostStatusRef.current = webHostStatus;
  const webHostBusyRef = useRef(false);
  const instantSeqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [generalSaveFailed, setGeneralSaveFailed] = useState(false);
  const [webHostSaveFailed, setWebHostSaveFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [webHostBusy, setWebHostBusy] = useState(false);
  const [showWebHostPassword, setShowWebHostPassword] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  useEffect(() => {
    const prev = prevSettingsRef.current;
    prevSettingsRef.current = settings;
    setForm((draft) => mergeGeneralDraftOnSettingsChange(draft, prev, settings));
  }, [settings]);

  useEffect(() => {
    const prev = prevWebHostRef.current;
    prevWebHostRef.current = webHostStatus;
    setWebHostForm((draft) =>
      mergeWebHostDraftOnStatusChange(draft, prev, webHostStatus)
    );
  }, [webHostStatus]);

  const showWebHostSection = !webMode && Boolean(onSaveWebHostConfig);
  const hasUnsavedGeneral = hasUnsavedGeneralDraft(form, settings);
  const hasUnsavedWebHost =
    showWebHostSection && hasUnsavedWebHostDraft(webHostForm, webHostStatus);
  const hasUnsavedUpdateConfig = hasUnsavedUpdateDraft(form, settings);
  const hasUnsavedAny = hasUnsavedGeneral || hasUnsavedWebHost;

  const webSearchProvider = resolveInstantValue(settings, pendingInstant, "webSearchProvider", null);
  const effectiveThemeMode = resolveInstantValue(
    settings,
    pendingInstant,
    "themeMode",
    "dark"
  );
  const effectiveSidebarProjectMode = resolveInstantValue(
    settings,
    pendingInstant,
    "sidebarProjectMode",
    "all"
  );
  const effectiveNotifyOnApproval = resolveInstantValue(
    settings,
    pendingInstant,
    "notifyOnApproval",
    true
  );
  const effectiveNotifyOnCompletion = resolveInstantValue(
    settings,
    pendingInstant,
    "notifyOnCompletion",
    true
  );

  const handleSaveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || webHostBusyRef.current) return;
    setSaving(true);
    setSavedNotice(false);
    let anyFailed = false;
    try {
      if (hasUnsavedGeneral || generalSaveFailed) {
        try {
          await onSaveSettings({
            defaultApprovalMode: form.defaultApprovalMode,
            smartApprovalModel: form.smartApprovalModel,
            defaultUpstreamProxyMode: form.defaultUpstreamProxyMode,
            defaultUpstreamProxyUrl: form.defaultUpstreamProxyUrl,
            proxyNoProxy: form.proxyNoProxy,
            verifySsl: form.verifySsl,
            sidecarIdleTimeoutSec: form.sidecarIdleTimeoutSec,
            autoCheckUpdates: form.autoCheckUpdates,
            includePrereleaseUpdates: form.includePrereleaseUpdates,
          });
          setGeneralSaveFailed(false);
        } catch {
          setGeneralSaveFailed(true);
          anyFailed = true;
        }
      }
      if (
        showWebHostSection &&
        onSaveWebHostConfig &&
        (hasUnsavedWebHost || webHostSaveFailed)
      ) {
        webHostBusyRef.current = true;
        setWebHostBusy(true);
        const submittedDraft: WebHostDraft = { ...webHostForm };
        try {
          const nextStatus = await onSaveWebHostConfig(
            buildWebHostConfigInput(
              submittedDraft,
              Boolean(webHostStatusRef.current?.enabled)
            )
          );
          setWebHostForm((curr) =>
            reconcileWebHostDraftAfterSave(curr, submittedDraft, nextStatus)
          );
          setWebHostSaveFailed(false);
        } catch {
          setWebHostSaveFailed(true);
          anyFailed = true;
        } finally {
          webHostBusyRef.current = false;
          setWebHostBusy(false);
        }
      }
      if (!anyFailed) {
        setSavedNotice(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleWebHost = async () => {
    if (!onSaveWebHostConfig || webHostBusyRef.current || saving) return;
    const currentStatus = webHostStatusRef.current;
    const nextEnabled = !Boolean(currentStatus?.enabled);
    webHostBusyRef.current = true;
    setWebHostBusy(true);
    setSavedNotice(false);
    try {
      if (!nextEnabled) {
        await onSaveWebHostConfig(buildWebHostStopInput(currentStatus));
        setWebHostSaveFailed(false);
      } else {
        const submittedDraft: WebHostDraft = { ...webHostForm };
        const nextStatus = await onSaveWebHostConfig(
          buildWebHostConfigInput(submittedDraft, true)
        );
        setWebHostForm((curr) =>
          reconcileWebHostDraftAfterSave(curr, submittedDraft, nextStatus)
        );
        setWebHostSaveFailed(false);
      }
    } catch {
      // Error toast & status.lastError handled by store
    } finally {
      webHostBusyRef.current = false;
      setWebHostBusy(false);
    }
  };

  const handleCopyUrl = async (url: string) => {
    if (await copyText(url)) {
      setCopiedUrl(url);
      setTimeout(() => {
        setCopiedUrl((curr) => (curr === url ? null : curr));
      }, 1600);
    }
  };

  const handleInstantPatch = async (patch: InstantSettingsPatch) => {
    const seq = ++instantSeqRef.current;
    setPendingInstant((prev) => beginPendingInstantPatch(prev, patch, seq));
    try {
      await onSaveSettings(patch);
    } catch {
      // Error banner is handled by store.updateSettings; finally reverts optimistic state
    } finally {
      setPendingInstant((prev) => finishPendingInstantPatch(prev, patch, seq));
    }
  };

  const handleManualCheck = async () => {
    setChecking(true);
    try {
      if (hasUnsavedUpdateConfig) {
        await onSaveSettings({
          defaultUpstreamProxyMode: form.defaultUpstreamProxyMode,
          defaultUpstreamProxyUrl: form.defaultUpstreamProxyUrl,
          proxyNoProxy: form.proxyNoProxy,
          verifySsl: form.verifySsl,
          autoCheckUpdates: form.autoCheckUpdates,
          includePrereleaseUpdates: form.includePrereleaseUpdates,
        });
      }
      await onCheckForUpdates();
    } finally {
      setChecking(false);
    }
  };

  const isChecking = checking || updateState?.status === "checking";
  const hasActionableUpdate =
    updateState &&
    (updateState.status === "available" ||
      updateState.status === "downloading" ||
      updateState.status === "verifying" ||
      updateState.status === "ready" ||
      updateState.status === "installing");

  const navItems: Array<{
    id: SettingsTabId;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: "general", label: "通用", icon: <Settings className="h-4 w-4" /> },
    { id: "models", label: "模型配置", icon: <Sparkles className="h-4 w-4" /> },
    { id: "agents", label: "AGENTS.md", icon: <FileText className="h-4 w-4" /> },
    { id: "roles", label: "Agent 角色", icon: <UserRoundCog className="h-4 w-4" /> },
    { id: "channels", label: "IM 通道", icon: <MessagesSquare className="h-4 w-4" /> },
    { id: "plugins", label: "插件", icon: <Puzzle className="h-4 w-4" /> },
    { id: "skills", label: "Skills", icon: <BookOpen className="h-4 w-4" /> },
    { id: "mcp", label: "MCP", icon: <Plug className="h-4 w-4" /> },
    { id: "ssh", label: "SSH 服务器", icon: <Server className="h-4 w-4" /> },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 bg-[var(--bg)]">
      {/* Left Settings Category Nav */}
      <nav
        aria-label="设置分类"
        className="settings-categories w-44 shrink-0 space-y-1 overflow-auto border-r border-[var(--border)] bg-[var(--bg-drawer)] p-3"
      >
        {navItems.map((item) => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeTab(item.id)}
              className={`flex h-9 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-left text-[13px] font-medium transition ${
                active
                  ? "bg-[var(--surface-2)] text-[var(--fg)]"
                  : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Right Settings Content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {activeTab === "general" && (
          <form
            onSubmit={(e) => void handleSaveGeneral(e)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex-1 overflow-y-auto p-6">
              <div className="mx-auto max-w-2xl space-y-6">
                {/* Appearance & Layout */}
                <section className="space-y-2">
                  <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                    外观与布局
                  </h3>
                  <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        主题模式
                      </span>
                      <div className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
                        {(
                          [
                            ["light", "浅色"],
                            ["dark", "深色"],
                            ["system", "系统"],
                          ] as Array<[ThemeMode, string]>
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() =>
                              void handleInstantPatch({ themeMode: mode })
                            }
                            className={`rounded-[6px] px-3 py-1 text-[12px] font-medium transition ${
                              effectiveThemeMode === mode
                                ? "bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                                : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        侧边栏项目显示
                      </span>
                      <div className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
                        {(
                          [
                            ["all", "全部项目"],
                            ["single", "单项目切换"],
                          ] as Array<[SidebarProjectMode, string]>
                        ).map(([mode, label]) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() =>
                              void handleInstantPatch({ sidebarProjectMode: mode })
                            }
                            className={`rounded-[6px] px-3 py-1 text-[12px] font-medium transition ${
                              effectiveSidebarProjectMode === mode
                                ? "bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                                : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Desktop Notifications */}
                {!webMode && (
                  <section className="space-y-2">
                    <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                      桌面通知
                    </h3>
                    <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          审批与确认
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-label="审批与确认"
                          aria-checked={effectiveNotifyOnApproval}
                          onClick={() =>
                            void handleInstantPatch({
                              notifyOnApproval: !effectiveNotifyOnApproval,
                            })
                          }
                          className="orca-switch"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          对话完成
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-label="对话完成"
                          aria-checked={effectiveNotifyOnCompletion}
                          onClick={() =>
                            void handleInstantPatch({
                              notifyOnCompletion: !effectiveNotifyOnCompletion,
                            })
                          }
                          className="orca-switch"
                        />
                      </div>
                    </div>
                  </section>
                )}

                {/* Web Host */}
                {showWebHostSection && (
                  <section className="space-y-2">
                    <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                      网页服务
                    </h3>
                    <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="text-[13px] font-medium text-[var(--fg)]">
                            启用网页服务
                          </span>
                          {webHostStatus?.running ? (
                            <span className="inline-flex items-center gap-1.5 rounded-[5px] bg-[var(--success-bg)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--success-text)]">
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                              运行中
                              {webHostStatus.connectedClients > 0
                                ? ` · ${webHostStatus.connectedClients}`
                                : ""}
                            </span>
                          ) : webHostStatus?.lastError ? (
                            <span className="truncate text-[12px] text-[var(--danger)]">
                              {webHostStatus.lastError}
                            </span>
                          ) : (
                            <span className="text-[12px] text-[var(--fg-3)]">
                              已停止
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-label="启用网页服务"
                          aria-checked={Boolean(webHostStatus?.enabled)}
                          disabled={webHostBusy || saving}
                          onClick={() => void handleToggleWebHost()}
                          className="orca-switch"
                        />
                      </div>

                      {webHostStatus?.running && webHostStatus.urls.length > 0 && (
                        <div className="flex items-start justify-between gap-4 px-4 py-3">
                          <span className="pt-1 text-[13px] font-medium text-[var(--fg)]">
                            访问地址
                          </span>
                          <div className="flex flex-col items-end gap-1.5">
                            {webHostStatus.urls.map((url) => (
                              <div
                                key={url}
                                className="flex items-center gap-1.5"
                              >
                                <span className="font-mono-code rounded-[6px] bg-[var(--surface-2)] px-2.5 py-1 text-[12px] text-[var(--fg)]">
                                  {url}
                                </span>
                                <button
                                  type="button"
                                  aria-label={`复制 ${url}`}
                                  onClick={() => void handleCopyUrl(url)}
                                  className="orca-icon-btn h-7 w-7"
                                >
                                  {copiedUrl === url ? (
                                    <Check className="h-3.5 w-3.5 text-[var(--success)]" />
                                  ) : (
                                    <Copy className="h-3.5 w-3.5" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  aria-label={`打开 ${url}`}
                                  onClick={() =>
                                    void invokeCmd("open_external_url", {
                                      url,
                                    }).catch(() => {})
                                  }
                                  className="orca-icon-btn h-7 w-7"
                                >
                                  <ExternalLink className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          监听地址
                        </span>
                        <input
                          list="marisa-web-host-listen-addrs"
                          aria-label="监听地址"
                          value={webHostForm.listenAddr}
                          onChange={(e) => {
                            setSavedNotice(false);
                            setWebHostForm({
                              ...webHostForm,
                              listenAddr: e.target.value,
                              dirtyListenAddr: true,
                            });
                          }}
                          placeholder="127.0.0.1"
                          className="orca-input font-mono-code h-8 w-52 px-2.5 text-[12.5px]"
                        />
                        <datalist id="marisa-web-host-listen-addrs">
                          <option value="127.0.0.1" />
                          <option value="0.0.0.0" />
                          <option value="::1" />
                        </datalist>
                      </div>

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          端口
                        </span>
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          aria-label="端口"
                          value={webHostForm.port === 0 ? "" : webHostForm.port}
                          onChange={(e) => {
                            setSavedNotice(false);
                            const raw = e.target.value;
                            setWebHostForm({
                              ...webHostForm,
                              port: raw === "" ? 0 : Number(raw) || 0,
                              dirtyPort: true,
                            });
                          }}
                          placeholder="14200"
                          className="orca-input font-mono-code h-8 w-28 px-2.5 text-right text-[12.5px]"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          访问密码
                        </span>
                        <div className="flex w-52 items-center gap-1.5">
                          <div className="relative min-w-0 flex-1">
                            <input
                              type={showWebHostPassword ? "text" : "password"}
                              data-context-private
                              aria-label="访问密码"
                              autoComplete="new-password"
                              value={webHostForm.passwordInput}
                              onChange={(e) => {
                                setSavedNotice(false);
                                setWebHostForm({
                                  ...webHostForm,
                                  passwordInput: e.target.value,
                                  clearPassword: false,
                                });
                              }}
                              placeholder={
                                webHostStatus?.hasPassword &&
                                !webHostForm.clearPassword
                                  ? "已设置"
                                  : "未设置"
                              }
                              className="orca-input h-8 w-full pl-2.5 pr-8 text-[12.5px]"
                            />
                            <button
                              type="button"
                              aria-label={
                                showWebHostPassword ? "隐藏密码" : "显示密码"
                              }
                              onClick={() =>
                                setShowWebHostPassword((prev) => !prev)
                              }
                              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--fg-3)] transition hover:text-[var(--fg)]"
                            >
                              {showWebHostPassword ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                          {webHostStatus?.hasPassword &&
                            !webHostForm.clearPassword &&
                            webHostForm.passwordInput.length === 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSavedNotice(false);
                                  setWebHostForm({
                                    ...webHostForm,
                                    passwordInput: "",
                                    clearPassword: true,
                                  });
                                }}
                                className="orca-btn-ghost h-8 shrink-0 px-2.5 text-[12px]"
                              >
                                清除
                              </button>
                            )}
                        </div>
                      </div>
                    </div>
                  </section>
                )}

                {/* Default Policies */}
                <section className="space-y-2">
                  <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                    默认策略
                  </h3>
                  <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        默认审批模式
                      </span>
                      <div className="w-52">
                        <ApprovalModePicker
                          value={form.defaultApprovalMode}
                          label="默认审批模式"
                          className="h-8 w-full text-[12.5px]"
                          onChange={(defaultApprovalMode) => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              defaultApprovalMode,
                            });
                          }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        智能审批判定模型
                      </span>
                      <div className="w-52">
                        <ModelPicker
                          models={models}
                          current={modelCatalog.get(form.smartApprovalModel ?? "")}
                          value={form.smartApprovalModel ?? ""}
                          onChange={(value) => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              smartApprovalModel: value || null,
                            });
                          }}
                          defaultLabel="复用当前会话模型"
                          label="智能审批判定模型"
                          className="h-8 w-full text-[12.5px]"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <label htmlFor="web-search-provider" className="text-[13px] font-medium text-[var(--fg)]">
                        网页搜索
                      </label>
                      <select
                        id="web-search-provider"
                        value={webSearchProvider ?? ""}
                        onChange={(e) => void handleInstantPatch({
                          webSearchProvider: (e.target.value || null) as WebSearchProvider | null,
                        })}
                        className="orca-input h-8 w-52 pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="">关闭</option>
                        <option value="you">You.com</option>
                        <option value="exa">Exa</option>
                        <option value="parallel">Parallel</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        Sidecar 空闲休眠
                      </span>
                      <div className="inline-flex items-center gap-2">
                        <input
                          type="number"
                          min={30}
                          max={3600}
                          value={form.sidecarIdleTimeoutSec}
                          onChange={(e) => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              sidecarIdleTimeoutSec: Number(e.target.value) || 300,
                            });
                          }}
                          className="orca-input font-mono-code h-8 w-24 px-2.5 text-right text-[12.5px]"
                        />
                        <span className="text-[12px] text-[var(--fg-3)]">秒</span>
                      </div>
                    </div>
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                    全局代理
                  </h3>
                  <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <label htmlFor="global-proxy-mode" className="text-[13px] font-medium text-[var(--fg)]">
                        代理模式
                      </label>
                      <select
                        id="global-proxy-mode"
                        value={form.defaultUpstreamProxyMode}
                        onChange={(e) => {
                          setSavedNotice(false);
                          setForm({
                            ...form,
                            defaultUpstreamProxyMode: e.target.value as ProxyMode,
                          });
                        }}
                        className="orca-input h-8 w-52 pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="direct">直连</option>
                        <option value="system">系统代理</option>
                        <option value="custom">手动代理</option>
                      </select>
                    </div>

                    {form.defaultUpstreamProxyMode === "custom" && (
                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <label htmlFor="global-proxy-url" className="text-[13px] font-medium text-[var(--fg)]">
                          代理 URL
                        </label>
                        <input
                          id="global-proxy-url"
                          value={form.defaultUpstreamProxyUrl ?? ""}
                          onChange={(e) => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              defaultUpstreamProxyUrl: e.target.value || null,
                            });
                          }}
                          placeholder="http://127.0.0.1:7890"
                          className="orca-input font-mono-code h-8 w-52 px-2.5 text-[12.5px]"
                        />
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <label htmlFor="global-no-proxy" className="text-[13px] font-medium text-[var(--fg)]">
                        NO_PROXY
                      </label>
                      <input
                        id="global-no-proxy"
                        value={form.proxyNoProxy}
                        onChange={(e) => {
                          setSavedNotice(false);
                          setForm({ ...form, proxyNoProxy: e.target.value });
                        }}
                        placeholder="localhost,.example.com,10.0.0.0/8"
                        className="orca-input font-mono-code h-8 w-52 px-2.5 text-[12.5px]"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <span className="text-[13px] font-medium text-[var(--fg)]">SSL 验证</span>
                      <button
                        type="button"
                        role="switch"
                        aria-label="SSL 验证"
                        aria-checked={form.verifySsl}
                        onClick={() => {
                          setSavedNotice(false);
                          setForm({ ...form, verifySsl: !form.verifySsl });
                        }}
                        className="orca-switch"
                      />
                    </div>
                  </div>
                </section>

                {/* Software Update */}
                {!webMode && (
                  <section className="space-y-2">
                    <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                      软件更新
                    </h3>
                    <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                          <span className="font-medium text-[var(--fg)]">版本</span>
                          <span className="font-mono-code rounded-[5px] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--fg-2)]">
                            v{updateState?.currentVersion ?? "0.7.4"}
                          </span>
                          {updateState?.status === "up_to_date" && (
                            <span className="inline-flex items-center gap-1 text-[12px] text-[var(--success-text)]">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              已是最新
                            </span>
                          )}
                          {updateState?.status === "available" && updateState.release && (
                            <span className="font-mono-code text-[12px] text-[var(--info)]">
                              {updateState.release.tagName}
                            </span>
                          )}
                          {updateState?.status === "downloading" && (
                            <span className="text-[12px] text-[var(--info)]">
                              下载中
                              {updateState.progress?.percent != null
                                ? ` ${Math.round(updateState.progress.percent)}%`
                                : ""}
                            </span>
                          )}
                          {updateState?.status === "verifying" && (
                            <span className="text-[12px] text-[var(--info)]">校验中</span>
                          )}
                          {updateState?.status === "ready" && updateState.release && (
                            <span className="text-[12px] text-[var(--success-text)]">
                              {updateState.release.tagName} 已就绪
                            </span>
                          )}
                          {updateState?.status === "error" && (
                            <span className="text-[12px] text-[var(--danger)]">
                              {updateState.error || "检查失败"}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          {hasActionableUpdate && (
                            <button
                              type="button"
                              onClick={onOpenUpdateModal}
                              className="orca-btn-primary h-8 px-3 text-[12px]"
                            >
                              <ArrowUpCircle className="h-3.5 w-3.5" />
                              查看更新
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isChecking}
                            onClick={() => void handleManualCheck()}
                            className="orca-btn-ghost h-8 px-3 text-[12px]"
                          >
                            {isChecking ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                            {isChecking ? "检查中…" : "检查更新"}
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          自动检查更新
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={form.autoCheckUpdates}
                          onClick={() => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              autoCheckUpdates: !form.autoCheckUpdates,
                            });
                          }}
                          className="orca-switch"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          接收预发布版本
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={form.includePrereleaseUpdates}
                          onClick={() => {
                            setSavedNotice(false);
                            setForm({
                              ...form,
                              includePrereleaseUpdates:
                                !form.includePrereleaseUpdates,
                            });
                          }}
                          className="orca-switch"
                        />
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-[var(--border)] px-6 py-3">
              {savedNotice && (
                <span className="text-[12px] text-[var(--success-text)]">
                  已保存
                </span>
              )}
              <button
                type="submit"
                disabled={
                  saving ||
                  webHostBusy ||
                  (!hasUnsavedAny && !generalSaveFailed && !webHostSaveFailed)
                }
                className="orca-btn-primary h-8 px-4 text-[12.5px]"
              >
                {saving ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        )}

        {activeTab === "models" && (
          <ModelSettingsPanel
            settings={modelSettings}
            catalog={builtinModels}
            onSave={onSaveModels}
            onRefreshModels={onRefreshModels}
          />
        )}

        <GlobalAgentsPanel active={activeTab === "agents"} />

        {panelContext && activeTab === "roles" && (
          <div className="pane settings-module" role="region" aria-label="Agent 角色">
            <Roles ctx={panelContext} />
          </div>
        )}
        {panelContext && activeTab === "channels" && (
          <div className="pane settings-module" role="region" aria-label="IM 通道">
            <ChannelSettings
              ctx={panelContext}
              sessionsByProject={sessionsByProject}
              foldersByProject={foldersByProject}
            />
          </div>
        )}

        {activeTab === "plugins" && <PluginsPanel revision={skillsRevision} />}

        {activeTab === "skills" && (
          <SkillsPanel
            revision={skillsRevision}
            onGetOverview={onGetSkillsOverview}
            onReadContent={onReadSkillContent}
            onCreateSkill={onCreateSkill}
            onUpdateSkill={onUpdateSkill}
            onDeleteSkill={onDeleteSkill}
            onSetSkillEnabled={onSetSkillEnabled}
            onSaveExtraPaths={onSaveSkillExtraPaths}
          />
        )}

        {activeTab === "mcp" && (
          <McpSettingsPanel
            revision={mcpRevision}
            onGetSettings={onGetMcpSettings}
            onSaveServer={onSaveMcpServer}
            onDeleteServer={onDeleteMcpServer}
            onSetServerEnabled={onSetMcpServerEnabled}
            onImportJson={onImportMcpJson}
            onTestServer={onTestMcpServer}
          />
        )}

        {activeTab === "ssh" && (
          <SshServersPanel
            servers={servers}
            settings={settings}
            onCreate={onCreateServer}
            onUpdate={onUpdateServer}
            onDelete={onDeleteServer}
            onConnect={onConnectServer}
            onDisconnect={onDisconnectServer}
            onDeploy={onDeployServer}
            onDiscoverSshConfig={onDiscoverSshConfig}
            onImportSshConfig={onImportSshConfig}
          />
        )}
      </div>
    </div>
  );
};
