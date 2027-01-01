import { useContext } from 'react'
import { createCollaborationTranslator } from '@wegent/collaboration'
import { ComposerAvailabilityContext, useMenuRequest } from './composerAvailability'
import {
  ProjectWorkBar as SharedProjectWorkBar,
  type ProjectWorkBarProps,
} from '@wegent/collaboration/controls/ProjectWorkBar'
import { PROJECT_MENU_ACTION_BUTTON_CLASS } from '@wegent/collaboration/controls/project-work-bar-utils'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Monitor } from 'lucide-react'
import { navigateTo } from '@/lib/navigation'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useTranslation } from '@/hooks/useTranslation'

export function ProjectWorkBar({
  extensionContext = {},
  showWorkSection = true,
  ...props
}: Omit<
  ProjectWorkBarProps,
  'translate' | 'isMobile' | 'renderCreateSection' | 'renderWorkSection'
> & { extensionContext?: object; showWorkSection?: boolean }) {
  const { t, i18n } = useTranslation('common')
  const isMobile = useIsMobile()
  const request = useMenuRequest(useContext(ComposerAvailabilityContext)?.projects)
  return (
    <SharedProjectWorkBar
      {...props}
      projectMenuOpenSignal={request?.signal ?? props.projectMenuOpenSignal}
      projectMenuAnchorElement={request?.anchor ?? props.projectMenuAnchorElement}
      menuLabels={{
        search: t('workbench.search_projects_and_devices'),
        noResults: t('workbench.project_device_no_results'),
        localDevice: t('todo.workflow_execution_local_device'),
        ...props.menuLabels,
      }}
      translate={createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')}
      isMobile={isMobile}
      onSelectProjectWorkspace={
        props.onSelectProjectWorkspace
          ? (projectId, workspaceId) => props.onSelectProjectWorkspace?.(projectId, workspaceId)
          : undefined
      }
      renderCreateSection={closeMenu => (
        <>
          <DshContributionSlotSurface
            attachedClassName="contents"
            props={{ closeMenu, context: { onCreateProjectMode: props.onCreateProjectMode } }}
            slot={WEWORK_DSH_SLOTS.projectCreateSection}
          />
          <div>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              data-testid="project-picker-manage-devices"
              className={PROJECT_MENU_ACTION_BUTTON_CLASS}
              onClick={() => {
                closeMenu()
                navigateTo('/settings/connections')
              }}
            >
              <Monitor aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('workbench.manage_devices')}</span>
            </Button>
          </div>
        </>
      )}
      renderWorkSection={project =>
        showWorkSection ? (
          <ProjectWorkSection context={{ ...extensionContext, compact: isMobile, project }} />
        ) : null
      }
    />
  )
}

export function ProjectWorkSection({ context }: { context: object }) {
  return (
    <DshContributionSlotSurface
      attachedClassName="contents"
      props={{ context }}
      slot={WEWORK_DSH_SLOTS.projectWorkSection}
    />
  )
}
