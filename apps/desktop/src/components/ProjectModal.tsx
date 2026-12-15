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
import { ApprovalModePicker } from "./OptionPicker";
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
  const [systemPrompt, setSystemPrompt] = useState(
    mode === "edit" ? project?.systemPrompt ?? "" : ""
  );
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
          systemPrompt,
          defaultModel: defaultModel || null,
          defaultApprovalMode,
        });
        onClose();
      } else if (project) {
        await onUpdateProject(project.id, {
          name: name.trim(),
          description: description.trim(),
          ...(systemPrompt !== (project.systemPrompt ?? "") && { systemPrompt }),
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--popover)] shadow-[var(--shadow-popover)]">
        <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
          <h2 className="text-[15px] font-semibold text-[var(--fg)]">
            {mode === "create" ? "新建项目" : project?.name ?? "项目"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭项目设置"
            className="orca-icon-btn h-7 w-7"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 overflow-y-auto p-5">
          {projectError && (
            <div className="flex items-start gap-2 rounded-[9px] bg-[var(--danger-bg)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{projectError}</span>
            </div>
          )}

          <form onSubmit={(e) => void handleSaveProject(e)} className="space-y-3.5">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--fg-3)]">名称</span>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="项目名称"
                  className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                />
              </label>
              <div className="space-y-1 text-[12px]">
                <span className="block text-[var(--fg-3)]">默认审批</span>
                <ApprovalModePicker
                  value={defaultApprovalMode}
                  onChange={setDefaultApprovalMode}
                  label="默认审批"
                  className="h-8 w-full text-[12.5px]"
                />
              </div>
            </div>

            <div className="space-y-1 text-[12px]">
              <span className="text-[var(--fg-3)]">默认模型</span>
              <ModelPicker
                models={models}
                current={modelCatalog.get(defaultModel)}
                value={defaultModel}
                onChange={setDefaultModel}
                defaultLabel="默认模型"
                label="项目默认模型"
                className="h-8 w-full text-[12.5px]"
              />
            </div>

            <label className="block space-y-1 text-[12px]">
              <span className="text-[var(--fg-3)]">简介</span>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="简介"
                className="orca-input w-full resize-none px-2.5 py-2 text-[12.5px]"
              />
            </label>

            <label className="block space-y-1 text-[12px]">
              <span className="text-[var(--fg-3)]">系统提示词</span>
              <textarea
                rows={5}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                className="orca-input w-full resize-y px-2.5 py-2 text-[12.5px]"
              />
            </label>

            <div className="flex items-center justify-between pt-1">
              {mode === "edit" && project ? (
                <button
                  type="button"
                  disabled={projectSaving}
                  onClick={() => void handleDeleteProject()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[7px] px-3 text-[12.5px] font-medium text-[var(--danger)] transition hover:bg-[var(--danger-bg)] disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除项目
                </button>
              ) : (
                <div />
              )}
              <button
                type="submit"
                disabled={projectSaving}
                className="orca-btn-primary h-8 px-4 text-[12.5px]"
              >
                {projectSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {mode === "create" ? "创建" : "保存"}
              </button>
            </div>
          </form>

          {mode === "edit" && project && (
            <div className="space-y-3 border-t border-[var(--border)] pt-4">
              <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--fg)]">
                <FolderPlus className="h-4 w-4 text-[var(--fg-3)]" />
                项目文件夹
              </div>

              {projectDataLoading ? (
                <div className="flex items-center gap-2 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-[12.5px] text-[var(--fg-3)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  加载中…
                </div>
              ) : (
                <>
                  {projectDataError && (
                    <div className="flex items-start justify-between gap-2 rounded-[9px] bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                      <div className="flex min-w-0 items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                        <span className="min-w-0 break-words">{projectDataError}</span>
                      </div>
                      {onRetryProjectData && (
                        <button
                          type="button"
                          onClick={() => void onRetryProjectData()}
                          className="orca-btn-ghost h-6.5 shrink-0 px-2 text-[11.5px]"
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
                              className="space-y-2.5 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] p-3.5"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-mono-code text-[12.5px] font-semibold text-[var(--fg)]">
                                  {f.alias}
                                </span>
                                <button
                                  type="button"
                                  onClick={cancelEditFolder}
                                  aria-label="取消编辑目录"
                                  className="orca-icon-btn h-6 w-6"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>

                              {boundSessions.length > 0 && (
                                <div className="space-y-1.5 rounded-[8px] bg-[var(--warning-bg)] px-3 py-2 text-[12px] text-[var(--warning-text)]">
                                  <div className="font-medium">
                                    关联会话 ({boundSessions.length})
                                  </div>
                                  <div className="max-h-32 space-y-1 overflow-y-auto">
                                    {boundSessions.map((s) => (
                                      <div
                                        key={s.id}
                                        className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--surface)] px-2.5 py-1 text-[11.5px] text-[var(--fg)]"
                                      >
                                        <span className="truncate">{s.title}</span>
                                        <button
                                          type="button"
                                          disabled={deletingSessionId === s.id}
                                          onClick={() => void handleDeleteBoundSession(s.id)}
                                          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--danger)] hover:bg-[var(--danger-bg)] disabled:opacity-50"
                                        >
                                          {deletingSessionId === s.id ? (
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                          ) : (
                                            <Trash2 className="h-3 w-3" />
                                          )}
                                          删除
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {editFolderError && (
                                <div className="flex items-start gap-2 rounded-[8px] bg-[var(--danger-bg)] px-3 py-2 text-[12px] text-[var(--danger)]">
                                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <span className="min-w-0 break-words">{editFolderError}</span>
                                </div>
                              )}

                              <div className="grid grid-cols-2 gap-2.5">
                                <input
                                  required
                                  value={editAlias}
                                  onChange={(e) => setEditAlias(e.target.value)}
                                  placeholder="目录别名"
                                  className="orca-input font-mono-code h-8 px-2.5 text-[12.5px]"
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
                                  className="orca-input h-8 pl-2.5 pr-7 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-55"
                                >
                                  <option value="local">本地</option>
                                  <option value="ssh">SSH</option>
                                </select>
                              </div>

                              {editLocationType === "ssh" && (
                                <select
                                  required
                                  disabled={boundSessions.length > 0}
                                  value={editSshServerId}
                                  onChange={(e) => setEditSshServerId(e.target.value)}
                                  className="orca-input h-8 w-full pl-2.5 pr-7 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-55"
                                >
                                  <option value="">选择 SSH 服务器</option>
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
                                  placeholder="/path/to/folder"
                                  className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-55"
                                />
                              )}

                              <input
                                value={editDesc}
                                onChange={(e) => setEditDesc(e.target.value)}
                                placeholder="备注"
                                className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                              />

                              <div className="flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={cancelEditFolder}
                                  aria-label="取消编辑目录"
                                  disabled={savingFolderEdit}
                                  className="orca-btn-ghost h-7.5 px-3 text-[12px]"
                                >
                                  取消
                                </button>
                                <button
                                  type="submit"
                                  disabled={savingFolderEdit}
                                  className="orca-btn-primary h-7.5 px-3 text-[12px]"
                                >
                                  {savingFolderEdit ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Check className="h-3.5 w-3.5" />
                                  )}
                                  保存
                                </button>
                              </div>
                            </form>
                          );
                        }

                        return (
                          <div
                            key={f.id}
                            className="flex items-center justify-between gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-[12.5px]"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono-code font-medium text-[var(--fg)]">
                                  {f.alias}
                                </span>
                                <span className="inline-flex items-center gap-1 rounded-[5px] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">
                                  {f.locationType === "local" ? (
                                    <>
                                      <Laptop className="h-3 w-3 text-[var(--success)]" />
                                      local
                                    </>
                                  ) : (
                                    <>
                                      <Server className="h-3 w-3 text-[var(--info)]" />
                                      {serverById.get(f.sshServerId ?? "")?.name ?? "SSH"}
                                    </>
                                  )}
                                </span>
                              </div>
                              <div className="font-mono-code truncate text-[12px] text-[var(--fg-3)]">
                                {f.path}
                              </div>
                              {f.description && (
                                <div className="text-[12px] text-[var(--fg-3)]">
                                  {f.description}
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => startEditFolder(f)}
                                title="编辑"
                                className="orca-icon-btn h-7 w-7"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={removingFolderId === f.id}
                                onClick={() => void handleRemoveFolder(f.id)}
                                title="移除"
                                className="orca-icon-btn h-7 w-7 hover:text-[var(--danger)]"
                              >
                                {removingFolderId === f.id ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5" />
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
                    className="space-y-2.5 rounded-[10px] border border-[var(--border)] bg-[var(--surface)] p-3.5"
                  >
                    <div className="text-[12.5px] font-semibold text-[var(--fg)]">
                      添加文件夹
                    </div>

                    {addFolderError && (
                      <div className="flex items-start gap-2 rounded-[8px] bg-[var(--danger-bg)] px-3 py-2 text-[12px] text-[var(--danger)]">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="min-w-0 break-words">{addFolderError}</span>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2.5">
                      <input
                        required
                        value={alias}
                        onChange={(e) => setAlias(e.target.value)}
                        placeholder="目录别名"
                        className="orca-input font-mono-code h-8 px-2.5 text-[12.5px]"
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
                        className="orca-input h-8 pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="local">本地</option>
                        <option value="ssh">SSH</option>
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
                        className="orca-input h-8 w-full pl-2.5 pr-7 text-[12.5px]"
                      >
                        <option value="">选择 SSH 服务器</option>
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
                        placeholder="/path/to/folder"
                        className="orca-input font-mono-code h-8 w-full px-2.5 text-[12.5px]"
                      />
                    )}

                    <input
                      value={folderDesc}
                      onChange={(e) => setFolderDesc(e.target.value)}
                      placeholder="备注"
                      className="orca-input h-8 w-full px-2.5 text-[12.5px]"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={addingFolder}
                        className="orca-btn-primary h-8 px-3.5 text-[12px]"
                      >
                        {addingFolder && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        添加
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
