import { useMemo, useState, type ReactNode } from 'react'
import { MarkdownServicesProvider } from '@wegent/collaboration/markdown'
import { Button } from '@/components/ui/button'
import type { CollaborationProject } from '@wegent/collaboration'
import type { StandInBindingTarget } from '@/api/standIn'
import { StandInOnboarding } from '@/features/todo/StandInOnboarding'
import { usePersonalStandIn } from '@/features/todo/usePersonalStandIn'
import { useCollaborationMarkdownServices } from '@/features/todo/useCollaborationMarkdownServices'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { resolveWorkbenchDeviceId } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { useExperienceSources } from '../data/useExperienceSources'
import { useExperienceTasks } from '../data/useExperienceTasks'
import { COLLABORATION_EXP_TAB_ID, buildCollaborationExpRoute } from '../../routing'
import { selectTaskRows } from '../model'
import { ExperiencePanes, type ExperiencePane } from '../shell'
import { ExperienceThemeProvider } from '../shell/ExperienceThemeProvider'
import { AssistantConversationPane } from './AssistantConversationPane'
import { AssistantHome } from './AssistantHome'
import { AssistantHomeToolbar } from './AssistantHomeToolbar'
import { AssistantSourceContext, useAssistantSourceState } from './useAssistantSources'
import type { AssistantHomePanel } from './types'
import '../shell/ExperienceTheme.css'

interface AssistantWorkspaceProps {
  active: boolean
  binding: StandInBindingTarget
  services: WorkbenchServices
  conversation?: { deviceId: string; taskId: string }
  projects: CollaborationProject[]
  localDeviceId: string
  devices: DeviceInfo[]
  onSelectDevice(deviceId: string): Promise<void>
  onOpenWelcome?(): void
  stoppedRoles?: ReadonlyMap<string, React.ReactNode>
  headerActions?: ReactNode
  rightWorkspaceAction?: ReactNode
  stoppedContent?: ReactNode
  onClose(): void
}

/** The main assistant entry uses the same work, proposals and conversations as the experience. */
export default function AssistantWorkspace(props: AssistantWorkspaceProps) {
  const markdown = useCollaborationMarkdownServices()
  const { services } = props
  const api = services.standInApi
  const onboarding = usePersonalStandIn(
    services,
    props.binding.userId,
    props.binding.deviceId,
    props.localDeviceId,
    { active: props.active && !props.stoppedContent }
  )
  const content = (
    <ExperienceThemeProvider>
      <div
        className="collaboration-exp-app h-full min-h-0 min-w-0 overflow-hidden bg-background text-text-primary"
        data-testid="collaboration-exp-app"
      >
        <AssistantWorkspaceContent {...props} />
      </div>
    </ExperienceThemeProvider>
  )
  return (
    <div className="min-h-0 min-w-0 flex-1" data-testid="stand-in-experience">
      <MarkdownServicesProvider value={markdown}>
        {api ? (
          <StandInOnboarding
            api={api}
            userId={props.binding.userId}
            deviceId={props.binding.deviceId}
            active={props.active}
            managedRecovery={Boolean(props.stoppedContent)}
            bypass={Boolean(
              props.onOpenWelcome ||
              props.conversation ||
              (props.localDeviceId && props.binding.deviceId !== props.localDeviceId)
            )}
            configuration={{
              settings: onboarding.saved,
              loading: onboarding.loading,
              error: onboarding.error,
              projects: props.projects,
              localDeviceId: props.localDeviceId,
              devices: props.devices,
              executionDeviceId: props.binding.deviceId,
              onSelectDevice: props.stoppedContent ? undefined : props.onSelectDevice,
              services,
              onSave: onboarding.save,
              onReload: onboarding.reload,
            }}
            onClose={props.onClose}
          >
            {resumeSetup => (
              <>
                {resumeSetup}
                {content}
              </>
            )}
          </StandInOnboarding>
        ) : (
          content
        )}
      </MarkdownServicesProvider>
    </div>
  )
}

