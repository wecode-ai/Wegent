import { memo, useCallback, useImperativeHandle, useState, type ReactNode, type Ref } from 'react'
import { composerContextAction } from '@wegent/collaboration/controls/recipes'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { WorkbenchAgentTabs } from './WorkbenchAgentTabs'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Bot, Check, ChevronDown } from 'lucide-react'
import type { HarnessModelSelection } from './WorkbenchHarnessModelSelector'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import {
  useToolMenuItems,
  useToolTriggerRef,
  type WorkbenchHarnessSelectorProps,
} from './useToolMenuItems'
export type { WorkbenchHarnessSelectorProps } from './useToolMenuItems'

type HandoffSelection = HarnessModelSelection & { selectionUnavailable?: boolean }

export interface WorkbenchModelPicker {
  toolMenu?: WorkbenchHarnessSelectorProps
  harness?: HandoffSelection
  nativeCliSession?: boolean
}

const ROW_HEIGHT = 40
const VISIBLE_ROWS = 8
const OVERSCAN = 3

export const HandoffModelOptions = memo(function HandoffModelOptions({
  harnessId,
  models,
  selectedModel,
  onModelChange,
  selectionUnavailable,
  close,
}: HandoffSelection & { close: () => void }) {
  const { t } = useTranslation('common')
  const [topRow, setTopRow] = useState(0)
  const count = models.length + 1
  const first = Math.max(0, Math.min(topRow, count - VISIBLE_ROWS) - OVERSCAN)
  const length = Math.min(count - first, VISIBLE_ROWS + 2 * OVERSCAN)
  return (
    <div
      className="overflow-y-auto px-1"
      style={{ maxHeight: ROW_HEIGHT * VISIBLE_ROWS }}
      onScroll={event => setTopRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <div style={{ height: count * ROW_HEIGHT, paddingTop: first * ROW_HEIGHT }}>
        {Array.from({ length }, (_, offset) => {
          const row = first + offset
          const model = row === 0 ? null : models[row - 1]
          const checked = model
            ? model.key === selectedModel?.key
            : !selectedModel && !selectionUnavailable
          const testId = `workbench-harness-model-option-${harnessId}-${model ? row - 1 : 'native'}`
          return (
            <Button
              key={testId}
              style={{ height: ROW_HEIGHT, minHeight: ROW_HEIGHT }}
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
        })}
      </div>
    </div>
  )
})

export function WorkbenchHarnessSelector(
  props: WorkbenchHarnessSelectorProps & {
    closeParent?: () => void
    openMenuRef?: Ref<() => void>
    children?: ReactNode
    mobile?: boolean
  }
) {
  const { t } = useTranslation('common')
  const { conversationToolLabel, onOpenChange, closeParent } = props
  const [open, setOpen] = useState(false)
  const selectionLabel = t('workbench.harness_selector')
  const triggerText = conversationToolLabel ?? selectionLabel
  const resetMenu = useToolTriggerRef(onOpenChange)
  const changeOpen = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange?.(next)
    },
    [onOpenChange]
  )
  useImperativeHandle(props.openMenuRef, () => () => changeOpen(true), [changeOpen])
  const { tools, choice, index, items, count, disconnected } = useToolMenuItems(props, closeParent)
  const [panel, setPanel] = useState<HTMLDivElement | null>(null)
  const reportTabsOpen = useCallback(
    (node: HTMLDivElement | null) => {
      setPanel(node)
      onOpenChange?.(node !== null)
    },
    [onOpenChange]
  )
  if (closeParent) {
    const showTabs = count > 1
    const tabAt = (position: number) =>
      choice(
        props.boundAgentTab && position === tools.length ? props.boundAgentTab : tools[position]
      )
    return (
      <div
        ref={reportTabsOpen}
        className={
          props.mobile
            ? 'flex min-h-0 flex-1 flex-col'
            : showTabs
              ? 'flex h-[280px] min-h-0 flex-col md:h-[232px]'
              : 'flex max-h-[280px] min-h-0 flex-col md:max-h-[232px]'
        }
      >
        {showTabs && (
          <div data-testid="workbench-harness-selector" className="shrink-0 px-2 pt-2 pb-1">
            <WorkbenchAgentTabs
              panel={panel}
              label={selectionLabel}
              count={count}
              index={index}
              tabAt={tabAt}
            />
          </div>
        )}
        <div
          data-testid="workbench-agent-models"
          className="flex min-h-0 flex-1 scroll-py-2 flex-col overflow-y-auto overscroll-contain"
        >
          {items.map(item => (
            <div key={item.testId} className="px-2">
              <Button
                type="button"
                variant="ghost"
                data-testid={item.testId}
                disabled={item.disabled}
                onClick={item.onSelect}
              >
                {item.icon && <item.icon className="size-4" />}
                {item.label}
              </Button>
            </div>
          ))}
          {disconnected ? (
            <p className="px-4 py-2 text-sm text-text-secondary">
              {t('workbench.conversation_tool_model_required')}
            </p>
          ) : (
            props.children
          )}
        </div>
      </div>
    )
  }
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
      open={open}
      onOpenChange={changeOpen}
      density="dense"
      unstyledTrigger
      triggerClassName={`${composerContextAction} shrink-0`}
      items={[...tools.map(choice), ...items]}
    />
  )
}
