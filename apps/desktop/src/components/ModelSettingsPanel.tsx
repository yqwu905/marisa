import { useMemo, useState, type FormEvent } from "react";
import { ChevronRight, Loader2, Plus, Search, Trash2 } from "lucide-react";
import {
  MODEL_THINKING_LEVELS,
  type BuiltinModelSelection,
  type CustomModel,
  type CustomProviderSettings,
  type ModelCatalogItem,
  type ModelProxySettings,
  type ModelSettings,
  type RequestHeaderInput,
  type SaveModelSettingsInput,
  type SubscriptionCli,
} from "@marisa/shared";
import {
  defaultBuiltinSelection,
  groupModels,
  mergeDiscoveredModels,
  providerName,
} from "../lib/modelOptions";
import { effortLabel } from "../lib/picker";
import { invokeCmd } from "../lib/tauri";
import { randomId } from "../lib/browserCompat";
import { OptionPicker } from "./OptionPicker";
import { ProviderIcon } from "./ProviderIcon";
import { CodexSignIn, SubscriptionTerminal } from "./SubscriptionSignIn";
import { copyMenuItem, offerContextMenu } from "../lib/contextMenu";

const field = "orca-input h-8 w-full min-w-0 px-2.5 text-[12.5px]";
const selectField = "orca-input h-8 w-full min-w-0 pl-2.5 pr-7 text-[12.5px]";
const action = "orca-btn-ghost h-8 px-2.5 text-[12px]";
const checkClass = "h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--primary)]";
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
  onRefreshModels: () => Promise<void>;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function newModel(): CustomModel {
  return {
    id: "",
    name: "",
    enabled: true,
    contextWindow: 32_768,
    maxTokens: 4096,
    modalities: ["text"],
    thinkingLevels: ["off"],
    defaultThinkingLevel: "off",
  };
}

function toProviderDrafts(providers: CustomProviderSettings[]): ProviderDraft[] {
  return providers.map((provider) => ({
    ...provider,
    requestHeaders: provider.requestHeaderNames.map((name) => ({
      id: `saved:${name}`,
      name,
    })),
  }));
}

