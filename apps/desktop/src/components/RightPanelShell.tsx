import React, { useMemo, useState } from "react";
import {
  ArrowUpRight,
  Laptop,
  Maximize2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentSessionRecord,
  ApprovalDecision,
  ApprovalRequest,
  AskUserQuestionRequest,
  AskUserQuestionResponse,
  ChatMessageView,
  CreateTaskInput,
  GitDiffSummary,
  MemoryFileEntry,
  Project,
  ProjectFolder,
  ProjectTask,
  PromptReference,
  PromptSkillInvocation,
  SessionContextUsage,
  SessionTodoState,
  SessionTokenStats,
  SkillCatalogItem,
  SshServer,
  UpdateTaskInput,
  WorkspacePathSearchKind,
  WorkspacePathSearchResult,
} from "@marisa/shared";
import type {
  ForkSessionRequest,
  LiveStreamingSpeed,
} from "../state/useMarisaStore";
import type { ModelOption } from "../lib/modelOptions";
import type { RightPanelId, TerminalInstance } from "../lib/rightPanel";
import type { ComposerDraft } from "../lib/composer";
import type { FlattenedSubagentRun } from "../lib/subagents";
import { OptionPicker } from "./OptionPicker";
import { TaskBoardPanel } from "./TaskBoardPanel";
import { MemoryPanel } from "./MemoryPanel";
import { FileTreePanel } from "./FileTreePanel";
import { TerminalDockPanel } from "./TerminalDockPanel";
import { GitDiffPanel } from "./GitDiffPanel";
import { SideChatPanel } from "./SideChatPanel";
import { SubagentDetailPanel } from "./SubagentDetailPanel";

const PANEL_TITLES: Record<RightPanelId, string> = {
  tasks: "任务",
  terminal: "终端",
  files: "文件目录",
  diff: "Git Diff",
  sidechat: "Side Chat",
  memory: "Memory",
  subagent: "子 Agent",
};

interface RightPanelShellProps {
  visible: boolean;
  activePanel: RightPanelId;
  project: Project | null;
  folders: ProjectFolder[];
  servers: SshServer[];
  targetFolder: ProjectFolder | null;
  onSelectFolder: (folderId: string) => void;
  onClose: () => void;

  // Tasks
  tasks: ProjectTask[];
  focusedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onCreateTask: (input: CreateTaskInput) => Promise<ProjectTask>;
  onUpdateTask: (taskId: string, patch: UpdateTaskInput) => Promise<ProjectTask>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onLaunchTaskSession: (task: ProjectTask, folderId?: string | null) => void;
  onOpenFullTasksBoard: () => void;

  // Memory
  memoryFiles: MemoryFileEntry[];
  onReadMemoryFile: (projectId: string, path: string) => Promise<string>;
  onWriteMemoryFile: (
    projectId: string,
    path: string,
    content: string
  ) => Promise<void>;
  onDeleteMemoryFile: (projectId: string, path: string) => Promise<void>;

  // Files
  filesRefreshNonce: number;
  onRefreshFiles: () => void;
  onPopoutFile: (folder: ProjectFolder, path: string, edit?: boolean) => void;

  // Git Diff
  gitSummary: GitDiffSummary | null;
  gitSummaryFolderKey: string;
  gitLoading: boolean;
  gitError: string | null;
  gitRefreshEpoch: number;
  onRefreshGit: () => void;
  onPopoutDiff: (folder: ProjectFolder) => void;

  // Terminal
  terminals: TerminalInstance[];
  activeTerminalId: string | null;
  onSelectTerminal: (id: string) => void;
  onCreateTerminal: (folder: ProjectFolder) => void;
  onCloseTerminal: (id: string) => void;

