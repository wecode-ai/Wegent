import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  restrictedRuntimePermissionModes,
  runtimeCommandApprovalMode,
} from "@wegent/chat-core/runtime-permission";
import { normalizeModelOptionValue } from "@wegent/chat-core/local-runtime-model";
import { modelRunnerRuntime } from "@wegent/chat-core/runtime-model-selection";
export {
  normalizeModelOptionValue,
  normalizeModelOptionAliases,
} from "@wegent/chat-core/local-runtime-model";
import {
  builtinCodexCatalogModel,
  codexCatalogModelIdForUpstream,
} from "@wegent/chat-core/codex-catalog";
import { getCloudModelReasoning } from "@wegent/chat-core/model-execution";
import type { ModelOptions, UnifiedModel } from "@wegent/chat-core/models";
import { formatModelName, getConfigUi, getModelNameParts } from './model-name'
export { getModelBaseLabel } from './model-name'
import {
  MODEL_INTERFACE_REASONING_OPTIONS,
  OPENAI_REASONING_CONTROL,
  reasoningOption,
} from "./model-reasoning";

// Persist UI selection intent with the model so remounts do not change slider semantics.
export const MODEL_SELECTION_OPTION = "modelSelection";

export interface ModelControlOption {
  value: string;
  label: string;
  labelKey?: string;
  summaryLabel?: string;
  description?: string;
  descriptionKey?: string;
  order: number;
}

export interface ModelControlConfig {
  id: string;
  label: string;
  labelKey?: string;
  defaultValue: string;
  placement?: "aboveModels" | "belowModels";
  scope?: "family" | "model";
  includeInLabel?: "always" | "whenNonDefault" | "never";
  persistDefault?: boolean;
  options: ModelControlOption[];
}

export interface ModelFamilyConfig {
  id: string;
  label: string;
  order: number;
  controls: ModelControlConfig[];
}

export type ModelCompatibilityFamily = string;

export interface ModelCompatibilitySource {
  name?: string | null;
  displayName?: string | null;
  provider?: string | null;
  modelId?: string | null;
  config?: Record<string, unknown> | null;
  runtime?: {
    family?: string | null;
  } | null;
}

interface ModelUiMetadata {
  family: string;
  familyLabel?: string;
  region?: string;
  modelLabel: string;
  sortOrder: number;
  supportedControls: Set<string>;
  reasoningEffortsDeclared: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort?: string;
}

type LabelResolver = (key: string, fallback: string) => string;

const FAMILY_ORDER = [
  "codex-official",
  "codex-provider",
  "model-interface",
  "claude",
  "gpt",
  "gemini",
  "kimi",
  "glm",
  "deepseek",
  "qwen",
  "minimax",
  "other",
];

const HIDDEN_MODEL_FAMILIES = new Set(["gemini"]);

const OPENAI_RESPONSES_CONTROLS: ModelControlConfig[] = [
  OPENAI_REASONING_CONTROL,
  {
    id: "collaborationMode",
    label: "Mode",
    labelKey: "workbench.collaboration_mode",
    defaultValue: "default",
    placement: "aboveModels",
    scope: "family",
    includeInLabel: "never",
    persistDefault: false,
    options: [
      {
        value: "default",
        label: "Default mode",
        labelKey: "workbench.collaboration_default",
        description: "Answer directly in the normal Codex flow.",
        descriptionKey: "workbench.collaboration_default_description",
        order: 10,
      },
      {
        value: "plan",
        label: "Plan mode",
        labelKey: "workbench.plan_mode",
        description: "Ask clarifying questions before continuing when needed.",
        descriptionKey: "workbench.plan_mode_description",
        order: 20,
      },
    ],
  },
  {
    id: "speed",
    label: "Speed",
    labelKey: "workbench.speed",
    defaultValue: "standard",
    placement: "belowModels",
    scope: "model",
    includeInLabel: "never",
    options: [
      {
        value: "standard",
        label: "标准",
        labelKey: "workbench.speed_standard",
        description: "默认速度",
        descriptionKey: "workbench.speed_standard_description",
        order: 10,
      },
      {
        value: "fast",
        label: "快速",
        labelKey: "workbench.speed_fast",
        description: "1.5 倍速度，消耗增加",
        descriptionKey: "workbench.speed_fast_description",
        order: 20,
      },
    ],
  },
];

