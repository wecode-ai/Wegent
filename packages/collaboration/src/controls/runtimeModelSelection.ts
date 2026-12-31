import { modelRunnerRuntime, providerModelIdentityOptions, providerModelSelectionName } from "@wegent/chat-core/runtime-model-selection";
import type { ModelSelectionConfig } from "@wegent/chat-core/runtime-stream-types";
import type { RuntimeSendRequest } from "@wegent/chat-core/runtime-task-api-types";
import {
  restrictedRuntimePermissionModes,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
  supportedRuntimeCommandApprovals,
  type RuntimeCommandApprovalMode,
  type RuntimePermissionMode,
} from "@wegent/chat-core/runtime-permission";
import {
  getCloudModelReasoning,
  getCloudModelUpstreamApiFormat,
  resolveModelExecutionSelection,
  supportsCloudExecution,
} from "@wegent/chat-core/model-execution";
import {
  getDefaultModelOptions,
  isModelPickerDefault,
  normalizeModelOptionAliases,
  resolveCodexCatalogModelId,
} from "./model-ui";
import type { ModelOptions, UnifiedModel } from "@wegent/chat-core/models";

import {
  CLOUD_MODEL_NAMESPACE_OPTION,
  CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
  CLOUD_MODEL_CONTEXT_WINDOW_OPTION,
  CLOUD_MODEL_MAX_OUTPUT_TOKENS_OPTION,
  CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION,
  CLOUD_MODEL_INTERFACES_OPTION,
  CLOUD_MODEL_CODEX_CATALOG_MODEL_ID_OPTION,
  CLOUD_MODEL_VISION_SIDECAR_OPTION,
  CLOUD_MODEL_NATIVE_TOOL_SEARCH_OPTION,
  CLOUD_MODEL_NATIVE_NAMESPACE_TOOLS_OPTION,
  CLOUD_MODEL_CODEX_REQUEST_MODE_OPTION,
  parseCloudVisionSidecarReference,
} from "@wegent/chat-core/local-runtime-model";
export {
  CLOUD_MODEL_NAMESPACE_OPTION,
  CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
  CLOUD_MODEL_CONTEXT_WINDOW_OPTION,
  CLOUD_MODEL_MAX_OUTPUT_TOKENS_OPTION,
  CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION,
  CLOUD_MODEL_CODEX_CATALOG_MODEL_ID_OPTION,
  CLOUD_MODEL_VISION_SIDECAR_OPTION,
  CLOUD_MODEL_NATIVE_TOOL_SEARCH_OPTION,
  CLOUD_MODEL_NATIVE_NAMESPACE_TOOLS_OPTION,
  CLOUD_MODEL_CODEX_REQUEST_MODE_OPTION,
  type CloudVisionSidecarReference,
  parseCloudVisionSidecarReference,
} from "@wegent/chat-core/local-runtime-model";

const CLOUD_VISION_SIDECAR_CONFIG_KEY = "visionSidecarModel";

