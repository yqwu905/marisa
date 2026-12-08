import { describe, expect, it } from "vitest";
import type { CustomModel, ModelCatalogItem, ModelSettings } from "@marisa/shared";
import { buildModelOptions, EMPTY_MODEL_SETTINGS, mergeDiscoveredModels } from "./modelOptions";

function option(provider: string, id: string, hasAuth = true): ModelCatalogItem {
  return { provider, id, name: id, fullId: provider + "/" + id, hasAuth };
}

function custom(id: string, enabled: boolean): CustomModel {
  return {
    id, name: id, enabled, modalities: ["text"], contextWindow: 8192, maxTokens: 4096,
    thinkingLevels: ["off"], defaultThinkingLevel: "off",
  };
}

describe("model visibility", () => {
  it("starts with a short list for authenticated providers", () => {
    const models = [
      ...["a", "b", "c", "d"].map(id => option("openai", id)),
      option("openrouter", "e", false),
    ];
    const { catalog, enabled } = buildModelOptions(models, EMPTY_MODEL_SETTINGS);
    expect(enabled.map(model => model.id)).toEqual(["a", "b", "c"]);
    expect(catalog.size).toBe(5);
  });

  it("requires both switches, keeps slashes in IDs, and honors an explicit empty selection", () => {
    const settings: ModelSettings = {
      ...EMPTY_MODEL_SETTINGS,
      builtinProviders: {
        openai: { enabled: false, modelIds: ["gpt"] },
        openrouter: { enabled: true, modelIds: [] },
        anthropic: { enabled: true, modelIds: ["haiku"] },
      },
      customProviders: [{
        id: "local", name: "Lab", baseUrl: "http://localhost/v1", enabled: true, maxTokensField: "max_tokens",
        hasApiKey: false, requestHeaderNames: [], models: [custom("team/model", true), custom("another", false)],
      }, {
        id: "hidden", name: "Hidden", baseUrl: "http://localhost/v1", enabled: false, maxTokensField: "max_tokens",
        hasApiKey: false, requestHeaderNames: [], models: [custom("model", true)],
      }],
    };
    const { catalog, enabled } = buildModelOptions(
      [option("openai", "gpt"), option("openrouter", "many"), option("anthropic", "haiku")],
      settings,
    );
    expect(enabled.map(model => model.fullId)).toEqual(["anthropic/haiku", "local/team/model"]);
    expect(catalog.get("hidden/model")?.name).toBe("model");
  });

  it("keeps edited capabilities when a model is rediscovered", () => {
    const existing = { ...custom("team/model", true), contextWindow: 32_768 };
    const extra = custom("team/next", false);
    expect(mergeDiscoveredModels([existing], [custom("team/model", false), extra])).toEqual([existing, extra]);
  });
});
