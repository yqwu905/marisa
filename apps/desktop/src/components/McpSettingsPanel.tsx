import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type {
  ImportMcpJsonInput,
  McpConnectionTestResult,
  McpExposure,
  McpProtocolVersion,
  McpServerEntryConfig,
  McpSettingsOverview,
  McpTransportType,
  SaveMcpServerInput,
  SetMcpServerEnabledInput,
  TestMcpServerInput,
} from "@marisa/shared";
import {
  buildSaveMcpServerInput,
  createEmptyMcpServerDraft,
  filterMcpServers,
  formatMcpEndpoint,
  hasInheritedHeadersAcrossOrigin,
  hasJsonCrossOriginInheritedHeaders,
  mcpExposureLabel,
  mcpServerToDraft,
  nextDraftRowId,
  reconcileMcpDeleteCompletion,
  reconcileMcpJsonApplyCompletion,
  reconcileMcpSaveCompletion,
  type McpServerDraft,
} from "../lib/skillsAndMcp";

export interface McpSettingsPanelProps {
  revision: number;
  onGetSettings: () => Promise<McpSettingsOverview>;
  onSaveServer: (input: SaveMcpServerInput) => Promise<McpSettingsOverview>;
  onDeleteServer: (name: string) => Promise<McpSettingsOverview>;
  onSetServerEnabled: (
    input: SetMcpServerEnabledInput
  ) => Promise<McpSettingsOverview>;
  onImportJson: (input: ImportMcpJsonInput) => Promise<McpSettingsOverview>;
  onTestServer: (input: TestMcpServerInput) => Promise<McpConnectionTestResult>;
  initialState?: {
    overview?: McpSettingsOverview | null;
    loading?: boolean;
    panelMode?:
      | { kind: "empty" }
      | { kind: "new" }
      | { kind: "edit"; serverName: string }
      | { kind: "json" };
    draft?: McpServerDraft;
    jsonMode?: "replace" | "merge";
    jsonText?: string;
    jsonBaseRevision?: string | null;
    jsonDirty?: boolean;
    testResults?: Record<string, McpConnectionTestResult>;
  };
}

type PanelMode =
  | { kind: "empty" }
  | { kind: "new" }
  | { kind: "edit"; serverName: string }
  | { kind: "json" };

