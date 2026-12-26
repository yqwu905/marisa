import { SessionSearch } from "./panels/SessionSearch";
import { SessionDisplayStatus } from "../lib/sessionActivity";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowUpCircle,
  BarChart3,
  ChevronRight,
  Columns3,
  Edit3,
  Eye,
  FlaskConical,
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
  X,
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

import { useSidebarDisclosure } from "../lib/sidebarDisclosure";
import { SIDEBAR_WIDTH_BOUNDS } from "../lib/sidebarLayout";

const SESSION_FILTERS = [
  { id: "all", label: "所有" },
  { id: "active", label: "活跃" },
  { id: "archived", label: "归档" },
] as const;

export type SidebarSessionFilter = (typeof SESSION_FILTERS)[number]["id"];

interface SidebarProps {
  onSearchResult: (projectId: string, id: string, messageId?: string) => void;
  width?: number;
  projects: Project[];
  activeProjectId: string | null;
  sidebarProjectMode: SidebarProjectMode;
  sessionFilter: SidebarSessionFilter;
  onSessionFilterChange: (filter: SidebarSessionFilter) => void;
  unreadSessionIds: ReadonlySet<string>;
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
  experimentBoard?: { count: number; active: boolean; open: () => void } | null;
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

function ProjectDisclosure({ name, expanded, onToggle }: {
  name: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${expanded ? "折叠" : "展开"}项目 ${name}`}
      onClick={onToggle}
      className="orca-icon-btn h-6 w-6 shrink-0"
    >
      <ChevronRight className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-90" : ""}`} />
    </button>
  );
}

