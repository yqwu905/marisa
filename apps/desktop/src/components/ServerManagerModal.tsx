import React, { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileCode2,
  Globe,
  KeyRound,
  Loader2,
  PencilLine,
  Plug,
  PowerOff,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type {
  AppSettings,
  ApprovalMode,
  AuthMethod,
  ImportSshServersResult,
  ProxyMode,
  SshConfigDiscoveryResult,
  SshConfigHostCandidate,
  SshImportConflictStrategy,
  SshServer,
  SshServerInput,
} from "@marisa/shared";

interface ServerManagerModalProps {
  servers: SshServer[];
  settings: AppSettings | null;
  onClose: () => void;
  onCreate: (input: SshServerInput) => Promise<SshServer>;
  onUpdate: (id: string, input: Partial<SshServerInput>) => Promise<SshServer>;
  onDelete: (id: string) => Promise<void>;
  onConnect: (id: string) => Promise<SshServer>;
  onDisconnect: (id: string) => Promise<SshServer>;
  onDeploy: (id: string, force?: boolean) => Promise<SshServer>;
  onDiscoverSshConfig: () => Promise<SshConfigDiscoveryResult>;
  onImportSshConfig: (
    inputs: SshServerInput[],
    conflictStrategy?: SshImportConflictStrategy,
    overwritePolicy?: boolean
  ) => Promise<ImportSshServersResult>;
}

interface ImportDefaults {
  proxyEnabled: boolean;
  proxyBashEnabled: boolean;
  upstreamProxyMode: ProxyMode;
  upstreamProxyUrl: string;
  defaultApprovalMode: ApprovalMode;
}

type RightPanelMode =
  | { kind: "empty" }
  | { kind: "new" }
  | { kind: "edit"; serverId: string }
  | { kind: "import" };

const defaultImportOptions = (settings: AppSettings | null): ImportDefaults => ({
  proxyEnabled: true,
  proxyBashEnabled: true,
  upstreamProxyMode: settings?.defaultUpstreamProxyMode ?? "system",
  upstreamProxyUrl: settings?.defaultUpstreamProxyUrl ?? "",
  defaultApprovalMode: settings?.defaultApprovalMode ?? "smart",
});

const emptyForm = (settings: AppSettings | null): SshServerInput => ({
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
  upstreamProxyMode: settings?.defaultUpstreamProxyMode ?? "system",
  upstreamProxyUrl: settings?.defaultUpstreamProxyUrl ?? "",
  defaultApprovalMode: settings?.defaultApprovalMode ?? "smart",
});

const approvalModeLabel = (mode: ApprovalMode): string => {
  switch (mode) {
    case "smart":
      return "智能审批";
    case "ask":
      return "人工审批";
    case "auto":
      return "自动执行";
  }
};

const proxyModeLabel = (mode: ProxyMode): string => {
  switch (mode) {
    case "direct":
      return "直连出网";
    case "system":
      return "系统代理";
    case "custom":
      return "自定义代理";
  }
};

const shortSourceLabel = (sourceFile: string, configPath: string): string | null => {
  if (!sourceFile || sourceFile === configPath) return null;
  const parts = sourceFile.split(/[\\/]/);
  return parts[parts.length - 1] || sourceFile;
};

const isValidHttpProxyUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
};

/**
 * Only auto-select hosts that are brand-new (no existing alias or endpoint match)
 * and directly usable without missing keys, passwords, or unsupported jump routes.
 */
const isAutoSelectableCandidate = (c: SshConfigHostCandidate): boolean =>
  !c.existingServerIdByName &&
  !c.existingServerNameByEndpoint &&
  !c.proxyJump &&
  !c.proxyCommand &&
  c.authMethod !== "password" &&
  c.warnings.length === 0;

const buildImportInput = (
  candidate: SshConfigHostCandidate,
  defaults: ImportDefaults,
  options: { isOverwrite: boolean; applyDefaultsOnOverwrite: boolean }
): SshServerInput => {
  const base: SshServerInput = {
    name: candidate.alias,
    host: candidate.host,
    port: candidate.port,
    username: candidate.username,
    authMethod: candidate.authMethod,
    privateKeyPath: candidate.privateKeyPath,
  };
  if (options.isOverwrite && !options.applyDefaultsOnOverwrite) {
    // Preserve the existing server's approval floor and reverse-proxy configuration.
    return base;
  }
  return {
    ...base,
    proxyEnabled: defaults.proxyEnabled,
    proxyBashEnabled: defaults.proxyEnabled ? defaults.proxyBashEnabled : false,
    upstreamProxyMode: defaults.upstreamProxyMode,
    upstreamProxyUrl:
      defaults.upstreamProxyMode === "custom"
        ? defaults.upstreamProxyUrl.trim() || null
        : null,
    defaultApprovalMode: defaults.defaultApprovalMode,
  };
};