export function ModelSettingsPanel({
  settings,
  catalog,
  onSave,
  onRefreshModels,
}: ModelSettingsPanelProps) {
  const [proxy, setProxy] = useState(settings.proxy);
  const [builtinProviders, setBuiltins] = useState(settings.builtinProviders);
  const [customProviders, setCustom] = useState<ProviderDraft[]>(() =>
    toProviderDrafts(settings.customProviders)
  );
  const [expanded, setExpanded] = useState<string>();
  const [providerQuery, setProviderQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState("");
  const [subscription, setSubscription] = useState<"codex" | SubscriptionCli>();

  const builtinGroups = useMemo(
    () =>
      Array.from(groupModels(catalog)).sort(
        ([a, am], [b, bm]) =>
          Number(bm[0].hasAuth) - Number(am[0].hasAuth) ||
          providerName(a).localeCompare(providerName(b))
      ),
    [catalog]
  );

  const matchesProvider = (id: string, name: string) => {
    const query = providerQuery.trim().toLowerCase();
    return name.toLowerCase().includes(query) || id.toLowerCase().includes(query);
  };
  const visibleCustom = customProviders.filter(
    (provider) =>
      provider.id === expanded || matchesProvider(provider.id, provider.name)
  );
  const visibleBuiltin = builtinGroups.filter(([id]) =>
    matchesProvider(id, providerName(id))
  );

  function addProvider() {
    const id = "marisa-custom-" + randomId();
    setCustom((items) => [
      ...items,
      {
        id,
        name: "",
        baseUrl: "",
        enabled: true,
        hasApiKey: false,
        maxTokensField: "max_tokens",
        models: [],
        requestHeaderNames: [],
        requestHeaders: [],
      },
    ]);
    setProviderQuery("");
    setExpanded(id);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setSavedNotice(false);
    setError("");
    try {
      const saved = await onSave({
        proxy,
        builtinProviders,
        customProviders: customProviders.map(
          ({ hasApiKey, requestHeaderNames, requestHeaders, ...provider }) => ({
            ...provider,
            requestHeaders: requestHeaderInputs(requestHeaders),
          })
        ),
      });
      setProxy(saved.proxy);
      setBuiltins(saved.builtinProviders);
      setCustom(toProviderDrafts(saved.customProviders));
      setSavedNotice(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void save(event)}
      className="flex min-h-0 flex-1 flex-col text-[12.5px]"
    >
      <div className="flex-1 space-y-3 overflow-y-auto p-5">
        <section className="space-y-2 rounded-md border border-[var(--border)] p-3">
          <label className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">模型代理</span>
            <select
              className={selectField + " max-w-52"}
              disabled={saving}
              value={proxy.mode ?? ""}
              onChange={(event) => {
                const mode = (event.currentTarget.value || null) as ModelProxySettings["mode"];
                setProxy((draft) => ({ ...draft, mode }));
                setSavedNotice(false);
              }}
            >
              <option value="">继承默认配置</option>
              <option value="direct">直连</option>
              <option value="system">系统代理</option>
              <option value="custom">自定义代理</option>
            </select>
          </label>
          {proxy.mode === "custom" && (
            <label className="flex flex-wrap items-center justify-between gap-2">
              <span>代理 URL</span>
              <input
                className={field + " max-w-52"}
                disabled={saving}
                value={proxy.url ?? ""}
                placeholder="http://127.0.0.1:7890"
                onChange={(event) => {
                  setProxy({ ...proxy, url: event.currentTarget.value });
                  setSavedNotice(false);
                }}
              />
            </label>
          )}
        </section>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative max-w-xs flex-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--fg-3)]"
            />
            <input
              aria-label="搜索 Provider"
              placeholder="搜索 Provider"
              value={providerQuery}
              onChange={(event) => setProviderQuery(event.target.value)}
              className={field + " pl-8"}
            />
          </div>
          <button type="button" onClick={addProvider} className="orca-btn-primary h-8 px-3 text-[12px]">
            <Plus className="h-3.5 w-3.5" />
            自定义 Provider
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          <button type="button" className={action} onClick={() => setSubscription("codex")}>
            ChatGPT 订阅登录
          </button>
          <button type="button" className={action} onClick={() => setSubscription("claude")}>
            Claude 订阅登录
          </button>
          <button type="button" className={action} onClick={() => setSubscription("gemini")}>
            Gemini 订阅登录
          </button>
        </div>
        {subscription === "codex" && (
          <CodexSignIn onComplete={onRefreshModels} onClose={() => setSubscription(undefined)} />
        )}
        <div className="space-y-2">
          {visibleCustom.map((provider) => (
            <ProviderRow
              key={provider.id}
              id={provider.id}
              name={provider.name || "新建 Provider"}
              detail={`${provider.models.filter((model) => model.enabled).length} / ${provider.models.length}`}
              enabled={provider.enabled}
              open={expanded === provider.id}
              onExpand={() =>
                setExpanded(expanded === provider.id ? undefined : provider.id)
              }
              onToggle={(enabled) =>
                setCustom((items) =>
                  items.map((item) =>
                    item.id === provider.id ? { ...item, enabled } : item
                  )
                )
              }
            >
              <CustomProviderEditor
                provider={provider}
                proxy={proxy}
                originalBase={
                  settings.customProviders.find((item) => item.id === provider.id)
                    ?.baseUrl
                }
                onChange={(patch) =>
                  setCustom((items) =>
                    items.map((item) =>
                      item.id === provider.id ? { ...item, ...patch } : item
                    )
                  )
                }
                onRemove={() =>
                  setCustom((items) => items.filter((item) => item.id !== provider.id))
                }
              />
            </ProviderRow>
          ))}

          {visibleBuiltin.map(([id, models]) => {
            const selection = Object.hasOwn(builtinProviders, id)
              ? builtinProviders[id]
              : defaultBuiltinSelection(models);
            const selected = new Set(selection.modelIds);
            const update = (next: BuiltinModelSelection) =>
              setBuiltins((items) => ({ ...items, [id]: next }));
            return (
              <ProviderRow
                key={id}
                id={id}
                name={providerName(id)}
                detail={`${models.filter((model) => selected.has(model.id)).length} / ${models.length} · ${models[0].hasAuth ? "已认证" : "未认证"}`}
                enabled={selection.enabled}
                open={expanded === id}
                onExpand={() => setExpanded(expanded === id ? undefined : id)}
                onToggle={(enabled) => {
                  update({ ...selection, enabled });
                  if (enabled && !selected.size) setExpanded(id);
                }}
              >
                <BuiltinModels
                  models={models}
                  selected={selected}
                  onChange={(modelIds) => update({ ...selection, modelIds })}
                />
              </ProviderRow>
            );
          })}
        </div>

        {!visibleBuiltin.length && !visibleCustom.length && (
          <div className="rounded-[9px] border border-dashed border-[var(--border-strong)] p-5 text-center text-[var(--fg-3)]">
            无匹配 Provider
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--border)] px-5 py-3">
        {error && (
          <p role="alert" className="mr-auto min-w-0 flex-1 text-[12px] text-[var(--danger)]">
            {error}
          </p>
        )}
        {!error && savedNotice && (
          <span className="mr-auto text-[12px] text-[var(--success-text)]">已保存</span>
        )}
        <button
          type="submit"
          disabled={saving}
          className="orca-btn-primary h-8 px-4 text-[12.5px]"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
      {subscription && subscription !== "codex" && (
        <SubscriptionTerminal provider={subscription} onClose={() => setSubscription(undefined)} />
      )}
    </form>
  );
}

