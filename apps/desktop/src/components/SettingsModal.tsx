import React, { useState } from "react";
import {
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Settings,
  X,
} from "lucide-react";
import type {
  AppSettings,
  ApprovalMode,
  ModelCatalogItem,
  ModelSettings,
  SaveModelSettingsInput,
  ProxyMode,
  UpdateState,
} from "@marisa/shared";

import { ModelPicker } from "./ModelPicker";
import { ModelSettingsPanel } from "./ModelSettingsPanel";
import type { ModelOption } from "../lib/modelOptions";

interface SettingsModalProps {
  settings: AppSettings;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  builtinModels: ModelCatalogItem[];
  modelSettings: ModelSettings;
  onSaveModels: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  updateState: UpdateState | null;
  onClose: () => void;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
  onCheckForUpdates: () => Promise<void>;
  onOpenUpdateModal: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  models,
  modelCatalog,
  builtinModels,
  modelSettings,
  onSaveModels,
  updateState,
  onClose,
  onSave,
  onCheckForUpdates,
  onOpenUpdateModal,
}) => {
  const [form, setForm] = useState<AppSettings>({ ...settings });
  const [checking, setChecking] = useState(false);
  const [tab, setTab] = useState<"general" | "models">("general");

  const hasUnsavedUpdateConfig =
    form.defaultUpstreamProxyMode !== settings.defaultUpstreamProxyMode ||
    (form.defaultUpstreamProxyUrl ?? "") !==
      (settings.defaultUpstreamProxyUrl ?? "") ||
    form.autoCheckUpdates !== settings.autoCheckUpdates ||
    form.includePrereleaseUpdates !== settings.includePrereleaseUpdates;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSave(form);
    onClose();
  };

  const handleManualCheck = async () => {
    setChecking(true);
    try {
      if (hasUnsavedUpdateConfig) {
        await onSave({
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className={`flex max-h-[90vh] w-full flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl ${tab === "models" ? "h-[730px] max-w-2xl" : "max-w-lg"}`}>
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Settings className="h-5 w-5 text-indigo-400" />
            <h2 className="text-[16px] font-semibold text-zinc-100">全局设置</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav aria-label="设置分类" className="flex gap-4 border-b border-zinc-800 px-5 text-[13px] font-medium">
          {([["general", "通用"], ["models", "模型与 Provider"]] as const).map(([id, name]) => (
            <button type="button" key={id} onClick={() => setTab(id)} aria-pressed={tab === id}
              className={`border-b-2 py-2.5 ${tab === id ? "border-indigo-400 text-indigo-200" : "border-transparent text-zinc-400 hover:text-zinc-200"}`}>
              {name}
            </button>
          ))}
        </nav>

        <div className={tab === "models" ? "flex min-h-0 flex-1" : "hidden"}>
          <ModelSettingsPanel settings={modelSettings} catalog={builtinModels} onSave={onSaveModels} onClose={onClose} />
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className={tab === "general" ? "flex-1 space-y-4 overflow-y-auto p-5 text-[13px]" : "hidden"}
        >
          <label className="block space-y-1.5">
            <span className="font-medium text-zinc-300">默认工具审批模式</span>
            <select
              value={form.defaultApprovalMode}
              onChange={(e) =>
                setForm({
                  ...form,
                  defaultApprovalMode: e.target.value as ApprovalMode,
                })
              }
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100"
            >
              <option value="smart">模型智能审批（参考 Codex Auto Mode）</option>
              <option value="auto">自动执行</option>
              <option value="ask">人工逐条审批</option>
            </select>
          </label>

          <div className="space-y-1.5">
            <span className="font-medium text-zinc-300">模型智能审批专用判定模型</span>
            <ModelPicker
              models={models}
              current={modelCatalog.get(form.smartApprovalModel ?? "")}
              value={form.smartApprovalModel ?? ""}
              onChange={value => setForm({ ...form, smartApprovalModel: value || null })}
              defaultLabel="复用当前会话模型"
              label="智能审批模型"
              className="w-full px-3 py-2 text-[13.5px]"
            />
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <label className="space-y-1.5">
              <span className="font-medium text-zinc-300">默认上游出口代理模式</span>
              <select
                value={form.defaultUpstreamProxyMode}
                onChange={(e) =>
                  setForm({
                    ...form,
                    defaultUpstreamProxyMode: e.target.value as ProxyMode,
                  })
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100"
              >
                <option value="direct">直连</option>
                <option value="system">继承系统代理</option>
                <option value="custom">自定义代理 URL</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="font-medium text-zinc-300">本地 Pi Sidecar 空闲休眠（秒）</span>
              <input
                type="number"
                min={30}
                max={3600}
                value={form.sidecarIdleTimeoutSec}
                onChange={(e) =>
                  setForm({
                    ...form,
                    sidecarIdleTimeoutSec: Number(e.target.value) || 300,
                  })
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100"
              />
            </label>
          </div>

          {form.defaultUpstreamProxyMode === "custom" && (
            <label className="block space-y-1.5">
              <span className="font-medium text-zinc-300">默认自定义代理 URL</span>
              <input
                value={form.defaultUpstreamProxyUrl ?? ""}
                onChange={(e) =>
                  setForm({
                    ...form,
                    defaultUpstreamProxyUrl: e.target.value || null,
                  })
                }
                placeholder="http://127.0.0.1:7890"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100"
              />
            </label>
          )}

          {/* GitHub Releases Auto-Update Section */}
          <div className="space-y-3 rounded-xl border border-zinc-800/90 bg-zinc-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-[13.5px] font-medium text-zinc-100">
                  <span>软件更新（GitHub Releases）</span>
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono-code text-[11.5px] text-zinc-300">
                    v{updateState?.currentVersion ?? "0.1.2"}
                  </span>
                </div>
                <div className="mt-1 text-[12px] text-zinc-400">
                  {updateState?.status === "up_to_date" && (
                    <span className="inline-flex items-center gap-1.5 text-emerald-400">
                      <CheckCircle2 className="h-4 w-4" />
                      当前已是最新版本
                    </span>
                  )}
                  {updateState?.status === "available" && updateState.release && (
                    <span className="text-indigo-300">
                      发现新版本 {updateState.release.tagName}
                    </span>
                  )}
                  {updateState?.status === "downloading" && (
                    <span className="text-indigo-300">
                      正在下载更新
                      {updateState.progress?.percent !== null &&
                      updateState.progress?.percent !== undefined
                        ? ` (${Math.round(updateState.progress.percent)}%)`
                        : "..."}
                    </span>
                  )}
                  {updateState?.status === "verifying" && (
                    <span className="text-indigo-300">正在校验更新包 SHA-256...</span>
                  )}
                  {updateState?.status === "ready" && updateState.release && (
                    <span className="text-emerald-300">
                      {updateState.release.tagName} 已就绪，可立即安装
                    </span>
                  )}
                  {updateState?.status === "installing" && (
                    <span className="text-emerald-300">正在启动安装程序...</span>
                  )}
                  {updateState?.status === "error" && (
                    <span className="text-rose-300">
                      {updateState.error || "更新检查失败"}
                    </span>
                  )}
                  {(!updateState ||
                    updateState.status === "idle" ||
                    updateState.status === "checking") && (
                    <span>
                      仓库：{updateState?.repository ?? "yqwu905/marisa"}（复用上方代理配置）
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                {hasActionableUpdate && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenUpdateModal();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600/90 px-3 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-indigo-500"
                  >
                    <ArrowUpCircle className="h-4 w-4" />
                    查看更新
                  </button>
                )}
                <button
                  type="button"
                  disabled={isChecking}
                  onClick={() => void handleManualCheck()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[12.5px] text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isChecking ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="h-4 w-4" />
                  )}
                  {isChecking
                    ? "检查中..."
                    : hasUnsavedUpdateConfig
                      ? "保存并检查"
                      : "检查更新"}
                </button>
              </div>
            </div>

            {hasUnsavedUpdateConfig && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-[12px] text-amber-200">
                代理或更新通道配置已修改，点击「保存并检查」会先保存代理与更新设置再检测最新版本。
              </div>
            )}

            <div className="space-y-2.5 border-t border-zinc-800/80 pt-3">
              <label className="flex cursor-pointer items-center justify-between gap-2 text-zinc-200">
                <span>启动时自动检测 GitHub 新版本</span>
                <input
                  type="checkbox"
                  checked={form.autoCheckUpdates}
                  onChange={(e) =>
                    setForm({ ...form, autoCheckUpdates: e.target.checked })
                  }
                  className="h-4 w-4 accent-indigo-500"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2 text-zinc-200">
                <span>接收预发布版本（Pre-release）</span>
                <input
                  type="checkbox"
                  checked={form.includePrereleaseUpdates}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      includePrereleaseUpdates: e.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-indigo-500"
                />
              </label>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-[13px] font-medium text-white hover:bg-indigo-500"
            >
              保存设置
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
