import { memo, useCallback, useRef, useState, type ReactNode } from 'react'
import { composerContextAction, controlOption } from '@wegent/collaboration/controls/recipes'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { useElementWidth, useFocusRequest } from '@wegent/collaboration/dom-events'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { ParallelTaskOptions, WorkbenchParallelList } from './WorkbenchParallelTasks'
import type { ParallelTasks } from './useWorkbenchParallelModels'
import { ModelOptionWindow } from './ModelOptionWindow'
import { WorkbenchToolList } from './WorkbenchToolList'
import { ModelDirectoryProvider, WorkbenchModelDirectory } from './WorkbenchModelDirectory'
import { taskTarget } from './parallelTaskTargets'
import type { ModelSelectorProps } from '@wegent/collaboration/controls/model-selector-types'
import { WorkbenchToolSetup } from './WorkbenchToolSetup'
import type { ConversationExecutionTool } from '@/features/workbench/runtimeModelSelection'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, Bot, Check, ChevronDown, Plus, RefreshCw } from 'lucide-react'
import type { HarnessModelSelection } from './WorkbenchHarnessModelSelector'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import {
  useToolMenuItems,
  useAvailableTools,
  toolForModelSetup,
  isDisconnectedTool,
  useToolTriggerRef,
  type WorkbenchHarnessSelectorProps,
} from './useToolMenuItems'
export type { WorkbenchHarnessSelectorProps } from './useToolMenuItems'

type HandoffSelection = HarnessModelSelection & { selectionUnavailable?: boolean }

export interface WorkbenchModelPicker {
  toolMenu?: WorkbenchHarnessSelectorProps
  harness?: HandoffSelection
  nativeCliSession?: boolean
  parallelTasks?: ParallelTasks
}

export const HandoffModelOptions = memo(function HandoffModelOptions({
  harnessId,
  models,
  selectedModel,
  onModelChange,
  selectionUnavailable,
  close,
}: HandoffSelection & { close: () => void }) {
  const { t } = useTranslation('common')
  return (
    <ModelOptionWindow
      count={models.length + 1}
      renderRow={(row, height) => {
        const model = row === 0 ? null : models[row - 1]
        const checked = model
          ? model.key === selectedModel?.key
          : !selectedModel && !selectionUnavailable
        const testId = `workbench-harness-model-option-${harnessId}-${model ? row - 1 : 'native'}`
        return (
          <Button
            key={testId}
            style={{ height, minHeight: height }}
            data-testid={testId}
            type="button"
            variant="unstyled"
            aria-pressed={checked}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted"
            onClick={() => {
              onModelChange(model)
              close()
            }}
          >
            <span className="flex-1 truncate">
              {model
                ? `${model.label} · ${t(`workbench.harness_model_source_${model.source}`)}`
                : t('workbench.harness_model_unspecified', '不指定模型')}
            </span>
            {checked && <Check className="size-4 shrink-0" aria-hidden />}
          </Button>
        )
      }}
    />
  )
})

type PickerProps = WorkbenchHarnessSelectorProps & {
  requestBoundSelection?: ModelSelectorProps['onSelectModelAndOptions']
  closeParent?: () => void
  parallelTasks?: ParallelTasks
  showPrimarySettings?: () => void
  enterParallel?: () => void
  children?: ReactNode
  mobile?: boolean
}

export function WorkbenchHarnessSelector(props: PickerProps) {
  return props.closeParent ? (
    <WorkbenchToolPicker {...props} closeParent={props.closeParent} />
  ) : (
    <StandaloneToolSelector {...props} />
  )
}

const noChoices: ConversationExecutionTool[] = []
const addToolSelector = '[data-testid="workbench-tool-add"]'

