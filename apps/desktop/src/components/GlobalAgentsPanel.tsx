import { useEffect, useState, type FormEvent } from "react";
import type { GlobalAgentsFile } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";

export function GlobalAgentsPanel({ active }: { active: boolean }) {
  const [file, setFile] = useState<GlobalAgentsFile | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!active || file || error) return;
    let cancelled = false;
    void invokeCmd("read_global_agents", {}).then(
      (loaded) => {
        if (cancelled) return;
        setDraft(loaded.content);
        setFile(loaded);
      },
      (reason) => {
        if (!cancelled) setError(String(reason));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [active, file, error]);

  const dirty = file !== null && draft !== file.content;
  const loading = !file && !error;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || !dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      await invokeCmd("save_global_agents", {
        content: draft,
        expectedContent: file.content,
      });
      setFile({ ...file, content: draft });
      setSaved(true);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className={active ? "flex min-h-0 flex-1 flex-col" : "hidden"}
      onSubmit={(event) => void save(event)}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-6">
        {file && (
          <label
            htmlFor="global-agents-content"
            title={file.path}
            className="font-mono-code truncate text-[12px] text-[var(--fg-3)]"
          >
            {file.path}
          </label>
        )}
        <textarea
          id="global-agents-content"
          aria-label="全局 AGENTS.md"
          spellCheck={false}
          value={draft}
          disabled={!file}
          readOnly={saving}
          onChange={(event) => {
            setDraft(event.target.value);
            setSaved(false);
          }}
          className="orca-input font-mono-code min-h-0 flex-1 resize-none p-3 text-[13px] leading-relaxed"
        />
      </div>
      <div className="flex items-center justify-end gap-3 border-t border-[var(--border)] px-6 py-3">
        {error && (
          <span role="alert" className="mr-auto wrap-anywhere text-[12px] text-[var(--danger)]">
            {error}
          </span>
        )}
        {error && (
          <button
            type="button"
            className="orca-btn-ghost h-8 shrink-0 px-3 text-[12.5px]"
            onClick={() => {
              setFile(null);
              setError(null);
              setSaved(false);
            }}
          >
            重新加载
          </button>
        )}
        {loading && <span role="status" className="text-[12px] text-[var(--fg-3)]">加载中…</span>}
        {saved && <span role="status" className="text-[12px] text-[var(--success-text)]">已保存</span>}
        <button
          type="submit"
          disabled={!dirty || saving}
          className="orca-btn-primary h-8 shrink-0 px-4 text-[12.5px]"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </form>
  );
}
