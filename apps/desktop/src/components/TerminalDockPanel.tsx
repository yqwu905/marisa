import React, { Suspense, useMemo } from "react";
import { Loader2, Plus, X } from "lucide-react";
import type { ProjectFolder } from "@marisa/shared";
import type { TerminalInstance } from "../lib/rightPanel";
import { offerContextMenu } from "../lib/contextMenu";

const LazyTerminalTab = React.lazy(() => import("./TerminalTab"));

interface TerminalDockPanelProps {
  terminals: TerminalInstance[];
  activeTerminalId: string | null;
  targetFolder: ProjectFolder | null;
  visible: boolean;
  onSelectTerminal: (id: string) => void;
  onCreateTerminal: (folder: ProjectFolder) => void;
  onCloseTerminal: (id: string) => void;
}

export const TerminalDockPanel: React.FC<TerminalDockPanelProps> = ({
  terminals,
  activeTerminalId,
  targetFolder,
  visible,
  onSelectTerminal,
  onCreateTerminal,
  onCloseTerminal,
}) => {
  const folderTerminals = useMemo(
    () =>
      targetFolder
        ? terminals.filter((t) => t.folder.id === targetFolder.id)
        : [],
    [terminals, targetFolder]
  );

  const resolvedActiveId =
    activeTerminalId && folderTerminals.some((t) => t.id === activeTerminalId)
      ? activeTerminalId
      : folderTerminals[folderTerminals.length - 1]?.id ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      {/* Multi-terminal tab strip (scoped to targetFolder so header & keystrokes always match) */}
      <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] bg-[var(--bg-drawer)] px-2">
        {folderTerminals.map((term) => {
          const active = term.id === resolvedActiveId;
          return (
            <div
              key={term.id}
              onClick={() => onSelectTerminal(term.id)}
              tabIndex={0}
              onContextMenu={(event) => offerContextMenu(event, [
                { label: "切换到终端", run: () => onSelectTerminal(term.id) },
                { label: "新建终端", run: () => onCreateTerminal(term.folder) },
                { label: "关闭终端", run: () => onCloseTerminal(term.id) },
              ])}
              className={`font-mono-code inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-[5px] border px-2 text-[11px] transition ${
                active
                  ? "border-[var(--border-strong)] bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                  : "border-transparent text-[var(--fg-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
              }`}
              title={`${term.folder.alias} · ${term.folder.path}`}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  term.folder.locationType === "ssh"
                    ? "bg-[var(--info)]"
                    : "bg-[var(--success)]"
                }`}
              />
              <span className="max-w-[120px] truncate">{term.label}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTerminal(term.id);
                }}
                title="关闭终端"
                aria-label="关闭终端"
                className="rounded p-0.5 text-[var(--fg-4)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}

        {targetFolder && (
          <button
            type="button"
            onClick={() => onCreateTerminal(targetFolder)}
            title="新建终端"
            aria-label="新建终端"
            className="orca-icon-btn h-6 w-6 shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Mounted Terminal Views (all folders' terminals remain mounted so PTYs persist across folder/panel switches) */}
      <div className="relative min-h-0 flex-1">
        {folderTerminals.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 text-[12px] text-[var(--fg-3)]">
            {targetFolder ? (
              <button
                type="button"
                onClick={() => onCreateTerminal(targetFolder)}
                className="orca-btn-ghost h-8 px-3 text-[12px]"
              >
                <Plus className="h-3.5 w-3.5" />
                新建终端
              </button>
            ) : (
              <span>无目录</span>
            )}
          </div>
        )}

        {terminals.map((term) => {
          const isSelected = term.id === resolvedActiveId;
          const isTermVisible = visible && isSelected;
          return (
            <div
              key={term.id}
              className={isSelected ? "flex h-full min-h-0 flex-1" : "hidden"}
            >
              <Suspense
                fallback={
                  <div className="flex flex-1 items-center justify-center text-[var(--fg-3)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                  </div>
                }
              >
                <LazyTerminalTab
                  folder={term.folder}
                  restoredId={term.restoredId}
                  compact
                  visible={isTermVisible}
                />
              </Suspense>
            </div>
          );
        })}
      </div>
    </div>
  );
};
