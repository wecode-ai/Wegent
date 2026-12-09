import type {
  ExperiencePrivateConversation,
  ExperienceProjectData,
  ExperienceProjectScope,
} from '../model'

export interface AssistantHomeProps {
  composerOverride?: import('react').ReactNode
  active: boolean
  stoppedRoleIds?: readonly string[]
  panel?: AssistantHomePanel
  onPanelChange?(panel: AssistantHomePanel): void
  projects?: readonly ExperienceProjectData[]
  conversations?: readonly ExperiencePrivateConversation[]
  onOpenIssue?(project: ExperienceProjectScope, issueId: string): void
  onOpenConversation?(conversation: ExperiencePrivateConversation): void
  onSelectDevice?(deviceId: string): Promise<void>
}

export type AssistantHomePanel = 'recent' | 'team' | null
