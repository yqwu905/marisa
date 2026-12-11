import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  CreateSkillInput,
  ManagedSkillItem,
  SaveSkillPathsInput,
  SetSkillEnabledInput,
  SkillFileContent,
  SkillsOverview,
  SkillSourceKind,
  UpdateSkillInput,
} from "@marisa/shared";
import { copyText } from "../lib/browserCompat";
import {
  filterSkills,
  reconcileSkillSaveCompletion,
  shouldSyncSkillsPathsDraft,
  skillSourceLabel,
  validateSkillName,
} from "../lib/skillsAndMcp";

export interface SkillsPanelProps {
  revision: number;
  onGetOverview: () => Promise<SkillsOverview>;
  onReadContent: (
    id: string,
    relativePath?: string | null
  ) => Promise<SkillFileContent>;
  onCreateSkill: (input: CreateSkillInput) => Promise<ManagedSkillItem>;
  onUpdateSkill: (input: UpdateSkillInput) => Promise<ManagedSkillItem>;
  onDeleteSkill: (id: string) => Promise<boolean>;
  onSetSkillEnabled: (input: SetSkillEnabledInput) => Promise<SkillsOverview>;
  onSaveExtraPaths: (input: SaveSkillPathsInput) => Promise<SkillsOverview>;
  initialState?: {
    overview?: SkillsOverview | null;
    loading?: boolean;
    panelMode?:
      | { kind: "empty" }
      | { kind: "new" }
      | { kind: "detail"; skillId: string }
      | { kind: "paths" };
    loadedFile?: SkillFileContent | null;
    editorDraft?: string;
    pathsDraft?: string[];
  };
}

type PanelMode =
  | { kind: "empty" }
  | { kind: "new" }
  | { kind: "detail"; skillId: string }
  | { kind: "paths" };

const SOURCE_FILTERS: Array<{ id: "all" | SkillSourceKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "marisa", label: "Marisa" },
  { id: "pi", label: "Pi" },
  { id: "agents", label: "Agents" },
  { id: "claude", label: "Claude" },
  { id: "plugin", label: "插件" },
  { id: "custom", label: "自定义" },
];

