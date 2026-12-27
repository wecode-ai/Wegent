import type { ModelOptions, UnifiedModel } from "@wegent/chat-core/models";

export type ModelSelectorCloseReason = "dismiss" | "selection";

export interface ParallelModelSelection {
  maxModels: number;
  eligibleKeys: ReadonlySet<string>;
  selectedKeys: ReadonlySet<string>;
  unavailableModels: readonly UnifiedModel[];
  onToggle(model: UnifiedModel, checked: boolean): void;
}

export interface ModelSelectorProps {
  field?: {
    value: string
    /** Keep the domain catalog's order when it defines the default or has no families. */
    grouped?: boolean
    isCloud?(model: UnifiedModel): boolean
    getValue(model: UnifiedModel): string
    getLabel?(model: UnifiedModel): string
    placeholder?: string
    defaultOption?: { label: string; value: string; testId?: string }
    optionTestId?(model: UnifiedModel): string | undefined
  }
  models: UnifiedModel[];
  /** Stable option identifiers are separate from catalog names and labels. */
  getModelOptionId?: (model: UnifiedModel) => string;
  selectedModel: UnifiedModel | null;
  selectedModelOptions: ModelOptions;
  parallelSelection?: ParallelModelSelection;
  nextTurn?: boolean;
  disabled: boolean;
  emptyTriggerLabel?: string;
  onSelectModel: (model: UnifiedModel | null) => boolean | void;
  onSelectModelAndOptions?: (
    model: UnifiedModel,
    options: ModelOptions,
  ) => boolean | void;
  onSelectModelOption?: (optionId: string, value: string) => void;
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void;
  onOpenChange?: (
    open: boolean,
    closeReason?: ModelSelectorCloseReason,
  ) => void;
  openSignal?: number;
  menuPlacement?: "above" | "below";
  menuAlign?: "start" | "end";
  buttonClassName?: string;
  buttonTestId?: string;
  buttonAriaLabel?: string;
  menuClassName?: string;
  maxClosedWidth?: number;
}
