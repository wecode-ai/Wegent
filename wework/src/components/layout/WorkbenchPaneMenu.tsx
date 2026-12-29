import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { PanelBottom, PanelLeft, PanelRight, PanelsLeftBottom, PanelTop, X } from 'lucide-react'
import { PANE_HEADER_BUTTON_CLASS, PANE_MENU_ITEM_CLASS } from './paneHeaderStyles'
import type { WorkbenchSplitDirection } from './workbenchSplitLayout'

export function WorkbenchPaneMenu({
  paneId,
  canClose,
  onSplit,
  onClose,
}: {
  paneId: string
  canClose: boolean
  onSplit: (paneId: string, direction: WorkbenchSplitDirection) => void
  onClose: (paneId: string) => void
}) {
  const { t } = useTranslation('common')
  return (
    <ActionMenu
      ariaLabel={t('workbench.split_pane_menu', '分屏操作')}
      testId={`workbench-pane-menu-${paneId}`}
      placement="bottom-end"
      density="dense"
      icon={PanelsLeftBottom}
      unstyledTrigger
      triggerClassName={PANE_HEADER_BUTTON_CLASS}
      itemClassName={PANE_MENU_ITEM_CLASS}
      items={[
        {
          label: t('workbench.split_left', '向左分屏'),
          icon: PanelLeft,
          testId: `workbench-split-left-${paneId}`,
          onSelect: () => onSplit(paneId, 'left'),
        },
        {
          label: t('workbench.split_right', '向右分屏'),
          icon: PanelRight,
          testId: `workbench-split-right-${paneId}`,
          onSelect: () => onSplit(paneId, 'right'),
        },
        {
          label: t('workbench.split_up', '向上分屏'),
          icon: PanelTop,
          testId: `workbench-split-up-${paneId}`,
          onSelect: () => onSplit(paneId, 'up'),
        },
        {
          label: t('workbench.split_down', '向下分屏'),
          icon: PanelBottom,
          testId: `workbench-split-down-${paneId}`,
          onSelect: () => onSplit(paneId, 'down'),
        },
        { id: 'close-pane-separator', label: null, separator: true },
        {
          label: t('workbench.close_split_pane', '关闭分屏'),
          icon: X,
          testId: `workbench-close-pane-menu-${paneId}`,
          disabled: !canClose,
          onSelect: () => onClose(paneId),
        },
      ]}
    />
  )
}
