import { SessionDisplayStatus } from "../lib/sessionActivity";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowUpCircle,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Columns3,
  Edit3,
  Eye,
  Folder,
  FolderPlus,
  Globe,
  HelpCircle,
  LayoutList,
  Loader2,
  MessageSquarePlus,
  Moon,
  Pencil,
  Plus,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalRequest,
  AskUserQuestionRequest,
  Project,
  ProjectFolder,
  SidebarProjectMode,
  SshServer,
  UpdateState,
} from "@marisa/shared";
import { isStandardSession } from "../lib/rightPanel";
import {
  canArchiveSession,
  collectBusyRootSessionIds,
  collectSidebarArchivedSessions,
  isArchivedSession,
  type SidebarArchivedSessionItem,
} from "../lib/sessionArchive";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

import { SIDEBAR_WIDTH_BOUNDS } from "../lib/sidebarLayout";

interface SidebarProps {
  width?: number;
  projects: Project[];
  activeProjectId: string | null;
  sidebarProjectMode: SidebarProjectMode;
  resolvedTheme: "dark" | "light";
  onToggleSidebarProjectMode: () => void;
  onToggleTheme: () => void;
  onSelectProject: (id: string) => void;
  onOpenHome: () => void;
  onOpenNewProject: () => void;
  onOpenEditProject: (projectId?: string) => void;
  onOpenTasksBoard: () => void;
  tasksBoardActive: boolean;
  activeProjectTaskCount: number;
  onOpenTokenStats: () => void;
  tokenStatsActive: boolean;
  onOpenSettings: (tab?: "general" | "models" | "ssh") => void;
  settingsActive: boolean;
  updateState: UpdateState | null;
  onOpenUpdates: () => void;
  servers: SshServer[];
  folders: ProjectFolder[];
  foldersByProject: Record<string, ProjectFolder[]>;
  sessions: AgentSessionRecord[];
  sessionsByProject: Record<string, AgentSessionRecord[]>;
  activeSessionId: string | null;
  recappingTitleBySession?: Record<string, boolean>;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  onSelectSession: (projectId: string, sessionId: string) => void;
  onCreateProjectSession: (projectId: string) => void;
  onCreateFolderSession: (projectId: string, folder: ProjectFolder) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void> | void;
  onSetSessionArchived: (sessionId: string, archived: boolean) => Promise<unknown> | void;
  onDeleteSession: (sessionId: string) => void;
  onOpenFilePreview: (folder: ProjectFolder) => void;
  onOpenTerminal: (folder: ProjectFolder) => void;
}

function serverDotColor(status: SshServer["status"]): string {
  switch (status) {
    case "connected":
      return "bg-[var(--success)]";
    case "connecting":
    case "deploying":
      return "bg-[var(--working)] animate-pulse";
    case "error":
      return "bg-[var(--danger)]";
    default:
      return "bg-[var(--fg-4)]";
  }
}

