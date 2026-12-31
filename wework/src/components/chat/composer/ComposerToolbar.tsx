import type { WorkbenchModelPicker } from '@/components/layout/WorkbenchHarnessSelector'
import { ComposerToolbar as SharedComposerToolbar } from '@wegent/collaboration/composer'

import { ComposerAvailabilityContext } from './composerAvailability'
import {
  useCallback,
  useContext,
  useImperativeHandle,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'

import type { ComposerSubmitOptions } from './ComposerTextarea'
import type { ComposerFollowUpBehavior } from './composerTextareaTypes'
import { useTranslation } from '@/hooks/useTranslation'

import type { LocalDeviceApp, ModelOptions, RuntimeContextUsage, UnifiedModel } from '@/types/api'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkspaceTarget } from '@/types/workspace-files'

import { ContextUsageIndicator } from './ContextUsageIndicator'
import { RuntimeTokenMetricsIndicator } from './RuntimeTokenMetricsIndicator'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { ModelSelector } from './ModelSelector'
import type {
  ModelSelectorCloseReason,
  ParallelModelSelection,
} from '@wegent/collaboration/controls/model-selector-types'
import { PluginPickerMenu } from './PluginPickerMenu'
import { PopoutWorkspaceMenu } from './PopoutWorkspaceMenu'
import { QuickPhraseMenu } from './QuickPhraseMenu'
import type { QuickPhrase } from '@/desktop/appPreferences'
import type { MessageSequenceMenu } from '@wegent/collaboration/composer/QuickPhraseMenu'
import { useComposerDrawing } from './useComposerDrawing'

import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'

interface ComposerToolbarProps extends Pick<
  ComponentProps<typeof SharedComposerToolbar>,
  'isStreaming' | 'showPauseButton' | 'onPause' | 'permissionControls' | 'showPermissionSummary'
> {
  composerScopeKey?: string
  captureInsertion?(): { insertText(text: string): boolean } | null
  className?: string
  canSend: boolean
  disabled?: boolean
  showPluginPicker?: boolean
  pluginPickerIconOnly?: boolean
  showModelSelector?: boolean
  showExecutionTools?: boolean
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  activeModel?: UnifiedModel | null
  hasConversationContext?: boolean
  selectedModelOptions: ModelOptions
  parallelSelection?: ParallelModelSelection
  modelSelectorOpenSignal?: number
  onModelSelectorOpenChange?: (open: boolean, closeReason?: ModelSelectorCloseReason) => void
  isModelSelectionReady: boolean
  contextUsage?: RuntimeContextUsage
  runtimeTokenMetricsAddress?: RuntimeTaskAddress | null
  onSelectModel: (model: UnifiedModel | null) => boolean | void
  onSelectModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
  onSelectModelOption: (optionId: string, value: string) => void
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void
  workbenchPicker?: WorkbenchModelPicker
  modelSelectorOverride?: ReactNode
  modelSelectorEmptyState?: ReactNode
  modelSelectorCatalogNotice?: ReactNode
  onFileSelect: (files: File | File[]) => void
  planModeActive?: boolean
  onSetPlanMode?: () => void
  onClearPlanMode?: () => void
  swarmModeActive?: boolean
  onSetSwarmMode?: () => void
  onClearSwarmMode?: () => void
  onSetGoal?: () => void
  onConfigureSupervisor?: () => void
  supervisorEnabled?: boolean
  supervisorPending?: boolean
  onCompactContext?: () => void
  goalDraftActive?: boolean
  onCancelGoalDraft?: () => void
  showWorkspaceMenu?: boolean
  projectWorkMenuContext?: ComponentProps<typeof PopoutWorkspaceMenu>['projectWork']
  projectPhrases?: QuickPhrase[]
  sequenceMenu?: MessageSequenceMenu
  onQuickPhraseSelect: (phrase: QuickPhrase) => void
  onInsertPluginReference: (reference: string) => void
  onSubmit: (options?: ComposerSubmitOptions) => void
  sendButtonTestId?: string
  sendButtonLabel?: string
  showSubmitButton?: boolean
  showAttachmentActions?: boolean
  showDraftActions?: boolean
  leadingContext?: ReactNode
  onListLocalApps?: () => Promise<LocalDeviceApp[]>
  workspaceTarget?: WorkspaceTarget | null
  sendKey?: 'enter' | 'cmd_enter'
  followUpBehavior?: ComposerFollowUpBehavior
}

