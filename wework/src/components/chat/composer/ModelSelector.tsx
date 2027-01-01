import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { WorkbenchModelDirectory } from '@/components/layout/WorkbenchModelDirectory'
import {
  HandoffModelOptions,
  WorkbenchHarnessSelector,
  type WorkbenchModelPicker,
} from '@/components/layout/WorkbenchHarnessSelector'
import { getModelUiMetadata } from '@/lib/model-ui'
import { Button } from '@wegent/collaboration/markdown/Button'
import { memo, useCallback, useContext, type ReactNode } from 'react'
import { ModelSelector as SharedModelSelector } from '@wegent/collaboration/controls/ModelSelector'
import type { ModelSelectorProps } from '@wegent/collaboration/controls/model-selector-types'
import { useTranslation } from '@/hooks/useTranslation'
import { usePersistentModeEnabled } from '@/features/app-preferences/useAppPreferencesState'
import { useConfiguredKeybinding } from '@/hooks/useConfiguredKeybinding'
import { setEmbeddedBrowserOcclusion } from '@/lib/embedded-browser'
import { useIsMobile } from '@/hooks/useIsMobile'
import { navigateTo } from '@/lib/navigation'
import { TOGGLE_MODEL_SELECTOR_COMMAND } from '@/lib/keybindings'
import { findPanelSlideTransition } from '@/components/layout/workspace-panels/rightWorkspacePanelGeometry'

import { ComposerAvailabilityContext, useMenuRequest } from './composerAvailability'

const EMPTY_MODELS: ModelSelectorProps['models'] = []

function findDesktopRightPanelShell(anchor: HTMLElement | null | undefined): HTMLElement | null {
  const pane = anchor?.closest('[data-active-workbench-pane]')
  return (
    pane?.querySelector<HTMLElement>('#right-workspace-panel-shell') ??
    document.getElementById('right-workspace-panel-shell')
  )
}

function getDesktopViewportRightBoundary(anchor: HTMLElement | null | undefined): number {
  const shell = findDesktopRightPanelShell(anchor)
  if (
    shell?.dataset.panelPresent === 'true' &&
    shell.getAttribute('aria-hidden') !== 'true' &&
    !anchor?.closest('#right-workspace-panel-shell')
  ) {
    const rect = shell.getBoundingClientRect()
    const motion = shell.querySelector<HTMLElement>('[data-testid="right-workspace-panel-motion"]')
    const motionRect = motion?.getBoundingClientRect()
    const settledLeft =
      motionRect && motionRect.width > 0 ? rect.right - motionRect.width : rect.left
    if (rect.width > 0 || (motionRect?.width ?? 0) > 0) {
      return Math.round(Math.min(rect.right, motionRect?.left ?? rect.left, settledLeft))
    }
  }
  return window.innerWidth
}

function subscribeDesktopViewportRightBoundary(
  anchor: HTMLElement | null | undefined,
  onUpdate: () => void
) {
  const shell = findDesktopRightPanelShell(anchor)
  const transition = shell ? findPanelSlideTransition(shell) : undefined
  if (!transition) return undefined
  let active = true
  const notify = () => {
    if (active) onUpdate()
  }
  void transition.finished.then(notify, notify)
  return () => {
    active = false
  }
}

