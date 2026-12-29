import { Listbox } from '@ui-sdk/react/listbox'
import { Button as ControlButton } from '../markdown/Button'
import { createModelSelectorPopover } from './modelSelectorPopover'
import { controlOption } from './recipes'
import { keepFocus } from '@ui-sdk/core'
import { Popover, PopoverContent } from './Popover'
import { Check, Settings } from 'lucide-react'
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { useElementHeight } from '../dom-events'
import { ModelSelectorDesktopSources } from './ModelSelectorDesktopSources'
import { ModelSelectorEmptyState } from './ModelSelectorEmptyState'
import { ModelSelectorMobileControl } from './ModelSelectorMobileControl'
import {
  DesktopModelOption,
  ModelPresetOptions,
} from './ModelSelectorDesktopOptions'
import { RadioGroup } from './RadioGroup'
import {
  ParallelModelModeAction,
  ParallelModelOption,
} from './ModelSelectorParallelOptions'

import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { useCollaborationPortalTheme } from '../theme'
import { FastModeIcon } from './FastModeIcon'
import { MobileModelSelector } from './MobileModelSelector'
import {
  MODEL_SELECTOR_MAX_HEIGHT,
  MODEL_SELECTOR_VIEWPORT_MARGIN,
} from './model-selector-layout'
import type {
  ModelSelectorCloseReason,
  ModelSelectorProps,
} from './model-selector-types'
import {
  modelProviderId,
  isSelectedPowerSetting,
  modelCompatibilityDisabledMessage,
  modelPowerOptions,
} from './model-selector-utils'
import {
  MODEL_SELECTION_OPTION,
  getControlsForModel,
  getDefaultModelOptions,
  getModelDisplayLabel,
  getSelectedModelDisplayLabel,
  getModelUiMetadata,
  inferModelFamily,
  isSameModelSelection,
  modelSelectionKey,
  normalizeModelOptions,
  withoutPersistentMode,
  type ModelControlConfig,
} from './model-ui'
import styles from './ModelSelector.module.css'
import { ModelSelectorSimplePanel } from './ModelSelectorSimplePanel'
import { ModelSelectorTrigger } from './ModelSelectorTrigger'
import { useModelSelectorCatalog } from './useModelSelectorCatalog'
import { useModelSelectorControls } from './useModelSelectorControls'
import { useModelPresetSelection } from './useModelPresetSelection'

const MAIN_MENU_WIDTH = 320

type EmptyState = ReactNode | ((close: () => void) => ReactNode)

export type ModelSelectorHostProps = {
  translate: CollaborationTranslate
  isMobile: boolean
  hideProviderWhenClosed?: boolean
  persistentModeEnabled?: boolean
  shortcut?: string | null
  onOpenCloudConnections?: () => void
  onFlyoutOpenChange?: (open: boolean) => void
  getViewportRightBoundary?: (anchor: HTMLElement | null) => number
  subscribeViewportRightBoundary?: (
    anchor: HTMLElement | null,
    onUpdate: () => void,
  ) => (() => void) | undefined
  catalogNotice?: ReactNode
  preferredMenuWidth?: number
  closeOnModelSelect?: boolean
  showModelNameOnly?: boolean
  executionToolLabel?: string
  renderMenu?: (close: () => void, models: ReactNode) => ReactNode
} & (
  | { onOpenModelSettings: () => void; emptyState?: EmptyState }
  | { onOpenModelSettings?: undefined; emptyState: EmptyState }
)

