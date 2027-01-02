import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { DeleteIconButton } from '@wegent/collaboration/controls/DeleteIconButton'
import { Field, FieldLabel } from '@wegent/collaboration/controls/Field'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { LoaderCircle, Plus } from 'lucide-react'
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { ApiError } from '@/api/http'
import type { RuntimeProfile } from '@/api/runtimeProfiles'
import type { DeviceInfo } from '@/types/devices'
import { WorkspaceTabPortalOwnerContext } from '@/components/topnav/workspaceTabPortalOwnership'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { getWorkbenchDeviceAliasIndex, readRegisteredDeviceNames } from '@/lib/workbench-device'
import { MenuSelect } from '@/components/common/MenuSelect'
import { CloudTodoModal } from '@/features/todo/CloudTodoModal'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { isSupportedModelFamily } from '@/lib/model-ui'

import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
} from '@/components/settings/settings-ui'

interface RuntimeSettingsPageProps {
  runtimeProfileApi?: Pick<
    NonNullable<WorkbenchServices['runtimeProfileApi']>,
    'list' | 'create' | 'delete' | 'listProjectDefaults' | 'setProjectDefault'
  >
  deviceApi?: Pick<NonNullable<WorkbenchServices['deviceApi']>, 'listDevices'>
  modelApi?: Pick<NonNullable<WorkbenchServices['modelApi']>, 'listModels'>
}

type ProfileApi = NonNullable<RuntimeSettingsPageProps['runtimeProfileApi']>

// A settings route can reopen before the previous instance finishes saving.
function createWriteTracker() {
  const pending = new WeakMap<ProfileApi, Promise<void>>()
  return {
    track<T>(api: ProfileApi, request: Promise<T>) {
      const previous = pending.get(api)
      const settled = Promise.allSettled([previous, request]).then(() => {
        if (pending.get(api) === settled) pending.delete(api)
      })
      pending.set(api, settled)
      return request
    },
    beforeRead(api: ProfileApi, signal: AbortSignal) {
      return pending.get(api)?.then(() => signal.throwIfAborted())
    },
  }
}

const defaultWrites = createWriteTracker()
const profileWrites = createWriteTracker()

function useActiveResource<T>(
  resource: ReturnType<typeof createAsyncResource<T>>,
  active: boolean
) {
  return useSyncExternalStore(
    active ? resource.subscribe : subscribeIdleResource,
    active ? resource.getSnapshot : getIdleResourceSnapshot
  )
}

const noProfiles: RuntimeProfile[] = []
const noDevices: DeviceInfo[] = []
const noProjects = { projects: [], projectDefaults: {} as Record<string, string> }

function createRuntimeSettingsResources({
  runtimeProfileApi,
  deviceApi,
  modelApi,
}: RuntimeSettingsPageProps & {
  runtimeProfileApi: NonNullable<RuntimeSettingsPageProps['runtimeProfileApi']>
}) {
  // Release snapshots on detach so a retained tab never revives stale rows.
  const activeOnly = { release: () => {} }
  return {
    profiles: createAsyncResource(
      'settings/runtime-profiles',
      async signal => {
        const pending = profileWrites.beforeRead(runtimeProfileApi, signal)
        if (pending) await pending
        return runtimeProfileApi.list(signal)
      },
      activeOnly
    ),
    projects: createAsyncResource(
      'settings/runtime-project-defaults',
      async signal => {
        const pending = defaultWrites.beforeRead(runtimeProfileApi, signal)
        if (pending) await pending
        const projects = await runtimeProfileApi.listProjectDefaults(signal)
        const projectDefaults = Object.fromEntries(
          projects.map(project => [project.id, project.runtimeProfileId ?? ''])
        )
        return { projects, projectDefaults }
      },
      activeOnly
    ),
    devices: createAsyncResource(
      'settings/runtime-devices',
      signal => deviceApi?.listDevices({ signal }) ?? Promise.resolve([]),
      activeOnly
    ),
    models: createAsyncResource(
      'settings/runtime-models',
      async signal => {
        const response = await (modelApi?.listModels({ signal }) ?? Promise.resolve({ data: [] }))
        return response.data.filter(isSupportedModelFamily)
      },
      activeOnly
    ),
  }
}

