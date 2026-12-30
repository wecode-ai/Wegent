import type { ModelOptions, UnifiedModel } from "../../models";

const PROVIDER_KEY_PREFIX = 'acp:'

export function providerModelCatalogName(instanceId: string, modelId: string): string {
  return PROVIDER_KEY_PREFIX + JSON.stringify([instanceId, modelId])
}

export function providerExecutionToolId(instanceId: string): string {
  return PROVIDER_KEY_PREFIX + instanceId
}

export function hasProviderKeyPrefix(key: string | undefined): boolean {
  return key?.startsWith(PROVIDER_KEY_PREFIX) ?? false
}

export function unqualifiedExecutionToolId(toolId: string): string {
  return hasProviderKeyPrefix(toolId) ? toolId.slice(PROVIDER_KEY_PREFIX.length) : toolId
}

export function providerModelSelectionName(model: UnifiedModel, options: ModelOptions): string {
  return model.config?.providerModelByReasoning && options.providerInstanceId && options.nativeModelId
    ? providerModelCatalogName(options.providerInstanceId, options.nativeModelId)
    : model.name;
}

function getRawStringConfigValue(
  config: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const value = config?.[key];
  return typeof value === "string" ? value.trim() : "";
}

export function providerModelIdentityOptions(
  model: UnifiedModel,
  selectedOptions?: ModelOptions,
): ModelOptions {
  const options: ModelOptions = {};
  if (model.runtime?.family === "acp") {
    const providerInstanceId = getRawStringConfigValue(model.config, "providerInstanceId");
    const variants = model.config?.providerModelByReasoning as
      | Record<string, string>
      | undefined;
    const effort = selectedOptions?.reasoning;
    const nativeModelId =
      (effort && variants && Object.hasOwn(variants, effort) ? variants[effort] : undefined) ??
      getRawStringConfigValue(model.config, "nativeModelId");
    if (providerInstanceId) options.providerInstanceId = providerInstanceId;
    if (nativeModelId) options.nativeModelId = nativeModelId;
  }
  return options;
}
