import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { TAURI_EVENTS, type ProjectFolder } from "@marisa/shared";
import { invokeCmd, listenEvent } from "../lib/tauri";

interface TerminalTabProps {
  folder: ProjectFolder;
}

const TerminalTab: React.FC<TerminalTabProps> = ({ folder }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [statusText, setStatusText] = useState("正在建立终端会话...");

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    setStatusText("正在建立终端会话...");

    let terminalId: string | null = null;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    // Buffer any output/close events arriving during the open_terminal handshake
    const pendingOutputById = new Map<string, string[]>();
    const pendingCloseById = new Map<string, number | null>();

    const term = new Terminal({
      fontFamily:
        '"JetBrains Mono Variable", "JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, monospace',
      fontSize: 13.5,
      fontWeight: "500",
      cursorBlink: true,
      scrollback: 2000,
      theme: {
        background: "#09090b",
        foreground: "#e4e4e7",
        cursor: "#818cf8",
        selectionBackground: "rgba(99, 102, 241, 0.35)",
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    fitAddon.fit();

    const resizeObserver = new ResizeObserver(() => {
      if (disposed) return;
      // Only resize when visible (non-zero bounding box)
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (terminalId) {
        void invokeCmd("resize_terminal", {
          terminalId,
          cols: term.cols,
          rows: term.rows,
        }).catch(() => {});
      }
    });
    resizeObserver.observe(el);

    const dataDisposable = term.onData((data) => {
      if (terminalId) {
        void invokeCmd("write_terminal", { terminalId, data }).catch(() => {});
      }
    });

    const registerListener = async <T,>(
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
        // Subscribe BEFORE opening PTY so initial shell banners/exits are never lost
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
              setStatusText(`终端已退出 (code: ${evt.exitCode ?? "-"})`);
              term.writeln(
                `\r\n\x1b[90m[进程已退出: ${evt.exitCode ?? "unknown"}]\x1b[0m`
              );
            }
          })
        );

        if (disposed) return;

        const info = await invokeCmd("open_terminal", {
          folderId: folder.id,
          cols: term.cols || 80,
          rows: term.rows || 24,
        });
        if (disposed) {
          void invokeCmd("close_terminal", { terminalId: info.id }).catch(() => {});
          return;
        }
        terminalId = info.id;
        setStatusText(
          `${folder.locationType === "ssh" ? "SSH PTY" : "本地 PTY"} · ${info.cwd}`
        );

        // Flush any buffered early chunks for this terminalId and drop unrelated entries
        const earlyOut = pendingOutputById.get(info.id);
        if (earlyOut) {
          for (const chunk of earlyOut) term.write(chunk);
        }
        pendingOutputById.clear();

        if (pendingCloseById.has(info.id)) {
          const exitCode = pendingCloseById.get(info.id) ?? null;
          setStatusText(`终端已退出 (code: ${exitCode ?? "-"})`);
          term.writeln(`\r\n\x1b[90m[进程已退出: ${exitCode ?? "unknown"}]\x1b[0m`);
        }
        pendingCloseById.clear();
      } catch (e) {
        if (disposed) return;
        const msg = e instanceof Error ? e.message : String(e);
        setStatusText(`连接失败: ${msg}`);
        term.writeln(`\x1b[31m终端打开失败: ${msg}\x1b[0m`);
      }
    })();

    return () => {
      disposed = true;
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
  }, [folder.id, folder.locationType, folder.sshServerId, folder.path]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800/80 bg-[#0d0d10] px-3.5 py-2 text-[12.5px] text-zinc-300">
        <span className="font-mono-code">
          {folder.alias} · {statusText}
        </span>
        <span className="text-[11.5px] text-zinc-400">关闭标签页将立即释放 PTY 与内存</span>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 p-2" />
    </div>
  );
};

export default TerminalTab;