function ProviderRow({
  id,
  name,
  detail,
  enabled,
  open,
  onExpand,
  onToggle,
  children,
}: {
  id: string;
  name: string;
  detail: string;
  enabled: boolean;
  open: boolean;
  onExpand: () => void;
  onToggle: (enabled: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[10px] border border-[var(--border-card)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
      <div className="flex items-center gap-3 pr-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={onExpand}
          onContextMenu={(event) => offerContextMenu(event, [
            { label: open ? "折叠供应商" : "展开供应商", run: onExpand },
            { label: enabled ? "停用供应商" : "启用供应商", run: () => onToggle(!enabled) },
            copyMenuItem("复制供应商名称", name),
          ])}
          className="flex min-w-0 flex-1 items-center gap-2.5 p-3 text-left transition hover:bg-[var(--surface-hover)]"
        >
          <ChevronRight
            aria-hidden
            className={`h-3.5 w-3.5 shrink-0 text-[var(--fg-3)] transition ${
              open ? "rotate-90" : ""
            }`}
          />
          <ProviderIcon provider={id} />
          <span className="min-w-0 flex-1 truncate font-medium text-[var(--fg)]">
            {name}
          </span>
          <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
            {detail}
          </span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={name}
          onClick={() => onToggle(!enabled)}
          className="orca-switch"
        />
      </div>
      {open && (
        <div className="space-y-3 border-t border-[var(--border)] p-3">
          {children}
        </div>
      )}
    </section>
  );
}

function BuiltinModels({
  models,
  selected,
  onChange,
}: {
  models: ModelCatalogItem[];
  selected: Set<string>;
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const unique = query.trim().toLowerCase();
  const displayed = models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(unique)
  );

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="搜索模型"
          placeholder="搜索模型"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(pageSize);
          }}
          className={field + " flex-1"}
        />
        <button
          type="button"
          className={action}
          onClick={() =>
            onChange([...new Set([...selected, ...displayed.map((model) => model.id)])])
          }
        >
          {unique ? "全选结果" : "全选"}
        </button>
        <button type="button" className={action} onClick={() => onChange([])}>
          清空
        </button>
      </div>
      <div className="divide-y divide-[var(--border)]">
        {displayed.slice(0, limit).map((model) => (
          <label
            key={model.id}
            className="flex cursor-pointer items-center gap-2.5 py-2 text-[var(--fg-2)] transition hover:text-[var(--fg)]"
          >
            <input
              type="checkbox"
              checked={selected.has(model.id)}
              className={checkClass}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, model.id]
                    : [...selected].filter((id) => id !== model.id)
                )
              }
            />
            <span className="min-w-0 flex-1 truncate">{model.name}</span>
            {model.name !== model.id && (
              <span
                className="font-mono-code max-w-[45%] truncate text-[11px] text-[var(--fg-3)]"
                title={model.id}
              >
                {model.id}
              </span>
            )}
          </label>
        ))}
      </div>
      {!displayed.length && <p className="text-[var(--fg-3)]">无匹配模型</p>}
      {displayed.length > limit && (
        <button
          type="button"
          className={action}
          onClick={() => setLimit(limit + pageSize)}
        >
          更多
        </button>
      )}
    </>
  );
}

