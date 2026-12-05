import { describe, expect, it } from "vitest";
import {
  findModelForSelection,
  modelFromTaskSnapshot,
} from "./runtime-model-selection";
import type { UnifiedModel } from "./models";

describe("runtime task model identity", () => {
  it("matches desktop Codex providers independently of the local transport", () => {
    const model = (provider: string): UnifiedModel => ({
      name: "gpt",
      type: "runtime",
      provider: "local",
      config: { codexProviderId: provider },
      runtime: { family: "openai.openai-responses", provider: "local" },
    });
    const models = [model("other-account"), model("pc-account")];
    const selection = {
      modelName: "gpt",
      modelType: "runtime" as const,
      options: { runnerModelProvider: "pc-account" },
    };
    expect(findModelForSelection(models, selection)).toBe(models[1]);
    expect(findModelForSelection(models.slice(0, 1), selection)).toBeNull();
  });

  it("distinguishes same-name native models with the saved runner provider", () => {
    const model = (provider: string): UnifiedModel => ({
      name: "gpt",
      type: "runtime",
      provider: "local",
      runtime: { family: "codex", provider },
    });
    const models = [model("other-account"), model("pc-account")];
    const selection = {
      modelName: "gpt",
      modelType: "runtime" as const,
      options: { runnerModelProvider: "pc-account" },
    };
    expect(findModelForSelection(models, selection)).toBe(models[1]);
    expect(findModelForSelection(models.slice(0, 1), selection)).toBeNull();
    expect(modelFromTaskSnapshot(selection)?.runtime?.provider).toBe(
      "pc-account",
    );
  });

  it("retains ACP execution identity when the device catalog is unavailable", () => {
    const selection = {
      modelName: "acp-model",
      modelType: "runtime" as const,
      options: {
        providerInstanceId: "acp-instance",
        nativeModelId: "tool-model",
      },
    };
    const restored = modelFromTaskSnapshot(selection);
    expect(restored).toMatchObject({
      name: "acp-model",
      modelId: "tool-model",
      runtime: { family: "acp", provider: "acp-instance" },
      config: { providerInstanceId: "acp-instance" },
    });
    const other: UnifiedModel = {
      ...restored!,
      config: { providerInstanceId: "other-instance" },
    };
    expect(findModelForSelection([other, restored!], selection)).toBe(restored);
    expect(findModelForSelection([other], selection)).toBeNull();
  });

  it("resolves cloud ACP task names on the bound catalog instance and restores its saved display labels", () => {
    const selection = {
      modelName: "acp-test/e2e",
      modelType: "runtime" as const,
      options: {
        providerInstanceId: "acp-instance",
        runnerModelProvider: "acp-instance",
        acpModelLabel: "ACP E2E Model",
        acpProviderLabel: "OpenCode ACP E2E",
      },
    };
    const snapshot = modelFromTaskSnapshot(selection);
    expect(snapshot).toMatchObject({
      displayName: "ACP E2E Model",
      modelId: "acp-test/e2e",
      config: { harnessProviderLabel: "OpenCode ACP E2E" },
      runtime: { family: "acp", provider: "acp-instance" },
    });
    const catalogModel = (instance: string): UnifiedModel => ({
      ...snapshot!,
      name: `acp:${JSON.stringify([instance, selection.modelName])}`,
      config: {
        providerInstanceId: instance,
        nativeModelId: selection.modelName,
      },
      runtime: { family: "acp", provider: instance },
    });
    const bound = catalogModel("acp-instance");
    const other = catalogModel("another-instance");
    expect(findModelForSelection([other, bound], selection)).toBe(bound);
    expect(findModelForSelection([other], selection)).toBeNull();
  });

  it("restores a declared ACP alias only on its saved provider instance", () => {
    const nativeId = "gemini-4-hydrogen";
    const currentId = "gemini-4-hydrogen-thinking-low";
    const representative: UnifiedModel = {
      name: 'acp:["antigravity","gemini-4-hydrogen-thinking-low"]',
      displayName: "Gemini 4 · Low",
      modelId: currentId,
      type: "runtime",
      runtime: { family: "acp", provider: "antigravity" },
      config: {
        providerInstanceId: "antigravity",
        nativeModelId: currentId,
        providerModelAliases: [nativeId],
      },
    };
    const selection = {
      modelName: 'acp:["antigravity","gemini-4-hydrogen"]',
      modelType: "runtime" as const,
      options: { providerInstanceId: "antigravity", nativeModelId: nativeId },
    };
    const other: UnifiedModel = {
      ...representative,
      runtime: { family: "acp", provider: "other" },
      config: { ...representative.config, providerInstanceId: "other" },
    };
    expect(findModelForSelection([other], selection)).toBeNull();
    expect(
      findModelForSelection([other, representative], selection),
    ).toMatchObject({
      name: selection.modelName,
      modelId: nativeId,
      config: { providerInstanceId: "antigravity", nativeModelId: nativeId },
    });
    expect(representative.config?.nativeModelId).toBe(currentId);
    expect(
      findModelForSelection([representative], {
        ...selection,
        options: { ...selection.options, nativeModelId: currentId },
      }),
    ).toBeNull();
  });

  it("retains cloud ownership in snapshots when catalog data is unavailable", () => {
    const model = modelFromTaskSnapshot({
      modelName: "private-gpt",
      modelType: "user",
      options: {
        weworkCloudModelNamespace: "project",
        weworkCloudModelResourceUserId: "7",
      },
    });
    expect(model).toMatchObject({
      name: "private-gpt",
      type: "user",
      namespace: "project",
      resourceUserId: 7,
    });
    expect(modelFromTaskSnapshot({ modelName: "unknown" })).toBeNull();
  });
});