export const MODEL_FAMILY_CONFIGS: ModelFamilyConfig[] = [
  { id: "claude", label: "Claude", order: 10, controls: [] },
  {
    id: "codex-official",
    label: "本机 ChatGPT 账户",
    order: 20,
    controls: OPENAI_RESPONSES_CONTROLS,
  },
  {
    id: "codex-provider",
    label: "Provider 模型",
    order: 30,
    controls: OPENAI_RESPONSES_CONTROLS,
  },
  {
    id: "model-interface",
    label: "自定义模型",
    order: 40,
    controls: OPENAI_RESPONSES_CONTROLS,
  },
  {
    id: "gpt",
    label: "GPT",
    order: 50,
    controls: OPENAI_RESPONSES_CONTROLS,
  },
  { id: "gemini", label: "Gemini", order: 30, controls: [] },
  { id: "kimi", label: "Kimi", order: 40, controls: [] },
  { id: "glm", label: "GLM", order: 50, controls: [] },
  { id: "deepseek", label: "DeepSeek", order: 60, controls: [] },
  { id: "qwen", label: "Qwen", order: 70, controls: [] },
  { id: "minimax", label: "MiniMax", order: 80, controls: [] },
  { id: "other", label: "其他", order: 100, controls: [] },
];

export function isModelPickerDefault(model: UnifiedModel | null): boolean {
  if (!model) return false;
  const ui = getConfigUi(model);
  return (
    model.config?.codexIsDefault === true ||
    model.config?.modelPickerDefault === true ||
    ui.defaultModel === true ||
    ui.isDefault === true
  );
}

export function getWeworkModelKind(model: UnifiedModel): string {
  const configuredKind = model.config?.weworkModelKind;
  if (typeof configuredKind === "string" && configuredKind.trim()) {
    return configuredKind.trim().toLowerCase();
  }
  return inferModelFamily(model);
}

export function isCodexOfficialModel(model: UnifiedModel | null): boolean {
  return Boolean(model && getWeworkModelKind(model) === "codex-official");
}

export function isAntigravityProviderId(provider: unknown): boolean {
  return provider === "antigravity" || provider === "antigravity_app";
}

export function isAntigravityModel(
  model: UnifiedModel | null | undefined,
): boolean {
  if (!model || model.runtime?.family !== "acp") return false;
  return isAntigravityProviderId(
    model.config?.providerInstanceId ?? model.runtime?.provider,
  );
}

export function supportsPersistentMode(model: UnifiedModel | null): boolean {
  return model?.type === 'runtime' && getConfigUi(model).supportsPersistentMode === true
}

export function withPersistentMode(
  options: ModelOptions,
  previousReasoning?: string
): ModelOptions {
  if (options.reasoning === 'persistent') return options
  const { reasoningBeforePersistent: _, ...rest } = options
  return previousReasoning
    ? { ...rest, reasoningBeforePersistent: previousReasoning, reasoning: 'persistent' }
    : { ...rest, reasoning: 'persistent' }
}

/** Keep all unrelated selection and routing fields when reverting to a fixed effort. */
export function withoutPersistentMode(options: ModelOptions): ModelOptions {
  if (options.reasoning !== 'persistent') return options
  const { reasoningBeforePersistent, ...fixed } = options
  if (reasoningBeforePersistent && reasoningBeforePersistent !== 'persistent') {
    fixed.reasoning = reasoningBeforePersistent
  } else {
    delete fixed.reasoning
  }
  return fixed
}

