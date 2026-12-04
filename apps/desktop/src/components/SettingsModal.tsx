import React, { useState } from "react";
import { Settings, X } from "lucide-react";
import type {
  AppSettings,
  ApprovalMode,
  ModelCatalogItem,
  ProxyMode,
} from "@marisa/shared";

interface SettingsModalProps {
  settings: AppSettings;
  models: ModelCatalogItem[];
  onClose: () => void;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  models,
  onClose,
  onSave,
}) => {
  const [form, setForm] = useState<AppSettings>({ ...settings });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSave(form);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-indigo-400" />
            <h2 className="text-[14.5px] font-semibold text-zinc-100">全局设置</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5 text-[12px]">
          <label className="block space-y-1">
            <span className="text-zinc-400">默认工具审批模式</span>
            <select
              value={form.defaultApprovalMode}
              onChange={(e) =>
                setForm({
                  ...form,
                  defaultApprovalMode: e.target.value as ApprovalMode,
                })
              }
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            >
              <option value="smart">模型智能审批（参考 Codex Auto Mode）</option>
              <option value="auto">自动执行</option>
              <option value="ask">人工逐条审批</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-zinc-400">
              模型智能审批专用判定模型（建议选用快速低延迟模型，留空则复用当前会话模型）
            </span>
            <select
              value={form.smartApprovalModel ?? ""}
              onChange={(e) =>
                setForm({ ...form, smartApprovalModel: e.target.value || null })
              }
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            >
              <option value="">复用当前会话模型</option>
              {models.map((m) => (
                <option key={m.fullId} value={m.fullId}>
                  {m.fullId}
                </option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-zinc-400">默认上游出口代理模式</span>
              <select
                value={form.defaultUpstreamProxyMode}
                onChange={(e) =>
                  setForm({
                    ...form,
                    defaultUpstreamProxyMode: e.target.value as ProxyMode,
                  })
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
              >
                <option value="direct">直连</option>
                <option value="system">继承系统代理</option>
                <option value="custom">自定义代理 URL</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-zinc-400">本地 Pi Sidecar 空闲休眠（秒）</span>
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
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100"
              />
            </label>
          </div>

          {form.defaultUpstreamProxyMode === "custom" && (
            <label className="block space-y-1">
              <span className="text-zinc-400">默认自定义代理 URL</span>
              <input
                value={form.defaultUpstreamProxyUrl ?? ""}
                onChange={(e) =>
                  setForm({
                    ...form,
                    defaultUpstreamProxyUrl: e.target.value || null,
                  })
                }
                placeholder="http://127.0.0.1:7890"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100"
              />
            </label>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-zinc-300 hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-1.5 font-medium text-white hover:bg-indigo-500"
            >
              保存设置
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
