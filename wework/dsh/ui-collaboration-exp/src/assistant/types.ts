import type {
  ExperiencePrivateConversation,
  ExperienceProjectData,
  ExperienceProjectScope,
} from '../model'

export interface AssistantHomeProps {
  composerOverride?: import('react').ReactNode
  active: boolean
  stoppedRoles?: ReadonlyMap<string, React.ReactNode>
  panel?: AssistantHomePanel
  onPanelChange?(panel: AssistantHomePanel): void
  projects?: readonly ExperienceProjectData[]
  conversations?: readonly ExperiencePrivateConversation[]
  onOpenIssue?(project: ExperienceProjectScope, issueId: string): void
  onOpenConversation?(conversation: ExperiencePrivateConversation): void
  onSelectDevice?(deviceId: string): Promise<void>
}

export type AssistantHomePanel = 'recent' | 'team' | null