export function isModelInterfaceModel(model: UnifiedModel | null): boolean {
  if (!model) return false;
  const kind = getWeworkModelKind(model);
  return kind === "model-interface" || kind.startsWith("model-interface:");
}

function modelIdentity(model: UnifiedModel): string[] {
  return [
    model.type,
    modelConfigString(model, "providerModelFamilyId") || model.name,
    modelConfigString(model, "codexProviderId") ||
      (model.type === "runtime" ? (model.runtime?.provider ?? "") : ""),
    model.namespace ?? "",
    String(model.resourceUserId ?? ""),
  ];
}

/** Per-tool preferences already include the tool in their storage key. */
export function modelSelectionKeyWithinTool(model: UnifiedModel): string {
  return JSON.stringify(modelIdentity(model));
}

export function modelSelectionKey(model: UnifiedModel): string {
  const identity = modelIdentity(model);
  const runtime = modelRunnerRuntime(model);
  if (runtime) identity.push(runtime);
  return JSON.stringify(identity);
}

export function isSameModelSelection(
  left: UnifiedModel | null,
  right: UnifiedModel | null,
): boolean {
  return Boolean(
    left && right && modelSelectionKey(left) === modelSelectionKey(right),
  );
}

function modelConfigString(model: UnifiedModel, key: string): string {
  const value = model.config?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function identityTextForModel(model: UnifiedModel): string {
  return [model.name, model.displayName, model.modelId]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function normalizeCompatibilitySignal(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function getModelCompatibilityFamily(
  model?: ModelCompatibilitySource | null,
): ModelCompatibilityFamily | null {
  if (!model) return null;
  return normalizeCompatibilitySignal(model.runtime?.family) || null;
}

function getCompatibilityRuntimeGroup(
  family: ModelCompatibilityFamily,
): string {
  const [provider = "", protocol = ""] = family.split(".");
  if (family === "openai" || protocol === "openai-responses") return "openai";
  if (family === "claude" || provider === "claude" || protocol === "claude")
    return "claude";
  return family;
}

export function areModelCompatibilityFamiliesCompatible(
  currentFamily?: ModelCompatibilityFamily | null,
  nextFamily?: ModelCompatibilityFamily | null,
): boolean {
  if (!currentFamily || !nextFamily) return false;
  return (
    getCompatibilityRuntimeGroup(currentFamily) ===
    getCompatibilityRuntimeGroup(nextFamily)
  );
}

export function areModelsProtocolCompatible(
  currentModel?: ModelCompatibilitySource | null,
  nextModel?: ModelCompatibilitySource | null,
): boolean {
  const currentFamily = getModelCompatibilityFamily(currentModel);
  const nextFamily = getModelCompatibilityFamily(nextModel);
  return areModelCompatibilityFamiliesCompatible(currentFamily, nextFamily);
}

export function inferModelFamily(model: UnifiedModel): string {
  const explicit = getConfigUi(model).family;
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim().toLowerCase();
  }

  const text = identityTextForModel(model);
  if (text.includes("kimi")) return "kimi";
  if (text.includes("gemini")) return "gemini";
  if (text.includes("glm")) return "glm";
  if (text.includes("deepseek")) return "deepseek";
  if (text.includes("qwen")) return "qwen";
  if (text.includes("minimax")) return "minimax";
  if (
    text.includes("claude") ||
    text.includes("opus") ||
    text.includes("sonnet")
  ) {
    return "claude";
  }
  if (text.includes("gpt") || text.includes("openai")) return "gpt";

  return "other";
}

export function getFamilyConfig(
  familyId: string,
  label?: string,
): ModelFamilyConfig {
  const base =
    MODEL_FAMILY_CONFIGS.find((config) => config.id === familyId) ??
    (familyId.startsWith("codex-provider:")
      ? MODEL_FAMILY_CONFIGS.find((config) => config.id === "codex-provider")
      : familyId.startsWith("model-interface:")
        ? MODEL_FAMILY_CONFIGS.find((config) => config.id === "model-interface")
        : null);
  const resolved = base ?? {
    id: familyId,
    label: familyId.replace(/^\w/, (letter) => letter.toUpperCase()),
    order: 100,
    controls: [],
  };
  return {
    ...resolved,
    id: familyId,
    label: label || resolved.label,
  };
}

function familyOrderValue(familyId: string, configuredOrder: number): number {
  const exactOrder = FAMILY_ORDER.indexOf(familyId);
  if (exactOrder >= 0) return exactOrder;

  const baseFamilyId = familyId.split(":", 1)[0];
  const baseOrder = FAMILY_ORDER.indexOf(baseFamilyId);
  return baseOrder >= 0 ? baseOrder : configuredOrder;
}

function getExplicitSupportedControls(
  ui: Record<string, unknown>,
): Set<string> {
  const controls = ui.controls ?? ui.supportedControls;
  if (Array.isArray(controls)) {
    return new Set(
      controls.filter(
        (control): control is string => typeof control === "string",
      ),
    );
  }

  if (controls && typeof controls === "object") {
    return new Set(
      Object.entries(controls as Record<string, unknown>)
        .filter(([, value]) => {
          if (typeof value === "boolean") return value;
          if (value && typeof value === "object" && !Array.isArray(value)) {
            return (value as Record<string, unknown>).enabled !== false;
          }
          return false;
        })
        .map(([key]) => key),
    );
  }

  return new Set();
}

function getSupportedReasoningEfforts(ui: Record<string, unknown>): string[] {
  const values = ui.reasoningEfforts ?? ui.supportedReasoningEfforts;
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => normalizeModelOptionValue("reasoning", value) ?? value)
        .filter(value => value && value !== 'persistent'),
    ),
  );
}

