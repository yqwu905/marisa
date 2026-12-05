import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Server,
  Settings,
  Sparkles,
} from "lucide-react";
import type {
  AppSettings,
  ImportSshServersResult,
  ModelCatalogItem,
  ModelSettings,
  ProxyMode,
  SaveModelSettingsInput,
  SidebarProjectMode,
  SshConfigDiscoveryResult,
  SshImportConflictStrategy,
  SshServer,
  SshServerInput,
  ThemeMode,
  UpdateState,
} from "@marisa/shared";
import { ModelPicker } from "./ModelPicker";
import { ApprovalModePicker } from "./OptionPicker";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import { SshServersPanel } from "./SshServersPanel";
import type { ModelOption } from "../lib/modelOptions";
import {
  beginPendingInstantPatch,
  extractGeneralDraft,
  finishPendingInstantPatch,
  hasUnsavedGeneralDraft,
  hasUnsavedUpdateDraft,
  mergeGeneralDraftOnSettingsChange,
  resolveInstantValue,
  type GeneralSettingsDraft,
  type InstantSettingsPatch,
  type PendingInstantMap,
} from "../lib/settingsDraft";

export type SettingsTabId = "general" | "models" | "ssh";

interface SettingsViewProps {
  activeTab: SettingsTabId;
  onChangeTab: (tab: SettingsTabId) => void;
  settings: AppSettings;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  builtinModels: ModelCatalogItem[];
  modelSettings: ModelSettings;
  onRefreshModels: () => Promise<void>;
  onSaveModels: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  updateState: UpdateState | null;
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
  activeTab,
  onChangeTab,
  settings,
  models,
  modelCatalog,
  builtinModels,
  modelSettings,
  onSaveModels,
  onRefreshModels,
  updateState,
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
  const [form, setForm] = useState<GeneralSettingsDraft>(() =>
    extractGeneralDraft(settings)
  );
  const [pendingInstant, setPendingInstant] = useState<PendingInstantMap>({});
  const prevSettingsRef = useRef<AppSettings>(settings);
  const instantSeqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const prev = prevSettingsRef.current;
    prevSettingsRef.current = settings;
    setForm((draft) => mergeGeneralDraftOnSettingsChange(draft, prev, settings));
  }, [settings]);

  const hasUnsavedGeneral = hasUnsavedGeneralDraft(form, settings);
  const hasUnsavedUpdateConfig = hasUnsavedUpdateDraft(form, settings);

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
    setSaving(true);
    setSavedNotice(false);
    try {
      await onSaveSettings({
        defaultApprovalMode: form.defaultApprovalMode,
        smartApprovalModel: form.smartApprovalModel,
        defaultUpstreamProxyMode: form.defaultUpstreamProxyMode,
        defaultUpstreamProxyUrl: form.defaultUpstreamProxyUrl,
        sidecarIdleTimeoutSec: form.sidecarIdleTimeoutSec,
        autoCheckUpdates: form.autoCheckUpdates,
        includePrereleaseUpdates: form.includePrereleaseUpdates,
      });
      setSaveFailed(false);
      setSavedNotice(true);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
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
    { id: "ssh", label: "SSH 服务器", icon: <Server className="h-4 w-4" /> },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 bg-[var(--bg)]">
      {/* Left Settings Category Nav */}
      <nav
        aria-label="设置分类"
        className="w-44 shrink-0 space-y-1 border-r border-[var(--border)] bg-[var(--bg-drawer)] p-3"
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
                      <span className="text-[13px] font-medium text-[var(--fg)]">
                        上游代理
                      </span>
                      <select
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
                        <option value="custom">自定义</option>
                      </select>
                    </div>

                    {form.defaultUpstreamProxyMode === "custom" && (
                      <div className="flex items-center justify-between gap-4 px-4 py-3">
                        <span className="text-[13px] font-medium text-[var(--fg)]">
                          代理 URL
                        </span>
                        <input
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

                {/* Software Update */}
                <section className="space-y-2">
                  <h3 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                    软件更新
                  </h3>
                  <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                      <div className="flex flex-wrap items-center gap-2 text-[13px]">
                        <span className="font-medium text-[var(--fg)]">版本</span>
                        <span className="font-mono-code rounded-[5px] bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--fg-2)]">
                          v{updateState?.currentVersion ?? "0.4.0"}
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
                disabled={saving || (!hasUnsavedGeneral && !saveFailed)}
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
