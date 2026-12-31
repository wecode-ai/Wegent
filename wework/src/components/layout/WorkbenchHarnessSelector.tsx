import { memo, useCallback, useState, type ReactNode } from 'react'
import { composerContextAction, controlOption } from '@wegent/collaboration/controls/recipes'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { useElementWidth } from '@wegent/collaboration/dom-events'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { ParallelTaskOptions, WorkbenchParallelList } from './WorkbenchParallelTasks'
import type { ParallelTasks } from './useWorkbenchParallelModels'
import { ModelOptionWindow } from './ModelOptionWindow'
import { WorkbenchToolList } from './WorkbenchToolList'
import { WorkbenchToolSetup } from './WorkbenchToolSetup'
import type { ConversationExecutionTool } from '@/features/workbench/runtimeModelSelection'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, Bot, Check, ChevronDown, Plus, RefreshCw } from 'lucide-react'
import type { HarnessModelSelection } from './WorkbenchHarnessModelSelector'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import {
  useToolMenuItems,
  useAvailableTools,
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
  const tools = useAvailableTools(
    parallelTasks
      ? {
          ...props,
          nativeFallbackRuntimes: undefined,
          conversationTools: edit ? props.conversationTools : noChoices,
        }
      : props
  )
  const preview = edit?.toolId ? parallelTasks?.tools.get(edit.toolId) : undefined
  const [page, setPage] = useState<'tools' | 'models' | 'add'>('tools')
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
        <WorkbenchToolSetup menu={props} onChoose={choose} onBack={() => setPage('tools')} />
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
                className={`flex min-h-0 flex-col ${narrow ? 'w-full' : 'w-[39%] shrink-0 border-r border-border/60 bg-muted/30'}`}
              >
                <WorkbenchToolList
                  key={props.ownershipKey}
                  ownershipKey={props.ownershipKey}
                  tools={tools}
                  selectedToolId={edit?.toolId ?? selectedToolId}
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
                    onClick={() => setPage('tools')}
                  >
                    <ArrowLeft className="size-4 shrink-0" aria-hidden />
                    <span className="truncate">
                      {preview?.label ?? props.conversationToolLabel ?? t('workbench.tool_choose')}
                    </span>
                  </Button>
                )}
                {parallelTasks && edit && preview?.preferredModel ? (
                  <ParallelTaskOptions
                    key={preview.id}
                    tool={preview}
                    tasks={parallelTasks}
                    onChoose={target => {
                      parallelTasks.setItem(edit.index, target)
                      setEdit(undefined)
                    }}
                  />
                ) : edit || disconnected || (props.requiresSelection && tools.length > 0) ? (
                  <p className="m-auto px-4 py-2 text-sm text-text-secondary">
                    {t(
                      disconnected
                        ? 'workbench.conversation_tool_model_required'
                        : 'workbench.tool_choose'
                    )}
                  </p>
                ) : (
                  props.children
                )}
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