function shortModelLabel(model: string | null): string | null {
  if (!model) return null;
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

export const Sidebar: React.FC<SidebarProps> = ({
  width = SIDEBAR_WIDTH_BOUNDS.left.default,
  projects,
  activeProjectId,
  sidebarProjectMode,
  resolvedTheme,
  onToggleSidebarProjectMode,
  onToggleTheme,
  onSelectProject,
  onOpenHome,
  onOpenNewProject,
  onOpenEditProject,
  onOpenTasksBoard,
  tasksBoardActive,
  activeProjectTaskCount,
  onOpenTokenStats,
  tokenStatsActive,
  onOpenSettings,
  settingsActive,
  updateState,
  onOpenUpdates,
  servers,
  folders,
  foldersByProject,
  sessions,
  sessionsByProject,
  activeSessionId,
  recappingTitleBySession,
  pendingQuestions,
  pendingApprovals,
  onSelectSession,
  onCreateProjectSession,
  onCreateFolderSession,
  onRenameSession,
  onSetSessionArchived,
  onDeleteSession,
  onOpenFilePreview,
  onOpenTerminal,
}) => {
  const [query, setQuery] = useState("");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [searchArchivedOverride, setSearchArchivedOverride] = useState<boolean | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCancelledRef = useRef(false);
  const normalizedQuery = query.trim().toLowerCase();

  useEffect(() => {
    if (!editingSessionId) return;
    const el = renameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [editingSessionId]);

  const startRename = (s: AgentSessionRecord) => {
    renameCancelledRef.current = false;
    setEditingSessionId(s.id);
    setEditingTitle(s.title);
  };

  const cancelRename = () => {
    renameCancelledRef.current = true;
    setEditingSessionId(null);
    setEditingTitle("");
  };

  const commitRename = (s: AgentSessionRecord) => {
    if (renameCancelledRef.current) {
      renameCancelledRef.current = false;
      return;
    }
    renameCancelledRef.current = true;
    const next = editingTitle.replace(/\s+/g, " ").trim();
    setEditingSessionId(null);
    setEditingTitle("");
    if (next && next !== s.title) {
      void Promise.resolve(onRenameSession(s.id, next)).catch(() => {});
    }
  };

  const serverById = useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );

  const approvalCountByRoot = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      map.set(a.rootSessionId, (map.get(a.rootSessionId) ?? 0) + 1);
    }
    return map;
  }, [pendingApprovals]);

  const questionCountByRoot = useMemo(() => {
    const map = new Map<string, number>();
    for (const q of pendingQuestions) {
      map.set(q.rootSessionId, (map.get(q.rootSessionId) ?? 0) + 1);
    }
    return map;
  }, [pendingQuestions]);

  const connectedServersCount = servers.filter(
    (s) => s.status === "connected"
  ).length;

  const hasActionableUpdate =
    updateState &&
    (updateState.status === "available" ||
      updateState.status === "downloading" ||
      updateState.status === "verifying" ||
      updateState.status === "ready" ||
      updateState.status === "installing");

  const getProjectFolders = (projectId: string): ProjectFolder[] => {
    if (projectId === activeProjectId && folders.length > 0) return folders;
    return foldersByProject[projectId] ?? (projectId === activeProjectId ? folders : []);
  };

  const getRawProjectSessions = (projectId: string): AgentSessionRecord[] =>
    projectId === activeProjectId && sessions.length > 0
      ? sessions
      : sessionsByProject[projectId] ?? (projectId === activeProjectId ? sessions : []);

  const getProjectSessions = (projectId: string): AgentSessionRecord[] =>
    getRawProjectSessions(projectId).filter(
      (s) => isStandardSession(s) && !isArchivedSession(s)
    );

  const allArchivedItems = useMemo(
    () =>
      collectSidebarArchivedSessions({
        projects,
        activeProjectId,
        sidebarProjectMode,
        folders,
        foldersByProject,
        sessions,
        sessionsByProject,
      }),
    [
      projects,
      activeProjectId,
      sidebarProjectMode,
      folders,
      foldersByProject,
      sessions,
      sessionsByProject,
    ]
  );

  const filteredArchivedItems = useMemo(
    () =>
      normalizedQuery
        ? collectSidebarArchivedSessions({
            projects,
            activeProjectId,
            sidebarProjectMode,
            folders,
            foldersByProject,
            sessions,
            sessionsByProject,
            query: normalizedQuery,
          })
        : allArchivedItems,
    [
      normalizedQuery,
      allArchivedItems,
      projects,
      activeProjectId,
      sidebarProjectMode,
      folders,
      foldersByProject,
      sessions,
      sessionsByProject,
    ]
  );

  const isActiveSessionArchived = useMemo(
    () =>
      Boolean(
        activeSessionId &&
          allArchivedItems.some((item) => item.session.id === activeSessionId)
      ),
    [activeSessionId, allArchivedItems]
  );

  useEffect(() => {
    if (isActiveSessionArchived) {
      setArchivedExpanded(true);
      setSearchArchivedOverride(null);
    }
  }, [activeSessionId, isActiveSessionArchived]);

  const busyRootsByProject = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const project of projects) {
      const raw =
        project.id === activeProjectId && sessions.length > 0
          ? sessions
          : sessionsByProject[project.id] ??
            (project.id === activeProjectId ? sessions : []);
      map.set(
        project.id,
        collectBusyRootSessionIds(raw, pendingApprovals, pendingQuestions)
      );
    }
    return map;
  }, [
    projects,
    activeProjectId,
    sessions,
    sessionsByProject,
    pendingApprovals,
    pendingQuestions,
  ]);

  useEffect(() => {
    setSearchArchivedOverride(null);
  }, [normalizedQuery]);

  const showArchivedList = normalizedQuery
    ? searchArchivedOverride ?? true
    : archivedExpanded;

  const matchesText = (text: string) =>
    !normalizedQuery || text.toLowerCase().includes(normalizedQuery);

  const displayStatus = React.useContext(SessionDisplayStatus);
  const renderSessionRow = (projectId: string, s: AgentSessionRecord) => {
    const active = s.id === activeSessionId;
    const pendingApprovalCount = approvalCountByRoot.get(s.id) ?? 0;
    const pendingQuestionCount = questionCountByRoot.get(s.id) ?? 0;
    const running = displayStatus(s) === "running" || s.status === "starting";
    const recapping = Boolean(recappingTitleBySession?.[s.id]);
    const editing = editingSessionId === s.id;
    const modelTag = shortModelLabel(s.model);
    const canArchive = canArchiveSession(
      s,
      getRawProjectSessions(projectId),
      pendingApprovals,
      pendingQuestions,
      busyRootsByProject.get(projectId)
    );

    return (
      <div
        key={s.id}
        tabIndex={editing ? undefined : 0}
        onContextMenu={(event) => {
          if (editing) return;
          offerContextMenu(event, [
            { label: "打开会话", run: () => onSelectSession(projectId, s.id) },
            { label: "重命名会话", run: () => startRename(s) },
            {
              label: "归档会话",
              disabled: !canArchive,
              run: () => {
                void Promise.resolve(onSetSessionArchived(s.id, true)).catch(
                  () => {}
                );
              },
            },
            copyMenuItem("复制会话标题", s.title),
            { label: "删除会话", danger: true, run: () => onDeleteSession(s.id) },
          ]);
        }}
        onClick={() => {
          if (!editing) onSelectSession(projectId, s.id);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          startRename(s);
        }}
        className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-[6px] px-2 py-1.5 text-[12.5px] transition ${
          active
            ? "bg-[var(--sidebar-active)] font-medium text-[var(--fg)]"
            : "text-[var(--fg-2)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {running || recapping ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
          ) : s.scope === "project" ? (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--violet)]" />
          ) : (
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                s.status === "error"
                  ? "bg-[var(--danger)]"
                  : s.status === "waiting_approval" || s.status === "waiting_input"
                  ? "bg-[var(--working)]"
                  : s.status === "paused"
                  ? "bg-[var(--fg-4)]"
                  : "bg-[var(--success)]"
              }`}
            />
          )}
          {editing ? (
            <input
              ref={renameInputRef}
              type="text"
              value={editingTitle}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={() => commitRename(s)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  commitRename(s);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
                }
              }}
              aria-label="重命名会话"
              className="w-full min-w-0 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg)] px-1.5 py-0 text-[12.5px] font-medium text-[var(--fg)] outline-none focus:border-[var(--fg-3)]"
            />
          ) : (
            <span className="truncate" title={s.title}>
              {s.title}
            </span>
          )}
        </div>

        {!editing && (
          <div className="flex shrink-0 items-center gap-1">
            {pendingQuestionCount > 0 && (
              <span
                title="待确认"
                className="inline-flex items-center gap-0.5 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warning-text)]"
              >
                <HelpCircle className="h-3 w-3" />
                {pendingQuestionCount}
              </span>
            )}
            {pendingApprovalCount > 0 && (
              <span
                title="待审批"
                className="inline-flex items-center gap-0.5 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--warning-text)]"
              >
                <ShieldAlert className="h-3 w-3" />
                {pendingApprovalCount}
              </span>
            )}
            {modelTag && (
              <span className="font-mono-code max-w-[68px] truncate text-[10.5px] text-[var(--fg-3)] group-hover:hidden">
                {modelTag}
              </span>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                startRename(s);
              }}
              title="重命名"
              aria-label="重命名会话"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] group-hover:inline-flex"
            >
              <Pencil className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={!canArchive}
              onClick={(e) => {
                e.stopPropagation();
                void Promise.resolve(onSetSessionArchived(s.id, true)).catch(
                  () => {}
                );
              }}
              title="归档会话"
              aria-label="归档会话"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] disabled:cursor-not-allowed disabled:opacity-40 group-hover:inline-flex"
            >
              <Archive className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteSession(s.id);
              }}
              title="删除会话"
              aria-label="删除会话"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] group-hover:inline-flex"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderArchivedSessionRow = ({
    project,
    session: s,
    folder,
  }: SidebarArchivedSessionItem) => {
    const active = s.id === activeSessionId;
    const editing = editingSessionId === s.id;
    const contextTag =
      sidebarProjectMode === "all" && projects.length > 1
        ? folder
          ? `${project.name} · ${folder.alias}`
          : project.name
        : folder?.alias ?? "协调";

    return (
      <div
        key={s.id}
        tabIndex={editing ? undefined : 0}
        onContextMenu={(event) => {
          if (editing) return;
          offerContextMenu(event, [
            { label: "打开会话", run: () => onSelectSession(project.id, s.id) },
            {
              label: "取消归档",
              run: () => {
                void Promise.resolve(onSetSessionArchived(s.id, false)).catch(
                  () => {}
                );
              },
            },
            { label: "重命名会话", run: () => startRename(s) },
            copyMenuItem("复制会话标题", s.title),
            { label: "删除会话", danger: true, run: () => onDeleteSession(s.id) },
          ]);
        }}
        onClick={() => {
          if (!editing) onSelectSession(project.id, s.id);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          startRename(s);
        }}
        className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-[6px] px-2 py-1.5 text-[12.5px] transition ${
          active
            ? "bg-[var(--sidebar-active)] font-medium text-[var(--fg)]"
            : "text-[var(--fg-3)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--fg-4)]" />
          {editing ? (
            <input
              ref={renameInputRef}
              type="text"
              value={editingTitle}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={() => commitRename(s)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  commitRename(s);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
                }
              }}
              aria-label="重命名会话"
              className="w-full min-w-0 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg)] px-1.5 py-0 text-[12.5px] font-medium text-[var(--fg)] outline-none focus:border-[var(--fg-3)]"
            />
          ) : (
            <span className="truncate" title={s.title}>
              {s.title}
            </span>
          )}
        </div>

        {!editing && (
          <div className="flex shrink-0 items-center gap-1">
            {contextTag && (
              <span className="font-mono-code max-w-[84px] truncate text-[10.5px] text-[var(--fg-4)] group-hover:hidden">
                {contextTag}
              </span>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void Promise.resolve(onSetSessionArchived(s.id, false)).catch(
                  () => {}
                );
              }}
              title="取消归档"
              aria-label="取消归档"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] group-hover:inline-flex"
            >
              <ArchiveRestore className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                startRename(s);
              }}
              title="重命名"
              aria-label="重命名会话"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] group-hover:inline-flex"
            >
              <Pencil className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteSession(s.id);
              }}
              title="删除会话"
              aria-label="删除会话"
              className="hidden rounded p-0.5 text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] group-hover:inline-flex"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderFolderCard = (
    projectId: string,
    folder: ProjectFolder,
    folderSessions: AgentSessionRecord[]
  ) => {
    const srv =
      folder.locationType === "ssh" && folder.sshServerId
        ? serverById.get(folder.sshServerId)
        : undefined;
    const hasActiveSession = folderSessions.some((s) => s.id === activeSessionId);
    const hasRunning = folderSessions.some(
      (s) => displayStatus(s) === "running" || s.status === "starting"
    );

    return (
      <div
        key={folder.id}
        tabIndex={0}
        onContextMenu={(event) => offerContextMenu(event, [
          { label: "浏览文件", run: () => onOpenFilePreview(folder) },
          { label: "打开终端", run: () => onOpenTerminal(folder) },
          { label: "新建会话", run: () => onCreateFolderSession(projectId, folder) },
          copyMenuItem("复制目录路径", folder.path),
        ])}
        className={`rounded-[10px] border px-2 py-1.5 transition ${
          hasActiveSession
            ? "border-[var(--border-strong)] bg-[var(--sidebar-card)] shadow-[var(--shadow-card)]"
            : "border-transparent hover:bg-[var(--sidebar-hover)]"
        }`}
      >
        <div className="group flex items-center justify-between gap-1.5 px-1 py-0.5">
          <div className="flex min-w-0 items-center gap-1.5" title={folder.path}>
            {hasRunning ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
            ) : folder.locationType === "local" ? (
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--success)]" />
            ) : (
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  srv ? serverDotColor(srv.status) : "bg-[var(--fg-4)]"
                }`}
              />
            )}
            <span className="font-mono-code truncate text-[12.5px] font-medium text-[var(--fg)]">
              {folder.alias}
            </span>
            <span className="shrink-0 rounded bg-[var(--sidebar-hover)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
              {folder.locationType === "local" ? "local" : srv?.name ?? "ssh"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition group-hover:opacity-100">
            <button
              type="button"
              onClick={() => onOpenFilePreview(folder)}
              title="文件浏览"
              className="orca-icon-btn h-6 w-6"
            >
              <Eye className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onOpenTerminal(folder)}
              title="终端"
              className="orca-icon-btn h-6 w-6"
            >
              <Terminal className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onCreateFolderSession(projectId, folder)}
              title="新建会话"
              className="orca-icon-btn h-6 w-6"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {folderSessions.length > 0 && (
          <div className="mt-1 space-y-0.5 pl-1.5">
            {folderSessions.map((s) => renderSessionRow(projectId, s))}
          </div>
        )}
      </div>
    );
  };

  const renderProjectTree = (project: Project, showHeader: boolean) => {
    const pFolders = getProjectFolders(project.id);
    const pSessions = getProjectSessions(project.id);
    const coordinatorSessions = pSessions.filter((s) => s.scope === "project");
    const folderSessionsMap = new Map<string, AgentSessionRecord[]>();
    for (const s of pSessions) {
      if (s.scope === "folder" && s.folderId) {
        const list = folderSessionsMap.get(s.folderId) ?? [];
        list.push(s);
        folderSessionsMap.set(s.folderId, list);
      }
    }

    const projectMatches = matchesText(project.name);
    const filteredCoord = projectMatches
      ? coordinatorSessions
      : coordinatorSessions.filter((s) => matchesText(s.title));
    const filteredFolders = pFolders
      .map((f) => {
        const fSessions = folderSessionsMap.get(f.id) ?? [];
        const folderMatch =
          projectMatches || matchesText(f.alias) || matchesText(f.path);
        const visibleSessions = folderMatch
          ? fSessions
          : fSessions.filter((s) => matchesText(s.title));
        return { folder: f, sessions: visibleSessions, keep: folderMatch || visibleSessions.length > 0 };
      })
      .filter((item) => item.keep);

    if (
      normalizedQuery &&
      !projectMatches &&
      filteredCoord.length === 0 &&
      filteredFolders.length === 0
    ) {
      return null;
    }

    const isSelectedProject = project.id === activeProjectId;

    return (
      <div key={project.id} className="space-y-1.5">
        {showHeader && (
          <div className="group flex items-center justify-between gap-1 px-1.5 py-0.5">
            <button
              type="button"
              onClick={() => onSelectProject(project.id)}
              onContextMenu={(event) => offerContextMenu(event, [
                { label: "打开项目", run: () => onSelectProject(project.id) },
                { label: "编辑项目", run: () => onOpenEditProject(project.id) },
                { label: "新建协调会话", run: () => onCreateProjectSession(project.id) },
                copyMenuItem("复制项目名称", project.name),
              ])}
              className={`flex min-w-0 items-center gap-1.5 text-left text-[12.5px] font-semibold transition ${
                isSelectedProject
                  ? "text-[var(--fg)]"
                  : "text-[var(--fg-2)] hover:text-[var(--fg)]"
              }`}
            >
              {isSelectedProject ? (
                <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
              )}
              <span className="truncate">{project.name}</span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
              <button
                type="button"
                onClick={() => onOpenEditProject(project.id)}
                title="编辑项目"
                className="orca-icon-btn h-5 w-5"
              >
                <Edit3 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => onCreateProjectSession(project.id)}
                title="新建协调会话"
                className="orca-icon-btn h-5 w-5"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {filteredCoord.length > 0 && (
          <div className="space-y-0.5 px-0.5">
            {!showHeader && (
              <div className="flex items-center justify-between rounded-[7px] border border-[var(--border)] bg-[var(--surface-hover)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--fg-2)]">
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--violet)]" />
                  项目协调
                </span>
                <button
                  type="button"
                  onClick={() => onCreateProjectSession(project.id)}
                  title="新建协调会话"
                  className="orca-icon-btn h-5 w-5"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div className="space-y-0.5">
              {filteredCoord.map((s) => renderSessionRow(project.id, s))}
            </div>
          </div>
        )}

        {!showHeader && filteredCoord.length === 0 && (
          <div className="flex items-center justify-between rounded-[7px] border border-[var(--border)] bg-[var(--surface-hover)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--fg-2)]">
            <span className="inline-flex items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5 text-[var(--violet)]" />
              项目协调
            </span>
            <button
              type="button"
              onClick={() => onCreateProjectSession(project.id)}
              title="新建协调会话"
              className="orca-icon-btn h-5 w-5"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {filteredFolders.length === 0 && !showHeader ? (
          <button
            type="button"
            onClick={() => onOpenEditProject(project.id)}
            className="flex w-full items-center justify-center gap-1.5 rounded-[8px] border border-dashed border-[var(--border-strong)] py-2 text-[12px] text-[var(--fg-3)] transition hover:text-[var(--fg)]"
          >
            <FolderPlus className="h-4 w-4" />
            添加文件夹
          </button>
        ) : (
          <div className="space-y-1">
            {filteredFolders.map(({ folder, sessions: fSessions }) =>
              renderFolderCard(project.id, folder, fSessions)
            )}
          </div>
        )}
      </div>
    );
  };

  const activeProject =
    projects.find((p) => p.id === activeProjectId) ?? null;

  return (
    <aside
      style={{ width }}
      className="flex h-full min-w-0 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] select-none"
    >
      {/* Top Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between px-3">
        <button
          type="button"
          onClick={onOpenHome}
          className="flex min-w-0 items-center gap-2 text-left transition hover:opacity-85"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-[var(--border-strong)] bg-[var(--sidebar-card)] text-[12px] font-bold text-[var(--fg)] shadow-[var(--shadow-card)]">
            M
          </span>
          <span className="text-[13.5px] font-semibold tracking-tight text-[var(--fg)]">
            Marisa
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {hasActionableUpdate && (
            <button
              type="button"
              onClick={onOpenUpdates}
              title={updateState.release?.tagName ?? "软件更新"}
              className={`inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11px] font-medium transition ${
                updateState.status === "ready"
                  ? "bg-[var(--success-bg)] text-[var(--success-text)]"
                  : "bg-[var(--info-bg)] text-[var(--info)]"
              }`}
            >
              {updateState.status === "downloading" ||
              updateState.status === "verifying" ||
              updateState.status === "installing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowUpCircle className="h-3.5 w-3.5" />
              )}
              <span>{updateState.status === "ready" ? "就绪" : "更新"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Compact Search */}
      <div className="px-2.5 pb-2">
        <div className="flex h-8 items-center gap-2 rounded-[7px] bg-[var(--sidebar-input)] px-2.5 text-[12px] text-[var(--fg-3)]">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索"
            aria-label="搜索项目与会话"
            className="w-full min-w-0 bg-transparent text-[12px] text-[var(--fg)] placeholder-[var(--fg-3)] outline-none"
          />
        </div>
      </div>

      {/* Primary Nav */}
      <div className="space-y-0.5 px-2.5 pb-2">
        <button
          type="button"
          onClick={onOpenTasksBoard}
          className={`flex h-8 w-full items-center justify-between rounded-[7px] px-2 text-[12.5px] transition ${
            tasksBoardActive
              ? "bg-[var(--sidebar-active)] font-medium text-[var(--fg)]"
              : "text-[var(--fg-2)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <Columns3 className="h-4 w-4 text-[var(--fg-3)]" />
            <span>任务</span>
          </span>
          {activeProjectTaskCount > 0 && (
            <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
              {activeProjectTaskCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenTokenStats}
          className={`flex h-8 w-full items-center justify-between rounded-[7px] px-2 text-[12.5px] transition ${
            tokenStatsActive
              ? "bg-[var(--sidebar-active)] font-medium text-[var(--fg)]"
              : "text-[var(--fg-2)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-[var(--fg-3)]" />
            <span>Token 统计</span>
          </span>
        </button>
      </div>

      <div className="mx-2.5 border-t border-[var(--border)]" />

      {/* Projects Section Header */}
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
        <span className="text-[11px] font-medium text-[var(--fg-3)]">项目</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleSidebarProjectMode}
            title={sidebarProjectMode === "all" ? "全部项目" : "单项目切换"}
            className="orca-icon-btn h-6 gap-1 px-1.5 text-[11px]"
          >
            <LayoutList className="h-3.5 w-3.5" />
            <span>{sidebarProjectMode === "all" ? "全部" : "单项"}</span>
          </button>
          <button
            type="button"
            onClick={onOpenNewProject}
            title="新建项目"
            className="orca-icon-btn h-6 w-6"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Projects & Sessions Tree */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-3">
        {projects.length === 0 ? (
          <button
            type="button"
            onClick={onOpenNewProject}
            className="flex w-full items-center justify-center gap-2 rounded-[8px] border border-dashed border-[var(--border-strong)] py-2.5 text-[12.5px] font-medium text-[var(--fg-2)] transition hover:text-[var(--fg)]"
          >
            <FolderPlus className="h-4 w-4" />
            新建项目
          </button>
        ) : sidebarProjectMode === "all" ? (
          <div className="space-y-3">
            {projects.map((project, idx) => (
              <React.Fragment key={project.id}>
                {idx > 0 && <div className="border-t border-[var(--border)]" />}
                {renderProjectTree(project, true)}
              </React.Fragment>
            ))}
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5">
              <select
                value={activeProjectId ?? ""}
                onChange={(e) => onSelectProject(e.target.value)}
                aria-label="选择项目"
                className="orca-input h-8 min-w-0 flex-1 bg-[var(--sidebar-card)] pl-2.5 pr-7 text-[12.5px] font-medium"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {activeProject && (
                <button
                  type="button"
                  onClick={() => onOpenEditProject(activeProject.id)}
                  title="编辑项目"
                  className="orca-icon-btn h-8 w-8 shrink-0 border border-[var(--border)] bg-[var(--sidebar-card)]"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {activeProject && renderProjectTree(activeProject, false)}
          </div>
        )}
      </div>

      {/* Collapsible Archived Sessions Section */}
      {filteredArchivedItems.length > 0 && (
        <div className="shrink-0 border-t border-[var(--border)]">
          <button
            type="button"
            onClick={() => {
              if (normalizedQuery) {
                setSearchArchivedOverride(!showArchivedList);
              } else {
                setArchivedExpanded((v) => !v);
              }
            }}
            aria-expanded={showArchivedList}
            className="flex h-8 w-full items-center justify-between px-3 text-[11.5px] font-medium text-[var(--fg-3)] transition hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg-2)]"
          >
            <span className="inline-flex items-center gap-1.5">
              {showArchivedList ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <Archive className="h-3.5 w-3.5 shrink-0" />
              <span>已归档</span>
            </span>
            <span className="font-mono-code text-[11px] text-[var(--fg-3)]">
              {filteredArchivedItems.length}
            </span>
          </button>
          {showArchivedList && (
            <div className="max-h-[240px] space-y-0.5 overflow-y-auto px-2.5 pb-2">
              {filteredArchivedItems.map((item) =>
                renderArchivedSessionRow(item)
              )}
            </div>
          )}
        </div>
      )}

      {/* Sidebar Footer */}
      <div className="flex h-10 shrink-0 items-center justify-between border-t border-[var(--border)] px-2.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenSettings("general")}
            data-active={settingsActive ? "true" : undefined}
            title="设置"
            className="orca-icon-btn h-7 w-7"
          >
            <Settings className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            title={resolvedTheme === "dark" ? "浅色模式" : "深色模式"}
            className="orca-icon-btn h-7 w-7"
          >
            {resolvedTheme === "dark" ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>
        </div>

        <button
          type="button"
          onClick={() => onOpenSettings("ssh")}
          title="SSH 服务器"
          className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[11.5px] text-[var(--fg-3)] transition hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
        >
          <Server className="h-3.5 w-3.5" />
          <span
            className={`h-2 w-2 rounded-full ${
              connectedServersCount > 0 ? "bg-[var(--success)]" : "bg-[var(--fg-4)]"
            }`}
          />
          <span className="font-mono-code">
            {connectedServersCount}/{servers.length}
          </span>
        </button>
      </div>
    </aside>
  );
};
