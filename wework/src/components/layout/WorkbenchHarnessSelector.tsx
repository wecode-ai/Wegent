import { useCallback, useState, type ReactNode } from 'react'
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
import styles from './WorkbenchHarnessSelector.module.css'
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
  const selectionLabel = t('workbench.harness_selector')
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
            : // A fixed height keeps the switcher under the pointer while lists change length.
              showTabs
              ? 'flex h-[280px] min-h-0 flex-col md:h-[256px]'
              : 'flex max-h-[280px] min-h-0 flex-col md:max-h-[256px]'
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
          className={`${styles.models} flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain`}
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
          <span className="max-w-40 truncate">{conversationToolLabel ?? selectionLabel}</span>
          <ChevronDown className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
        </>
      }
      placement="bottom-end"
      onOpenChange={onOpenChange}
      density="compact"
      triggerClassName="flex items-center gap-1.5 rounded-lg px-2 text-sm text-text-primary hover:bg-background/70 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
      items={[...tools.map(choice), ...items]}
    />
  )
}