export const ServerManagerModal: React.FC<ServerManagerModalProps> = ({
  servers,
  settings,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onConnect,
  onDisconnect,
  onDeploy,
  onDiscoverSshConfig,
  onImportSshConfig,
}) => {
  const [panelMode, setPanelMode] = useState<RightPanelMode>(
    servers.length === 0 ? { kind: "new" } : { kind: "empty" }
  );
  const [form, setForm] = useState<SshServerInput>(() => emptyForm(settings));
  const [formError, setFormError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // ~/.ssh/config import state
  const [discovery, setDiscovery] = useState<SshConfigDiscoveryResult | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [selectedAliases, setSelectedAliases] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [conflictStrategy, setConflictStrategy] =
    useState<SshImportConflictStrategy>("skip");
  const [applyDefaultsOnOverwrite, setApplyDefaultsOnOverwrite] = useState(false);
  const [importDefaults, setImportDefaults] = useState<ImportDefaults>(() =>
    defaultImportOptions(settings)
  );
  const [showImportDefaults, setShowImportDefaults] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportSshServersResult | null>(null);
  const discoverSeqRef = useRef(0);
  // Tracks explicit user checkbox decisions (true = manually checked, false = manually unchecked).
  // Aliases not present in this map follow automatic `isAutoSelectableCandidate(c)` evaluation.
  const manualSelectionRef = useRef<Map<string, boolean>>(new Map());

  const editingServerId = panelMode.kind === "edit" ? panelMode.serverId : null;
  const isSnapshotStale = discovering || Boolean(discoverError);

  const startEdit = (srv: SshServer) => {
    setFormError(null);
    setPanelMode({ kind: "edit", serverId: srv.id });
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
    setFormError(null);
    setPanelMode({ kind: "new" });
    setForm(emptyForm(settings));
  };

  const prefillNewFromCandidate = (candidate: SshConfigHostCandidate) => {
    if (isSnapshotStale) return;
    setFormError(null);
    setPanelMode({ kind: "new" });
    setForm({
      name: candidate.alias,
      host: candidate.host,
      port: candidate.port,
      username: candidate.username,
      authMethod: candidate.authMethod,
      privateKeyPath: candidate.privateKeyPath ?? "",
      secret: "",
      notes: "",
      proxyEnabled: importDefaults.proxyEnabled,
      proxyBashEnabled: importDefaults.proxyEnabled
        ? importDefaults.proxyBashEnabled
        : false,
      upstreamProxyMode: importDefaults.upstreamProxyMode,
      upstreamProxyUrl:
        importDefaults.upstreamProxyMode === "custom"
          ? importDefaults.upstreamProxyUrl
          : "",
      defaultApprovalMode: importDefaults.defaultApprovalMode,
    });
  };

  const scanSshConfig = async (options?: {
    resetManualSelections?: boolean;
    preserveImportResult?: boolean;
  }) => {
    const reqId = ++discoverSeqRef.current;
    setDiscovering(true);
    setDiscoverError(null);
    if (!options?.preserveImportResult) {
      setImportResult(null);
    }
    try {
      const res = await onDiscoverSshConfig();
      if (discoverSeqRef.current !== reqId) return;
      if (options?.resetManualSelections) {
        manualSelectionRef.current.clear();
      }
      const availableAliases = new Set(res.hosts.map((h) => h.alias));
      for (const alias of Array.from(manualSelectionRef.current.keys())) {
        if (!availableAliases.has(alias)) {
          manualSelectionRef.current.delete(alias);
        }
      }
      setDiscovery(res);

      const nextSelected = new Set<string>();
      for (const host of res.hosts) {
        const manualChoice = manualSelectionRef.current.get(host.alias);
        if (manualChoice !== undefined) {
          if (manualChoice) {
            nextSelected.add(host.alias);
          }
        } else if (isAutoSelectableCandidate(host)) {
          nextSelected.add(host.alias);
        }
      }
      setSelectedAliases(nextSelected);
    } catch (e) {
      if (discoverSeqRef.current !== reqId) return;
      setDiscoverError(e instanceof Error ? e.message : String(e));
    } finally {
      if (discoverSeqRef.current === reqId) {
        setDiscovering(false);
      }
    }
  };

  const openImportView = () => {
    setPanelMode({ kind: "import" });
    setSearchQuery("");
    void scanSshConfig({ resetManualSelections: !discovery });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSavingForm(true);
    try {
      const payload: SshServerInput = {
        ...form,
        privateKeyPath: form.privateKeyPath?.trim() || null,
        secret: form.secret?.trim() ? form.secret : undefined,
        upstreamProxyUrl:
          form.upstreamProxyMode === "custom"
            ? form.upstreamProxyUrl?.trim() || null
            : null,
      };
      if (panelMode.kind === "new") {
        await onCreate(payload);
      } else if (panelMode.kind === "edit") {
        await onUpdate(panelMode.serverId, payload);
      }
      setPanelMode({ kind: "empty" });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    try {
      await fn();
    } catch {
      // Handled by global store error banner
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (srvId: string) => {
    setBusyId(srvId);
    try {
      await onDelete(srvId);
      if (editingServerId === srvId) {
        setPanelMode({ kind: "empty" });
      }
      if (panelMode.kind === "import") {
        void scanSshConfig({ preserveImportResult: true });
      }
    } catch {
      // Handled by global store error banner
    } finally {
      setBusyId(null);
    }
  };

  const filteredCandidates = useMemo(() => {
    if (!discovery) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return discovery.hosts;
    return discovery.hosts.filter((c) => {
      return (
        c.alias.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        (c.privateKeyPath?.toLowerCase().includes(q) ?? false) ||
        c.sourceFile.toLowerCase().includes(q)
      );
    });
  }, [discovery, searchQuery]);

  const selectedCandidates = useMemo(() => {
    if (!discovery) return [];
    return discovery.hosts.filter((c) => selectedAliases.has(c.alias));
  }, [discovery, selectedAliases]);

  const selectedConflictCount = useMemo(
    () => selectedCandidates.filter((c) => Boolean(c.existingServerIdByName)).length,
    [selectedCandidates]
  );

  const willApplyDefaultsToAnyRow = useMemo(
    () =>
      selectedCandidates.some((c) => {
        const isOverwrite =
          conflictStrategy === "overwrite" && Boolean(c.existingServerIdByName);
        return !isOverwrite || applyDefaultsOnOverwrite;
      }),
    [selectedCandidates, conflictStrategy, applyDefaultsOnOverwrite]
  );

  const customProxyUrlError =
    willApplyDefaultsToAnyRow &&
    importDefaults.proxyEnabled &&
    importDefaults.upstreamProxyMode === "custom" &&
    !isValidHttpProxyUrl(importDefaults.upstreamProxyUrl)
      ? "已启用自定义本地代理，请先填写有效的 http:// 代理地址"
      : null;

  const toggleAlias = (alias: string) => {
    if (isSnapshotStale) return;
    setSelectedAliases((prev) => {
      const next = new Set(prev);
      const nextChecked = !next.has(alias);
      if (nextChecked) next.add(alias);
      else next.delete(alias);
      manualSelectionRef.current.set(alias, nextChecked);
      return next;
    });
  };

  const selectDirectNewVisible = () => {
    if (isSnapshotStale) return;
    setSelectedAliases((prev) => {
      const next = new Set(prev);
      for (const c of filteredCandidates) {
        manualSelectionRef.current.delete(c.alias);
        if (isAutoSelectableCandidate(c)) {
          next.add(c.alias);
        } else {
          next.delete(c.alias);
        }
      }
      return next;
    });
  };

  const selectAllVisible = () => {
    if (isSnapshotStale) return;
    setSelectedAliases((prev) => {
      const next = new Set(prev);
      for (const c of filteredCandidates) {
        next.add(c.alias);
        manualSelectionRef.current.set(c.alias, true);
      }
      return next;
    });
  };

  const clearVisibleSelection = () => {
    if (isSnapshotStale) return;
    if (!searchQuery.trim()) {
      if (discovery) {
        for (const c of discovery.hosts) {
          manualSelectionRef.current.set(c.alias, false);
        }
      }
      setSelectedAliases(new Set());
      return;
    }
    setSelectedAliases((prev) => {
      const next = new Set(prev);
      for (const c of filteredCandidates) {
        next.delete(c.alias);
        manualSelectionRef.current.set(c.alias, false);
      }
      return next;
    });
  };

  const handleBatchImport = async () => {
    if (selectedCandidates.length === 0 || isSnapshotStale || customProxyUrlError) {
      if (customProxyUrlError) {
        setShowImportDefaults(true);
      }
      return;
    }
    setImporting(true);
    setDiscoverError(null);
    setImportResult(null);
    try {
      const effectiveStrategy: SshImportConflictStrategy =
        selectedConflictCount > 0 ? conflictStrategy : "skip";
      const overwritePolicy =
        effectiveStrategy === "overwrite" ? applyDefaultsOnOverwrite : false;
      const inputs = selectedCandidates.map((c) => {
        const isOverwrite =
          effectiveStrategy === "overwrite" && Boolean(c.existingServerIdByName);
        return buildImportInput(c, importDefaults, {
          isOverwrite,
          applyDefaultsOnOverwrite: overwritePolicy,
        });
      });
      const res = await onImportSshConfig(inputs, effectiveStrategy, overwritePolicy);
      setImportResult(res);

      // Immediately clear completed rows before rescanning so that even if the follow-up
      // rescan fails, a subsequent manual rescan never leaves completed rows selected.
      const erroredNames = new Set(res.errors.map((err) => err.name));
      const completedAliases = new Set(
        selectedCandidates
          .map((c) => c.alias)
          .filter((alias) => !erroredNames.has(alias))
      );
      for (const alias of completedAliases) {
        manualSelectionRef.current.set(alias, false);
      }
      setSelectedAliases((prev) => {
        const next = new Set(prev);
        for (const alias of completedAliases) {
          next.delete(alias);
        }
        return next;
      });

      await scanSshConfig({ preserveImportResult: true });
    } catch (err) {
      setDiscoverError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Server className="h-5 w-5 text-sky-400" />
            <h2 className="text-[16px] font-semibold text-zinc-100">
              SSH 服务器与反向代理管理
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openImportView}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-medium transition ${
                panelMode.kind === "import"
                  ? "border-sky-500/60 bg-sky-500/20 text-sky-200"
                  : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-sky-500/50 hover:bg-zinc-800"
              }`}
            >
              <Download className="h-4 w-4 text-sky-400" />
              从 ~/.ssh/config 导入
            </button>
            <button
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-4 w-4" />
              添加服务器
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Server List */}
          <div className="w-80 shrink-0 space-y-2.5 overflow-y-auto border-r border-zinc-800/80 p-3">
            {servers.length === 0 ? (
              <div className="space-y-3 py-8 text-center text-[13px] text-zinc-400">
                <div>尚未添加任何 SSH 服务器</div>
                <button
                  type="button"
                  onClick={openImportView}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-[12.5px] font-medium text-sky-300 hover:bg-sky-500/20"
                >
                  <Download className="h-4 w-4" />
                  导入 ~/.ssh/config
                </button>
              </div>
            ) : (
              servers.map((srv) => {
                const isBusy = busyId === srv.id;
                const isConnected = srv.status === "connected";
                return (
                  <div
                    key={srv.id}
                    onClick={() => startEdit(srv)}
                    className={`cursor-pointer rounded-xl border p-3.5 transition ${
                      editingServerId === srv.id
                        ? "border-indigo-500/60 bg-indigo-500/10"
                        : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[14px] font-semibold text-zinc-100">
                        {srv.name}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          isConnected
                            ? "bg-emerald-500/20 text-emerald-300"
                            : srv.status === "error"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-zinc-800 text-zinc-300"
                        }`}
                      >
                        {srv.status}
                      </span>
                    </div>
                    <div className="mt-1 font-mono-code text-[12px] text-zinc-400">
                      {srv.username}@{srv.host}:{srv.port}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-400">
                      {srv.proxyEnabled && (
                        <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
                          <Globe className="h-3.5 w-3.5" />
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
                      <div
                        className="mt-1.5 truncate text-[12px] text-rose-400"
                        title={srv.lastError}
                      >
                        {srv.lastError}
                      </div>
                    )}

                    <div
                      className="mt-3 flex items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isConnected ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(srv.id, () => onDisconnect(srv.id))
                          }
                          className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[12px] font-medium text-zinc-200 hover:bg-zinc-700"
                        >
                          <PowerOff className="h-4 w-4" />
                          断开
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runAction(srv.id, () => onConnect(srv.id))}
                          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600/90 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-emerald-500"
                        >
                          {isBusy ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Plug className="h-4 w-4" />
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
                        className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[12px] font-medium text-indigo-200 hover:bg-indigo-500/25"
                      >
                        <Rocket className="h-4 w-4" />
                        部署 Agent
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDelete(srv.id)}
                        className="ml-auto rounded-md p-1.5 text-zinc-400 hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Right Pane: Editor Form | ~/.ssh/config Importer | Empty State */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {panelMode.kind === "import" ? (
              <div className="flex min-h-0 flex-1 flex-col">
                {/* Import Header */}
                <div className="flex items-start justify-between gap-3 border-b border-zinc-800/80 px-5 py-3.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <FileCode2 className="h-5 w-5 text-sky-400" />
                      <h3 className="text-[14.5px] font-semibold text-zinc-100">
                        从 SSH Config 导入服务器
                      </h3>
                    </div>
                    <div
                      className="mt-0.5 truncate font-mono-code text-[12px] text-zinc-400"
                      title={discovery?.configPath ?? "~/.ssh/config"}
                    >
                      {discovery?.configPath ?? "~/.ssh/config"}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={discovering}
                    onClick={() => void scanSshConfig()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[12.5px] text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-4 w-4 ${discovering ? "animate-spin" : ""}`}
                    />
                    重新扫描
                  </button>
                </div>

                {/* Banners: Error / Top-level Warnings / Import Result */}
                <div className="space-y-2 px-5 pt-3 empty:hidden">
                  {discoverError && (
                    <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-[13px] text-rose-200">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <span className="min-w-0 flex-1 break-all">
                        {discoverError}
                        {discovery ? "（当前列表可能已过期，请重新扫描后再导入）" : ""}
                      </span>
                    </div>
                  )}

                  {discovery && discovery.warnings.length > 0 && (
                    <div className="space-y-1 rounded-xl border border-amber-500/35 bg-amber-950/25 px-3.5 py-2.5 text-[12.5px] text-amber-200">
                      <div className="flex items-center gap-1.5 font-medium text-amber-300">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        解析提示 ({discovery.warnings.length})
                      </div>
                      <ul className="list-disc space-y-0.5 pl-5 text-amber-200/90">
                        {discovery.warnings.map((w, i) => (
                          <li key={i} className="break-all">
                            {w}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {importResult && (
                    <div
                      className={`space-y-1 rounded-xl border px-3.5 py-2.5 text-[13px] ${
                        importResult.errors.length > 0
                          ? "border-amber-500/40 bg-amber-950/30 text-amber-100"
                          : "border-emerald-500/40 bg-emerald-950/30 text-emerald-100"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <CheckCircle2
                            className={`h-4 w-4 shrink-0 ${
                              importResult.errors.length > 0
                                ? "text-amber-400"
                                : "text-emerald-400"
                            }`}
                          />
                          导入完成：新增 {importResult.created.length} 台
                          {importResult.updated.length > 0
                            ? `，更新 ${importResult.updated.length} 台`
                            : ""}
                          {importResult.skipped.length > 0
                            ? `，跳过 ${importResult.skipped.length} 台`
                            : ""}
                          {importResult.errors.length > 0
                            ? `，失败 ${importResult.errors.length} 台`
                            : ""}
                        </span>
                        <button
                          type="button"
                          onClick={() => setImportResult(null)}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                      {importResult.errors.length > 0 && (
                        <ul className="list-disc space-y-0.5 pl-5 text-[12px] text-rose-300">
                          {importResult.errors.map((err, i) => (
                            <li key={i}>
                              <span className="font-mono-code">{err.name}</span>:{" "}
                              {err.reason}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>

                {/* Main Import Content */}
                {discovering && !discovery ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-[13.5px] text-zinc-400">
                    <Loader2 className="h-6 w-6 animate-spin text-sky-400" />
                    正在读取并解析 ~/.ssh/config...
                  </div>
                ) : discovery && !discovery.exists ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-8 text-center">
                    <FileCode2 className="h-9 w-9 text-zinc-600" />
                    <div className="text-[14px] font-medium text-zinc-200">
                      未找到 SSH 配置文件
                    </div>
                    <div className="max-w-md text-[13px] text-zinc-400">
                      本机路径{" "}
                      <span className="font-mono-code text-zinc-300">
                        {discovery.configPath}
                      </span>{" "}
                      不存在。你可以先创建该文件后再点击重新扫描，或直接手动添加服务器。
                    </div>
                    <button
                      type="button"
                      onClick={startNew}
                      className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-[13px] font-medium text-white hover:bg-indigo-500"
                    >
                      <Plus className="h-4 w-4" />
                      手动添加服务器
                    </button>
                  </div>
                ) : discovery && discovery.hosts.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-8 text-center">
                    <Server className="h-9 w-9 text-zinc-600" />
                    <div className="text-[14px] font-medium text-zinc-200">
                      未发现可导入的具名 Host 条目
                    </div>
                    <div className="max-w-md text-[13px] text-zinc-400">
                      配置文件中仅包含通配符（如{" "}
                      <span className="font-mono-code text-zinc-300">Host *</span>
                      ）或为空。请添加具名 Host 后重新扫描。
                    </div>
                  </div>
                ) : discovery ? (
                  <>
                    {/* Search & Selection Bar */}
                    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-5 py-2.5">
                      <div className="relative min-w-44 flex-1">
                        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-zinc-400" />
                        <input
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="搜索别名、Host、用户名或私钥..."
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pr-3 pl-9 text-[13px] text-zinc-100 outline-none focus:border-sky-500"
                        />
                      </div>
                      <div className="flex items-center gap-1.5 text-[12px]">
                        <button
                          type="button"
                          disabled={isSnapshotStale}
                          onClick={selectDirectNewVisible}
                          title="仅选中新增且无兼容性警告、可直接连接的主机"
                          className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                        >
                          仅选可直连新增
                        </button>
                        <button
                          type="button"
                          disabled={isSnapshotStale}
                          onClick={selectAllVisible}
                          className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          disabled={isSnapshotStale}
                          onClick={clearVisibleSelection}
                          className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
                        >
                          清空
                        </button>
                      </div>
                    </div>

                    {/* Discovered Host List */}
                    <div
                      className={`min-h-0 flex-1 space-y-2 overflow-y-auto px-5 py-3 transition ${
                        isSnapshotStale ? "opacity-60" : ""
                      }`}
                    >
                      {filteredCandidates.length === 0 ? (
                        <div className="py-10 text-center text-[13px] text-zinc-400">
                          没有匹配“{searchQuery}”的 SSH Host
                        </div>
                      ) : (
                        filteredCandidates.map((c) => {
                          const checked = selectedAliases.has(c.alias);
                          const includeLabel = shortSourceLabel(
                            c.sourceFile,
                            discovery.configPath
                          );
                          const hasCaveat =
                            Boolean(c.proxyJump) ||
                            Boolean(c.proxyCommand) ||
                            c.warnings.length > 0;
                          return (
                            <div
                              key={c.alias}
                              onClick={() => toggleAlias(c.alias)}
                              className={`rounded-xl border p-3.5 transition ${
                                isSnapshotStale ? "cursor-not-allowed" : "cursor-pointer"
                              } ${
                                checked
                                  ? "border-sky-500/55 bg-sky-500/8"
                                  : hasCaveat
                                  ? "border-amber-500/25 bg-zinc-900/40 hover:border-amber-500/45"
                                  : "border-zinc-800/90 bg-zinc-900/40 hover:border-zinc-700"
                              }`}
                            >
                              <div className="flex items-start gap-2.5">
                                <input
                                  type="checkbox"
                                  disabled={isSnapshotStale}
                                  checked={checked}
                                  onChange={() => toggleAlias(c.alias)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="mt-1 h-4 w-4 shrink-0 accent-sky-500"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-[14px] font-semibold text-zinc-100">
                                      {c.alias}
                                    </span>
                                    {c.existingServerIdByName && (
                                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-medium text-amber-300">
                                        同名已存在
                                      </span>
                                    )}
                                    {!c.existingServerIdByName &&
                                      c.existingServerNameByEndpoint && (
                                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-medium text-sky-300">
                                          同连接: {c.existingServerNameByEndpoint}
                                        </span>
                                      )}
                                    {c.authMethod === "password" && (
                                      <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[11px] font-medium text-violet-300">
                                        密码认证
                                      </span>
                                    )}
                                    {c.proxyJump && (
                                      <span
                                        className="max-w-44 truncate rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-300"
                                        title={`ProxyJump: ${c.proxyJump}`}
                                      >
                                        ProxyJump: {c.proxyJump}
                                      </span>
                                    )}
                                    {c.proxyCommand && (
                                      <span
                                        className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-300"
                                        title={`ProxyCommand: ${c.proxyCommand}`}
                                      >
                                        ProxyCommand
                                      </span>
                                    )}
                                    {includeLabel && (
                                      <span
                                        className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono-code text-[11px] text-zinc-400"
                                        title={c.sourceFile}
                                      >
                                        {includeLabel}
                                      </span>
                                    )}
                                  </div>

                                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-code text-[12.5px] text-zinc-300">
                                    <span>
                                      {c.username}@{c.host}:{c.port}
                                    </span>
                                    {c.usernameInferred && (
                                      <span className="font-sans text-[11.5px] text-zinc-400">
                                        (默认本机用户)
                                      </span>
                                    )}
                                  </div>

                                  <div className="mt-1 flex items-center gap-1.5 text-[12px] text-zinc-400">
                                    <KeyRound className="h-4 w-4 shrink-0 text-zinc-400" />
                                    <span
                                      className="truncate font-mono-code"
                                      title={c.privateKeyPath ?? "默认私钥"}
                                    >
                                      {c.authMethod === "password"
                                        ? "密码认证（建议点右侧“填入表单”补充密码后再保存）"
                                        : c.privateKeyPath ??
                                          "自动使用默认私钥 (~/.ssh/id_ed25519 / id_rsa)"}
                                    </span>
                                  </div>

                                  {c.warnings.length > 0 && (
                                    <div className="mt-1.5 space-y-0.5 rounded-lg border border-amber-500/25 bg-amber-950/20 px-2.5 py-1.5 text-[12px] text-amber-200/90">
                                      {c.warnings.map((w, idx) => (
                                        <div
                                          key={idx}
                                          className="flex items-start gap-1.5"
                                        >
                                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                                          <span className="break-all">{w}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>

                                <button
                                  type="button"
                                  disabled={isSnapshotStale}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    prefillNewFromCandidate(c);
                                  }}
                                  title="将此主机信息填入右侧表单并自定义编辑路由/凭据"
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-700/80 bg-zinc-900 px-2.5 py-1 text-[12px] text-zinc-200 hover:border-indigo-500/50 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
                                >
                                  <PencilLine className="h-3.5 w-3.5" />
                                  填入表单
                                </button>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    {/* Collapsible Import Defaults */}
                    <div className="border-t border-zinc-800/80 bg-zinc-950/50 px-5 py-3">
                      <button
                        type="button"
                        onClick={() => setShowImportDefaults((v) => !v)}
                        className="flex w-full items-center justify-between text-left text-[12.5px] text-zinc-200 hover:text-zinc-100"
                      >
                        <span className="inline-flex items-center gap-2 font-medium">
                          <SlidersHorizontal className="h-4 w-4 text-sky-400" />
                          新导入默认配置
                          <span className="font-normal text-zinc-400">
                            ·{" "}
                            {importDefaults.proxyEnabled
                              ? `反向代理开 (${proxyModeLabel(
                                  importDefaults.upstreamProxyMode
                                )})`
                              : "反向代理关"}{" "}
                            · {approvalModeLabel(importDefaults.defaultApprovalMode)}
                          </span>
                        </span>
                        {showImportDefaults ? (
                          <ChevronUp className="h-4 w-4 text-zinc-400" />
                        ) : (
                          <ChevronDown className="h-4 w-4 text-zinc-400" />
                        )}
                      </button>

                      {customProxyUrlError && (
                        <div className="mt-1.5 text-[12px] text-amber-300">
                          {customProxyUrlError}
                        </div>
                      )}

                      {showImportDefaults && (
                        <div className="mt-2.5 space-y-2.5 border-t border-zinc-800/70 pt-2.5 text-[12.5px]">
                          <div className="flex flex-wrap items-center gap-4">
                            <label className="flex items-center gap-2 text-zinc-200">
                              <input
                                type="checkbox"
                                checked={importDefaults.proxyEnabled}
                                onChange={(e) =>
                                  setImportDefaults({
                                    ...importDefaults,
                                    proxyEnabled: e.target.checked,
                                  })
                                }
                                className="h-4 w-4"
                              />
                              启用 SSH 反向代理与本地 LLM 网关
                            </label>
                            <label className="flex items-center gap-2 text-zinc-300">
                              <input
                                type="checkbox"
                                disabled={!importDefaults.proxyEnabled}
                                checked={importDefaults.proxyBashEnabled}
                                onChange={(e) =>
                                  setImportDefaults({
                                    ...importDefaults,
                                    proxyBashEnabled: e.target.checked,
                                  })
                                }
                                className="h-4 w-4"
                              />
                              向远端 Bash 注入 HTTP_PROXY
                            </label>
                          </div>

                          <div className="grid grid-cols-3 gap-2.5">
                            <label className="space-y-1">
                              <span className="text-zinc-300">上游出口策略</span>
                              <select
                                value={importDefaults.upstreamProxyMode}
                                onChange={(e) =>
                                  setImportDefaults({
                                    ...importDefaults,
                                    upstreamProxyMode: e.target.value as ProxyMode,
                                  })
                                }
                                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                              >
                                <option value="direct">本机直接出网</option>
                                <option value="system">继承本机系统代理</option>
                                <option value="custom">自定义本地代理</option>
                              </select>
                            </label>
                            <label className="space-y-1">
                              <span className="text-zinc-300">默认审批模式</span>
                              <select
                                value={importDefaults.defaultApprovalMode}
                                onChange={(e) =>
                                  setImportDefaults({
                                    ...importDefaults,
                                    defaultApprovalMode: e.target.value as ApprovalMode,
                                  })
                                }
                                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                              >
                                <option value="smart">模型智能审批</option>
                                <option value="ask">严格人工审批</option>
                                <option value="auto">自动执行</option>
                              </select>
                            </label>
                            {importDefaults.upstreamProxyMode === "custom" ? (
                              <label className="space-y-1">
                                <span className="text-zinc-300">上游代理 URL</span>
                                <input
                                  value={importDefaults.upstreamProxyUrl}
                                  onChange={(e) =>
                                    setImportDefaults({
                                      ...importDefaults,
                                      upstreamProxyUrl: e.target.value,
                                    })
                                  }
                                  placeholder="http://127.0.0.1:7890"
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono-code text-zinc-100"
                                />
                              </label>
                            ) : (
                              <div />
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Import Footer */}
                    <div className="space-y-2 border-t border-zinc-800 px-5 py-3">
                      {selectedConflictCount > 0 && conflictStrategy === "overwrite" && (
                        <label className="flex items-center gap-2 text-[12.5px] text-amber-200/90">
                          <input
                            type="checkbox"
                            checked={applyDefaultsOnOverwrite}
                            onChange={(e) =>
                              setApplyDefaultsOnOverwrite(e.target.checked)
                            }
                            className="h-4 w-4"
                          />
                          覆盖同名服务器时同时用上方默认配置替换其代理与审批模式（未勾选则仅刷新
                          SSH 连接参数，保留原审批下限与代理策略）
                        </label>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-zinc-300">
                          <span>
                            已选{" "}
                            <strong className="text-zinc-100">
                              {selectedCandidates.length}
                            </strong>{" "}
                            / {discovery.hosts.length} 台
                          </span>
                          {selectedConflictCount > 0 && (
                            <label className="inline-flex items-center gap-1.5 text-amber-300">
                              <span>· {selectedConflictCount} 台同名：</span>
                              <select
                                value={conflictStrategy}
                                onChange={(e) => {
                                  const next = e.target
                                    .value as SshImportConflictStrategy;
                                  setConflictStrategy(next);
                                  if (next !== "overwrite") {
                                    setApplyDefaultsOnOverwrite(false);
                                  }
                                }}
                                className="rounded-md border border-amber-500/40 bg-zinc-950 px-2 py-0.5 text-[12.5px] text-amber-200"
                              >
                                <option value="skip">跳过同名</option>
                                <option value="overwrite">更新同名配置</option>
                                <option value="rename">重命名导入</option>
                              </select>
                            </label>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setPanelMode({ kind: "empty" })}
                            className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-[13px] text-zinc-200 hover:bg-zinc-800"
                          >
                            关闭导入
                          </button>
                          <button
                            type="button"
                            disabled={
                              importing ||
                              isSnapshotStale ||
                              selectedCandidates.length === 0 ||
                              Boolean(customProxyUrlError)
                            }
                            onClick={() => void handleBatchImport()}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-1.5 text-[13px] font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {importing || discovering ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Download className="h-4 w-4" />
                            )}
                            {discovering
                              ? "扫描中..."
                              : `导入所选 (${selectedCandidates.length})`}
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            ) : panelMode.kind === "new" || panelMode.kind === "edit" ? (
              <div className="flex-1 overflow-y-auto p-5">
                <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[14.5px] font-semibold text-zinc-100">
                      {panelMode.kind === "new" ? "新增 SSH 服务器" : "编辑服务器配置"}
                    </h3>
                    {panelMode.kind === "new" && (
                      <button
                        type="button"
                        onClick={openImportView}
                        className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-sky-400 hover:text-sky-300"
                      >
                        <Download className="h-4 w-4" />
                        或从 ~/.ssh/config 导入
                      </button>
                    )}
                  </div>

                  {formError && (
                    <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-[13px] text-rose-200">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <span className="break-all">{formError}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3.5">
                    <label className="space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">服务器别名</span>
                      <input
                        required
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        placeholder="例如 gpu-a100-lab"
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                    </label>
                    <label className="space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">Host / IP</span>
                      <input
                        required
                        value={form.host}
                        onChange={(e) => setForm({ ...form, host: e.target.value })}
                        placeholder="10.24.0.88"
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                    </label>
                    <label className="space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">用户名</span>
                      <input
                        required
                        value={form.username}
                        onChange={(e) => setForm({ ...form, username: e.target.value })}
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                    </label>
                    <label className="space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">SSH 端口</span>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={form.port}
                        onChange={(e) =>
                          setForm({ ...form, port: Number(e.target.value) || 22 })
                        }
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                    </label>
                  </div>

                  {/* Auth */}
                  <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                    <div className="text-[13px] font-medium text-zinc-200">
                      认证方式（内置纯 Rust SSH 客户端，凭据严格本机隔离）
                    </div>
                    <div className="grid grid-cols-2 gap-3.5">
                      <label className="space-y-1.5 text-[13px]">
                        <span className="font-medium text-zinc-300">方式</span>
                        <select
                          value={form.authMethod}
                          onChange={(e) =>
                            setForm({ ...form, authMethod: e.target.value as AuthMethod })
                          }
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100"
                        >
                          <option value="key">SSH 私钥文件</option>
                          <option value="password">密码认证</option>
                        </select>
                      </label>
                      {form.authMethod === "key" ? (
                        <label className="space-y-1.5 text-[13px]">
                          <span className="font-medium text-zinc-300">私钥路径</span>
                          <input
                            value={form.privateKeyPath ?? ""}
                            onChange={(e) =>
                              setForm({ ...form, privateKeyPath: e.target.value })
                            }
                            placeholder="~/.ssh/id_ed25519"
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100"
                          />
                        </label>
                      ) : (
                        <div />
                      )}
                    </div>
                    <label className="block space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">
                        {form.authMethod === "key"
                          ? "私钥密码（无密码或保持不变请留空）"
                          : "SSH 登录密码（编辑时留空则保持原密码）"}
                      </span>
                      <input
                        type="password"
                        value={form.secret ?? ""}
                        onChange={(e) => setForm({ ...form, secret: e.target.value })}
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100"
                      />
                    </label>
                  </div>

                  {/* Reverse Proxy */}
                  <div className="space-y-3 rounded-xl border border-sky-500/25 bg-sky-950/15 p-4">
                    <div className="text-[13px] font-medium text-sky-200">
                      SSH 反向代理与本地 LLM 网关（适用于无外网服务器）
                    </div>
                    <label className="flex items-center gap-2 text-[13px] text-zinc-200">
                      <input
                        type="checkbox"
                        checked={Boolean(form.proxyEnabled)}
                        onChange={(e) =>
                          setForm({ ...form, proxyEnabled: e.target.checked })
                        }
                        className="h-4 w-4"
                      />
                      启用反向隧道将远端 Agent 流量转发回本机（API Key
                      仅在本机网关注入，不落远端磁盘）
                    </label>
                    <label className="flex items-center gap-2 text-[13px] text-zinc-300">
                      <input
                        type="checkbox"
                        disabled={!form.proxyEnabled}
                        checked={Boolean(form.proxyBashEnabled)}
                        onChange={(e) =>
                          setForm({ ...form, proxyBashEnabled: e.target.checked })
                        }
                        className="h-4 w-4"
                      />
                      同时向远端 Bash 子进程注入 HTTP_PROXY / HTTPS_PROXY（支持 pip /
                      git / curl 联网）
                    </label>
                    <div className="grid grid-cols-2 gap-3.5 pt-1">
                      <label className="space-y-1.5 text-[13px]">
                        <span className="font-medium text-zinc-300">本机上游出口策略</span>
                        <select
                          value={form.upstreamProxyMode}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              upstreamProxyMode: e.target.value as ProxyMode,
                            })
                          }
                          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100"
                        >
                          <option value="direct">本机直接出网</option>
                          <option value="system">继承本机系统代理</option>
                          <option value="custom">级联自定义本地代理（如 Clash）</option>
                        </select>
                      </label>
                      {form.upstreamProxyMode === "custom" && (
                        <label className="space-y-1.5 text-[13px]">
                          <span className="font-medium text-zinc-300">上游代理 URL</span>
                          <input
                            value={form.upstreamProxyUrl ?? ""}
                            onChange={(e) =>
                              setForm({ ...form, upstreamProxyUrl: e.target.value })
                            }
                            placeholder="http://127.0.0.1:7890"
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13.5px] text-zinc-100"
                          />
                        </label>
                      )}
                    </div>
                  </div>

                  {/* Approval & Notes */}
                  <div className="grid grid-cols-2 gap-3.5">
                    <label className="space-y-1.5 text-[13px]">
                      <span className="font-medium text-zinc-300">该服务器默认审批模式</span>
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
                        <option value="smart">模型智能审批 (推荐)</option>
                        <option value="ask">严格人工审批</option>
                        <option value="auto">自动执行</option>
                      </select>
                    </label>
                  </div>

                  <label className="block space-y-1.5 text-[13px]">
                    <span className="font-medium text-zinc-300">
                      服务器备注（将通过 server_get Tool 提供给 Agent，请勿填写密码）
                    </span>
                    <textarea
                      rows={2}
                      value={form.notes ?? ""}
                      onChange={(e) => setForm({ ...form, notes: e.target.value })}
                      placeholder="例如：内网 8xA100 训练机，CUDA 12.4，数据盘挂载在 /data"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                    />
                  </label>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setPanelMode({ kind: "empty" })}
                      className="rounded-lg border border-zinc-700 px-4 py-2 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={savingForm}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-[13px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {savingForm && <Loader2 className="h-4 w-4 animate-spin" />}
                      保存服务器
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[13.5px] text-zinc-400">
                <div>
                  点击左侧服务器进行编辑/连接/部署，或点击右上角新增与导入 SSH 服务器
                </div>
                <button
                  type="button"
                  onClick={openImportView}
                  className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-[13px] font-medium text-zinc-200 hover:border-sky-500/50 hover:bg-zinc-800"
                >
                  <Download className="h-4 w-4 text-sky-400" />
                  从 ~/.ssh/config 导入服务器
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
