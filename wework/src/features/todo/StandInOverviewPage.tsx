import { PublishAssistant, type Publication, type PublishHandle } from './PublishAssistant'
import { parseAgentCopy } from './agentCopySource'
import {
  getPortalTargetElement,
  usePortalTarget,
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { weworkDestinationRoute } from '@/features/notifications/scheme'
import { OpenWorkspacePageAction } from '@/features/workspace-tabs/OpenWorkspacePageAction'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { useWorkbenchTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import { assistantPortableSettings } from '@/api/personalAssistantAccount'
import {
  standInConversationTaskId,
  standInRoleName,
  type StandInShareEntry,
  type StandInTeam,
} from '@/api/personalStandIn'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import {
  standInIndependentIssueOrigin,
  standInOrigin,
  standInState,
} from '@/features/notifications/standInNotifications'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkspaceNavigationDetail } from '@/lib/navigation'
import { navigateTo, WORKSPACE_NAVIGATION_EVENT } from '@/lib/navigation'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { isStandInMemoryReviewTask } from '@/lib/runtime-task-visibility'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { RuntimeTaskAddress } from '@/types/api'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { useDOMEvent, useEscapeKey, useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { dequal } from 'dequal'
import { ArrowLeft, ChartNoAxesColumn, PanelRight, SlidersHorizontal, Workflow } from 'lucide-react'
import type { ComponentProps, ReactNode, Ref } from 'react'
import {
  useCallback,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { StandInAssignment, StandInAssignmentAction } from './StandInAssignment'
import { StandInReport } from './StandInReport'
import { StandInHandoffSession } from './StandInHandoff'
import type { ExternalProjectDirectory } from './standInExternalApproval'
import { StandInConversation } from './StandInConversation'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInSettingsError, StandInSettingsHeader } from './StandInSettingsLayout'
import { StandInDetailsPopover } from './StandInDetailsPopover'
import { StandInFeedbackAttention } from './StandInFeedbackAttention'
import type { activeStandInBranchRows } from './standInDelegatedBranches'
import {
  assistantDefinitionName,
  type PersonalAssistantDefinition,
} from '@/api/personalAssistantAccount'
import { StandInGhostRevisionPanel } from './StandInGhostRevisionPanel'
import { StandInCalendarAction, StandInHeader } from './StandInHeader'
import { useAvailableDshRoute } from '@/features/dsh-runtime/useAvailableDshRoutes'
import { StandInSchedulePane } from './StandInSchedules'
import { useStandInSchedules } from './standInScheduleContext'
import { StandInMemoryPanel } from './StandInMemoryPanel'
import { StandInOnboarding } from './StandInOnboarding'
import { StandInWelcome, type StandInStarterRequest } from './StandInWelcome'
import { createStandInOverviewSource, standInOverviewSourceKey } from './standInOverviewSource'
import { StandInPrimaryProfile } from './StandInPrimaryProfile'
import { StandInGroupVisibilitySetting } from './StandInGroupVisibilitySetting'
import { feedbackAttentionForRole, standInProcessingFailure } from './standInProcessingFailure'
import { StandInProcessingNotice } from './StandInProcessingNotice'
import { StandInProposalCard } from './StandInProposalCard'
import { StandInReviewDialog } from './StandInReviewDialog'
import { StandInNavigation } from './StandInRoleSelector'
import type { StandInSettingsShortcut } from './StandInSettingsLayout'
import type { StandInSettingsHandle } from './StandInSettingsPage'
import { StandInSettingsPage } from './StandInSettingsPage'
import { StandInTeamAndShareControls } from './StandInTeamAndShareControls'
import { StandInToolbarAction } from './StandInToolbarAction'
import { collectStandInOverview, standInWorkRole } from './standInWork'
import { StandInWorkList } from './StandInWorkList'
import { usePersonalStandIn } from './usePersonalStandIn'
import { useStandInInbox } from './useStandInInbox'
import { useStandInProcessingStatus } from './useStandInProcessingStatus'
import { resolveAssistantExecutionDevice } from './personalAssistantDeviceSettings'
import { useStandInRoleCatalog, type StandInRoleSource } from './useStandInRoleCatalog'

type OverviewProps = Omit<ComponentProps<typeof StandInSettingsPage>, 'ref'> & StandInRoleSource
let transferredDraftSequence = 0
const conversationEditor =
  '[data-testid="stand-in-conversation"] [data-testid="chat-message-input"][contenteditable="true"]'

function OpenAssistantPage({
  userId,
  deviceId,
  roleId,
  name,
}: {
  userId: number
  deviceId: string
  roleId: string
  name?: string
}) {
  const { t } = useTranslation('common')
  const target = usePortalTarget('stand-in-sidebar-action', false)
  return target
    ? createPortal(
        <OpenWorkspacePageAction
          contentRoute={() =>
            weworkDestinationRoute({ kind: 'assistant', userId, deviceId, roleId })
          }
          title={
            name?.trim() ||
            t(
              roleId === '@primary'
                ? 'standIn.personal.default_role'
                : 'standIn.personal.unnamed_assistant'
            )
          }
        />,
        target
      )
    : null
}

/** Hosts personal conversations, work and settings on the selected Executor. */
export function StandInOverviewPage({
  onOpenTask,
  detailsState,
  initialPrimaryProfile = false,
  starterHome = false,
  pendingStarter,
  onStarterRequestChange,
  assigning = false,
  onAssignChange,
  reportOpen,
  onReportChange,
  initialWorkView = 'work',
  settingsRequestKey,
  onSettingsRequestOpened,
  active = true,
  ref,
  onSelectLocation,
  initialSelectedRoleId,
  headerActions,
  rightWorkspaceAction,
  primarySettingsActions,
  groupVisibility,
  roleLifecycleActions,
  directoryErrorForDevice,
  isKnownAssistantDevice,
  localDeviceId,
  entryRequestKey,
  entryRoute = '/stand-in',
  primaryDeviceId,
  linkedRole,
  roleLocations,
  account,
  onBindDevice,
  onSelectAssistantDevice,
  ...props
}: OverviewProps & {
  projectDirectory?: Omit<ExternalProjectDirectory, 'projects'>
  onOpenTask?(address: RuntimeTaskAddress): Promise<void> | void
  initialPrimaryProfile?: boolean
  starterHome?: boolean
  pendingStarter?: StandInStarterRequest
  onStarterRequestChange?(request?: StandInStarterRequest): void
  assigning?: boolean
  onAssignChange?(open: boolean, roleId?: string, device?: string): void
  reportOpen?: boolean
  onReportChange?(open: boolean): void
  initialWorkView?: 'work' | 'scheduled' | 'create'
  detailsState?: [string | null, (scope: string | null) => void]
  settingsRequestKey?: string
  onSettingsRequestOpened?(key: string): void
  active?: boolean
  ref?: Ref<Pick<StandInSettingsHandle, 'requestLeave'> & { closeSettings(): void }>
  onSelectLocation?(deviceId: string, roleId?: string, openSettings?: boolean): void
  initialSelectedRoleId?: string
  headerActions?: ReactNode
  rightWorkspaceAction?: ReactNode
  stoppedContent?: ReactNode
  primarySettingsActions?: ReactNode
  groupVisibility?: ComponentProps<typeof StandInPrimaryProfile>['groupVisibility']
  roleLifecycleActions?(definition: PersonalAssistantDefinition): ReactNode
  directoryErrorForDevice?: (deviceId: string) => string | undefined
  localDeviceId?: string
  entryRequestKey?: number
  entryRoute?: string
  linkedRole?: string
  onBindDevice?(roleId: string, device: string): Promise<void>
  onSelectAssistantDevice?(deviceId: string): Promise<void>
}) {
  const { t } = useTranslation('common')
  const { items: taskReminderItems, unreadMessageCounts } = useWorkbenchTaskReminders()
  const state = usePersonalStandIn(
    props.services,
    props.userId,
    props.initialDeviceId,
    localDeviceId,
    { active }
  )
  const { saved, reload, refreshIfBehind } = state
  const primaryDefinition = account?.definitions.find(entry => entry.roleId === '@primary')
  const publishRef = useRef<PublishHandle>(null)
  const [publication, setPublication] = useState<Publication>()
  const publish = publication?.mode === 'notice' ? undefined : publication
  const entryCopy = useMemo(
    () => parseAgentCopy(entryRoute, props.userId),
    [entryRoute, props.userId]
  )
  const [copySource, setCopySource] = useState(entryCopy)
  const manualOnly = Boolean(
    primaryDefinition?.stopped || primaryDefinition?.startPending || props.stoppedContent
  )
  const manualCreate = manualOnly || !!copySource
  // A device switch remounts this page with the selected assistant on the same create route.
  const createOnEntry = initialWorkView === 'create' && !initialSelectedRoleId
  const unified = useUnifiedWorkspace()
  const [overview] = useState(() =>
    createStandInOverviewSource({
      roleId:
        props.initialProfileId === '@primary'
          ? undefined
          : (props.initialProfileId ??
            (initialSelectedRoleId === '@primary' ? undefined : initialSelectedRoleId)),
      profile:
        createOnEntry && manualCreate
          ? 'create'
          : initialWorkView === 'scheduled'
            ? props.initialProfileId && props.initialProfileId !== '@primary'
              ? 'role'
              : 'primary'
            : initialPrimaryProfile || props.initialProfileId === '@primary'
              ? 'primary'
              : props.initialProfileId
                ? 'role'
                : null,
      calendarRequest: initialWorkView === 'scheduled' ? 1 : 0,
      settingsRequestKey,
      entryRequestKey,
    })
  )
  const localDetails = useState<string | null>(null)
  const [openDetailsScope, setOpenDetailsScope] = detailsState ?? localDetails
  const detailsId = useId()
  const triggerId = useWorkspaceTabPortalTargetId(detailsId)
  const detailsTrigger = usePortalTargetRef(triggerId)
  const overviewRef = useRef<HTMLElement>(null)
  const focusConversation = useRef(false)
  const profileTrigger = useRef<HTMLElement | null>(null)
  const rememberProfileTrigger = useCallback(
    (trigger?: HTMLElement) => {
      if (trigger) profileTrigger.current = trigger
      else if (overview.getSnapshot().profile === null)
        profileTrigger.current =
          document.activeElement instanceof HTMLElement && document.activeElement !== document.body
            ? document.activeElement
            : null
    },
    [overview]
  )
  const {
    setRoleId,
    setProfile,
    setCalendarRequest,
    setExampleDraft,
    resolveProposal,
    requestNavigation,
  } = overview
  const [localReport, setLocalReport] = useState(false)
  const setReport = onReportChange ?? setLocalReport
  const [review, setReview] = useState<{ proposalId: string } | 'status' | 'work' | null>(null)
  const [chooser, setChooser] = useState<
    | {
        mode: 'create' | 'templates' | 'collapsed'
        trigger?: HTMLElement
        previousMode?: 'templates' | 'collapsed'
      }
    | undefined
  >(() => (createOnEntry && !manualCreate ? { mode: 'create' } : undefined))
  const [createViaChat, setCreateViaChat] = useState(false)
  const clearStarter = () => {
    onStarterRequestChange?.()
  }
  const [guideOpen, setGuideOpen] = useState(false)
  const panelRef = useRef<StandInSettingsHandle>(null)
  const schedules = useStandInSchedules()
  const showingSchedules = Boolean(schedules?.mode)
  const leavePanel = useStableEvent((action: () => void) => {
    const leaveSchedules = () => {
      if (schedules?.mode) schedules.requestLeave(action)
      else action()
    }
    if (publishRef.current) publishRef.current.requestLeave(leaveSchedules)
    else if (panelRef.current) panelRef.current.requestLeave(leaveSchedules)
    else leaveSchedules()
  })
  useImperativeHandle(ref, () => ({
    requestLeave: leavePanel,
    closeSettings: () => setProfile(null),
  }))
  const deviceId = state.loadedDeviceId ?? props.initialDeviceId ?? saved?.executionDeviceId
  const api = props.services.standInApi
  const [selectedTeam, setSelectedTeam] = useState<{ owner: string; id: string } | null>(null)
  const teamOwner = JSON.stringify([props.userId, deviceId])
  const [selectedShare, setSelectedShare] = useState<{
    owner: string
    entry: StandInShareEntry
  } | null>(null)
  const shared = selectedShare?.owner === teamOwner ? selectedShare.entry : undefined
  const sharedScope = shared
    ? (`shared:${shared.owner_user_id}:${shared.resource_kind}:${shared.source_id}` as const)
    : undefined
  const team =
    selectedTeam?.owner === teamOwner
      ? saved?.teams?.find(team => team.id === selectedTeam.id)
      : undefined
  const teamScope = team ? (`team:${team.id}` as const) : undefined
  const teamLead = team?.leadId === '@primary' ? undefined : team?.leadId
  const openTeam = (team: StandInTeam) => {
    clearStarter()
    setChooser(undefined)
    setCreateViaChat(false)
    setSelectedShare(null)
    setSelectedTeam({ owner: teamOwner, id: team.id })
    setOpenDetailsScope(null)
  }
  const deviceStopped = Boolean(props.stoppedContent && deviceId === primaryDeviceId)
  const openProfile = (
    target: NonNullable<Parameters<typeof setProfile>[0]>,
    trigger?: HTMLElement
  ) => {
    if (linkedRole && target === 'primary' && primaryDeviceId) {
      onSelectLocation?.(primaryDeviceId)
      return
    }
    focusConversation.current = false
    rememberProfileTrigger(trigger)
    setProfile(target)
  }
  const openCreate = useStableEvent((trigger?: HTMLElement, fromEntry = false) => {
    const source = fromEntry ? entryCopy : undefined
    setCopySource(source)
    onAssignChange?.(false)
    setReport(false)
    setCalendarRequest(0)
    if (manualOnly || source) {
      openProfile('create', trigger)
      return
    }
    setChooser(current => ({
      mode: 'create',
      trigger,
      previousMode: current?.mode === 'create' ? current.previousMode : current?.mode,
    }))
  })
  const live = active && !deviceStopped
  const processing = useStandInProcessingStatus(
    api,
    props.userId,
    deviceId ?? '',
    live && !!deviceId
  )
  const inbox = useStandInInbox(api, props.userId, deviceId, live)

  const bindPrimaryDeviceForProposal = useStableEvent(async (device: string) => {
    if (onBindDevice) {
      await onBindDevice('@primary', device)
      return
    }
    if (onSelectAssistantDevice) {
      await onSelectAssistantDevice(device)
      return
    }
    if (onSelectLocation) onSelectLocation(device, '@primary')
    else state.setDeviceId(device)
  })
  const observation = useMemo(
    () => ({
      api,
      userId: props.userId,
      deviceId,
      active,
      pollProposals: !deviceStopped,
      saved,
      settingsRequestKey,
      onSettingsRequestOpened,
      initialProfileId: props.initialProfileId,
      assigning,
      entryRequestKey,
      entryRoute,
      primaryDeviceId,
      devices: props.devices,
      onBindPrimaryDevice:
        onBindDevice || onSelectAssistantDevice || onSelectLocation
          ? bindPrimaryDeviceForProposal
          : undefined,
      onSelectLocation,
      onOpenTask,
      reload,
      refreshIfBehind,
      refreshInbox: inbox.refresh,
      rememberProfileTrigger,
      requestLeave: leavePanel,
      closeReview: () => setReview(null),
      closeDetails: () => setOpenDetailsScope(null),
      clearConversationSelection: () => {
        setReport(false)
        setSelectedTeam(null)
        setSelectedShare(null)
      },
      openCreateChooser: () => openCreate(undefined, true),
    }),
    [
      api,
      props.userId,
      deviceId,
      active,
      deviceStopped,
      saved,
      settingsRequestKey,
      onSettingsRequestOpened,
      props.initialProfileId,
      assigning,
      entryRequestKey,
      entryRoute,
      primaryDeviceId,
      props.devices,
      onBindDevice,
      onSelectAssistantDevice,
      bindPrimaryDeviceForProposal,
      onSelectLocation,
      onOpenTask,
      reload,
      refreshIfBehind,
      inbox.refresh,
      rememberProfileTrigger,
      setOpenDetailsScope,
      leavePanel,
      setReport,
      openCreate,
    ]
  )
  const subscribe = useCallback(
    (listener: () => void) => overview.subscribe(observation, listener),
    [overview, observation]
  )
  const view = useSyncExternalStore(subscribe, overview.getSnapshot, overview.getSnapshot)
  const { roleId, profile, calendarRequest, exampleDraft } = view
  const creatingAssistant = chooser?.mode === 'create'
  const conversationRole = shared ? undefined : team ? teamLead : roleId
  const conversationScope = sharedScope ?? teamScope
  const definition = account?.definitions.find(entry => entry.roleId === (roleId ?? '@primary'))
  const deviceManagedByRecovery = deviceStopped && (roleId ?? '@primary') === '@primary'
  const primaryBoundDevice =
    primaryDeviceId ?? primaryDefinition?.bot.spec?.execution_policy?.environment_id
  const boundDevice = roleId
    ? definition?.bot.spec?.execution_policy?.environment_id
    : primaryBoundDevice
  const primaryConversationDevice =
    primaryDefinition && deviceId && isKnownAssistantDevice
      ? resolveAssistantExecutionDevice(
          primaryBoundDevice,
          primaryDefinition.bot.spec?.execution_policy?.environment_id,
          primaryDeviceId ?? deviceId,
          isKnownAssistantDevice
        )
      : primaryBoundDevice || primaryDeviceId || deviceId
  const conversationDevice =
    !conversationScope && definition && deviceId && isKnownAssistantDevice
      ? resolveAssistantExecutionDevice(
          boundDevice,
          primaryDefinition?.bot.spec?.execution_policy?.environment_id,
          primaryDeviceId ?? deviceId,
          isKnownAssistantDevice
        )
      : (!conversationScope && boundDevice) || deviceId
  const activeConversationRole = creatingAssistant ? undefined : conversationRole
  const activeConversationScope = creatingAssistant ? undefined : conversationScope
  const activeConversationDevice = creatingAssistant
    ? primaryConversationDevice
    : conversationDevice
  const conversationDefinition = account?.definitions.find(
    item => item.roleId === (activeConversationRole ?? '@primary')
  )
  const conversationUser = props.userId
  const [bindingPending, setBindingPending] = useState(false)
  const [bindingError, setBindingError] = useState('')

  const sameOwner = view.api === api && view.userId === props.userId && view.deviceId === deviceId
  const proposal = sameOwner ? view.proposal : null
  const resolvedProposal = sameOwner ? view.resolvedProposal : null
  const proposalError = sameOwner ? view.proposalError : null
  const proposalSaveError = sameOwner ? view.proposalSaveError : null
  const resolving = sameOwner && view.resolving
  const focusTarget = useMemo(
    () => ({
      get current() {
        if (focusConversation.current) {
          const editor = overviewRef.current?.querySelector<HTMLElement>(conversationEditor)
          if (editor) return editor
        }
        return profileTrigger.current?.isConnected
          ? profileTrigger.current
          : getPortalTargetElement(triggerId)
      },
    }),
    [triggerId]
  )
  useFocusRequest(focusTarget, view.focusRequest, {
    enabled: active && profile === null && view.focusRequest > 0,
  })
  useDOMEvent<CustomEvent<WorkspaceNavigationDetail>>(
    'window',
    WORKSPACE_NAVIGATION_EVENT,
    event => {
      const route = event.detail?.contentRoute
      if (route && (entryRequestKey === undefined || route === entryRoute)) requestNavigation(route)
    },
    { enabled: active }
  )
  const bindPrimaryDevice = useStableEvent(async (device: string) => {
    if (deviceManagedByRecovery) return
    if (definition && onBindDevice) {
      setBindingPending(true)
      setBindingError('')
      try {
        await onBindDevice(definition.roleId, device)
      } catch (error) {
        setBindingError(getStandInErrorMessage(error))
      } finally {
        setBindingPending(false)
      }
      return
    }
    if (onSelectLocation) onSelectLocation(device, '@primary', true)
    else state.setDeviceId(device)
  })
  const openAssistantDialog = (open: () => void) =>
    leavePanel(() => {
      onAssignChange?.(false)
      setReport(false)
      setReview(null)
      setProfile(null)
      setOpenDetailsScope(null)
      setDelegationTarget(null)
      open()
    })
  const openMemory = useStableEvent(() => leavePanel(() => openProfile('memory')))
  const [delegationTarget, setDelegationTarget] = useState<{
    scope: string
    anchor: HTMLElement
  } | null>(null)
  const scopeFor = (device?: string, role?: string, scope?: string) =>
    JSON.stringify([props.userId, device, role, scope, active])
  const detailsScope = scopeFor(deviceId, conversationRole, conversationScope)
  const delegationAvailable = !deviceStopped && !shared && api && deviceId && saved
  const delegationAnchor =
    delegationAvailable &&
    active &&
    delegationTarget?.scope === detailsScope &&
    delegationTarget.anchor.isConnected
      ? delegationTarget.anchor
      : null
  const detailsDisabled = (!state.saved && state.loading) || state.saving
  const detailsOpen = openDetailsScope === detailsScope && !detailsDisabled
  const showDetails = (scope: string) => {
    setDelegationTarget(null)
    setOpenDetailsScope(scope)
  }
  const personalAssistant = !team && !shared && !creatingAssistant && !!saved
  const showingReport = !showingSchedules && personalAssistant && (reportOpen ?? localReport)
  const conversationHidden = !!publish || showingSchedules || showingReport
  useEscapeKey(
    () => setReport(false),
    showingReport &&
      active &&
      !review &&
      !profile &&
      !detailsOpen &&
      !delegationAnchor &&
      !guideOpen,
    overviewRef
  )
  const directory = useStandInRoleCatalog(
    { account, primaryDeviceId: primaryConversationDevice, roleLocations, isKnownAssistantDevice },
    state.draft?.roles
  )
  const { roles, retired: retiredRoles } = directory
  const role = useMemo(
    () =>
      roleLocations?.find(entry => entry.role.id === roleId && entry.deviceId === deviceId)?.role ??
      (roleId ? directory.unlocatedRoles.get(roleId) : undefined),
    [roleLocations, roleId, deviceId, directory]
  )
  const activityRoleId = roleId ?? '@primary'
  const roleInbox = inbox.items.filter(
    work =>
      work.roleId === activityRoleId &&
      (work.messageCount > 0 || work.task) &&
      !(work.task && isStandInMemoryReviewTask(work.task))
  )
  const { work, findConversation, findWork } = useMemo(
    () =>
      collectStandInOverview(
        taskReminderItems,
        inbox.items,
        deviceId,
        props.projects,
        props.devices,
        props.userId
      ),
    [taskReminderItems, inbox.items, deviceId, props.projects, props.devices, props.userId]
  )
  const items = useMemo(
    () =>
      work
        .filter(item => {
          const issue = standInIndependentIssueOrigin(item) ?? standInOrigin(item)
          if (typeof issue?.userId === 'number' && issue.userId !== props.userId) return false
          return (
            standInWorkRole(item) === activityRoleId &&
            (item.address.deviceId === deviceId ||
              (roleId &&
                role?.previousExecutionDevices?.includes(item.address.deviceId) &&
                issue?.userId === props.userId))
          )
        })
        .sort((a, b) => standInState(b).updatedAt.localeCompare(standInState(a).updatedAt)),
    [work, props.userId, activityRoleId, deviceId, roleId, role?.previousExecutionDevices]
  )
  const conversationTaskId =
    findConversation(conversationDevice, roleId)?.address.taskId ??
    standInConversationTaskId(props.userId, roleId)
  const roleItems = useMemo(
    () =>
      items.filter(item => {
        const origin = item.task.runtimeHandle?.origin as
          | { roleDelegation?: { ancestors?: string[] } }
          | undefined
        return origin?.roleDelegation?.ancestors?.[0] !== conversationTaskId
      }),
    [items, conversationTaskId]
  )
  const selectRole = (
    id?: string,
    executionDevice?: string,
    action?: 'assign' | 'details' | 'created'
  ) => {
    const assign = action === 'assign'
    if (assign || action === 'created') setReport(false)
    clearStarter()
    setChooser(undefined)
    setCreateViaChat(false)
    setSelectedTeam(null)
    setSelectedShare(null)
    const target =
      executionDevice ??
      (id
        ? (roleLocations?.find(entry => entry.role.id === id)?.deviceId ??
          roles.find(role => role.id === id)?.executionDeviceId)
        : primaryDeviceId)
    if (action === 'details') showDetails(scopeFor(target ?? deviceId, id))
    else setOpenDetailsScope(null)
    onAssignChange?.(assign, id, target)
    if (target && (target !== deviceId || linkedRole) && onSelectLocation) {
      onSelectLocation(target, id ?? '@primary')
      return
    }
    if (action === 'created') {
      focusConversation.current = true
      if (target && target !== deviceId) state.setDeviceId(target)
      else reload()
    }
    setCalendarRequest(0)
    setRoleId(id)
    setReview(null)
    setProfile(null)
  }
  const chooseRole = (id?: string, executionDevice?: string, action?: 'assign' | 'details') =>
    leavePanel(() => selectRole(id, executionDevice, action))
  const closeChooser = () => {
    const mode = chooser?.mode === 'create' ? chooser.previousMode : 'collapsed'
    setChooser(mode ? { mode } : undefined)
    const trigger =
      chooser?.trigger ??
      overviewRef.current?.querySelector<HTMLElement>('[data-testid="stand-in-chat-templates"]')
    trigger?.focus()
  }
  const selectTemplate = (prompt: string) => {
    const create = chooser?.mode === 'create'
    setChooser({ mode: 'collapsed' })
    if (create) {
      setCreateViaChat(true)
      if (primaryDeviceId && (primaryDeviceId !== deviceId || linkedRole) && onSelectLocation) {
        onStarterRequestChange?.({
          id: --transferredDraftSequence,
          text: prompt,
          deviceId: primaryDeviceId,
        })
        onSelectLocation(primaryDeviceId, '@primary')
        return
      }
      setSelectedTeam(null)
      setSelectedShare(null)
      setRoleId(undefined)
    }
    overview.draftExample(prompt)
  }
  const applyProposal = async (accept: boolean, options?: { discardPartialTransfer?: boolean }) => {
    const outcome = await resolveProposal(accept, options)
    if (!accept || !outcome) return
    if (roleId) {
      const movedCurrent = outcome.movedRoles.find(item => item.id === roleId)
      if (movedCurrent && movedCurrent.targetDeviceId !== deviceId) {
        if (onSelectLocation) onSelectLocation(movedCurrent.targetDeviceId, roleId)
        else state.setDeviceId(movedCurrent.targetDeviceId)
        return
      }
    }
    if (!saved || !createViaChat) return
    const existing = new Set(saved.roles.map(role => role.id))
    const added = outcome.saved.roles.filter(role => !existing.has(role.id))
    if (added.length === 1) chooseRole(added[0].id, added[0].executionDeviceId)
  }
  const currentProposal = proposal && (proposal.roleId ?? undefined) === roleId ? proposal : null
  const viewedProposalId = typeof review === 'object' ? review?.proposalId : undefined
  const closeReview = () => {
    setReview(null)
    getPortalTargetElement(triggerId)?.focus()
  }
  const openProposal = (proposalId: string) => {
    setOpenDetailsScope(null)
    setReview({ proposalId })
  }
  const proposalFailureMessage =
    (proposalSaveError?.id === currentProposal?.id || proposalSaveError?.appliedLocally
      ? proposalSaveError?.message
      : null) || proposalError
  const overviewError =
    (profile === 'primary' ? null : state.error) || proposalFailureMessage || inbox.error
  const visibleProfileError = !state.saved ? state.error : undefined
  const cloudProfileOnly = Boolean(
    !state.draft && definition && (profile === 'primary' || profile === 'role')
  )
  const closeProfile = (escape = false) => {
    if (bindingPending) return
    const panel = panelRef.current
    if (escape && panel?.requestEscape) panel.requestEscape()
    else if (panel) panel.requestClose()
    else setProfile(null)
  }
  const visibleOverviewError = detailsOpen ? overviewError : undefined
  const visibleProposalError =
    state.saved && !team && !shared && !viewedProposalId ? proposalFailureMessage : undefined
  const directoryError = deviceId ? directoryErrorForDevice?.(deviceId) : undefined
  const showDirectoryError =
    directoryError &&
    directoryError !== visibleProfileError &&
    directoryError !== visibleOverviewError &&
    directoryError !== visibleProposalError
  const currentResult =
    resolvedProposal &&
    resolvedProposal.previous.userId === props.userId &&
    resolvedProposal.previous.executionDeviceId === deviceId &&
    (resolvedProposal.proposal.roleId ?? undefined) === roleId
      ? resolvedProposal
      : null
  const visibleProposal =
    currentProposal && saved
      ? { proposal: currentProposal, current: saved }
      : currentResult && {
          proposal: currentResult.proposal,
          current: currentResult.previous,
          result: currentResult.result,
        }
  const proposalCard = visibleProposal && (
    <StandInProposalCard
      {...visibleProposal}
      projects={props.projects}
      currentDeviceId={state.currentDeviceId}
      busy={resolving}
      onResolve={applyProposal}
      api={active ? api : undefined}
      deviceId={deviceId}
      devices={props.devices}
      runtimeWorkApi={active ? props.services.runtimeWorkApi : undefined}
    />
  )
  const proposalFailure = proposalFailureMessage && (
    <p role="alert" className="mb-3 text-sm text-error">
      {proposalFailureMessage}
    </p>
  )
  const device = findWorkbenchDevice(props.devices, deviceId) ?? undefined
  const processingFailure = standInProcessingFailure(
    processing.status,
    processing.error,
    props.userId,
    t
  )
  const processingError =
    processingFailure.summary ??
    processingFailure.message ??
    (processing.status?.awaitingUser ? t('standIn.processing.needs_input') : null)
  const feedbackCounts = feedbackAttentionForRole(
    team || shared ? undefined : processing.status?.feedbackAttention,
    roleId
  )
  const feedbackSummary =
    [
      feedbackCounts.total
        ? t('standIn.processing.feedback_count', { count: feedbackCounts.total })
        : null,
      feedbackCounts.unavailable ? t('standIn.processing.feedback_unavailable') : null,
    ]
      .filter(Boolean)
      .join(' · ') || null
  const savedRoles = useMemo(
    () => new Map(saved?.roles.map((role, index) => [role.id, { role, index }])),
    [saved?.roles]
  )
  const savedEntry = roleId ? savedRoles.get(roleId) : undefined
  const savedRole = savedEntry?.role
  const shortcuts: StandInSettingsShortcut[] = []
  if (api && saved) {
    shortcuts.push({
      id: 'memory',
      testId: 'stand-in-memory-open',
      label: t('standIn.memory.title'),
      description: t('standIn.memory.settings_help'),
      onClick: openMemory,
    })
    if (!roleId || savedRole) {
      const reportDeviceId = savedRole?.executionDeviceId || saved.executionDeviceId
      shortcuts.push({
        id: 'revision',
        testId: 'stand-in-ghost-revision-open',
        label: t('standIn.workspace.learning_report.title'),
        content: (
          <StandInGhostRevisionPanel
            key={JSON.stringify([saved.userId, reportDeviceId, roleId])}
            api={api}
            userId={saved.userId}
            deviceId={reportDeviceId}
            roleId={roleId}
            identityName={
              savedEntry
                ? standInRoleName(
                    savedEntry.role,
                    savedEntry.index,
                    t('standIn.personal.unnamed_assistant')
                  )
                : t('standIn.personal.default_role')
            }
            requestLeave={leavePanel}
            conversationTaskId={conversationTaskId}
            onOpenConversation={() =>
              leavePanel(() => {
                setOpenDetailsScope(null)
                setProfile(null)
                focusConversation.current = true
              })
            }
            version={saved.version}
            currentPrompt={savedRole?.prompt ?? saved.primary?.prompt ?? ''}
            teamRef={savedRole?.teamRef ?? (roleId ? undefined : saved.primary?.teamRef)}
            onUndo={reload}
            onApply={async (before, after, expectedVersion) => {
              const linked = (savedRole ?? saved.primary)?.teamRef?.startsWith('LA-')
              const latest = await api.personalGet(
                saved.userId,
                reportDeviceId,
                linked ? { promptTeamRoleId: roleId ?? '@primary' } : undefined
              )
              const identity = roleId ? latest.roles.find(row => row.id === roleId) : latest.primary
              const actual = linked ? latest.referencedTeamPrompt : identity?.prompt
              if (
                !identity ||
                identity.teamRef !== (savedRole ?? saved.primary)?.teamRef ||
                (expectedVersion !== undefined && latest.version !== expectedVersion) ||
                actual !== before
              )
                throw new Error(t('standIn.workspace.learning_report.stale'))
              const update = roleId
                ? {
                    ...latest,
                    roles: latest.roles.map(row =>
                      row.id === roleId ? { ...row, prompt: after } : row
                    ),
                  }
                : { ...latest, primary: { ...latest.primary!, prompt: after } }
              const receipt = await api.personalSave(
                saved.userId,
                update,
                reportDeviceId,
                undefined,
                {
                  kind: 'update',
                  roleId: roleId ?? '@primary',
                  ...(linked ? { copyTeam: true, copyTeamPrompt: true } : {}),
                }
              )
              const persisted = roleId
                ? receipt.roles.find(row => row.id === roleId)
                : receipt.primary
              if (persisted?.prompt !== after)
                throw new Error(t('standIn.workspace.learning_report.save_unverified'))
              reload()
              return receipt.version
            }}
            onReviewHistory={async prompt => {
              await api.conversation(
                saved.userId,
                reportDeviceId,
                [
                  t('standIn.workspace.learning_report.candidate_request'),
                  t('standIn.workspace.learning_report.review_request'),
                  prompt,
                ]
                  .filter(Boolean)
                  .join('\n\n'),
                roleId,
                { clientUserMessageId: crypto.randomUUID() }
              )
            }}
            pendingProposal={
              deviceId === reportDeviceId && currentProposal?.id.startsWith('ghost:')
                ? {
                    id: currentProposal.id,
                    open: () =>
                      leavePanel(() => {
                        setProfile(null)
                        openProposal(currentProposal.id)
                      }),
                  }
                : undefined
            }
          />
        ),
      })
    }
  }
  const renderDetails =
    detailsOpen && active
      ? (activeBranches: ReturnType<typeof activeStandInBranchRows>) => (
          <StandInDetailsPopover
            key={`${props.userId}:${deviceId}:${roleId ?? '@primary'}`}
            anchorId={detailsId}
            name={
              role
                ? standInRoleName(
                    role,
                    Math.max(0, roles.indexOf(role)),
                    t('standIn.personal.unnamed_assistant')
                  )
                : t('standIn.personal.default_role')
            }
            enabled={role ? role.enabled : saved?.primary?.enabled !== false}
            device={props.devices.find(item => item.device_id === conversationDevice) ?? device}
            items={roleItems.filter(
              item =>
                !(item.task.runtimeHandle?.origin as Record<string, unknown> | undefined)
                  ?.inboxStatus
            )}
            activeDelegations={activeBranches}
            inbox={roleInbox}
            sourceErrors={inbox.sourceErrors}
            overviewError={overviewError}
            processingError={processingError ?? feedbackSummary}
            onClose={() => {
              setOpenDetailsScope(null)
              getPortalTargetElement(triggerId)?.focus()
            }}
            onSettings={() =>
              leavePanel(() => {
                setOpenDetailsScope(null)
                setCalendarRequest(0)
                openProfile(
                  roleId ? 'role' : 'primary',
                  getPortalTargetElement(triggerId) ?? undefined
                )
              })
            }
            onGuide={() => {
              setOpenDetailsScope(null)
              setGuideOpen(true)
            }}
            onAllActivity={() => {
              setOpenDetailsScope(null)
              setReview('work')
            }}
            renderActivity={item => (
              <TemporaryChatPanel
                key={item.key}
                currentProject={null}
                source={null}
                instanceId={`stand-in-activity:${item.address.deviceId}:${item.address.taskId}`}
                testId="stand-in-activity-conversation"
                initialAddress={item.address}
                sendEphemeral={false}
                showExecutionTools={false}
                readOnly
                allowRequestUserInput
                expanded
                active={active}
                onOpenRuntimeTask={onOpenTask}
              />
            )}
            onStatus={() => {
              setOpenDetailsScope(null)
              setReview('status')
            }}
            onProposal={
              currentProposal && state.saved ? () => openProposal(currentProposal.id) : undefined
            }
            onOpenTask={onOpenTask}
          />
        )
      : undefined
  const linkedConversationAvailable =
    !linkedRole ||
    creatingAssistant ||
    (!conversationScope &&
      roleId === linkedRole &&
      conversationDevice === props.initialDeviceId &&
      saved?.executionDeviceId === props.initialDeviceId &&
      saved?.userId === props.userId &&
      !saved?.lifecycle?.status)
  const conversationAvailable =
    api &&
    deviceId &&
    linkedConversationAvailable &&
    (state.saved || (!state.loading && !state.error))
  const stoppedConversation = Boolean(
    props.stoppedContent && activeConversationDevice === primaryDeviceId
  )
  const chatAvailable = Boolean(
    conversationAvailable && activeConversationDevice && !stoppedConversation
  )
  const calendarRoute = useAvailableDshRoute('automations.root')
  const canOpenCalendar =
    !!calendarRoute?.module &&
    personalAssistant &&
    !assigning &&
    chatAvailable &&
    props.services.automationApi &&
    saved.userId === props.userId &&
    !saved.lifecycle?.status &&
    !retiredRoles.has(activityRoleId) &&
    (!roleId || !!savedRole)
  const scheduleOwner = useMemo(
    () =>
      canOpenCalendar && conversationDevice
        ? {
            userId: props.userId,
            roleId: activityRoleId,
            deviceId: conversationDevice,
            name: savedRole
              ? savedRole.name?.trim() || t('standIn.personal.unnamed_assistant')
              : t('standIn.personal.default_role'),
          }
        : undefined,
    [canOpenCalendar, conversationDevice, props.userId, activityRoleId, savedRole, t]
  )
  const guideVisible = Boolean(
    guideOpen &&
    !(
      saved?.executionDeviceId === deviceId &&
      saved?.userId === props.userId &&
      saved.lifecycle?.status
    )
  )
  const transferredDraft =
    pendingStarter && !roleId && !team && !shared && conversationDevice === pendingStarter.deviceId
      ? pendingStarter
      : undefined
  const draftRequest =
    transferredDraft ??
    (!team && !shared && exampleDraft?.roleId === roleId ? exampleDraft : undefined)
  useFocusRequest(overviewRef, draftRequest?.id, {
    enabled: active && !conversationHidden && profile === null && Boolean(draftRequest),
    selector: conversationEditor,
  })
  const openChatFromProfile = (create = false) =>
    leavePanel(() => {
      setChooser({ mode: 'collapsed' })
      if (create) {
        setSelectedTeam(null)
        setSelectedShare(null)
        setRoleId(undefined)
        setCreateViaChat(true)
      }
      overview.draftExample(
        t(create ? 'standIn.welcome.create_blank_prompt' : 'standIn.welcome.manage_example_prompt')
      )
      focusConversation.current = true
      setProfile(null)
    })
  const content: ComponentProps<typeof StandInOnboarding>['children'] = (resumeSetup, launch) => (
    <section
      className="relative flex h-full min-h-0 min-w-0 bg-background text-base text-text-primary"
      data-testid="stand-in-overview"
      ref={overviewRef}
    >
      {publication && (
        <PublishAssistant
          ref={publishRef}
          key={
            publication.mode === 'create'
              ? JSON.stringify([props.userId, publication.source.id, publication.source.device])
              : publication.agent.teamId
          }
          publication={publication}
          active={active}
          userId={props.userId}
          services={props.services}
          projects={props.projects}
          api={props.api}
          change={next => setPublication(current => (current === publication ? next : current))}
        />
      )}
      <main className={publish ? 'hidden' : 'relative flex min-h-0 min-w-0 flex-1 flex-col'}>
        {active &&
          unified &&
          personalAssistant &&
          conversationDevice &&
          (roleId || !resumeSetup) && (
            <OpenAssistantPage
              userId={props.userId}
              deviceId={
                roleId
                  ? (role?.executionDeviceId ?? conversationDevice)
                  : (primaryDeviceId ?? conversationDevice)
              }
              roleId={activityRoleId}
              name={role?.name}
            />
          )}
        {active && onAssignChange && !deviceStopped && !linkedRole && !resumeSetup && saved && (
          <StandInAssignmentAction onAssign={() => chooseRole(undefined, undefined, 'assign')} />
        )}
        <StandInHeader unified={unified} active={active}>
          <StandInNavigation
            unified={unified}
            assigning={assigning}
            directoryTitle={
              publish
                ? publish.mode === 'edit'
                  ? publish.agent.name
                  : t('standIn.personal.publish_agent')
                : schedules?.mode === 'personal'
                  ? t('workbench.automation')
                  : undefined
            }
            conversationName={shared ? `${shared.name} · ${shared.owner_name}` : team?.name}
            primaryHelp={conversationHidden ? '' : t('standIn.workspace.role_help')}
            roles={roles}
            unreadCount={role => {
              const item = findConversation(
                role?.executionDeviceId ?? primaryConversationDevice,
                role?.id
              )
              return item ? (unreadMessageCounts?.get(item.key) ?? 0) : 0
            }}
            projects={props.projects}
            roleId={roleId}
            deviceId={deviceId}
            retiredRoles={retiredRoles}
            matchDevice={!!roleLocations}
            chooseRole={chooseRole}
            onDetails={(id, device) => chooseRole(id, device, 'details')}
            onPublish={
              props.services.agentResourceApi
                ? (id, name, device) =>
                    leavePanel(() => {
                      setOpenDetailsScope(null)
                      setProfile(null)
                      setPublication({
                        mode: 'create',
                        source: {
                          id,
                          name,
                          device: device ?? primaryDeviceId,
                          deviceName: findWorkbenchDevice(props.devices, device ?? primaryDeviceId)
                            ?.name,
                        },
                      })
                    })
                : undefined
            }
            onCreate={trigger => leavePanel(() => openCreate(trigger))}
          />
          <div
            className={
              publish
                ? 'hidden'
                : unified
                  ? 'electron-titlebar-interactive-region flex min-w-0 items-center gap-1 overflow-x-auto'
                  : 'flex min-w-0 flex-wrap items-center justify-end gap-1 md:gap-2'
            }
          >
            {schedules && (showingSchedules || (canOpenCalendar && (roleId || !resumeSetup))) && (
              <StandInCalendarAction
                active={showingSchedules}
                onToggle={() => {
                  if (showingSchedules) leavePanel(() => setReport(false))
                  else openAssistantDialog(() => schedules.show('assistant'))
                }}
              />
            )}
            {personalAssistant && (
              <StandInToolbarAction
                icon={showingReport ? ArrowLeft : ChartNoAxesColumn}
                label={t(showingReport ? 'standIn.report.back' : 'standIn.report.title')}
                showLabel={!unified}
                data-testid="stand-in-report-toggle"
                aria-pressed={showingReport}
                onClick={() =>
                  leavePanel(() => {
                    setOpenDetailsScope(null)
                    setDelegationTarget(null)
                    onAssignChange?.(false)
                    setReport(!showingReport)
                  })
                }
              />
            )}
            {!deviceStopped && !linkedRole && api && saved && (
              <StandInTeamAndShareControls
                key={teamOwner}
                active={active}
                api={api}
                settings={saved}
                roles={roles}
                selected={team}
                beforeOpen={openAssistantDialog}
                onOpenTeam={openTeam}
                onOpenShare={entry => {
                  clearStarter()
                  setChooser(undefined)
                  setCreateViaChat(false)
                  setSelectedTeam(null)
                  setSelectedShare({ owner: teamOwner, entry })
                }}
              />
            )}
            {delegationAvailable && (
              <StandInToolbarAction
                icon={rightWorkspaceAction ? Workflow : PanelRight}
                label={t('standIn.delegation.title')}
                tooltip={t('standIn.delegation.panel')}
                showLabel={!!team && !unified}
                data-testid="stand-in-delegation-panel-toggle"
                aria-haspopup="dialog"
                aria-expanded={Boolean(delegationAnchor)}
                aria-controls={delegationAnchor ? 'stand-in-delegation-panel' : undefined}
                onClick={event => {
                  setOpenDetailsScope(null)
                  setDelegationTarget(
                    delegationAnchor ? null : { scope: detailsScope, anchor: event.currentTarget }
                  )
                }}
              />
            )}
            {rightWorkspaceAction}
            {!team && !shared && (
              <StandInToolbarAction
                icon={SlidersHorizontal}
                label={t('standIn.workspace.details_title')}
                status={feedbackSummary}
                data-testid="stand-in-details-open"
                ref={detailsTrigger}
                aria-haspopup="dialog"
                aria-expanded={detailsOpen}
                disabled={detailsDisabled}
                onClick={() => {
                  if (detailsOpen) setOpenDetailsScope(null)
                  else showDetails(detailsScope)
                }}
              />
            )}
          </div>
        </StandInHeader>
        {showingSchedules && (
          <StandInSchedulePane
            active={active}
            key={schedules?.mode}
            userId={props.userId}
            directory={directory}
            owner={roleId || !resumeSetup ? scheduleOwner : undefined}
          />
        )}
        {showDirectoryError && (
          <p role="alert" className="px-5 py-2 text-sm text-error">
            {directoryError}
          </p>
        )}
        {showingReport && active && (
          <StandInReport
            key={detailsScope}
            items={roleItems}
            userId={props.userId}
            roleId={activityRoleId}
            standInApi={api}
            api={props.services.runtimeWorkApi}
            onOpenTask={onOpenTask ? overview.openTask : undefined}
            onActivity={() => setReview('work')}
            onStatus={() => setReview('status')}
            problem={
              processingError ??
              feedbackSummary ??
              overviewError ??
              (inbox.sourceErrors.length || device?.error ? t('standIn.report.source') : undefined)
            }
            offline={device?.status === 'offline'}
            loading={live && !!api && !!deviceId && !inbox.scope && !inbox.error}
          />
        )}
        {!conversationHidden && !roleId && !team && !shared && resumeSetup}
        {!showingSchedules && state.loading && !state.saved ? (
          <p role="status" className="p-5 text-text-secondary">
            {t('standIn.loading')}
          </p>
        ) : !showingSchedules && state.error && !state.saved ? (
          <div role="alert" className="p-5 text-error">
            <p>{state.error}</p>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="stand-in-overview-retry"
              onClick={reload}
              className="mt-2 min-h-11 min-w-11 underline md:min-h-8"
            >
              {t('standIn.reload')}
            </ControlButton>
            {deviceId === primaryDeviceId && headerActions}
          </div>
        ) : null}
        {(state.saved || (!state.loading && !state.error)) && (
          <div className={conversationHidden ? 'hidden' : 'contents'} inert={conversationHidden}>
            {api &&
            activeConversationDevice &&
            linkedConversationAvailable &&
            (team || shared || roleId || !resumeSetup) ? (
              <StandInConversation
                onSchedule={
                  schedules && scheduleOwner && (roleId || !resumeSetup)
                    ? prompt =>
                        openAssistantDialog(() =>
                          schedules.show('assistant', { prompt, owner: scheduleOwner })
                        )
                    : undefined
                }
                externalProjects={
                  props.projectDirectory && { ...props.projectDirectory, projects: props.projects }
                }
                findWork={team || shared ? undefined : findWork}
                readOnly={stoppedConversation}
                delegationPopover={
                  delegationAnchor
                    ? { anchor: delegationAnchor, onClose: () => setDelegationTarget(null) }
                    : undefined
                }
                delegationTasks={
                  team || shared
                    ? undefined
                    : {
                        items: roleItems,
                        inbox: roleInbox,
                        onAllActivity: () => setReview('work'),
                      }
                }
                renderDetails={team || shared || conversationHidden ? undefined : renderDetails}
                timelineItem={
                  !creatingAssistant &&
                  !team &&
                  !shared &&
                  !viewedProposalId &&
                  visibleProposal?.proposal.createdAt
                    ? { createdAt: visibleProposal.proposal.createdAt, content: proposalCard }
                    : undefined
                }
                contentFooter={
                  !creatingAssistant && !team && !shared && !viewedProposalId && proposalFailure
                }
                templates={
                  assigning
                    ? () => (
                        <StandInAssignment
                          roles={roles}
                          roleId={roleId}
                          deviceId={deviceId}
                          chooseRole={(id, device) => chooseRole(id, device, 'assign')}
                          onClose={() => {
                            onAssignChange?.(false)
                            setChooser({ mode: 'collapsed' })
                          }}
                        />
                      )
                    : (!team && !shared) || chooser?.mode === 'create'
                      ? (templateTarget, visible) => (
                          <StandInWelcome
                            active={active && visible}
                            templateTarget={templateTarget}
                            mode={chooser?.mode === 'create' ? 'create' : 'templates'}
                            onClose={closeChooser}
                            settingsLabel={
                              !roleId && launch?.openAdvanced
                                ? t('standIn.onboarding.connect_title')
                                : undefined
                            }
                            onSelect={prompt => {
                              selectTemplate(prompt)
                              if (!roleId && !team && !shared && launch && !launch.busy)
                                void launch.start()
                            }}
                            onOpenCreateForm={
                              chooser?.mode === 'create'
                                ? trigger =>
                                    leavePanel(() => {
                                      setCalendarRequest(0)
                                      openProfile('create', trigger)
                                    })
                                : undefined
                            }
                            onOpenSettings={trigger =>
                              leavePanel(() => {
                                setCalendarRequest(0)
                                if (!roleId && launch?.openAdvanced) {
                                  launch.openAdvanced()
                                } else {
                                  openProfile(roleId ? 'role' : 'primary', trigger)
                                }
                              })
                            }
                          />
                        )
                      : undefined
                }
                showTemplates={assigning || (chooser ? chooser.mode !== 'collapsed' : undefined)}
                onSubmitWhileTemplatesOpen={() => {
                  onAssignChange?.(false)
                  const create = chooser?.mode === 'create'
                  setChooser({ mode: 'collapsed' })
                  if (create) {
                    setCreateViaChat(true)
                    if (
                      primaryDeviceId &&
                      (primaryDeviceId !== deviceId || linkedRole) &&
                      onSelectLocation
                    ) {
                      onSelectLocation(primaryDeviceId, '@primary')
                      return
                    }
                    setSelectedTeam(null)
                    setSelectedShare(null)
                    setRoleId(undefined)
                  }
                }}
                onOpenTemplates={
                  !assigning && !team && !shared
                    ? (trigger, expanded) =>
                        expanded ? closeChooser() : setChooser({ mode: 'templates', trigger })
                    : undefined
                }
                draftRequest={draftRequest}
                onDraftRequestConsumed={id => {
                  if (id === transferredDraft?.id) {
                    setCreateViaChat(true)
                    clearStarter()
                  } else {
                    setExampleDraft(current => (current?.id === id ? undefined : current))
                  }
                }}
                // The retained chat subscribes before the overview handles a new sidebar entry.
                active={!conversationHidden && active && view.entryRequestKey === entryRequestKey}
                searchActive={
                  !conversationHidden &&
                  active &&
                  view.entryRequestKey === entryRequestKey &&
                  profile === null &&
                  review === null &&
                  !viewedProposalId &&
                  !guideVisible &&
                  !detailsOpen &&
                  !delegationAnchor
                }
                key={JSON.stringify([
                  activeConversationDevice,
                  standInConversationTaskId(
                    conversationUser,
                    activeConversationRole,
                    activeConversationScope
                  ),
                ])}
                api={api}
                userId={conversationUser}
                deviceId={activeConversationDevice}
                roleId={activeConversationRole}
                scope={activeConversationScope}
                roleStopped={
                  conversationDefinition?.stopped || conversationDefinition?.startPending
                }
                stoppedActions={
                  !profile && !stoppedConversation && conversationDefinition
                    ? roleLifecycleActions?.(conversationDefinition)
                    : undefined
                }
                definition={activeConversationScope ? undefined : conversationDefinition}
                shellType={conversationDefinition?.bot.spec?.shellRef?.name}
                onConfigureModel={trigger =>
                  leavePanel(() => {
                    setOpenDetailsScope(null)
                    setCalendarRequest(0)
                    setRoleId(activeConversationRole)
                    openProfile(activeConversationRole ? 'role' : 'primary', trigger)
                  })
                }
                settings={
                  activeConversationRole
                    ? savedRoles.get(activeConversationRole)?.role
                    : saved?.primary
                }
                services={props.services}
                onOpenTask={onOpenTask}
              />
            ) : null}
          </div>
        )}
        {(conversationHidden ||
          !conversationAvailable ||
          (resumeSetup && !team && !shared && !roleId)) &&
          renderDetails?.([])}
        {!conversationHidden && stoppedConversation && props.stoppedContent}
        <StandInReviewDialog
          open={active && review === 'work'}
          title={t('standIn.workspace.details_activity')}
          testId="stand-in-work-dialog"
          onClose={closeReview}
        >
          <StandInWorkList
            active={active && review === 'work'}
            items={roleItems}
            inbox={roleInbox}
            api={api}
            userId={props.userId}
            deviceId={deviceId}
            onRefresh={inbox.refresh}
            onNavigate={navigate => {
              setReview(null)
              navigate()
            }}
            onOpenTask={onOpenTask ? overview.openTask : undefined}
            onRestoreTask={
              props.services.runtimeWorkApi
                ? async address => {
                    await props.services.runtimeWorkApi!.unarchiveConversation(address)
                  }
                : undefined
            }
          />
        </StandInReviewDialog>
        <StandInReviewDialog
          open={active && !!viewedProposalId}
          title={t('standIn.workspace.pending_configuration')}
          testId="stand-in-proposal-dialog"
          busy={resolving}
          onClose={closeReview}
        >
          {currentProposal?.id === viewedProposalId && saved ? (
            <>
              {proposalCard}
              {proposalFailure}
            </>
          ) : (
            <p role="status" className="text-sm text-text-secondary">
              {t('standIn.workspace.proposal_no_longer_pending')}
            </p>
          )}
        </StandInReviewDialog>
        <StandInReviewDialog
          open={active && review === 'status'}
          title={t('standIn.workspace.status_details')}
          testId="stand-in-status-dialog"
          onClose={closeReview}
        >
          {deviceId && processingError && (
            <StandInProcessingNotice
              snapshot={processing}
              api={api}
              userId={props.userId}
              deviceId={deviceId}
              onOpen={() => {
                setReview(null)
                openProfile('primary')
              }}
              onOpenConnectionSettings={() => {
                setReview(null)
                navigateTo('/settings/connections')
              }}
              onOpenTask={
                onOpenTask
                  ? taskId => {
                      setReview(null)
                      void onOpenTask({ taskId, deviceId })
                    }
                  : undefined
              }
            />
          )}
          <StandInFeedbackAttention
            counts={feedbackCounts}
            disabled={!chatAvailable}
            onRetry={() => void processing.reload()}
            retrying={processing.refreshing}
            onReview={() => {
              setReview(null)
              setChooser({ mode: 'collapsed' })
              overview.draftExample(
                t(
                  roleId && roleId !== '@primary'
                    ? 'standIn.processing.feedback_issue_prompt'
                    : 'standIn.processing.feedback_prompt'
                )
              )
            }}
          />
          {device?.error && (
            <p role="alert" className="mb-4 text-sm text-error">
              {getStandInErrorMessage(device.error)}
            </p>
          )}
          {overviewError && (
            <div role="alert" className="mb-4 flex items-center gap-3 text-sm">
              <span className="min-w-0 flex-1">{overviewError}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="stand-in-overview-inline-retry"
                onClick={() => {
                  reload()
                  inbox.refresh()
                }}
                className="min-h-11 shrink-0 rounded-md px-3 hover:bg-muted md:min-h-8"
              >
                {t('standIn.reload')}
              </ControlButton>
            </div>
          )}
          <div className="divide-y divide-border">
            {inbox.sourceErrors.map(value => (
              <div
                key={`${value.source.providerId}:${value.source.profile}:${value.source.kind}:${value.source.id}`}
                className="flex items-start gap-3 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{value.source.name}</p>
                  <p role="alert" className="mt-1 text-sm text-text-secondary">
                    {getStandInErrorMessage(value.error)}
                  </p>
                </div>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`stand-in-source-retry-${value.source.id}`}
                  className="min-h-11 shrink-0 rounded-md px-3 text-sm hover:bg-muted md:min-h-8"
                  aria-busy={
                    sameOwner && view.retryingSources.has(standInOverviewSourceKey(value.source))
                  }
                  onClick={() => void overview.retrySource(value.source)}
                >
                  {t('standIn.reload')}
                </ControlButton>
              </div>
            ))}
          </div>
          {!inbox.sourceErrors.length &&
            !overviewError &&
            !processingError &&
            !feedbackSummary &&
            !device?.error && (
              <p className="text-sm text-text-secondary">{t('standIn.workspace.status_clear')}</p>
            )}
        </StandInReviewDialog>
        {profile &&
          (profile !== 'primary' || state.draft || cloudProfileOnly) &&
          createPortal(
            <div
              className={`fixed inset-x-0 bottom-0 z-modal bg-black/20 text-text-primary ${isDesktopRuntime() ? 'top-[38px]' : 'top-0'}`}
              data-testid="stand-in-profile-backdrop"
              style={{ display: active ? undefined : 'none' }}
              inert={!active}
            >
              <DialogSurface
                suspended={!active}
                onClose={() => closeProfile(true)}
                onOutsidePress={closeProfile}
                render={
                  <aside
                    aria-label={t(
                      profile === 'memory'
                        ? 'standIn.memory.title'
                        : profile === 'primary'
                          ? 'standIn.workspace.primary_profile'
                          : 'standIn.workspace.role_profile'
                    )}
                    data-testid="stand-in-profile-panel"
                    className={`absolute inset-y-0 right-0 z-20 w-full border-l border-border bg-background shadow-lg md:max-w-lg ${(cloudProfileOnly && definition) || (profile === 'memory' && api && saved) ? 'overflow-y-auto' : 'overflow-clip'}`}
                  />
                }
              >
                {cloudProfileOnly && definition ? (
                  <section className="space-y-4 px-5">
                    <StandInSettingsHeader
                      title={
                        assistantDefinitionName(definition) || t('standIn.personal.default_role')
                      }
                      disabled={bindingPending}
                      close={{
                        testId: 'stand-in-primary-profile-close',
                        onClick: () => closeProfile(),
                      }}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{t('standIn.device')}</span>
                      <StandInDeviceSelect
                        value={
                          definition.bot.spec?.execution_policy?.environment_id ?? deviceId ?? ''
                        }
                        currentDeviceId={state.currentDeviceId}
                        devices={props.devices}
                        disabled={deviceManagedByRecovery || bindingPending || !onBindDevice}
                        testId="personal-assistant-execution-device"
                        onChange={device => {
                          if (deviceManagedByRecovery || !onBindDevice || bindingPending) return
                          setBindingPending(true)
                          setBindingError('')
                          void onBindDevice(definition.roleId, device)
                            .catch(cause => setBindingError(getStandInErrorMessage(cause)))
                            .finally(() => setBindingPending(false))
                        }}
                      />
                    </div>
                    <p className="text-sm text-text-secondary">
                      {t('standIn.workspace.execution_device_help')}
                    </p>
                    {definition.roleId === '@primary' && !state.loading && groupVisibility && (
                      <StandInGroupVisibilitySetting source={groupVisibility} />
                    )}
                    {roleLifecycleActions?.(definition)}
                    <StandInSettingsError error={bindingError || null} />
                  </section>
                ) : profile === 'memory' && api && saved ? (
                  <StandInMemoryPanel
                    inDrawer
                    ref={panelRef}
                    key={saved.executionDeviceId}
                    reviewRoleId={roleId ?? '@primary'}
                    api={api}
                    settings={saved}
                    projects={props.projects.filter(
                      project =>
                        project.project_store !== 'local' ||
                        saved.executionDeviceId === state.currentDeviceId
                    )}
                    onClose={() => setProfile(null)}
                    onBack={() => openProfile(roleId ? 'role' : 'primary')}
                    parentLabel={t(
                      roleId
                        ? 'standIn.workspace.role_profile'
                        : 'standIn.workspace.primary_profile'
                    )}
                  />
                ) : profile === 'primary' && state.draft ? (
                  <StandInPrimaryProfile
                    groupVisibility={groupVisibility}
                    onVisibilitySaved={state.acceptVisibilityRevision}
                    planning={processing.status?.planning}
                    inDrawer
                    ref={panelRef}
                    shortcuts={shortcuts}
                    onOpenChat={chatAvailable ? () => openChatFromProfile() : undefined}
                    footerLeading={
                      <>
                        {(!primaryDeviceId || deviceId === primaryDeviceId) && headerActions}
                        {definition && roleLifecycleActions?.(definition)}
                        {primarySettingsActions}
                      </>
                    }
                    key={String(calendarRequest)}
                    initialCalendar={calendarRequest > 0}
                    settings={state.draft}
                    saving={state.saving || bindingPending}
                    loading={state.loading}
                    services={props.services}
                    devices={props.devices}
                    executionDeviceId={conversationDevice}
                    deviceReadOnly={
                      deviceManagedByRecovery ||
                      (!!primaryDeviceId && !(definition && onBindDevice))
                    }
                    onSelectDevice={device => leavePanel(() => void bindPrimaryDevice(device))}
                    onClose={() => {
                      setProfile(null)
                      if (initialPrimaryProfile) props.onCancel?.()
                    }}
                    onSave={async (value, stayOpen, copyTeam, permissionEdit) => {
                      const settingsChanged = !dequal(
                        assistantPortableSettings(state.saved?.primary),
                        assistantPortableSettings(value.primary)
                      )
                      const saved =
                        copyTeam || permissionEdit || settingsChanged
                          ? await state.save(value, {
                              kind: 'update',
                              roleId: '@primary',
                              ...(copyTeam ? { copyTeam, copyTeamPrompt: true } : {}),
                              permissionEdit,
                              settingsChanged,
                            })
                          : await state.save(value)
                      if (saved && !stayOpen) {
                        setProfile(null)
                        if (initialPrimaryProfile) props.onCancel?.()
                      }
                      return saved ?? undefined
                    }}
                    error={bindingError || state.error}
                    onReload={() => {
                      setBindingError('')
                      state.reload()
                    }}
                    api={api}
                    localDeviceId={state.currentDeviceId}
                    projects={props.projects}
                  />
                ) : (
                  <StandInSettingsPage
                    planning={processing.status?.planning}
                    key={`${profile === 'create' ? '@create' : (roleId ?? '@default')}:${calendarRequest}`}
                    initialCalendar={calendarRequest > 0}
                    {...props}
                    inDrawer
                    shortcuts={shortcuts}
                    onOpenChat={
                      chatAvailable &&
                      (profile !== 'create' ||
                        (!manualCreate &&
                          !linkedRole &&
                          (!primaryDeviceId || deviceId === primaryDeviceId)))
                        ? () => openChatFromProfile(profile === 'create')
                        : undefined
                    }
                    footerLeading={
                      profile !== 'create' && definition
                        ? roleLifecycleActions?.(definition)
                        : undefined
                    }
                    ref={panelRef}
                    initialProfileId={roleId}
                    initialDeviceId={
                      linkedRole
                        ? props.initialDeviceId
                        : profile === 'create'
                          ? (localDeviceId ?? deviceId)
                          : (role?.executionDeviceId ?? deviceId)
                    }
                    initialCreate={profile === 'create'}
                    copySource={profile === 'create' ? copySource : undefined}
                    onDeleted={() => {
                      setRoleId(undefined)
                      setOpenDetailsScope(null)
                      if (primaryDeviceId && primaryDeviceId !== deviceId && onSelectLocation)
                        onSelectLocation(primaryDeviceId)
                      else reload()
                      setProfile(null)
                    }}
                    onCancel={() => setProfile(null)}
                    onNestedSaved={reload}
                    onSaved={value => {
                      if (profile === 'create' && value.id) {
                        selectRole(value.id, value.executionDeviceId, 'created')
                        return
                      }
                      if (value.executionDeviceId && value.executionDeviceId !== deviceId) {
                        if (onSelectLocation) onSelectLocation(value.executionDeviceId, value.id)
                        else state.setDeviceId(value.executionDeviceId)
                      } else if (linkedRole && deviceId) onSelectLocation?.(deviceId, value.id)
                      else reload()
                      setProfile(null)
                    }}
                  />
                )}
              </DialogSurface>
            </div>,
            document.body
          )}
      </main>
    </section>
  )
  const surface = api ? (
    <StandInOnboarding
      key={`${props.userId}:${deviceId}`}
      api={api}
      userId={props.userId}
      deviceId={deviceId ?? ''}
      active={active}
      configuration={{
        settings: saved,
        loading: state.loading,
        error: state.error,
        projects: props.projects,
        localDeviceId: localDeviceId ?? state.currentDeviceId,
        devices: props.devices,
        services: props.services,
        executionDeviceId: onSelectAssistantDevice ? deviceId : undefined,
        onSelectDevice: deviceStopped
          ? undefined
          : primaryDeviceId
            ? onSelectAssistantDevice
            : device => {
                if (onSelectLocation) onSelectLocation(device)
                else state.setDeviceId(device)
              },
        onSave: value =>
          state.save(value, {
            kind: 'update',
            roleId: '@primary',
            settingsChanged: !dequal(
              assistantPortableSettings(state.saved?.primary),
              assistantPortableSettings(value.primary)
            ),
          }),
        onReload: state.reload,
      }}
      startOnDemand={starterHome}
      managedRecovery={deviceStopped}
      guideOpen={guideOpen}
      onGuideClose={() => setGuideOpen(false)}
      onExampleSelect={text =>
        leavePanel(() => {
          setProfile(null)
          overview.draftExample(text)
        })
      }
      bypass={Boolean(
        (!starterHome && deviceId && state.currentDeviceId && deviceId !== state.currentDeviceId) ||
        props.initialProfileId ||
        profile ||
        chooser?.mode === 'create' ||
        createViaChat ||
        Boolean(transferredDraft) ||
        roleId ||
        (!saved && state.error)
      )}
      onClose={props.onCancel}
    >
      {content}
    </StandInOnboarding>
  ) : (
    content()
  )
  return <StandInHandoffSession key={props.userId}>{surface}</StandInHandoffSession>
}
