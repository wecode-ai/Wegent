import type { UnifiedModel } from "../../models";
import type { ModelSelectionConfig } from "../../runtime-stream-types";

export function providerModelFromSnapshot(selection: ModelSelectionConfig): UnifiedModel | null {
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
  return null;
}