function modelInterfaceReasoningOptions(
  values: string[],
): ModelControlOption[] {
  return values.map((value, index) => {
    const configured = MODEL_INTERFACE_REASONING_OPTIONS[value];
    return {
      value,
      label: configured?.label ?? value,
      ...(configured?.labelKey ? { labelKey: configured.labelKey } : {}),
      order: (index + 1) * 10,
    };
  });
}

export interface CatalogReasoningLevels {
  efforts: string[];
  defaultEffort?: string;
}

function rawConfigString(
  config: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const value = config?.[key];
  return typeof value === "string" ? value.trim() : "";
}

export function resolveCodexCatalogModelId(model: UnifiedModel): string | null {
  const explicit =
    rawConfigString(model.config, "codex_catalog_model_id") ||
    rawConfigString(model.config, "codexCatalogModelId");
  if (explicit) return explicit;

  const upstreamCandidates = [
    model.modelId,
    rawConfigString(model.config, "model_id"),
    rawConfigString(model.config, "modelId"),
    rawConfigString(model.config, "model"),
  ];
  const candidates = upstreamCandidates.some((candidate) => candidate?.trim())
    ? upstreamCandidates
    : [model.name];
  return codexCatalogModelIdForUpstream(candidates);
}

function catalogReasoningLevels(
  catalog: Record<string, unknown> | null,
): CatalogReasoningLevels | null {
  if (!catalog) return null;
  const rawLevels = catalog.supported_reasoning_levels;
  if (!Array.isArray(rawLevels)) return null;
  const efforts = Array.from(
    new Set(
      rawLevels
        .flatMap((level) => {
          if (typeof level === "string") return [level];
          if (!level || typeof level !== "object" || Array.isArray(level)) {
            return [];
          }
          const effort = (level as Record<string, unknown>).effort;
          return typeof effort === "string" ? [effort] : [];
        })
        .map(
          (effort) => normalizeModelOptionValue("reasoning", effort) ?? effort,
        )
        .filter(effort => effort && effort !== 'persistent'),
    ),
  );
  if (efforts.length === 0) return null;
  const defaultLevel = catalog.default_reasoning_level;
  return {
    efforts,
    defaultEffort:
      typeof defaultLevel === "string"
        ? normalizeModelOptionValue("reasoning", defaultLevel)
        : undefined,
  };
}

