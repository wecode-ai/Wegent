import type { ModelSelectionConfig } from "./runtime-stream-types";
import type { ModelOptions, ModelType, UnifiedModel } from "./models";

interface ModelSelectionIndex {
  byName: Map<string, UnifiedModel[]>;
  byInstance: Map<string, Map<string, UnifiedModel>>;
  aliasesByInstance: Map<string, Map<string, UnifiedModel>>;
}

const indexByCatalog = new WeakMap<UnifiedModel[], ModelSelectionIndex>();

function modelSelectionIndex(models: UnifiedModel[]): ModelSelectionIndex {
  const cached = indexByCatalog.get(models);
  if (cached) return cached;
  const byName = new Map<string, UnifiedModel[]>();
  const byInstance = new Map<string, Map<string, UnifiedModel>>();
  const aliasesByInstance = new Map<string, Map<string, UnifiedModel>>();
  for (const model of models) {
    const sameName = byName.get(model.name);
    if (sameName) sameName.push(model);
    else byName.set(model.name, [model]);
    const provider = stringConfigValue(model.config, "providerInstanceId");
    if (!provider) continue;
    let instanceModels = byInstance.get(provider);
    if (!instanceModels) {
      instanceModels = new Map();
      byInstance.set(provider, instanceModels);
    }
    if (!instanceModels.has(model.name)) instanceModels.set(model.name, model);
    const aliases = model.config?.providerModelAliases;
    if (model.runtime?.family !== "acp" || !Array.isArray(aliases))
      continue;
    let indexedAliases = aliasesByInstance.get(provider);
    if (!indexedAliases) {
      indexedAliases = new Map();
      aliasesByInstance.set(provider, indexedAliases);
    }
    for (const alias of aliases) {
      if (typeof alias === "string" && !indexedAliases.has(alias))
        indexedAliases.set(alias, model);
    }
  }
  const index = { byName, byInstance, aliasesByInstance };
  indexByCatalog.set(models, index);
  return index;
}

export function findModelForSelection(
  models: UnifiedModel[],
  selection?: ModelSelectionConfig | null,
): UnifiedModel | null {
  if (!selection?.modelName) return null;

  const options = selection.options ?? {};
  const { codexProviderId, runnerModelProvider, providerInstanceId } = options;
  const modelNamespace = options.weworkCloudModelNamespace;
  const resourceUserId = options.weworkCloudModelResourceUserId;
  const matchesIdentity = (model: UnifiedModel) => {
    const configuredProviderId = stringConfigValue(
      model.config,
      "codexProviderId",
    );
    return (
      (!selection.modelType || model.type === selection.modelType) &&
      (!codexProviderId || configuredProviderId === codexProviderId) &&
      (!providerInstanceId ||
        stringConfigValue(model.config, "providerInstanceId") ===
          providerInstanceId) &&
      (!runnerModelProvider ||
        (configuredProviderId ?? model.runtime?.provider) ===
          runnerModelProvider) &&
      (!modelNamespace || model.namespace === modelNamespace) &&
      (!resourceUserId || String(model.resourceUserId ?? "") === resourceUserId)
    );
  };
  const { byName, byInstance, aliasesByInstance } = modelSelectionIndex(models);
  const nativeModelId = options.nativeModelId ?? selection.modelName;
  const matchesSelection = (model: UnifiedModel) =>
    matchesIdentity(model) &&
    (!options.nativeModelId ||
      (stringConfigValue(model.config, "nativeModelId") ?? model.modelId) ===
        nativeModelId);
  if (!providerInstanceId)
    return byName.get(selection.modelName)?.find(matchesSelection) ?? null;

  const catalogAcpName = `acp:${JSON.stringify([providerInstanceId, nativeModelId])}`;
  const instanceModels = byInstance.get(providerInstanceId);
  const findExact = (name: string) => {
    const candidate = instanceModels?.get(name);
    return candidate && matchesSelection(candidate) ? candidate : null;
  };
  const exact =
    findExact(selection.modelName) ??
    (selection.modelName === nativeModelId ? findExact(catalogAcpName) : null);
  if (exact) return exact;

  if (selection.modelName !== nativeModelId && selection.modelName !== catalogAcpName)
    return null;

  const alias = aliasesByInstance.get(providerInstanceId)?.get(nativeModelId);
  return alias && matchesIdentity(alias)
    ? restoreProviderModelAlias(alias, selection.modelName, nativeModelId)
    : null;
}

