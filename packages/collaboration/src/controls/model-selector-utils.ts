import {
  type ModelControlConfig,
  getControlsForModel,
  isCodexOfficialModel,
  isModelPickerDefault,
  isSameModelSelection,
  modelSelectionKey,
  normalizeModelOptionValue,
  supportsPersistentMode,
} from "./model-ui";
import type {
  ModelCompatibilityDisabledReason,
  ModelOptions,
  UnifiedModel,
} from "@wegent/chat-core/models";

/** Keep host identities outside the display model, even for same-name options. */
export function modelFieldCatalog<T>(
  items: readonly T[],
  getModel: (item: T) => UnifiedModel,
  getKey: (item: T, index: number) => string
) {
  const catalog = createModelFieldCatalog(getModel, getKey)
  items.forEach(catalog.add)
  return catalog
}

export function createModelFieldCatalog<T>(
  getModel: (item: T) => UnifiedModel,
  getKey: (item: T, index: number) => string
) {
  const models: UnifiedModel[] = []
  const byKey = new Map<string, UnifiedModel>()
  const byModel = new Map<UnifiedModel, { item: T; index: number; key: string }>()
  function add(item: T) {
    const index = models.length
    const model = getModel(item)
    const key = getKey(item, index)
    models.push(model)
    byKey.set(key, model)
    byModel.set(model, { item, index, key })
  }
  return { add, models, byKey, byModel, getValue: (model: UnifiedModel) => byModel.get(model)!.key }
}

interface ModelCatalogIndex {
  byKey: ReadonlyMap<string, UnifiedModel>
  persistentModels: UnifiedModel[]
}

// Share the same immutable catalog snapshot across task resolution, the picker and slash commands.
const catalogIndexes = new WeakMap<readonly UnifiedModel[], ModelCatalogIndex>()

export function modelCatalogIndex(models: readonly UnifiedModel[]): ModelCatalogIndex {
  const cached = catalogIndexes.get(models)
  if (cached) return cached
  const byKey = new Map<string, UnifiedModel>()
  const persistentModels: UnifiedModel[] = []
  for (const model of models) {
    const key = modelSelectionKey(model)
    if (byKey.has(key)) continue
    byKey.set(key, model)
    if (!model.compatibilityDisabled && supportsPersistentMode(model)) persistentModels.push(model)
  }
  const index = { byKey, persistentModels }
  catalogIndexes.set(models, index)
  return index
}

export function isVisibleModelSelectorControl(
  control: ModelControlConfig,
): boolean {
  return control.id !== "collaborationMode";
}

export function isCodexDefaultModel(model: UnifiedModel | null): boolean {
  return Boolean(
    model &&
    isCodexOfficialModel(model) &&
    model.config?.codexIsDefault === true,
  );
}

export interface ModelPowerSetting {
  id: string;
  model: UnifiedModel;
  reasoningEffort?: string;
}

export interface ModelPowerPreset {
  key: string;
  name: string;
  label: string;
  description?: string;
  owner: UnifiedModel;
  settings: ModelPowerSetting[];
  isDefault: boolean;
}

export function modelPowerOptions(
  setting: ModelPowerSetting,
  options: ModelOptions = {},
): ModelOptions {
  const nextOptions = { ...options };
  delete nextOptions.reasoning;
  delete nextOptions.reasoningBeforePersistent
  if (setting.reasoningEffort !== undefined) {
    nextOptions.reasoning = setting.reasoningEffort;
  }
  return nextOptions;
}

const PRIMARY_POWER_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

interface SliderModelConfig {
  model?: string;
  modelName?: string;
  modelType?: string;
  namespace?: string;
  resourceUserId?: number;
  reasoningEffort?: string;
  reasoningEfforts?: string[];
  reasoning_effort?: string;
}

interface SliderPresetConfig {
  name?: string;
  label?: string;
  description?: string;
  models?: SliderModelConfig[];
}

interface SliderModelsConfig {
  defaultPreset?: string;
  presets?: SliderPresetConfig[];
}

function normalizedModelId(model: UnifiedModel): string {
  return (model.modelId || model.name).trim().toLowerCase();
}

function reasoningEfforts(model: UnifiedModel): Set<string> {
  const control = getControlsForModel(model).find(
    (candidate) => candidate.id === "reasoning",
  );
  return new Set(control?.options.map((option) => option.value) ?? []);
}

function modelPowerSetting(
  model: UnifiedModel,
  reasoningEffort?: string,
): ModelPowerSetting {
  return {
    id: reasoningEffort
      ? `${normalizedModelId(model)}:${reasoningEffort}`
      : normalizedModelId(model),
    model,
    reasoningEffort,
  };
}

function sliderModelsConfig(model: UnifiedModel): SliderModelsConfig | null {
  const ui =
    model.config?.ui &&
    typeof model.config.ui === "object" &&
    !Array.isArray(model.config.ui)
      ? (model.config.ui as Record<string, unknown>)
      : {};
  const configured = ui.sliderModelsConfig ?? model.config?.sliderModelsConfig;
  if (
    !configured ||
    typeof configured !== "object" ||
    Array.isArray(configured)
  ) {
    return null;
  }
  return configured as SliderModelsConfig;
}