export function ComposerToolbar(props: ComposerToolbarProps) {
  const availability = useContext(ComposerAvailabilityContext)
  const canSend = props.canSend && props.showSubmitButton !== false
  useImperativeHandle(availability?.canSend.report, () => canSend, [canSend])
  const { t } = useTranslation('common')
  const appPreferences = useAppPreferencesState()
  const [voiceActivity, setVoiceActivity] = useState({
    scope: props.composerScopeKey,
    active: false,
  })
  const voiceActive = voiceActivity.scope === props.composerScopeKey && voiceActivity.active
  const onVoiceActiveChange = useCallback(
    (active: boolean) => setVoiceActivity({ scope: props.composerScopeKey, active }),
    [props.composerScopeKey]
  )
  const {
    disabled = false,
    showExecutionTools = true,
    showDraftActions = true,
    showPluginPicker = true,
    pluginPickerIconOnly = false,
    onListLocalApps,
    projectPhrases,
    sequenceMenu,
    onQuickPhraseSelect,
    workspaceTarget,
  } = props
  const { openDrawing, drawingDialog } = useComposerDrawing(props.onFileSelect, disabled)
  return (
    <>
      {drawingDialog}
      <SharedComposerToolbar
        {...props}
        showActionHints
        hideFeatureActions={voiceActive}
        onDraw={openDrawing}
        translate={(key, fallback, options) => t(key, fallback ?? key, options)}
        renderModelSelector={modelProps => (
          <ModelSelector
            {...modelProps}
            hasConversationContext={props.hasConversationContext}
            workbenchPicker={props.workbenchPicker}
            emptyState={props.modelSelectorEmptyState}
            catalogNotice={props.modelSelectorCatalogNotice}
          />
        )}
        statusActions={
          appPreferences?.preferences.runtimeTokenMetricsEnabled &&
          props.runtimeTokenMetricsAddress ? (
            <RuntimeTokenMetricsIndicator address={props.runtimeTokenMetricsAddress} />
          ) : null
        }
        contextUsageIndicator={
          <ContextUsageIndicator
            usage={props.contextUsage}
            disabled={disabled}
            onCompactContext={props.onCompactContext}
          />
        }
        workspaceMenu={
          props.showWorkspaceMenu && props.projectWorkMenuContext ? (
            <PopoutWorkspaceMenu projectWork={props.projectWorkMenuContext} disabled={disabled} />
          ) : null
        }
        renderFeatureMenus={(compact, permissionSelector) => (
          <>
            {showDraftActions && !voiceActive && (
              <DshMenuActions disabled={disabled} location="composer.toolbar" />
            )}
            {showExecutionTools && !voiceActive ? (
              <>
                {showDraftActions && (
                  <QuickPhraseMenu
                    disabled={disabled}
                    compact={compact}
                    projectPhrases={projectPhrases}
                    onSelect={onQuickPhraseSelect}
                    messageSequence={sequenceMenu}
                  />
                )}
                {permissionSelector}
                {showDraftActions && showPluginPicker && (
                  <PluginPickerMenu
                    disabled={disabled}
                    iconOnly={compact || pluginPickerIconOnly}
                    onListLocalApps={onListLocalApps}
                    onInsertReference={props.onInsertPluginReference}
                  />
                )}
              </>
            ) : null}
          </>
        )}
        renderTrailingActions={
          showDraftActions
            ? compact => (
                <div className="contents" data-testid="composer-extension-actions">
                  <DshContributionSlotSurface
                    key={props.composerScopeKey}
                    entryId={voiceActive ? 'voice-input' : undefined}
                    attachedClassName="contents"
                    props={{
                      compact,
                      onActiveChange: onVoiceActiveChange,
                      disabled,
                      workspaceTarget,
                      captureInsertion: props.captureInsertion,
                      sessionId: props.composerScopeKey,
                    }}
                    slot={WEWORK_DSH_SLOTS.composerAction}
                  />
                </div>
              )
            : undefined
        }
      />
    </>
  )
}
