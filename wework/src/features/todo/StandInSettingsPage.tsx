import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import {
  connectionChangeEnablesIdentity,
  disconnectStandInProject,
  roleIncludesProject,
  roleSelectsProject,
  standInRoleName,
} from '@/api/personalStandIn'
import { StandInTeamCopyDialog } from './StandInTeamCopyDialog'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { createStandInOpenedReceipt } from '@/telemetry/standInOpenedReceipt'
import type { DeviceInfo } from '@/types/api'
import type {
  CollaborationProject,
  SharedWorkspaceApi,
  WorkspaceStandInSettings,
} from '@wegent/collaboration'
import { createTagDraft } from '@wegent/collaboration'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { dequal } from 'dequal'
import { Trash2 } from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { saveStandInRoleDevice } from './saveStandInRoleDevice'
import { StandInComposer } from './StandInComposer'
import type { StandInConnectionNavigationHandle } from './StandInConnectionSettings'
import { StandInConnectionSettings } from './StandInConnectionSettings'
import { StandInCreateTeam } from './StandInCreateTeam'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInProjectSetup } from './StandInProjectSetup'
import { useReferencedTeamPrompt } from './useReferencedTeamPrompt'
import { StandInRequirements } from './StandInRequirements'
import { StandInSelfLearningSetting } from './StandInSelfLearningSetting'
import { StandInTaskPermissionSettings } from './StandInTaskPermissionSettings'
import {
  connectionConfigurationChanges,
  hasConnectionDraft,
  rebaseConnectionDraft,
} from './standInConnectionSettingsModel'
import { projectRefKey, updateProjectSource } from './standInProjects'
import { createStandInRoleDraft, editedReferencedTeam } from './standInRoleDraft'
import {
  StandInSettingsActions,
  StandInSettingsEntry,
  StandInSettingsError,
  StandInSettingsChatGuide,
  StandInSettingsHeader,
  StandInSettingsPanel,
  StandInSettingsShortcuts,
  type StandInSettingsShortcut,
} from './StandInSettingsLayout'
import { usePersonalStandIn } from './usePersonalStandIn'
import { useStandInPanelNavigation } from './useStandInPanelNavigation'
import { useStandInRuntimeWork } from './useStandInRuntimeWork'

type View =
  | 'project'
  | 'main'
  | 'connections'
  | 'advanced'
  | 'create'
  | StandInSettingsShortcut['id']
export interface StandInSettingsHandle {
  requestClose(): void
  requestEscape?(): void
  requestLeave(action: () => void): void
}

interface StandInSettingsPageProps {
  shortcuts?: StandInSettingsShortcut[]
  footerLeading?: ReactNode
  onOpenChat?(): void
  api: SharedWorkspaceApi
  projects: CollaborationProject[]
  services: WorkbenchServices
  devices: DeviceInfo[]
  userId: number
  initialDeviceId?: string
  initialProfileId?: string
  initialCreate?: boolean
  initialProject?: CollaborationProject
  suspended?: boolean
  onCancel?(): void
  onSaved?(settings: WorkspaceStandInSettings): void
  onScopeSaved?(settings: StandInRole): void
  onDeleted?(): void
  onSavingChange?(saving: boolean): void
  onOpenPersonalSettings?(roleId: string, deviceId: string): void
  inDrawer?: boolean
  initialCalendar?: boolean
  onCalendarViewChange?(open: boolean): void
  ref?: Ref<StandInSettingsHandle>
}

/** Role configuration selects its own execution device. */
export function StandInSettingsPage({ ref, ...props }: StandInSettingsPageProps) {
  return <StandInSettingsEditor {...props} ref={ref} />
}

