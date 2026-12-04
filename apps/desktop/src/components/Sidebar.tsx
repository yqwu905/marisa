import React from "react";
import {
  ArrowUpCircle,
  BarChart3,
  Folder,
  FolderPlus,
  Laptop,
  MessageSquarePlus,
  Plus,
  Server,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  Eye,
  Edit3,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalRequest,
  Project,
  ProjectFolder,
  SshServer,
  UpdateState,
} from "@marisa/shared";

interface SidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  onSelectProject: (id: string) => void;
  onOpenNewProject: () => void;
  onOpenEditProject: () => void;
  onOpenServers: () => void;
  onOpenTokenStats: () => void;
  tokenStatsActive?: boolean;
  onOpenSettings: () => void;
  updateState: UpdateState | null;
  onOpenUpdates: () => void;
  servers: SshServer[];
  folders: ProjectFolder[];
  sessions: AgentSessionRecord[];
  activeSessionId: string | null;
  pendingApprovals: ApprovalRequest[];
  onSelectSession: (id: string) => void;
  onCreateProjectSession: () => void;
  onCreateFolderSession: (folder: ProjectFolder) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenFilePreview: (folder: ProjectFolder) => void;
  onOpenTerminal: (folder: ProjectFolder) => void;
}

function statusDotClass(status: SshServer["status"]): string {
  switch (status) {
    case "connected":
      return "bg-emerald-400";
    case "connecting":
    case "deploying":
      return "bg-amber-400 animate-pulse";
    case "error":
      return "bg-rose-500";
    default:
      return "bg-zinc-600";
  }
}

