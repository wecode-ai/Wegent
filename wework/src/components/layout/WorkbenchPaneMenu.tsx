import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import {
  ArrowLeftRight,
  History,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelsLeftBottom,
  PanelTop,
  X,
} from 'lucide-react'
import { memo, useContext, type ReactNode } from 'react'
import { PANE_HEADER_BUTTON_CLASS, PANE_MENU_ITEM_CLASS } from './paneHeaderStyles'
import { PaneSplitActionsContext } from './workbenchPanePresentation'

const splitDirections = [
  ['left', PanelLeft],
  ['right', PanelRight],
  ['up', PanelTop],
  ['down', PanelBottom],
] as const

export interface WorkbenchPaneMenuProps {
  paneId: string
  onNativeSessions?: () => void
  onForkDialogOpenChange?: (open: boolean) => void
}

export const WorkbenchPaneMenu = memo(function WorkbenchPaneMenu({
  paneId,
  onNativeSessions,
  onForkDialogOpenChange,
  children,
}: WorkbenchPaneMenuProps & { children?: ReactNode }) {
  const { t } = useTranslation('common')
  const split = useContext(PaneSplitActionsContext)
  const items: ActionMenuItem[] = []
  if (children) items.push({ id: 'workspace', label: null, custom: children })
  if (split) {
    items.push({
      label: t('workbench.split_pane_menu'),
      icon: PanelsLeftBottom,
      testId: `workbench-split-menu-${paneId}`,
      children: [
        ...splitDirections.map(([direction, icon]) => ({
          label: t(`workbench.split_${direction}`),
          icon,
          testId: `workbench-split-${direction}-${paneId}`,
          onSelect: () => split.onSplit(paneId, direction),
        })),
        { id: 'close-pane-separator', label: null, separator: true },
        {
          label: t('workbench.close_split_pane'),
          icon: X,
          testId: `workbench-close-pane-menu-${paneId}`,
          disabled: !split.splitMode,
          onSelect: () => split.onClose(paneId),
        },
      ],
    })
  }
  if (onForkDialogOpenChange) {
    items.push({
      label: t('workbench.task_fork_button'),
      icon: ArrowLeftRight,
      testId: 'fork-runtime-task-button',
      onSelect: () => onForkDialogOpenChange(true),
    })
  }
  if (onNativeSessions) {
    items.push({
      label: t('nativeSessions.title'),
      icon: History,
      testId: 'acp-sessions-open',
      onSelect: onNativeSessions,
    })
  }
  if (!items.length) return null
  return (
    <div data-testid="workbench-split-actions" className="flex h-full shrink-0 items-center">
      <ActionMenu
        ariaLabel={t('workbench.more')}
        testId={`workbench-pane-menu-${paneId}`}
        placement="bottom-end"
        density="dense"
        unstyledTrigger
        triggerClassName={PANE_HEADER_BUTTON_CLASS}
        itemClassName={PANE_MENU_ITEM_CLASS}
        items={items}
      />
    </div>
  )
})
