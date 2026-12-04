import { useMemo, useState, type FormEvent } from "react";
import { ChevronRight, Loader2, Plus, Search, Trash2 } from "lucide-react";
import {
  MODEL_THINKING_LEVELS, type BuiltinModelSelection, type CustomModel, type CustomProviderSettings,
  type ModelCatalogItem, type ModelSettings, type ModelThinkingLevel, type RequestHeaderInput, type SaveModelSettingsInput,
} from "@marisa/shared";
import { defaultBuiltinSelection, groupModels, mergeDiscoveredModels, providerName } from "../lib/modelOptions";
import { invokeCmd } from "../lib/tauri";
import { ProviderIcon } from "./ProviderIcon";

const field = "w-full min-w-0 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-indigo-500";
const action = "inline-flex items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50";
const switchClass = "h-4 w-4 shrink-0 cursor-pointer accent-indigo-500";
const pageSize = 40;

type HeaderDraft = RequestHeaderInput & { id: string };
type ProviderDraft = CustomProviderSettings & { apiKey?: string; requestHeaders: HeaderDraft[] };

function requestHeaderInputs(headers: HeaderDraft[]): RequestHeaderInput[] {
  return headers.map(({ name, value }) => ({ name, value }));
}

function normalizedBaseUrl(raw: string) {
  try {
    return new URL(raw.trim()).href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

interface ModelSettingsPanelProps {
  settings: ModelSettings;
  catalog: ModelCatalogItem[];
  onSave: (input: SaveModelSettingsInput) => Promise<ModelSettings>;
  onClose: () => void;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function newModel(): CustomModel {
  return {
    id: "", name: "", enabled: true, contextWindow: 32_768, maxTokens: 4096,
    modalities: ["text"], thinkingLevels: ["off"], defaultThinkingLevel: "off",
  };
}

export function ModelSettingsPanel({ settings, catalog, onSave, onClose }: ModelSettingsPanelProps) {
  const [builtinProviders, setBuiltins] = useState(settings.builtinProviders);
  const [customProviders, setCustom] = useState<ProviderDraft[]>(() => settings.customProviders.map(provider => ({
    ...provider, requestHeaders: provider.requestHeaderNames.map(name => ({ id: `saved:${name}`, name })),
  })));
  const [expanded, setExpanded] = useState<string>();
  const [providerQuery, setProviderQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const builtinGroups = useMemo(() => Array.from(groupModels(catalog))
    .sort(([a, am], [b, bm]) => Number(bm[0].hasAuth) - Number(am[0].hasAuth) || providerName(a).localeCompare(providerName(b))),
  [catalog]);

  const matchesProvider = (id: string, name: string) => {
    const query = providerQuery.trim().toLowerCase();
    return name.toLowerCase().includes(query) || id.toLowerCase().includes(query);
  };
  const visibleCustom = customProviders.filter(provider => provider.id === expanded || matchesProvider(provider.id, provider.name));
  const visibleBuiltin = builtinGroups.filter(([id]) => matchesProvider(id, providerName(id)));

  function addProvider() {
    const id = "marisa-custom-" + crypto.randomUUID();
    setCustom(items => [...items, {
      id, name: "", baseUrl: "", enabled: true, hasApiKey: false, maxTokensField: "max_tokens", models: [],
      requestHeaderNames: [], requestHeaders: [],
    }]);
    setProviderQuery("");
    setExpanded(id);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave({
        builtinProviders,
        customProviders: customProviders.map(({ hasApiKey, requestHeaderNames, requestHeaders, ...provider }) => ({
          ...provider, requestHeaders: requestHeaderInputs(requestHeaders),
        })),
      });
      onClose();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={event => void save(event)} className="flex min-h-0 flex-1 flex-col text-[12px]">
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative max-w-xs flex-1">
            <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
            <input aria-label="搜索 Provider" placeholder="搜索 Provider" value={providerQuery}
              onChange={event => setProviderQuery(event.target.value)} className={field + " pl-8"} />
          </div>
          <button type="button" onClick={addProvider} className={action}>
            <Plus className="h-3.5 w-3.5" /> 添加自定义 Provider
          </button>
        </div>
        <p className="text-zinc-400">模型选择器只显示已开启的 Provider 中勾选的模型。</p>
        {visibleCustom.map(provider => (
          <ProviderRow key={provider.id} id={provider.id} name={provider.name || "新建 Provider"}
            detail={`已选 ${provider.models.filter(model => model.enabled).length} / ${provider.models.length}`}
            enabled={provider.enabled} open={expanded === provider.id}
            onExpand={() => setExpanded(expanded === provider.id ? undefined : provider.id)}
            onToggle={enabled => setCustom(items => items.map(item => item.id === provider.id ? { ...item, enabled } : item))}
          >
            <CustomProviderEditor provider={provider}
              originalBase={settings.customProviders.find(item => item.id === provider.id)?.baseUrl}
              onChange={patch => setCustom(items => items.map(item => item.id === provider.id ? { ...item, ...patch } : item))}
              onRemove={() => setCustom(items => items.filter(item => item.id !== provider.id))}
            />
          </ProviderRow>
        ))}
        {visibleBuiltin.map(([id, models]) => {
          const selection = Object.hasOwn(builtinProviders, id) ? builtinProviders[id] : defaultBuiltinSelection(models);
          const selected = new Set(selection.modelIds);
          const update = (next: BuiltinModelSelection) => setBuiltins(items => ({ ...items, [id]: next }));
          return (
            <ProviderRow key={id} id={id} name={providerName(id)}
              detail={`已选 ${models.filter(model => selected.has(model.id)).length} / ${models.length} · ${models[0].hasAuth ? "Pi 已认证" : "Pi 未认证"}`}
              enabled={selection.enabled} open={expanded === id}
              onExpand={() => setExpanded(expanded === id ? undefined : id)}
              onToggle={enabled => {
                update({ ...selection, enabled });
                if (enabled && !selected.size) setExpanded(id);
              }}
            >
              <BuiltinModels models={models} selected={selected}
                onChange={modelIds => update({ ...selection, modelIds })} />
            </ProviderRow>
          );
        })}
        {!visibleBuiltin.length && !visibleCustom.length && (
          <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-zinc-400">
            {providerQuery ? "没有符合搜索条件的 Provider。" : "暂无 Provider，可添加 OpenAI 兼容 API。"}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3">
        {error && <p role="alert" className="mr-auto min-w-0 flex-1 text-rose-300">{error}</p>}
        <button type="button" disabled={saving} onClick={onClose} className={action}>取消</button>
        <button type="submit" disabled={saving}
          className="rounded-md bg-indigo-600 px-4 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">
          {saving ? "正在保存…" : "保存模型设置"}
        </button>
      </div>
    </form>
  );
}

function ProviderRow({ id, name, detail, enabled, open, onExpand, onToggle, children }: {
  id: string; name: string; detail: string; enabled: boolean; open: boolean;
  onExpand: () => void; onToggle: (enabled: boolean) => void; children: React.ReactNode;
}) {
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/55">
      <div className="flex items-center gap-3 pr-3">
        <button type="button" aria-expanded={open} onClick={onExpand}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-3 text-left hover:bg-zinc-800/60">
          <ChevronRight aria-hidden className={`h-3.5 w-3.5 shrink-0 text-zinc-500 ${open ? "rotate-90" : ""}`} />
          <ProviderIcon provider={id} />
          <span className="min-w-0 flex-1 truncate font-medium text-zinc-100">{name}</span>
          <span className="shrink-0 text-[11px] text-zinc-400">{detail}</span>
        </button>
        <input type="checkbox" role="switch" aria-label={`启用 ${name}`} checked={enabled}
          onChange={event => onToggle(event.target.checked)} className={switchClass} />
      </div>
      {open && <div className="space-y-3 border-t border-zinc-800 p-3">{children}</div>}
    </section>
  );
}

function BuiltinModels({ models, selected, onChange }: {
  models: ModelCatalogItem[];
  selected: Set<string>;
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const unique = query.trim().toLowerCase();
  const displayed = models.filter(model => `${model.name} ${model.id}`.toLowerCase().includes(unique));

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="搜索模型" placeholder="搜索模型" value={query}
          onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} className={field + " flex-1"} />
        <button type="button" className={action} onClick={() => onChange([...new Set([...selected, ...displayed.map(model => model.id)])])}>
          {unique ? "勾选搜索结果" : "全选"}
        </button>
        <button type="button" className={action} onClick={() => onChange([])}>清除选择</button>
      </div>
      <div className="divide-y divide-zinc-800/70">
        {displayed.slice(0, limit).map(model => (
          <label key={model.id} className="flex cursor-pointer items-center gap-2 py-2 text-zinc-200">
            <input type="checkbox" checked={selected.has(model.id)} className={switchClass}
              onChange={event => onChange(event.target.checked ? [...selected, model.id] : [...selected].filter(id => id !== model.id))} />
            <span className="min-w-0 flex-1 truncate">{model.name}</span>
            {model.name !== model.id && <span className="max-w-[45%] truncate text-[11px] text-zinc-400" title={model.id}>{model.id}</span>}
          </label>
        ))}
      </div>
      {!displayed.length && <p className="text-zinc-400">没有符合搜索条件的模型。</p>}
      {displayed.length > limit && <button type="button" className={action} onClick={() => setLimit(limit + pageSize)}>显示更多模型</button>}
    </>
  );
}

function CustomProviderEditor({ provider, originalBase, onChange, onRemove }: {
  provider: ProviderDraft;
  originalBase?: string;
  onChange: (patch: Partial<ProviderDraft>) => void;
  onRemove: () => void;
}) {
  const [detecting, setDetecting] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [editing, setEditing] = useState<number>();
  const sameBase = originalBase !== undefined && originalBase === normalizedBaseUrl(provider.baseUrl);
  const hasSavedKey = provider.hasApiKey && provider.apiKey !== "" && sameBase;
  const search = query.trim().toLowerCase();
  const models = provider.models.map((model, index) => ({ model, index }))
    .filter(({ model, index }) => index === editing || `${model.name} ${model.id}`.toLowerCase().includes(search));

  function updateHeader(id: string, patch: Partial<RequestHeaderInput>) {
    onChange({ requestHeaders: provider.requestHeaders.map(header => header.id === id ? { ...header, ...patch } : header) });
    setMessage(undefined);
  }

  async function discover() {
    setDetecting(true);
    setMessage(undefined);
    try {
      const results = await invokeCmd("discover_provider_models", { input: {
        id: provider.id, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
        requestHeaders: requestHeaderInputs(provider.requestHeaders),
      } });
      const merged = mergeDiscoveredModels(provider.models, results);
      onChange({ models: merged });
      setLimit(pageSize);
      setQuery("");
      setMessage({ text: `探测到 ${results.length} 个模型，新增 ${merged.length - provider.models.length} 个。` });
    } catch (error) {
      setMessage({ text: errorMessage(error), error: true });
    } finally {
      setDetecting(false);
    }
  }

  return (
    <>
      <fieldset disabled={detecting} className="space-y-3 disabled:opacity-70">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-zinc-300">
            <span>Provider 名称</span>
            <input className={field} value={provider.name} placeholder="例如公司模型网关"
              onChange={event => onChange({ name: event.target.value })} />
          </label>
          <label className="space-y-1 text-zinc-300">
            <span>API Base URL</span>
            <input type="url" className={field} value={provider.baseUrl} placeholder="https://example.com/v1"
              onChange={event => { onChange({ baseUrl: event.target.value }); setMessage(undefined); }} />
          </label>
          <label className="space-y-1 text-zinc-300">
            <span>API Key（可选）</span>
            <input type="password" autoComplete="new-password" className={field}
              value={provider.apiKey ?? ""} placeholder={hasSavedKey ? "已保存，留空保留" : "输入 API Key"}
              onChange={event => onChange({ apiKey: event.target.value || undefined })} />
          </label>
          <label className="space-y-1 text-zinc-300">
            <span>最大输出长度参数</span>
            <select className={field} value={provider.maxTokensField}
              onChange={event => onChange({ maxTokensField: event.target.value as ProviderDraft["maxTokensField"] })}>
              <option value="max_tokens">max_tokens</option>
              <option value="max_completion_tokens">max_completion_tokens</option>
            </select>
          </label>
        </div>
        {provider.hasApiKey && !hasSavedKey && provider.apiKey === undefined && (
          <p className="text-amber-300">更换 API 地址后，请重新填写该地址的 API Key。</p>
        )}
        {provider.apiKey === "" && <p className="text-zinc-300">保存后会清除 API Key。</p>}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-300">额外请求 Header</span>
            <button type="button" className={action} onClick={() => {
              onChange({ requestHeaders: [...provider.requestHeaders, { id: crypto.randomUUID(), name: "" }] });
              setMessage(undefined);
            }}><Plus className="h-3.5 w-3.5" /> 添加 Header</button>
          </div>
          {provider.requestHeaders.map((header, index) => {
            const saved = provider.requestHeaderNames.includes(header.name.trim().toLowerCase());
            const canReuse = saved && sameBase;
            return (
              <div key={header.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
                <input aria-label={`Header ${index + 1} 名称`} className={field} value={header.name}
                  placeholder="X-Codehub-Token" autoCapitalize="none" spellCheck={false}
                  onChange={event => updateHeader(header.id, { name: event.target.value })} />
                <input aria-label={`Header ${index + 1} 值`} type="password" autoComplete="new-password"
                  className={field} value={header.value ?? ""}
                  placeholder={header.value === undefined && canReuse ? "已保存，留空保留" : "输入 Header 值"}
                  onChange={event => updateHeader(header.id, { value: canReuse ? event.target.value || undefined : event.target.value })} />
                <button type="button" className={action} title="移除 Header" aria-label={`移除 Header ${index + 1}`}
                  onClick={() => {
                    onChange({ requestHeaders: provider.requestHeaders.filter(item => item.id !== header.id) });
                    setMessage(undefined);
                  }}><Trash2 className="h-3.5 w-3.5" /></button>
              </div>
            );
          })}
          {!sameBase && provider.requestHeaders.some(header =>
            header.value === undefined && provider.requestHeaderNames.includes(header.name.trim().toLowerCase())) && (
            <p className="text-amber-300">更换 API 地址后，请重新输入或移除已保存的 Header。</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={action} disabled={!provider.baseUrl.trim()} onClick={() => void discover()}>
            {detecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
            {detecting ? "正在探测…" : "自动探测模型"}
          </button>
          <button type="button" className={action} onClick={() => {
            onChange({ models: [newModel(), ...provider.models] }); setEditing(0); setQuery("");
          }}><Plus className="h-3.5 w-3.5" /> 手动添加模型</button>
          {hasSavedKey && (
            <button type="button" className={action} onClick={() => onChange({ apiKey: "" })}>清除 API Key</button>
          )}
        </div>
      </fieldset>
      {message && <p role={message.error ? "alert" : "status"} className={message.error ? "text-rose-300" : "text-emerald-300"}>{message.text}</p>}
      {provider.models.length > 0 && (
        <fieldset disabled={detecting} className="space-y-2">
          {provider.models.length > 8 && (
            <input aria-label="搜索自定义模型" placeholder="搜索模型" className={field} value={query}
              onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
          )}
          {models.slice(0, limit).map(({ model, index }) => (
            <div key={index} className="rounded-md border border-zinc-800">
              <div className="flex min-w-0 items-center gap-2 px-2">
                <input type="checkbox" aria-label={`启用模型 ${model.name || model.id || "新模型"}`}
                  checked={model.enabled} className={switchClass}
                  onChange={event => onChange({ models: provider.models.map((item, i) => i === index ? { ...item, enabled: event.target.checked } : item) })} />
                <button type="button" aria-expanded={editing === index}
                  onClick={() => setEditing(editing === index ? undefined : index)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left text-zinc-100 hover:text-indigo-300">
                  <span className="min-w-0 flex-1 truncate">{model.name || model.id || "新模型"}</span>
                  <span className="shrink-0 text-[11px] text-zinc-400">{model.contextWindow.toLocaleString()} / {model.maxTokens.toLocaleString()} tokens</span>
                  <ChevronRight aria-hidden className={`h-3.5 w-3.5 shrink-0 ${editing === index ? "rotate-90" : ""}`} />
                </button>
              </div>
              {editing === index && (
                <CustomModelEditor model={model}
                  onChange={patch => onChange({ models: provider.models.map((item, i) => i === index ? { ...item, ...patch } : item) })}
                  onRemove={() => { onChange({ models: provider.models.filter((_, i) => i !== index) }); setEditing(undefined); }} />
              )}
            </div>
          ))}
          {!models.length && <p className="text-zinc-400">没有符合搜索条件的模型。</p>}
          {models.length > limit && <button type="button" className={action} onClick={() => setLimit(limit + pageSize)}>显示更多模型</button>}
        </fieldset>
      )}
      <button type="button" disabled={detecting} onClick={onRemove}
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-rose-300 hover:bg-rose-500/15 disabled:opacity-50">
        <Trash2 className="h-3.5 w-3.5" /> 删除 Provider
      </button>
    </>
  );
}

function CustomModelEditor({ model, onChange, onRemove }: {
  model: CustomModel;
  onChange: (patch: Partial<CustomModel>) => void;
  onRemove: () => void;
}) {
  return (
    <div className="space-y-3 border-t border-zinc-800 p-3 text-zinc-300">
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1"><span>模型 ID</span>
          <input className={field} value={model.id} placeholder="model-id"
            onChange={event => onChange({ id: event.target.value })} />
        </label>
        <label className="space-y-1"><span>显示名称（可选）</span>
          <input className={field} value={model.name} onChange={event => onChange({ name: event.target.value })} />
        </label>
        <label className="space-y-1"><span>上下文长度（tokens）</span>
          <input type="number" min={1} className={field} value={model.contextWindow || ""}
            onChange={event => onChange({ contextWindow: Number(event.target.value) })} />
        </label>
        <label className="space-y-1"><span>最大输出长度（tokens）</span>
          <input type="number" min={1} className={field} value={model.maxTokens || ""}
            onChange={event => onChange({ maxTokens: Number(event.target.value) })} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span>输入模态</span>
        <span className="rounded bg-zinc-800 px-2 py-1">文本</span>
        <label className="flex cursor-pointer items-center gap-1">
          <input type="checkbox" className={switchClass} checked={model.modalities.includes("image")}
            onChange={event => onChange({ modalities: event.target.checked ? ["text", "image"] : ["text"] })} /> 图片
        </label>
      </div>
      <fieldset className="space-y-1.5">
        <legend>支持的思考等级</legend>
        <div className="flex flex-wrap gap-2">
          {MODEL_THINKING_LEVELS.filter(level => level !== "off").map(level => (
            <label key={level} className="flex cursor-pointer items-center gap-1">
              <input type="checkbox" className={switchClass} checked={model.thinkingLevels.includes(level)}
                onChange={event => {
                  const thinkingLevels = event.target.checked
                    ? [...model.thinkingLevels, level] : model.thinkingLevels.filter(value => value !== level);
                  onChange({ thinkingLevels, defaultThinkingLevel: thinkingLevels.includes(model.defaultThinkingLevel) ? model.defaultThinkingLevel : "off" });
                }} /> {level}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <label className="space-y-1">
          <span>默认思考等级</span>
          <select className={field} value={model.defaultThinkingLevel}
            onChange={event => onChange({ defaultThinkingLevel: event.target.value as ModelThinkingLevel })}>
            {MODEL_THINKING_LEVELS.filter(level => model.thinkingLevels.includes(level)).map(level => (
              <option key={level} value={level}>{level}</option>
            ))}
          </select>
        </label>
        <button type="button" onClick={onRemove} className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-rose-300 hover:bg-rose-500/15">
          <Trash2 className="h-3.5 w-3.5" /> 删除模型
        </button>
      </div>
    </div>
  );
}