function matchesSliderModelConfig(
  model: UnifiedModel,
  config: SliderModelConfig,
): boolean {
  const reference = config.modelName ?? config.model;
  if (
    typeof reference !== "string" ||
    !reference.trim() ||
    ![model.name, model.modelId].some(
      (candidate) =>
        candidate?.trim().toLowerCase() === reference.trim().toLowerCase(),
    )
  ) {
    return false;
  }
  if (config.modelType && config.modelType !== model.type) return false;
  if (config.namespace && config.namespace !== model.namespace) return false;
  if (
    config.resourceUserId !== undefined &&
    config.resourceUserId !== model.resourceUserId
  ) {
    return false;
  }
  return true;
}

function configuredPowerPresets(
  models: UnifiedModel[],
  configOwner: UnifiedModel,
): ModelPowerPreset[] {
  const configured = sliderModelsConfig(configOwner);
  if (!Array.isArray(configured?.presets)) return [];
  const defaultPreset = configured.defaultPreset?.trim();
  const seenNames = new Set<string>();

  return configured.presets.flatMap((preset) => {
    if (!preset || typeof preset !== "object" || Array.isArray(preset)) {
      return [];
    }
    const name = preset.name?.trim();
    if (!name || seenNames.has(name) || !Array.isArray(preset.models))
      return [];
    seenNames.add(name);

    const settings: ModelPowerSetting[] = [];
    for (const config of preset.models) {
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        continue;
      }
      const model = models.find(
        (candidate) =>
          !candidate.compatibilityDisabled &&
          matchesSliderModelConfig(candidate, config),
      );
      if (!model) continue;
      if (
        config.reasoningEfforts === undefined &&
        config.reasoningEffort === undefined &&
        config.reasoning_effort === undefined
      ) {
        settings.push(modelPowerSetting(model));
        continue;
      }
      const configuredEfforts = Array.isArray(config.reasoningEfforts)
        ? config.reasoningEfforts
        : typeof config.reasoningEffort === "string"
          ? [config.reasoningEffort]
          : typeof config.reasoning_effort === "string"
            ? [config.reasoning_effort]
            : [];
      for (const configuredEffort of configuredEfforts) {
        const effort = normalizeModelOptionValue("reasoning", configuredEffort);
        if (!effort || effort === 'persistent') continue
        settings.push(modelPowerSetting(model, effort));
      }
    }
    if (settings.length === 0) return [];

    return [
      {
        key: `${configOwner.type}:${configOwner.name}:${name}`,
        name,
        label: preset.label?.trim() || name,
        description: preset.description?.trim() || undefined,
        owner: configOwner,
        settings,
        isDefault: name === defaultPreset,
      },
    ];
  });
}

function fallbackCodexPowerSettings(
  models: UnifiedModel[],
): ModelPowerSetting[] {
  const officialModels = models.filter(
    (model) => !model.compatibilityDisabled && isCodexOfficialModel(model),
  );
  const primaryModel =
    officialModels.find((model) => model.config?.codexIsDefault === true) ??
    officialModels[0];
  if (!primaryModel) return [];

  const primarySettings = PRIMARY_POWER_EFFORTS.map((effort) =>
    modelPowerSetting(primaryModel, effort),
  );
  const secondaryModel = officialModels.find(
    (model) =>
      !isSameModelSelection(model, primaryModel) &&
      /(?:^|[-\s])luna(?:$|[-\s])/i.test(normalizedModelId(model)),
  );
  if (!secondaryModel) return primarySettings;

  const secondaryControl = getControlsForModel(secondaryModel).find(
    (control) => control.id === "reasoning",
  );
  const secondaryEfforts = reasoningEfforts(secondaryModel);
  const secondaryEffort =
    secondaryControl?.defaultValue &&
    secondaryEfforts.has(secondaryControl.defaultValue)
      ? secondaryControl.defaultValue
      : secondaryEfforts.has("high")
        ? "high"
        : secondaryControl?.options[0]?.value;

  return secondaryEffort
    ? [modelPowerSetting(secondaryModel, secondaryEffort), ...primarySettings]
    : primarySettings;
}

export function getModelPowerSettings(
  models: UnifiedModel[],
  defaultModel?: UnifiedModel | null,
): ModelPowerSetting[] {
  return getModelPowerPresets(models, defaultModel)[0]?.settings ?? [];
}

