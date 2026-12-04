import React, { useState } from "react";
import {
  Plug,
  PowerOff,
  Plus,
  Rocket,
  Server,
  Trash2,
  X,
  Globe,
  Loader2,
} from "lucide-react";
import type {
  ApprovalMode,
  AuthMethod,
  ProxyMode,
  SshServer,
  SshServerInput,
} from "@marisa/shared";

interface ServerManagerModalProps {
  servers: SshServer[];
  onClose: () => void;
  onCreate: (input: SshServerInput) => Promise<SshServer>;
  onUpdate: (id: string, input: Partial<SshServerInput>) => Promise<SshServer>;
  onDelete: (id: string) => Promise<void>;
  onConnect: (id: string) => Promise<SshServer>;
  onDisconnect: (id: string) => Promise<SshServer>;
  onDeploy: (id: string, force?: boolean) => Promise<SshServer>;
}

const emptyForm = (): SshServerInput => ({
  name: "",
  host: "",
  port: 22,
  username: "root",
  authMethod: "key",
  privateKeyPath: "~/.ssh/id_ed25519",
  secret: "",
  notes: "",
  proxyEnabled: true,
  proxyBashEnabled: true,
  upstreamProxyMode: "system",
  upstreamProxyUrl: "",
  defaultApprovalMode: "smart",
});

