import { useLayoutEffect, useRef } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { isTauriRuntime, isWebHostRuntime } from "../lib/tauri";

export function HtmlPreview({ content }: { content: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const node = frame.current!;
    if (!isTauriRuntime() && !isWebHostRuntime()) {
      node.srcdoc =
        "<meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:\">" +
        content;
      return;
    }
    // Use the fixed isolated document; do not weaken the main app's script policy.
    const receive = (event: MessageEvent) => {
      if (
        event.source !== node.contentWindow ||
        event.origin !== "null" ||
        event.data?.kind !== "marisa-viewer-ready"
      )
        return;
      window.removeEventListener("message", receive);
      node.contentWindow?.postMessage({ kind: "marisa-html", content }, "*");
    };
    window.addEventListener("message", receive);
    node.src = isTauriRuntime() ? convertFileSrc("view", "marisa-preview") : "/__marisa_preview.html";
    return () => window.removeEventListener("message", receive);
  }, [content]);
  return (
    <iframe
      ref={frame}
      title="HTML 交互预览"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 rounded-md border border-[var(--border-card)] bg-white"
    />
  );
}