function WorkbenchToolPicker(props: PickerProps & { closeParent: () => void }) {
  const { t } = useTranslation('common')
  const {
    onOpenChange,
    selectedToolId,
    onConversationToolChange,
    mobile,
    catalogError,
    onRetryCatalog,
  } = props
  const { parallelTasks, showPrimarySettings } = props
  const [edit, setEdit] = useState<{ index: number; toolId?: string }>()
  const modelSetup = parallelTasks ? undefined : toolForModelSetup(props)
  const tools = useAvailableTools(
    parallelTasks
      ? {
          ...props,
          nativeFallbackRuntimes: undefined,
          conversationTools: edit ? props.conversationTools : noChoices,
        }
      : props,
    modelSetup
  )
  const preview = edit?.toolId ? parallelTasks?.tools.get(edit.toolId) : undefined
  const activeId = edit?.toolId ?? selectedToolId
  const revealActiveRef = useRef<(() => void) | null>(null)
  const [browsing, setBrowsing] = useState<string>()
  const [page, setPage] = useState<'tools' | 'models' | 'add'>('tools')
  const toolPane = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<{ selector: string }>()
  useFocusRequest(toolPane, focus, {
    enabled: !!focus,
    selector: focus?.selector,
    // Let the virtual list scroll to and mount the selected row first.
    animationFrame: true,
    preventScroll: true,
  })
  const backToTools = () => {
    setFocus({
      selector:
        page === 'add'
          ? addToolSelector
          : `[data-tool-position][aria-pressed="true"], ${addToolSelector}`,
    })
    setPage('tools')
  }
  const [width, measure] = useElementWidth<HTMLDivElement>(!mobile)
  const narrow = mobile || (width > 0 && width < 480)
  const desktop = useIsDesktop()
  const reportOpen = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      onOpenChange?.(true)
      const stop = measure(node)
      return () => {
        stop?.()
        onOpenChange?.(false)
      }
    },
    [measure, onOpenChange]
  )
  const choose = (tool: ConversationExecutionTool) => {
    if (tool === modelSetup) {
      props.closeParent()
      navigateTo('/settings/personal/models')
      return
    }
    setBrowsing(undefined)
    if (tool.id === activeId) revealActiveRef.current?.()
    if (edit) setEdit({ ...edit, toolId: tool.id })
    else if (tool.id !== selectedToolId || props.requiresSelection) onConversationToolChange(tool)
    setPage('models')
  }
  const current = selectedToolId ? props.toolIndex?.get(selectedToolId) : undefined
  const disconnected =
    isDisconnectedTool(props) &&
    !current?.preferredModel &&
    !(current && props.nativeFallbackRuntimes?.has(current.runtime)) &&
    !props.boundAgentTab
  const grouped = !narrow && Boolean(edit || props.onChooseToolModel)
  const selected =
    edit && parallelTasks
      ? parallelTasks.needsPrimary
        ? parallelTasks.items.slice(1)
        : parallelTasks.items
      : undefined
  const chooseTask = (target: ReturnType<typeof taskTarget>) => {
    if (!edit || !parallelTasks) return
    parallelTasks.setItem(edit.index, target)
    setEdit(undefined)
    setBrowsing(undefined)
  }
  const taskOptions = parallelTasks && edit && preview?.preferredModel && (
    <ParallelTaskOptions
      key={preview.id}
      tool={preview}
      tasks={parallelTasks}
      onChoose={chooseTask}
    />
  )
  const retry = catalogError && onRetryCatalog && (
    <Button
      variant="ghost"
      type="button"
      data-testid="workbench-conversation-tools-retry"
      className="shrink-0 whitespace-normal text-left"
      onClick={onRetryCatalog}
    >
      <RefreshCw className="size-4 shrink-0" aria-hidden />
      {t('workbench.conversation_tools_load_failed_retry')}
    </Button>
  )
  return (
    <div
      ref={reportOpen}
      data-testid="workbench-harness-selector"
      className={`flex min-h-0 min-w-0 overflow-hidden ${mobile ? 'flex-1' : 'h-[342px]'}`}
    >
      {parallelTasks && showPrimarySettings && !edit ? (
        <WorkbenchParallelList
          tasks={parallelTasks}
          showPrimarySettings={() => {
            setPage('models')
            showPrimarySettings()
          }}
          close={props.closeParent}
          edit={index => {
            setBrowsing(undefined)
            setPage('tools')
            const saved = parallelTasks.items[index]?.toolId
            setEdit({
              index,
              toolId:
                saved && parallelTasks.tools.get(saved)?.preferredModel ? saved : selectedToolId,
            })
          }}
        />
      ) : page === 'add' ? (
        <WorkbenchToolSetup menu={props} onChoose={choose} onBack={backToTools} />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {edit && parallelTasks && (
            <Button
              variant="unstyled"
              type="button"
              className={controlOption + ' shrink-0 border-b border-border/60'}
              data-testid="workbench-parallel-back"
              onClick={() => setEdit(undefined)}
            >
              <ArrowLeft className="size-4" aria-hidden />
              {t(
                edit.index === parallelTasks.items.length
                  ? 'workbench.parallel_add_task'
                  : 'workbench.parallel_replace'
              )}
            </Button>
          )}
          <div className="flex min-h-0 min-w-0 flex-1">
            {(!narrow || page === 'tools') && (
              <div
                ref={toolPane}
                className={`flex min-h-0 flex-col ${narrow ? 'w-full' : 'w-[39%] shrink-0 border-r border-border/60 bg-muted/30'}`}
              >
                <WorkbenchToolList
                  key={props.ownershipKey}
                  ownershipKey={props.ownershipKey}
                  tools={tools}
                  modelSetup={modelSetup}
                  selectedToolId={activeId}
                  browsingToolId={grouped ? browsing : undefined}
                  mobile={mobile || !desktop}
                  onChoose={choose}
                  enterParallel={props.enterParallel}
                />
                {retry}
                <div className="shrink-0 border-t border-border/60 p-1.5">
                  <Button
                    type="button"
                    variant="unstyled"
                    className={controlOption}
                    data-testid="workbench-tool-add"
                    onClick={() => setPage('add')}
                  >
                    <Plus className="size-4 shrink-0" aria-hidden />
                    {t(tools.length ? 'workbench.tool_add' : 'workbench.tool_add_first')}
                  </Button>
                </div>
              </div>
            )}
            {(!narrow || page === 'models') && (
              <div
                data-testid="workbench-agent-models"
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              >
                {narrow && (
                  <Button
                    autoFocus
                    variant="unstyled"
                    type="button"
                    className={`${controlOption} shrink-0`}
                    data-testid="workbench-tool-back"
                    onClick={backToTools}
                  >
                    <ArrowLeft className="size-4 shrink-0" aria-hidden />
                    <span className="truncate">
                      {preview?.label ?? props.conversationToolLabel ?? t('workbench.tool_choose')}
                    </span>
                  </Button>
                )}
                <ModelDirectoryProvider
                  value={
                    grouped
                      ? {
                          tools,
                          activeId,
                          revealActiveRef,
                          browse: setBrowsing,
                          selected,
                          choose(tool, model) {
                            if (edit) chooseTask(taskTarget(tool, model))
                            else if (
                              props.onChooseToolModel?.(
                                tool,
                                model,
                                props.requestBoundSelection
                              ) !== false
                            ) {
                              props.closeParent()
                            }
                          },
                        }
                      : null
                  }
                >
                  {edit && grouped ? (
                    <WorkbenchModelDirectory>
                      {preview && preview.models.length <= 64 ? taskOptions : null}
                    </WorkbenchModelDirectory>
                  ) : taskOptions ? (
                    taskOptions
                  ) : edit || disconnected || (props.requiresSelection && tools.length > 0) ? (
                    <WorkbenchModelDirectory
                      empty={
                        modelSetup && !disconnected ? (
                          props.children
                        ) : (
                          <p className="m-auto px-4 py-2 text-sm text-text-secondary">
                            {t(
                              disconnected
                                ? 'workbench.conversation_tool_model_required'
                                : 'workbench.tool_choose'
                            )}
                          </p>
                        )
                      }
                    />
                  ) : (
                    props.children
                  )}
                </ModelDirectoryProvider>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function StandaloneToolSelector(props: WorkbenchHarnessSelectorProps) {
  const { t } = useTranslation('common')
  const { conversationToolLabel, onOpenChange } = props
  const [open, setOpen] = useState(false)
  const selectionLabel = t('workbench.harness_selector')
  const triggerText = conversationToolLabel ?? selectionLabel
  const resetMenu = useToolTriggerRef(onOpenChange)
  const items = useToolMenuItems(props)
  return (
    <ActionMenu
      ariaLabel={selectionLabel}
      testId="workbench-harness-selector"
      triggerRef={resetMenu}
      icon={Bot}
      triggerLabel={
        <>
          <Tooltip label={triggerText} disabled={open} onlyWhenTruncated>
            <span className="max-w-36 truncate">{triggerText}</span>
          </Tooltip>
          <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
        </>
      }
      placement="bottom-end"
      onOpenChange={nextOpen => {
        setOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }}
      density="dense"
      unstyledTrigger
      triggerClassName={`${composerContextAction} shrink-0`}
      items={items}
    />
  )
}