function AssistantWorkspaceContent({
  active,
  binding,
  conversation,
  onSelectDevice,
  onOpenWelcome,
  stoppedRoles,
  services: assistantServices,
  headerActions,
  rightWorkspaceAction,
  stoppedContent,
}: AssistantWorkspaceProps) {
  const { state, services } = useWorkbench()
  const tabs = useOptionalWorkspaceTabs()
  const cloud = useOptionalCloudConnection()
  const { t, i18n } = useTranslation('collaborationExp')
  const { t: common } = useTranslation('common')
  const stoppedConversation =
    stoppedContent &&
    conversation &&
    resolveWorkbenchDeviceId(state.devices, conversation.deviceId) ===
      resolveWorkbenchDeviceId(state.devices, binding.deviceId)
  const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en'
  const sources = useExperienceSources(services, state.user, cloud.isConnected, locale)
  const viewer = Number(state.user?.id ?? binding.userId)
  const viewers = useMemo(() => [...new Set([viewer, binding.userId])], [viewer, binding.userId])
  const tasks = useExperienceTasks(sources, viewers, active && Boolean(state.user), 'related')
  const conversations = selectTaskRows(
    { projects: tasks.projects, viewer, runtimeWork: state.runtimeWork },
    { relevance: 'all' }
  ).flatMap(row => row.conversations.items)
  const [panel, setPanel] = useState<AssistantHomePanel>(null)
  const assistantSource = useAssistantSourceState(
    active,
    !stoppedContent,
    binding,
    assistantServices,
    Boolean(stoppedContent)
  )
  const taskSearch = tabs?.tabs
    .find(tab => tab.id === COLLABORATION_EXP_TAB_ID)
    ?.contentRoute.split('?')[1]
  const openIssue = (
    projectId: string,
    projectStore: string,
    issueId: string,
    discussion?: string
  ) =>
    navigateTo(
      buildCollaborationExpRoute(taskSearch, {
        view: 'tasks',
        projectId,
        projectStore,
        issueId,
        discussion,
        nodeId: null,
        commentId: null,
        focusRequest: null,
        inspector: null,
        timelineFilter: null,
        projectView: null,
        assistantDeviceId: null,
        assistantTaskId: null,
      })
    )
  const panes: ExperiencePane[] = [
    {
      id: 'assistant',
      title: t('assistant.pageTitle'),
      scroll: false,
      minWidth: 280,
      defaultWidth: 900,
      actions: (
        <>
          {onOpenWelcome && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="stand-in-dashboard-welcome"
              onClick={onOpenWelcome}
            >
              {common('standIn.personal.default_role')}
            </Button>
          )}
          <AssistantHomeToolbar panel={panel} onPanelChange={setPanel} />
          {headerActions}
          {!conversation && rightWorkspaceAction}
        </>
      ),
      content: (
        <AssistantHome
          active={active}
          stoppedRoles={stoppedRoles}
          panel={panel}
          composerOverride={stoppedConversation ? null : stoppedContent}
          onPanelChange={setPanel}
          projects={tasks.projects}
          conversations={conversations}
          onSelectDevice={onSelectDevice}
          onOpenIssue={(project, issueId) => openIssue(project.id, project.store, issueId)}
          onOpenConversation={({ issueSource, key, address }) => {
            if (issueSource) {
              openIssue(issueSource.projectId, issueSource.projectStore, issueSource.issueId, key)
              return
            }
            const params = new URLSearchParams({
              userId: String(binding.userId),
              assistantDeviceId: address.deviceId,
              assistantTaskId: address.taskId,
            })
            navigateTo(`/stand-in?${params}`)
          }}
        />
      ),
    },
  ]
  if (conversation)
    panes.push({
      id: 'assistant-conversation',
      title: t('private.title'),
      scroll: false,
      minWidth: 320,
      defaultWidth: 560,
      onBack: () => navigateTo('/stand-in'),
      actions: rightWorkspaceAction,
      content: (
        <AssistantConversationPane
          active={active}
          address={conversation}
          stoppedRoles={stoppedRoles}
          stoppedContent={stoppedConversation ? stoppedContent : undefined}
        />
      ),
    })
  return (
    <AssistantSourceContext.Provider value={assistantSource}>
      <ExperiencePanes panes={panes} />
    </AssistantSourceContext.Provider>
  )
}
