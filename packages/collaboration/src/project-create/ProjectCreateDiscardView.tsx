import { Button as ControlButton } from '../markdown/Button'
import { ProjectCreateConfigurationView } from './ProjectCreateConfigurationView'
import type { ProjectCreateLabels } from './types'

export type DiscardTarget = 'project' | 'group' | { workspace: string; label: string }

export function ProjectCreateDiscardView({
  target,
  labels,
  onKeepEditing,
  onDiscard,
}: {
  target: DiscardTarget
  labels: ProjectCreateLabels
  onKeepEditing(): void
  onDiscard(): void
}) {
  return (
    <ProjectCreateConfigurationView
      testId="collaboration-project-create-discard"
      onBack={onKeepEditing}
      backLabel={labels.keepEditing}
      footer={
        <ControlButton
          variant="unstyled"
          type="button"
          className="collaboration-primary-button"
          data-testid="collaboration-project-create-discard-confirm"
          onClick={onDiscard}
        >
          {typeof target === 'object' ? labels.switchWorkspaceConfirm : labels.discardDraft}
        </ControlButton>
      }
    >
      <p className="collaboration-project-create-discard-description">
        {typeof target === 'object'
          ? labels.switchWorkspaceDescription
          : target === 'project'
            ? labels.discardProjectDescription
            : labels.discardGroupDescription}
      </p>
    </ProjectCreateConfigurationView>
  )
}
