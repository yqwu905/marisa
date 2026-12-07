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
import { ApprovalModePicker } from "./OptionPicker";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

export interface SshServersPanelProps {
  servers: SshServer[];
  settings: AppSettings | null;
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
      return "直连";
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

export const SshServersPanel: React.FC<SshServersPanelProps> = ({
  servers,
  settings,
  onCreate,
  onUpdate,
  onDelete,
  onConnect,
  onDisconnect,
  onDeploy,
  onDiscoverSshConfig,
  onImportSshConfig,
}) => {
  const initialServer = servers[0];
  const [panelMode, setPanelMode] = useState<RightPanelMode>(() =>
    initialServer
      ? { kind: "edit", serverId: initialServer.id }
      : { kind: "new" }
  );
  const [form, setForm] = useState<SshServerInput>(() =>
    initialServer
      ? {
          name: initialServer.name,
          host: initialServer.host,
          port: initialServer.port,
          username: initialServer.username,
          authMethod: initialServer.authMethod,
          privateKeyPath: initialServer.privateKeyPath ?? "",
          secret: "",
          notes: initialServer.notes,
          proxyEnabled: initialServer.proxyEnabled,
          proxyBashEnabled: initialServer.proxyBashEnabled,
          upstreamProxyMode: initialServer.upstreamProxyMode,
          upstreamProxyUrl: initialServer.upstreamProxyUrl ?? "",
          defaultApprovalMode: initialServer.defaultApprovalMode,
        }
      : emptyForm(settings)
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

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
  const [importResult, setImportResult] = useState<ImportSshServersResult | null>(
    null
  );
  const discoverSeqRef = useRef(0);
  const manualSelectionRef = useRef<Map<string, boolean>>(new Map());

  const editingServerId = panelMode.kind === "edit" ? panelMode.serverId : null;
  const isSnapshotStale = discovering || Boolean(discoverError);

  const startEdit = (srv: SshServer) => {
    setFormError(null);
    setSavedNotice(false);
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
    setSavedNotice(false);
    setPanelMode({ kind: "new" });
    setForm(emptyForm(settings));
  };

  const prefillNewFromCandidate = (candidate: SshConfigHostCandidate) => {
    if (isSnapshotStale) return;
    setFormError(null);
    setSavedNotice(false);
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
          if (manualChoice) nextSelected.add(host.alias);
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
    setSavedNotice(false);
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
        const created = await onCreate(payload);
        startEdit(created);
        setSavedNotice(true);
      } else if (panelMode.kind === "edit") {
        await onUpdate(panelMode.serverId, payload);
        setSavedNotice(true);
      }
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
      // handled globally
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
      // handled globally
    } finally {
      setBusyId(null);
    }
  };

  const filteredCandidates = useMemo(() => {
    if (!discovery) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return discovery.hosts;
    return discovery.hosts.filter(
      (c) =>
        c.alias.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        (c.privateKeyPath?.toLowerCase().includes(q) ?? false) ||
        c.sourceFile.toLowerCase().includes(q)
    );
  }, [discovery, searchQuery]);

  const selectedCandidates = useMemo(() => {
    if (!discovery) return [];
    return discovery.hosts.filter((c) => selectedAliases.has(c.alias));
  }, [discovery, selectedAliases]);