const field = "orca-input h-8 w-full min-w-0 px-2.5 text-[12.5px]";
const selectField = "orca-input h-8 w-full min-w-0 pl-2.5 pr-7 text-[12.5px]";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const McpSettingsPanel: React.FC<McpSettingsPanelProps> = ({
  revision,
  onGetSettings,
  onSaveServer,
  onDeleteServer,
  onSetServerEnabled,
  onImportJson,
  onTestServer,
  initialState,
}) => {
  const [overview, setOverview] = useState<McpSettingsOverview | null>(
    () => initialState?.overview ?? null
  );
  const [loading, setLoading] = useState(
    () => initialState?.loading ?? initialState?.overview === undefined
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [panelMode, setPanelMode] = useState<PanelMode>(
    () => initialState?.panelMode ?? { kind: "empty" }
  );
  const [draft, setDraft] = useState<McpServerDraft>(
    () => initialState?.draft ?? createEmptyMcpServerDraft()
  );

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [revealedSecrets, setRevealedSecrets] = useState<Set<string>>(
    () => new Set()
  );

  // Test connection state
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, McpConnectionTestResult>
  >(() => initialState?.testResults ?? {});

  // JSON editor/import state
  const [jsonMode, setJsonMode] = useState<"replace" | "merge">(
    () => initialState?.jsonMode ?? "replace"
  );
  const [jsonText, setJsonText] = useState(() => initialState?.jsonText ?? "");
  const [jsonBaseRevision, setJsonBaseRevision] = useState<string | null>(
    () => initialState?.jsonBaseRevision ?? initialState?.overview?.revision ?? null
  );
  const [jsonDirty, setJsonDirty] = useState(
    () => initialState?.jsonDirty ?? false
  );
  const [allowJsonCrossOriginHeaders, setAllowJsonCrossOriginHeaders] =
    useState(false);
  const [importingJson, setImportingJson] = useState(false);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [jsonSavedNotice, setJsonSavedNotice] = useState(false);

  const loadSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const draftVersionRef = useRef(0);
  const jsonVersionRef = useRef(0);
  const formDirtyRef = useRef(false);
  const jsonDirtyRef = useRef(false);
  const jsonModeRef = useRef<"replace" | "merge">(jsonMode);
  jsonModeRef.current = jsonMode;
  const panelModeRef = useRef<PanelMode>(panelMode);
  panelModeRef.current = panelMode;

  const updateDraft = useCallback(
    (updater: (prev: McpServerDraft) => McpServerDraft) => {
      formDirtyRef.current = true;
      draftVersionRef.current += 1;
      setDraft(updater);
    },
    []
  );

  const fetchOverview = useCallback(
    async (opts?: { selectName?: string; keepMode?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const originSelectionSeq = selectionSeqRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const data = await onGetSettings();
        if (loadSeqRef.current !== seq) return;
        setOverview(data);

        if (opts?.selectName && selectionSeqRef.current === originSelectionSeq) {
          const found = data.servers.find((s) => s.name === opts.selectName);
          if (found) {
            selectionSeqRef.current += 1;
            draftVersionRef.current += 1;
            formDirtyRef.current = false;
            setPanelMode({ kind: "edit", serverName: found.name });
            setDraft(mcpServerToDraft(found));
            setConfirmDeleteName(null);
            return;
          }
        }

        const curr = panelModeRef.current;
        if (opts?.keepMode && (curr.kind === "new" || curr.kind === "json")) {
          if (
            curr.kind === "json" &&
            jsonModeRef.current === "replace" &&
            !jsonDirtyRef.current
          ) {
            jsonVersionRef.current += 1;
            setJsonText(data.rawJson);
            setJsonBaseRevision(data.revision);
          }
          return;
        }

        if (curr.kind === "edit") {
          const existing = data.servers.find((s) => s.name === curr.serverName);
          if (existing) {
            if (!formDirtyRef.current) {
              draftVersionRef.current += 1;
              setDraft(mcpServerToDraft(existing));
            }
            return;
          }
        }

        selectionSeqRef.current += 1;
        draftVersionRef.current += 1;
        formDirtyRef.current = false;
        if (data.servers.length > 0) {
          setPanelMode({ kind: "edit", serverName: data.servers[0].name });
          setDraft(mcpServerToDraft(data.servers[0]));
        } else {
          setPanelMode({ kind: "new" });
          setDraft(createEmptyMcpServerDraft());
        }
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        setLoadError(errorMessage(err));
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [onGetSettings]
  );

  useEffect(() => {
    void fetchOverview({ keepMode: true });
  }, [fetchOverview, revision]);

  const servers = overview?.servers ?? [];
  const filteredServers = useMemo(
    () => filterMcpServers(servers, query),
    [servers, query]
  );

  const editingServerName =
    panelMode.kind === "edit" ? panelMode.serverName : null;

  const startEdit = (server: McpServerEntryConfig) => {
    selectionSeqRef.current += 1;
    draftVersionRef.current += 1;
    formDirtyRef.current = false;
    setPanelMode({ kind: "edit", serverName: server.name });
    setDraft(mcpServerToDraft(server));
    setFormError(null);
    setSavedNotice(false);
    setConfirmDeleteName(null);
    setRevealedSecrets(new Set());
  };

  const startNew = () => {
    selectionSeqRef.current += 1;
    draftVersionRef.current += 1;
    formDirtyRef.current = false;
    setPanelMode({ kind: "new" });
    setDraft(createEmptyMcpServerDraft());
    setFormError(null);
    setSavedNotice(false);
    setConfirmDeleteName(null);
    setRevealedSecrets(new Set());
  };

  const openJsonView = () => {
    selectionSeqRef.current += 1;
    jsonVersionRef.current += 1;
    jsonDirtyRef.current = false;
    setJsonDirty(false);
    setAllowJsonCrossOriginHeaders(false);
    setPanelMode({ kind: "json" });
    setJsonMode("replace");
    setJsonText(overview?.rawJson ?? '{\n  "mcpServers": {}\n}\n');
    setJsonBaseRevision(overview?.revision ?? null);
    setJsonError(null);
    setJsonSavedNotice(false);
    setConfirmDeleteName(null);
  };

  const reloadLatestJson = () => {
    if (!overview) return;
    selectionSeqRef.current += 1;
    jsonVersionRef.current += 1;
    jsonDirtyRef.current = false;
    setJsonDirty(false);
    setAllowJsonCrossOriginHeaders(false);
    setJsonText(overview.rawJson);
    setJsonBaseRevision(overview.revision);
    setJsonError(null);
    setJsonSavedNotice(false);
  };

  const toggleRevealSecret = (id: string) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const { input, error } = buildSaveMcpServerInput(
      draft,
      servers.map((s) => s.name)
    );
    if (!input || error) {
      setFormError(error ?? "配置无效");
      return;
    }
    const originSelectionSeq = selectionSeqRef.current;
    const originDraftVersion = draftVersionRef.current;
    setSaving(true);
    setFormError(null);
    setSavedNotice(false);
    try {
      const next = await onSaveServer(input);
      setOverview(next);
      if (input.originalName && input.originalName !== input.name) {
        setTestResults((prev) => {
          const copy = { ...prev };
          delete copy[input.originalName!];
          return copy;
        });
      }
      const action = reconcileMcpSaveCompletion({
        originSelectionSeq,
        currentSelectionSeq: selectionSeqRef.current,
        originDraftVersion,
        currentDraftVersion: draftVersionRef.current,
      });
      if (action !== "ignore") {
        const saved = next.servers.find((s) => s.name === input.name);
        if (saved) {
          setPanelMode({ kind: "edit", serverName: saved.name });
          if (action === "replace_draft") {
            formDirtyRef.current = false;
            draftVersionRef.current += 1;
            setDraft(mcpServerToDraft(saved));
            setSavedNotice(true);
          } else {
            setDraft((prev) => ({
              ...prev,
              originalName: saved.name,
              originalUrl: saved.transport === "http" ? saved.url ?? null : null,
              originalHeaders:
                saved.transport === "http" ? { ...(saved.headers ?? {}) } : {},
              allowCrossOriginHeaders: false,
            }));
          }
        }
      }
    } catch (err) {
      if (selectionSeqRef.current === originSelectionSeq) {
        setFormError(errorMessage(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: McpServerEntryConfig) => {
    if (busyName === server.name) return;
    setBusyName(server.name);
    setLoadError(null);
    try {
      const next = await onSetServerEnabled({
        name: server.name,
        enabled: !server.enabled,
      });
      setOverview(next);
      const curr = panelModeRef.current;
      if (curr.kind === "edit" && curr.serverName === server.name) {
        const updated = next.servers.find((s) => s.name === server.name);
        if (updated) {
          setDraft((prev) => ({ ...prev, enabled: updated.enabled }));
        }
      }
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setBusyName((curr) => (curr === server.name ? null : curr));
    }
  };

  const handleDelete = async (name: string) => {
    if (busyName === name) return;
    setBusyName(name);
    setFormError(null);
    try {
      const next = await onDeleteServer(name);
      setOverview(next);
      setConfirmDeleteName((curr) => (curr === name ? null : curr));
      setTestResults((prev) => {
        const copy = { ...prev };
        delete copy[name];
        return copy;
      });
      if (
        reconcileMcpDeleteCompletion({
          deletingName: name,
          currentPanelMode: panelModeRef.current,
        })
      ) {
        if (next.servers.length > 0) {
          startEdit(next.servers[0]);
        } else {
          startNew();
        }
      }
    } catch (err) {
      const curr = panelModeRef.current;
      if (curr.kind === "edit" && curr.serverName === name) {
        setFormError(errorMessage(err));
      }
    } finally {
      setBusyName((curr) => (curr === name ? null : curr));
    }
  };

  const runTest = async (name: string, serverInput?: SaveMcpServerInput | null) => {
    const testKey = name || "__draft__";
    setTestingName(testKey);
    setFormError(null);
    try {
      const result = await onTestServer({
        name: name || "draft",
        server: serverInput ?? null,
      });
      setTestResults((prev) => ({ ...prev, [testKey]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [testKey]: {
          name: name || "draft",
          status: "failed",
          tools: [],
          hasResources: false,
          error: errorMessage(err),
          durationMs: 0,
        },
      }));
    } finally {
      setTestingName((curr) => (curr === testKey ? null : curr));
    }
  };

  const handleTestDraft = () => {
    const { input, error } = buildSaveMcpServerInput(
      draft,
      servers.map((s) => s.name)
    );
    if (!input || error) {
      setFormError(error ?? "配置无效");
      return;
    }
    void runTest(input.name, input);
  };

  const handleApplyJson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (importingJson) return;
    const originSelectionSeq = selectionSeqRef.current;
    const originJsonVersion = jsonVersionRef.current;
    const originMode = jsonMode;
    const submittedExpectedRevision =
      originMode === "replace" ? jsonBaseRevision : undefined;
    if (originMode === "replace" && !submittedExpectedRevision) {
      setJsonError("配置尚未加载完成，请先刷新");
      return;
    }
    if (hasJsonCrossOriginHeaders && !allowJsonCrossOriginHeaders) {
      setJsonError("地址源已变更，请先确认沿用原请求头");
      return;
    }
    setImportingJson(true);
    setJsonError(null);
    setJsonSavedNotice(false);
    try {
      const next = await onImportJson({
        json: jsonText,
        mode: originMode,
        ...(submittedExpectedRevision
          ? { expectedRevision: submittedExpectedRevision }
          : {}),
        ...(allowJsonCrossOriginHeaders ? { allowCrossOriginHeaders: true } : {}),
      });
      setOverview(next);
      const outcome = reconcileMcpJsonApplyCompletion({
        originSelectionSeq,
        currentSelectionSeq: selectionSeqRef.current,
        originJsonVersion,
        currentJsonVersion: jsonVersionRef.current,
      });
      if (outcome === "reset_to_saved") {
        if (originMode === "replace") {
          jsonVersionRef.current += 1;
          setJsonText(next.rawJson);
          setJsonBaseRevision(next.revision);
        } else {
          jsonVersionRef.current += 1;
          setJsonText("");
          setJsonBaseRevision(next.revision);
        }
        jsonDirtyRef.current = false;
        setJsonDirty(false);
        setAllowJsonCrossOriginHeaders(false);
        setJsonSavedNotice(true);
      } else if (outcome === "advance_base_revision") {
        setJsonBaseRevision(next.revision);
      }
    } catch (err) {
      if (selectionSeqRef.current === originSelectionSeq) {
        setJsonError(errorMessage(err));
      }
    } finally {
      setImportingJson(false);
    }
  };

  const handleFormatJson = () => {
    try {
      const parsed = JSON.parse(jsonText);
      jsonVersionRef.current += 1;
      setJsonText(JSON.stringify(parsed, null, 2) + "\n");
      setJsonError(null);
    } catch (err) {
      setJsonError(errorMessage(err));
    }
  };

  const hasCrossOriginHeaders = hasInheritedHeadersAcrossOrigin(draft);
  const hasJsonCrossOriginHeaders =
    panelMode.kind === "json" &&
    hasJsonCrossOriginInheritedHeaders(jsonText, servers);
  const hasExternalJsonConflict =
    panelMode.kind === "json" &&
    jsonMode === "replace" &&
    jsonDirty &&
    overview !== null &&
    jsonBaseRevision !== null &&
    overview.revision !== jsonBaseRevision;

  const activeTestKey =
    panelMode.kind === "edit"
      ? draft.name.trim() || panelMode.serverName
      : draft.name.trim() || "__draft__";
  const activeTestResult = testResults[activeTestKey] ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Action Strip */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
        <div className="relative w-60 max-w-full">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
          />
          <input
            aria-label="搜索 MCP"
            placeholder="搜索 MCP"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="orca-input h-8 w-full pl-8 pr-2.5 text-[12.5px]"
          />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={openJsonView}
            className={`h-8 px-3 text-[12px] ${
              panelMode.kind === "json" ? "orca-btn-primary" : "orca-btn-ghost"
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            JSON 配置
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchOverview({ keepMode: true })}
            aria-label="刷新"
            title="刷新"
            className="orca-btn-ghost h-8 w-8 p-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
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
      </div>

      {loadError && (
        <div className="mx-5 mt-3 flex items-center gap-2 rounded-[9px] border border-[var(--danger)]/35 bg-[var(--danger-bg)] px-3 py-2 text-[12px] text-[var(--danger)]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{loadError}</span>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Server List */}
        <div className="w-64 shrink-0 space-y-2 overflow-y-auto border-r border-[var(--border)] p-3 xl:w-72">
          {overview && overview.errors.length > 0 && (
            <div className="space-y-1 rounded-[9px] bg-[var(--warning-bg)] px-2.5 py-2 text-[11.5px] text-[var(--warning-text)]">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                配置错误 · {overview.errors.length}
              </div>
              <ul className="space-y-0.5 pl-4 text-[11px]">
                {overview.errors.map((err, idx) => (
                  <li key={idx} className="break-all">
                    {err}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {loading && !overview ? (
            <div className="flex items-center justify-center py-10 text-[var(--fg-3)]">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : filteredServers.length === 0 ? (
            <div className="space-y-3 py-8 text-center text-[12.5px] text-[var(--fg-3)]">
              <div>{servers.length === 0 ? "暂无 MCP 服务器" : "无匹配服务器"}</div>
              {servers.length === 0 && (
                <button
                  type="button"
                  onClick={openJsonView}
                  className="orca-btn-ghost h-8 px-3 text-[12px]"
                >
                  <Code2 className="h-3.5 w-3.5" />
                  导入 JSON
                </button>
              )}
            </div>
          ) : (
            filteredServers.map((srv) => {
              const selected = editingServerName === srv.name;
              const isBusy = busyName === srv.name;
              const isTesting = testingName === srv.name;
              const testResult = testResults[srv.name];
              return (
                <div
                  key={srv.name}
                  onClick={() => startEdit(srv)}
                  className={`cursor-pointer rounded-[10px] border p-3 transition ${
                    selected
                      ? "border-[var(--border-strong)] bg-[var(--surface-2)] shadow-[var(--shadow-card)]"
                      : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)]"
                  } ${!srv.enabled ? "opacity-65" : ""}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-code min-w-0 truncate text-[13px] font-semibold text-[var(--fg)]">
                      {srv.name}
                    </span>
                    <div
                      className="shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        role="switch"
                        aria-label={srv.name}
                        aria-checked={srv.enabled}
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(srv)}
                        className="orca-switch"
                      />
                    </div>
                  </div>

                  <div
                    className="font-mono-code mt-1 truncate text-[11.5px] text-[var(--fg-3)]"
                    title={formatMcpEndpoint(srv)}
                  >
                    {formatMcpEndpoint(srv)}
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] font-medium">
                    <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-2)]">
                      {srv.transport === "http" ? (
                        <Globe className="h-3 w-3" />
                      ) : (
                        <Terminal className="h-3 w-3" />
                      )}
                      {srv.transport === "http" ? "HTTP" : "Stdio"}
                    </span>
                    <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-3)]">
                      {mcpExposureLabel(srv.exposure)}
                    </span>
                    {srv.hasOAuth && (
                      <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[var(--info)]">
                        OAuth
                      </span>
                    )}
                    {srv.authProvider && (
                      <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[var(--info)]">
                        {srv.authProvider}
                      </span>
                    )}
                  </div>

                  {testResult && (
                    <div className="mt-2 flex items-center gap-1.5 text-[11px]">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          testResult.status === "connected"
                            ? "bg-[var(--success)]"
                            : testResult.status === "needs_auth"
                            ? "bg-[var(--warning)]"
                            : "bg-[var(--danger)]"
                        }`}
                      />
                      <span
                        className={`truncate ${
                          testResult.status === "connected"
                            ? "text-[var(--success-text)]"
                            : testResult.status === "needs_auth"
                            ? "text-[var(--warning-text)]"
                            : "text-[var(--danger)]"
                        }`}
                      >
                        {testResult.status === "connected"
                          ? `已连接 · ${testResult.tools.length} 工具`
                          : testResult.status === "needs_auth"
                          ? "需要认证"
                          : testResult.error || "连接失败"}
                      </span>
                    </div>
                  )}

                  <div
                    className="mt-2.5 flex items-center gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      disabled={isTesting}
                      onClick={() => void runTest(srv.name)}
                      className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                    >
                      {isTesting ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                      {isTesting ? "测试中…" : "测试"}
                    </button>

                    {confirmDeleteName === srv.name ? (
                      <div className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleDelete(srv.name)}
                          className="inline-flex h-7 items-center rounded-[6px] bg-[var(--danger)] px-2 text-[11px] font-medium text-white"
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteName(null)}
                          className="orca-btn-ghost h-7 px-2 text-[11px]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteName(srv.name)}
                        title="删除"
                        aria-label={`删除 ${srv.name}`}
                        className="orca-icon-btn ml-auto h-7 w-7 hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Detail / JSON Pane */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {panelMode.kind === "json" ? (
            <form
              onSubmit={(e) => void handleApplyJson(e)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-[var(--fg)]">
                    JSON 配置
                  </div>
                  {overview?.configPath && (
                    <div
                      className="font-mono-code mt-0.5 truncate text-[11.5px] text-[var(--fg-3)]"
                      title={overview.configPath}
                    >
                      {overview.configPath}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <div className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
                    {(
                      [
                        ["replace", "覆盖"],
                        ["merge", "合并导入"],
                      ] as Array<["replace" | "merge", string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          selectionSeqRef.current += 1;
                          jsonVersionRef.current += 1;
                          jsonDirtyRef.current = false;
                          setJsonDirty(false);
                          setAllowJsonCrossOriginHeaders(false);
                          setJsonMode(mode);
                          setJsonError(null);
                          setJsonSavedNotice(false);
                          setJsonText(
                            mode === "replace"
                              ? overview?.rawJson ?? '{\n  "mcpServers": {}\n}\n'
                              : ""
                          );
                          setJsonBaseRevision(overview?.revision ?? null);
                        }}
                        className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition ${
                          jsonMode === mode
                            ? "bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                            : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleFormatJson}
                    className="orca-btn-ghost h-8 px-2.5 text-[12px]"
                  >
                    格式化
                  </button>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col p-4">
                {hasExternalJsonConflict && (
                  <div className="mb-3 flex items-center justify-between gap-2 rounded-[8px] border border-[var(--warning)]/30 bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                    <span className="flex items-center gap-1.5 font-medium">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      配置已更新
                    </span>
                    <button
                      type="button"
                      onClick={reloadLatestJson}
                      className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                    >
                      重新加载
                    </button>
                  </div>
                )}
                {hasJsonCrossOriginHeaders && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[var(--warning)]/30 bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                    <span className="flex items-center gap-1.5 font-medium">
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                      地址源已变更
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--fg)]">
                      <input
                        type="checkbox"
                        checked={allowJsonCrossOriginHeaders}
                        onChange={(e) => {
                          setAllowJsonCrossOriginHeaders(e.target.checked);
                          setJsonError(null);
                        }}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      沿用原请求头
                    </label>
                  </div>
                )}
                <textarea
                  aria-label="MCP JSON"
                  value={jsonText}
                  onChange={(e) => {
                    jsonVersionRef.current += 1;
                    jsonDirtyRef.current = true;
                    setJsonDirty(true);
                    setAllowJsonCrossOriginHeaders(false);
                    setJsonText(e.target.value);
                    setJsonError(null);
                    setJsonSavedNotice(false);
                  }}
                  placeholder={'{\n  "mcpServers": {}\n}'}
                  spellCheck={false}
                  className="orca-input font-mono-code min-h-0 flex-1 resize-none p-3 text-[12.5px] leading-relaxed"
                />
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
                {jsonError && (
                  <span
                    role="alert"
                    className="mr-auto min-w-0 flex-1 truncate text-[12px] text-[var(--danger)]"
                    title={jsonError}
                  >
                    {jsonError}
                  </span>
                )}
                {!jsonError && jsonSavedNotice && (
                  <span className="mr-auto text-[12px] text-[var(--success-text)]">
                    已应用
                  </span>
                )}
                <button
                  type="button"
                  onClick={() =>
                    servers.length > 0 ? startEdit(servers[0]) : startNew()
                  }
                  className="orca-btn-ghost h-8 px-3 text-[12.5px]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={
                    importingJson ||
                    !jsonText.trim() ||
                    hasExternalJsonConflict ||
                    (jsonMode === "replace" && !jsonBaseRevision) ||
                    (hasJsonCrossOriginHeaders && !allowJsonCrossOriginHeaders)
                  }
                  className="orca-btn-primary h-8 px-4 text-[12.5px]"
                >
                  {importingJson ? "应用中…" : "应用"}
                </button>
              </div>
            </form>
          ) : panelMode.kind === "new" || panelMode.kind === "edit" ? (
            <form
              onSubmit={(e) => void handleSave(e)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-mono-code truncate text-[13.5px] font-semibold text-[var(--fg)]">
                    {panelMode.kind === "edit"
                      ? panelMode.serverName
                      : "新增 MCP 服务器"}
                  </span>
                  {draft.hasOAuth && (
                    <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--info)]">
                      OAuth
                    </span>
                  )}
                  {draft.authProvider && (
                    <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--info)]">
                      {draft.authProvider}
                    </span>
                  )}
                  {draft.toolExposureCount > 0 && (
                    <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-3)]">
                      toolExposure: {draft.toolExposureCount}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    disabled={testingName === activeTestKey}
                    onClick={handleTestDraft}
                    className="orca-btn-ghost h-8 px-3 text-[12px]"
                  >
                    {testingName === activeTestKey ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    {testingName === activeTestKey ? "测试中…" : "测试连接"}
                  </button>
                  {panelMode.kind === "edit" && (
                    confirmDeleteName === panelMode.serverName ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyName === panelMode.serverName}
                          onClick={() => void handleDelete(panelMode.serverName)}
                          className="inline-flex h-8 items-center rounded-[7px] bg-[var(--danger)] px-2.5 text-[12px] font-medium text-white"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteName(null)}
                          className="orca-btn-ghost h-8 px-2 text-[12px]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteName(panelMode.serverName)}
                        aria-label="删除"
                        title="删除"
                        className="orca-icon-btn h-8 w-8 hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )
                  )}
                </div>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-5">
                {/* Basic Info */}
                <section className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">名称</span>
                      <input
                        value={draft.name}
                        onChange={(e) => {
                          updateDraft((prev) => ({ ...prev, name: e.target.value }));
                          setSavedNotice(false);
                          setFormError(null);
                        }}
                        placeholder="filesystem"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={field + " font-mono-code"}
                      />
                    </label>

                    <div className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">
                        传输方式
                      </span>
                      <div className="inline-flex h-8 w-full rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
                        {(
                          [
                            ["stdio", "Stdio"],
                            ["http", "Streamable HTTP"],
                          ] as Array<[McpTransportType, string]>
                        ).map(([transport, label]) => (
                          <button
                            key={transport}
                            type="button"
                            onClick={() => {
                              updateDraft((prev) => ({ ...prev, transport }));
                              setSavedNotice(false);
                              setFormError(null);
                            }}
                            className={`flex-1 rounded-[6px] text-[12px] font-medium transition ${
                              draft.transport === transport
                                ? "bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                                : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <label className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">
                        暴露方式
                      </span>
                      <select
                        value={draft.exposure}
                        onChange={(e) => {
                          updateDraft((prev) => ({
                            ...prev,
                            exposure: e.target.value as McpExposure,
                          }));
                          setSavedNotice(false);
                        }}
                        className={selectField}
                      >
                        <option value="direct">直接暴露</option>
                        <option value="deferred">按需搜索</option>
                        {draft.exposure === "codemode" && (
                          <option value="codemode">Codemode</option>
                        )}
                        <option value="hidden">隐藏</option>
                      </select>
                    </label>

                    <div className="flex items-end justify-between rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-1.5">
                      <span className="text-[12.5px] font-medium text-[var(--fg)]">
                        启用
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-label="启用"
                        aria-checked={draft.enabled}
                        onClick={() => {
                          updateDraft((prev) => ({ ...prev, enabled: !prev.enabled }));
                          setSavedNotice(false);
                        }}
                        className="orca-switch"
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_124px_140px]">
                    <label className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">描述</span>
                      <input
                        value={draft.description}
                        onChange={(e) => {
                          updateDraft((prev) => ({
                            ...prev,
                            description: e.target.value,
                          }));
                          setSavedNotice(false);
                        }}
                        placeholder="服务器描述"
                        className={field}
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">
                        超时
                      </span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={1}
                          max={3600}
                          step="any"
                          value={draft.timeout}
                          onChange={(e) => {
                            updateDraft((prev) => ({
                              ...prev,
                              timeout: e.target.value,
                            }));
                            setSavedNotice(false);
                          }}
                          placeholder="60"
                          className={field + " font-mono-code text-right"}
                        />
                        <span className="shrink-0 text-[12px] text-[var(--fg-3)]">
                          秒
                        </span>
                      </div>
                    </label>

                    <label className="space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">
                        协议版本
                      </span>
                      <select
                        value={draft.protocol}
                        onChange={(e) => {
                          updateDraft((prev) => ({
                            ...prev,
                            protocol: e.target.value as McpProtocolVersion,
                          }));
                          setSavedNotice(false);
                        }}
                        className={selectField + " font-mono-code"}
                      >
                        <option value="auto">auto</option>
                        <option value="2026-07-28">2026-07-28</option>
                      </select>
                    </label>
                  </div>
                </section>

                {/* Transport Config */}
                {draft.transport === "stdio" ? (
                  <section className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-[11.5px] text-[var(--fg-3)]">
                          命令
                        </span>
                        <input
                          value={draft.command}
                          onChange={(e) => {
                            updateDraft((prev) => ({
                              ...prev,
                              command: e.target.value,
                            }));
                            setSavedNotice(false);
                            setFormError(null);
                          }}
                          placeholder="npx"
                          autoCapitalize="none"
                          spellCheck={false}
                          className={field + " font-mono-code"}
                        />
                      </label>

                      <label className="space-y-1">
                        <span className="text-[11.5px] text-[var(--fg-3)]">
                          工作目录
                        </span>
                        <input
                          value={draft.cwd}
                          onChange={(e) => {
                            updateDraft((prev) => ({ ...prev, cwd: e.target.value }));
                            setSavedNotice(false);
                          }}
                          placeholder="."
                          autoCapitalize="none"
                          spellCheck={false}
                          className={field + " font-mono-code"}
                        />
                      </label>
                    </div>

                    {/* Args */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] text-[var(--fg-3)]">
                          参数
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            updateDraft((prev) => ({
                              ...prev,
                              args: [
                                ...prev.args,
                                { id: nextDraftRowId("arg"), value: "" },
                              ],
                            }));
                            setSavedNotice(false);
                          }}
                          className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          添加参数
                        </button>
                      </div>

                      {draft.args.map((arg, index) => (
                        <div
                          key={arg.id}
                          className="flex items-center gap-2"
                        >
                          <input
                            aria-label={`参数 ${index + 1}`}
                            value={arg.value}
                            onChange={(e) => {
                              const value = e.target.value;
                              updateDraft((prev) => ({
                                ...prev,
                                args: prev.args.map((row) =>
                                  row.id === arg.id ? { ...row, value } : row
                                ),
                              }));
                              setSavedNotice(false);
                            }}
                            placeholder="-y"
                            autoCapitalize="none"
                            spellCheck={false}
                            className={field + " font-mono-code"}
                          />
                          <button
                            type="button"
                            aria-label={`移除参数 ${index + 1}`}
                            onClick={() => {
                              updateDraft((prev) => ({
                                ...prev,
                                args: prev.args.filter((row) => row.id !== arg.id),
                              }));
                              setSavedNotice(false);
                            }}
                            className="orca-icon-btn h-8 w-8 shrink-0 hover:text-[var(--danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>

                    {/* Env */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] text-[var(--fg-3)]">
                          环境变量
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            updateDraft((prev) => ({
                              ...prev,
                              env: [
                                ...prev.env,
                                { id: nextDraftRowId("env"), key: "", value: "" },
                              ],
                            }));
                            setSavedNotice(false);
                          }}
                          className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          添加变量
                        </button>
                      </div>

                      {draft.env.map((row, index) => {
                        const revealed =
                          revealedSecrets.has(row.id) ||
                          /^\$\{[^}]+\}$/.test(row.value);
                        return (
                          <div
                            key={row.id}
                            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2"
                          >
                            <input
                              aria-label={`变量 ${index + 1} 名称`}
                              value={row.key}
                              onChange={(e) => {
                                const key = e.target.value;
                                updateDraft((prev) => ({
                                  ...prev,
                                  env: prev.env.map((item) =>
                                    item.id === row.id ? { ...item, key } : item
                                  ),
                                }));
                                setSavedNotice(false);
                              }}
                              placeholder="API_KEY"
                              autoCapitalize="none"
                              spellCheck={false}
                              className={field + " font-mono-code"}
                            />
                            <div className="relative min-w-0">
                              <input
                                aria-label={`变量 ${index + 1} 值`}
                                type={revealed ? "text" : "password"}
                                autoComplete="new-password"
                                value={row.value}
                                onChange={(e) => {
                                  const value = e.target.value;
                                  updateDraft((prev) => ({
                                    ...prev,
                                    env: prev.env.map((item) =>
                                      item.id === row.id ? { ...item, value } : item
                                    ),
                                  }));
                                  setSavedNotice(false);
                                }}
                                placeholder="${TOKEN}"
                                spellCheck={false}
                                className={field + " font-mono-code pr-8"}
                              />
                              <button
                                type="button"
                                aria-label={revealed ? "隐藏" : "显示"}
                                onClick={() => toggleRevealSecret(row.id)}
                                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--fg-3)] hover:text-[var(--fg)]"
                              >
                                {revealed ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                            <button
                              type="button"
                              aria-label={`移除变量 ${index + 1}`}
                              onClick={() => {
                                updateDraft((prev) => ({
                                  ...prev,
                                  env: prev.env.filter((item) => item.id !== row.id),
                                }));
                                setSavedNotice(false);
                              }}
                              className="orca-icon-btn h-8 w-8 shrink-0 hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ) : (
                  <section className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
                    <label className="block space-y-1">
                      <span className="text-[11.5px] text-[var(--fg-3)]">URL</span>
                      <input
                        type="url"
                        value={draft.url}
                        onChange={(e) => {
                          const nextUrl = e.target.value;
                          updateDraft((prev) => ({
                            ...prev,
                            url: nextUrl,
                            allowCrossOriginHeaders: false,
                          }));
                          setSavedNotice(false);
                          setFormError(null);
                        }}
                        placeholder="https://example.com/mcp"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={field + " font-mono-code"}
                      />
                    </label>

                    {hasCrossOriginHeaders && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[var(--warning)]/30 bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                        <span className="flex items-center gap-1.5 font-medium">
                          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                          地址源已变更
                        </span>
                        <div className="flex items-center gap-2">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--fg)]">
                            <input
                              type="checkbox"
                              checked={draft.allowCrossOriginHeaders}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                updateDraft((prev) => ({
                                  ...prev,
                                  allowCrossOriginHeaders: checked,
                                }));
                                setFormError(null);
                              }}
                              className="h-3.5 w-3.5 accent-[var(--accent)]"
                            />
                            沿用原请求头
                          </label>
                          <button
                            type="button"
                            onClick={() => {
                              updateDraft((prev) => {
                                const origEntries = Object.entries(
                                  prev.originalHeaders
                                );
                                return {
                                  ...prev,
                                  allowCrossOriginHeaders: false,
                                  headers: prev.headers.filter((row) => {
                                    const key = row.key.trim().toLowerCase();
                                    return !origEntries.some(
                                      ([origKey, origVal]) =>
                                        origKey.trim().toLowerCase() === key &&
                                        origVal === row.value
                                    );
                                  }),
                                };
                              });
                              setFormError(null);
                            }}
                            className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                          >
                            清除原请求头
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] text-[var(--fg-3)]">
                          请求 Header
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            updateDraft((prev) => ({
                              ...prev,
                              headers: [
                                ...prev.headers,
                                { id: nextDraftRowId("hdr"), key: "", value: "" },
                              ],
                            }));
                            setSavedNotice(false);
                          }}
                          className="orca-btn-ghost h-7 px-2.5 text-[11.5px]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          添加 Header
                        </button>
                      </div>

                      {draft.headers.map((row, index) => {
                        const revealed =
                          revealedSecrets.has(row.id) ||
                          /\$\{[^}]+\}/.test(row.value);
                        return (
                          <div
                            key={row.id}
                            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2"
                          >
                            <input
                              aria-label={`Header ${index + 1} 名称`}
                              value={row.key}
                              onChange={(e) => {
                                const key = e.target.value;
                                updateDraft((prev) => ({
                                  ...prev,
                                  headers: prev.headers.map((item) =>
                                    item.id === row.id ? { ...item, key } : item
                                  ),
                                }));
                                setSavedNotice(false);
                              }}
                              placeholder="Authorization"
                              autoCapitalize="none"
                              spellCheck={false}
                              className={field + " font-mono-code"}
                            />
                            <div className="relative min-w-0">
                              <input
                                aria-label={`Header ${index + 1} 值`}
                                type={revealed ? "text" : "password"}
                                autoComplete="new-password"
                                value={row.value}
                                onChange={(e) => {
                                  const value = e.target.value;
                                  updateDraft((prev) => ({
                                    ...prev,
                                    headers: prev.headers.map((item) =>
                                      item.id === row.id ? { ...item, value } : item
                                    ),
                                  }));
                                  setSavedNotice(false);
                                }}
                                placeholder="Bearer ${TOKEN}"
                                spellCheck={false}
                                className={field + " font-mono-code pr-8"}
                              />
                              <button
                                type="button"
                                aria-label={revealed ? "隐藏" : "显示"}
                                onClick={() => toggleRevealSecret(row.id)}
                                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--fg-3)] hover:text-[var(--fg)]"
                              >
                                {revealed ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                            <button
                              type="button"
                              aria-label={`移除 Header ${index + 1}`}
                              onClick={() => {
                                updateDraft((prev) => ({
                                  ...prev,
                                  headers: prev.headers.filter(
                                    (item) => item.id !== row.id
                                  ),
                                }));
                                setSavedNotice(false);
                              }}
                              className="orca-icon-btn h-8 w-8 shrink-0 hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* Connection Test Result */}
                {activeTestResult && (
                  <section className="space-y-3 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-[12.5px] font-medium">
                        {activeTestResult.status === "connected" ? (
                          <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
                        ) : activeTestResult.status === "needs_auth" ? (
                          <ShieldAlert className="h-4 w-4 text-[var(--warning)]" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 text-[var(--danger)]" />
                        )}
                        <span
                          className={
                            activeTestResult.status === "connected"
                              ? "text-[var(--success-text)]"
                              : activeTestResult.status === "needs_auth"
                              ? "text-[var(--warning-text)]"
                              : "text-[var(--danger)]"
                          }
                        >
                          {activeTestResult.status === "connected"
                            ? "已连接"
                            : activeTestResult.status === "needs_auth"
                            ? "需要认证"
                            : "连接失败"}
                        </span>
                        <span className="font-mono-code rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-3)]">
                          {activeTestResult.durationMs} ms
                        </span>
                        {activeTestResult.status === "connected" && (
                          <span className="font-mono-code rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
                            {activeTestResult.tools.length} 工具
                          </span>
                        )}
                        {activeTestResult.hasResources && (
                          <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[11px] text-[var(--info)]">
                            Resources
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setTestResults((prev) => {
                            const copy = { ...prev };
                            delete copy[activeTestKey];
                            return copy;
                          })
                        }
                        aria-label="关闭结果"
                        className="orca-icon-btn h-6 w-6"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {activeTestResult.error && (
                      <pre className="font-mono-code max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-[7px] border border-[var(--danger)]/30 bg-[var(--danger-bg)] p-2.5 text-[11.5px] text-[var(--danger)]">
                        {activeTestResult.error}
                      </pre>
                    )}

                    {activeTestResult.stderrTail && (
                      <pre className="font-mono-code max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-[7px] border border-[var(--border)] bg-[var(--code-bg)] p-2.5 text-[11.5px] text-[var(--fg-2)]">
                        {activeTestResult.stderrTail}
                      </pre>
                    )}

                    {activeTestResult.status === "connected" && (
                      <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)]">
                        {activeTestResult.tools.length === 0 ? (
                          <div className="px-3 py-3 text-center text-[12px] text-[var(--fg-3)]">
                            无可用工具
                          </div>
                        ) : (
                          activeTestResult.tools.map((tool) => (
                            <div
                              key={tool.name}
                              className="flex items-start justify-between gap-3 px-3 py-2 text-[12px]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <Wrench className="h-3 w-3 shrink-0 text-[var(--fg-3)]" />
                                  <span className="font-mono-code font-medium text-[var(--fg)]">
                                    {tool.name}
                                  </span>
                                  {tool.readOnlyHint && (
                                    <span className="rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10px] text-[var(--success-text)]">
                                      只读
                                    </span>
                                  )}
                                  {tool.destructiveHint && (
                                    <span className="rounded bg-[var(--danger-bg)] px-1.5 py-0.5 text-[10px] text-[var(--danger)]">
                                      破坏性
                                    </span>
                                  )}
                                </div>
                                {tool.description && (
                                  <p className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--fg-3)]">
                                    {tool.description}
                                  </p>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </section>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
                {formError && (
                  <span
                    role="alert"
                    className="mr-auto min-w-0 flex-1 truncate text-[12px] text-[var(--danger)]"
                    title={formError}
                  >
                    {formError}
                  </span>
                )}
                {!formError && savedNotice && (
                  <span className="mr-auto text-[12px] text-[var(--success-text)]">
                    已保存
                  </span>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  className="orca-btn-primary h-8 px-4 text-[12.5px]"
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
            </form>
          ) : (
            <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
              暂无 MCP 服务器
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
