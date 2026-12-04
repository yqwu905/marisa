import React, { useState } from "react";
import { FolderPlus, Laptop, Server, Trash2, X } from "lucide-react";
import type {
  ApprovalMode,
  FolderLocationType,
  ModelCatalogItem,
  Project,
  ProjectFolder,
  ProjectFolderInput,
  ProjectInput,
  SshServer,
} from "@marisa/shared";

interface ProjectModalProps {
  mode: "create" | "edit";
  project: Project | null;
  folders: ProjectFolder[];
  servers: SshServer[];
  models: ModelCatalogItem[];
  onClose: () => void;
  onCreateProject: (input: ProjectInput) => Promise<Project>;
  onUpdateProject: (id: string, input: Partial<ProjectInput>) => Promise<Project>;
  onDeleteProject: (id: string) => Promise<void>;
  onAddFolder: (input: ProjectFolderInput) => Promise<ProjectFolder>;
  onRemoveFolder: (id: string) => Promise<void>;
}

export const ProjectModal: React.FC<ProjectModalProps> = ({
  mode,
  project,
  folders,
  servers,
  models,
  onClose,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onAddFolder,
  onRemoveFolder,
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

  // Add Folder sub-form (available when editing an existing project)
  const [alias, setAlias] = useState("");
  const [locationType, setLocationType] = useState<FolderLocationType>("local");
  const [sshServerId, setSshServerId] = useState(servers[0]?.id ?? "");
  const [path, setPath] = useState("");
  const [folderDesc, setFolderDesc] = useState("");

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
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
  };

  const handleAddFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !alias.trim() || !path.trim()) return;
    await onAddFolder({
      projectId: project.id,
      alias: alias.trim(),
      locationType,
      sshServerId: locationType === "ssh" ? sshServerId || null : null,
      path: path.trim(),
      description: folderDesc.trim(),
    });
    setAlias("");
    setPath("");
    setFolderDesc("");
  };

  const serverById = new Map(servers.map((s) => [s.id, s]));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#101014] shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <h2 className="text-[14.5px] font-semibold text-zinc-100">
            {mode === "create" ? "新建项目" : `管理项目 · ${project?.name}`}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 overflow-y-auto p-5">
          <form onSubmit={(e) => void handleSaveProject(e)} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-[12px]">
                <span className="text-zinc-400">项目名称</span>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 LLM Training Platform"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 outline-none focus:border-indigo-500"
                />
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-zinc-400">默认审批策略</span>
                <select
                  value={defaultApprovalMode}
                  onChange={(e) =>
                    setDefaultApprovalMode(e.target.value as ApprovalMode)
                  }
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                >
                  <option value="smart">模型智能审批</option>
                  <option value="auto">自动执行</option>
                  <option value="ask">人工逐条审批</option>
                </select>
              </label>
            </div>

            <label className="block space-y-1 text-[12px]">
              <span className="text-zinc-400">默认模型（可选，留空继承 ~/.pi/agent 默认）</span>
              <select
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
              >
                <option value="">继承本机 Pi 默认模型</option>
                {models.map((m) => (
                  <option key={m.fullId} value={m.fullId}>
                    {m.fullId}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1 text-[12px]">
              <span className="text-zinc-400">项目简介</span>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="简要描述项目目标、仓库关系与整体架构..."
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 outline-none focus:border-indigo-500"
              />
            </label>

            <div className="flex items-center justify-between pt-1">
              {mode === "edit" && project ? (
                <button
                  type="button"
                  onClick={() => {
                    void onDeleteProject(project.id);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] text-rose-400 hover:bg-rose-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除项目
                </button>
              ) : (
                <div />
              )}
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-4 py-1.5 text-[12px] font-medium text-white hover:bg-indigo-500"
              >
                {mode === "create" ? "创建项目" : "保存项目信息"}
              </button>
            </div>
          </form>

          {mode === "edit" && project && (
            <div className="space-y-3 border-t border-zinc-800 pt-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-zinc-100">
                <FolderPlus className="h-4 w-4 text-indigo-400" />
                项目关联文件夹（支持混合本机与多台 SSH 服务器）
              </div>

              {folders.length > 0 && (
                <div className="space-y-1.5">
                  {folders.map((f) => (
                    <div
                      key={f.id}
                      className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-[12px]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-code font-medium text-zinc-100">
                            {f.alias}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[10.5px] text-zinc-300">
                            {f.locationType === "local" ? (
                              <>
                                <Laptop className="h-2.5 w-2.5 text-emerald-400" />
                                本机
                              </>
                            ) : (
                              <>
                                <Server className="h-2.5 w-2.5 text-sky-400" />
                                {serverById.get(f.sshServerId ?? "")?.name ?? "SSH"}
                              </>
                            )}
                          </span>
                        </div>
                        <div className="truncate font-mono-code text-[11px] text-zinc-400">
                          {f.path}
                        </div>
                        {f.description && (
                          <div className="text-[11px] text-zinc-500">{f.description}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void onRemoveFolder(f.id)}
                        className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <form
                onSubmit={(e) => void handleAddFolder(e)}
                className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5"
              >
                <div className="text-[12px] font-medium text-zinc-300">添加新文件夹</div>
                <div className="grid grid-cols-2 gap-2.5">
                  <input
                    required
                    value={alias}
                    onChange={(e) => setAlias(e.target.value)}
                    placeholder="目录别名（如 frontend / trainer）"
                    className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono-code text-[12px] text-zinc-100"
                  />
                  <select
                    value={locationType}
                    onChange={(e) =>
                      setLocationType(e.target.value as FolderLocationType)
                    }
                    className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100"
                  >
                    <option value="local">本地文件夹</option>
                    <option value="ssh">SSH 远端文件夹</option>
                  </select>
                </div>
                {locationType === "ssh" && (
                  <select
                    required
                    value={sshServerId}
                    onChange={(e) => setSshServerId(e.target.value)}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100"
                  >
                    <option value="">选择已添加的 SSH 服务器...</option>
                    {servers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.username}@{s.host})
                      </option>
                    ))}
                  </select>
                )}
                <input
                  required
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  placeholder={
                    locationType === "local"
                      ? "/Users/you/workspace/app"
                      : "/data/projects/trainer"
                  }
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono-code text-[12px] text-zinc-100"
                />
                <input
                  value={folderDesc}
                  onChange={(e) => setFolderDesc(e.target.value)}
                  placeholder="目录职责说明（供项目主协调 Agent 快速了解目录用途）"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    className="rounded-lg bg-zinc-800 px-3 py-1 text-[12px] font-medium text-zinc-100 hover:bg-zinc-700"
                  >
                    添加到项目
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