function CustomProviderEditor({
  provider,
  proxy,
  originalBase,
  onChange,
  onRemove,
}: {
  provider: ProviderDraft;
  proxy: ModelProxySettings;
  originalBase?: string;
  onChange: (patch: Partial<ProviderDraft>) => void;
  onRemove: () => void;
}) {
  const [detecting, setDetecting] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [editing, setEditing] = useState<number>();
  const sameBase =
    originalBase !== undefined && originalBase === normalizedBaseUrl(provider.baseUrl);
  const hasSavedKey = provider.hasApiKey && provider.apiKey !== "" && sameBase;
  const search = query.trim().toLowerCase();
  const models = provider.models
    .map((model, index) => ({ model, index }))
    .filter(
      ({ model, index }) =>
        index === editing ||
        `${model.name} ${model.id}`.toLowerCase().includes(search)
    );

  function updateHeader(id: string, patch: Partial<RequestHeaderInput>) {
    onChange({ requestHeaders: provider.requestHeaders.map(header => header.id === id ? { ...header, ...patch } : header) });
    setMessage(undefined);
  }

  async function discover() {
    setDetecting(true);
    setMessage(undefined);
    try {
      const results = await invokeCmd("discover_provider_models", {
        input: {
          id: provider.id,
          proxy,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          requestHeaders: requestHeaderInputs(provider.requestHeaders),
        },
      });
      const merged = mergeDiscoveredModels(provider.models, results);
      onChange({ models: merged });
      setLimit(pageSize);
      setQuery("");
      setMessage({
        text: `已发现 ${results.length}，新增 ${merged.length - provider.models.length}`,
      });
    } catch (err) {
      setMessage({ text: errorMessage(err), error: true });
    } finally {
      setDetecting(false);
    }
  }

  return (
    <>
      <fieldset disabled={detecting} className="space-y-3 disabled:opacity-70">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="space-y-1 text-[var(--fg-2)]">
            <span className="text-[11.5px] text-[var(--fg-3)]">名称</span>
            <input
              className={field}
              value={provider.name}
              placeholder="Provider"
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </label>
          <label className="space-y-1 text-[var(--fg-2)]">
            <span className="text-[11.5px] text-[var(--fg-3)]">Base URL</span>
            <input
              type="url"
              className={field + " font-mono-code"}
              value={provider.baseUrl}
              placeholder="https://api.example.com/v1"
              onChange={(event) => {
                onChange({ baseUrl: event.target.value });
                setMessage(undefined);
              }}
            />
          </label>
          <label className="space-y-1 text-[var(--fg-2)]">
            <span className="text-[11.5px] text-[var(--fg-3)]">API Key</span>
            <input
              type="password"
              autoComplete="new-password"
              className={field}
              value={provider.apiKey ?? ""}
              placeholder={hasSavedKey ? "已保存" : "API Key"}
              onChange={(event) =>
                onChange({ apiKey: event.target.value || undefined })
              }
            />
          </label>
          <label className="space-y-1 text-[var(--fg-2)]">
            <span className="text-[11.5px] text-[var(--fg-3)]">最大输出参数</span>
            <select
              className={selectField + " font-mono-code"}
              value={provider.maxTokensField}
              onChange={(event) =>
                onChange({
                  maxTokensField: event.target.value as ProviderDraft["maxTokensField"],
                })
              }
            >
              <option value="max_tokens">max_tokens</option>
              <option value="max_completion_tokens">max_completion_tokens</option>
            </select>
          </label>
        </div>
        {provider.hasApiKey && !hasSavedKey && provider.apiKey === undefined && (
          <p className="text-[12px] text-[var(--warning-text)]">
            Base URL 已变更，请重填 API Key
          </p>
        )}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11.5px] text-[var(--fg-3)]">请求 Header</span>
            <button
              type="button"
              className={action}
              onClick={() => {
                onChange({
                  requestHeaders: [
                    ...provider.requestHeaders,
                    { id: randomId(), name: "" },
                  ],
                });
                setMessage(undefined);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              添加 Header
            </button>
          </div>
          {provider.requestHeaders.map((header, index) => {
            const saved = provider.requestHeaderNames.includes(
              header.name.trim().toLowerCase()
            );
            const canReuse = saved && sameBase;
            return (
              <div
                key={header.id}
                className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2"
              >
                <input
                  aria-label={`Header ${index + 1} 名称`}
                  className={field + " font-mono-code"}
                  value={header.name}
                  placeholder="X-Header-Name"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(event) =>
                    updateHeader(header.id, { name: event.target.value })
                  }
                />
                <input
                  aria-label={`Header ${index + 1} 值`}
                  type="password"
                  autoComplete="new-password"
                  className={field}
                  value={header.value ?? ""}
                  placeholder={header.value === undefined && canReuse ? "已保存" : "Header 值"}
                  onChange={(event) =>
                    updateHeader(header.id, {
                      value: canReuse
                        ? event.target.value || undefined
                        : event.target.value,
                    })
                  }
                />
                <button
                  type="button"
                  className={action}
                  title="移除 Header"
                  aria-label={`移除 Header ${index + 1}`}
                  onClick={() => {
                    onChange({
                      requestHeaders: provider.requestHeaders.filter(
                        (item) => item.id !== header.id
                      ),
                    });
                    setMessage(undefined);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          {!sameBase &&
            provider.requestHeaders.some(
              (header) =>
                header.value === undefined &&
                provider.requestHeaderNames.includes(header.name.trim().toLowerCase())
            ) && (
              <p className="text-[12px] text-[var(--warning-text)]">
                Base URL 已变更，请重填或移除已保存 Header
              </p>
            )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={action}
            disabled={!provider.baseUrl.trim()}
            onClick={() => void discover()}
          >
            {detecting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {detecting ? "探测中…" : "探测模型"}
          </button>
          <button
            type="button"
            className={action}
            onClick={() => {
              onChange({ models: [newModel(), ...provider.models] });
              setEditing(0);
              setQuery("");
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            添加模型
          </button>
          {hasSavedKey && (
            <button
              type="button"
              className={action}
              onClick={() => onChange({ apiKey: "" })}
            >
              清除 Key
            </button>
          )}
        </div>
      </fieldset>

      {message && (
        <p
          role={message.error ? "alert" : "status"}
          className={message.error ? "text-[var(--danger)]" : "text-[var(--success-text)]"}
        >
          {message.text}
        </p>
      )}

      {provider.models.length > 0 && (
        <fieldset disabled={detecting} className="space-y-2">
          {provider.models.length > 8 && (
            <input
              aria-label="搜索模型"
              placeholder="搜索模型"
              className={field}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setLimit(pageSize);
              }}
            />
          )}
          {models.slice(0, limit).map(({ model, index }) => (
            <div
              key={index}
              className="rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)]"
            >
              <div className="flex min-w-0 items-center gap-2 px-2.5">
                <input
                  type="checkbox"
                  aria-label={model.name || model.id || "模型"}
                  checked={model.enabled}
                  className={checkClass}
                  onChange={(event) =>
                    onChange({
                      models: provider.models.map((item, i) =>
                        i === index ? { ...item, enabled: event.target.checked } : item
                      ),
                    })
                  }
                />
                <button
                  type="button"
                  aria-expanded={editing === index}
                  onClick={() => setEditing(editing === index ? undefined : index)}
                  className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left text-[var(--fg)]"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {model.name || model.id || "新模型"}
                  </span>
                  <span className="font-mono-code shrink-0 text-[11px] text-[var(--fg-3)]">
                    {model.contextWindow.toLocaleString()} /{" "}
                    {model.maxTokens.toLocaleString()}
                  </span>
                  <ChevronRight
                    aria-hidden
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--fg-3)] transition ${
                      editing === index ? "rotate-90" : ""
                    }`}
                  />
                </button>
              </div>
              {editing === index && (
                <CustomModelEditor
                  model={model}
                  onChange={(patch) =>
                    onChange({
                      models: provider.models.map((item, i) =>
                        i === index ? { ...item, ...patch } : item
                      ),
                    })
                  }
                  onRemove={() => {
                    onChange({
                      models: provider.models.filter((_, i) => i !== index),
                    });
                    setEditing(undefined);
                  }}
                />
              )}
            </div>
          ))}
          {!models.length && <p className="text-[var(--fg-3)]">无匹配模型</p>}
          {models.length > limit && (
            <button
              type="button"
              className={action}
              onClick={() => setLimit(limit + pageSize)}
            >
              更多
            </button>
          )}
        </fieldset>
      )}

      <button
        type="button"
        disabled={detecting}
        onClick={onRemove}
        className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-[12px] text-[var(--danger)] transition hover:bg-[var(--danger-bg)] disabled:opacity-50"
      >
        <Trash2 className="h-3.5 w-3.5" />
        删除 Provider
      </button>
    </>
  );
}

function CustomModelEditor({
  model,
  onChange,
  onRemove,
}: {
  model: CustomModel;
  onChange: (patch: Partial<CustomModel>) => void;
  onRemove: () => void;
}) {
  return (
    <div className="space-y-3 border-t border-[var(--border)] p-3 text-[var(--fg-2)]">
      <div className="grid grid-cols-2 gap-2.5">
        <label className="space-y-1">
          <span className="text-[11px] text-[var(--fg-3)]">模型 ID</span>
          <input
            className={field + " font-mono-code"}
            value={model.id}
            placeholder="model-id"
            onChange={(event) => onChange({ id: event.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-[var(--fg-3)]">显示名称</span>
          <input
            className={field}
            value={model.name}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-[var(--fg-3)]">上下文长度</span>
          <input
            type="number"
            min={1}
            className={field + " font-mono-code"}
            value={model.contextWindow || ""}
            onChange={(event) =>
              onChange({ contextWindow: Number(event.target.value) })
            }
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-[var(--fg-3)]">最大输出长度</span>
          <input
            type="number"
            min={1}
            className={field + " font-mono-code"}
            value={model.maxTokens || ""}
            onChange={(event) => onChange({ maxTokens: Number(event.target.value) })}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[11.5px] text-[var(--fg-3)]">输入模态</span>
        <span className="rounded bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--fg-2)]">
          文本
        </span>
        <label className="flex cursor-pointer items-center gap-1.5 text-[12px]">
          <input
            type="checkbox"
            className={checkClass}
            checked={model.modalities.includes("image")}
            onChange={(event) =>
              onChange({
                modalities: event.target.checked ? ["text", "image"] : ["text"],
              })
            }
          />
          图片
        </label>
      </div>

      <fieldset className="space-y-1.5">
        <legend className="text-[11.5px] text-[var(--fg-3)]">思考等级</legend>
        <div className="flex flex-wrap gap-3">
          {MODEL_THINKING_LEVELS.filter((level) => level !== "off").map((level) => (
            <label
              key={level}
              className="flex cursor-pointer items-center gap-1.5 text-[12px]"
            >
              <input
                type="checkbox"
                className={checkClass}
                checked={model.thinkingLevels.includes(level)}
                onChange={(event) => {
                  const thinkingLevels = event.target.checked
                    ? [...model.thinkingLevels, level]
                    : model.thinkingLevels.filter((value) => value !== level);
                  onChange({
                    thinkingLevels,
                    defaultThinkingLevel: thinkingLevels.includes(
                      model.defaultThinkingLevel
                    )
                      ? model.defaultThinkingLevel
                      : "off",
                  });
                }}
              />
              {effortLabel(level)}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-[132px] space-y-1">
          <span className="block text-[11px] text-[var(--fg-3)]">默认思考等级</span>
          <OptionPicker
            options={MODEL_THINKING_LEVELS.filter((level) =>
              model.thinkingLevels.includes(level)
            ).map((level) => ({
              value: level,
              label: effortLabel(level),
            }))}
            value={model.defaultThinkingLevel}
            label="默认思考等级"
            menuMinWidth={132}
            className="h-8 w-full text-[12.5px]"
            onChange={(defaultThinkingLevel) =>
              onChange({ defaultThinkingLevel })
            }
          />
        </div>
        <button
          type="button"
          onClick={onRemove}
          className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1.5 text-[12px] text-[var(--danger)] transition hover:bg-[var(--danger-bg)]"
        >
          <Trash2 className="h-3.5 w-3.5" />
          删除模型
        </button>
      </div>
    </div>
  );
}