export function RuntimeSettingsPage(props: RuntimeSettingsPageProps) {
  const { t } = useTranslation('common')
  const owner = useContext(WorkspaceTabPortalOwnerContext)
  const workspace = useOptionalWorkspaceTabs()
  const active = !owner || !workspace || owner === workspace.activeTabId
  const [source, setSource] = useState({ ...props, revision: 0, visited: active })
  if (
    source.runtimeProfileApi !== props.runtimeProfileApi ||
    source.deviceApi !== props.deviceApi ||
    source.modelApi !== props.modelApi
  ) {
    setSource({ ...props, revision: source.revision + 1, visited: active })
  } else if (active && !source.visited) {
    setSource({ ...source, visited: true })
  }
  if (!active && (!source.visited || !props.runtimeProfileApi)) return null
  if (!props.runtimeProfileApi)
    return (
      <SettingsPage data-testid="runtime-settings-page">
        <SettingsPageHeader
          title={t('workbench.runtime_profiles_title')}
          description={t('workbench.runtime_profiles_unavailable')}
        />
      </SettingsPage>
    )
  return (
    <RuntimeSettingsContent
      key={source.revision}
      active={active}
      {...props}
      runtimeProfileApi={props.runtimeProfileApi}
    />
  )
}

function RuntimeSettingsContent(
  props: RuntimeSettingsPageProps & {
    active: boolean
    runtimeProfileApi: ProfileApi
  }
) {
  const { runtimeProfileApi, active } = props
  const { t, i18n } = useTranslation('common')
  const [resources] = useState(() => createRuntimeSettingsResources(props))
  const [creating, setCreating] = useState(false)
  const snapshot = useActiveResource(resources.profiles, active)
  const projectSnapshot = useActiveResource(resources.projects, active)
  const deviceSnapshot = useActiveResource(resources.devices, active)
  const modelSnapshot = useActiveResource(resources.models, active && creating)
  const profiles = snapshot.data ?? noProfiles
  const { projects, projectDefaults } = projectSnapshot.data ?? noProjects
  const devices = deviceSnapshot.data ?? noDevices
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const pending = useRef(false)
  const [actionError, setError] = useState<string | null>(null)
  const error = actionError
  const [name, setName] = useState('')
  const [deviceDraft, setDeviceId] = useState<string | null>(null)
  const [modelDraft, setModel] = useState<string | null>(null)

  const perform = useCallback(async (key: string, action: () => Promise<unknown>) => {
    if (pending.current) return
    pending.current = true
    setBusyKey(key)
    setError(null)
    try {
      await action()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      pending.current = false
      setBusyKey(null)
    }
  }, [])

  // Only an exact device ID can restore a retained selection. Aliases may overlap.
  const devicesById = useMemo(() => {
    const index = new Map<string, DeviceInfo | null>()
    for (const device of devices) {
      index.set(device.device_id, index.has(device.device_id) ? null : device)
    }
    return index
  }, [devices])
  const selectedDevice = devicesById.get(deviceDraft ?? devices[0]?.device_id ?? '')
  const deviceId = selectedDevice?.device_id ?? ''
  const environment =
    selectedDevice?.device_type === 'cloud' || selectedDevice?.device_type === 'remote'
      ? 'cloud'
      : 'local'
  const modelOptions = useMemo(
    () =>
      (modelSnapshot.data ?? []).filter(
        candidate => environment === 'local' || candidate.type !== 'runtime'
      ),
    [modelSnapshot.data, environment]
  )
  const model = modelDraft ?? modelOptions[0]?.name ?? ''
  const profileOptions = useMemo(() => {
    const suffixes = new Map<string, number>()
    for (const { id } of profiles) {
      const suffix = id.slice(-6)
      suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1)
    }

    return profiles.map(({ id, name }) => {
      const suffix = id.slice(-6)
      const code = suffixes.get(suffix) === 1 ? suffix : id
      return { value: id, label: t('workbench.runtime_identity', { name, code }) }
    })
  }, [profiles, t])

  const { rows, byId } = useMemo(() => {
    const aliases = getWorkbenchDeviceAliasIndex(devices)
    const registeredNames = readRegisteredDeviceNames(devices)
    const references = new Map<string, string[]>()
    for (const project of projects) {
      const id = projectDefaults[project.id]
      if (!id) continue
      const names = references.get(id) ?? []
      names.push(project.name)
      references.set(id, names)
    }
    const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
    const rows = profiles.map((profile, position) => {
      const label = profileOptions[position].label
      const id = profile.executionDeviceId.trim()
      const index = profile.deviceAmbiguous ? null : aliases.get(id)
      const device = index == null ? undefined : devices[index]
      const status = profile.deviceStatus ?? device?.status
      const liveName = profile.deviceStatus ? profile.deviceName : device?.name?.trim()
      const known = (!profile.deviceAmbiguous && registeredNames.get(id)) || profile.deviceName
      const deviceName =
        liveName ||
        (known
          ? t('workbench.runtime_last_device', { name: known })
          : t('workbench.runtime_device_unavailable'))
      const state =
        status === 'online'
          ? t('workbench.runtime_online')
          : status === 'offline'
            ? t('workbench.runtime_offline')
            : status === 'busy'
              ? t('workbench.runtime_busy')
              : null
      const deviceLabel = [deviceName, state, id].filter(Boolean).join(' · ')
      const at = profile.lastUsedAt ? Date.parse(profile.lastUsedAt) : NaN
      const usage =
        Number.isFinite(at) && at > 1000
          ? t('workbench.runtime_used', { time: date.format(at) })
          : t('workbench.runtime_no_usage')
      const names = references.get(profile.id) ?? []
      const bindings =
        projectSnapshot.status === 'ready'
          ? t('workbench.runtime_defaults', { total: names.length })
          : projectSnapshot.status === 'error'
            ? t('workbench.runtime_defaults_unknown')
            : t('common.loading')
      const model = profile.model.trim()
        ? t('workbench.runtime_model', { model: profile.model })
        : t('workbench.runtime_no_model')
      return { profile, label, deviceLabel, summary: [model, usage, bindings].join(' · '), names }
    })
    return { rows, byId: new Map(rows.map(row => [row.profile.id, row])) }
  }, [
    devices,
    profiles,
    profileOptions,
    projects,
    projectDefaults,
    projectSnapshot.status,
    i18n.language,
    t,
  ])
  const [target, setDeleting] = useState<Pick<RuntimeProfile, 'id' | 'version'> | null>(null)
  const selected = target && byId.get(target.id)
  const deleting = selected && selected.profile.version === target?.version ? selected : null

  const openCreate = () => {
    setError(null)
    setName('')
    setDeviceId(null)
    setModel(null)
    setCreating(true)
  }

  const create = async () => {
    if (!name.trim() || !deviceId) return
    await perform('create', async () => {
      await profileWrites.track(
        runtimeProfileApi,
        runtimeProfileApi.create({
          name: name.trim(),
          executionEnvironment: environment,
          executionDeviceId: deviceId,
          model,
        })
      )
      setCreating(false)
      if (!resources.profiles.hasSubscribers()) return
      await Promise.all([resources.profiles.reload(), resources.projects.reload()])
    })
  }

  const defaultsDisabled = busyKey !== null && !busyKey.startsWith('delete:')
  const projectSection = useMemo(
    () =>
      projects.length > 0 && profiles.length > 0 ? (
        <section className="mt-8">
          <h2 className="heading-sm text-text-primary">
            {t('workbench.runtime_project_defaults_title')}
          </h2>
          <p className="mb-3 mt-1 text-sm text-text-secondary">
            {t('workbench.runtime_project_defaults_description')}
          </p>
          <SettingsGroup>
            {projects.map(project => (
              <SettingsRow
                key={project.id}
                label={project.name}
                children={
                  <MenuSelect
                    testId={`runtime-project-default-${project.id}`}
                    accessibleLabel={project.name}
                    value={projectDefaults[String(project.id)] ?? ''}
                    onChange={profileId => {
                      void perform(`default:${project.id}`, async () => {
                        const receipt = await defaultWrites.track(
                          runtimeProfileApi,
                          runtimeProfileApi.setProjectDefault(project.id, profileId)
                        )
                        if (!resources.projects.getSnapshot().data) return
                        resources.projects.update(
                          current =>
                            current && {
                              ...current,
                              projectDefaults: {
                                ...current.projectDefaults,
                                [String(project.id)]: receipt.runtimeProfileId ?? '',
                              },
                            }
                        )
                      })
                    }}
                    options={profileOptions}
                    disabled={defaultsDisabled}
                  />
                }
              />
            ))}
          </SettingsGroup>
        </section>
      ) : null,
    [
      defaultsDisabled,
      projects,
      profiles.length,
      projectDefaults,
      profileOptions,
      runtimeProfileApi,
      resources,
      perform,
      t,
    ]
  )
  if (!active) return null
  const failures = (
    [
      ['profiles', resources.profiles, snapshot],
      ['projects', resources.projects, projectSnapshot],
      ['devices', resources.devices, deviceSnapshot],
      ['models', resources.models, modelSnapshot],
    ] as const
  ).map(([name, resource, state]) =>
    state.status === 'error' ? (
      <div key={name} className="mb-3 text-xs text-destructive" role="alert">
        <p>{state.error instanceof Error ? state.error.message : String(state.error)}</p>
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={
            name === 'profiles' ? 'runtime-settings-retry' : `runtime-settings-${name}-retry`
          }
          onClick={() => void resource.reload()}
          className="mt-2 min-h-11 rounded-lg border border-border px-3 text-sm md:min-h-8"
        >
          {t('common.retry')}
        </ControlButton>
      </div>
    ) : null
  )

  return (
    <SettingsPage data-testid="runtime-settings-page">
      <SettingsPageHeader
        title={t('workbench.runtime_profiles_title')}
        description={t('workbench.runtime_profiles_description')}
        actions={
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="runtime-profile-create"
            onClick={openCreate}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('workbench.runtime_profile_create')}
          </ControlButton>
        }
      />

      {error && !creating ? <p className="mb-3 text-xs text-destructive">{error}</p> : null}
      {!creating && failures}
      <SettingsGroup>
        {!snapshot.settled ? (
          <p role="status" className="px-4 py-8 text-sm text-text-muted">
            {t('common.loading')}
          </p>
        ) : snapshot.data === undefined ? null : profiles.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-text-muted">
            {t('workbench.runtime_profiles_empty')}
          </div>
        ) : (
          rows.map(row => (
            <SettingsRow
              key={row.profile.id}
              data-testid={`runtime-profile-${row.profile.id}`}
              label={row.label}
              labelClassName="break-words"
              description={
                <span className="break-words">
                  {row.deviceLabel}
                  <br />
                  {row.summary}
                </span>
              }
              children={
                <DeleteIconButton
                  type="button"
                  data-testid={`runtime-profile-delete-${row.profile.id}`}
                  disabled={busyKey !== null}
                  onClick={() => {
                    setError(null)
                    // Another window may have reassigned a cached default.
                    if (row.names.length > 0 && projectSnapshot.status !== 'loading') {
                      void resources.projects.reload()
                    }
                    setDeleting({ id: row.profile.id, version: row.profile.version })
                  }}
                  aria-label={t('workbench.runtime_delete_target', { target: row.label })}
                  pending={busyKey === `delete:${row.profile.id}`}
                />
              }
            />
          ))
        )}
      </SettingsGroup>

      {deleting && (
        <ConfirmDialog
          open
          destructive
          title={t('workbench.runtime_delete_question', { target: deleting.label })}
          description={
            <span className="break-words">
              {deleting.deviceLabel}
              <br />
              {deleting.summary}
              <br />
              {deleting.names.length > 0
                ? t('workbench.runtime_reassign', { projects: deleting.names.join(', ') })
                : t('workbench.runtime_delete_impact')}
            </span>
          }
          confirmTestId="runtime-profile-confirm-delete"
          cancelLabel={t('common.cancel')}
          confirmLabel={t('workbench.runtime_profile_delete')}
          pending={busyKey !== null}
          confirmDisabled={deleting.names.length > 0 || !projectSnapshot.settled}
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            const { id, version } = deleting.profile
            void perform(`delete:${id}`, async () => {
              try {
                await profileWrites.track(runtimeProfileApi, runtimeProfileApi.delete(id, version))
                if (resources.profiles.hasSubscribers()) {
                  resources.profiles.update(current =>
                    current?.filter(profile => profile.id !== id)
                  )
                  void resources.profiles.reload()
                }
              } catch (cause) {
                if (cause instanceof ApiError && (cause.status === 409 || cause.status === 404)) {
                  if (resources.profiles.hasSubscribers()) {
                    void resources.profiles.reload()
                    void resources.projects.reload()
                  }
                  throw new Error(t('workbench.runtime_delete_conflict'), { cause })
                }
                throw cause
              } finally {
                setDeleting(null)
              }
            })
          }}
        />
      )}

      {projectSection}

      {creating ? (
        <CloudTodoModal
          title={t('workbench.runtime_profile_create')}
          onClose={() => {
            if (!busyKey) setCreating(false)
          }}
        >
          <div className="space-y-4" data-testid="runtime-profile-create-dialog">
            <p className="rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning wework:bg-amber-500/10 wework:text-amber-700">
              {t('workbench.runtime_profile_stay_on_page')}
            </p>
            <Field>
              <FieldLabel>{t('workbench.runtime_profile_name')}</FieldLabel>
              <ControlInput
                data-testid="runtime-profile-name"
                value={name}
                onChange={event => setName(event.target.value)}
                className="w-full"
              />
            </Field>
            <MenuSelect
              testId="runtime-profile-device"
              field
              label={t('workbench.task_activity_execution_device')}
              description={!deviceSnapshot.settled ? t('common.loading') : undefined}
              error={deviceSnapshot.error ? String(deviceSnapshot.error) : undefined}
              value={deviceId}
              onChange={setDeviceId}
              options={devices.map(device => ({
                value: device.device_id,
                label: `${
                  device.name?.trim() || t('workbench.environment_device_unknown', '未知设备')
                } · ${device.status ?? 'unknown'}`,
              }))}
            />
            <Field>
              <FieldLabel>{t('workbench.task_activity_execution_model')}</FieldLabel>
              <ModelSelector
                buttonTestId="runtime-profile-model"
                buttonAriaLabel={t('workbench.task_activity_execution_model')}
                disabled={false}
                models={modelOptions}
                selectedModel={modelOptions.find(item => item.name === model) ?? null}
                selectedModelOptions={{}}
                field={{
                  value: model,
                  getValue: item => item.name,
                  placeholder: model || undefined,
                }}
                onSelectModel={item => setModel(item?.name ?? null)}
              />
              {!modelSnapshot.settled && <span role="status">{t('common.loading')}</span>}
              {modelSnapshot.error ? <span role="alert">{String(modelSnapshot.error)}</span> : null}
            </Field>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
            {failures}
            <div className="flex justify-end gap-2">
              <ControlButton
                variant="unstyled"
                type="button"
                disabled={busyKey !== null}
                onClick={() => setCreating(false)}
                className="h-8 rounded-lg px-3 text-xs text-text-secondary hover:bg-muted disabled:opacity-50"
              >
                {t('common.cancel')}
              </ControlButton>
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid="runtime-profile-save"
                disabled={busyKey !== null || !name.trim() || !deviceId || !model}
                onClick={() => void create()}
              >
                {busyKey === 'create' ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {t('common.save')}
              </ControlButton>
            </div>
          </div>
        </CloudTodoModal>
      ) : null}
    </SettingsPage>
  )
}
