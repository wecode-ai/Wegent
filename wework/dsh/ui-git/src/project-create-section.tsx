import { PROJECT_MENU_ACTION_BUTTON_CLASS } from '@wegent/collaboration/controls/project-work-bar-utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Cloud } from 'lucide-react'

import { useTranslation } from '@/hooks/useTranslation'

interface GitProjectCreateSectionProps {
  closeMenu: () => void
  context: {
    onCreateProjectMode?: (mode: string) => void
  }
}

export default function GitProjectCreateSection({
  closeMenu,
  context,
}: GitProjectCreateSectionProps) {
  const { t } = useTranslation('common')
  if (!context.onCreateProjectMode) return null

  return (
    <div>
      <ControlButton
        variant="ghost"
        size="sm"
        type="button"
        data-testid="add-remote-project-option"
        onClick={() => {
          context.onCreateProjectMode?.('git')
          closeMenu()
        }}
        className={PROJECT_MENU_ACTION_BUTTON_CLASS}
      >
        <Cloud aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {t('workbench.add_remote_project', '添加远程项目')}
        </span>
      </ControlButton>
    </div>
  )
}