export const Sidebar: React.FC<SidebarProps> = ({
  width = SIDEBAR_WIDTH_BOUNDS.left.default,
  projects,
  activeProjectId,
  sidebarProjectMode,
  sessionFilter,
  onSessionFilterChange,
  unreadSessionIds,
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
  experimentBoard,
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
  onSearchResult,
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
  const searchInput = useRef<HTMLInputElement>(null);
  const [fullText, setFullText] = useState(false);
  const searchSessions = () => {
    setFullText(true);
    searchInput.current?.focus();
    searchInput.current?.select();
  };
  const clearSearch = () => {
    setQuery("");
    setFullText(false);
    disclosure.resetSearch();
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey &&
          event.key.toLowerCase() === "f" && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        searchSessions();
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCancelledRef = useRef(false);
  const normalizedQuery = query.trim().toLowerCase();
  const disclosure = useSidebarDisclosure(normalizedQuery);
  const activeOnly = sessionFilter === "active";
  const archivedOnly = sessionFilter === "archived";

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

  const rawSessionsByProject = useMemo(
    () => activeProjectId && sessions.length > 0
      ? { ...sessionsByProject, [activeProjectId]: sessions }
      : sessionsByProject,
    [activeProjectId, sessions, sessionsByProject]
  );

  const { runningFoldersByProject, hasRunningSshAgent } = useMemo(() => {
    const runningFoldersByProject = new Map<string, Set<string>>();
    let hasRunningSshAgent = false;
    for (const [projectId, projectSessions] of Object.entries(rawSessionsByProject)) {
      const folderIds = new Set<string>();
      for (const session of projectSessions) {
        if (session.status !== "starting" && session.status !== "running") continue;
        if (session.nodeHost !== "local") hasRunningSshAgent = true;
        // Subagents and Side Chats count in their own execution folder.
        if (session.folderId && !isArchivedSession(session)) folderIds.add(session.folderId);
      }
      runningFoldersByProject.set(projectId, folderIds);
    }
    return { runningFoldersByProject, hasRunningSshAgent };
  }, [rawSessionsByProject]);

  const archivedItems = useMemo(
    () =>
      archivedOnly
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
        : [],
    [
      archivedOnly,
      projects,
      activeProjectId,
      sidebarProjectMode,
      folders,
      foldersByProject,
      sessions,
      sessionsByProject,
      normalizedQuery,
    ]
  );

  const busyRootsByProject = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const [projectId, raw] of Object.entries(rawSessionsByProject)) {
      map.set(projectId, collectBusyRootSessionIds(raw, pendingApprovals, pendingQuestions));
    }
    return map;
  }, [rawSessionsByProject, pendingApprovals, pendingQuestions]);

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
      rawSessionsByProject[projectId] ?? [],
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
          {unreadSessionIds.has(s.id) && (
            <span
              role="img"
              aria-label="未读"
              title="未读"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--info)]"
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
    const hasRunning = runningFoldersByProject.get(projectId)?.has(folder.id);
    const srv =
      folder.locationType === "ssh" && folder.sshServerId
        ? serverById.get(folder.sshServerId)
        : undefined;
    const hasActiveSession = folderSessions.some((s) => s.id === activeSessionId);
    const groupKey = `folder:${folder.id}`;
    const expanded = !disclosure.collapsed.has(groupKey);
    const openFolderMenu = (event: React.MouseEvent<HTMLElement>) => offerContextMenu(event, [
      { label: "浏览文件", run: () => onOpenFilePreview(folder) },
      { label: "打开终端", run: () => onOpenTerminal(folder) },
      { label: "新建会话", run: () => onCreateFolderSession(projectId, folder) },
      copyMenuItem("复制目录路径", folder.path),
    ]);

    return (
      <div
        key={folder.id}
        onContextMenu={openFolderMenu}
        className={`rounded-[10px] border px-2 py-1.5 transition ${
          hasActiveSession
            ? "border-[var(--border-strong)] bg-[var(--sidebar-card)] shadow-[var(--shadow-card)]"
            : "border-transparent hover:bg-[var(--sidebar-hover)]"
        }`}
      >
        <div className="group flex items-center justify-between gap-1.5 px-1 py-0.5">
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "折叠" : "展开"}目录 ${folder.alias}`}
            onClick={() => disclosure.toggle(groupKey)}
            onContextMenu={openFolderMenu}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            title={folder.path}
          >
            <ChevronRight className={`h-3 w-3 shrink-0 text-[var(--fg-3)] transition-transform ${expanded ? "rotate-90" : ""}`} />
            {hasRunning ? (
              <Loader2 aria-label="Agent 运行中" className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--working)]" />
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
            <span className="max-w-[45%] shrink-0 truncate rounded bg-[var(--sidebar-hover)] px-1.5 py-0.5 text-[10px] text-[var(--fg-3)]">
              {folder.locationType === "local" ? "local" : srv?.name ?? "ssh"}
            </span>
          </button>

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

        {expanded && folderSessions.length > 0 && (
          <div className="mt-1 space-y-0.5 pl-1.5">
            {folderSessions.map((s) => renderSessionRow(projectId, s))}
          </div>
        )}
      </div>
    );
  };

  const renderProjectTree = (project: Project, showHeader: boolean) => {
    const pFolders = getProjectFolders(project.id);
    const busyRoots = busyRootsByProject.get(project.id);
    const pSessions = (rawSessionsByProject[project.id] ?? []).filter(
      (s) =>
        isStandardSession(s) &&
        !isArchivedSession(s) &&
        (!activeOnly || busyRoots?.has(s.id) || unreadSessionIds.has(s.id))
    );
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
        return { folder: f, sessions: visibleSessions, folderMatch };
      })
      .filter(({ sessions, folderMatch }) =>
        sessions.length > 0 || (!activeOnly && folderMatch)
      );

    if (
      (activeOnly || !projectMatches) &&
      filteredCoord.length === 0 &&
      filteredFolders.length === 0
    ) {
      return null;
    }

    const isSelectedProject = project.id === activeProjectId;
    const groupKey = `project:${project.id}`;
    const expanded = !disclosure.collapsed.has(groupKey);

    return (
      <div key={project.id} className="space-y-1.5">
        {showHeader && (
          <div className="group flex items-center gap-1 px-1 py-0.5">
            <ProjectDisclosure
              name={project.name}
              expanded={expanded}
              onToggle={() => disclosure.toggle(groupKey)}
            />
            <button
              type="button"
              onClick={() => onSelectProject(project.id)}
              onContextMenu={(event) => offerContextMenu(event, [
                { label: "打开项目", run: () => onSelectProject(project.id) },
                { label: "编辑项目", run: () => onOpenEditProject(project.id) },
                { label: "新建协调会话", run: () => onCreateProjectSession(project.id) },
                copyMenuItem("复制项目名称", project.name),
              ])}
              className={`flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12.5px] font-semibold transition ${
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

        {expanded && (
          <>
            {!showHeader && (!activeOnly || filteredCoord.length > 0) && (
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
            {filteredCoord.length > 0 && (
              <div className="space-y-0.5 px-0.5">
                {filteredCoord.map((s) => renderSessionRow(project.id, s))}
              </div>
            )}
            {filteredFolders.length === 0 && !showHeader && !activeOnly ? (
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
                {filteredFolders.map(({ folder, sessions }) =>
                  renderFolderCard(project.id, folder, sessions)
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const activeProject =
    projects.find((p) => p.id === activeProjectId) ?? null;
  const showProjectHeaders = sidebarProjectMode === "all";
  const scopedProjects = showProjectHeaders
    ? projects
    : activeProject
      ? [activeProject]
      : [];
  const projectTrees = archivedOnly
    ? []
    : scopedProjects
        .map((project) => renderProjectTree(project, showProjectHeaders))
        .filter((tree) => tree !== null);

  return (
    <aside aria-label="项目与会话"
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
          <button type="button" className="shrink-0 hover:text-[var(--fg)]" title="会话全文搜索" aria-label="会话全文搜索" aria-pressed={fullText} onClick={searchSessions}>
            <Search className="h-3.5 w-3.5 shrink-0" />
          </button>
          <input
            type="text"
            ref={searchInput}
            value={query}
            onChange={(e) => {
              const next = e.target.value;
              if (next.trim().toLowerCase() !== normalizedQuery) disclosure.resetSearch();
              if (!query.trim() || !next.trim()) setFullText(!!next.trim());
              setQuery(next);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") setFullText(true);
              if (e.key === "Escape") clearSearch();
            }}
            placeholder={fullText ? "搜索标题与消息" : "搜索项目与会话"}
            aria-label="搜索项目与会话"
            className="w-full min-w-0 bg-transparent text-[12px] text-[var(--fg)] placeholder-[var(--fg-3)] outline-none"
          />
          {(query || fullText) && (
            <button aria-label="清除搜索" onClick={clearSearch} className="orca-icon-btn h-5 w-5 shrink-0">
              <X size={13} />
            </button>
          )}
        </div>
        {(query || fullText) && (
          <div className="panel-switch mt-2 flex" role="group" aria-label="搜索方式">
            <button aria-pressed={!fullText} onClick={() => setFullText(false)}>项目目录</button>
            <button aria-pressed={fullText} onClick={searchSessions}>会话全文</button>
          </div>
        )}
      </div>
      {fullText ? (
        <SessionSearch query={query.trim()} projects={projects} openSession={(projectId, id, messageId) => {
          clearSearch();
          onSearchResult(projectId, id, messageId);
        }} />
      ) : (
        <>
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

            {experimentBoard && (
              <button
                type="button"
                onClick={experimentBoard.open}
                className={`flex h-8 w-full items-center justify-between rounded-[7px] px-2 text-[12.5px] transition ${
                  experimentBoard.active
                    ? "bg-[var(--sidebar-active)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-2)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <FlaskConical className="h-4 w-4 text-[var(--fg-3)]" />
                  <span>实验</span>
                </span>
                {experimentBoard.count > 0 && (
                  <span className="font-mono-code text-[11px] text-[var(--fg-3)]">{experimentBoard.count}</span>
                )}
              </button>
            )}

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

          <div className="px-2.5 pb-2">
            <div
              role="group"
              aria-label="会话筛选"
              className="grid grid-cols-3 gap-0.5 rounded-[7px] bg-[var(--sidebar-input)] p-0.5"
            >
              {SESSION_FILTERS.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={sessionFilter === id}
                  onClick={() => onSessionFilterChange(id)}
                  className={`h-7 rounded-[5px] text-[11.5px] font-medium transition ${
                    sessionFilter === id
                      ? "bg-[var(--sidebar-card)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                      : "text-[var(--fg-3)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--fg)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-2.5 pb-3">
            {projects.length === 0 && (
              <button
                type="button"
                onClick={onOpenNewProject}
                className="flex w-full items-center justify-center gap-2 rounded-[8px] border border-dashed border-[var(--border-strong)] py-2.5 text-[12.5px] font-medium text-[var(--fg-2)] transition hover:text-[var(--fg)]"
              >
                <FolderPlus className="h-4 w-4" />
                新建项目
              </button>
            )}
            {!showProjectHeaders && projects.length > 0 && (
              <div className="flex items-center gap-1.5">
                {activeProject && !archivedOnly && (
                  <ProjectDisclosure
                    name={activeProject.name}
                    expanded={!disclosure.collapsed.has(`project:${activeProject.id}`)}
                    onToggle={() => disclosure.toggle(`project:${activeProject.id}`)}
                  />
                )}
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
            )}
            {archivedOnly ? (
              archivedItems.length > 0 ? (
                <div className="space-y-0.5">{archivedItems.map(renderArchivedSessionRow)}</div>
              ) : (
                <div className="px-2 py-1 text-[11.5px] text-[var(--fg-3)]">
                  {normalizedQuery ? "无匹配会话" : "暂无归档会话"}
                </div>
              )
            ) : (
              <div className="space-y-3">
                {projectTrees.map((tree, idx) => (
                  <React.Fragment key={tree.key}>
                    {idx > 0 && <div className="border-t border-[var(--border)]" />}
                    {tree}
                  </React.Fragment>
                ))}
                {activeOnly && projectTrees.length === 0 && (
                  <div className="px-2 py-1 text-[11.5px] text-[var(--fg-3)]">
                    {normalizedQuery ? "无匹配会话" : "暂无活跃会话"}
                  </div>
                )}
              </div>
            )}
          </div>

        </>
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
          {hasRunningSshAgent ? (
            <Loader2 aria-label="服务器上有运行中的 Agent" className="h-3.5 w-3.5 animate-spin text-[var(--working)]" />
          ) : (
            <Server className="h-3.5 w-3.5" />
          )}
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