export function resolveModelCatalogReasoning(
  model: UnifiedModel,
): CatalogReasoningLevels | null {
  if (model.provider === "local") return null;
  const catalogId = resolveCodexCatalogModelId(model);
  if (!catalogId) return null;
  return catalogReasoningLevels(builtinCodexCatalogModel(catalogId));
}

export function hasCatalogReasoningEfforts(model: UnifiedModel): boolean {
  return resolveModelCatalogReasoning(model) !== null;
}

// Sorting, labels and controls all read the same immutable model snapshot.
const metadataByModel = new WeakMap<UnifiedModel, ModelUiMetadata>()

export function getModelUiMetadata(model: UnifiedModel): ModelUiMetadata {
  const cached = metadataByModel.get(model)
  if (cached) return cached
  const metadata = readModelUiMetadata(model)
  metadataByModel.set(model, metadata)
  return metadata
}

function readModelUiMetadata(model: UnifiedModel): ModelUiMetadata {
  const ui = getConfigUi(model);
  const defaultReasoningEffort =
    ui.defaultReasoningEffort ?? getCloudModelReasoning(model).effort;
  const reasoningEfforts = ui.reasoningEfforts ?? ui.supportedReasoningEfforts;
  const sortOrder = typeof ui.sortOrder === "number" ? ui.sortOrder : 100;
  const familyLabel =
    typeof ui.familyLabel === "string" && ui.familyLabel.trim()
      ? ui.familyLabel.trim()
      : undefined;

  return {
    family: inferModelFamily(model),
    familyLabel,
    ...getModelNameParts(model, model.modelId || model.name, ui),
    sortOrder,
    supportedControls: getExplicitSupportedControls(ui),
    reasoningEffortsDeclared: Array.isArray(reasoningEfforts),
    supportedReasoningEfforts: getSupportedReasoningEfforts(ui),
    defaultReasoningEffort:
      typeof defaultReasoningEffort === "string"
        ? normalizeModelOptionValue("reasoning", defaultReasoningEffort)
        : undefined,
  };
}