const SOURCE_BADGE_CLASS: Record<SkillSourceKind, string> = {
  plugin: "bg-[var(--violet-bg)] text-[var(--violet)]",
  marisa: "bg-[var(--info-bg)] text-[var(--info)]",
  pi: "bg-[var(--violet-bg)] text-[var(--violet)]",
  agents: "bg-[var(--surface-2)] text-[var(--fg-2)]",
  claude: "bg-[var(--warning-bg)] text-[var(--warning-text)]",
  pi_settings: "bg-[var(--surface-2)] text-[var(--fg-2)]",
  custom: "bg-[var(--success-bg)] text-[var(--success-text)]",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const SkillsPanel: React.FC<SkillsPanelProps> = ({
  revision,
  onGetOverview,
  onReadContent,
  onCreateSkill,
  onUpdateSkill,
  onDeleteSkill,
  onSetSkillEnabled,
  onSaveExtraPaths,
  initialState,
}) => {
  const [overview, setOverview] = useState<SkillsOverview | null>(
    () => initialState?.overview ?? null
  );
  const [loading, setLoading] = useState(
    () => initialState?.loading ?? initialState?.overview === undefined
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | SkillSourceKind>("all");
  const [panelMode, setPanelMode] = useState<PanelMode>(
    () => initialState?.panelMode ?? { kind: "empty" }
  );

  // Selected skill editor / supporting file viewer state
  const [activeRelPath, setActiveRelPath] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadedFile, setLoadedFile] = useState<SkillFileContent | null>(
    () => initialState?.loadedFile ?? null
  );
  const [editorDraft, setEditorDraft] = useState(
    () => initialState?.editorDraft ?? initialState?.loadedFile?.content ?? ""
  );
  const [savingEdit, setSavingEdit] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  // Create form state
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newDisableModel, setNewDisableModel] = useState(false);
  const [newBody, setNewBody] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Custom paths state
  const [pathsDraft, setPathsDraft] = useState<string[]>(
    () => initialState?.pathsDraft ?? []
  );
  const [newPathInput, setNewPathInput] = useState("");
  const [savingPaths, setSavingPaths] = useState(false);
  const [pathsError, setPathsError] = useState<string | null>(null);
  const [pathsSavedNotice, setPathsSavedNotice] = useState(false);

  const loadSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const editorVersionRef = useRef(0);
  const pathsVersionRef = useRef(0);
  const pathsDirtyRef = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const activeRelPathRef = useRef<string | null>(null);
  const panelKindRef = useRef<PanelMode["kind"]>("empty");
  panelKindRef.current = panelMode.kind;
  selectedIdRef.current = panelMode.kind === "detail" ? panelMode.skillId : null;
  activeRelPathRef.current = activeRelPath;

  const loadSkillFile = useCallback(
    async (skillId: string, relPath: string | null) => {
      const seq = ++readSeqRef.current;
      setFileLoading(true);
      setFileError(null);
      setSavedNotice(false);
      try {
        const res = await onReadContent(skillId, relPath);
        if (readSeqRef.current !== seq) return;
        editorVersionRef.current += 1;
        setLoadedFile(res);
        setEditorDraft(res.content);
      } catch (err) {
        if (readSeqRef.current !== seq) return;
        setLoadedFile(null);
        setEditorDraft("");
        setFileError(errorMessage(err));
      } finally {
        if (readSeqRef.current === seq) {
          setFileLoading(false);
        }
      }
    },
    [onReadContent]
  );

  const fetchOverview = useCallback(
    async (opts?: { selectId?: string; keepMode?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const originSelectionSeq = selectionSeqRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const data = await onGetOverview();
        if (loadSeqRef.current !== seq) return;
        setOverview(data);
        if (shouldSyncSkillsPathsDraft(panelKindRef.current, pathsDirtyRef.current)) {
          const marisaPaths = data.extraPaths
            .filter((p) => p.source === "marisa")
            .map((p) => p.path);
          setPathsDraft(marisaPaths);
        }

        if (opts?.selectId && selectionSeqRef.current === originSelectionSeq) {
          const target = data.skills.find((s) => s.id === opts.selectId);
          if (target) {
            selectionSeqRef.current += 1;
            setPanelMode({ kind: "detail", skillId: target.id });
            setActiveRelPath(null);
            setConfirmDeleteId(null);
            void loadSkillFile(target.id, null);
            return;
          }
        }

        if (opts?.keepMode && (panelKindRef.current === "new" || panelKindRef.current === "paths")) {
          return;
        }

        const currentId = selectedIdRef.current;
        if (currentId && data.skills.some((s) => s.id === currentId)) {
          return;
        }
        if (data.skills.length > 0) {
          const first = data.skills[0];
          selectionSeqRef.current += 1;
          setPanelMode({ kind: "detail", skillId: first.id });
          setActiveRelPath(null);
          setConfirmDeleteId(null);
          void loadSkillFile(first.id, null);
        } else {
          selectionSeqRef.current += 1;
          readSeqRef.current += 1;
          setPanelMode({ kind: "empty" });
          setLoadedFile(null);
          setEditorDraft("");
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
    [loadSkillFile, onGetOverview]
  );

  useEffect(() => {
    void fetchOverview({ keepMode: true });
  }, [fetchOverview, revision]);

  const skills = overview?.skills ?? [];
  const filteredSkills = useMemo(
    () => filterSkills(skills, query, sourceFilter),
    [skills, query, sourceFilter]
  );

  const selectedSkill = useMemo(() => {
    if (panelMode.kind !== "detail") return null;
    return skills.find((s) => s.id === panelMode.skillId) ?? null;
  }, [panelMode, skills]);

  const hasUnsavedEdit =
    panelMode.kind === "detail" &&
    activeRelPath === null &&
    loadedFile !== null &&
    loadedFile.editable &&
    editorDraft !== loadedFile.content;

  const selectSkill = (skill: ManagedSkillItem) => {
    selectionSeqRef.current += 1;
    setPanelMode({ kind: "detail", skillId: skill.id });
    setActiveRelPath(null);
    setConfirmDeleteId(null);
    setSavedNotice(false);
    void loadSkillFile(skill.id, null);
  };

  const openNewSkill = () => {
    selectionSeqRef.current += 1;
    readSeqRef.current += 1;
    setPanelMode({ kind: "new" });
    setNewName("");
    setNewDescription("");
    setNewDisableModel(false);
    setNewBody("");
    setCreateError(null);
    setConfirmDeleteId(null);
  };

  const openPathsView = () => {
    selectionSeqRef.current += 1;
    readSeqRef.current += 1;
    pathsDirtyRef.current = false;
    pathsVersionRef.current += 1;
    const marisaPaths = (overview?.extraPaths ?? [])
      .filter((p) => p.source === "marisa")
      .map((p) => p.path);
    setPathsDraft(marisaPaths);
    setNewPathInput("");
    setPathsError(null);
    setPathsSavedNotice(false);
    setPanelMode({ kind: "paths" });
  };

  const handleToggleEnabled = async (skill: ManagedSkillItem) => {
    if (busyId === skill.id) return;
    setBusyId(skill.id);
    setLoadError(null);
    try {
      const next = await onSetSkillEnabled({
        id: skill.id,
        enabled: !skill.enabled,
      });
      setOverview(next);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const nameErr = validateSkillName(newName);
    if (nameErr) {
      setCreateError(nameErr);
      return;
    }
    if (!newDescription.trim()) {
      setCreateError("请输入描述");
      return;
    }
    const originSelectionSeq = selectionSeqRef.current;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await onCreateSkill({
        name: newName.trim(),
        description: newDescription.trim(),
        body: newBody,
        disableModelInvocation: newDisableModel,
      });
      if (selectionSeqRef.current === originSelectionSeq) {
        await fetchOverview({ selectId: created.id });
      } else {
        await fetchOverview({ keepMode: true });
      }
    } catch (err) {
      if (selectionSeqRef.current === originSelectionSeq) {
        setCreateError(errorMessage(err));
      }
    } finally {
      setCreating(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSkill || !loadedFile?.editable || activeRelPath !== null || savingEdit) {
      return;
    }
    const originSkillId = selectedSkill.id;
    const originSelectionSeq = selectionSeqRef.current;
    const originEditorVersion = editorVersionRef.current;
    const submittedContent = editorDraft;
    setSavingEdit(true);
    setFileError(null);
    setSavedNotice(false);
    try {
      const updated = await onUpdateSkill({
        id: originSkillId,
        content: submittedContent,
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              skills: prev.skills.map((item) =>
                item.id === updated.id ? updated : item
              ),
            }
          : prev
      );
      const completion = reconcileSkillSaveCompletion({
        originSkillId,
        originSelectionSeq,
        currentSelectionSeq: selectionSeqRef.current,
        currentSkillId: selectedIdRef.current,
        currentRelPath: activeRelPathRef.current,
        originEditorVersion,
        currentEditorVersion: editorVersionRef.current,
      });
      if (completion.applyLoadedContent) {
        setLoadedFile((prev) =>
          prev && prev.id === originSkillId
            ? { ...prev, content: submittedContent }
            : prev
        );
        if (completion.showSavedNotice) {
          setSavedNotice(true);
        }
      }
      await fetchOverview({ keepMode: true });
    } catch (err) {
      if (
        selectionSeqRef.current === originSelectionSeq &&
        selectedIdRef.current === originSkillId
      ) {
        setFileError(errorMessage(err));
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (skill: ManagedSkillItem) => {
    if (busyId === skill.id) return;
    const deletingId = skill.id;
    setBusyId(deletingId);
    setFileError(null);
    try {
      await onDeleteSkill(deletingId);
      setConfirmDeleteId((curr) => (curr === deletingId ? null : curr));
      await fetchOverview({ keepMode: true });
    } catch (err) {
      if (selectedIdRef.current === deletingId) {
        setFileError(errorMessage(err));
      }
    } finally {
      setBusyId((curr) => (curr === deletingId ? null : curr));
    }
  };

  const handleCopyPath = async (filePath: string) => {
    if (await copyText(filePath)) {
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1400);
    }
  };

  const handleAddCustomPath = () => {
    const trimmed = newPathInput.trim();
    if (!trimmed) return;
    if (pathsDraft.includes(trimmed)) {
      setNewPathInput("");
      return;
    }
    pathsDirtyRef.current = true;
    pathsVersionRef.current += 1;
    setPathsDraft((prev) => [...prev, trimmed]);
    setNewPathInput("");
    setPathsSavedNotice(false);
    setPathsError(null);
  };

  const handleSavePaths = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingPaths) return;
    const pending = newPathInput.trim();
    const nextPaths =
      pending && !pathsDraft.includes(pending)
        ? [...pathsDraft, pending]
        : pathsDraft;
    const originPathsVersion = pathsVersionRef.current;
    setSavingPaths(true);
    setPathsError(null);
    setPathsSavedNotice(false);
    try {
      const next = await onSaveExtraPaths({ extraPaths: nextPaths });
      setOverview(next);
      if (pathsVersionRef.current === originPathsVersion) {
        pathsDirtyRef.current = false;
        setPathsDraft(
          next.extraPaths
            .filter((p) => p.source === "marisa")
            .map((p) => p.path)
        );
        setNewPathInput("");
        setPathsSavedNotice(true);
      }
    } catch (err) {
      if (pathsVersionRef.current === originPathsVersion) {
        setPathsError(errorMessage(err));
      }
    } finally {
      setSavingPaths(false);
    }
  };

  const piSettingsPaths = (overview?.extraPaths ?? []).filter(
    (p) => p.source === "pi_settings"
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Action Strip */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative w-52 max-w-full">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
            />
            <input
              aria-label="搜索 Skill"
              placeholder="搜索 Skill"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="orca-input h-8 w-full pl-8 pr-2.5 text-[12.5px]"
            />
          </div>

          <div className="inline-flex flex-wrap rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
            {SOURCE_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setSourceFilter(f.id)}
                className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition ${
                  sourceFilter === f.id
                    ? "bg-[var(--surface)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                    : "text-[var(--fg-3)] hover:text-[var(--fg)]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={openPathsView}
            className={`h-8 px-3 text-[12px] ${
              panelMode.kind === "paths" ? "orca-btn-primary" : "orca-btn-ghost"
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            自定义目录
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
            onClick={openNewSkill}
            className="orca-btn-primary h-8 px-3 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            新建 Skill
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
        {/* Left Skills List */}
        <div className="w-64 shrink-0 space-y-2 overflow-y-auto border-r border-[var(--border)] p-3 xl:w-72">
          {overview && overview.diagnostics.length > 0 && (
            <div className="space-y-1 rounded-[9px] bg-[var(--warning-bg)] px-2.5 py-2 text-[11.5px] text-[var(--warning-text)]">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                异常文件 · {overview.diagnostics.length}
              </div>
              <ul className="space-y-0.5 pl-4 text-[11px]">
                {overview.diagnostics.slice(0, 5).map((d, idx) => (
                  <li key={`${d.filePath}-${idx}`} className="truncate" title={`${d.filePath}: ${d.message}`}>
                    {d.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {loading && !overview ? (
            <div className="flex items-center justify-center py-10 text-[var(--fg-3)]">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--fg-3)]">
              {skills.length === 0 ? "暂无 Skills" : "无匹配 Skill"}
            </div>
          ) : (
            filteredSkills.map((skill) => {
              const selected =
                panelMode.kind === "detail" && panelMode.skillId === skill.id;
              const isBusy = busyId === skill.id;
              return (
                <div
                  key={skill.id}
                  onClick={() => selectSkill(skill)}
                  className={`cursor-pointer rounded-[10px] border p-3 transition ${
                    selected
                      ? "border-[var(--border-strong)] bg-[var(--surface-2)] shadow-[var(--shadow-card)]"
                      : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)]"
                  } ${!skill.enabled ? "opacity-65" : ""}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[13px] font-semibold text-[var(--fg)]">
                      {skill.name}
                    </span>
                    <div
                      className="shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        role="switch"
                        aria-label={skill.name}
                        aria-checked={skill.enabled}
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(skill)}
                        className="orca-switch"
                      />
                    </div>
                  </div>

                  <p className="mt-1 line-clamp-2 text-[11.5px] text-[var(--fg-3)]">
                    {skill.description}
                  </p>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] font-medium">
                    <span
                      className={`rounded px-1.5 py-0.5 ${SOURCE_BADGE_CLASS[skill.source]}`}
                    >
                      {skillSourceLabel(skill.source)}
                    </span>
                    {skill.disableModelInvocation && (
                      <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-3)]">
                        仅手动
                      </span>
                    )}
                    {skill.shadowedBy && (
                      <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[var(--warning-text)]">
                        已覆盖
                      </span>
                    )}
                    {skill.supportingFiles.length > 0 && (
                      <span className="font-mono-code rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[var(--fg-3)]">
                        +{skill.supportingFiles.length}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Detail / Create / Paths Pane */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {panelMode.kind === "new" ? (
            <form
              onSubmit={(e) => void handleCreate(e)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-5 py-3">
                <span className="text-[13.5px] font-semibold text-[var(--fg)]">
                  新建 Skill
                </span>
                <button
                  type="button"
                  onClick={() =>
                    skills.length > 0
                      ? selectSkill(skills[0])
                      : setPanelMode({ kind: "empty" })
                  }
                  aria-label="关闭"
                  className="orca-icon-btn h-7 w-7"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[12px] font-medium text-[var(--fg-2)]">
                      名称
                    </span>
                    <input
                      value={newName}
                      onChange={(e) => {
                        setNewName(e.target.value);
                        setCreateError(null);
                      }}
                      placeholder="code-review"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                    />
                  </label>

                  <div className="flex items-end justify-between rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
                    <span className="text-[12.5px] font-medium text-[var(--fg)]">
                      仅手动触发
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-label="仅手动触发"
                      aria-checked={newDisableModel}
                      onClick={() => setNewDisableModel((prev) => !prev)}
                      className="orca-switch"
                    />
                  </div>
                </div>

                <label className="space-y-1">
                  <span className="text-[12px] font-medium text-[var(--fg-2)]">
                    描述
                  </span>
                  <input
                    value={newDescription}
                    onChange={(e) => {
                      setNewDescription(e.target.value);
                      setCreateError(null);
                    }}
                    placeholder="Skill 描述"
                    className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                  />
                </label>

                <label className="flex min-h-0 flex-1 flex-col space-y-1">
                  <span className="text-[12px] font-medium text-[var(--fg-2)]">
                    内容
                  </span>
                  <textarea
                    value={newBody}
                    onChange={(e) => setNewBody(e.target.value)}
                    placeholder="# Instructions"
                    spellCheck={false}
                    className="orca-input font-mono-code min-h-[240px] flex-1 resize-none p-3 text-[12.5px] leading-relaxed"
                  />
                </label>
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
                {createError && (
                  <span
                    role="alert"
                    className="mr-auto text-[12px] text-[var(--danger)]"
                  >
                    {createError}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() =>
                    skills.length > 0
                      ? selectSkill(skills[0])
                      : setPanelMode({ kind: "empty" })
                  }
                  className="orca-btn-ghost h-8 px-3 text-[12.5px]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="orca-btn-primary h-8 px-4 text-[12.5px]"
                >
                  {creating ? "创建中…" : "创建"}
                </button>
              </div>
            </form>
          ) : panelMode.kind === "paths" ? (
            <form
              onSubmit={(e) => void handleSavePaths(e)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-5 py-3">
                <span className="text-[13.5px] font-semibold text-[var(--fg)]">
                  自定义目录
                </span>
                <button
                  type="button"
                  onClick={() =>
                    skills.length > 0
                      ? selectSkill(skills[0])
                      : setPanelMode({ kind: "empty" })
                  }
                  aria-label="关闭"
                  className="orca-icon-btn h-7 w-7"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-5">
                <div className="flex items-center gap-2">
                  <input
                    aria-label="目录路径"
                    value={newPathInput}
                    onChange={(e) => {
                      pathsDirtyRef.current = true;
                      pathsVersionRef.current += 1;
                      setNewPathInput(e.target.value);
                      setPathsSavedNotice(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddCustomPath();
                      }
                    }}
                    placeholder="~/my-skills"
                    spellCheck={false}
                    className="orca-input font-mono-code h-8 flex-1 px-2.5 text-[12.5px]"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomPath}
                    className="orca-btn-ghost h-8 px-3 text-[12px]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加
                  </button>
                </div>

                <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
                  {pathsDraft.length === 0 ? (
                    <div className="px-4 py-6 text-center text-[12.5px] text-[var(--fg-3)]">
                      暂无自定义目录
                    </div>
                  ) : (
                    pathsDraft.map((pathItem) => {
                      const matched = overview?.extraPaths.find(
                        (p) => p.source === "marisa" && p.path === pathItem
                      );
                      return (
                        <div
                          key={pathItem}
                          className="flex items-center justify-between gap-3 px-4 py-2.5"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                matched
                                  ? matched.exists
                                    ? "bg-[var(--success)]"
                                    : "bg-[var(--warning)]"
                                  : "bg-[var(--fg-4)]"
                              }`}
                            />
                            <span
                              className="font-mono-code truncate text-[12px] text-[var(--fg)]"
                              title={matched?.resolvedPath ?? pathItem}
                            >
                              {pathItem}
                            </span>
                          </div>
                          <button
                            type="button"
                            aria-label={`移除 ${pathItem}`}
                            onClick={() => {
                              pathsDirtyRef.current = true;
                              pathsVersionRef.current += 1;
                              setPathsDraft((prev) =>
                                prev.filter((item) => item !== pathItem)
                              );
                              setPathsSavedNotice(false);
                            }}
                            className="orca-icon-btn h-7 w-7 shrink-0 hover:text-[var(--danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>

                {piSettingsPaths.length > 0 && (
                  <section className="space-y-2">
                    <h4 className="px-0.5 text-[12px] font-semibold text-[var(--fg-3)]">
                      Pi 配置路径
                    </h4>
                    <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)]">
                      {piSettingsPaths.map((entry) => (
                        <div
                          key={entry.path}
                          className="flex items-center gap-2 px-4 py-2.5 text-[12px]"
                        >
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              entry.exists
                                ? "bg-[var(--success)]"
                                : "bg-[var(--warning)]"
                            }`}
                          />
                          <span
                            className="font-mono-code truncate text-[var(--fg-2)]"
                            title={entry.resolvedPath}
                          >
                            {entry.path}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
                {pathsError && (
                  <span
                    role="alert"
                    className="mr-auto text-[12px] text-[var(--danger)]"
                  >
                    {pathsError}
                  </span>
                )}
                {!pathsError && pathsSavedNotice && (
                  <span className="mr-auto text-[12px] text-[var(--success-text)]">
                    已保存
                  </span>
                )}
                <button
                  type="submit"
                  disabled={savingPaths}
                  className="orca-btn-primary h-8 px-4 text-[12.5px]"
                >
                  {savingPaths ? "保存中…" : "保存"}
                </button>
              </div>
            </form>
          ) : selectedSkill ? (
            <form
              onSubmit={(e) => void handleSaveEdit(e)}
              className="flex min-h-0 flex-1 flex-col"
            >
              {/* Skill Header */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-[14px] font-semibold text-[var(--fg)]">
                    {selectedSkill.name}
                  </span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${SOURCE_BADGE_CLASS[selectedSkill.source]}`}
                  >
                    {skillSourceLabel(selectedSkill.source)}
                  </span>
                  {selectedSkill.disableModelInvocation && (
                    <span className="shrink-0 rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fg-3)]">
                      仅手动
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    role="switch"
                    aria-label="启用"
                    aria-checked={selectedSkill.enabled}
                    disabled={busyId === selectedSkill.id}
                    onClick={() => void handleToggleEnabled(selectedSkill)}
                    className="orca-switch"
                  />
                  <button
                    type="button"
                    aria-label="复制路径"
                    title="复制路径"
                    onClick={() => void handleCopyPath(selectedSkill.filePath)}
                    className="orca-icon-btn h-7 w-7"
                  >
                    {copiedPath ? (
                      <Check className="h-3.5 w-3.5 text-[var(--success)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                  {selectedSkill.deletable && (
                    confirmDeleteId === selectedSkill.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === selectedSkill.id}
                          onClick={() => void handleDelete(selectedSkill)}
                          className="inline-flex h-7 items-center rounded-[6px] bg-[var(--danger)] px-2.5 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="orca-btn-ghost h-7 px-2 text-[11.5px]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        aria-label="删除"
                        title="删除"
                        onClick={() => setConfirmDeleteId(selectedSkill.id)}
                        className="orca-icon-btn h-7 w-7 hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Path & Shadowed Notice */}
              <div className="shrink-0 space-y-1.5 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2">
                <div
                  className="font-mono-code truncate text-[11.5px] text-[var(--fg-3)]"
                  title={loadedFile?.filePath ?? selectedSkill.filePath}
                >
                  {loadedFile?.filePath ?? selectedSkill.filePath}
                </div>
                {selectedSkill.shadowedBy && (
                  <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--warning-text)]">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span className="font-mono-code truncate" title={selectedSkill.shadowedBy}>
                      已覆盖: {selectedSkill.shadowedBy}
                    </span>
                  </div>
                )}
              </div>

              {/* Supporting Files Strip */}
              {selectedSkill.supportingFiles.length > 0 && (
                <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] bg-[var(--bg-drawer)] px-4 py-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveRelPath(null);
                      void loadSkillFile(selectedSkill.id, null);
                    }}
                    className={`font-mono-code inline-flex shrink-0 items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                      activeRelPath === null
                        ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                    }`}
                  >
                    <FileText className="h-3 w-3" />
                    SKILL.md
                  </button>
                  {selectedSkill.supportingFiles.map((relPath) => (
                    <button
                      key={relPath}
                      type="button"
                      onClick={() => {
                        setActiveRelPath(relPath);
                        void loadSkillFile(selectedSkill.id, relPath);
                      }}
                      className={`font-mono-code inline-flex shrink-0 items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                        activeRelPath === relPath
                          ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                          : "text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                      }`}
                    >
                      <FileText className="h-3 w-3" />
                      {relPath}
                    </button>
                  ))}
                </div>
              )}

              {/* Content Editor / Preview */}
              <div className="flex min-h-0 flex-1 flex-col p-4">
                {fileLoading ? (
                  <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                  </div>
                ) : (
                  <textarea
                    aria-label="Skill 内容"
                    value={editorDraft}
                    readOnly={!loadedFile?.editable || activeRelPath !== null}
                    onChange={(e) => {
                      editorVersionRef.current += 1;
                      setEditorDraft(e.target.value);
                      setSavedNotice(false);
                    }}
                    spellCheck={false}
                    className="orca-input font-mono-code min-h-0 flex-1 resize-none p-3 text-[12.5px] leading-relaxed read-only:opacity-85"
                  />
                )}
              </div>

              {/* Footer */}
              <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
                {fileError && (
                  <span
                    role="alert"
                    className="mr-auto min-w-0 flex-1 truncate text-[12px] text-[var(--danger)]"
                    title={fileError}
                  >
                    {fileError}
                  </span>
                )}
                {!fileError && savedNotice && (
                  <span className="mr-auto text-[12px] text-[var(--success-text)]">
                    已保存
                  </span>
                )}
                {activeRelPath === null && loadedFile?.editable && (
                  <>
                    <button
                      type="button"
                      disabled={!hasUnsavedEdit || savingEdit}
                      onClick={() => {
                        if (loadedFile) {
                          editorVersionRef.current += 1;
                          setEditorDraft(loadedFile.content);
                        }
                        setFileError(null);
                      }}
                      className="orca-btn-ghost h-8 px-3 text-[12px]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      重置
                    </button>
                    <button
                      type="submit"
                      disabled={!hasUnsavedEdit || savingEdit}
                      className="orca-btn-primary h-8 px-4 text-[12.5px]"
                    >
                      {savingEdit ? "保存中…" : "保存"}
                    </button>
                  </>
                )}
              </div>
            </form>
          ) : (
            <div className="flex flex-1 items-center justify-center text-[13px] text-[var(--fg-3)]">
              暂无 Skills
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
