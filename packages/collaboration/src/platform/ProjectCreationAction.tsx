import { Plus } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import { controlMenuTriggerDensity } from '../controls/recipes'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'

export function ProjectCreationAction({
  className,
  messages,
  onSelect,
  testId,
}: {
  className: string
  messages: { addProject: string }
  onSelect(opener: HTMLButtonElement): void
  testId: string
}) {
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      className={cn(
        className,
        'collaboration-project-create-trigger hover:opacity-90',
        controlMenuTriggerDensity.default
      )}
      data-testid={testId}
      aria-label={messages.addProject}
      onClick={event => onSelect(event.currentTarget)}
    >
      <Plus className="h-4 w-4" aria-hidden="true" />
      {messages.addProject}
    </ControlButton>
  )
}