export function getModelPowerPresets(
  models: UnifiedModel[],
  defaultModel?: UnifiedModel | null,
): ModelPowerPreset[] {
  const hasConfiguredPresets = models.some((model) =>
    Array.isArray(sliderModelsConfig(model)?.presets),
  );
  const configured = models.flatMap((model) =>
    configuredPowerPresets(models, model),
  );
  if (configured.length > 0) {
    const hasExplicitDefault = configured.some((preset) => preset.isDefault);
    return configured.map((preset, index) => ({
      ...preset,
      isDefault:
        preset.isDefault ||
        (!hasExplicitDefault &&
          index === 0 &&
          Boolean(
            defaultModel && isSameModelSelection(preset.owner, defaultModel),
          )),
    }));
  }
  if (hasConfiguredPresets) return [];

  const owner = models.find((model) => isModelPickerDefault(model));
  const settings = fallbackCodexPowerSettings(models);
  return owner && settings.length > 0
    ? [
        {
          key: `${owner.type}:${owner.name}:recommended`,
          name: "recommended",
          label: "推荐",
          owner,
          settings,
          isDefault: true,
        },
      ]
    : [];
}

export function isSelectedPowerSetting(
  setting: ModelPowerSetting,
  selectedModel: UnifiedModel | null,
  reasoningEffort?: string,
): boolean {
  return Boolean(
    selectedModel &&
    isSameModelSelection(selectedModel, setting.model) &&
    (setting.reasoningEffort === undefined ||
      normalizeModelOptionValue("reasoning", reasoningEffort) ===
        setting.reasoningEffort),
  );
}

export function isSingleModelReasoningPreset(
  powerSettings: readonly ModelPowerSetting[],
): boolean {
  if (powerSettings.length === 0) return false;
  const firstModel = powerSettings[0].model;
  return powerSettings.every(
    (setting) =>
      setting.reasoningEffort !== undefined &&
      isSameModelSelection(setting.model, firstModel),
  );
}

export function findSelectedPowerSetting(
  powerSettings: ModelPowerSetting[],
  selectedModel: UnifiedModel | null,
  selectedModelOptions: ModelOptions,
): ModelPowerSetting | undefined {
  const selectedReasoningValue =
    (selectedModelOptions.reasoning === "persistent"
      ? selectedModelOptions.reasoningBeforePersistent
      : selectedModelOptions.reasoning) ??
    getControlsForModel(selectedModel).find(
      (control) => control.id === "reasoning",
    )?.defaultValue;
  return (
    powerSettings.find(
      (setting) =>
        setting.reasoningEffort !== undefined &&
        isSelectedPowerSetting(setting, selectedModel, selectedReasoningValue),
    ) ??
    powerSettings.find((setting) =>
      isSelectedPowerSetting(setting, selectedModel, selectedReasoningValue),
    ) ??
    (selectedModelOptions.reasoning === "persistent"
      ? powerSettings.find((setting) =>
          isSameModelSelection(setting.model, selectedModel),
        )
      : undefined)
  );
}

export function selectedControlOption(
  control: ModelControlConfig,
  options: ModelOptions,
) {
  const requestedValue = normalizeModelOptionValue(
    control.id,
    options[control.id],
  );
  return (
    control.options.find((option) => option.value === requestedValue) ??
    control.options.find((option) => option.value === control.defaultValue) ??
    control.options[0]
  );
}

export function desktopFastModeState(
  control: ModelControlConfig | undefined,
  options: ModelOptions,
) {
  const selectedValue = control
    ? selectedControlOption(control, options)?.value
    : undefined;
  const available = Boolean(
    control?.options.some((option) => option.value === "fast") &&
    control.options.some((option) => option.value === "standard"),
  );
  return {
    available,
    enabled: selectedValue === "fast",
    nextValue: selectedValue === "fast" ? "standard" : "fast",
  };
}

export function modelCompatibilityDisabledMessage(
  reason: ModelCompatibilityDisabledReason | undefined,
  resolveLabel: (key: string, fallback: string) => string,
): string {
  if (reason === "missing_current_runtime_family") {
    return resolveLabel(
      "workbench.model_disabled_missing_current_runtime_family",
      "Current model is missing runtime.family",
    );
  }
  if (reason === "missing_target_runtime_family") {
    return resolveLabel(
      "workbench.model_disabled_missing_target_runtime_family",
      "This model is missing runtime.family",
    );
  }
  if (reason === "unavailable") {
    return resolveLabel(
      "workbench.model_disabled_unavailable",
      "This model is unavailable",
    );
  }
  return resolveLabel(
    "workbench.model_disabled_runtime_family_mismatch",
    "Incompatible with the current model protocol",
  );
}

export function modelSource(model: UnifiedModel) {
  if (isCodexOfficialModel(model)) return 'account'
  if (model.provider !== 'local') return 'cloud'
  const family = model.runtime?.family
  return family === 'acp' || family === 'claude_code' ? 'executor' : 'custom'
}

export function isCloudModel(model: UnifiedModel): boolean {
  return modelSource(model) === 'cloud'
}

export function reasoningLevelCount(model: UnifiedModel) {
  return getControlsForModel(model).find(control => control.id === 'reasoning')?.options.length ?? 0
}

export function modelProviderId(
  model: UnifiedModel | null,
): string | undefined {
  const providerId =
    model?.config?.providerInstanceId ?? model?.config?.codexProviderId;
  return typeof providerId === "string" ? providerId : undefined;
}
