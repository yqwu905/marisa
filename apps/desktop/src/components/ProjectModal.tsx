import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  FolderPlus,
  Laptop,
  Loader2,
  Pencil,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalMode,
  FolderLocationType,
  Project,
  ProjectFolder,
  ProjectFolderInput,
  ProjectInput,
  SshPathCompletionResult,
  SshServer,
} from "@marisa/shared";
import { SshPathAutocompleteInput } from "./SshPathAutocompleteInput";

import { ModelPicker } from "./ModelPicker";
import type { ModelOption } from "../lib/modelOptions";

interface ProjectModalProps {
  mode: "create" | "edit";
  project: Project | null;
  projectDataLoading: boolean;
  projectDataError?: string | null;
  onRetryProjectData?: () => Promise<void>;
  folders: ProjectFolder[];
  sessions: AgentSessionRecord[];
  servers: SshServer[];
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  onClose: () => void;
  onCreateProject: (input: ProjectInput) => Promise<Project>;
  onUpdateProject: (id: string, input: Partial<ProjectInput>) => Promise<Project>;
  onDeleteProject: (id: string) => Promise<void>;
  onAddFolder: (input: ProjectFolderInput) => Promise<ProjectFolder>;
  onUpdateFolder: (
    id: string,
    input: Partial<Omit<ProjectFolderInput, "projectId">>
  ) => Promise<ProjectFolder>;
  onRemoveFolder: (id: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onCompleteSshDirectory: (
    serverId: string,
    pathInput?: string,
    limit?: number
  ) => Promise<SshPathCompletionResult>;
}

function expandSshHomePath(raw: string, resolvedHome: string): string {
  const home = resolvedHome === "/" ? "/" : resolvedHome.replace(/\/+$/, "");
  if (raw === "~" || raw === "~/") {
    return home || "/";
  }
  if (raw.startsWith("~/")) {
    const rest = raw.slice(2);
    if (!rest) return home || "/";
    return home === "/" ? `/${rest}` : `${home}/${rest}`;
  }
  return raw;
}

export const ProjectModal: React.FC<ProjectModalProps> = ({
  mode,
  project,
  projectDataLoading,
  projectDataError,
  onRetryProjectData,
  folders,
  sessions,
  servers,
  models,
  modelCatalog,
  onClose,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onAddFolder,
  onUpdateFolder,
  onRemoveFolder,
  onDeleteSession,
  onCompleteSshDirectory,
}) => {
  const [name, setName] = useState(mode === "edit" && project ? project.name : "");
  const [description, setDescription] = useState(
    mode === "edit" && project ? project.description : ""
  );
  const [defaultModel, setDefaultModel] = useState(
    mode === "edit" && project ? project.defaultModel ?? "" : ""
  );
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>(
    mode === "edit" && project ? project.defaultApprovalMode : "smart"
  );
  const [projectSaving, setProjectSaving] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);

  // Add Folder sub-form (available when editing an existing project)
  const [alias, setAlias] = useState("");
  const [locationType, setLocationType] = useState<FolderLocationType>("local");
  const [sshServerId, setSshServerId] = useState(servers[0]?.id ?? "");
  const [path, setPath] = useState("");
  const [folderDesc, setFolderDesc] = useState("");
  const [addingFolder, setAddingFolder] = useState(false);
  const [addFolderError, setAddFolderError] = useState<string | null>(null);

