import { useCallback, useState, type ReactNode } from 'react'
import { composerContextAction } from '@wegent/collaboration/controls/recipes'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { WorkbenchAgentTabs } from './WorkbenchAgentTabs'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Bot, ChevronDown } from 'lucide-react'
import type { WorkbenchHarnessModelSelectorProps } from './WorkbenchHarnessModelSelector'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import {
  useToolMenuItems,
  useToolTriggerRef,
  type WorkbenchHarnessSelectorProps,
} from './useToolMenuItems'
export type { WorkbenchHarnessSelectorProps } from './useToolMenuItems'

export interface WorkbenchModelPicker {
  toolMenu?: WorkbenchHarnessSelectorProps
  harness?: WorkbenchHarnessModelSelectorProps
  nativeCliSession?: boolean
}

export function WorkbenchHarnessSelector(
  props: WorkbenchHarnessSelectorProps & {
    closeParent?: () => void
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
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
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
      onOpenChange={nextOpen => {
        setOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }}
      density="dense"
      unstyledTrigger
      triggerClassName={`${composerContextAction} shrink-0`}
      items={[...tools.map(choice), ...items]}
    />
  )
}