export function getControlsForModel(
  model: UnifiedModel | null,
): ModelControlConfig[] {
  if (!model) return [];
  const metadata = getModelUiMetadata(model);
  const familyConfig = getFamilyConfig(metadata.family, metadata.familyLabel);
  const familyControls =
    (metadata.reasoningEffortsDeclared ||
      metadata.defaultReasoningEffort !== undefined) &&
    !familyConfig.controls.some((control) => control.id === "reasoning")
      ? [OPENAI_RESPONSES_CONTROLS[0], ...familyConfig.controls]
      : familyConfig.controls;
  const controls = familyControls
    .filter((control) => {
      if ((control.scope ?? "family") === "family") return true;
      return metadata.supportedControls.has(control.id);
    })
    .flatMap((control) => {
      if (control.id !== "reasoning") return [control];
      if (metadata.reasoningEffortsDeclared) {
        const options = isModelInterfaceModel(model)
          ? modelInterfaceReasoningOptions(metadata.supportedReasoningEfforts)
          : metadata.supportedReasoningEfforts.map((value, index) => {
              const standardOption = control.options.find(
                (option) => option.value === value,
              );
              return standardOption
                ? { ...standardOption, order: (index + 1) * 10 }
                : {
                    ...modelInterfaceReasoningOptions([value])[0],
                    order: (index + 1) * 10,
                  };
            });
        if (options.length === 0) return [];
        const configuredDefault = metadata.defaultReasoningEffort;
        const defaultValue =
          configuredDefault &&
          options.some((option) => option.value === configuredDefault)
            ? configuredDefault
            : options.some((option) => option.value === control.defaultValue)
              ? control.defaultValue
              : options[0].value;
        return [
          {
            ...control,
            defaultValue,
            options,
          },
        ];
      }

      const supportedValues = new Set(metadata.supportedReasoningEfforts);
      const options = control.options.filter((option) => {
        if (supportedValues.size > 0) return supportedValues.has(option.value);
        return !["max", "ultra"].includes(option.value);
      });
      const configuredDefault = metadata.defaultReasoningEffort;
      const defaultValue = options.some(
        (option) => option.value === configuredDefault,
      )
        ? configuredDefault
        : options.some((option) => option.value === control.defaultValue)
          ? control.defaultValue
          : options[0]?.value;
      return [
        {
          ...control,
          defaultValue: defaultValue ?? control.defaultValue,
          options,
        },
      ];
    });

  if (metadata.reasoningEffortsDeclared) return controls;

  const existingReasoning = controls.find(
    (control) => control.id === "reasoning",
  );
  const reasoningControl = existingReasoning ?? OPENAI_RESPONSES_CONTROLS[0];
  const catalogReasoning = resolveModelCatalogReasoning(model);
  if (!catalogReasoning) return controls;
  const catalogOptions = modelInterfaceReasoningOptions(
    catalogReasoning.efforts,
  );
  if (catalogOptions.length === 0) return controls;
  const catalogDefault =
    metadata.defaultReasoningEffort &&
    catalogOptions.some(
      (option) => option.value === metadata.defaultReasoningEffort,
    )
      ? metadata.defaultReasoningEffort
      : catalogReasoning.defaultEffort &&
          catalogOptions.some(
            (option) => option.value === catalogReasoning.defaultEffort,
          )
        ? catalogReasoning.defaultEffort
        : catalogOptions.some(
              (option) => option.value === reasoningControl.defaultValue,
            )
          ? reasoningControl.defaultValue
          : catalogOptions[0].value;
  const catalogControl = {
    ...reasoningControl,
    defaultValue: catalogDefault,
    options: catalogOptions,
  };
  return existingReasoning
    ? controls.map((control) =>
        control.id === "reasoning" ? catalogControl : control,
      )
    : [...controls, catalogControl];
}

export function getModelDisplayLabel(
  model: UnifiedModel | null,
  options: ModelOptions = {},
  resolveLabel?: LabelResolver,
): string {
  if (!model) return "";

  const metadata = getModelUiMetadata(model);
  const controls = getControlsForModel(model);
  const controlLabels = controls
    .filter((control) => control.includeInLabel !== "never")
    .map((control) => {
      const selected = selectedControlValue(control, options);
      if (
        control.includeInLabel === "whenNonDefault" &&
        selected === control.defaultValue
      ) {
        return "";
      }
      return resolveOptionSummaryLabel(
        control.options.find((option) => option.value === selected),
        resolveLabel,
      );
    })
    .filter(Boolean);

  return [formatModelName(metadata), ...controlLabels].join(' ')
}

function resolveOptionLabel(
  option: ModelControlOption | undefined,
  resolveLabel?: LabelResolver,
): string {
  if (!option) return "";
  return option.labelKey && resolveLabel
    ? resolveLabel(option.labelKey, option.label)
    : option.label;
}

function resolveOptionSummaryLabel(
  option: ModelControlOption | undefined,
  resolveLabel?: LabelResolver,
): string {
  if (!option) return "";
  return option.summaryLabel || resolveOptionLabel(option, resolveLabel);
}

function selectedControlValue(
  control: ModelControlConfig,
  options: ModelOptions,
): string {
  const value =
    control.id === 'reasoning' && options.reasoning === 'persistent'
      ? options.reasoningBeforePersistent
      : options[control.id]
  const selected = normalizeModelOptionValue(control.id, value)
  return control.options.some((option) => option.value === selected)
    ? selected!
    : control.defaultValue;
}

