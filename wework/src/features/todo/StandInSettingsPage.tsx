import { AssistantInitiative, type AssistantPlanning } from './AssistantInitiative'
import { usesReadOnlyModelBinding } from '@/providers'
import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import { assistantPortableSettings } from '@/api/personalAssistantAccount'
import {
  connectionChangeEnablesIdentity,
  roleSelectsProject,
  standInRoleName,
} from '@/api/personalStandIn'
import { StandInTeamCopyDialog } from './StandInTeamCopyDialog'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { StandInRoleDeleteDialog } from './StandInRoleDeleteDialog'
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
import { useCallback, useImperativeHandle, useRef, useState, useSyncExternalStore } from 'react'
import { saveStandInRoleDevice } from './saveStandInRoleDevice'
import { StandInComposer } from './StandInComposer'
import type { StandInConnectionNavigationHandle } from './StandInConnectionSettings'
import { StandInConnectionSettings } from './StandInConnectionSettings'
import { StandInCreateTeam } from './StandInCreateTeam'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { useReferencedTeamPrompt } from './useReferencedTeamPrompt'
import { StandInRequirements } from './StandInRequirements'
import { StandInSelfLearningSetting } from './StandInSelfLearningSetting'
import { StandInTaskPermissionSettings } from './StandInTaskPermissionSettings'
import {
  ASSISTANT_MARKET_VIEW,
  hasConnectionDraft,
  planRoleSave,
  rebaseConnectionDraft,
} from './standInConnectionSettingsModel'
import { editedReferencedTeam } from './standInRoleDraft'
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

