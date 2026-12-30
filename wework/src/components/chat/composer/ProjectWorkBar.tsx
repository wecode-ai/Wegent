import {
  ProjectWorkBar as SharedProjectWorkBar,
  type ProjectWorkBarProps,
} from '@wegent/collaboration/controls/ProjectWorkBar'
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
  const { t } = useTranslation('common')
  const isMobile = useIsMobile()
  return (
    <SharedProjectWorkBar
      {...props}
      menuLabels={{
        search: t('workbench.search_projects_and_devices'),
        noResults: t('workbench.project_device_no_results'),
        localDevice: t('todo.workflow_execution_local_device'),
        ...props.menuLabels,
      }}
      translate={(key, fallback, options) =>
        String(t(key, { ...options, ...(fallback ? { defaultValue: fallback } : {}) }))
      }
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
          <Button
            variant="unstyled"
            type="button"
            data-testid="project-picker-manage-devices"
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-muted md:min-h-8"
            onClick={() => {
              closeMenu()
              navigateTo('/settings/connections')
            }}
          >
            <Monitor aria-hidden className="size-4" />
            {t('workbench.manage_devices')}
          </Button>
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
