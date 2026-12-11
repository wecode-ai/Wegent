import { describe, expect, it } from "vitest";
import {
  createModelSelectionIndex,
  findModelForSelection,
  modelFromTaskSnapshot,
} from "./runtime-model-selection";
import type { UnifiedModel } from "./models";
import type { ModelSelectionConfig } from "./runtime-stream-types";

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

  it("indexes same-name models with identical full and legacy partial matching semantics", () => {
    const models: UnifiedModel[] = [
      {
        name: "shared",
        type: "public",
        provider: "openai",
        namespace: "default",
        resourceUserId: 0,
      },
      {
        name: "shared",
        type: "public",
        provider: "openai",
        namespace: "team-a",
        resourceUserId: 9,
      },
      {
        name: "shared",
        type: "user",
        provider: "openai",
        namespace: "default",
        resourceUserId: 42,
      },
      {
        name: "shared",
        type: "runtime",
        provider: "local",
        config: { codexProviderId: "openai" },
        runtime: { family: "codex", provider: "openai" },
      },
      {
        name: "shared",
        type: "runtime",
        provider: "local",
        runtime: { family: "codex", provider: "company" },
      },
    ];
    const index = createModelSelectionIndex(models);
    const queries: Array<ModelSelectionConfig | null | undefined> = [
      null,
      undefined,
      { modelName: "" },
      { modelName: "missing" },
      // Legacy records missing all or some identity fields
      { modelName: "shared" },
      { modelName: "shared", modelType: "public" },
      { modelName: "shared", modelType: "user" },
      { modelName: "shared", modelType: "runtime" },
      {
        modelName: "shared",
        modelType: "public",
        options: { weworkCloudModelNamespace: "team-a" },
      },
      {
        modelName: "shared",
        modelType: "public",
        options: { weworkCloudModelResourceUserId: "0" },
      },
      {
        modelName: "shared",
        options: { weworkCloudModelResourceUserId: "42" },
      },
      {
        modelName: "shared",
        options: { codexProviderId: "openai" },
      },
      {
        modelName: "shared",
        modelType: "runtime",
        options: { runnerModelProvider: "company" },
      },
      // Full identity records
      {
        modelName: "shared",
        modelType: "public",
        options: {
          weworkCloudModelNamespace: "team-a",
          weworkCloudModelResourceUserId: "9",
        },
      },
      {
        modelName: "shared",
        modelType: "runtime",
        options: { codexProviderId: "openai", runnerModelProvider: "openai" },
      },
      // Conflicting criteria must return null
      {
        modelName: "shared",
        modelType: "public",
        options: {
          weworkCloudModelNamespace: "default",
          weworkCloudModelResourceUserId: "9",
        },
      },
      {
        modelName: "shared",
        modelType: "runtime",
        options: { codexProviderId: "company" },
      },
    ];

    for (const query of queries) {
      expect(index.find(query)).toBe(findModelForSelection(models, query));
    }
    expect(index.find({ modelName: "shared" })).toBe(models[0]);
    expect(
      index.find({
        modelName: "shared",
        modelType: "public",
        options: { weworkCloudModelNamespace: "team-a" },
      }),
    ).toBe(models[1]);
    expect(
      index.find({
        modelName: "shared",
        modelType: "runtime",
        options: { runnerModelProvider: "company" },
      }),
    ).toBe(models[4]);
    expect(
      index.find({
        modelName: "shared",
        modelType: "public",
        options: {
          weworkCloudModelNamespace: "default",
          weworkCloudModelResourceUserId: "9",
        },
      }),
    ).toBeNull();
  });
});