  const selectedConflictCount = useMemo(
    () =>
      selectedCandidates.filter((c) => Boolean(c.existingServerIdByName)).length,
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
      ? "请输入有效的 http:// 代理地址"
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
        if (isAutoSelectableCandidate(c)) next.add(c.alias);
        else next.delete(c.alias);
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
      if (customProxyUrlError) setShowImportDefaults(true);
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
      const res = await onImportSshConfig(
        inputs,
        effectiveStrategy,
        overwritePolicy
      );
      setImportResult(res);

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
        for (const alias of completedAliases) next.delete(alias);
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
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Action Strip */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
        <button
          type="button"
          onClick={openImportView}
          className={`h-8 px-3 text-[12px] ${
            panelMode.kind === "import" ? "orca-btn-primary" : "orca-btn-ghost"
          }`}
        >
          <Download className="h-3.5 w-3.5" />
          导入 ~/.ssh/config
        </button>

        <button
          type="button"
          onClick={startNew}
          className="orca-btn-primary h-8 px-3 text-[12px]"
        >
          <Plus className="h-3.5 w-3.5" />
          新增服务器
        </button>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Server List */}
        <div className="w-64 shrink-0 space-y-2 overflow-y-auto border-r border-[var(--border)] p-3 xl:w-72">
          {servers.length === 0 ? (
            <div className="space-y-3 py-8 text-center text-[12.5px] text-[var(--fg-3)]">
              <div>暂无服务器</div>
              <button
                type="button"
                onClick={openImportView}
                className="orca-btn-ghost h-8 px-3 text-[12px]"
              >
                <Download className="h-3.5 w-3.5" />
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
                  tabIndex={0}
                  onContextMenu={(event) => offerContextMenu(event, [
                    { label: "编辑服务器", run: () => startEdit(srv) },
                    {
                      label: isConnected ? "断开连接" : "连接",
                      disabled: isBusy,
                      run: () => void runAction(srv.id, () =>
                        isConnected ? onDisconnect(srv.id) : onConnect(srv.id)
                      ),
                    },
                    { label: "部署", disabled: isBusy, run: () => void runAction(srv.id, () => onDeploy(srv.id, true)) },
                    copyMenuItem("复制服务器地址", `${srv.username}@${srv.host}:${srv.port}`),
                    { label: "删除服务器", disabled: isBusy, danger: true, run: () => void handleDelete(srv.id) },
                  ])}
                  className={`cursor-pointer rounded-[10px] border p-3 transition ${
                    editingServerId === srv.id
                      ? "border-[var(--border-strong)] bg-[var(--surface-2)] shadow-[var(--shadow-card)]"
                      : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-semibold text-[var(--fg)]">
                      {srv.name}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--fg-3)]">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          isConnected
                            ? "bg-[var(--success)]"
                            : srv.status === "error"
                            ? "bg-[var(--danger)]"
                            : srv.status === "connecting" ||
                              srv.status === "deploying"
                            ? "bg-[var(--working)] animate-pulse"
                            : "bg-[var(--fg-4)]"
                        }`}
                      />
                      {srv.status}
                    </span>
                  </div>
                  <div className="font-mono-code mt-1 truncate text-[11.5px] text-[var(--fg-3)]">
                    {srv.username}@{srv.host}:{srv.port}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-3)]">
                    {srv.proxyEnabled && (
                      <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-2)]">
                        <Globe className="h-3 w-3" />
                        反向代理
                      </span>
                    )}
                    {srv.deployedAgentVersion && (
                      <span className="font-mono-code rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-2)]">
                        v{srv.deployedAgentVersion}
                      </span>
                    )}
                    {srv.os && srv.arch && (
                      <span className="font-mono-code">
                        {srv.os}/{srv.arch}
                      </span>
                    )}
                  </div>
                  {srv.lastError && (
                    <div
                      className="mt-1.5 truncate text-[11.5px] text-[var(--danger)]"
                      title={srv.lastError}
                    >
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
                        onClick={() =>
                          void runAction(srv.id, () => onDisconnect(srv.id))
                        }
                        className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                      >
                        <PowerOff className="h-3.5 w-3.5" />
                        断开
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(srv.id, () => onConnect(srv.id))
                        }
                        className="orca-btn-primary h-7 px-2.5 text-[11.5px]"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Plug className="h-3.5 w-3.5" />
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
                      className="orca-btn-ghost h-7 px-2 text-[11.5px]"
                    >
                      <Rocket className="h-3.5 w-3.5" />
                      部署
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(srv.id)}
                      title="删除"
                      className="orca-icon-btn ml-auto h-7 w-7 hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Detail / Import Pane */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {panelMode.kind === "import" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--fg)]">
                    <FileCode2 className="h-4 w-4 text-[var(--fg-3)]" />
                    <span>SSH Config</span>
                  </div>
                  <div
                    className="font-mono-code mt-0.5 truncate text-[11.5px] text-[var(--fg-3)]"
                    title={discovery?.configPath ?? "~/.ssh/config"}
                  >
                    {discovery?.configPath ?? "~/.ssh/config"}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={discovering}
                  onClick={() => void scanSshConfig()}
                  className="orca-btn-ghost h-8 px-3 text-[12px]"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${discovering ? "animate-spin" : ""}`}
                  />
                  重新扫描
                </button>
              </div>

              <div className="space-y-2 px-5 pt-3 empty:hidden">
                {discoverError && (
                  <div className="flex items-start gap-2 rounded-[9px] border border-[var(--danger)]/35 bg-[var(--danger-bg)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="min-w-0 flex-1 break-all">{discoverError}</span>
                  </div>
                )}

                {discovery && discovery.warnings.length > 0 && (
                  <div className="space-y-1 rounded-[9px] bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                    <div className="flex items-center gap-1.5 font-medium">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      解析提示 ({discovery.warnings.length})
                    </div>
                    <ul className="list-disc space-y-0.5 pl-5">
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
                    className={`space-y-1 rounded-[9px] px-3 py-2 text-[12.5px] ${
                      importResult.errors.length > 0
                        ? "bg-[var(--warning-bg)] text-[var(--warning-text)]"
                        : "bg-[var(--success-bg)] text-[var(--success-text)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        新增 {importResult.created.length}
                        {importResult.updated.length > 0
                          ? ` · 更新 ${importResult.updated.length}`
                          : ""}
                        {importResult.skipped.length > 0
                          ? ` · 跳过 ${importResult.skipped.length}`
                          : ""}
                        {importResult.errors.length > 0
                          ? ` · 失败 ${importResult.errors.length}`
                          : ""}
                      </span>
                      <button
                        type="button"
                        onClick={() => setImportResult(null)}
                        aria-label="关闭导入结果"
                        className="orca-icon-btn h-6 w-6"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {importResult.errors.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-5 text-[11.5px] text-[var(--danger)]">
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

              {discovering && !discovery ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-[var(--fg-3)]">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  扫描中…
                </div>
              ) : discovery && !discovery.exists ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-[var(--fg-3)]">
                  <FileCode2 className="h-8 w-8 opacity-60" />
                  <div className="font-medium text-[var(--fg)]">未找到配置文件</div>
                  <div className="font-mono-code text-[12px]">{discovery.configPath}</div>
                  <button
                    type="button"
                    onClick={startNew}
                    className="orca-btn-primary h-8 px-3.5 text-[12.5px]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    手动添加
                  </button>
                </div>
              ) : discovery && discovery.hosts.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-[13px] text-[var(--fg-3)]">
                  <Server className="h-8 w-8 opacity-60" />
                  <div className="font-medium text-[var(--fg)]">无可导入主机</div>
                </div>
              ) : discovery ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-5 py-2.5">
                    <div className="relative min-w-40 flex-1">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--fg-3)]" />
                      <input
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="搜索主机"
                        className="orca-input h-8 w-full pr-3 pl-8 text-[12.5px]"
                      />
                    </div>
                    <div className="flex items-center gap-1.5 text-[11.5px]">
                      <button
                        type="button"
                        disabled={isSnapshotStale}
                        onClick={selectDirectNewVisible}
                        className="orca-btn-ghost h-7 px-2.5"
                      >
                        可直连新增
                      </button>
                      <button
                        type="button"
                        disabled={isSnapshotStale}
                        onClick={selectAllVisible}
                        className="orca-btn-ghost h-7 px-2.5"
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        disabled={isSnapshotStale}
                        onClick={clearVisibleSelection}
                        className="orca-btn-ghost h-7 px-2.5"
                      >
                        清空
                      </button>
                    </div>
                  </div>

                  <div
                    className={`min-h-0 flex-1 space-y-2 overflow-y-auto px-5 py-3 ${
                      isSnapshotStale ? "opacity-60" : ""
                    }`}
                  >
                    {filteredCandidates.length === 0 ? (
                      <div className="py-10 text-center text-[12.5px] text-[var(--fg-3)]">
                        无匹配主机
                      </div>
                    ) : (
                      filteredCandidates.map((c) => {
                        const checked = selectedAliases.has(c.alias);
                        const includeLabel = shortSourceLabel(
                          c.sourceFile,
                          discovery.configPath
                        );
                        return (
                          <div
                            key={c.alias}
                            onClick={() => toggleAlias(c.alias)}
                            onContextMenu={(event) => offerContextMenu(event, [
                              { label: checked ? "取消选择" : "选择主机", disabled: isSnapshotStale, run: () => toggleAlias(c.alias) },
                              copyMenuItem("复制主机别名", c.alias),
                            ])}
                            className={`rounded-[9px] border p-3 transition ${
                              isSnapshotStale ? "cursor-not-allowed" : "cursor-pointer"
                            } ${
                              checked
                                ? "border-[var(--border-strong)] bg-[var(--surface-2)]"
                                : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <div className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                disabled={isSnapshotStale}
                                checked={checked}
                                onChange={() => toggleAlias(c.alias)}
                                onClick={(e) => e.stopPropagation()}
                                className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--primary)]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[13px] font-semibold text-[var(--fg)]">
                                    {c.alias}
                                  </span>
                                  {c.existingServerIdByName && (
                                    <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warning-text)]">
                                      同名已存在
                                    </span>
                                  )}
                                  {!c.existingServerIdByName &&
                                    c.existingServerNameByEndpoint && (
                                      <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--info)]">
                                        {c.existingServerNameByEndpoint}
                                      </span>
                                    )}
                                  {c.authMethod === "password" && (
                                    <span className="rounded bg-[var(--violet-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--violet)]">
                                      密码
                                    </span>
                                  )}
                                  {c.proxyJump && (
                                    <span className="max-w-40 truncate rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning-text)]">
                                      ProxyJump: {c.proxyJump}
                                    </span>
                                  )}
                                  {c.proxyCommand && (
                                    <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--warning-text)]">
                                      ProxyCommand
                                    </span>
                                  )}
                                  {includeLabel && (
                                    <span className="font-mono-code rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--fg-3)]">
                                      {includeLabel}
                                    </span>
                                  )}
                                </div>

                                <div className="font-mono-code mt-0.5 text-[12px] text-[var(--fg-2)]">
                                  {c.username}@{c.host}:{c.port}
                                </div>

                                <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-[var(--fg-3)]">
                                  <KeyRound className="h-3.5 w-3.5 shrink-0" />
                                  <span className="font-mono-code truncate">
                                    {c.authMethod === "password"
                                      ? "密码认证"
                                      : c.privateKeyPath ?? "默认私钥"}
                                  </span>
                                </div>

                                {c.warnings.length > 0 && (
                                  <div className="mt-1.5 space-y-0.5 rounded-[7px] bg-[var(--warning-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--warning-text)]">
                                    {c.warnings.map((w, idx) => (
                                      <div key={idx} className="break-all">
                                        {w}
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
                                className="orca-btn-ghost h-7 shrink-0 px-2.5 text-[11.5px]"
                              >
                                <PencilLine className="h-3 w-3" />
                                填入表单
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Collapsible Import Defaults */}
                  <div className="border-t border-[var(--border)] bg-[var(--bg-drawer)] px-5 py-2.5">
                    <button
                      type="button"
                      onClick={() => setShowImportDefaults((v) => !v)}
                      className="flex w-full items-center justify-between text-left text-[12px] text-[var(--fg-2)] hover:text-[var(--fg)]"
                    >
                      <span className="inline-flex items-center gap-2 font-medium">
                        <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                        默认策略
                        <span className="font-normal text-[var(--fg-3)]">
                          ·{" "}
                          {importDefaults.proxyEnabled
                            ? proxyModeLabel(importDefaults.upstreamProxyMode)
                            : "关闭代理"}{" "}
                          · {approvalModeLabel(importDefaults.defaultApprovalMode)}
                        </span>
                      </span>
                      {showImportDefaults ? (
                        <ChevronUp className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-[var(--fg-3)]" />
                      )}
                    </button>

                    {customProxyUrlError && (
                      <div className="mt-1 text-[11.5px] text-[var(--warning-text)]">
                        {customProxyUrlError}
                      </div>
                    )}

                    {showImportDefaults && (
                      <div className="mt-2.5 space-y-2.5 border-t border-[var(--border)] pt-2.5 text-[12px]">
                        <div className="flex flex-wrap items-center gap-4">
                          <label className="flex items-center gap-2 text-[var(--fg-2)]">
                            <input
                              type="checkbox"
                              checked={importDefaults.proxyEnabled}
                              onChange={(e) =>
                                setImportDefaults({
                                  ...importDefaults,
                                  proxyEnabled: e.target.checked,
                                })
                              }
                              className="h-3.5 w-3.5 accent-[var(--primary)]"
                            />
                            反向代理
                          </label>
                          <label className="flex items-center gap-2 text-[var(--fg-2)]">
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
                              className="h-3.5 w-3.5 accent-[var(--primary)]"
                            />
                            Bash 代理
                          </label>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <label className="space-y-1">
                            <span className="text-[11px] text-[var(--fg-3)]">上游代理</span>
                            <select
                              value={importDefaults.upstreamProxyMode}
                              onChange={(e) =>
                                setImportDefaults({
                                  ...importDefaults,
                                  upstreamProxyMode: e.target.value as ProxyMode,
                                })
                              }
                              className="orca-input h-8 w-full pl-2 pr-7 text-[12px]"
                            >
                              <option value="direct">直连</option>
                              <option value="system">系统代理</option>
                              <option value="custom">自定义</option>
                            </select>
                          </label>
                          <div className="space-y-1">
                            <span className="block text-[11px] text-[var(--fg-3)]">默认审批</span>
                            <ApprovalModePicker
                              value={importDefaults.defaultApprovalMode}
                              label="默认审批"
                              className="h-8 w-full text-[12px]"
                              onChange={(defaultApprovalMode) =>
                                setImportDefaults({
                                  ...importDefaults,
                                  defaultApprovalMode,
                                })
                              }
                            />
                          </div>
                          {importDefaults.upstreamProxyMode === "custom" ? (
                            <label className="space-y-1">
                              <span className="text-[11px] text-[var(--fg-3)]">代理 URL</span>
                              <input
                                value={importDefaults.upstreamProxyUrl}
                                onChange={(e) =>
                                  setImportDefaults({
                                    ...importDefaults,
                                    upstreamProxyUrl: e.target.value,
                                  })
                                }
                                placeholder="http://127.0.0.1:7890"
                                className="orca-input font-mono-code h-8 w-full px-2 text-[12px]"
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
                  <div className="space-y-2 border-t border-[var(--border)] px-5 py-3">
                    {selectedConflictCount > 0 && conflictStrategy === "overwrite" && (
                      <label className="flex items-center gap-2 text-[12px] text-[var(--warning-text)]">
                        <input
                          type="checkbox"
                          checked={applyDefaultsOnOverwrite}
                          onChange={(e) =>
                            setApplyDefaultsOnOverwrite(e.target.checked)
                          }
                          className="h-3.5 w-3.5 accent-[var(--primary)]"
                        />
                        覆盖时替换代理与审批策略
                      </label>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--fg-2)]">
                        <span>
                          已选{" "}
                          <strong className="text-[var(--fg)]">
                            {selectedCandidates.length}
                          </strong>{" "}
                          / {discovery.hosts.length}
                        </span>
                        {selectedConflictCount > 0 && (
                          <label className="inline-flex items-center gap-1.5 text-[var(--warning-text)]">
                            <span>· {selectedConflictCount} 同名</span>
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
                              className="orca-input h-7 pl-2 pr-7 text-[11.5px]"
                            >
                              <option value="skip">跳过</option>
                              <option value="overwrite">覆盖</option>
                              <option value="rename">重命名</option>
                            </select>
                          </label>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setPanelMode({ kind: "empty" })}
                          className="orca-btn-ghost h-8 px-3 text-[12px]"
                        >
                          取消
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
                          className="orca-btn-primary h-8 px-3.5 text-[12px]"
                        >
                          {importing || discovering ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                          导入 ({selectedCandidates.length})
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          ) : panelMode.kind === "new" || panelMode.kind === "edit" ? (
            <div className="flex-1 overflow-y-auto p-5">
              <form
                onSubmit={(e) => void handleSave(e)}
                className="mx-auto max-w-xl space-y-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[14px] font-semibold text-[var(--fg)]">
                    {panelMode.kind === "new" ? "新增服务器" : "服务器配置"}
                  </h3>
                  {savedNotice && (
                    <span className="text-[12px] text-[var(--success-text)]">
                      已保存
                    </span>
                  )}
                </div>

                {formError && (
                  <div className="flex items-start gap-2 rounded-[9px] bg-[var(--danger-bg)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="break-all">{formError}</span>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1 text-[12px]">
                    <span className="text-[var(--fg-3)]">名称</span>
                    <input
                      required
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder="gpu-a100"
                      className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-[var(--fg-3)]">主机</span>
                    <input
                      required
                      value={form.host}
                      onChange={(e) => setForm({ ...form, host: e.target.value })}
                      placeholder="10.24.0.88"
                      className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-[var(--fg-3)]">用户名</span>
                    <input
                      required
                      value={form.username}
                      onChange={(e) => setForm({ ...form, username: e.target.value })}
                      className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>
                  <label className="space-y-1 text-[12px]">
                    <span className="text-[var(--fg-3)]">端口</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.port}
                      onChange={(e) =>
                        setForm({ ...form, port: Number(e.target.value) || 22 })
                      }
                      className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>
                </div>

                {/* Auth */}
                <div className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5">
                  <div className="text-[12px] font-medium text-[var(--fg-3)]">认证</div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-[var(--fg-3)]">方式</span>
                      <select
                        value={form.authMethod}
                        onChange={(e) =>
                          setForm({ ...form, authMethod: e.target.value as AuthMethod })
                        }
                        className="orca-input h-8 w-full pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="key">SSH 私钥</option>
                        <option value="password">密码</option>
                      </select>
                    </label>
                    {form.authMethod === "key" ? (
                      <label className="space-y-1 text-[12px]">
                        <span className="text-[var(--fg-3)]">私钥路径</span>
                        <input
                          value={form.privateKeyPath ?? ""}
                          onChange={(e) =>
                            setForm({ ...form, privateKeyPath: e.target.value })
                          }
                          placeholder="~/.ssh/id_ed25519"
                          className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                        />
                      </label>
                    ) : (
                      <div />
                    )}
                  </div>
                  <label className="block space-y-1 text-[12px]">
                    <span className="text-[var(--fg-3)]">
                      {form.authMethod === "key" ? "私钥密码" : "密码"}
                    </span>
                    <input
                      type="password"
                      value={form.secret ?? ""}
                      onChange={(e) => setForm({ ...form, secret: e.target.value })}
                      className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>
                </div>

                {/* Reverse Proxy & Approval */}
                <div className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-3.5">
                  <div className="text-[12px] font-medium text-[var(--fg-3)]">
                    代理与审批
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border)] pb-3">
                    <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--fg)]">
                      <span>反向代理</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(form.proxyEnabled)}
                        onClick={() =>
                          setForm({ ...form, proxyEnabled: !form.proxyEnabled })
                        }
                        className="orca-switch"
                      />
                    </div>
                    <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--fg)]">
                      <span>Bash 代理</span>
                      <button
                        type="button"
                        role="switch"
                        disabled={!form.proxyEnabled}
                        aria-checked={Boolean(form.proxyBashEnabled)}
                        onClick={() =>
                          setForm({
                            ...form,
                            proxyBashEnabled: !form.proxyBashEnabled,
                          })
                        }
                        className="orca-switch disabled:opacity-40"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 text-[12px]">
                      <span className="text-[var(--fg-3)]">上游代理</span>
                      <select
                        value={form.upstreamProxyMode}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            upstreamProxyMode: e.target.value as ProxyMode,
                          })
                        }
                        className="orca-input h-8 w-full pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="direct">直连</option>
                        <option value="system">系统代理</option>
                        <option value="custom">自定义</option>
                      </select>
                    </label>
                    <div className="space-y-1 text-[12px]">
                      <span className="block text-[var(--fg-3)]">默认审批</span>
                      <ApprovalModePicker
                        value={
                          form.defaultApprovalMode ??
                          settings?.defaultApprovalMode ??
                          "smart"
                        }
                        label="默认审批"
                        className="h-8 w-full text-[12.5px]"
                        onChange={(defaultApprovalMode) =>
                          setForm({
                            ...form,
                            defaultApprovalMode,
                          })
                        }
                      />
                    </div>
                  </div>

                  {form.upstreamProxyMode === "custom" && (
                    <label className="block space-y-1 text-[12px]">
                      <span className="text-[var(--fg-3)]">代理 URL</span>
                      <input
                        value={form.upstreamProxyUrl ?? ""}
                        onChange={(e) =>
                          setForm({ ...form, upstreamProxyUrl: e.target.value })
                        }
                        placeholder="http://127.0.0.1:7890"
                        className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                      />
                    </label>
                  )}
                </div>

                <label className="block space-y-1 text-[12px]">
                  <span className="text-[var(--fg-3)]">备注</span>
                  <textarea
                    rows={2}
                    value={form.notes ?? ""}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    className="orca-input w-full resize-none px-2.5 py-2 text-[12.5px]"
                  />
                </label>

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setPanelMode({ kind: "empty" })}
                    className="orca-btn-ghost h-8 px-3.5 text-[12.5px]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={savingForm}
                    className="orca-btn-primary h-8 px-4 text-[12.5px]"
                  >
                    {savingForm && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    保存
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-[var(--fg-3)]">
              <Server className="h-8 w-8 opacity-50" />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={startNew}
                  className="orca-btn-primary h-8 px-3.5 text-[12.5px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新增服务器
                </button>
                <button
                  type="button"
                  onClick={openImportView}
                  className="orca-btn-ghost h-8 px-3.5 text-[12.5px]"
                >
                  <Download className="h-3.5 w-3.5" />
                  导入 ~/.ssh/config
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
