import { useState, type ReactNode } from 'react'
import { TextInputDialog } from '@/components/common/TextInputDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { SidebarTaskRenameContext, type RenameTarget } from './sidebarTaskRenameContext'
import type { DesktopSidebarProps } from './desktopSidebarTypes'

// Device discovery can move a row between lists while the user edits its title.
export function SidebarTaskRenameProvider({
  children,
  scope,
  onRename,
}: {
  children: ReactNode
  scope: string
  onRename: DesktopSidebarProps['onRenameRuntimeTask']
}) {
  const { t } = useTranslation('common')
  const [target, setTarget] = useState<RenameTarget | null>(null)
  const [previousScope, setPreviousScope] = useState(scope)
  if (previousScope !== scope) {
    setPreviousScope(scope)
    setTarget(null)
  }
  return (
    <SidebarTaskRenameContext.Provider value={onRename ? setTarget : null}>
      {children}
      {target && onRename && (
        <TextInputDialog
          open
          title={t('workbench.rename_chat')}
          label={t('workbench.chat_name', '会话名称')}
          description={t('workbench.rename_chat_description', '保持简短且易于识别')}
          initialValue={target.title}
          confirmLabel={t('workbench.save', '保存')}
          cancelLabel={t('workbench.cancel', '取消')}
          inputTestId={`rename-runtime-local-task-input-${target.address.taskId}`}
          confirmTestId={`confirm-rename-runtime-local-task-${target.address.taskId}`}
          onClose={() => setTarget(null)}
          onSubmit={title => onRename(target.address, title)}
        />
      )}
    </SidebarTaskRenameContext.Provider>
  )
}
