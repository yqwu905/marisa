import type { BuiltinModelSelection, CustomModel, ModelCatalogItem, ModelSettings } from "@marisa/shared";

export interface ModelOption extends ModelCatalogItem {
  providerName: string;
  custom?: CustomModel;
}

export const EMPTY_MODEL_SETTINGS: ModelSettings = {
  proxy: { mode: null, url: null },
  builtinProviders: {},
  customProviders: [],
};

const providerNames: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  "azure-openai-responses": "Azure OpenAI",
  "amazon-bedrock": "Amazon Bedrock",
  google: "Google Gemini",
  gemini: "Google Gemini",
  "google-vertex": "Google Vertex AI",
  "google-gemini-cli": "Gemini CLI",
  "github-copilot": "GitHub Copilot",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  huggingface: "Hugging Face",
  xai: "xAI",
  mistral: "Mistral AI",
  groq: "Groq",
  moonshotai: "Moonshot AI",
  "moonshotai-cn": "Moonshot AI（中国）",
  zai: "Z.ai",
  "zai-coding-cn": "智谱 Coding",
  minimax: "MiniMax",
  "minimax-cn": "MiniMax（中国）",
  "vercel-ai-gateway": "Vercel AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  together: "Together AI",
  cerebras: "Cerebras",
  nvidia: "NVIDIA",
  fireworks: "Fireworks AI",
  ollama: "Ollama",
};

export function providerName(id: string) {
  return Object.hasOwn(providerNames, id) ? providerNames[id] : id;
}

export function groupModels<T extends ModelCatalogItem>(models: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const model of models) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return groups;
}

export function defaultBuiltinSelection(models: readonly ModelCatalogItem[]): BuiltinModelSelection {
  const authenticated = models.filter(model => model.hasAuth);
  return { enabled: authenticated.length > 0, modelIds: authenticated.slice(0, 3).map(model => model.id) };
}

export function buildModelOptions(builtins: ModelCatalogItem[], settings: ModelSettings) {
  const catalog = new Map<string, ModelOption>();
  const enabled: ModelOption[] = [];
  for (const [provider, models] of groupModels(builtins)) {
    const selection = Object.hasOwn(settings.builtinProviders, provider)
      ? settings.builtinProviders[provider] : defaultBuiltinSelection(models);
    const selected = new Set(selection.modelIds);
    for (const model of models) {
      const option = { ...model, providerName: providerName(provider) };
      catalog.set(option.fullId, option);
      if (selection.enabled && selected.has(model.id)) enabled.push(option);
    }
  }
  for (const provider of settings.customProviders) {
    for (const model of provider.models) {
      const option: ModelOption = {
        provider: provider.id,
        providerName: provider.name,
        fullId: provider.id + "/" + model.id,
        id: model.id,
        name: model.name || model.id,
        hasAuth: true,
        contextWindow: model.contextWindow > 0 ? model.contextWindow : null,
        custom: model,
      };
      catalog.set(option.fullId, option);
      if (provider.enabled && model.enabled) enabled.push(option);
    }
  }
  enabled.sort((a, b) => a.providerName.localeCompare(b.providerName) || a.name.localeCompare(b.name));
  return { catalog, enabled };
}

export function mergeDiscoveredModels(existing: CustomModel[], discovered: CustomModel[]) {
  const known = new Set(existing.map(model => model.id.trim()));
  return [...existing, ...discovered.filter(model => !known.has(model.id))];
}