export const Sidebar: React.FC<SidebarProps> = ({
  projects,
  activeProjectId,
  onSelectProject,
  onOpenNewProject,
  onOpenEditProject,
  onOpenServers,
  onOpenTokenStats,
  tokenStatsActive = false,
  onOpenSettings,
  updateState,
  onOpenUpdates,
  servers,
  folders,
  sessions,
  activeSessionId,
  pendingApprovals,
  onSelectSession,
  onCreateProjectSession,
  onCreateFolderSession,
  onDeleteSession,
  onOpenFilePreview,
  onOpenTerminal,
}) => {
  const serverById = React.useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );

  const projectSessions = React.useMemo(
    () => sessions.filter((s) => s.scope === "project"),
    [sessions]
  );

  const folderSessionsMap = React.useMemo(() => {
    const map = new Map<string, AgentSessionRecord[]>();
    for (const s of sessions) {
      if (s.scope === "folder" && s.folderId) {
        const list = map.get(s.folderId) ?? [];
        list.push(s);
        map.set(s.folderId, list);
      }
    }
    return map;
  }, [sessions]);

  const approvalCountByRoot = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      map.set(a.rootSessionId, (map.get(a.rootSessionId) ?? 0) + 1);
    }
    return map;
  }, [pendingApprovals]);

  const connectedServersCount = servers.filter((s) => s.status === "connected").length;

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-zinc-800/80 bg-[#0d0d10] select-none xl:w-72">
      {/* Top Header */}
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-3.5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-[13.5px] font-bold text-white shadow-sm">
            M
          </div>
          <span className="text-[15.5px] font-semibold tracking-tight text-zinc-100">
            Marisa
          </span>
          <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[11px] font-medium text-zinc-300">
            Pi
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {updateState &&
          (updateState.status === "available" ||
            updateState.status === "downloading" ||
            updateState.status === "verifying" ||
            updateState.status === "ready" ||
            updateState.status === "installing") ? (
            <button
              type="button"
              onClick={onOpenUpdates}
              title={
                updateState.release
                  ? `查看新版本 ${updateState.release.tagName}`
                  : "查看软件更新"
              }
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition ${
                updateState.status === "ready"
                  ? "bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                  : "bg-indigo-500/20 text-indigo-300 hover:bg-indigo-500/30"
              }`}
            >
              {updateState.status === "downloading" ||
              updateState.status === "verifying" ||
              updateState.status === "installing" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUpCircle className="h-4 w-4" />
              )}
              <span>{updateState.status === "ready" ? "就绪" : "更新"}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenUpdates}
              title="软件更新与版本信息"
              className="rounded-md px-2 py-1 font-mono-code text-[11.5px] text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              v{updateState?.currentVersion ?? "0.1.2"}
            </button>
          )}
          <button
            type="button"
            onClick={onOpenSettings}
            title="全局设置"
            className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <Settings className="h-[18px] w-[18px]" />
          </button>
        </div>
      </div>

      {/* Project Switcher */}
      <div className="border-b border-zinc-800/80 p-3">
        <div className="mb-2 flex items-center justify-between px-1">
          <span className="text-[11.5px] font-semibold uppercase tracking-wider text-zinc-400">
            当前项目
          </span>
          <div className="flex items-center gap-1">
            {activeProjectId && (
              <button
                type="button"
                onClick={onOpenEditProject}
                title="编辑项目与目录"
                className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
              >
                <Edit3 className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onOpenNewProject}
              title="新建项目"
              className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <Plus className="h-[18px] w-[18px]" />
            </button>
          </div>
        </div>

        {projects.length === 0 ? (
          <button
            type="button"
            onClick={onOpenNewProject}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-700 py-2.5 text-[13px] font-medium text-zinc-300 transition hover:border-indigo-500/60 hover:text-indigo-300"
          >
            <FolderPlus className="h-[18px] w-[18px]" />
            创建第一个项目
          </button>
        ) : (
          <select
            value={activeProjectId ?? ""}
            onChange={(e) => onSelectProject(e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-[13.5px] font-medium text-zinc-100 outline-none focus:border-indigo-500/60"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Scrollable Sessions & Folders Tree */}
      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        {activeProjectId && (
          <>
            {/* Project-Level Coordinator Sessions */}
            <div>
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wider text-zinc-400">
                  <Sparkles className="h-4 w-4 text-indigo-400" />
                  项目协调会话
                </span>
                <button
                  type="button"
                  onClick={onCreateProjectSession}
                  title="新建项目级会话（可协调所有文件夹）"
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-indigo-300 transition hover:bg-indigo-500/20"
                >
                  <Plus className="h-4 w-4" />
                  新建
                </button>
              </div>

              {projectSessions.length === 0 ? (
                <div className="px-2 py-1.5 text-[12.5px] text-zinc-400">
                  可跨本地与 SSH 目录编排子 Agent
                </div>
              ) : (
                <div className="space-y-1">
                  {projectSessions.map((s) => {
                    const active = s.id === activeSessionId;
                    const pendingCount = approvalCountByRoot.get(s.id) ?? 0;
                    return (
                      <div
                        key={s.id}
                        onClick={() => onSelectSession(s.id)}
                        className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-[13px] transition ${
                          active
                            ? "bg-indigo-500/20 font-medium text-indigo-100"
                            : "text-zinc-300 hover:bg-zinc-800/60"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {s.status === "running" || s.status === "starting" ? (
                            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-400" />
                          ) : (
                            <span className="h-2 w-2 shrink-0 rounded-full bg-indigo-400" />
                          )}
                          <span className="truncate">{s.title}</span>
                        </div>
                        <div className="flex items-center gap-1">
                          {pendingCount > 0 && (
                            <span
                              title="待确认审批"
                              className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-medium text-amber-300"
                            >
                              <ShieldAlert className="h-3.5 w-3.5" />
                              {pendingCount}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteSession(s.id);
                            }}
                            title="删除会话"
                            className="hidden rounded p-1 text-zinc-400 hover:bg-zinc-700 hover:text-rose-300 group-hover:inline-flex"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Project Folders & Folder Sessions */}
            <div>
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-[11.5px] font-semibold uppercase tracking-wider text-zinc-400">
                  项目文件夹 ({folders.length})
                </span>
                <button
                  type="button"
                  onClick={onOpenEditProject}
                  title="管理项目文件夹"
                  className="rounded-md px-2 py-0.5 text-[12px] font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
                >
                  管理
                </button>
              </div>

              {folders.length === 0 ? (
                <button
                  type="button"
                  onClick={onOpenEditProject}
                  className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 py-2.5 text-[12.5px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                >
                  <FolderPlus className="h-[18px] w-[18px]" />
                  添加本地或 SSH 文件夹
                </button>
              ) : (
                <div className="space-y-2.5">
                  {folders.map((folder) => {
                    const srv =
                      folder.locationType === "ssh" && folder.sshServerId
                        ? serverById.get(folder.sshServerId)
                        : undefined;
                    const fSessions = folderSessionsMap.get(folder.id) ?? [];

                    return (
                      <div
                        key={folder.id}
                        className="rounded-xl border border-zinc-800/75 bg-zinc-900/45 p-2"
                      >
                        <div className="group flex items-center justify-between gap-1.5 px-1 py-0.5">
                          <div className="flex min-w-0 items-center gap-2" title={folder.path}>
                            <Folder className="h-4 w-4 shrink-0 text-zinc-400" />
                            <span className="truncate font-mono-code text-[13px] font-medium text-zinc-100">
                              {folder.alias}
                            </span>
                            {folder.locationType === "local" ? (
                              <Laptop
                                className="h-4 w-4 shrink-0 text-emerald-400/90"
                                aria-label="本地目录"
                              />
                            ) : (
                              <span
                                className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-800/90 px-1.5 py-0.5 text-[11px] font-medium text-sky-300"
                                title={srv ? `${srv.name} (${srv.status})` : "SSH"}
                              >
                                <span
                                  className={`h-2 w-2 rounded-full ${
                                    srv ? statusDotClass(srv.status) : "bg-zinc-500"
                                  }`}
                                />
                                {srv?.name ?? "SSH"}
                              </span>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => onOpenFilePreview(folder)}
                              title="只读文件预览"
                              className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                            >
                              <Eye className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenTerminal(folder)}
                              title="打开终端 Tab"
                              className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
                            >
                              <Terminal className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onCreateFolderSession(folder)}
                              title="在此目录新建会话"
                              className="rounded-md p-1.5 text-zinc-300 transition hover:bg-indigo-500/20 hover:text-indigo-300"
                            >
                              <MessageSquarePlus className="h-4 w-4" />
                            </button>
                          </div>
                        </div>

                        {fSessions.length > 0 && (
                          <div className="mt-1.5 space-y-0.5 border-t border-zinc-800/60 pt-1.5">
                            {fSessions.map((s) => {
                              const active = s.id === activeSessionId;
                              const pendingCount = approvalCountByRoot.get(s.id) ?? 0;
                              return (
                                <div
                                  key={s.id}
                                  onClick={() => onSelectSession(s.id)}
                                  className={`group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-[12.5px] transition ${
                                    active
                                      ? "bg-zinc-800 font-medium text-white"
                                      : "text-zinc-300 hover:bg-zinc-800/50 hover:text-zinc-100"
                                  }`}
                                >
                                  <div className="flex min-w-0 items-center gap-2">
                                    {s.status === "running" || s.status === "starting" ? (
                                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-400" />
                                    ) : (
                                      <span className="h-2 w-2 shrink-0 rounded-full bg-zinc-500" />
                                    )}
                                    <span className="truncate">{s.title}</span>
                                  </div>
                                  <div className="flex items-center gap-1">
                                    {pendingCount > 0 && (
                                      <span className="rounded bg-amber-500/20 px-1.5 text-[11px] font-medium text-amber-300">
                                        {pendingCount}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDeleteSession(s.id);
                                      }}
                                      className="hidden rounded p-0.5 text-zinc-400 hover:text-rose-300 group-hover:inline-flex"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Footer Actions: Token Stats & SSH Server Manager */}
      <div className="space-y-2 border-t border-zinc-800/80 p-3">
        <button
          type="button"
          onClick={onOpenTokenStats}
          className={`flex w-full items-center justify-between rounded-lg border px-3.5 py-2.5 text-[13px] font-medium transition ${
            tokenStatsActive
              ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-100"
              : "border-zinc-800 bg-zinc-900/75 text-zinc-100 hover:border-zinc-700 hover:bg-zinc-800/80"
          }`}
        >
          <span className="inline-flex items-center gap-2.5">
            <BarChart3 className="h-[18px] w-[18px] text-indigo-400" />
            <span>Token 统计</span>
          </span>
          <span className="text-[11px] font-normal text-zinc-400">全局分析</span>
        </button>
        <button
          type="button"
          onClick={onOpenServers}
          className="flex w-full items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/75 px-3.5 py-2.5 text-[13px] font-medium text-zinc-100 transition hover:border-zinc-700 hover:bg-zinc-800/80"
        >
          <span className="inline-flex items-center gap-2.5">
            <Server className="h-[18px] w-[18px] text-sky-400" />
            <span>SSH 服务器管理</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-300">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                connectedServersCount > 0 ? "bg-emerald-400" : "bg-zinc-600"
              }`}
            />
            {connectedServersCount}/{servers.length}
          </span>
        </button>
      </div>
    </aside>
  );
};