function presetReasoning(options: ModelOptions): string | undefined {
  const intent = options[MODEL_SELECTION_OPTION];
  return intent && intent !== 'model' && options.reasoning !== 'persistent'
    ? normalizeModelOptionValue("reasoning", options.reasoning)
    : undefined;
}

export function getSelectedReasoningOption(
  model: UnifiedModel | null,
  options: ModelOptions,
  controls?: ModelControlConfig[],
): ModelControlOption | undefined {
  if (options.reasoning === 'persistent' && supportsPersistentMode(model)) {
    return reasoningOption('persistent')
  }
  const preset = presetReasoning(options);
  if (preset) return reasoningOption(preset);
  const control = (controls ?? getControlsForModel(model)).find(
    candidate => candidate.id === 'reasoning'
  )
  if (!control) return
  const selected = selectedControlValue(control, options)
  return control.options.find(option => option.value === selected)
}

export function getSelectedModelDisplayLabel(
  model: UnifiedModel | null,
  options: ModelOptions = {},
  resolveLabel?: LabelResolver,
  includeProvider = true,
): string {
  if (!model) return "";

  const metadata = getModelUiMetadata(model);
  const controls = getControlsForModel(model)
  const controlLabels = controls
    .filter(control => control.id !== 'reasoning')
    .map((control) => {
      const selected = selectedControlValue(control, options);
      if (
        control.includeInLabel === "whenNonDefault" &&
        selected === control.defaultValue
      ) {
        return "";
      }
      if (control.includeInLabel === "never") {
        return "";
      }
      return resolveOptionSummaryLabel(
        control.options.find((option) => option.value === selected),
        resolveLabel,
      );
    })
    .filter(Boolean);

  const providerLabel = includeProvider
    ? modelConfigString(model, "harnessProviderLabel")
    : "";
  const modelLabel = formatModelName(metadata)
  return [
    providerLabel ? `${providerLabel} · ${modelLabel}` : modelLabel,
    resolveOptionSummaryLabel(
      getSelectedReasoningOption(model, options, controls),
      resolveLabel,
    ),
    ...controlLabels,
  ]
    .filter(Boolean)
    .join(" ");
}

export function getDefaultModelOptions(
  model: UnifiedModel | null,
): ModelOptions {
  if (!model) return {};
  return Object.fromEntries(
    getControlsForModel(model)
      .filter((control) => control.persistDefault !== false)
      .map((control) => [control.id, control.defaultValue]),
  );
}

export function normalizeModelOptions(
  model: UnifiedModel | null,
  options: ModelOptions,
): ModelOptions {
  if (!model) return {};
  const normalized = Object.fromEntries(
    getControlsForModel(model)
      .filter(
        (control) =>
          control.persistDefault !== false || options[control.id] !== undefined,
      )
      .map((control) => [control.id, selectedControlValue(control, options)]),
  );
  // The composer selects the Codex turn mode independently of model family.
  if (
    options.collaborationMode === "plan" ||
    options.collaborationMode === "default"
  ) {
    normalized.collaborationMode = options.collaborationMode;
  }
  const permissionMode = options.permissionMode;
  if (
    permissionMode === "read-only" ||
    permissionMode === "workspace-write" ||
    permissionMode === "full-access"
  ) {
    const supportedPermissionModes = restrictedRuntimePermissionModes(model);
    if (
      !supportedPermissionModes ||
      supportedPermissionModes.includes(permissionMode)
    ) {
      normalized.permissionMode = permissionMode;
    }
  }
  if (options[RUNTIME_COMMAND_APPROVAL_OPTION] !== undefined) {
    normalized[RUNTIME_COMMAND_APPROVAL_OPTION] =
      runtimeCommandApprovalMode(options);
  }
  if (options[MODEL_SELECTION_OPTION]) {
    normalized[MODEL_SELECTION_OPTION] = options[MODEL_SELECTION_OPTION];
  }
  const presetEffort = presetReasoning(options);
  if (presetEffort) normalized.reasoning = presetEffort;
  if (options.reasoning === 'persistent' && supportsPersistentMode(model)) {
    if (normalized.reasoning) normalized.reasoningBeforePersistent = normalized.reasoning
    normalized.reasoning = 'persistent'
  }
  // Native task routing is execution identity, not a model-picker control.
  if (model.type === "runtime" && options.runnerModelProvider) {
    normalized.runnerModelProvider = options.runnerModelProvider;
  }
  return normalized;
}

