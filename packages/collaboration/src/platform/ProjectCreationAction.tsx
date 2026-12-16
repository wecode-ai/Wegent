import { useRef } from 'react'
import { ChevronDown, FolderOpen, FolderPlus, Plus, SquarePen } from 'lucide-react'
import { ActionMenu } from '../controls/ActionMenu'
import { Button as ControlButton } from '../markdown/Button'
import { controlMenuTriggerDensity } from '../controls/recipes'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'

interface ProjectCreationActionLabels {
  addProject: string
  blankProject: string
  addFolder: string
  importExistingProject: string
}

export function ProjectCreationAction({
  className,
  messages,
  onSelect,
  supportsLocalImport,
  testId,
}: {
  className: string
  messages: ProjectCreationActionLabels
  onSelect(mode: 'blank' | 'folder' | 'existing', opener: HTMLButtonElement | null): void
  supportsLocalImport: boolean
  testId: string
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const optionTestIds =
    testId === 'collaboration-workspace-project-create'
      ? {
          blank: 'collaboration-workspace-project-create-blank',
          folder: 'collaboration-workspace-project-import-folder',
          existing: 'collaboration-workspace-project-open-existing',
        }
      : {
          blank: `${testId}-blank`,
          folder: `${testId}-folder`,
          existing: `${testId}-existing`,
        }
  const items = [
    {
      label: messages.blankProject,
      icon: SquarePen,
      testId: optionTestIds.blank,
      onSelect: () => onSelect('blank', triggerRef.current),
    },
    ...(supportsLocalImport
      ? [
          {
            label: messages.addFolder,
            icon: FolderPlus,
            testId: optionTestIds.folder,
            onSelect: () => onSelect('folder', triggerRef.current),
          },
          {
            label: messages.importExistingProject,
            icon: FolderOpen,
            testId: optionTestIds.existing,
            onSelect: () => onSelect('existing', triggerRef.current),
          },
        ]
      : []),
  ]
  const triggerClassName = cn(className, 'collaboration-project-create-trigger hover:opacity-90')

  if (items.length === 1) {
    return (
      <ControlButton
        variant="unstyled"
        type="button"
        className={cn(triggerClassName, controlMenuTriggerDensity.default)}
        data-testid={testId}
        aria-label={messages.addProject}
        onClick={event => onSelect('blank', event.currentTarget)}
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        {messages.addProject}
      </ControlButton>
    )
  }

  return (
    <ActionMenu
      triggerRef={triggerRef}
      density="default"
      ariaLabel={messages.addProject}
      items={items}
      menuTestId={`${testId}-menu`}
      placement="bottom-end"
      showTriggerTooltip={false}
      testId={testId}
      unstyledTrigger
      triggerClassName={triggerClassName}
      triggerLabel={
        <>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {messages.addProject}
          <ChevronDown className="h-4 w-4" aria-hidden="true" />
        </>
      }
    />
  )
}