export const ServerManagerModal: React.FC<ServerManagerModalProps> = ({
  servers,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onConnect,
  onDisconnect,
  onDeploy,
}) => {
  const [editingId, setEditingId] = useState<string | "new" | null>(
    servers.length === 0 ? "new" : null
  );
  const [form, setForm] = useState<SshServerInput>(emptyForm());
  const [busyId, setBusyId] = useState<string | null>(null);

  const startEdit = (srv: SshServer) => {
    setEditingId(srv.id);
    setForm({
      name: srv.name,
      host: srv.host,
      port: srv.port,
      username: srv.username,
      authMethod: srv.authMethod,
      privateKeyPath: srv.privateKeyPath ?? "",
      secret: "",
      notes: srv.notes,
      proxyEnabled: srv.proxyEnabled,
      proxyBashEnabled: srv.proxyBashEnabled,
      upstreamProxyMode: srv.upstreamProxyMode,
      upstreamProxyUrl: srv.upstreamProxyUrl ?? "",
      defaultApprovalMode: srv.defaultApprovalMode,
    });
  };

  const startNew = () => {
    setEditingId("new");
    setForm(emptyForm());
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const payload: SshServerInput = {
      ...form,
      privateKeyPath: form.privateKeyPath?.trim() || null,
      secret: form.secret?.trim() ? form.secret : undefined,
      upstreamProxyUrl: form.upstreamProxyUrl?.trim() || null,
    };
    if (editingId === "new") {
      await onCreate(payload);
    } else if (editingId) {
      await onUpdate(editingId, payload);
    }
    setEditingId(null);
  };

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-sky-400" />
            <h2 className="text-[14.5px] font-semibold text-zinc-100">
              SSH 服务器与反向代理管理
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              添加服务器
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Server List */}
          <div className="w-76 shrink-0 space-y-2 overflow-y-auto border-r border-zinc-800/80 p-3">
            {servers.length === 0 ? (
              <div className="py-8 text-center text-[12px] text-zinc-500">
                尚未添加任何 SSH 服务器
              </div>
            ) : (
              servers.map((srv) => {
                const isBusy = busyId === srv.id;
                const isConnected = srv.status === "connected";
                return (
                  <div
                    key={srv.id}
                    onClick={() => startEdit(srv)}
                    className={`cursor-pointer rounded-xl border p-3 transition ${
                      editingId === srv.id
                        ? "border-indigo-500/60 bg-indigo-500/10"
                        : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-zinc-100">
                        {srv.name}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          isConnected
                            ? "bg-emerald-500/20 text-emerald-300"
                            : srv.status === "error"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-zinc-800 text-zinc-400"
                        }`}
                      >
                        {srv.status}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono-code text-[11px] text-zinc-400">
                      {srv.username}@{srv.host}:{srv.port}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-zinc-500">
                      {srv.proxyEnabled && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
                          <Globe className="h-2.5 w-2.5" />
                          反向代理
                        </span>
                      )}
                      {srv.deployedAgentVersion && (
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
                          Agent v{srv.deployedAgentVersion}
                        </span>
                      )}
                      {srv.os && srv.arch && (
                        <span>
                          {srv.os}/{srv.arch}
                        </span>
                      )}
                    </div>
                    {srv.lastError && (
                      <div className="mt-1.5 truncate text-[11px] text-rose-400" title={srv.lastError}>
                        {srv.lastError}
                      </div>
                    )}

                    <div
                      className="mt-2.5 flex items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isConnected ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runAction(srv.id, () => onDisconnect(srv.id))}
                          className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                        >
                          <PowerOff className="h-3 w-3" />
                          断开
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runAction(srv.id, () => onConnect(srv.id))}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600/90 px-2 py-1 text-[11px] text-white hover:bg-emerald-500"
                        >
                          {isBusy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Plug className="h-3 w-3" />
                          )}
                          连接
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(srv.id, () => onDeploy(srv.id, true))
                        }
                        title="离线 SFTP 推送并部署 marisa-agent"
                        className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
                      >
                        <Rocket className="h-3 w-3" />
                        部署 Agent
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          void onDelete(srv.id);
                          if (editingId === srv.id) setEditingId(null);
                        }}
                        className="ml-auto rounded-md p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Right Server Editor Form */}
          <div className="flex-1 overflow-y-auto p-5">
            {editingId ? (
              <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
                <h3 className="text-[13.5px] font-semibold text-zinc-100">
                  {editingId === "new" ? "新增 SSH 服务器" : "编辑服务器配置"}
                </h3>

                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1 text-[12px]">
                    <span className="text-zinc-400">服务器别名</span>
                    <input
                      required
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder="例如 gpu-a100-lab"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 outline-none focus:border-indigo-500"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-zinc-400">Host / IP</span>
                    <input
                      required
                      value={form.host}
                      onChange={(e) => setForm({ ...form, host: e.target.value })}
                      placeholder="10.24.0.88"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100 outline-none focus:border-indigo-500"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-zinc-400">用户名</span>
                    <input
                      required
                      value={form.username}
                      onChange={(e) => setForm({ ...form, username: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100 outline-none focus:border-indigo-500"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-zinc-400">SSH 端口</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.port}
                      onChange={(e) =>
                        setForm({ ...form, port: Number(e.target.value) || 22 })
                      }
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100 outline-none focus:border-indigo-500"
                    />
                  </label>
                </div>

                {/* Auth */}
                <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5">
                  <div className="text-[12px] font-medium text-zinc-200">
                    认证方式（内置纯 Rust SSH 客户端，凭据严格本机隔离）
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-zinc-400">方式</span>
                      <select
                        value={form.authMethod}
                        onChange={(e) =>
                          setForm({ ...form, authMethod: e.target.value as AuthMethod })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      >
                        <option value="key">SSH 私钥文件</option>
                        <option value="password">密码认证</option>
                      </select>
                    </label>
                    {form.authMethod === "key" ? (
                      <label className="space-y-1 text-[12px]">
                        <span className="text-zinc-400">私钥路径</span>
                        <input
                          value={form.privateKeyPath ?? ""}
                          onChange={(e) =>
                            setForm({ ...form, privateKeyPath: e.target.value })
                          }
                          placeholder="~/.ssh/id_ed25519"
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100"
                        />
                      </label>
                    ) : (
                      <div />
                    )}
                  </div>
                  <label className="block space-y-1 text-[12px]">
                    <span className="text-zinc-400">
                      {form.authMethod === "key"
                        ? "私钥密码（无密码或保持不变请留空）"
                        : "SSH 登录密码（编辑时留空则保持原密码）"}
                    </span>
                    <input
                      type="password"
                      value={form.secret ?? ""}
                      onChange={(e) => setForm({ ...form, secret: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
                    />
                  </label>
                </div>

                {/* Reverse Proxy */}
                <div className="space-y-2.5 rounded-xl border border-sky-500/25 bg-sky-950/15 p-3.5">
                  <div className="text-[12px] font-medium text-sky-200">
                    SSH 反向代理与本地 LLM 网关（适用于无外网服务器）
                  </div>
                  <label className="flex items-center gap-2 text-[12px] text-zinc-200">
                    <input
                      type="checkbox"
                      checked={Boolean(form.proxyEnabled)}
                      onChange={(e) =>
                        setForm({ ...form, proxyEnabled: e.target.checked })
                      }
                    />
                    启用反向隧道将远端 Agent 流量转发回本机（API Key 仅在本机网关注入，不落远端磁盘）
                  </label>
                  <label className="flex items-center gap-2 text-[12px] text-zinc-300">
                    <input
                      type="checkbox"
                      disabled={!form.proxyEnabled}
                      checked={Boolean(form.proxyBashEnabled)}
                      onChange={(e) =>
                        setForm({ ...form, proxyBashEnabled: e.target.checked })
                      }
                    />
                    同时向远端 Bash 子进程注入 HTTP_PROXY / HTTPS_PROXY（支持 pip / git / curl 联网）
                  </label>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-zinc-400">本机上游出口策略</span>
                      <select
                        value={form.upstreamProxyMode}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            upstreamProxyMode: e.target.value as ProxyMode,
                          })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      >
                        <option value="direct">本机直接出网</option>
                        <option value="system">继承本机系统代理</option>
                        <option value="custom">级联自定义本地代理（如 Clash）</option>
                      </select>
                    </label>
                    {form.upstreamProxyMode === "custom" && (
                      <label className="space-y-1 text-[12px]">
                        <span className="text-zinc-400">上游代理 URL</span>
                        <input
                          value={form.upstreamProxyUrl ?? ""}
                          onChange={(e) =>
                            setForm({ ...form, upstreamProxyUrl: e.target.value })
                          }
                          placeholder="http://127.0.0.1:7890"
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono-code text-zinc-100"
                        />
                      </label>
                    )}
                  </div>
                </div>

                {/* Approval & Notes */}
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1 text-[12px]">
                    <span className="text-zinc-400">该服务器默认审批模式</span>
                    <select
                      value={form.defaultApprovalMode}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          defaultApprovalMode: e.target.value as ApprovalMode,
                        })
                      }
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                    >
                      <option value="smart">模型智能审批 (推荐)</option>
                      <option value="ask">严格人工审批</option>
                      <option value="auto">自动执行</option>
                    </select>
                  </label>
                </div>

                <label className="block space-y-1 text-[12px]">
                  <span className="text-zinc-400">
                    服务器备注（将通过 server_get Tool 提供给 Agent，请勿填写密码）
                  </span>
                  <textarea
                    rows={2}
                    value={form.notes ?? ""}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    placeholder="例如：内网 8xA100 训练机，CUDA 12.4，数据盘挂载在 /data"
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100 outline-none focus:border-indigo-500"
                  />
                </label>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-[12px] text-zinc-300 hover:bg-zinc-800"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-indigo-600 px-4 py-1.5 text-[12px] font-medium text-white hover:bg-indigo-500"
                  >
                    保存服务器
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex h-full items-center justify-center text-[12.5px] text-zinc-500">
                点击左侧服务器进行编辑/连接/部署，或点击右上角新增 SSH 服务器
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