/** Edit one device-owned stand-in draft and persist it only after an explicit save. */
function StandInSettingsEditor({
  shortcuts,
  footerLeading,
  onOpenChat,
  projects,
  services,
  devices,
  userId,
  initialDeviceId,
  initialProfileId,
  initialCreate = false,
  initialProject,
  suspended,
  onCancel,
  onSaved,
  onScopeSaved,
  onDeleted,
  onSavingChange,
  onOpenPersonalSettings,
  inDrawer = false,
  initialCalendar = false,
  onCalendarViewChange,
  ref,
}: StandInSettingsPageProps) {
  const [recordOpened] = useState(createStandInOpenedReceipt)
  const openedIdentity = initialProfileId === '@primary' ? 'primary' : 'role'
  const { t } = useTranslation('common')
  const roleDraftRequest = useMemo(
    () => ({
      project: initialProject
        ? {
            id: initialProject.id,
            store:
              initialProject.project_store === 'local' ? ('local' as const) : ('cloud' as const),
          }
        : undefined,
      projectRoleName: initialProject
        ? t('standIn.personal.project_role_name', { project: initialProject.name })
        : undefined,
    }),
    [initialProject, t]
  )
  const state = usePersonalStandIn(services, userId, initialDeviceId, undefined, {
    onSavingChange,
    initialRole: initialCreate ? roleDraftRequest : undefined,
  })
  const {
    draft,
    saved,
    setDraft,
    updateRole,
    loading,
    saving,
    moving,
    setMoving,
    setError,
    initialRoleCreation,
  } = state
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [selectedId, setSelectedId] = useState(initialProfileId ?? '')
  const [createdRoleId, setCreatedRoleId] = useState<string>()
  const rootView = initialCreate ? 'create' : initialProject ? 'project' : 'main'
  const [view, setView] = useState<View>(initialCalendar ? 'connections' : rootView)
  const [history, setHistory] = useState<{ view: View; draft: PersonalStandInSettings | null }[]>(
    []
  )
  const experimental = useExperimentalFeaturesEnabled()
  if (view === 'revision' && !experimental) {
    setView('main')
    setHistory(history.slice(0, -1))
  }
  const [notice, setNotice] = useState<
    'saved' | 'scope_saved' | 'scope_saved_other_unsaved' | null
  >(null)
  const [roleNameError, setRoleNameError] = useState(false)
  const [initialCreateDraft, setInitialCreateDraft] = useState<{
    roleId: string
    draft: PersonalStandInSettings
  }>()
  if (initialRoleCreation && draft && initialCreateDraft?.roleId !== initialRoleCreation.roleId) {
    setInitialCreateDraft({ roleId: initialRoleCreation.roleId, draft })
    setSelectedId(initialRoleCreation.roleId)
    setCreatedRoleId(initialRoleCreation.roleId)
    setView('create')
    setRoleNameError(false)
    setNotice(null)
  }
  const roleNameInput = useRef<HTMLInputElement>(null)
  useFocusRequest(roleNameInput, view, { enabled: roleNameError })
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const projectRef = useMemo(
    () =>
      initialProject && {
        id: initialProject.id,
        store: initialProject.project_store === 'local' ? ('local' as const) : ('cloud' as const),
      },
    [initialProject]
  )
  const connectedRole = projectRef && draft?.roles.find(row => roleIncludesProject(row, projectRef))
  const projectEnabled = Boolean(
    projectRef && draft?.roles.some(row => row.enabled && roleIncludesProject(row, projectRef))
  )
  const projectRoleId = selectedId || connectedRole?.id || draft?.roles[0]?.id || ''
  const role =
    draft?.roles.find(role => role.id === (initialProject ? projectRoleId : selectedId)) ??
    draft?.roles[0]
  const previousRole = saved?.roles.find(row => row.id === role?.id)
  const teamPrompt = useReferencedTeamPrompt(
    services.standInApi,
    userId,
    state.loadedDeviceId,
    previousRole?.id,
    previousRole?.teamRef
  )
  const changingDevice =
    role &&
    (previousRole
      ? role.executionDeviceId !== previousRole.executionDeviceId
      : role.executionDeviceId !== draft?.executionDeviceId &&
        role.executionDeviceId !== state.loadedDeviceId)
  const executionDeviceId = role?.executionDeviceId ?? draft?.executionDeviceId
  const [scheduleDirty, setScheduleDirty] = useState(false)
  const [scheduleEditorOpen, setScheduleEditorOpen] = useState(false)
  const tagScope = JSON.stringify([userId, executionDeviceId, role?.id])
  const tagApi = services.standInApi
  const [tagOwner, setTagOwner] = useState(() => ({
    api: tagApi,
    scope: tagScope,
    store: createTagDraft(),
  }))
  if (tagOwner.api !== tagApi || tagOwner.scope !== tagScope) {
    setTagOwner({ api: tagApi, scope: tagScope, store: createTagDraft() })
  }
  const tagDraft = tagOwner.store
  const subscribeTagDraft = useCallback(
    (listener: () => void) => {
      const release = tagDraft.subscribe(listener)
      recordOpened('settings', openedIdentity)
      return release
    },
    [tagDraft, recordOpened, openedIdentity]
  )
  const connectionDraftDirty = useSyncExternalStore(
    subscribeTagDraft,
    tagDraft.getDirtySnapshot,
    tagDraft.getDirtySnapshot
  )
  const [calendarOpen, setCalendarOpen] = useState(initialCalendar)
  const [connectionDetailOpen, setConnectionDetailOpen] = useState(initialCalendar)
  const [connectionTitle, setConnectionTitle] = useState<string | null>(null)
  const [connectionView, setConnectionView] = useState<string | null>(null)
  const [connectionScopeTitle, setConnectionScopeTitle] = useState<string | null>(null)
  const connectionTitleChanged = useCallback(
    (title: string | null, view: string | null, scopeTitle: string | null) => {
      setConnectionTitle(title)
      setConnectionView(view)
      setConnectionScopeTitle(scopeTitle)
    },
    []
  )
  const [calendarEntry, setCalendarEntry] = useState(initialCalendar)
  const connectionRef = useRef<StandInConnectionNavigationHandle>(null)
  const calendarViewChanged = useCallback(
    (open: boolean) => {
      setCalendarOpen(open)
      onCalendarViewChange?.(open)
    },
    [onCalendarViewChange]
  )
  const unsavedInitialRole =
    initialCreateDraft && !saved?.roles.some(row => row.id === initialCreateDraft.roleId)
  const settingsBaseline = unsavedInitialRole ? initialCreateDraft.draft : saved
  const roleDirty =
    Boolean(draft && settingsBaseline && !dequal(draft, settingsBaseline)) || teamPrompt.edited
  const dirty = roleDirty || scheduleDirty || connectionDraftDirty
  const { runtimeWork, runtimeError, retryRuntimeWork } = useStandInRuntimeWork(
    services.runtimeWorkApi,
    executionDeviceId,
    view === 'advanced' || ((view === 'main' || view === 'create') && Boolean(role?.workspace))
  )

  const shortcutPage = shortcuts?.find(shortcut => shortcut.id === view && !shortcut.onClick)
  const openView = (next: View) => {
    setRoleNameError(false)
    setHistory(current => [...current, { view, draft }])
    setView(next)
    setNotice(null)
  }
  const changeRole = (value: StandInRole) => {
    const baselineRole = saved?.roles.find(row => row.id === value.id) ?? role
    const connected = connectionChangeEnablesIdentity(baselineRole ?? {}, value)
    setSelectedId(value.id)
    // Explicit source connection replaces the removed extra intake switch, only on Save.
    updateRole(value.id, () => ({ ...value, enabled: Boolean(baselineRole?.enabled || connected) }))
  }
  const closeView = () => {
    if (saving) return
    setCalendarEntry(false)
    setRoleNameError(false)
    if (view !== rootView) {
      const entry = history.at(-1)
      setHistory(current => current.slice(0, -1))
      setView(entry?.view ?? rootView)
    } else if (dirty) setConfirmDiscard(true)
    else onCancel?.()
  }
  const navigation = useStandInPanelNavigation(roleDirty, saving, () => setConfirmDiscard(true))
  const requestRoleLeave = useStableEvent(navigation.requestLeave)
  const requestLeave = useStableEvent((action: () => void) => {
    if (connectionRef.current) connectionRef.current.requestLeave(() => requestRoleLeave(action))
    else requestRoleLeave(action)
  })
  const close = () =>
    connectionRef.current ? connectionRef.current.requestLeave(closeView) : closeView()
  const closeSettings = () => requestLeave(() => onCancel?.())
  const cancelView = () => {
    const nestedCreation = view === 'create' && !initialCreate
    if (!nestedCreation && (onCancel || view === rootView)) {
      closeSettings()
      return
    }
    const cancelChanges = () => {
      const entry = history.at(-1)
      const previous = entry?.draft ?? saved
      if (previous) setDraft(previous)
      setSelectedId(previous?.roles.some(row => row.id === selectedId) ? selectedId : '')
      setRoleNameError(false)
      setHistory(current => current.slice(0, -1))
      setView(entry?.view ?? rootView)
    }
    if (connectionRef.current) connectionRef.current.requestLeave(cancelChanges)
    else cancelChanges()
  }
  useImperativeHandle(ref, () => ({
    requestClose: closeSettings,
    requestEscape: close,
    requestLeave,
  }))
  const savedRole = saved?.roles.find(row => row.id === role?.id)
  const scopeView = view === 'connections' && connectionScopeTitle ? connectionView : null
  const [pendingTeamCopy, setPendingTeamCopy] = useState<boolean | null>(null)
  const save = async (disconnectProject = false, copyTeam = false) => {
    if (!draft || !role || moving || connectionDraftDirty) return
    if (!savedRole && !role.name.trim()) {
      if (view === 'project') openView('create')
      else if (view === 'advanced' || view === 'connections') closeView()
      setRoleNameError(true)
      return
    }
    setRoleNameError(false)
    if (initialProject && view === 'advanced') {
      setView(history.at(-1)?.view ?? 'project')
      setHistory(current => current.slice(0, -1))
      return
    }
    if (view === 'project' && !projectRoleId) return
    const scopeSettings =
      scopeView && savedRole && saved && !changingDevice
        ? {
            ...savedRole,
            ...connectionConfigurationChanges(savedRole, role, scopeView),
          }
        : null
    let value =
      scopeSettings && saved
        ? {
            ...saved,
            roles: saved.roles.map(row =>
              row.id === role.id
                ? {
                    ...scopeSettings,
                    enabled: row.enabled || connectionChangeEnablesIdentity(row, scopeSettings),
                  }
                : row
            ),
          }
        : disconnectProject && projectRef
          ? { ...draft, roles: draft.roles.map(row => disconnectStandInProject(row, projectRef)) }
          : projectRef && (view === 'project' || view === 'create' || view === 'main')
            ? {
                ...draft,
                roles: draft.roles.map(row =>
                  row.id !== role.id
                    ? row
                    : {
                        ...row,
                        enabled: view === 'project' ? true : row.enabled,
                        collaboration: updateProjectSource(row.collaboration, {
                          allProjects: row.collaboration.enabled && row.collaboration.allProjects,
                          projects: row.collaboration.projects.some(
                            item => projectRefKey(item) === projectRefKey(projectRef)
                          )
                            ? row.collaboration.projects
                            : [...row.collaboration.projects, projectRef],
                          excludedProjects: row.collaboration.excludedProjects.filter(
                            item => projectRefKey(item) !== projectRefKey(projectRef)
                          ),
                        }),
                      }
                ),
              }
            : draft
    const editedPrompt = !scopeSettings && teamPrompt.edited ? teamPrompt.prompt : undefined
    if (editedPrompt !== undefined)
      value = {
        ...value,
        roles: value.roles.map(row =>
          row.id === role.id ? { ...row, prompt: editedPrompt } : row
        ),
      }
    const changedRole = value.roles.find(row => row.id === role.id)!
    if (!copyTeam && (editedPrompt !== undefined || editedReferencedTeam(savedRole, changedRole))) {
      setPendingTeamCopy(disconnectProject)
      return
    }
    const definitionChange = {
      ...(copyTeam ? { copyTeam: true, copyTeamPrompt: editedPrompt !== undefined } : {}),
      kind: role.id === createdRoleId ? ('create' as const) : ('update' as const),
      roleId: role.id,
    }
    if (changingDevice) {
      if (!services.standInApi || !saved) return
      setMoving(true)
      try {
        const result = await saveStandInRoleDevice(services.standInApi, {
          userId,
          sourceDevice: state.loadedDeviceId ?? value.executionDeviceId,
          source: saved,
          draft: value,
          role: changedRole,
          definitionChange,
        })
        setCreatedRoleId(undefined)
        onSaved?.(result)
      } catch (cause) {
        setError(getStandInErrorMessage(cause, 'save_settings_failed'))
      } finally {
        setMoving(false)
      }
      return
    }
    const result = await state.save(value, definitionChange)
    if (!result) return
    setCreatedRoleId(undefined)
    if (!scopeView) setHistory([])
    if ((initialProject || initialCreate) && ['project', 'main', 'create'].includes(view)) {
      setNotice('saved')
      onSaved?.(result.roles.find(row => row.id === role.id) ?? result.roles[0])
    } else if (scopeView) {
      const accepted = result.roles.find(row => row.id === role.id)
      let remainingDraft = result
      if (scopeSettings && savedRole && accepted) {
        const remaining = {
          ...rebaseConnectionDraft(role, savedRole, accepted, scopeView),
          version: accepted.version,
        }
        remainingDraft = {
          ...result,
          roles: result.roles.map(row =>
            row.id === role.id
              ? {
                  ...remaining,
                  enabled: accepted.enabled || connectionChangeEnablesIdentity(accepted, remaining),
                }
              : row
          ),
        }
        setDraft(remainingDraft)
      }
      const hasRemainingEdits = !dequal(remainingDraft, result) || teamPrompt.edited
      setNotice(hasRemainingEdits ? 'scope_saved_other_unsaved' : 'scope_saved')
      setHistory(entries => entries.map(entry => ({ ...entry, draft: remainingDraft })))
      if (accepted) onScopeSaved?.(accepted)
      connectionRef.current?.returnToScopeList()
    } else if (view !== rootView) {
      setNotice('saved')
      setView(rootView)
    } else {
      setNotice('saved')
      onSaved?.(result.roles.find(row => row.id === role.id) ?? result.roles[0])
    }
  }
  const createRole = useCallback(() => {
    if (!draft) return
    const created = createStandInRoleDraft(draft, roleDraftRequest)
    setRoleNameError(false)
    setHistory(current => [...current, { view, draft }])
    setDraft(created.draft)
    setSelectedId(created.role.id)
    setCreatedRoleId(created.role.id)
    setView('create')
    setNotice(null)
  }, [draft, roleDraftRequest, setDraft, view])
  const availableProjects = projects.filter(
    project =>
      project.project_store !== 'local' || draft?.executionDeviceId === state.currentDeviceId
  )
  const included = role
    ? availableProjects.filter(project =>
        roleSelectsProject(role, {
          id: project.id,
          store: project.project_store === 'local' ? 'local' : 'cloud',
        })
      )
    : []
  const projectConfigured =
    role && (role.collaboration.allProjects || role.collaboration.projects.length > 0)
  const receivingSources = Boolean(
    role?.enabled && ((projectConfigured && role.collaboration.enabled) || role.connections?.length)
  )
  const canDeleteRole = initialProfileId && !initialProject && view === 'main' && savedRole

  const deviceControl = role && (
    <StandInDeviceSelect
      testId="stand-in-role-device"
      ariaLabel={t('standIn.personal.execution_device')}
      value={role.executionDeviceId}
      currentDeviceId={state.currentDeviceId}
      devices={userId === 0 ? [] : devices}
      disabled={saving || moving || Boolean(previousRole && saved?.lifecycle)}
      onChange={value => {
        if (value === role.executionDeviceId) return
        setNotice(null)
        updateRole(role.id, current => ({
          ...current,
          executionDeviceId: value,
          ...(!savedRole && current.teamRef ? { teamRef: null, prompt: '' } : {}),
          model: undefined,
          modelOptions: undefined,
          workspace: undefined,
        }))
      }}
    />
  )

  return (
    <StandInSettingsPanel
      testId="stand-in-page"
      contentTestId="stand-in-settings"
      onClose={close}
      active={!inDrawer && Boolean(initialCreate || initialProfileId) && !confirmDiscard}
      suspended={suspended}
      embedded={Boolean(initialProject)}
      calendarOpen={calendarOpen}
    >
      <StandInSettingsHeader
        path={[
          {
            label: t('standIn.workspace.role_profile'),
            testId: 'stand-in-path-settings',
            onClick: view !== 'connections' && view !== rootView ? close : undefined,
          },
          ...(view === 'connections'
            ? [
                {
                  label: t('standIn.workspace.connections'),
                  testId: 'stand-in-path-connections',
                },
                ...(connectionTitle
                  ? [{ label: connectionTitle, testId: 'stand-in-path-source' }]
                  : []),
                ...(connectionScopeTitle
                  ? [{ label: connectionScopeTitle, testId: 'stand-in-path-scope' }]
                  : []),
              ]
            : view === 'advanced'
              ? [
                  {
                    label: t('standIn.workspace.execution_settings'),
                    testId: 'stand-in-path-advanced',
                  },
                ]
              : shortcutPage
                ? [{ label: shortcutPage.label, testId: 'stand-in-path-tool' }]
                : []),
        ]}
        title={
          initialProject && (view === 'project' || view === 'create')
            ? t('standIn.personal.project_title', { project: initialProject.name })
            : t(
                view === 'create'
                  ? 'standIn.personal.create_title'
                  : 'standIn.workspace.role_profile'
              )
        }
        description={
          initialProject && (view === 'project' || view === 'create')
            ? t('standIn.personal.project_description', { project: initialProject.name })
            : view === 'create'
              ? t('standIn.personal.create_help')
              : undefined
        }
        disabled={saving}
        back={
          view !== rootView
            ? {
                testId:
                  view === 'connections' && connectionDetailOpen
                    ? 'stand-in-connections-back'
                    : 'stand-in-back',
                onClick: () => {
                  if (view === 'connections' && connectionDetailOpen) connectionRef.current?.back()
                  else close()
                },
              }
            : onCancel
              ? {
                  testId: initialCreate ? 'stand-in-back' : 'stand-in-settings-back',
                  onClick: closeSettings,
                }
              : undefined
        }
        close={onCancel ? { testId: 'stand-in-close', onClick: closeSettings } : undefined}
      />
      {onOpenChat && !initialProject && (view === 'main' || view === 'create') && (
        <StandInSettingsChatGuide
          create={view === 'create'}
          disabled={saving || loading}
          onOpenChat={onOpenChat}
        />
      )}
      {!loading && draft && initialProject && (view === 'project' || view === 'create') && (
        <div className={view === 'create' ? 'mb-4' : undefined}>
          <StandInProjectSetup
            project={initialProject}
            roles={draft.roles.filter(row => view !== 'create' || row.id !== role?.id)}
            projectRoleId={projectRoleId}
            role={role}
            onOpenSettings={
              onOpenPersonalSettings && role
                ? () => onOpenPersonalSettings(role.id, role.executionDeviceId)
                : undefined
            }
            saving={saving}
            creating={view === 'create'}
            onChoose={value => {
              if (value === '__new') createRole()
              else {
                if (view === 'create') {
                  const previous = history.at(-1)?.draft
                  if (previous) setDraft(previous)
                  setHistory(current => current.slice(0, -1))
                }
                setSelectedId(value)
                setView('project')
              }
            }}
          />
        </div>
      )}
      {loading ? (
        <p role="status" className="px-5 py-8 text-text-secondary">
          {t('standIn.loading')}
        </p>
      ) : draft && role ? (
        <>
          <div className={calendarOpen ? 'flex min-h-0 flex-1 flex-col' : 'space-y-4'}>
            {view === 'create' && services.standInApi && executionDeviceId && (
              <StandInCreateTeam
                api={services.standInApi}
                userId={userId}
                deviceId={executionDeviceId}
                teamRef={role.teamRef}
                disabled={saving}
                onSelect={team => {
                  setRoleNameError(false)
                  changeRole({
                    ...role,
                    teamRef: team?.id ?? null,
                    prompt: team ? '' : role.prompt,
                    name: role.name.trim() || team?.name || '',
                  })
                }}
              />
            )}
            {(view === 'main' || view === 'create') && (
              <label className="grid gap-2">
                <span className="text-text-secondary">
                  {t(
                    initialProject ? 'standIn.personal.stand_in_name' : 'standIn.personal.role_name'
                  )}
                </span>
                <ControlInput
                  ref={roleNameInput}
                  autoFocus={view === 'create'}
                  data-testid="stand-in-role-name"
                  value={role.name}
                  disabled={saving}
                  aria-invalid={roleNameError}
                  aria-describedby={roleNameError ? 'stand-in-role-name-error' : undefined}
                  onChange={event => {
                    setRoleNameError(false)
                    changeRole({ ...role, name: event.target.value })
                  }}
                  className="min-h-11 placeholder:text-text-secondary md:min-h-9"
                  placeholder={
                    view === 'create'
                      ? t('standIn.personal.role_name_placeholder')
                      : standInRoleName(
                          role,
                          draft.roles.indexOf(role),
                          t('standIn.personal.unnamed_assistant')
                        )
                  }
                />
                {roleNameError && (
                  <span id="stand-in-role-name-error" role="alert" className="text-xs text-error">
                    {t('standIn.personal.role_name_required')}
                  </span>
                )}
              </label>
            )}
            {initialProject && (view === 'main' || view === 'connections') && (
              <p
                data-testid="stand-in-project-context"
                className="rounded-lg bg-muted px-3 py-2 text-text-secondary"
              >
                {t('standIn.personal.current_project', { project: initialProject.name })}
              </p>
            )}
            {(view === 'main' || (view === 'create' && !role.teamRef)) && (
              <div className="space-y-2">
                <h2 className="font-medium">{t('standIn.personal.requirements')}</h2>
                {teamPrompt.error != null && (
                  <StandInSettingsError
                    error={getStandInErrorMessage(teamPrompt.error, 'load_environment_failed')}
                    retry={{ testId: 'stand-in-team-prompt-retry', onClick: teamPrompt.retry }}
                  />
                )}
                {teamPrompt.ready && (
                  <StandInRequirements
                    key={role.id}
                    role={role}
                    referencedPrompt={teamPrompt.linked ? teamPrompt.prompt : undefined}
                    onReferencedPromptChange={teamPrompt.linked ? teamPrompt.setPrompt : undefined}
                    runtimeWork={runtimeWork}
                    services={services}
                    onChange={update => updateRole(role.id, update)}
                    disabled={saving}
                    onSave={() => void save()}
                  />
                )}
              </div>
            )}
            {(view === 'main' || (view === 'create' && !initialProject)) && (
              <StandInSettingsEntry
                label={t('standIn.workspace.connections')}
                description={t('standIn.workspace.connections_help')}
                testId="stand-in-connections-open"
                disabled={saving}
                onClick={() => openView('connections')}
                summary={
                  <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                    {(projectConfigured || !!role.connections?.length) && (
                      <span data-testid="stand-in-source-summary">
                        {projectConfigured &&
                          `${t('standIn.personal.collaboration')} · ${t(
                            role.collaboration.allProjects
                              ? 'standIn.personal.connected_all'
                              : 'standIn.personal.connected_selected',
                            { count: included.length }
                          )}`}
                        {projectConfigured && !!role.connections?.length && ' · '}
                        {!!role.connections?.length &&
                          t('standIn.workspace.source_connections', {
                            count: role.connections.length,
                          })}
                        {projectConfigured &&
                          !role.collaboration.enabled &&
                          receivingSources &&
                          ` · ${t('standIn.workspace.connection_receiving_paused')}`}
                      </span>
                    )}
                    {!receivingSources && (
                      <span data-testid="stand-in-sources-empty">
                        {t(
                          projectConfigured || role.connections?.length
                            ? 'standIn.personal.no_receiving_sources'
                            : 'standIn.personal.no_sources'
                        )}
                      </span>
                    )}
                  </span>
                }
              />
            )}
            {(view === 'main' || view === 'create') && (
              <StandInSettingsEntry
                testId="stand-in-advanced-open"
                disabled={saving}
                onClick={() => openView('advanced')}
                label={t('standIn.workspace.execution_settings')}
                description={t('standIn.workspace.execution_settings_help')}
                footer={
                  <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 text-sm">
                    <span className="text-text-secondary">
                      {t('standIn.personal.execution_device')}
                    </span>
                    {deviceControl}
                  </div>
                }
              />
            )}
            {view === 'connections' && (
              <StandInConnectionSettings
                initialCalendar={calendarEntry}
                onDetailTitleChange={connectionTitleChanged}
                onCalendarViewChange={calendarViewChanged}
                onDetailViewChange={setConnectionDetailOpen}
                hideHeading
                ref={connectionRef}
                onNavigate={navigation.requestLeave}
                role={role}
                savedConfiguration={saved?.roles.find(item => item.id === role.id)}
                scheduling={{ userId, roleId: role.id }}
                onScheduleDirtyChange={setScheduleDirty}
                onScheduleEditorOpenChange={setScheduleEditorOpen}
                tagDraft={tagDraft}
                projects={projects}
                focusedProjectId={initialProject?.id}
                disabled={saving}
                onChange={changeRole}
                api={services.standInApi}
                deviceId={executionDeviceId!}
                localDeviceId={state.currentDeviceId}
              />
            )}
            {view === 'advanced' && (
              <>
                <StandInComposer
                  key={role.id}
                  draft={role}
                  onChange={update =>
                    updateRole(role.id, current =>
                      typeof update === 'function'
                        ? (update(current) as StandInRole)
                        : (update as StandInRole)
                    )
                  }
                  onSave={async () => {
                    await save()
                  }}
                  disabled={saving}
                  submitDisabled={saving}
                  showPrompt={false}
                  deviceControl={deviceControl}
                  runtimeWork={runtimeWork}
                  devices={devices}
                  services={services}
                />
                <StandInTaskPermissionSettings
                  value={changingDevice ? undefined : role.taskPermissions}
                  disabled={saving || Boolean(changingDevice)}
                  onChange={taskPermissions =>
                    updateRole(role.id, current => ({ ...current, taskPermissions }))
                  }
                />
                <p className="text-xs text-text-secondary">
                  {t(
                    changingDevice
                      ? 'standIn.personal.device_change_permissions_help'
                      : 'standIn.personal.device_change_help'
                  )}
                </p>
                <StandInSettingsError
                  error={runtimeError}
                  retry={{ testId: 'stand-in-role-environment-retry', onClick: retryRuntimeWork }}
                />
              </>
            )}
            <StandInSettingsError
              error={state.error}
              retry={{
                testId: 'stand-in-reload',
                disabled: saving,
                onClick: () => requestLeave(state.reload),
              }}
            />
            {notice && (
              <p role="status" data-testid="stand-in-saved" className="text-sm text-text-secondary">
                {t(`standIn.${notice}`)}
              </p>
            )}
            <StandInTeamCopyDialog
              open={pendingTeamCopy !== null && !suspended}
              onClose={() => setPendingTeamCopy(null)}
              onConfirm={() => {
                const disconnect = pendingTeamCopy === true
                setPendingTeamCopy(null)
                void save(disconnect, true)
              }}
            />
            <ConfirmDialog
              open={confirmDiscard && !suspended}
              destructive
              title={t('standIn.personal.discard_help')}
              description={t('standIn.personal.discard_description')}
              cancelLabel={t('standIn.personal.keep_editing')}
              confirmLabel={t('standIn.personal.discard')}
              confirmTestId="stand-in-discard"
              cancelTestId="stand-in-keep-editing"
              onClose={() => {
                navigation.cancelLeave()
                setConfirmDiscard(false)
              }}
              onConfirm={() => {
                const previous = saved
                setDraft(previous)
                teamPrompt.resetPrompt()
                setSelectedId(previous?.roles.some(row => row.id === selectedId) ? selectedId : '')
                setRoleNameError(false)
                setConfirmDiscard(false)
                navigation.confirmLeave(() => onCancel?.())
              }}
            />
          </div>
          {view === 'main' && (
            <StandInSettingsShortcuts shortcuts={shortcuts} disabled={saving} onOpen={openView} />
          )}
          {experimental && (view === 'main' || (view === 'create' && !initialProject)) && (
            <StandInSelfLearningSetting
              role={role}
              services={services}
              onModelChange={selfLearningModel =>
                updateRole(role.id, current => ({ ...current, selfLearningModel }))
              }
              disabled={saving}
              onChange={selfLearningEnabled =>
                updateRole(role.id, current => ({ ...current, selfLearningEnabled }))
              }
              report={
                view === 'main'
                  ? shortcuts?.find(shortcut => shortcut.id === 'revision')
                  : undefined
              }
              onOpenReport={() => openView('revision')}
            />
          )}
          {shortcutPage?.content}
          {!scheduleDirty && !scheduleEditorOpen && !shortcutPage && (
            <StandInSettingsActions
              prefix="stand-in"
              busy={saving}
              leading={
                savedRole &&
                !connectionDetailOpen &&
                (footerLeading || canDeleteRole) && (
                  <>
                    {footerLeading}
                    {canDeleteRole && (
                      <ControlButton
                        type="button"
                        data-testid="stand-in-role-delete"
                        aria-haspopup="dialog"
                        disabled={saving || loading}
                        onClick={() => setConfirmDelete(true)}
                        variant="destructive-ghost"
                        size="sm"
                      >
                        <Trash2 className="h-4 w-4" />
                        {t('standIn.personal.delete_role')}
                      </ControlButton>
                    )}
                  </>
                )
              }
              disabled={saving}
              saveDisabled={
                saving ||
                moving ||
                scheduleDirty ||
                connectionDraftDirty ||
                Boolean(
                  scopeView && savedRole && role && !hasConnectionDraft(role, savedRole, scopeView)
                ) ||
                (view === 'project' && !projectRoleId)
              }
              cancelLabel={scopeView ? t('standIn.personal.discard') : undefined}
              onCancel={scopeView ? () => connectionRef.current?.discardScope() : cancelView}
              onSave={() => void save(view === 'project' && projectEnabled)}
              saveLabel={t(
                saving
                  ? 'standIn.saving'
                  : view === 'project'
                    ? projectEnabled
                      ? 'standIn.personal.disable_project'
                      : 'standIn.personal.enable_and_use'
                    : view === 'create' && !initialProject
                      ? 'standIn.personal.create_title'
                      : scopeView
                        ? 'standIn.personal.save_receive_scope'
                        : view === 'connections'
                          ? 'standIn.personal.save_connections'
                          : 'standIn.save'
              )}
            >
              {view === 'connections' && !scopeView ? (
                <span className="mr-auto text-xs text-text-secondary">
                  {t('standIn.personal.connections_only')}
                </span>
              ) : initialProject && view === 'create' ? (
                <span
                  data-testid="stand-in-project-auto-connect"
                  className="mr-auto text-xs text-text-secondary"
                >
                  {t('standIn.personal.project_connect_help', { project: initialProject.name })}
                </span>
              ) : null}
            </StandInSettingsActions>
          )}
          {confirmDelete && saved && savedRole && (
            <ConfirmDialog
              open={!suspended}
              destructive
              pending={saving}
              title={t('standIn.personal.delete_role')}
              description={
                <>
                  {t(
                    saved.cloudDefinitionRevision
                      ? 'standIn.account.delete_role_help'
                      : 'standIn.personal.delete_role_help',
                    { name: savedRole.name || t('standIn.personal.unnamed_assistant') }
                  )}
                  {state.error && (
                    <span role="alert" className="mt-2 block text-error">
                      {state.error}
                    </span>
                  )}
                </>
              }
              cancelLabel={t('standIn.cancel')}
              confirmLabel={t('standIn.personal.confirm_delete_role')}
              cancelTestId="stand-in-role-delete-cancel"
              confirmTestId="stand-in-role-delete-confirm"
              onClose={() => setConfirmDelete(false)}
              onConfirm={async () => {
                const result = await state.save(
                  { ...saved, roles: saved.roles.filter(row => row.id !== savedRole.id) },
                  { kind: 'delete', roleId: savedRole.id }
                )
                if (result) {
                  setConfirmDelete(false)
                  onDeleted?.()
                  onCancel?.()
                }
              }}
            />
          )}
        </>
      ) : (
        <div className="px-5 pb-5">
          <StandInSettingsError
            error={state.error}
            retry={{ testId: 'stand-in-reload', onClick: state.reload }}
          />
        </div>
      )}
    </StandInSettingsPanel>
  )
}