  // Side Chat
  mainSession: AgentSessionRecord | null;
  projectSessions: AgentSessionRecord[];
  sideChats: AgentSessionRecord[];
  activeSideChatId: string | null;
  sideChatDraftsByKey: Map<string, ComposerDraft>;
  onChangeSideChatDraft: (key: string, value: ComposerDraft) => void;
  onTransferSideChatDraft: (fromKey: string, toKey: string) => void;
  onRestoreSideChatDraft: (key: string, failedDraft: ComposerDraft) => void;
  messagesBySession: Record<string, ChatMessageView[]>;
  liveSpeedBySession: Record<string, LiveStreamingSpeed>;
  streamingMessageIdBySession?: Record<string, string>;
  models: ModelOption[];
  modelCatalog: Map<string, ModelOption>;
  onSelectSideChat: (sessionId: string) => void;
  onCreateSideChat: () => Promise<AgentSessionRecord | null>;
  onSendSidePrompt: (
    text: string,
    targetSideChatId?: string | null,
    streamingBehavior?: "steer" | "followUp",
    options?: {
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => Promise<void>;
  onSearchPaths: (args: {
    projectId: string;
    folderId?: string | null;
    query?: string;
    kind?: WorkspacePathSearchKind;
    limit?: number;
  }) => Promise<WorkspacePathSearchResult>;
  onListSkills: (args: {
    projectId?: string | null;
    folderId?: string | null;
  }) => Promise<SkillCatalogItem[]>;
  onAbortSideChat: (sessionId: string) => Promise<void>;
  onUpdateSideChatConfig: (
    sessionId: string,
    patch: { model?: string | null; thinkingLevel?: string | null }
  ) => Promise<void>;
  onDeleteSideChat: (sessionId: string) => Promise<void>;
  onPromoteSideChat: (sessionId: string) => Promise<void>;
  onLoadSessionMessages: (sessionId: string) => Promise<void>;
  onForkSession?: (request: ForkSessionRequest) => Promise<unknown>;

  // Subagent detail
  subagentRuns: FlattenedSubagentRun[];
  selectedSubagentRun: FlattenedSubagentRun | null;
  todosBySession: Record<string, SessionTodoState>;
  sessionStatsBySession: Record<string, SessionTokenStats>;
  contextUsageBySession?: Record<string, SessionContextUsage>;
  pendingQuestions: AskUserQuestionRequest[];
  pendingApprovals: ApprovalRequest[];
  folderMap: ReadonlyMap<string, ProjectFolder>;
  serverMap: ReadonlyMap<string, SshServer>;
  onSelectSubagent: (subSessionId: string) => void;
  onLoadSessionTodos: (sessionId: string) => Promise<void>;
  onLoadSessionTokenStats: (
    sessionId: string
  ) => Promise<SessionTokenStats | null>;
  onSendSubagentPrompt: (
    sessionId: string,
    text: string,
    streamingBehavior?: "steer" | "followUp",
    options?: {
      images?: import("@marisa/shared").PromptImage[];
      references?: PromptReference[];
      skill?: PromptSkillInvocation | null;
    }
  ) => Promise<void>;
  onPauseSubagent: (sessionId: string) => Promise<AgentSessionRecord>;
  onResumeSubagent: (
    sessionId: string,
    opts?: {
      prompt?: string | null;
      model?: string | null;
      thinkingLevel?: string | null;
    }
  ) => Promise<AgentSessionRecord>;
  onRespondQuestion: (response: AskUserQuestionResponse) => Promise<void>;
  onRespondApproval: (decision: ApprovalDecision) => Promise<void>;
}

export const RightPanelShell: React.FC<RightPanelShellProps> = ({
  visible,
  activePanel,
  project,
  folders,
  servers,
  targetFolder,
  onSelectFolder,
  onClose,
  tasks,
  focusedTaskId,
  onSelectTask,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onLaunchTaskSession,
  onOpenFullTasksBoard,
  memoryFiles,
  onReadMemoryFile,
  onWriteMemoryFile,
  onDeleteMemoryFile,
  filesRefreshNonce,
  onRefreshFiles,
  onPopoutFile,
  gitSummary,
  gitSummaryFolderKey,
  gitLoading,
  gitError,
  gitRefreshEpoch,
  onRefreshGit,
  onPopoutDiff,
  terminals,
  activeTerminalId,
  onSelectTerminal,
  onCreateTerminal,
  onCloseTerminal,
  mainSession,
  projectSessions,
  sideChats,
  activeSideChatId,
  sideChatDraftsByKey,
  onChangeSideChatDraft,
  onTransferSideChatDraft,
  onRestoreSideChatDraft,
  messagesBySession,
  liveSpeedBySession,
  streamingMessageIdBySession,
  models,
  modelCatalog,
  onSelectSideChat,
  onCreateSideChat,
  onSendSidePrompt,
  onSearchPaths,
  onListSkills,
  onAbortSideChat,
  onUpdateSideChatConfig,
  onDeleteSideChat,
  onPromoteSideChat,
  onLoadSessionMessages,
  onForkSession,
  subagentRuns,
  selectedSubagentRun,
  todosBySession,
  sessionStatsBySession,
  contextUsageBySession = {},
  pendingQuestions,
  pendingApprovals,
  folderMap,
  serverMap,
  onSelectSubagent,
  onLoadSessionTodos,
  onLoadSessionTokenStats,
  onSendSubagentPrompt,
  onPauseSubagent,
  onResumeSubagent,
  onRespondQuestion,
  onRespondApproval,
}) => {
  const serverById = useMemo(
    () => new Map(servers.map((s) => [s.id, s])),
    [servers]
  );

  const folderOptions = useMemo(
    () =>
      folders.map((f) => {
        const srv = f.sshServerId ? serverById.get(f.sshServerId) : undefined;
        return {
          value: f.id,
          label: f.alias,
          title:
            f.locationType === "ssh"
              ? `${srv?.name ?? "SSH"} · ${f.path}`
              : f.path,
          icon:
            f.locationType === "ssh" ? (
              <Server className="h-3 w-3 shrink-0 text-[var(--info)]" />
            ) : (
              <Laptop className="h-3 w-3 shrink-0 text-[var(--success)]" />
            ),
        };
      }),
    [folders, serverById]
  );

  const showFolderPicker =
    (activePanel === "files" ||
      activePanel === "diff" ||
      activePanel === "terminal") &&
    folders.length > 0 &&
    Boolean(targetFolder);

  const [promotingSideChatIds, setPromotingSideChatIds] = useState<Set<string>>(
    () => new Set()
  );
  const activeSideChat =
    (activeSideChatId
      ? sideChats.find((s) => s.id === activeSideChatId)
      : null) ??
    sideChats[0] ??
    null;
  const promotingActiveSideChat = Boolean(
    activeSideChat && promotingSideChatIds.has(activeSideChat.id)
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Contextual Right Panel Header */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border)] bg-[var(--bg-tabbar)] px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[12px] font-semibold text-[var(--fg)]">
            {PANEL_TITLES[activePanel]}
          </span>

          {showFolderPicker && targetFolder && (
            <OptionPicker
              variant="composer"
              options={folderOptions}
              value={targetFolder.id}
              label="切换目录"
              menuMinWidth={168}
              className="font-mono-code h-6.5 max-w-[144px] text-[11.5px]"
              onChange={onSelectFolder}
            />
          )}

          {activePanel === "sidechat" && (
            <span className="shrink-0 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--fg-3)]">
              只读
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {activePanel === "tasks" && (
            <button
              type="button"
              onClick={onOpenFullTasksBoard}
              title="打开任务看板"
              aria-label="打开任务看板"
              className="orca-icon-btn h-6.5 w-6.5"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}

          {activePanel === "terminal" && targetFolder && (
            <button
              type="button"
              onClick={() => onCreateTerminal(targetFolder)}
              title="新建终端"
              aria-label="新建终端"
              className="orca-icon-btn h-6.5 w-6.5"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}

          {activePanel === "files" && targetFolder && (
            <button
              type="button"
              onClick={onRefreshFiles}
              title="刷新"
              aria-label="刷新"
              className="orca-icon-btn h-6.5 w-6.5"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          )}

          {activePanel === "diff" && targetFolder && (
            <>
              <button
                type="button"
                onClick={onRefreshGit}
                title="刷新"
                aria-label="刷新"
                className="orca-icon-btn h-6.5 w-6.5"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${gitLoading ? "animate-spin" : ""}`}
                />
              </button>
              <button
                type="button"
                onClick={() => onPopoutDiff(targetFolder)}
                title="宽屏打开"
                aria-label="宽屏打开"
                className="orca-icon-btn h-6.5 w-6.5"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          {activePanel === "sidechat" && mainSession && (
            <>
              <button
                type="button"
                onClick={() => void onCreateSideChat()}
                title="新建 Side Chat"
                aria-label="新建 Side Chat"
                className="orca-icon-btn h-6.5 w-6.5"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              {activeSideChat && (
                <>
                  <button
                    type="button"
                    disabled={promotingActiveSideChat}
                    onClick={() => {
                      const targetId = activeSideChat.id;
                      setPromotingSideChatIds((prev) => {
                        const next = new Set(prev);
                        next.add(targetId);
                        return next;
                      });
                      void onPromoteSideChat(targetId)
                        .catch(() => {})
                        .finally(() => {
                          setPromotingSideChatIds((prev) => {
                            if (!prev.has(targetId)) return prev;
                            const next = new Set(prev);
                            next.delete(targetId);
                            return next;
                          });
                        });
                    }}
                    title="转正为正式会话"
                    aria-label="转正为正式会话"
                    className="orca-icon-btn h-6.5 w-6.5 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void onDeleteSideChat(activeSideChat.id).catch(() => {})
                    }
                    title="删除"
                    aria-label="删除"
                    className="orca-icon-btn h-6.5 w-6.5 hover:text-[var(--danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onClose}
            title="收起"
            aria-label="收起"
            className="orca-icon-btn h-6.5 w-6.5"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Keep-Alive Panel Body */}
      <div className="relative min-h-0 flex-1">
        {/* Tasks */}
        <div
          className={
            activePanel === "tasks" ? "flex h-full min-h-0 flex-col" : "hidden"
          }
        >
          {project ? (
            <TaskBoardPanel
              variant="drawer"
              projectId={project.id}
              tasks={tasks}
              folders={folders}
              focusedTaskId={focusedTaskId}
              onSelectTask={onSelectTask}
              onCreateTask={onCreateTask}
              onUpdateTask={onUpdateTask}
              onDeleteTask={onDeleteTask}
              onLaunchTaskSession={onLaunchTaskSession}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
              无项目
            </div>
          )}
        </div>

        {/* Terminal (always stays mounted so PTYs persist when switching views or collapsing) */}
        <div
          className={
            activePanel === "terminal"
              ? "flex h-full min-h-0 flex-col"
              : "hidden"
          }
        >
          <TerminalDockPanel
            terminals={terminals}
            activeTerminalId={activeTerminalId}
            targetFolder={targetFolder}
            visible={visible && activePanel === "terminal"}
            onSelectTerminal={onSelectTerminal}
            onCreateTerminal={onCreateTerminal}
            onCloseTerminal={onCloseTerminal}
          />
        </div>

        {/* File Tree */}
        <div
          className={
            activePanel === "files" ? "flex h-full min-h-0 flex-col" : "hidden"
          }
        >
          <FileTreePanel
            folder={targetFolder}
            refreshNonce={filesRefreshNonce}
            onPopoutFile={onPopoutFile}
          />
        </div>

        {/* Git Diff */}
        <div
          className={
            activePanel === "diff" ? "flex h-full min-h-0 flex-col" : "hidden"
          }
        >
          <GitDiffPanel
            folder={targetFolder}
            summary={gitSummary}
            summaryFolderKey={gitSummaryFolderKey}
            loading={gitLoading}
            error={gitError}
            refreshEpoch={gitRefreshEpoch}
            onRefresh={onRefreshGit}
            onPopoutFile={onPopoutFile}
          />
        </div>

        {/* Side Chat (/btw) */}
        <div
          className={
            activePanel === "sidechat"
              ? "flex h-full min-h-0 flex-col"
              : "hidden"
          }
        >
          <SideChatPanel
            mainSession={mainSession}
            projectSessions={projectSessions}
            folders={folders}
            servers={servers}
            tasks={tasks}
            sideChats={sideChats}
            activeSideChatId={activeSideChatId}
            draftsByKey={sideChatDraftsByKey}
            onChangeDraft={onChangeSideChatDraft}
            onTransferDraft={onTransferSideChatDraft}
            onRestoreDraft={onRestoreSideChatDraft}
            messagesBySession={messagesBySession}
            sessionStatsBySession={sessionStatsBySession}
            contextUsageBySession={contextUsageBySession}
            liveSpeedBySession={liveSpeedBySession}
            streamingMessageIdBySession={streamingMessageIdBySession}
            models={models}
            modelCatalog={modelCatalog}
            projectModel={project?.defaultModel ?? null}
            onSelectSideChat={onSelectSideChat}
            onCreateSideChat={onCreateSideChat}
            onSendSidePrompt={onSendSidePrompt}
            onSearchPaths={onSearchPaths}
            onListSkills={onListSkills}
            onAbort={onAbortSideChat}
            onUpdateConfig={onUpdateSideChatConfig}
            onDeleteSideChat={onDeleteSideChat}
            onLoadSessionMessages={onLoadSessionMessages}
            onForkSession={onForkSession}
            onLoadSessionTokenStats={onLoadSessionTokenStats}
          />
        </div>

        {/* Memory */}
        <div
          className={
            activePanel === "memory" ? "flex h-full min-h-0 flex-col" : "hidden"
          }
        >
          {project ? (
            <MemoryPanel
              key={project.id}
              projectId={project.id}
              files={memoryFiles}
              hideTitle
              onReadFile={onReadMemoryFile}
              onWriteFile={onWriteMemoryFile}
              onDeleteFile={onDeleteMemoryFile}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-[12px] text-[var(--fg-3)]">
              无项目
            </div>
          )}
        </div>

        {/* Subagent Detail */}
        {activePanel === "subagent" && selectedSubagentRun && (
          <div className="flex h-full min-h-0 flex-col">
            <SubagentDetailPanel
              runs={subagentRuns}
              selectedRun={selectedSubagentRun}
              projectSessions={projectSessions}
              folders={folders}
              servers={servers}
              tasks={tasks}
              messagesBySession={messagesBySession}
              todosBySession={todosBySession}
              sessionStatsBySession={sessionStatsBySession}
              contextUsageBySession={contextUsageBySession}
              liveSpeedBySession={liveSpeedBySession}
              streamingMessageIdBySession={streamingMessageIdBySession}
              modelCatalog={modelCatalog}
              projectModel={project?.defaultModel ?? null}
              pendingQuestions={pendingQuestions}
              pendingApprovals={pendingApprovals}
              folderMap={folderMap}
              serverMap={serverMap}
              onSelectSubagent={onSelectSubagent}
              onLoadMessages={onLoadSessionMessages}
              onLoadTodos={onLoadSessionTodos}
              onLoadTokenStats={onLoadSessionTokenStats}
              onSendPrompt={onSendSubagentPrompt}
              onSearchPaths={onSearchPaths}
              onListSkills={onListSkills}
              onPauseSubagent={onPauseSubagent}
              onResumeSubagent={onResumeSubagent}
              onRespondQuestion={onRespondQuestion}
              onRespondApproval={onRespondApproval}
              onForkSession={onForkSession}
            />
          </div>
        )}
      </div>
    </div>
  );
};