export const ModelSelector = memo(function ModelSelector({
  workbenchPicker,
  showModelNameOnly = Boolean(workbenchPicker),
  emptyState,
  catalogNotice,
  hasConversationContext,
  ...props
}: ModelSelectorProps & {
  workbenchPicker?: WorkbenchModelPicker
  showModelNameOnly?: boolean
  emptyState?: ReactNode
  catalogNotice?: ReactNode
  hasConversationContext?: boolean
}) {
  recordComponentRenderDiagnostic('model-selector')
  const availability = useContext(ComposerAvailabilityContext)
  const request = useMenuRequest<void>(props.disabled ? undefined : availability?.models)
  const model = props.selectedModel
  const provider = model?.config?.providerInstanceId ?? model?.runtime?.provider
  const compactAntigravity =
    hasConversationContext &&
    model?.runtime?.family === 'acp' &&
    (provider === 'antigravity' || provider === 'antigravity_app')
  const { t } = useTranslation('common')
  const toolMenu = workbenchPicker?.toolMenu
  const harness = workbenchPicker?.harness
  const native = workbenchPicker?.nativeCliSession
  const needsTool = toolMenu?.requiresSelection
  const parallelTasks = workbenchPicker?.parallelTasks
  const providerCount =
    parallelTasks && parallelTasks.items.length > 1
      ? new Set(parallelTasks.items.map(item => item.toolId)).size
      : 0
  const customState = harness ? (
    (close: () => void) => <HandoffModelOptions {...harness} close={close} />
  ) : native ? (
    <Button
      data-testid="native-cli-open-model-settings"
      onClick={() => navigateTo('/settings/personal/models')}
    >
      {t('workbench.no_models_add_custom')}
    </Button>
  ) : (
    emptyState
  )
  const isMobile = useIsMobile()
  const persistentModeEnabled = usePersistentModeEnabled()
  const shortcut = useConfiguredKeybinding(props.field ? null : TOGGLE_MODEL_SELECTOR_COMMAND)
  const reportFlyout = useCallback((open: boolean) => {
    setEmbeddedBrowserOcclusion('model-selector-flyout', open)
  }, [])
  return (
    <SharedModelSelector
      {...props}
      openSignal={request ? (props.openSignal ?? 0) + request.signal : props.openSignal}
      parallelSelection={parallelTasks}
      {...(harness || native || needsTool
        ? {
            models: EMPTY_MODELS,
            selectedModel: null,
            parallelSelection: undefined,
            buttonTestId: harness ? 'workbench-harness-model-selector' : props.buttonTestId,
            emptyTriggerLabel: needsTool
              ? t('workbench.tool_choose')
              : harness?.selectedModel
                ? getModelUiMetadata(harness.selectedModel.model).modelLabel
                : t(
                    harness?.selectionUnavailable
                      ? 'workbench.harness_model_required'
                      : 'workbench.harness_model_unspecified'
                  ),
          }
        : {})}
      preferredMenuWidth={toolMenu ? 554 : undefined}
      renderDesktopChoices={
        toolMenu?.onChooseToolModel
          ? choices => <WorkbenchModelDirectory>{choices}</WorkbenchModelDirectory>
          : undefined
      }
      closeOnModelSelect={Boolean(toolMenu)}
      showModelNameOnly={showModelNameOnly}
      executionToolLabel={
        providerCount > 1
          ? t('workbench.parallel_tool_count', { count: providerCount })
          : toolMenu?.conversationToolLabel
      }
      renderMenu={
        toolMenu
          ? (close, models, navigation) => (
              <WorkbenchHarnessSelector
                key={JSON.stringify([toolMenu.scopeKey, toolMenu.ownershipKey, toolMenu.deviceId])}
                {...toolMenu}
                requestBoundSelection={props.onSelectModelAndOptions}
                closeParent={close}
                mobile={isMobile}
                parallelTasks={navigation?.showPrimarySettings ? parallelTasks : undefined}
                {...navigation}
              >
                {models}
              </WorkbenchHarnessSelector>
            )
          : undefined
      }
      hideProviderWhenClosed={compactAntigravity}
      translate={(key, fallback, options) => t(key, fallback ?? key, options)}
      isMobile={isMobile}
      persistentModeEnabled={persistentModeEnabled}
      shortcut={shortcut}
      catalogNotice={catalogNotice}
      {...(customState === undefined
        ? { onOpenModelSettings: () => navigateTo('/settings/personal/models') }
        : { emptyState: customState })}
      onOpenCloudConnections={() => navigateTo('/settings/connections')}
      onFlyoutOpenChange={reportFlyout}
      getViewportRightBoundary={getDesktopViewportRightBoundary}
      subscribeViewportRightBoundary={subscribeDesktopViewportRightBoundary}
    />
  )
})
