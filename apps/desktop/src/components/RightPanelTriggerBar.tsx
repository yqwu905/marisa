import React from "react";
import {
  BookOpen,
  CalendarClock,
  Package,
  Bot,
  FolderTree,
  Globe,
  GitBranch,
  ListChecks,
  MessageSquareText,
  Terminal as TerminalIcon,
} from "lucide-react";
import type { RightPanelId } from "../lib/rightPanel";

interface RightPanelTriggerBarProps {
  open: boolean;
  activePanel: RightPanelId;
  disabled?: boolean;
  taskCount: number;
  terminalCount: number;
  gitDirtyCount: number;
  sideChatCount: number;
  sideChatRunning: boolean;
  memoryCount: number | undefined;
  subagentCount?: number;
  subagentRunning?: boolean;
  onSelectPanel: (panel: RightPanelId) => void;
}

export const RightPanelTriggerBar: React.FC<RightPanelTriggerBarProps> = ({
  open,
  activePanel,
  disabled = false,
  taskCount,
  terminalCount,
  gitDirtyCount,
  sideChatCount,
  sideChatRunning,
  memoryCount,
  subagentCount = 0,
  subagentRunning = false,
  onSelectPanel,
}) => {
  const items: Array<{
    id: RightPanelId;
    title: string;
    icon: React.ReactNode;
    badge?: React.ReactNode;
  }> = [
    {
      id: "tasks",
      title: "任务",
      icon: <ListChecks className="h-3.5 w-3.5 shrink-0" />,
      badge:
        taskCount > 0 ? (
          <span className="font-mono-code rounded-full bg-[var(--surface-2)] px-1 text-[10px] leading-[15px] text-[var(--fg-3)]">
            {taskCount}
          </span>
        ) : undefined,
    },
    {
      id: "terminal",
      title: "终端",
      icon: <TerminalIcon className="h-3.5 w-3.5 shrink-0" />,
      badge:
        terminalCount > 0 ? (
          <span className="font-mono-code rounded-full bg-[var(--surface-2)] px-1 text-[10px] leading-[15px] text-[var(--fg-3)]">
            {terminalCount}
          </span>
        ) : undefined,
    },
    {
      id: "files",
      title: "文件目录",
      icon: <FolderTree className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      id: "diff",
      title: "Git",
      icon: <GitBranch className="h-3.5 w-3.5 shrink-0" />,
      badge:
        gitDirtyCount > 0 ? (
          <span className="font-mono-code rounded-full bg-[var(--warning-bg)] px-1 text-[10px] leading-[15px] font-medium text-[var(--warning-text)]">
            {gitDirtyCount}
          </span>
        ) : undefined,
    },
    {
      id: "sidechat",
      title: "Side Chat",
      icon: <MessageSquareText className="h-3.5 w-3.5 shrink-0" />,
      badge: sideChatRunning ? (
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--working)] animate-pulse" />
      ) : sideChatCount > 0 ? (
        <span className="font-mono-code rounded-full bg-[var(--info-bg)] px-1 text-[10px] leading-[15px] text-[var(--info)]">
          {sideChatCount}
        </span>
      ) : undefined,
    },
    {
      id: "memory",
      title: "记忆",
      icon: <BookOpen className="h-3.5 w-3.5 shrink-0" />,
      badge:
        memoryCount !== undefined && memoryCount > 0 ? (
          <span className="font-mono-code rounded-full bg-[var(--surface-2)] px-1 text-[10px] leading-[15px] text-[var(--fg-3)]">
            {memoryCount}
          </span>
        ) : undefined,
    },
    { id: "schedules", title: "定时任务", icon: <CalendarClock className="h-3.5 w-3.5" /> },
    { id: "browser", title: "浏览器", icon: <Globe className="h-3.5 w-3.5" /> },
    { id: "artifacts", title: "产物", icon: <Package className="h-3.5 w-3.5" /> },
    {
      id: "subagent",
      title: "子 Agent",
      icon: <Bot className="h-3.5 w-3.5 shrink-0" />,
      badge: subagentRunning ? (
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--working)] animate-pulse" />
      ) : subagentCount > 0 ? (
        <span className="font-mono-code rounded-full bg-[var(--surface-2)] px-1 text-[10px] leading-[15px] text-[var(--fg-3)]">
          {subagentCount}
        </span>
      ) : undefined,
    },
  ];

  return (
    <div
      className="panel-tools flex shrink-0 items-center gap-0.5 border-l border-[var(--border)] px-1.5"
      role="toolbar"
      aria-label="右面板工具"
    >
      {items.map((item) => {
        if (item.id === "memory" && memoryCount === undefined) return null;
        const isActive = open && activePanel === item.id;
        return (
          <button
            key={item.id}
            type="button"
            disabled={disabled}
            onClick={() => onSelectPanel(item.id)}
            title={item.title}
            aria-label={item.title}
            aria-pressed={isActive}
            data-active={isActive ? "true" : undefined}
            className={`inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-[6px] border px-1.5 transition disabled:cursor-not-allowed disabled:opacity-40 ${
              isActive
                ? "border-[var(--border-strong)] bg-[var(--bg)] text-[var(--fg)] shadow-[var(--shadow-card)]"
                : "border-transparent text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
            }`}
          >
            {item.icon}
            {item.badge}
          </button>
        );
      })}
    </div>
  );
};
