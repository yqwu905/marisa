import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { OpenVikingInput, PluginInfo, PluginsOverview } from "@marisa/shared";
import { invokeCmd } from "../lib/tauri";

const field = "orca-input h-8 w-full min-w-0 px-2.5 text-[12.5px]";
const action = "orca-btn-ghost h-8 px-2.5 text-[12px]";

export function PluginsPanel({ revision }: { revision: number }) {
  const [overview, setOverview] = useState<PluginsOverview | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<OpenVikingInput>();
  const [testing, setTesting] = useState(false);
  const [toolCount, setToolCount] = useState<number>();
  const busy = loading || saving || testing;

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

  async function save(request: Promise<PluginsOverview>, onSuccess?: () => void) {
    setSaving(true);
    setError("");
    try {
      setOverview(await request);
      onSuccess?.();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function edit(input?: OpenVikingInput) {
    setError("");
    setToolCount(undefined);
    setDraft(input);
  }

  async function test(input: OpenVikingInput) {
    setTesting(true);
    setError("");
    setToolCount(undefined);
    try {
      setToolCount(await invokeCmd("test_openviking", { input }));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setTesting(false);
    }
  }

  function openVikingForm(settings: NonNullable<PluginInfo["openViking"]>) {
    const input: OpenVikingInput = draft ?? { url: settings.url };
    const clearing = input.apiKey === "";
    const saved = settings.hasApiKey && !clearing && input.url === settings.url;
    return (
      <form className="mt-3 border-t border-[var(--border-card)] pt-3" onSubmit={event => {
        event.preventDefault();
        if (!draft || busy) return;
        void save(invokeCmd("save_openviking", { input }), () => setDraft(undefined));
      }}>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <div className="grid gap-3 sm:grid-cols-[3fr_2fr]">
            <label className="min-w-0 space-y-1 text-[12px] text-[var(--fg-2)]">
              <span className="block">服务地址</span>
              <input className={field + " font-mono-code"} type="url" required spellCheck={false}
                value={input.url} onChange={event => edit({ ...input, url: event.target.value })} />
            </label>
            <div className="min-w-0 space-y-1 text-[12px] text-[var(--fg-2)]">
              <div className="flex justify-between">
                <label htmlFor="openviking-key">API Key</label>
                {settings.hasApiKey && (
                  <button type="button" className="text-[var(--fg-3)] hover:text-[var(--fg)]"
                    onClick={() => edit({ ...input, apiKey: clearing ? undefined : "" })}>
                    {clearing ? "撤销清除" : "清除密钥"}
                  </button>
                )}
              </div>
              <input id="openviking-key" className={field} type="password" autoComplete="new-password"
                placeholder={saved ? "已保存" : clearing ? "保存后清除" : "API Key"}
                value={input.apiKey ?? ""} onChange={event => edit({ ...input, apiKey: event.target.value || undefined })} />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {toolCount !== undefined && (
              <span role="status" className="mr-auto text-[12px] text-[var(--fg-2)]">已连接 · {toolCount} 个工具</span>
            )}
            <button type="button" className={action} onClick={() => void test(input)}>
              {testing ? "测试中…" : "测试连接"}
            </button>
            {draft && <button type="button" className={action} onClick={() => edit()}>取消</button>}
            <button type="submit" disabled={!draft} className="orca-btn-primary h-8 px-3 text-[12px]">保存</button>
          </div>
        </fieldset>
      </form>
    );
  }

  return (
    <section aria-label="插件" className="min-h-0 flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-2xl space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="select-text break-all font-mono-code text-[12px] text-[var(--fg-3)]">{overview?.directory}</h3>
          <button type="button" aria-label="刷新插件" title="刷新插件" disabled={busy}
            className="orca-btn-ghost shrink-0 p-2" onClick={() => { edit(); setRefresh(n => n + 1); }}>
            <RefreshCw size={15} />
          </button>
        </div>
        {error && <p role="alert" className="break-words text-[13px] text-[var(--danger)]">{error}</p>}
        {!overview && loading && <p role="status">加载中…</p>}
        {overview?.plugins.length === 0 && <p className="text-[13px] text-[var(--fg-3)]">暂无插件</p>}
        {overview?.plugins.map(plugin => (
          <div key={plugin.id} className="rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] px-4 py-3">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1 break-words">
                <h4 className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  {plugin.name}
                  {plugin.builtIn && <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--fg-2)]">内置</span>}
                  <span className="text-[var(--fg-3)]">{plugin.version}</span>
                </h4>
                {plugin.description && <p className="text-[12px] text-[var(--fg-2)]">{plugin.description}</p>}
                <p className="font-mono-code text-[12px] text-[var(--fg-3)]">
                  {[
                    ...(!plugin.builtIn ? [plugin.id] : []),
                    ...(plugin.skills ? ["Skills"] : []),
                    ...plugin.serverNames.map(n => "MCP · " + n),
                    ...(plugin.imChannels ?? []).map(n => "IM · " + n),
                  ].join(" / ")}
                </p>
                {plugin.error && <p role="alert" className="text-[12px] text-[var(--danger)]">{plugin.error}</p>}
              </div>
              <label className="flex shrink-0 items-center gap-2 text-[13px]">
                <input type="checkbox" aria-label={"启用 " + plugin.name} checked={plugin.enabled}
                  disabled={busy || (!plugin.enabled && (!!plugin.error || !!(plugin.openViking && draft)))}
                  onChange={() => void save(invokeCmd("set_plugin_enabled", { id: plugin.id, enabled: !plugin.enabled }))} />
                启用
              </label>
            </div>
            {plugin.openViking && openVikingForm(plugin.openViking)}
          </div>
        ))}
      </div>
    </section>
  );
}
