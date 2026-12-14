import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RotateCw, X } from "lucide-react";
import type { BrowserFrame, BrowserInput } from "@marisa/shared";
import { invokeCmd } from "../../lib/tauri";

export function BrowserPanel({ sessionId }: { sessionId: string }) {
  const [frame, setFrame] = useState<BrowserFrame>({ url: "", title: "" });
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState("");
  const pending = useRef(Promise.resolve());
  const busy = useRef(0);
  const scroll = useRef(0);
  const send = useCallback((input: BrowserInput) => {
    busy.current++;
    pending.current = pending.current.then(async () => {
      try {
        const next = await invokeCmd("browser_action", { sessionId, input });
        setFrame(next);
        if (input.action !== "preview") setError("");
      } catch (e) {
        setError(String(e));
      } finally {
        busy.current--;
      }
    });
  }, [sessionId]);

  useEffect(() => {
    const poll = () => {
      if (!busy.current && !document.hidden) send({ action: "preview" });
    };
    poll();
    const timer = window.setInterval(poll, 1000);
    const wheel = window.setInterval(() => {
      if (!busy.current && scroll.current) {
        send({ action: "wheel", delta: scroll.current });
        scroll.current = 0;
      }
    }, 100);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(wheel);
    };
  }, [send]);

  const controls = [
    ["back", "后退", ArrowLeft], ["forward", "前进", ArrowRight], ["reload", "刷新", RotateCw],
  ] as const;
  return (
    <div className="pane panel-body">
      <form className="mb-2 flex items-center gap-2" onSubmit={event => {
        event.preventDefault();
        const url = (draft ?? frame.url).trim();
        if (!url) return;
        setDraft(undefined);
        send({ action: "navigate", url: url.includes("://") ? url : "https://" + url });
      }}>
        {controls.map(([action, label, Icon]) => (
          <button key={action} type="button" title={label} disabled={!frame.jpeg} onClick={() => send({ action })}>
            <Icon size={15} />
          </button>
        ))}
        <input className="min-w-0 flex-1 rounded bg-[var(--surface-2)] px-2 py-1"
          aria-label="网址" placeholder="https://" value={draft ?? frame.url}
          onFocus={event => event.target.select()}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") setDraft(undefined); }} />
        <button type="submit" title="访问">访问</button>
        <button type="button" title="关闭浏览器" disabled={!frame.jpeg}
          onClick={() => { setDraft(undefined); send({ action: "close" }); }}>
          <X size={15} />
        </button>
      </form>
      {error && <div role="alert" className="break-words">{error}</div>}
      {frame.jpeg && (
        <div className="relative">
          <img src={"data:image/jpeg;base64," + frame.jpeg} className="block w-full" alt={frame.title} />
          <textarea aria-label="网页" className="absolute inset-0 h-full w-full cursor-default resize-none opacity-0"
            autoComplete="off" spellCheck={false}
            onClick={event => {
              const rect = event.currentTarget.getBoundingClientRect();
              send({ action: "pointer", x: (event.clientX - rect.left) / rect.width,
                y: (event.clientY - rect.top) / rect.height });
            }}
            onWheel={event => {
              scroll.current += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
                event.key.length === 1 || event.key === "Shift") return;
              event.preventDefault();
              send({ action: "key", key: (event.shiftKey ? "Shift+" : "") + event.key });
            }}
            onInput={event => {
              if ((event.nativeEvent as InputEvent).isComposing) return;
              const text = event.currentTarget.value;
              if (text) send({ action: "insert", text });
              event.currentTarget.value = "";
            }}
          />
        </div>
      )}
    </div>
  );
}
