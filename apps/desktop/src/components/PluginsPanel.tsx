import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { PluginInfo, PluginsOverview } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";

export function PluginsPanel({ revision }: { revision: number }) {
  const [overview, setOverview] = useState<PluginsOverview | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void invokeCmd("get_plugins", {}).then(
      result => { if (active) setOverview(result); },
      reason => { if (active) setError(String(reason)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [refresh, revision]);

  async function toggle(plugin: PluginInfo) {
    setSaving(true);
    setError("");
    try {
      const result = await invokeCmd("set_plugin_enabled", { id: plugin.id, enabled: !plugin.enabled });
      setOverview(result);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="min-h-0 flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-2xl space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="select-text break-all font-mono-code text-[12px] text-[var(--fg-3)]">{overview?.directory}</h3>
          <button type="button" aria-label="刷新插件" title="刷新插件" disabled={loading || saving}
            className="orca-btn-ghost shrink-0 p-2" onClick={() => setRefresh(n => n + 1)}>
            <RefreshCw size={15} />
          </button>
        </div>
        {error && <p role="alert" className="break-words text-[13px] text-[var(--danger)]">{error}</p>}
        {!overview && loading && <p role="status">加载中…</p>}
        {overview?.plugins.length === 0 && <p className="text-[13px] text-[var(--fg-3)]">暂无插件</p>}
        {overview?.plugins.map(plugin => (
          <div key={plugin.id} className="flex items-start justify-between gap-4 rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] px-4 py-3">
            <div className="min-w-0 space-y-1 break-words">
              <h4 className="text-[13px] font-medium">{plugin.name} <span className="text-[var(--fg-3)]">{plugin.version}</span></h4>
              {plugin.description && <p className="text-[12px] text-[var(--fg-2)]">{plugin.description}</p>}
              <p className="font-mono-code text-[12px] text-[var(--fg-3)]">
                {[plugin.id, ...(plugin.skills ? ["Skills"] : []), ...plugin.serverNames.map(n => "MCP · " + n),...(plugin.imChannels??[]).map(n=>"IM · "+n)].join(" / ")}
              </p>
              {plugin.error && <p role="alert" className="text-[12px] text-[var(--danger)]">{plugin.error}</p>}
            </div>
            <label className="flex shrink-0 items-center gap-2 text-[13px]">
              <input type="checkbox" aria-label={"启用 " + plugin.name} checked={plugin.enabled}
                disabled={saving || loading || (!!plugin.error && !plugin.enabled)} onChange={() => void toggle(plugin)} />
              启用
            </label>
          </div>
        ))}
      </div>
    </section>
  );
}
