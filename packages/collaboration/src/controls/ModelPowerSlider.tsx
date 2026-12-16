import { useCallback, useMemo } from "react";
import type { CollaborationTranslate } from "../i18n";
import {
  getControlsForModel,
  getModelDisplayLabel,
  isSameModelSelection,
} from "./model-ui";
import { reasoningOption } from "./model-reasoning";
import type { ModelOptions, UnifiedModel } from "@wegent/chat-core/models";
import { ReasoningSlider } from "./ReasoningSlider";
import {
  type ModelPowerSetting,
  findSelectedPowerSetting,
  isSingleModelReasoningPreset,
  modelPowerOptions,
} from "./model-selector-utils";

interface ModelPowerSliderProps {
  translate: CollaborationTranslate;
  powerSettings: ModelPowerSetting[];
  singleModelReasoningPreset?: boolean;
  selectedModel: UnifiedModel | null;
  selectedModelOptions: ModelOptions;
  onSelectModel: (model: UnifiedModel | null) => boolean | void;
  onSelectModelAndOptions?: (
    model: UnifiedModel,
    options: ModelOptions,
  ) => void;
  onSelectModelOption: (optionId: string, value: string) => void;
  onPreviewStep?: (settingId: string) => void;
  onInteractionChange?: (interacting: boolean) => void;
  compact?: boolean;
  accentPulse?: boolean;
  describedBy?: string;
}

export function ModelPowerSlider({
  translate: t,
  powerSettings,
  singleModelReasoningPreset: providedSingleModelReasoningPreset,
  selectedModel,
  selectedModelOptions,
  onSelectModel,
  onSelectModelAndOptions,
  onSelectModelOption,
  onPreviewStep,
  onInteractionChange,
  compact = false,
  accentPulse = false,
  describedBy,
}: ModelPowerSliderProps) {
  const resolveLabel = useCallback(
    (key: string, fallback: string) => t(key, fallback),
    [t],
  );
  const selectedPowerSetting = findSelectedPowerSetting(
    powerSettings,
    selectedModel,
    selectedModelOptions,
  );
  const singleModelReasoningPreset = useMemo(
    () =>
      providedSingleModelReasoningPreset ??
      isSingleModelReasoningPreset(powerSettings),
    [powerSettings, providedSingleModelReasoningPreset],
  );
  const steps = useMemo(
    () =>
      powerSettings.map((setting, index) => {
        const targetReasoningControl = getControlsForModel(setting.model).find(
          (candidate) => candidate.id === "reasoning",
        );
        const targetReasoningOption =
          targetReasoningControl?.options.find(
            (option) => option.value === setting.reasoningEffort,
          ) ??
          (setting.reasoningEffort
            ? reasoningOption(setting.reasoningEffort)
            : undefined);
        const reasoningLabel = targetReasoningOption
          ? targetReasoningOption.labelKey
            ? resolveLabel(
                targetReasoningOption.labelKey,
                targetReasoningOption.label,
              )
            : targetReasoningOption.label
          : setting.reasoningEffort;
        const tickLabel = singleModelReasoningPreset
          ? reasoningLabel
          : index === 0
            ? resolveLabel("workbench.reasoning_faster", "更快")
            : index === powerSettings.length - 1
              ? resolveLabel("workbench.reasoning_smarter", "更智能")
              : undefined;
        return {
          value: setting.id,
          label: [
            getModelDisplayLabel(setting.model, {}, resolveLabel),
            reasoningLabel,
          ]
            .filter(Boolean)
            .join(" "),
          tickLabel,
          dataTestId: `model-power-setting-${setting.id.replace(/[^a-z0-9]+/giu, "-")}`,
          ultra: setting.reasoningEffort === "ultra",
        };
      }),
    [powerSettings, resolveLabel, singleModelReasoningPreset],
  );
  const selectPowerSetting = useCallback(
    (settingId: string) => {
      const setting = powerSettings.find(
        (candidate) => candidate.id === settingId,
      );
      if (!setting) return;

      if (
        isSameModelSelection(setting.model, selectedModel) &&
        setting.reasoningEffort !== undefined
      ) {
        onSelectModelOption("reasoning", setting.reasoningEffort);
        return;
      }
      const nextOptions = modelPowerOptions(setting, selectedModelOptions);
      if (onSelectModelAndOptions) {
        onSelectModelAndOptions(setting.model, nextOptions);
        return;
      }
      if (onSelectModel(setting.model) === false) return;
      if (setting.reasoningEffort !== undefined) {
        onSelectModelOption("reasoning", setting.reasoningEffort);
      }
    },
    [
      onSelectModel,
      onSelectModelAndOptions,
      onSelectModelOption,
      powerSettings,
      selectedModel,
      selectedModelOptions,
    ],
  );

  return (
    <ReasoningSlider
      translate={t}
      control={{
        id: "reasoning",
        label: t("workbench.model_picker_title", "Model"),
        defaultValue: steps[0]?.value ?? "",
        options: [],
      }}
      selectedModelOptions={selectedModelOptions}
      onSelectOption={onSelectModelOption}
      compact={compact}
      clearSubmenuOnHover={false}
      onInteractionChange={onInteractionChange}
      steps={steps.length > 0 ? steps : undefined}
      selectedStepValue={selectedPowerSetting?.id}
      onSelectStep={steps.length > 0 ? selectPowerSetting : undefined}
      onPreviewStep={steps.length > 0 ? onPreviewStep : undefined}
      accentPulse={accentPulse}
      describedBy={describedBy}
    />
  );
}