export function ModelSelector({
  translate: t,
  isMobile,
  persistentModeEnabled = false,
  shortcut: modelSelectorShortcut,
  onOpenModelSettings,
  emptyState: emptyContent,
  catalogNotice,
  preferredMenuWidth = MAIN_MENU_WIDTH,
  closeOnModelSelect = false,
  showModelNameOnly = false,
  executionToolLabel,
  renderMenu,
  onOpenCloudConnections,
  onFlyoutOpenChange,
  getViewportRightBoundary,
  subscribeViewportRightBoundary,

  models,
  field: receivedField,
  getModelOptionId,
  selectedModel,
  hideProviderWhenClosed = false,
  selectedModelOptions: receivedOptions,
  parallelSelection,
  nextTurn = false,
  disabled,
  emptyTriggerLabel,
  onSelectModel,
  onSelectModelAndOptions,
  onSelectModelOption,
  onBlockedModelSelect,
  onOpenChange,
  openSignal,
  menuPlacement = 'above',
  menuAlign = 'end',
  buttonClassName = '',
  buttonTestId,
  buttonAriaLabel: buttonLabelOverride,
  menuClassName = '',
  maxClosedWidth,
}: ModelSelectorProps & ModelSelectorHostProps) {
  const field = receivedField && {
    ...receivedField,
    value: selectedModel ? receivedField.getValue(selectedModel) : receivedField.value,
    optionTestId: (model: UnifiedModel) =>
      receivedField.optionTestId?.(model) ??
      (buttonTestId ? buttonTestId + '-option-' + receivedField.getValue(model) : undefined),
  }
  const selectedModelOptions = persistentModeEnabled
    ? receivedOptions
    : withoutPersistentMode(receivedOptions)
  const portalTheme = useCollaborationPortalTheme()
  const desktopMenuId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [openTriggerWidth, setOpenTriggerWidth] = useState<number>()
  const menuPanelRef = useRef<HTMLDivElement>(null)
  const simplePanelRef = useRef<HTMLDivElement>(null)
  const advancedPanelRef = useRef<HTMLDivElement>(null)
  const [popover] = useState(createModelSelectorPopover)
  const renderedOpen = popover.getSnapshot().open
  const subscribePopover = useCallback(
    (listener: () => void) =>
      popover.subscribe(listener, {
        isMobile,
        disabled,
        openSignal,
        renderedOpen,
        onOpenChange(next, reason) {
          // A shorter selection must not pull a trailing-edge menu away from the pointer.
          if (next && !isMobile && menuAlign === 'end') {
            setOpenTriggerWidth(buttonRef.current?.offsetWidth || undefined)
          }
          onOpenChange?.(next, reason)
        },
        onFlyoutOpenChange,
      }),
    [
      popover,
      menuAlign,
      isMobile,
      disabled,
      openSignal,
      renderedOpen,
      onOpenChange,
      onFlyoutOpenChange,
    ],
  )
  const popoverState = useSyncExternalStore(
    subscribePopover,
    popover.getSnapshot,
    popover.getSnapshot,
  )
  const open = !disabled && popoverState.open
  const { mobileQuery, desktopView: desktopMenuView } = popoverState
  const setMobileQuery = popover.setMobileQuery
  const setDesktopMenuView = popover.setDesktopView
  const [desktopMenuWidth, setDesktopMenuWidth] = useState(preferredMenuWidth)
  const desktopMenuMaxHeight = MODEL_SELECTOR_MAX_HEIGHT
  useLayoutEffect(() => {
    if (!open || isMobile) return
    const updateWidth = () => {
      const available =
        getViewportRightBoundary?.(buttonRef.current) ?? window.innerWidth
      setDesktopMenuWidth(
        Math.min(
          preferredMenuWidth,
          Math.max(0, available - 2 * MODEL_SELECTOR_VIEWPORT_MARGIN),
        ),
      )
    }
    updateWidth()
    return subscribeViewportRightBoundary?.(buttonRef.current, updateWidth)
  }, [getViewportRightBoundary, isMobile, open, preferredMenuWidth, subscribeViewportRightBoundary])

  const [, setPowerSliderInteracting] = useState(false)
  const {
    familyGroups,
    desktopModels,
    defaultModel,
    powerPresets,
    choiceKey,
    resolveChoice,
  } = useModelSelectorCatalog(models, field, open)
  const {
    defaultPowerPreset,
    activePowerPreset,
    modelSelectionMode,
    defaultModelSelected,
    showFixedModelLabel,
    selectFixedMode,
    selectPresetMode,
  } = useModelPresetSelection(
    powerPresets,
    defaultModel,
    selectedModel,
    selectedModelOptions,
  )
  const powerSettings = activePowerPreset?.settings ?? []
  const hasRecommendedDefault = powerPresets.length > 0
  const selectedFamily = selectedModel
    ? inferModelFamily(selectedModel)
    : familyGroups[0]?.config.id
  const [activeFamilyId, setActiveFamilyId] = useState(selectedFamily ?? '')
  const displayedFamilyId =
    activeFamilyId || selectedFamily || familyGroups[0]?.config.id || ''
  const activeGroup =
    familyGroups.find((group) => group.config.id === displayedFamilyId) ??
    familyGroups[0]

  const closeMenu = useCallback(
    (reason: ModelSelectorCloseReason = 'dismiss') => {
      popover.close(reason)
      setPowerSliderInteracting(false)
    },
    [popover],
  )
  const menuContent = (models: ReactNode) =>
    renderMenu ? renderMenu(closeMenu, models) : models
  const closeSelection = useCallback(() => closeMenu('selection'), [closeMenu])
  const emptyState =
    typeof emptyContent === 'function'
      ? open && desktopModels.length === 0
        ? emptyContent(closeSelection)
        : null
      : emptyContent
  const openModelSettings = useCallback(() => {
    closeMenu()
    onOpenModelSettings?.()
  }, [closeMenu, onOpenModelSettings])
  const openCloudConnectionSettings = useCallback(() => {
    closeMenu()
    onOpenCloudConnections?.()
  }, [closeMenu, onOpenCloudConnections])
  const handleSelectModelOption = useCallback(
    (optionId: string, value: string) => {
      onSelectModelOption?.(optionId, value)
      if (isMobile) {
        closeMenu()
      }
    },
    [closeMenu, isMobile, onSelectModelOption],
  )
  const handleSelectModel = useCallback(
    (model: UnifiedModel | null) => {
      const selectionApplied = onSelectModel(model)
      if (isMobile && selectionApplied !== false) {
        closeMenu()
      }
      return selectionApplied
    },
    [closeMenu, isMobile, onSelectModel],
  )

  const activateMobileFamily = useCallback(
    (familyId: string) => {
      setActiveFamilyId((current) =>
        current === familyId ? current : familyId,
      )
    },
    [setActiveFamilyId],
  )

  const desktopMenuWrapperRef = useRef<HTMLDivElement>(null)

  const emptyModelLabel = t('workbench.no_models', 'No models available')
  const hideProvider = hideProviderWhenClosed && !open
  const defaultOption = field?.defaultOption
  const defaultSelected = defaultOption && field?.value === defaultOption.value
  const unselectedLabel = defaultSelected
    ? defaultOption.label
    : (field?.placeholder ??
      (models.length === 0
        ? (emptyTriggerLabel ?? emptyModelLabel)
        : t('workbench.model_picker_title', 'Select model')))
  const resolveControlLabel = useCallback(
    (key: string, fallback: string) => t(key, fallback),
    [t],
  )
  const getFieldLabel = field?.getLabel
  const selectedModelName = selectedModel
    ? (getFieldLabel?.(selectedModel) ??
      getModelDisplayLabel(selectedModel, {}, resolveControlLabel))
    : unselectedLabel
  const selectedModelLabel =
    selectedModel && !field
      ? getSelectedModelDisplayLabel(
          selectedModel,
          selectedModelOptions,
          (key, fallback) => t(key, fallback),
          !hideProvider && !executionToolLabel,
        )
      : selectedModelName
  const {
    controlsAboveFamilies,
    controlsBelowModels,
    reasoningControl,
    selectedModelSourceLabel,
    selectedReasoningLabel,
    highlightedLabel,
    fastModeState,
    persistentMode,
  } = useModelSelectorControls(
    selectedModel,
    selectedModelOptions,
    activeGroup?.config.controls,
    onSelectModelOption && handleSelectModelOption,
    onSelectModelAndOptions,
    persistentModeEnabled,
    t,
  )
  const hasSelectedModel = Boolean(selectedModel)
  const useModelPowerSlider =
    hasSelectedModel &&
    Boolean(onSelectModelOption) &&
    modelSelectionMode === 'default' &&
    powerSettings.length >= 2
  const advancedReasoningAvailable =
    Boolean(persistentMode) ||
    useModelPowerSlider ||
    (hasSelectedModel &&
      modelSelectionMode === 'model' &&
      (reasoningControl?.options.length ?? 0) >= 2)
  const parallelCount = parallelSelection?.selectedKeys.size ?? 0
  const parallelActive =
    Boolean(parallelSelection) &&
    (desktopMenuView === 'parallel' ||
      (desktopMenuView === 'initial' && parallelCount > 0))
  const singleModelMenuView = advancedReasoningAvailable ? 'simple' : 'advanced'
  const resolvedDesktopMenuView = parallelActive
    ? 'parallel'
    : desktopMenuView === 'advanced'
      ? 'advanced'
      : singleModelMenuView
  const parallelLabel =
    !isMobile && parallelCount > 0
      ? t('workbench.parallel_model_count', '{{count}} models in split view', {
          count: parallelCount + 1,
        })
      : undefined
  const compactLabel =
    showModelNameOnly && selectedModel
      ? highlightedLabel?.persistent
        ? `${getModelUiMetadata(selectedModel).modelLabel} ${highlightedLabel.text}`
        : getModelUiMetadata(selectedModel).modelLabel
      : selectedModelLabel
  const buttonLabel =
    parallelLabel ??
    (nextTurn
      ? t('workbench.next_turn_model', 'Next · {{model}}', {
          model: compactLabel,
        })
      : compactLabel)
  const tooltipLabel = [
    buttonLabelOverride ?? t('workbench.model_selector', 'Model selector'),
    executionToolLabel,
    selectedModel ? (showModelNameOnly && !nextTurn && !parallelLabel ? selectedModelLabel : buttonLabel) : null,
    fastModeState.enabled ? t('workbench.speed_fast', '快速') : null,
  ]
    .filter(Boolean)
    .join(', ')
  const buttonAriaLabel =
    hideProvider && !parallelLabel && selectedModelSourceLabel
      ? `${tooltipLabel}, ${selectedModelSourceLabel}`
      : tooltipLabel

  const isVisibleParallelModel = (model: UnifiedModel) =>
    isSameModelSelection(model, selectedModel) ||
    Boolean(parallelSelection?.eligibleKeys.has(modelSelectionKey(model)))

  function renderParallelModelOption(model: UnifiedModel, unavailable = false) {
    if (!parallelSelection) return null
    return (
      <ParallelModelOption
        key={modelSelectionKey(model)}
        model={model}
        testId={`workbench-parallel-model-${getModelOptionId?.(model) ?? model.modelId ?? model.name}`}
        label={getModelDisplayLabel(model, {}, resolveControlLabel)}
        primary={isSameModelSelection(model, selectedModel)}
        selected={parallelSelection.selectedKeys.has(modelSelectionKey(model))}
        unavailable={unavailable}
        limitReached={parallelCount + 1 >= parallelSelection.maxModels}
        translate={t}
        onToggle={parallelSelection.onToggle}
      />
    )
  }

  function renderDesktopModelOptions(modelsToRender: UnifiedModel[]) {
    if (parallelActive)
      return modelsToRender.map((model) => renderParallelModelOption(model))
    return modelsToRender.map((model) => {
      const selected =
        modelSelectionMode === 'model' &&
        selectedModel &&
        choiceKey(model) === choiceKey(selectedModel)
      return (
        <DesktopModelOption
          key={choiceKey(model)}
          model={model}
          choiceKey={choiceKey(model)}
          selected={Boolean(selected)}
          field={field}
          getModelOptionId={getModelOptionId}
          translate={t}
          selectedModelOptions={selectedModelOptions}
          showVariants={Boolean(onSelectModelOption)}
          onBlockedModelSelect={onBlockedModelSelect}
          selectDesktopModel={selectDesktopModel}
        />
      )
    })
  }

  function focusAdvancedChoice() {
    return (
      advancedPanelRef.current?.querySelector<HTMLElement>(
        '[role="listbox"], [role="checkbox"]:not([disabled]), [role="radio"][aria-checked="true"]',
      ) ??
      advancedPanelRef.current?.querySelector<HTMLElement>(
        '[role="radio"]:not([disabled])',
      ) ??
      undefined
    )
  }

  function focusPrimaryModelControl() {
    return (
      simplePanelRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled])',
      ) ?? focusAdvancedChoice()
    )
  }

  function openAdvancedModels() {
    setDesktopMenuView('advanced')
    keepFocus(focusAdvancedChoice)
  }

  function renderPowerPresetOptions(groupModels: UnifiedModel[]) {
    return (
      <ModelPresetOptions
        models={groupModels}
        presets={powerPresets}
        defaultKey={defaultPowerPreset?.key}
        selectedKey={defaultModelSelected ? activePowerPreset?.key : undefined}
        translate={t}
        onSelect={selectPowerPreset}
      />
    )
  }

  const defaultChoice = defaultOption && (
    <ControlButton
      variant="unstyled"
      data-testid={
        defaultOption.testId ??
        (buttonTestId && buttonTestId + '-option-' + defaultOption.value) ??
        'model-option-inherit'
      }
      data-value={defaultOption.value}
      aria-pressed={defaultSelected}
      className={cn(
        controlOption,
        'w-full shrink-0 hover:bg-muted focus-visible:bg-muted',
      )}
      onClick={() => {
        if (onSelectModel(null) !== false) closeMenu('selection')
      }}
    >
      <span className="min-w-0 flex-1 truncate text-left">
        {defaultOption.label}
      </span>
      {defaultSelected && <Check className="size-4 shrink-0" />}
    </ControlButton>
  )

  const ChoiceGroup = field ? Listbox<string> : RadioGroup
  const desktopSources = isMobile ? null : field?.grouped === false ? (
    renderDesktopModelOptions(desktopModels)
  ) : (
    <ModelSelectorDesktopSources
      translate={t}
      familyGroups={familyGroups}
      isVisible={parallelActive ? isVisibleParallelModel : undefined}
      renderPresets={
        parallelActive || !onSelectModelOption
          ? undefined
          : renderPowerPresetOptions
      }
      renderOptions={renderDesktopModelOptions}
    />
  )

  function renderMobileControlSection(control: ModelControlConfig) {
    return (
      <ModelSelectorMobileControl
        key={control.id}
        control={control}
        persistentMode={control.id === 'reasoning' ? persistentMode : undefined}
        options={selectedModelOptions}
        translate={t}
        onSelectOption={handleSelectModelOption}
      />
    )
  }

  function selectExplicitModel(model: UnifiedModel | null) {
    if (field || !model) return handleSelectModel(model)
    const baseOptions =
      selectedModel &&
      inferModelFamily(model) === inferModelFamily(selectedModel)
        ? selectedModelOptions
        : getDefaultModelOptions(model)
    const options = normalizeModelOptions(model, {
      ...baseOptions,
      [MODEL_SELECTION_OPTION]: 'model',
    })
    const applied = onSelectModelAndOptions
      ? onSelectModelAndOptions(model, options)
      : handleSelectModel(model)
    if (applied === false) return false
    if (!onSelectModelAndOptions)
      handleSelectModelOption(MODEL_SELECTION_OPTION, 'model')
    selectFixedMode()
    if (isMobile) closeMenu('selection')
    return applied
  }

  function selectDesktopModel(model: UnifiedModel) {
    if (selectExplicitModel(model) === false) {
      closeMenu('selection')
      return false
    }
    if (!onSelectModelOption || closeOnModelSelect) {
      closeMenu('selection')
      return true
    }
    setDesktopMenuView('simple')
    keepFocus(focusPrimaryModelControl)
    return true
  }

  function selectPowerPreset(preset: (typeof powerPresets)[number]) {
    const ownerReasoningControl = getControlsForModel(preset.owner).find(
      (control) => control.id === 'reasoning',
    )
    const selectedSetting =
      preset.settings.find((setting) =>
        isSelectedPowerSetting(
          setting,
          preset.owner,
          ownerReasoningControl?.defaultValue,
        ),
      ) ?? preset.settings[0]
    if (!selectedSetting) return
    const speedControl = getControlsForModel(selectedSetting.model).find(
      (control) => control.id === 'speed',
    )
    const defaultOptions = modelPowerOptions(selectedSetting, {
      [MODEL_SELECTION_OPTION]: preset.key,
      ...(speedControl?.defaultValue
        ? { speed: speedControl.defaultValue }
        : {}),
    })
    if (onSelectModelAndOptions) {
      if (
        onSelectModelAndOptions(selectedSetting.model, defaultOptions) === false
      ) {
        closeMenu('selection')
        return
      }
    } else {
      if (handleSelectModel(selectedSetting.model) === false) {
        closeMenu('selection')
        return
      }
      if (selectedSetting.reasoningEffort !== undefined) {
        handleSelectModelOption('reasoning', selectedSetting.reasoningEffort)
      }
      if (speedControl?.defaultValue) {
        handleSelectModelOption('speed', speedControl.defaultValue)
      }
    }
    if (!onSelectModelAndOptions)
      handleSelectModelOption(MODEL_SELECTION_OPTION, preset.key)
    selectPresetMode(preset)
    if (closeOnModelSelect) return closeMenu('selection')
    setDesktopMenuView('simple')
    keepFocus(focusPrimaryModelControl)
  }

  function selectDefaultModel() {
    if (defaultPowerPreset) selectPowerPreset(defaultPowerPreset)
  }

  const [simplePanelHeight, observeSimplePanelHeight] =
    useElementHeight<HTMLDivElement>(
      open && !isMobile && !renderMenu && advancedReasoningAvailable,
    )
  const attachSimplePanel = useCallback(
    (node: HTMLDivElement | null) => {
      simplePanelRef.current = node
      return observeSimplePanelHeight(node)
    },
    [observeSimplePanelHeight],
  )

  return (
    <Popover
      open={open && !isMobile}
      modal
      onOpenChange={(next) => {
        if (!next) closeMenu()
      }}
    >
      <div ref={containerRef} className="group/model-selector relative min-w-0">
        {open && isMobile && (
          <MobileModelSelector
            translate={t}
            buttonLabel={buttonLabel}
            defaultChoice={defaultChoice}
            field={field}
            mobileQuery={mobileQuery}
            setMobileQuery={setMobileQuery}
            controlsAboveFamilies={controlsAboveFamilies}
            controlsBelowModels={controlsBelowModels}
            renderMobileControlSection={renderMobileControlSection}
            supportsReasoningControl={Boolean(reasoningControl)}
            persistentMode={persistentMode}
            familyGroups={familyGroups}
            activeGroup={activeGroup}
            activateMobileFamily={activateMobileFamily}
            models={field?.grouped === false ? desktopModels : activeGroup?.models}
            selectedModel={selectedModel}
            selectedModelOptions={selectedModelOptions}
            getModelOptionId={getModelOptionId}
            onBlockedModelSelect={onBlockedModelSelect}
            handleSelectModel={selectExplicitModel}
            closeMenu={closeMenu}
            menuContent={menuContent}
            catalogNotice={catalogNotice}
            emptyState={
              emptyState ?? (
                <ModelSelectorEmptyState
                  translate={t}
                  mobile
                  onOpenModelSettings={openModelSettings}
                  onOpenCloudConnections={
                    onOpenCloudConnections
                      ? openCloudConnectionSettings
                      : undefined
                  }
                />
              )
            }
          />
        )}
        {open && !isMobile && (
          <PopoverContent
            container={document.body}
            anchor={anchor}
            side={menuPlacement === 'above' ? 'top' : 'bottom'}
            align={menuAlign}
            sideOffset={8}
            collisionPadding={16}
            initialFocus={() =>
              resolvedDesktopMenuView !== 'simple'
                ? focusAdvancedChoice()
                : (simplePanelRef.current?.querySelector<HTMLElement>(
                    'button:not([disabled]), input:not([disabled])',
                  ) ?? undefined)
            }
            {...portalTheme}
            ref={desktopMenuWrapperRef}
            id={desktopMenuId}
            data-testid={field && buttonTestId ? buttonTestId + '-menu' : undefined}
            aria-label={t('workbench.model_picker_title', '选择模型')}
            tabIndex={-1}
            style={{
              ...portalTheme.style,
              width: desktopMenuWidth,
              maxHeight: 'min(608px, var(--available-height))',
              overflowY: renderMenu ? 'clip' : 'auto',
            }}
            data-model-selector-layer="true"
            data-embedded-browser-occlusion
            className={cn(
              portalTheme.className,
              'z-system-popover',
              styles.menuWrapper,
              renderMenu && 'flex flex-col',
              menuClassName,
            )}
          >
            <div
              ref={menuPanelRef}
              data-testid="model-selector-menu"
              data-panel={resolvedDesktopMenuView}
              data-enter-animation="main"
              style={{
                maxHeight: renderMenu ? undefined : desktopMenuMaxHeight,
                transformOrigin: 'var(--transform-origin)',
              }}
              className={cn(
                'w-full rounded-2xl bg-popover',
                renderMenu
                  ? 'flex min-h-0 flex-col overflow-hidden'
                  : 'shrink-0 overflow-y-auto',
                styles.mainMenu,
              )}
            >
              {menuContent(<>
              {defaultChoice}
              {desktopModels.length === 0 &&
                (emptyState ?? (
                  <ModelSelectorEmptyState
                    translate={t}
                    onOpenModelSettings={openModelSettings}
                    onOpenCloudConnections={
                      onOpenCloudConnections
                        ? openCloudConnectionSettings
                        : undefined
                    }
                  />
                ))}
              {desktopModels.length > 0 && catalogNotice}
              {desktopModels.length > 0 || parallelActive ? (
                <div
                  className={styles.viewContainer}
                  data-model-picker-view={resolvedDesktopMenuView}
                  data-model-picker-switchable={advancedReasoningAvailable}
                  style={
                    simplePanelHeight > 0
                      ? ({
                          '--model-selector-simple-height': `${simplePanelHeight}px`,
                        } as CSSProperties)
                      : undefined
                  }
                >
                  {advancedReasoningAvailable ? (
                    <div
                      aria-hidden={resolvedDesktopMenuView !== 'simple'}
                      className={styles.viewTrack}
                      data-active={resolvedDesktopMenuView === 'simple'}
                      inert={
                        resolvedDesktopMenuView !== 'simple' ? true : undefined
                      }
                    >
                      <ModelSelectorSimplePanel
                        translate={t}
                        panelActive={resolvedDesktopMenuView === 'simple'}
                        panelRef={attachSimplePanel}
                        maxHeight={desktopMenuMaxHeight}
                        sourceLabel={selectedModelSourceLabel}
                        modelName={selectedModelName}
                        reasoningLabel={selectedReasoningLabel}
                        preset={activePowerPreset}
                        presetSelected={defaultModelSelected}
                        showFixedModelLabel={showFixedModelLabel}
                        resetAvailable={
                          hasRecommendedDefault &&
                          !defaultModelSelected &&
                          Boolean(defaultPowerPreset)
                        }
                        fastModeState={fastModeState}
                        control={reasoningControl}
                        persistentMode={persistentMode}
                        persistentModeEnabled={persistentModeEnabled}
                        onOpenModels={openAdvancedModels}
                        onReset={selectDefaultModel}
                        onInteractionChange={setPowerSliderInteracting}
                        selectedModel={selectedModel}
                        selectedModelOptions={selectedModelOptions}
                        onSelectModel={handleSelectModel}
                        onSelectModelAndOptions={onSelectModelAndOptions}
                        onSelectModelOption={handleSelectModelOption}
                      />
                    </div>
                  ) : null}

                  <div
                    aria-hidden={resolvedDesktopMenuView === 'simple'}
                    className={styles.advancedViewTrack}
                    data-active={resolvedDesktopMenuView !== 'simple'}
                    inert={
                      resolvedDesktopMenuView === 'simple' ? true : undefined
                    }
                  >
                    <div
                      ref={advancedPanelRef}
                      data-model-picker-panel="advanced"
                      className={styles.advancedPanel}
                      onFocusCapture={(event) => {
                        // Restoring popover focus prevents native scrolling. Only
                        // reveal the choice that actually received focus.
                        if (
                          event.target.matches('[role="radio"], [role="checkbox"], [role="option"]')
                        ) {
                          event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
                        }
                      }}
                      style={
                        renderMenu
                          ? { maxHeight: 'none', overflowY: 'visible' }
                          : undefined
                      }
                    >
                      <div className={styles.sectionLabel}>
                        {parallelActive
                          ? t(
                              'workbench.parallel_models',
                              'Select multiple models',
                            )
                          : t('workbench.model_picker_title', '选择模型')}
                        {parallelActive && parallelSelection && (
                          <div className="flex items-baseline justify-between gap-2 text-xs">
                            <span>
                              {parallelCount + 1 >= parallelSelection.maxModels
                                ? t(
                                    'workbench.parallel_models_limit_reached',
                                    'Deselect a model to choose another.',
                                  )
                                : t(
                                    'workbench.parallel_models_description',
                                    'Each model opens a separate task.',
                                  )}
                            </span>
                            <span
                              role="status"
                              className="shrink-0 tabular-nums"
                            >
                              {t(
                                'workbench.parallel_models_progress',
                                '{{selected}} of {{max}}',
                                {
                                  selected: parallelCount + 1,
                                  max: parallelSelection.maxModels,
                                },
                              )}
                            </span>
                          </div>
                        )}
                      </div>
                      {parallelActive ? (
                        <div
                          role="group"
                          aria-label={t(
                            'workbench.parallel_models',
                            'Select multiple models',
                          )}
                        >
                          {desktopSources}
                          {parallelSelection?.unavailableModels.map((model) =>
                            renderParallelModelOption(model, true),
                          )}
                        </div>
                      ) : (
                        <ChoiceGroup
                          value={
                            modelSelectionMode === 'model' && selectedModel
                              ? 'model:' + choiceKey(selectedModel)
                              : defaultModelSelected && activePowerPreset
                                ? 'preset:' + activePowerPreset.key
                                : null
                          }
                          onValueChange={(choice, details) => {
                            if (choice?.startsWith('model:')) {
                              const model = resolveChoice(
                                choice.slice('model:'.length),
                              )
                              if (!model) return
                              if (model.compatibilityDisabled) {
                                details.cancel()
                                onBlockedModelSelect?.(
                                  model,
                                  modelCompatibilityDisabledMessage(
                                    model.compatibilityDisabledReason,
                                    resolveControlLabel,
                                  ),
                                )
                                return
                              }
                              if (!selectDesktopModel(model)) details.cancel()
                            } else {
                              const preset = powerPresets.find(
                                (preset) => 'preset:' + preset.key === choice,
                              )
                              if (preset) selectPowerPreset(preset)
                            }
                          }}
                          aria-label={
                            buttonLabelOverride ??
                            t('workbench.model_picker_title', '选择模型')
                          }
                        >
                          {desktopSources}
                        </ChoiceGroup>
                      )}
                    </div>
                  </div>
                </div>
              ) : null}
              {parallelSelection &&
                (desktopModels.length > 0 ||
                  parallelActive ||
                  parallelCount > 0) && (
                  <ParallelModelModeAction
                    translate={t}
                    active={parallelActive}
                    onToggle={() => {
                      if (parallelActive) {
                        setDesktopMenuView(singleModelMenuView)
                        keepFocus(focusPrimaryModelControl)
                      } else {
                        setDesktopMenuView('parallel')
                        keepFocus(focusAdvancedChoice)
                      }
                    }}
                  />
                )}
              {desktopModels.length > 0 && onOpenModelSettings && (
                <ControlButton
                  type="button"
                  variant="unstyled"
                  data-testid="model-selector-manage"
                  className={controlOption}
                  onClick={openModelSettings}
                >
                  <Settings aria-hidden className="size-4" />
                  {t('workbench.manage_models', 'Manage models')}
                </ControlButton>
              )}
              </>)}
            </div>
          </PopoverContent>
        )}
        <ModelSelectorTrigger
          buttonRef={buttonRef}
          onButtonChange={setAnchor}
          popupId={isMobile ? undefined : desktopMenuId}
          open={open}
          disabled={disabled}
          isMobile={isMobile}
          label={buttonLabel}
          leadingIcon={
            !showModelNameOnly && fastModeState.enabled ? (
              <FastModeIcon
                data-testid="model-selector-fast-mode-icon"
                className="h-3.5 w-3.5 shrink-0 text-text-primary"
              />
            ) : undefined
          }
          highlightedLabel={
            isMobile || (showModelNameOnly && !highlightedLabel?.persistent)
              ? undefined
              : highlightedLabel
          }
          fieldValue={field?.value}
          shortcut={field ? undefined : modelSelectorShortcut}
          ariaLabel={buttonAriaLabel}
          tooltipLabel={tooltipLabel}
          modelProviderId={modelProviderId(selectedModel)}
          buttonClassName={buttonClassName}
          buttonTestId={buttonTestId}
          maxClosedWidth={maxClosedWidth}
          openWidth={
            open && !isMobile && menuAlign === 'end' && !renderMenu && !hideProviderWhenClosed
              ? openTriggerWidth
              : undefined
          }
          onToggle={() => {
            if (disabled) return
            if (open) {
              closeMenu()
              return
            }
            setDesktopMenuView(
              parallelCount > 0 ? 'parallel' : singleModelMenuView,
            )
            setPowerSliderInteracting(false)
            popover.open()
          }}
        />
      </div>
    </Popover>
  )
}
