import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { CodexLoginStatus, SubscriptionCli } from "@marisa/shared";
import { invokeCmd, isWebHostRuntime } from "../lib/tauri";
import { randomId } from "../lib/browserCompat";
import { acquireNotificationModalBlock } from "../lib/notifications";

const TerminalTab = lazy(() => import("./TerminalTab"));
const button = "orca-btn-ghost h-8 px-2.5 text-[12px]";

export function CodexSignIn({ onComplete, onClose }: { onComplete: () => Promise<void>; onClose: () => void }) {
  const loginId = useRef<string>(null);
  const [state, setState] = useState<CodexLoginStatus>({ status: "pending", acceptsCode: false });
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const id = randomId();
    loginId.current = id;
    let disposed = false;
    let started = false;
    let terminal = false;
    let opened = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll(action: "start" | "status") {
      try {
        const result = await invokeCmd("codex_login", { request: { action, id } });
        if (disposed) return;
        setState(result);
        terminal = result.status !== "pending";
        if (result.status === "complete") await onComplete();
        if (result.status === "pending") {
          timer = setTimeout(() => void poll("status"), 750);
          if (result.url && !opened) {
            opened = true;
            if (isWebHostRuntime()) {
              window.open(result.url, "_blank", "noopener,noreferrer");
            } else {
              await invokeCmd("codex_login", { request: { action: "open", id } });
            }
          }
        }
      } catch (failure) {
        if (!disposed) setError(String(failure));
      }
    }

    timer = setTimeout(() => {
      started = true;
      void poll("start");
    }, 0);
    return () => {
      disposed = true;
      clearTimeout(timer);
      loginId.current = null;
      if (started && !terminal) void invokeCmd("codex_login", { request: { action: "cancel", id } }).catch(() => {});
    };
  }, [onComplete]);

  async function openBrowser() {
    const id = loginId.current;
    if (!id) return;
    setError("");
    try {
      if (isWebHostRuntime() && state.status === "pending" && state.url) {
        window.open(state.url, "_blank", "noopener,noreferrer");
        return;
      }
      await invokeCmd("codex_login", { request: { action: "open", id } });
    } catch (failure) {
      setError(String(failure));
    }
  }

  async function submitCode() {
    const id = loginId.current;
    if (!id || sending || !code.trim()) return;
    setSending(true);
    setError("");
    try {
      await invokeCmd("codex_login", { request: { action: "submit", id, input: code } });
      setCode("");
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSending(false);
    }
  }

  const pending = state.status === "pending";
  const errorMessage = state.status === "failed" ? state.message : error;
  return (
    <div className="space-y-2 border-b border-[var(--border)] pb-2">
      <div className="flex flex-wrap items-center gap-2">
        {pending && state.url && (
          <button type="button" className={button} onClick={() => void openBrowser()}>打开授权页面</button>
        )}
        {state.status === "complete" && <span role="status">已登录</span>}
        {pending && !error && <span role="status">等待授权…</span>}
        <button type="button" className={button} onClick={onClose}>{pending ? "取消" : "关闭"}</button>
      </div>
      {pending && state.acceptsCode && (
        <div className="flex gap-2">
          <input
            aria-label="授权码或回调地址"
            placeholder="授权码或回调地址"
            className="orca-input h-8 min-w-0 flex-1 px-2"
            type="password"
            autoComplete="off"
            value={code}
            onChange={event => setCode(event.target.value)}
            onKeyDown={event => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void submitCode();
            }}
          />
          <button type="button" className={button} disabled={sending || !code.trim()} onClick={() => void submitCode()}>
            提交
          </button>
        </div>
      )}
      {errorMessage && <p role="alert" className="text-[var(--danger)]">{errorMessage}</p>}
    </div>
  );
}

export function SubscriptionTerminal({ provider, onClose }: { provider: SubscriptionCli; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = provider === "claude" ? "Claude Code" : "Google Antigravity";
  useEffect(() => {
    const element = dialog.current;
    const releaseModalBlock = acquireNotificationModalBlock();
    element?.showModal();
    return () => {
      releaseModalBlock();
      element?.close();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={event => { event.preventDefault(); onClose(); }}
      className="m-auto h-[min(576px,85vh)] w-[min(820px,92vw)] max-w-none overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] backdrop:bg-black/45"
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2">
          <span className="font-medium">{title}</span>
          <button type="button" className={button} aria-label="关闭" onClick={onClose}><X size={15} /></button>
        </div>
        <Suspense fallback={null}><TerminalTab subscription={provider} /></Suspense>
      </div>
    </dialog>
  );
}