  // Inline Edit Folder state
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editAlias, setEditAlias] = useState("");
  const [editLocationType, setEditLocationType] = useState<FolderLocationType>("local");
  const [editSshServerId, setEditSshServerId] = useState("");
  const [editPath, setEditPath] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [savingFolderEdit, setSavingFolderEdit] = useState(false);
  const [editFolderError, setEditFolderError] = useState<string | null>(null);
  const [removingFolderId, setRemovingFolderId] = useState<string | null>(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);

  // Cache resolved remote home directories per SSH server for consistent `~` expansion on submit
  const resolvedHomeByServerRef = useRef<Record<string, string>>({});
  const handleResolvedHomeChange = useCallback(
    (srvId: string, resolvedHome: string | null) => {
      if (resolvedHome) {
        resolvedHomeByServerRef.current[srvId] = resolvedHome;
      }
    },
    []
  );

  // Keep default sshServerId valid if servers list changes
  useEffect(() => {
    if (sshServerId && !servers.some((s) => s.id === sshServerId)) {
      setSshServerId(servers[0]?.id ?? "");
    } else if (!sshServerId && servers.length > 0) {
      setSshServerId(servers[0].id);
    }
  }, [servers, sshServerId]);

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);

  const projectFolders = useMemo(
    () => (project ? folders.filter((f) => f.projectId === project.id) : []),
    [folders, project]
  );

  const sessionsByFolder = useMemo(() => {
    const map = new Map<string, AgentSessionRecord[]>();
    if (!project) return map;
    for (const s of sessions) {
      if (s.projectId === project.id && s.folderId) {
        const list = map.get(s.folderId) ?? [];
        list.push(s);
        map.set(s.folderId, list);
      }
    }
    return map;
  }, [project, sessions]);

  // Resolve `~` or `~/...` against the target SSH server before submitting to backend.
  const resolveSshPathForSubmit = useCallback(
    async (targetServerId: string, rawPath: string): Promise<string> => {
      if (rawPath === "~" || rawPath.startsWith("~/")) {
        let home = resolvedHomeByServerRef.current[targetServerId];
        if (!home) {
          const probe = await onCompleteSshDirectory(targetServerId, "~", 1);
          home = probe.resolvedHome;
          resolvedHomeByServerRef.current[targetServerId] = home;
        }
        return expandSshHomePath(rawPath, home);
      }
      return rawPath;
    },
    [onCompleteSshDirectory]
  );

  const startEditFolder = (folder: ProjectFolder) => {
    setEditingFolderId(folder.id);
    setEditAlias(folder.alias);
    setEditLocationType(folder.locationType);
    setEditSshServerId(folder.sshServerId ?? servers[0]?.id ?? "");
    setEditPath(folder.path);
    setEditDesc(folder.description);
    setEditFolderError(null);
  };

  const cancelEditFolder = () => {
    setEditingFolderId(null);
    setEditFolderError(null);
  };

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setProjectSaving(true);
    setProjectError(null);
    try {
      if (mode === "create") {
        await onCreateProject({
          name: name.trim(),
          description: description.trim(),
          defaultModel: defaultModel || null,
          defaultApprovalMode,
        });
        onClose();
      } else if (project) {
        await onUpdateProject(project.id, {
          name: name.trim(),
          description: description.trim(),
          defaultModel: defaultModel || null,
          defaultApprovalMode,
        });
        onClose();
      }
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectSaving(false);
    }
  };

  const handleDeleteProject = async () => {
    if (!project) return;
    setProjectSaving(true);
    setProjectError(null);
    try {
      await onDeleteProject(project.id);
      onClose();
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectSaving(false);
    }
  };

  const handleAddFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || projectDataLoading || !alias.trim() || !path.trim()) return;
    if (locationType === "ssh" && !sshServerId) {
      setAddFolderError("请先选择一个 SSH 服务器");
      return;
    }
    setAddingFolder(true);
    setAddFolderError(null);
    try {
      const submitPath =
        locationType === "ssh"
          ? await resolveSshPathForSubmit(sshServerId, path)
          : path;
      await onAddFolder({
        projectId: project.id,
        alias: alias.trim(),
        locationType,
        sshServerId: locationType === "ssh" ? sshServerId : null,
        path: submitPath,
        description: folderDesc.trim(),
      });
      setAlias("");
      setPath("");
      setFolderDesc("");
    } catch (err) {
      setAddFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingFolder(false);
    }
  };

  const handleSaveFolderEdit = async (e: React.FormEvent, folder: ProjectFolder) => {
    e.preventDefault();
    if (projectDataLoading) return;
    const trimmedAlias = editAlias.trim();
    const boundSessions = sessionsByFolder.get(folder.id) ?? [];

    if (!trimmedAlias) {
      setEditFolderError("目录别名不能为空");
      return;
    }
    if (boundSessions.length === 0) {
      if (!editPath.trim()) {
        setEditFolderError("目录路径不能为空");
        return;
      }
      if (editLocationType === "ssh" && !editSshServerId) {
        setEditFolderError("请选择关联的 SSH 服务器");
        return;
      }
    }

    setSavingFolderEdit(true);
    setEditFolderError(null);
    try {
      const patch: Partial<Omit<ProjectFolderInput, "projectId">> =
        boundSessions.length > 0
          ? {
              alias: trimmedAlias,
              description: editDesc.trim(),
            }
          : {
              alias: trimmedAlias,
              locationType: editLocationType,
              sshServerId: editLocationType === "ssh" ? editSshServerId : null,
              path:
                editLocationType === "ssh"
                  ? await resolveSshPathForSubmit(editSshServerId, editPath)
                  : editPath,
              description: editDesc.trim(),
            };
      await onUpdateFolder(folder.id, patch);
      setEditingFolderId(null);
    } catch (err) {
      setEditFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingFolderEdit(false);
    }
  };

  const handleRemoveFolder = async (id: string) => {
    if (projectDataLoading) return;
    setRemovingFolderId(id);
    setAddFolderError(null);
    try {
      await onRemoveFolder(id);
      if (editingFolderId === id) {
        setEditingFolderId(null);
      }
    } catch (err) {
      setAddFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingFolderId(null);
    }
  };

  const handleDeleteBoundSession = async (sessionId: string) => {
    setDeletingSessionId(sessionId);
    setEditFolderError(null);
    try {
      await onDeleteSession(sessionId);
    } catch (err) {
      setEditFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingSessionId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <h2 className="text-[16px] font-semibold text-zinc-100">
            {mode === "create" ? "新建项目" : `管理项目 · ${project?.name}`}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-5 overflow-y-auto p-5">
          {projectError && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-950/35 px-3.5 py-2.5 text-[13px] text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span className="min-w-0 break-words">{projectError}</span>
            </div>
          )}

          <form onSubmit={(e) => void handleSaveProject(e)} className="space-y-3.5">
            <div className="grid grid-cols-2 gap-3.5">
              <label className="space-y-1.5 text-[13px]">
                <span className="font-medium text-zinc-300">项目名称</span>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 LLM Training Platform"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                />
              </label>
              <label className="space-y-1.5 text-[13px]">
                <span className="font-medium text-zinc-300">默认审批策略</span>
                <select
                  value={defaultApprovalMode}
                  onChange={(e) =>
                    setDefaultApprovalMode(e.target.value as ApprovalMode)
                  }
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
                >
                  <option value="smart">模型智能审批</option>
                  <option value="auto">自动执行</option>
                  <option value="ask">人工逐条审批</option>
                </select>
              </label>
            </div>

            <div className="space-y-1.5 text-[13px]">
              <span className="font-medium text-zinc-300">默认模型（可选）</span>
              <ModelPicker
                models={models}
                current={modelCatalog.get(defaultModel)}
                value={defaultModel}
                onChange={setDefaultModel}
                defaultLabel="继承本机 Pi 默认模型"
                label="项目默认模型"
                className="w-full px-3 py-2 text-[13.5px]"
              />
            </div>

            <label className="block space-y-1.5 text-[13px]">
              <span className="font-medium text-zinc-300">项目简介</span>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="简要描述项目目标、仓库关系与整体架构..."
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13.5px] text-zinc-100 outline-none focus:border-indigo-500"
              />
            </label>

            <div className="flex items-center justify-between pt-1">
              {mode === "edit" && project ? (
                <button
                  type="button"
                  disabled={projectSaving}
                  onClick={() => void handleDeleteProject()}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium text-rose-400 transition hover:bg-rose-500/15 disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" />
                  删除项目
                </button>
              ) : (
                <div />
              )}
              <button
                type="submit"
                disabled={projectSaving}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-[13px] font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {projectSaving && <Loader2 className="h-4 w-4 animate-spin" />}
                {mode === "create" ? "创建项目" : "保存项目信息"}
              </button>
            </div>
          </form>

          {mode === "edit" && project && (
            <div className="space-y-3.5 border-t border-zinc-800 pt-4">
              <div className="flex items-center gap-2 text-[14.5px] font-semibold text-zinc-100">
                <FolderPlus className="h-5 w-5 text-indigo-400" />
                项目关联文件夹（支持混合本机与多台 SSH 服务器）
              </div>

              {projectDataLoading ? (
                <div className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-5 text-[13px] text-zinc-400">
                  <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
                  正在加载当前项目的关联文件夹...
                </div>
              ) : (
                <>
                  {projectDataError && (
                    <div className="flex items-start justify-between gap-2.5 rounded-xl border border-amber-500/35 bg-amber-950/25 px-3.5 py-2.5 text-[12.5px] text-amber-200">
                      <div className="flex min-w-0 items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                        <span className="min-w-0 break-words">
                          部分项目数据加载失败：{projectDataError}
                        </span>
                      </div>
                      {onRetryProjectData && (
                        <button
                          type="button"
                          onClick={() => void onRetryProjectData()}
                          className="shrink-0 rounded-md border border-amber-400/40 px-2.5 py-1 text-[12px] font-medium text-amber-200 hover:bg-amber-500/20"
                        >
                          重试
                        </button>
                      )}
                    </div>
                  )}
                  {projectFolders.length > 0 && (
                    <div className="space-y-2">
                      {projectFolders.map((f) => {
                        const isEditing = editingFolderId === f.id;
                        const boundSessions = sessionsByFolder.get(f.id) ?? [];

                        if (isEditing) {
                          return (
                            <form
                              key={f.id}
                              onSubmit={(e) => void handleSaveFolderEdit(e, f)}
                              className="space-y-3 rounded-xl border border-indigo-500/45 bg-indigo-950/15 p-3.5"
                            >
                              <div className="flex items-center justify-between">
                                <span className="text-[13px] font-semibold text-indigo-200">
                                  修改文件夹 · <span className="font-mono-code">{f.alias}</span>
                                </span>
                                <button
                                  type="button"
                                  onClick={cancelEditFolder}
                                  className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                                >
                                  <X className="h-4 w-4" />
                                </button>
                              </div>

                              {boundSessions.length > 0 && (
                                <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2.5 text-[12px] text-amber-200">
                                  <div>
                                    该文件夹已关联 <strong>{boundSessions.length}</strong>{" "}
                                    个会话，当前可修改别名与职责说明；如需变更主机或路径，请先删除下方关联会话：
                                  </div>
                                  <div className="max-h-32 space-y-1 overflow-y-auto">
                                    {boundSessions.map((s) => (
                                      <div
                                        key={s.id}
                                        className="flex items-center justify-between gap-2 rounded-md bg-zinc-950/70 px-2.5 py-1.5 text-[12px]"
                                      >
                                        <div className="flex min-w-0 items-center gap-2">
                                          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-300">
                                            {s.scope === "subagent" ? "子 Agent" : "目录会话"}
                                          </span>
                                          <span className="truncate text-zinc-200" title={s.title}>
                                            {s.title}
                                          </span>
                                        </div>
                                        <button
                                          type="button"
                                          disabled={deletingSessionId === s.id}
                                          onClick={() => void handleDeleteBoundSession(s.id)}
                                          title="删除该关联会话以解锁路径/主机编辑"
                                          className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11.5px] font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                                        >
                                          {deletingSessionId === s.id ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                          ) : (
                                            <Trash2 className="h-3.5 w-3.5" />
                                          )}
                                          删除
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {editFolderError && (
                                <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/35 px-3 py-2 text-[12.5px] text-rose-200">
                                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                                  <span className="min-w-0 break-words">{editFolderError}</span>
                                </div>
                              )}

                              <div className="grid grid-cols-2 gap-2.5">
                                <input
                                  required
                                  value={editAlias}
                                  onChange={(e) => setEditAlias(e.target.value)}
                                  placeholder="目录别名（如 frontend / trainer）"
                                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                                />
                                <select
                                  disabled={boundSessions.length > 0}
                                  value={editLocationType}
                                  onChange={(e) => {
                                    const nextType = e.target.value as FolderLocationType;
                                    setEditLocationType(nextType);
                                    if (nextType === "ssh" && !editSshServerId && servers[0]) {
                                      setEditSshServerId(servers[0].id);
                                    }
                                  }}
                                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500 disabled:cursor-not-allowed disabled:opacity-55"
                                >
                                  <option value="local">本地文件夹</option>
                                  <option value="ssh">SSH 远端文件夹</option>
                                </select>
                              </div>

                              {editLocationType === "ssh" && (
                                <select
                                  required
                                  disabled={boundSessions.length > 0}
                                  value={editSshServerId}
                                  onChange={(e) => setEditSshServerId(e.target.value)}
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500 disabled:cursor-not-allowed disabled:opacity-55"
                                >
                                  <option value="">选择已添加的 SSH 服务器...</option>
                                  {servers.map((s) => (
                                    <option key={s.id} value={s.id}>
                                      {s.name} ({s.username}@{s.host})
                                    </option>
                                  ))}
                                </select>
                              )}

                              {editLocationType === "ssh" ? (
                                <SshPathAutocompleteInput
                                  serverId={editSshServerId}
                                  serverLabel={serverById.get(editSshServerId)?.name}
                                  value={editPath}
                                  onChange={setEditPath}
                                  onComplete={onCompleteSshDirectory}
                                  onResolvedHomeChange={handleResolvedHomeChange}
                                  disabled={boundSessions.length > 0}
                                  autoOpenOnInitialMount={false}
                                />
                              ) : (
                                <input
                                  required
                                  disabled={boundSessions.length > 0}
                                  value={editPath}
                                  onChange={(e) => setEditPath(e.target.value)}
                                  placeholder="/Users/you/workspace/app"
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13px] text-zinc-100 outline-none focus:border-indigo-500 disabled:cursor-not-allowed disabled:opacity-55"
                                />
                              )}

                              <input
                                value={editDesc}
                                onChange={(e) => setEditDesc(e.target.value)}
                                placeholder="目录职责说明（供项目主协调 Agent 快速了解目录用途）"
                                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                              />

                              <div className="flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={cancelEditFolder}
                                  disabled={savingFolderEdit}
                                  className="rounded-lg border border-zinc-700 px-3 py-1.5 text-[12.5px] font-medium text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
                                >
                                  取消
                                </button>
                                <button
                                  type="submit"
                                  disabled={savingFolderEdit}
                                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                                >
                                  {savingFolderEdit ? (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  ) : (
                                    <Check className="h-4 w-4" />
                                  )}
                                  保存修改
                                </button>
                              </div>
                            </form>
                          );
                        }

                        return (
                          <div
                            key={f.id}
                            className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/55 px-3.5 py-2.5 text-[13px]"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono-code font-medium text-zinc-100">
                                  {f.alias}
                                </span>
                                <span className="inline-flex items-center gap-1.5 rounded-md bg-zinc-800 px-2 py-0.5 text-[11.5px] font-medium text-zinc-300">
                                  {f.locationType === "local" ? (
                                    <>
                                      <Laptop className="h-3.5 w-3.5 text-emerald-400" />
                                      本机
                                    </>
                                  ) : (
                                    <>
                                      <Server className="h-3.5 w-3.5 text-sky-400" />
                                      {serverById.get(f.sshServerId ?? "")?.name ?? "SSH"}
                                    </>
                                  )}
                                </span>
                              </div>
                              <div className="truncate font-mono-code text-[12.5px] text-zinc-400">
                                {f.path}
                              </div>
                              {f.description && (
                                <div className="text-[12.5px] text-zinc-400/90">
                                  {f.description}
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => startEditFolder(f)}
                                title="修改文件夹"
                                className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-indigo-300"
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                disabled={removingFolderId === f.id}
                                onClick={() => void handleRemoveFolder(f.id)}
                                title="移除文件夹"
                                className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-50"
                              >
                                {removingFolderId === f.id ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Trash2 className="h-4 w-4" />
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <form
                    onSubmit={(e) => void handleAddFolder(e)}
                    className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
                  >
                    <div className="text-[13.5px] font-semibold text-zinc-200">
                      添加新文件夹
                    </div>

                    {addFolderError && (
                      <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/35 px-3 py-2 text-[12.5px] text-rose-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                        <span className="min-w-0 break-words">{addFolderError}</span>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2.5">
                      <input
                        required
                        value={alias}
                        onChange={(e) => setAlias(e.target.value)}
                        placeholder="目录别名（如 frontend / trainer）"
                        className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                      <select
                        value={locationType}
                        onChange={(e) => {
                          const nextType = e.target.value as FolderLocationType;
                          setLocationType(nextType);
                          setAddFolderError(null);
                          if (nextType === "ssh" && !sshServerId && servers[0]) {
                            setSshServerId(servers[0].id);
                          }
                        }}
                        className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                      >
                        <option value="local">本地文件夹</option>
                        <option value="ssh">SSH 远端文件夹</option>
                      </select>
                    </div>
                    {locationType === "ssh" && (
                      <select
                        required
                        value={sshServerId}
                        onChange={(e) => {
                          setSshServerId(e.target.value);
                          setAddFolderError(null);
                        }}
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                      >
                        <option value="">选择已添加的 SSH 服务器...</option>
                        {servers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.username}@{s.host})
                          </option>
                        ))}
                      </select>
                    )}

                    {locationType === "ssh" ? (
                      <SshPathAutocompleteInput
                        serverId={sshServerId}
                        serverLabel={serverById.get(sshServerId)?.name}
                        value={path}
                        onChange={setPath}
                        onComplete={onCompleteSshDirectory}
                        onResolvedHomeChange={handleResolvedHomeChange}
                        autoOpenOnInitialMount={true}
                      />
                    ) : (
                      <input
                        required
                        value={path}
                        onChange={(e) => setPath(e.target.value)}
                        placeholder="/Users/you/workspace/app"
                        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono-code text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                      />
                    )}

                    <input
                      value={folderDesc}
                      onChange={(e) => setFolderDesc(e.target.value)}
                      placeholder="目录职责说明（供项目主协调 Agent 快速了解目录用途）"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[13px] text-zinc-100 outline-none focus:border-indigo-500"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={addingFolder}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 px-3.5 py-1.5 text-[13px] font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        {addingFolder && <Loader2 className="h-4 w-4 animate-spin" />}
                        添加到项目
                      </button>
                    </div>
                  </form>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
