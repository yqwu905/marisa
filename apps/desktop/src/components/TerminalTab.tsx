import React, { useEffect, useRef, useState } from "react";
import { RotateCw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { TAURI_EVENTS, type ProjectFolder, type SubscriptionCli } from "@marisa/shared";
import { invokeCmd, isTauriRuntime, isWebHostRuntime, listenEvent } from "../lib/tauri";
import { subscribeWebTerminalError } from "../lib/webClient";
import { canReadClipboard, copyMenuItem, offerContextMenu, readClipboardText, type ContextMenuItem } from "../lib/contextMenu";

type TerminalTabProps =
  | { folder: ProjectFolder; subscription?: never; compact?: boolean; visible?: boolean; restoredId?: string }
  | { subscription: SubscriptionCli; folder?: never; compact?: boolean; visible?: boolean; restoredId?: string };

function getTerminalTheme() {
  const isDark =
    typeof document === "undefined" ||
    document.documentElement.classList.contains("dark");
  return isDark
    ? {
        background: "#0f0f10",
        foreground: "#f0f0f0",
        cursor: "#e5e5e5",
        selectionBackground: "rgba(255, 255, 255, 0.2)",
      }
    : {
        background: "#ffffff",
        foreground: "#0a0a0a",
        cursor: "#171717",
        selectionBackground: "rgba(0, 0, 0, 0.14)",
      };
}

const TerminalTab: React.FC<TerminalTabProps> = ({
  folder,
  subscription,
  restoredId,
  compact = false,
  visible = true,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const terminalMenuRef = useRef<(() => ContextMenuItem[]) | null>(null);
  const [statusText, setStatusText] = useState("连接中…");
  const [statusError, setStatusError] = useState(false);
  const [terminalClosed, setTerminalClosed] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    setStatusText("连接中…");
    setStatusError(false);
    setTerminalClosed(false);

    let terminalId: string | null = null;
    let closed = false;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const pendingOutputById = new Map<string, { data: string; sequence?: number }[]>();
    let syncGeneration = 0;
    let syncing = false;
    let lastSequence = 0;
    const append = ({ data, sequence }: { data: string; sequence?: number }) => {
      if (sequence !== undefined) {
        if (sequence <= lastSequence) return;
        lastSequence = sequence;
      }
      term.write(data);
    };
    const pendingCloseById = new Map<string, number | null>();

    const term = new Terminal({
      fontFamily:
        '"JetBrains Mono Variable", "JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, monospace',
      fontSize: compact ? 12 : 13,
      fontWeight: "500",
      cursorBlink: true,
      scrollback: 2000,
      theme: getTerminalTheme(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    terminalMenuRef.current = () => {
      const selection = term.getSelection();
      return [
        { ...copyMenuItem("复制", selection), disabled: !selection },
        {
          label: "粘贴",
          disabled: !terminalId || closed || !canReadClipboard(),
          run: () => {
            term.focus();
            void readClipboardText().then((text) => {
              if (text && !disposed && !closed && el.contains(document.activeElement)) {
                term.paste(text);
              }
            });
          },
        },
        { label: "全选", run: () => term.selectAll() },
        { label: "滚动到底部", run: () => term.scrollToBottom() },
        ...(closed ? [{ label: "重连", run: () => setReconnectNonce((n) => n + 1) }] : []),
      ];
    };
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }

    const syncFit = () => {
      if (disposed) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (terminalId && !closed) {
        void invokeCmd("resize_terminal", {
          terminalId,
          cols: term.cols,
          rows: term.rows,
        }).catch(() => {});
      }
    };
    fitRef.current = syncFit;

    const themeObserver = new MutationObserver(() => {
      if (!disposed) {
        term.options.theme = getTerminalTheme();
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });

    const resizeObserver = new ResizeObserver(syncFit);
    resizeObserver.observe(el);

    const reportWriteError = (message: string) => {
      if (disposed || closed) return;
      setStatusError(true);
      setStatusText(`输入失败: ${message}`);
    };

    const unsubWebTermError = isWebHostRuntime()
      ? subscribeWebTerminalError((evt) => {
          if (terminalId && evt.terminalId === terminalId) {
            reportWriteError(evt.error);
          }
        })
      : () => {};

    const dataDisposable = term.onData((data) => {
      if (terminalId && !closed) {
        void invokeCmd("write_terminal", { terminalId, data })
          .then((ok) => {
            if (ok === false) {
              reportWriteError("终端连接已断开");
            }
          })
          .catch((err) => {
            reportWriteError(err instanceof Error ? err.message : String(err));
          });
      }
    });

    const registerListener = async (
      promise: Promise<() => void>
    ): Promise<void> => {
      const fn = await promise;
      if (disposed) {
        fn();
      } else {
        unlisteners.push(fn);
      }
    };

    (async () => {
      try {
        await registerListener(
          listenEvent(TAURI_EVENTS.TERMINAL_OUTPUT, (evt) => {
            if (disposed) return;
            if (terminalId === null || (syncing && terminalId === evt.terminalId)) {
              const buf = pendingOutputById.get(evt.terminalId) ?? [];
              buf.push(evt);
              pendingOutputById.set(evt.terminalId, buf);
            } else if (evt.terminalId === terminalId) {
              append(evt);
            }
          })
        );
        await registerListener(
          listenEvent(TAURI_EVENTS.TERMINAL_CLOSED, (evt) => {
            if (disposed) return;
            if (terminalId === null) {
              pendingCloseById.set(evt.terminalId, evt.exitCode);
            } else if (evt.terminalId === terminalId && !closed) {
              closed = true;
              setTerminalClosed(true);
              setStatusText(
                evt.exitCode === null ? "已断开" : `已退出 (${evt.exitCode})`
              );
              term.writeln(
                evt.exitCode === null
                  ? `\r\n\x1b[90m[disconnected]\x1b[0m`
                  : `\r\n\x1b[90m[exit: ${evt.exitCode}]\x1b[0m`
              );
            }
          })
        );

        if (disposed) return;

        if (isTauriRuntime()) {
          await registerListener(listenEvent(TAURI_EVENTS.DAEMON_SYNC, ({ terminals }) => {
            const id = terminalId;
            if (disposed || closed || !id) return;
            if (!terminals.includes(id)) {
              closed = true;
              setTerminalClosed(true);
              setStatusText("已断开");
              return;
            }
            // Queue output until the snapshot establishes a new sequence boundary.
            const generation = ++syncGeneration;
            syncing = true;
            void invokeCmd("attach_desktop_terminal", { terminalId: id }).then((snapshot) => {
              if (disposed || closed || generation !== syncGeneration) return;
              if (lastSequence >= snapshot.sequence) return;
              term.reset();
              append({ data: snapshot.output, sequence: snapshot.sequence });
            }).catch(() => {}).finally(() => {
              if (disposed || generation !== syncGeneration) return;
              syncing = false;
              for (const chunk of pendingOutputById.get(id) ?? []) append(chunk);
              pendingOutputById.delete(id);
            });
          }));
        }
        if (disposed) return;
        const size = { cols: term.cols || 80, rows: term.rows || 24 };
        let restored = restoredId && reconnectNonce === 0
          ? await invokeCmd("attach_desktop_terminal", { terminalId: restoredId })
          : null;
        const info = restored?.info ?? (subscription
          ? await invokeCmd("open_subscription_terminal", { provider: subscription, ...size })
          : await invokeCmd("open_terminal", { folderId: folder.id, ...size }));
        const opened = !restored;
        if (opened && isTauriRuntime()) {
          restored = await invokeCmd("attach_desktop_terminal", { terminalId: info.id }).catch(() => null);
        }
        if (disposed) {
          if (opened) void invokeCmd("close_terminal", { terminalId: info.id }).catch(() => {});
          return;
        }
        terminalId = info.id;
        setStatusText(
          `${info.locationType === "ssh" ? "SSH" : "local"} · ${info.cwd}`
        );

        if (restored) {
          append({ data: restored.output, sequence: restored.sequence });
          syncFit();
        }
        const earlyOut = pendingOutputById.get(info.id);
        if (earlyOut) {
          for (const chunk of earlyOut) append(chunk);
        }
        pendingOutputById.clear();

        if (pendingCloseById.has(info.id)) {
          const exitCode = pendingCloseById.get(info.id) ?? null;
          closed = true;
          setTerminalClosed(true);
          setStatusText(exitCode === null ? "已断开" : `已退出 (${exitCode})`);
          term.writeln(
            exitCode === null
              ? `\r\n\x1b[90m[disconnected]\x1b[0m`
              : `\r\n\x1b[90m[exit: ${exitCode}]\x1b[0m`
          );
        }
        pendingCloseById.clear();
      } catch (e) {
        if (disposed) return;
        const msg = e instanceof Error ? e.message : String(e);
        closed = true;
        setTerminalClosed(true);
        setStatusText(`失败: ${msg}`);
        setStatusError(true);
        term.writeln(`\x1b[31m${msg}\x1b[0m`);
      }
    })();

    return () => {
      disposed = true;
      fitRef.current = null;
      terminalMenuRef.current = null;
      themeObserver.disconnect();
      resizeObserver.disconnect();
      dataDisposable.dispose();
      unsubWebTermError();
      while (unlisteners.length > 0) {
        const fn = unlisteners.pop();
        fn?.();
      }
      if (terminalId && !closed) {
        void invokeCmd("close_terminal", { terminalId }).catch(() => {});
      }
      term.dispose();
    };
  }, [
    folder?.id,
    folder?.locationType,
    folder?.sshServerId,
    folder?.path,
    subscription,
    restoredId,
    compact,
    reconnectNonce,
  ]);

  useEffect(() => {
    if (!visible) return;
    const raf = window.requestAnimationFrame(() => {
      fitRef.current?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [visible]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {(!compact || statusError || terminalClosed) && (
        <div
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg)] text-[11.5px] ${
            compact ? "h-7 px-2.5" : "h-9 px-3.5 text-[12px]"
          } ${statusError ? "text-[var(--danger)]" : "text-[var(--fg-2)]"}`}
        >
          <span className="font-mono-code truncate">
            {folder ? `${folder.alias} · ` : null}
            {statusText}
          </span>
          {terminalClosed && (
            <button
              type="button"
              onClick={() => setReconnectNonce((n) => n + 1)}
              className="orca-btn-ghost h-6 shrink-0 gap-1 px-2 text-[11px]"
            >
              <RotateCw className="h-3 w-3" />
              重连
            </button>
          )}
        </div>
      )}
      <div
        ref={containerRef}
        onContextMenu={(event) => offerContextMenu(event, terminalMenuRef.current?.() ?? [])}
        className="min-h-0 flex-1 p-1.5"
      />
    </div>
  );
};

export default TerminalTab;