type View = 'main' | 'connections' | 'advanced' | 'create' | StandInSettingsShortcut['id']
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
  onCancel?(): void
  onSaved?(settings: WorkspaceStandInSettings): void
  onNestedSaved?(): void
  onDeleted?(): void
  onSavingChange?(saving: boolean): void
  inDrawer?: boolean
  planning?: AssistantPlanning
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
  onCancel,
  onSaved,
  onNestedSaved,
  onDeleted,
  onSavingChange,
  inDrawer = false,
  planning,
  initialCalendar = false,
  onCalendarViewChange,
  ref,
}: StandInSettingsPageProps) {
  const [recordOpened] = useState(createStandInOpenedReceipt)
  const openedIdentity = initialProfileId === '@primary' ? 'primary' : 'role'
  const { t } = useTranslation('common')
  const state = usePersonalStandIn(services, userId, initialDeviceId, undefined, {
    onSavingChange,
    initialRole: initialCreate ? {} : undefined,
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
  const [deleteTarget, setDeleteTarget] = useState<Pick<StandInRole, 'id' | 'name'>>()
  const [selectedId, setSelectedId] = useState(initialProfileId ?? '')
  const [createdRoleId, setCreatedRoleId] = useState<string>()
  const initialRootView: View = initialCreate ? 'create' : 'main'
  const [view, setView] = useState<View>(initialCalendar ? 'connections' : initialRootView)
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
  const selectedRoleId = selectedId || initialProfileId
  const role = selectedRoleId
    ? draft?.roles.find(role => role.id === selectedRoleId)
    : draft?.roles[0]
  const savedRole = saved?.roles.find(row => row.id === role?.id)
  const createdRoleSaved = Boolean(
    initialCreate &&
    initialRoleCreation &&
    saved?.roles.some(row => row.id === initialRoleCreation.roleId)
  )
  const rootView: View = createdRoleSaved ? 'main' : initialRootView
  if (view === 'create' && rootView === 'main') {
    setView('main')
  }
  const teamPrompt = useReferencedTeamPrompt(
    services.standInApi,
    userId,
    state.loadedDeviceId,
    savedRole?.id,
    savedRole?.teamRef
  )
  const changingDevice =
    role &&
    (savedRole
      ? role.executionDeviceId !== savedRole.executionDeviceId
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
      setPermissionEdit(undefined)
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
  const [permissionEdit, setPermissionEdit] = useState<{
    roleId: string
    before: StandInRole['taskPermissions']
    revision: string | undefined
  }>()
  const reloadSettings = () => {
    setPermissionEdit(undefined)
    state.reload()
  }
  const marketplace =
    view === 'connections' && connectionView === ASSISTANT_MARKET_VIEW && !!savedRole
  const scopeView =
    marketplace || (view === 'connections' && connectionScopeTitle) ? connectionView : null
  const [pendingTeamCopy, setPendingTeamCopy] = useState(false)
  const save = async (copyTeam = false) => {
    if (!draft || !role || moving || connectionDraftDirty) return
    if (!savedRole && !role.name.trim()) {
      if (view === 'advanced' || view === 'connections') closeView()
      setRoleNameError(true)
      return
    }
    setRoleNameError(false)
    const submission = planRoleSave(savedRole, role, scopeView, Boolean(changingDevice))
    const scopeOnly = submission.kind === 'scope'
    let value =
      scopeOnly && saved
        ? {
            ...saved,
            roles: saved.roles.map(row => (row.id === role.id ? submission.role : row)),
          }
        : draft
    const editedPrompt = !scopeOnly && teamPrompt.edited ? teamPrompt.prompt : undefined
    if (editedPrompt !== undefined)
      value = {
        ...value,
        roles: value.roles.map(row =>
          row.id === role.id ? { ...row, prompt: editedPrompt } : row
        ),
      }
    const changedRole = value.roles.find(row => row.id === role.id)!
    if (!copyTeam && (editedPrompt !== undefined || editedReferencedTeam(savedRole, changedRole))) {
      setPendingTeamCopy(true)
      return
    }
    const selectedPermissionEdit =
      !scopeOnly &&
      savedRole &&
      permissionEdit?.roleId === role.id &&
      !dequal(permissionEdit.before, changedRole.taskPermissions)
        ? {
            before: permissionEdit.before,
            revision: permissionEdit.revision,
            only:
              !copyTeam &&
              submission.kind !== 'move' &&
              dequal(
                { ...changedRole, taskPermissions: savedRole.taskPermissions },
                { ...savedRole, taskPermissions: savedRole.taskPermissions }
              ),
          }
        : undefined
    const definitionChange = {
      ...(copyTeam ? { copyTeam: true, copyTeamPrompt: editedPrompt !== undefined } : {}),
      ...(selectedPermissionEdit && { permissionEdit: selectedPermissionEdit }),
      kind: role.id === createdRoleId ? ('create' as const) : ('update' as const),
      roleId: role.id,
      settingsChanged: !dequal(
        assistantPortableSettings(savedRole),
        assistantPortableSettings(changedRole)
      ),
    }
    if (submission.kind === 'move') {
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
        setPermissionEdit(undefined)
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
    if (!scopeOnly || dequal(permissionEdit?.before, role.taskPermissions)) {
      setPermissionEdit(undefined)
    }
    const savedRootView: View =
      initialCreate && result.roles.some(row => row.id === role.id) ? 'main' : rootView
    setCreatedRoleId(undefined)
    if (!scopeView) setHistory([])
    if (initialCreate && ['main', 'create'].includes(view)) {
      setNotice('saved')
      onSaved?.(result.roles.find(row => row.id === role.id) ?? result.roles[0])
    } else if (scopeView) {
      const accepted = result.roles.find(row => row.id === role.id)
      let remainingDraft = result
      if (scopeOnly && savedRole && accepted) {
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
      setHistory(entries =>
        entries.map(entry => ({
          ...entry,
          view: entry.view === 'create' && savedRootView === 'main' ? 'main' : entry.view,
          draft: remainingDraft,
        }))
      )
      if (accepted) onNestedSaved?.()
      connectionRef.current?.returnToScopeList()
    } else if (view !== savedRootView) {
      // The conversation reads a separate settings resource even while this panel stays open.
      onNestedSaved?.()
      setNotice('saved')
      setView(savedRootView)
    } else {
      setNotice('saved')
      onSaved?.(result.roles.find(row => row.id === role.id) ?? result.roles[0])
    }
  }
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
  const canDeleteRole = initialProfileId && view === 'main'

  const deviceControl = role && (
    <StandInDeviceSelect
      testId="stand-in-role-device"
      ariaLabel={t('standIn.personal.execution_device')}
      value={role.executionDeviceId}
      currentDeviceId={state.currentDeviceId}
      devices={userId === 0 ? [] : devices}
      disabled={saving || moving}
      onChange={value => {
        if (value === role.executionDeviceId) return
        setNotice(null)
        updateRole(role.id, current => ({
          ...current,
          executionDeviceId: value,
          ...(!savedRole && current.teamRef ? { teamRef: null, prompt: '' } : {}),
          ...(saved?.cloudDefinitionRevision === undefined && {
            model: undefined,
            modelOptions: undefined,
          }),
          workspace: undefined,
        }))
      }}
    />
  )

  const actions = !loading &&
    draft &&
    role &&
    !scheduleDirty &&
    !scheduleEditorOpen &&
    !shortcutPage && (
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
                  onClick={() => setDeleteTarget({ id: savedRole.id, name: savedRole.name })}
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
          Boolean(scopeView && savedRole && !hasConnectionDraft(role, savedRole, scopeView))
        }
        cancelLabel={scopeView ? t('standIn.personal.discard') : undefined}
        onCancel={scopeView ? () => connectionRef.current?.discardScope() : cancelView}
        onSave={() => void save()}
        saveLabel={t(
          saving
            ? 'standIn.saving'
            : view === 'create'
              ? 'standIn.personal.create_title'
              : marketplace
                ? 'standIn.market.saveWatches'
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
        ) : null}
      </StandInSettingsActions>
    )
  return (
    <StandInSettingsPanel
      testId="stand-in-page"
      contentTestId="stand-in-settings"
      onClose={close}
      active={!inDrawer && Boolean(initialCreate || initialProfileId) && !confirmDiscard}
      calendarOpen={calendarOpen}
      actions={
        marketplace && role && !hasConnectionDraft(role, savedRole, scopeView) ? null : actions
      }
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
        title={t(
          view === 'create' ? 'standIn.personal.create_title' : 'standIn.workspace.role_profile'
        )}
        description={view === 'create' ? t('standIn.personal.create_help') : undefined}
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
      {onOpenChat && (view === 'main' || view === 'create') && (
        <StandInSettingsChatGuide
          create={view === 'create'}
          disabled={saving || loading}
          onOpenChat={onOpenChat}
        />
      )}
      {loading ? (
        <p role="status" className="px-5 py-8 text-text-secondary">
          {t('standIn.loading')}
        </p>
      ) : draft && role ? (
        <>
          <div className={calendarOpen ? 'flex min-h-0 flex-1 flex-col' : 'space-y-4'}>
            {view === 'create' && !savedRole && services.standInApi && executionDeviceId && (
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
                <span className="text-text-secondary">{t('standIn.personal.role_name')}</span>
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
            {(view === 'main' || (view === 'create' && !role.teamRef?.startsWith('LA-'))) && (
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
            {(view === 'main' || view === 'create') && (
              <AssistantInitiative
                identity={role}
                prompt={teamPrompt.linked ? teamPrompt.prompt : role.prompt}
                planning={planning?.[role.id]}
                disabled={saving}
                onChange={initiative =>
                  updateRole(role.id, current => ({ ...current, initiative }))
                }
              />
            )}
            {(view === 'main' || view === 'create') && (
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
                    updateRole(role.id, current => ({
                      ...current,
                      ...(typeof update === 'function' ? update(current) : update),
                    }))
                  }
                  onSave={async () => {
                    await save()
                  }}
                  disabled={saving}
                  submitDisabled={saving}
                  showPrompt={false}
                  protectedOpenCode={
                    !changingDevice && usesReadOnlyModelBinding(role)
                      ? {
                          value: role.protectedOpenCodeModel,
                          onChange: protectedOpenCodeModel =>
                            updateRole(role.id, current => ({
                              ...current,
                              protectedOpenCodeModel,
                            })),
                        }
                      : undefined
                  }
                  deviceControl={deviceControl}
                  runtimeWork={runtimeWork}
                  devices={devices}
                  services={services}
                >
                  {model => (
                    <StandInTaskPermissionSettings
                      model={model}
                      protectedModes={
                        usesReadOnlyModelBinding({
                          model: role.model,
                          taskPermissions: {
                            permissionMode: 'read-only',
                            commandApproval: 'manual',
                          },
                        })
                          ? ['read-only']
                          : undefined
                      }
                      value={role.taskPermissions}
                      channelPolicy={role.channelTaskPolicy}
                      permissionsDisabled={saving || Boolean(changingDevice && savedRole)}
                      channelPolicyDisabled={saving}
                      onChannelPolicyChange={channelTaskPolicy =>
                        updateRole(role.id, current => ({ ...current, channelTaskPolicy }))
                      }
                      onChange={taskPermissions => {
                        setPermissionEdit(current =>
                          current?.roleId === role.id
                            ? current
                            : {
                                roleId: role.id,
                                before: role.taskPermissions,
                                revision: draft?.cloudDefinitionRevision,
                              }
                        )
                        updateRole(role.id, current => ({ ...current, taskPermissions }))
                      }}
                    />
                  )}
                </StandInComposer>
                <p className="text-xs text-text-secondary">
                  {t('standIn.personal.device_change_help')}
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
                onClick: () => requestLeave(reloadSettings),
              }}
            />
            {notice && (
              <p role="status" data-testid="stand-in-saved" className="text-sm text-text-secondary">
                {t(`standIn.${notice}`)}
              </p>
            )}
            <StandInTeamCopyDialog
              open={pendingTeamCopy}
              onClose={() => setPendingTeamCopy(false)}
              onConfirm={() => {
                setPendingTeamCopy(false)
                void save(true)
              }}
            />
            <ConfirmDialog
              open={confirmDiscard}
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
                setPermissionEdit(undefined)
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
          {experimental && (view === 'main' || view === 'create') && (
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
        </>
      ) : (
        <div className="px-5 pb-5">
          <StandInSettingsError
            error={
              state.error ??
              (!loading && saved && selectedRoleId ? t('standIn.errors.role_removed') : null)
            }
            retry={{ testId: 'stand-in-reload', onClick: reloadSettings }}
          />
        </div>
      )}
      {deleteTarget && saved && (
        <StandInRoleDeleteDialog
          role={deleteTarget}
          saved={saved}
          saving={saving || loading}
          error={state.error}
          save={state.save}
          onClose={() => setDeleteTarget(undefined)}
          onDeleted={() => {
            setDeleteTarget(undefined)
            onDeleted?.()
            onCancel?.()
          }}
        />
      )}
    </StandInSettingsPanel>
  )
}
