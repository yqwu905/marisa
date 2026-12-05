import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { TAURI_EVENTS, type ProjectFolder, type SubscriptionCli } from "@marisa/shared";
import { invokeCmd, listenEvent } from "../lib/tauri";

type TerminalTabProps =
  | { folder: ProjectFolder; subscription?: never; compact?: boolean; visible?: boolean }
  | { subscription: SubscriptionCli; folder?: never; compact?: boolean; visible?: boolean };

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
  compact = false,
  visible = true,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const [statusText, setStatusText] = useState("连接中…");
  const [statusError, setStatusError] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    setStatusText("连接中…");
    setStatusError(false);

    let terminalId: string | null = null;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const pendingOutputById = new Map<string, string[]>();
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
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }

    const syncFit = () => {
      if (disposed) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (terminalId) {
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

    const dataDisposable = term.onData((data) => {
      if (terminalId) {
        void invokeCmd("write_terminal", { terminalId, data }).catch(() => {});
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
            if (terminalId === null) {
              const buf = pendingOutputById.get(evt.terminalId) ?? [];
              buf.push(evt.data);
              pendingOutputById.set(evt.terminalId, buf);
            } else if (evt.terminalId === terminalId) {
              term.write(evt.data);
            }
          })
        );
        await registerListener(
          listenEvent(TAURI_EVENTS.TERMINAL_CLOSED, (evt) => {
            if (disposed) return;
            if (terminalId === null) {
              pendingCloseById.set(evt.terminalId, evt.exitCode);
            } else if (evt.terminalId === terminalId) {
              setStatusText(`已退出 (${evt.exitCode ?? "-"})`);
              term.writeln(
                `\r\n\x1b[90m[exit: ${evt.exitCode ?? "unknown"}]\x1b[0m`
              );
            }
          })
        );

        if (disposed) return;

        const size = { cols: term.cols || 80, rows: term.rows || 24 };
        const info = subscription
          ? await invokeCmd("open_subscription_terminal", { provider: subscription, ...size })
          : await invokeCmd("open_terminal", { folderId: folder.id, ...size });
        if (disposed) {
          void invokeCmd("close_terminal", { terminalId: info.id }).catch(() => {});
          return;
        }
        terminalId = info.id;
        setStatusText(
          `${info.locationType === "ssh" ? "SSH" : "local"} · ${info.cwd}`
        );

        const earlyOut = pendingOutputById.get(info.id);
        if (earlyOut) {
          for (const chunk of earlyOut) term.write(chunk);
        }
        pendingOutputById.clear();

        if (pendingCloseById.has(info.id)) {
          const exitCode = pendingCloseById.get(info.id) ?? null;
          setStatusText(`已退出 (${exitCode ?? "-"})`);
          term.writeln(`\r\n\x1b[90m[exit: ${exitCode ?? "unknown"}]\x1b[0m`);
        }
        pendingCloseById.clear();
      } catch (e) {
        if (disposed) return;
        const msg = e instanceof Error ? e.message : String(e);
        setStatusText(`失败: ${msg}`);
        setStatusError(true);
        term.writeln(`\x1b[31m${msg}\x1b[0m`);
      }
    })();

    return () => {
      disposed = true;
      fitRef.current = null;
      themeObserver.disconnect();
      resizeObserver.disconnect();
      dataDisposable.dispose();
      while (unlisteners.length > 0) {
        const fn = unlisteners.pop();
        fn?.();
      }
      if (terminalId) {
        void invokeCmd("close_terminal", { terminalId }).catch(() => {});
      }
      term.dispose();
    };
  }, [folder?.id, folder?.locationType, folder?.sshServerId, folder?.path, subscription, compact]);

  useEffect(() => {
    if (!visible) return;
    const raf = window.requestAnimationFrame(() => {
      fitRef.current?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [visible]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {(!compact || statusError) && (
        <div
          className={`flex shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--bg)] text-[11.5px] ${
            compact ? "h-7 px-2.5" : "h-9 px-3.5 text-[12px]"
          } ${statusError ? "text-[var(--danger)]" : "text-[var(--fg-2)]"}`}
        >
          <span className="font-mono-code truncate">
            {folder ? `${folder.alias} · ` : null}
            {statusText}
          </span>
        </div>
      )}
      <div ref={containerRef} className="min-h-0 flex-1 p-1.5" />
    </div>
  );
};

export default TerminalTab;