function getStringConfigValue(
  config: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const value = config?.[key];
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function getRawStringConfigValue(
  config: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const value = config?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function getBooleanConfigValue(
  config: Record<string, unknown> | null | undefined,
  key: string,
): boolean {
  return config?.[key] === true;
}

function configuredBooleanValue(
  config: Record<string, unknown> | null | undefined,
  snakeCaseKey: string,
  camelCaseKey: string,
): boolean | null {
  const value = config?.[snakeCaseKey] ?? config?.[camelCaseKey];
  return typeof value === "boolean" ? value : null;
}

function cloudNativeToolCapabilities(model: UnifiedModel): {
  nativeToolSearch: boolean;
  nativeNamespaceTools: boolean;
} {
  const mode = model.config?.codex_request_mode;
  if (mode === "standard" || mode === "passthrough") {
    return {
      nativeToolSearch: mode === "passthrough",
      nativeNamespaceTools: mode === "passthrough",
    };
  }
  return {
    nativeToolSearch:
      configuredBooleanValue(
        model.config,
        "native_tool_search",
        "nativeToolSearch",
      ) ?? false,
    nativeNamespaceTools:
      configuredBooleanValue(
        model.config,
        "native_namespace_tools",
        "nativeNamespaceTools",
      ) ?? false,
  };
}

function modelKind(model: UnifiedModel): string {
  return (
    getStringConfigValue(model.config, "weworkModelKind") ||
    getStringConfigValue(
      model.config?.ui as Record<string, unknown> | null,
      "family",
    )
  );
}

function isLocalModel(model: UnifiedModel): boolean {
  return model.provider === "local";
}

function isCloudModel(model: UnifiedModel): boolean {
  return model.provider !== "local";
}

function selectionForModel(model: UnifiedModel): ModelSelectionConfig {
  const defaults = getDefaultModelOptions(model);
  return {
    modelName: model.name,
    modelType: model.type,
    options: {
      ...defaults,
      ...modelSelectionIdentityOptions(model, defaults),
    },
  };
}

export { providerModelSelectionName };

export function modelSelectionIdentityOptions(
  model: UnifiedModel,
  selectedOptions?: ModelOptions,
): ModelOptions {
  const options: ModelOptions = {};
  const runtime = modelRunnerRuntime(model);
  if (runtime === "claude_code" || runtime === "codex") {
    options.runnerModelRuntime = runtime;
  }
  if (runtime === "claude_code" && model.runtime?.provider && modelKind(model) !== "model-interface") {
    options.runnerModelProvider = model.runtime.provider;
  }
  Object.assign(options, providerModelIdentityOptions(model, selectedOptions));
  const antigravityModel = getRawStringConfigValue(model.config, "weworkAntigravityModel");
  if (antigravityModel) options.weworkAntigravityModel = antigravityModel;
  const codexProviderId = getRawStringConfigValue(
    model.config,
    "codexProviderId",
  );
  if (codexProviderId) {
    options.codexProviderId = codexProviderId;
  }
  const runnerModelProvider = getRawStringConfigValue(
    model.config,
    "runnerModelProvider",
  );
  if (runnerModelProvider) {
    options.runnerModelProvider = runnerModelProvider;
  }
  if (model.namespace) {
    options[CLOUD_MODEL_NAMESPACE_OPTION] = model.namespace;
  }
  if (typeof model.resourceUserId === "number") {
    options[CLOUD_MODEL_RESOURCE_USER_ID_OPTION] = String(model.resourceUserId);
  }
  return options;
}

function isCodexCompatibleModel(model: UnifiedModel): boolean {
  return supportsCloudExecution(model);
}

// Catalog snapshots are shared by every pane. Resolve each default lazily
// once per snapshot, including the case where no model is available.
function catalogDefault(resolve: (models: UnifiedModel[]) => UnifiedModel | null) {
  const cache = new WeakMap<UnifiedModel[], UnifiedModel | null>();
  return (models: UnifiedModel[]) => {
    const cached = cache.get(models);
    if (cached !== undefined) return cached;
    const model = resolve(models);
    cache.set(models, model);
    return model;
  };
}

export const resolveAutomaticModel = catalogDefault(
  (models) => models.find((model) => !model.compatibilityDisabled) ?? null,
);

export const defaultNewChatModel = catalogDefault((models) => {
  const candidates = models.filter((model) => !model.compatibilityDisabled);
  return (
    candidates.find(
      (model) =>
        isLocalModel(model) &&
        modelKind(model) === "codex-official" &&
        getBooleanConfigValue(model.config, "codexAuthConfigured") &&
        getBooleanConfigValue(model.config, "codexIsDefault"),
    ) ??
    candidates.find(
      (model) =>
        isLocalModel(model) &&
        modelKind(model) === "codex-official" &&
        getBooleanConfigValue(model.config, "codexAuthConfigured"),
    ) ??
    candidates.find(
      (model) => isLocalModel(model) && modelKind(model) === "codex-provider",
    ) ??
    candidates.find(
      (model) => isLocalModel(model) && modelKind(model) === "model-interface",
    ) ??
    candidates.find(
      (model) => isCloudModel(model) && isModelPickerDefault(model),
    ) ??
    candidates.find(isCloudModel) ??
    candidates.find(
      (model) =>
        isLocalModel(model) &&
        (model.runtime?.family === "claude_code" || model.runtime?.family === "acp"),
    ) ??
    null
  );
});

export function defaultNewChatModelSelection(
  models: UnifiedModel[],
): ModelSelectionConfig | null {
  const selected = defaultNewChatModel(models);
  return selected ? selectionForModel(selected) : null;
}

export function inferRuntimeName(
  model: UnifiedModel | null,
): "codex" | "claude_code" | "acp" {
  if (model?.runtime?.family === "acp") return "acp";
  if (model?.runtime?.family === "codex") return "codex";
  if (model?.runtime?.family === "claude_code") return "claude_code";
  if (model && isCodexCompatibleModel(model)) return "codex";
  return "claude_code";
}

const claudePermissions = {
  supportedModes: ["full-access"],
  supportedCommandApprovals: ["manual", "automatic"],
} as const;

// Resolve the execution tool, not the model's API protocol. Keep unsupported
// draft modes intact so switching tools cannot silently widen access.
export function composerPermissionLimits(
  model: UnifiedModel | null | undefined,
  { target, bound }: { target?: string | null; bound?: string | null } = {},
): {
  supportedModes?: readonly RuntimePermissionMode[];
  supportedCommandApprovals?: readonly RuntimeCommandApprovalMode[];
} {
  const runtime = target ?? bound ?? (model && inferRuntimeName(model));
  if (runtime === "claude_code") return claudePermissions;
  if (runtime !== "acp") return {};
  // An existing ACP session retains the modes advertised by its provider.
  return {
    supportedModes: target
      ? ["full-access"]
      : restrictedRuntimePermissionModes(model),
    supportedCommandApprovals: supportedRuntimeCommandApprovals(model),
  };
}

export function composerLaunchOptions(
  model: UnifiedModel | null,
  options: ModelOptions,
  target?: string,
): ModelOptions | undefined {
  const { supportedModes, supportedCommandApprovals: approvals } =
    composerPermissionLimits(model, { target });
  if (supportedModes && !supportedModes.includes(runtimePermissionMode(options)))
    return;
  const requested = runtimeCommandApprovalMode(options);
  if (!approvals?.length || approvals.includes(requested)) return options;
  if (approvals.includes("manual")) return { ...options, commandApproval: "manual" };
}

/** Reset only the old model's routing identity, leaving mode and permissions intact. */
export function clearModelRoutingOptions(options: ModelOptions): void {
  delete options.runnerModelRuntime;
  delete options.runnerModelProvider;
  delete options.codexProviderId;
  delete options.codexProviderName;
  delete options.codexProviderType;
  delete options.codex_model_provider;
  delete options.codex_provider_name;
  delete options.codex_provider_type;
  delete options.providerInstanceId;
  delete options.nativeModelId;
  delete options[CLOUD_MODEL_NAMESPACE_OPTION];
  delete options[CLOUD_MODEL_RESOURCE_USER_ID_OPTION];
}

export function selectedModelExecutionFields(
  selectedModel: UnifiedModel | null,
  selectedModelOptions: ModelOptions,
): Pick<RuntimeSendRequest, "modelId" | "modelType" | "modelOptions"> {
  const normalizedSelectedModelOptions =
    normalizeModelOptionAliases(selectedModelOptions);
  const modelOptions: ModelOptions = {
    ...normalizedSelectedModelOptions,
    collaborationMode:
      normalizedSelectedModelOptions.collaborationMode ?? "default",
  };
  if (!selectedModel) {
    return { modelOptions };
  }
  const identityOptions = modelSelectionIdentityOptions(selectedModel, modelOptions);
  if (
    (modelOptions.runnerModelRuntime && modelOptions.runnerModelRuntime !== identityOptions.runnerModelRuntime) ||
    (identityOptions.runnerModelRuntime === "claude_code" && (modelOptions.codexProviderId || modelOptions.codex_model_provider))
  ) {
    clearModelRoutingOptions(modelOptions);
  }
  const codexProviderId = getRawStringConfigValue(
    selectedModel.config,
    "codexProviderId",
  );
  const providerInstanceId = getRawStringConfigValue(
    selectedModel.config,
    "providerInstanceId",
  );
  if (
    selectedModel.type !== "runtime" ||
    (codexProviderId &&
      modelOptions.runnerModelProvider &&
      modelOptions.runnerModelProvider !== codexProviderId) ||
    (selectedModel.runtime?.family === "acp" &&
      providerInstanceId &&
      modelOptions.runnerModelProvider &&
      modelOptions.runnerModelProvider !== providerInstanceId)
  ) {
    delete modelOptions.runnerModelProvider;
  }
  Object.assign(modelOptions, identityOptions);
  const codexProviderName = getRawStringConfigValue(
    selectedModel.config,
    "codexProviderName",
  );
  const codexProviderType = getRawStringConfigValue(
    selectedModel.config,
    "codexProviderType",
  );
  if (codexProviderId) modelOptions.codexProviderId = codexProviderId;
  if (codexProviderName) modelOptions.codexProviderName = codexProviderName;
  if (codexProviderType) modelOptions.codexProviderType = codexProviderType;
  const executionModel = resolveModelExecutionSelection(selectedModel);
  if (
    executionModel.modelType === "public" ||
    executionModel.modelType === "user" ||
    executionModel.modelType === "group"
  ) {
    const reasoning = getCloudModelReasoning(selectedModel);
    if (reasoning.effort && modelOptions.reasoning == null) {
      modelOptions.reasoning = reasoning.effort;
    }
    if (reasoning.summary && modelOptions.summary == null) {
      modelOptions.summary = reasoning.summary;
    }
    const requestMode = selectedModel.config?.codex_request_mode;
    if (
      requestMode === "auto" ||
      requestMode === "standard" ||
      requestMode === "passthrough"
    ) {
      modelOptions[CLOUD_MODEL_CODEX_REQUEST_MODE_OPTION] = requestMode;
    }
    if (executionModel.modelNamespace) {
      modelOptions[CLOUD_MODEL_NAMESPACE_OPTION] =
        executionModel.modelNamespace;
    }
    if (typeof executionModel.resourceUserId === "number") {
      modelOptions[CLOUD_MODEL_RESOURCE_USER_ID_OPTION] = String(
        executionModel.resourceUserId,
      );
    }
    const interfaceProtocols = selectedModel.config?.interfaceProtocols;
    if (Array.isArray(interfaceProtocols)) {
      modelOptions[CLOUD_MODEL_INTERFACES_OPTION] = interfaceProtocols.join(",");
    }
    const upstreamApiFormat = getCloudModelUpstreamApiFormat(selectedModel);
    if (upstreamApiFormat) {
      modelOptions[CLOUD_MODEL_UPSTREAM_API_FORMAT_OPTION] = upstreamApiFormat;
      if (upstreamApiFormat === "openai-responses") {
        const nativeCapabilities = cloudNativeToolCapabilities(selectedModel);
        modelOptions[CLOUD_MODEL_NATIVE_TOOL_SEARCH_OPTION] = String(
          nativeCapabilities.nativeToolSearch,
        );
        modelOptions[CLOUD_MODEL_NATIVE_NAMESPACE_TOOLS_OPTION] = String(
          nativeCapabilities.nativeNamespaceTools,
        );
      }
    }
    const codexCatalogModelId = resolveCodexCatalogModelId(selectedModel);
    if (codexCatalogModelId) {
      modelOptions[CLOUD_MODEL_CODEX_CATALOG_MODEL_ID_OPTION] =
        codexCatalogModelId;
    }
    const visionSidecar = parseCloudVisionSidecarReference(
      selectedModel.config?.[CLOUD_VISION_SIDECAR_CONFIG_KEY],
    );
    if (visionSidecar) {
      modelOptions[CLOUD_MODEL_VISION_SIDECAR_OPTION] =
        JSON.stringify(visionSidecar);
    }

    const contextWindow =
      selectedModel.contextWindow ??
      selectedModel.config?.model_context_window ??
      selectedModel.config?.context_window ??
      selectedModel.config?.contextWindow;
    if (
      (typeof contextWindow === "number" && contextWindow > 0) ||
      (typeof contextWindow === "string" && Number(contextWindow) > 0)
    ) {
      modelOptions[CLOUD_MODEL_CONTEXT_WINDOW_OPTION] = String(contextWindow);
    }

    const maxOutputTokens =
      selectedModel.maxOutputTokens ??
      selectedModel.config?.max_output_tokens ??
      selectedModel.config?.maxOutputTokens;
    if (
      (typeof maxOutputTokens === "number" && maxOutputTokens > 0) ||
      (typeof maxOutputTokens === "string" && Number(maxOutputTokens) > 0)
    ) {
      modelOptions[CLOUD_MODEL_MAX_OUTPUT_TOKENS_OPTION] =
        String(maxOutputTokens);
    }
  }
  return {
    modelId: providerModelSelectionName(selectedModel, modelOptions),
    modelType: executionModel.modelType,
    modelOptions,
  };
}