function regionPriority(region?: string): number {
  if (region === "intranet") return 0;
  if (region === "public") return 1;
  if (region === "overseas") return 2;
  return 3;
}

function extractVersionParts(label: string): number[] {
  return [...label.matchAll(/\d+/g)].map((match) =>
    Number.parseInt(match[0], 10),
  );
}

function compareVersionDesc(leftLabel: string, rightLabel: string): number {
  const leftParts = extractVersionParts(leftLabel);
  const rightParts = extractVersionParts(rightLabel);
  const maxLength = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < maxLength; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) return rightPart - leftPart;
  }

  return 0;
}

function codexVariantOrder(label: string): number {
  const normalized = label.toLowerCase();
  if (/\bastra\b/.test(normalized)) return 0;
  if (/\bsol\b/.test(normalized)) return 1;
  if (/\bterra\b/.test(normalized)) return 2;
  if (/\bluna\b/.test(normalized)) return 3;
  return 4;
}

function compareCodexPickerModels(
  leftModel: UnifiedModel,
  rightModel: UnifiedModel,
): number {
  const left = getModelUiMetadata(leftModel);
  const right = getModelUiMetadata(rightModel);
  return (
    compareVersionDesc(left.modelLabel, right.modelLabel) ||
    codexVariantOrder(left.modelLabel) - codexVariantOrder(right.modelLabel) ||
    left.sortOrder - right.sortOrder ||
    left.modelLabel.localeCompare(right.modelLabel)
  );
}

export function groupModelsByFamily(models: UnifiedModel[], includeHidden = false) {
  const groups = new Map<
    string,
    { models: UnifiedModel[]; familyLabel?: string }
  >();
  for (const model of models) {
    const metadata = getModelUiMetadata(model);
    const family = metadata.family;
    if (!includeHidden && HIDDEN_MODEL_FAMILIES.has(family)) continue;
    const group = groups.get(family);
    if (group) {
      group.models.push(model);
      group.familyLabel ??= metadata.familyLabel;
    } else {
      groups.set(family, { models: [model], familyLabel: metadata.familyLabel });
    }
  }

  return [...groups.entries()]
    .map(([familyId, group]) => ({
      config: getFamilyConfig(familyId, group.familyLabel),
      models:
        familyId === "codex-official"
          ? [...group.models].sort(compareCodexPickerModels)
          : familyId === "codex-provider" ||
              familyId.startsWith("codex-provider:")
            ? group.models
            : [...group.models].sort((a, b) => {
                const left = getModelUiMetadata(a);
                const right = getModelUiMetadata(b);
                return (
                  regionPriority(left.region) - regionPriority(right.region) ||
                  compareVersionDesc(left.modelLabel, right.modelLabel) ||
                  left.sortOrder - right.sortOrder ||
                  left.modelLabel.localeCompare(right.modelLabel)
                );
              }),
    }))
    .sort((a, b) => {
      const normalizedLeft = familyOrderValue(a.config.id, a.config.order);
      const normalizedRight = familyOrderValue(b.config.id, b.config.order);
      return (
        normalizedLeft - normalizedRight ||
        a.config.label.localeCompare(b.config.label)
      );
    });
}

export function isSupportedModelFamily(model: UnifiedModel): boolean {
  return Boolean(model.name);
}
