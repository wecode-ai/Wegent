import { Activity, useMemo } from 'react'
import { IssueDetailDraftProvider } from '@wegent/collaboration'
import { WorkbenchStatusTools } from '@/components/layout/WorkbenchStatusBar'
import { WorkspaceTabPortalOwner } from '@/components/topnav/TitlebarActionsPortal'
import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { WorkbenchProvider } from '@/features/workbench/WorkbenchProvider'
import type { WorkbenchProviderProps } from '@/features/workbench/workbenchContextTypes'
import { navigateTo } from '@/lib/navigation'
import { lazyWorkspaceView } from './lazyWorkspaceView'
import { WorkspacePanel, type WorkspaceRouteProps } from './WorkspacePanel'
import { RuntimeInteractionsPage } from './WorkspaceViews'

// The search and queue shell need the workbench even without a conversation.
// Only load composer catalogs when a pending or historical detail can use them.
function InteractionProvider(props: WorkbenchProviderProps) {
  const interactions = useRuntimeInteractions()
  const loadCatalogs = Boolean(
    props.loadTaskComposerCatalogs &&
    (interactions?.pending.length ||
      interactions?.projectIssues?.items.length ||
      interactions?.history.length ||
      interactions?.replyDrafts.length)
  )
  // Draft edits do not change the catalog requirement.
  return useMemo(
    () => <WorkbenchProvider {...props} loadTaskComposerCatalogs={loadCatalogs} />,
    [props, loadCatalogs]
  )
}

const ConnectionsSettingsPage = lazyWorkspaceView(
  'pending-settings',
  async () =>
    (await import('@/components/settings/ConnectionsSettingsPage')).ConnectionsSettingsPage
)

function PendingSettings({ returnRoute }: { returnRoute: string }) {
  const { state, services, openRuntimeTask, refreshWorkLists } = useWorkbench()
  return (
    <ConnectionsSettingsPage
      services={services}
      devices={state.devices}
      onOpenRuntimeTask={openRuntimeTask}
      onRefreshWorkLists={refreshWorkLists}
      onBack={() => navigateTo(returnRoute)}
    />
  )
}

export function InteractionWorkbench({
  active,
  lifecycleStore,
  onOpenWeworkForAppshot,
  onWorkbenchStartupReadyChange,
  previousTabId,
  services,
  settingsRoute,
  tab,
  user,
}: WorkspaceRouteProps & { previousTabId?: string }) {
  const selectedId = new URL(tab.contentRoute, window.location.origin).searchParams.get(
    'interaction'
  )
  return (
    <WorkspaceTabPortalOwner ownerId={tab.id}>
      <WorkspacePanel tab={tab} active={active}>
        <InteractionProvider
          lifecycleStore={lifecycleStore}
          services={services}
          user={user}
          workspaceTabId={tab.id}
          appshotReceiver={
            active && onOpenWeworkForAppshot ? { onOpenWework: onOpenWeworkForAppshot } : undefined
          }
          loadTaskComposerCatalogs={active}
          composerAppsSourceActive={active}
          debugSnapshotEnabled={false}
          publishDebugSnapshots={false}
          consumePluginTrials={false}
          syncCoreDshModels={false}
          syncRemoteProjects={active}
          syncRuntimeTaskLifecycle={active}
          onStartupReadyChange={active ? onWorkbenchStartupReadyChange : undefined}
        >
          {active && <WorkbenchStatusTools />}
          {/* Settings covers the inbox without unmounting the selected interaction or its draft. */}
          {settingsRoute && <PendingSettings returnRoute={tab.contentRoute} />}
          <Activity mode={settingsRoute ? 'hidden' : 'visible'}>
            <IssueDetailDraftProvider scope={`${user.id}:${tab.id}`}>
              <RuntimeInteractionsPage
                previousTabId={active ? previousTabId : undefined}
                active={active && !settingsRoute}
                selectedId={selectedId}
              />
            </IssueDetailDraftProvider>
          </Activity>
        </InteractionProvider>
      </WorkspacePanel>
    </WorkspaceTabPortalOwner>
  )
}