/** Create a selection for a provider-declared alias without adding a catalog row. */
export function restoreProviderModelAlias(
  representative: UnifiedModel,
  name: string,
  nativeModelId: string,
): UnifiedModel {
  const effortByModel = representative.config?.providerReasoningByModelId as
    | Record<string, string>
    | undefined;
  const effort = nativeModelEffort(effortByModel, nativeModelId);
  const ui = representative.config?.ui as Record<string, unknown> | undefined;
  return {
    ...representative,
    name,
    displayName: effort ? representative.displayName : nativeModelId,
    modelId: nativeModelId,
    config: {
      ...representative.config,
      nativeModelId,
      // A legacy family used the agent's default effort. Keep its old wire ID.
      ...(effort
        ? { ui: { ...ui, defaultReasoningEffort: effort } }
        : effortByModel
          ? {
              providerModelByReasoning: undefined,
              providerModelFamilyId: undefined,
              ui: { ...ui, reasoningEfforts: [], defaultReasoningEffort: undefined },
            }
          : {}),
    },
  };
}

function nativeModelEffort(
  efforts: Record<string, string> | undefined,
  nativeModelId: string | undefined,
): string | undefined {
  return nativeModelId && efforts && Object.hasOwn(efforts, nativeModelId)
    ? efforts[nativeModelId]
    : undefined;
}

/** Restore the persisted native identity before applying a new picker selection. */
export function restoreNativeModelOptions(model: UnifiedModel | null, options: ModelOptions): ModelOptions {
  const effort = nativeModelEffort(
    model?.config?.providerReasoningByModelId as Record<string, string> | undefined,
    options.nativeModelId,
  );
  return effort ? { ...options, reasoning: effort } : options;
}

export function modelSelectionFromRuntimeHandle(
  runtimeHandle?: Record<string, unknown> | null,
): (ModelSelectionConfig & { options: Record<string, string> }) | null {
  const selection = recordValue(
    runtimeHandle?.modelSelection ?? runtimeHandle?.model_selection,
  );
  const modelName =
    stringValue(selection.modelName) ?? stringValue(selection.model_name);
  if (!modelName) {
    return null;
  }

  const modelType =
    modelTypeValue(selection.modelType) ?? modelTypeValue(selection.model_type);
  const options = recordValue(selection.options);

  return {
    modelName,
    modelType: modelType || null,
    options: Object.fromEntries(
      Object.entries(options)
        .map(([key, optionValue]) => [key, stringValue(optionValue)])
        .filter((entry): entry is [string, string] => Boolean(entry[1])),
    ),
  };
}

export function modelFromTaskSnapshot(
  selection?: ModelSelectionConfig | null,
): UnifiedModel | null {
  if (!selection?.modelName || !selection.modelType) return null;

  const providerInstanceId = selection.options?.providerInstanceId;
  if (selection.modelType === "runtime" && providerInstanceId) {
    return {
      name: selection.modelName,
      displayName:
        selection.options?.acpModelLabel ??
        selection.options?.nativeModelId ??
        selection.modelName,
      modelId: selection.options?.nativeModelId ?? selection.modelName,
      type: "runtime",
      provider: "local",
      config: {
        providerInstanceId,
        nativeModelId: selection.options?.nativeModelId,
        harnessProviderLabel: selection.options?.acpProviderLabel,
      },
      runtime: { family: "acp", provider: providerInstanceId },
    };
  }

  const resourceUserIdValue = selection.options?.weworkCloudModelResourceUserId;
  const resourceUserId = resourceUserIdValue
    ? Number(resourceUserIdValue)
    : null;
  const providerId =
    selection.options?.codexProviderId ??
    selection.options?.runnerModelProvider;
  return {
    name: selection.modelName,
    displayName: selection.modelName,
    modelId: selection.modelName,
    type: selection.modelType,
    provider: selection.modelType === "runtime" ? "local" : "cloud",
    ...(selection.modelType === "runtime" && providerId
      ? {
          config: { codexProviderId: providerId },
          runtime: { family: "codex", provider: providerId },
        }
      : {}),
    ...(selection.options?.weworkCloudModelNamespace
      ? { namespace: selection.options.weworkCloudModelNamespace }
      : {}),
    ...(resourceUserId !== null && Number.isSafeInteger(resourceUserId)
      ? { resourceUserId }
      : {}),
  };
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function stringConfigValue(
  config: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  return stringValue(config?.[key]);
}

function modelTypeValue(value: unknown): ModelType | null {
  if (
    value === "public" ||
    value === "user" ||
    value === "group" ||
    value === "runtime"
  ) {
    return value;
  }
  return null;
}
