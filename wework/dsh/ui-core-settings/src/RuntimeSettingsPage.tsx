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
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'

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

type CreateState = { status: 'closed' | 'saving' | 'saved' } | { status: 'editing'; error?: string }

interface RuntimeSettingsPageProps {
  runtimeProfileApi?: Pick<
    NonNullable<WorkbenchServices['runtimeProfileApi']>,
    'list' | 'create' | 'delete' | 'getProjectDefault' | 'setProjectDefault'
  >
  deliveryApi?: Pick<NonNullable<WorkbenchServices['deliveryApi']>, 'listCloudProjects'>
  deviceApi?: Pick<NonNullable<WorkbenchServices['deviceApi']>, 'listDevices'>
  modelApi?: Pick<NonNullable<WorkbenchServices['modelApi']>, 'listModels'>
}

function createRuntimeSettingsResources({
  runtimeProfileApi,
  deliveryApi,
  deviceApi,
  modelApi,
}: RuntimeSettingsPageProps & {
  runtimeProfileApi: NonNullable<RuntimeSettingsPageProps['runtimeProfileApi']>
}) {
  return {
    profiles: createAsyncResource('settings/runtime-profiles', () => runtimeProfileApi.list()),
    projects: createAsyncResource('settings/runtime-project-defaults', async signal => {
      const response = await (deliveryApi?.listCloudProjects() ?? Promise.resolve({ items: [] }))
      signal.throwIfAborted()
      const projects = response.items.filter(project => project.task_provider === 'local')
      const defaults = await Promise.all(
        projects.map(project =>
          runtimeProfileApi
            .getProjectDefault(project.id)
            .then(value => [String(project.id), value.runtimeProfileId ?? ''] as const)
        )
      )
      return { projects, projectDefaults: Object.fromEntries(defaults) }
    }),
    devices: createAsyncResource(
      'settings/runtime-devices',
      () => deviceApi?.listDevices() ?? Promise.resolve([])
    ),
    models: createAsyncResource('settings/runtime-models', async () => {
      const response = await (modelApi?.listModels() ?? Promise.resolve({ data: [] }))
      return response.data.filter(isSupportedModelFamily)
    }),
  }
}

export function RuntimeSettingsPage(props: RuntimeSettingsPageProps) {
  const { t } = useTranslation('common')
  const [source, setSource] = useState({ ...props, revision: 0 })
  if (
    source.runtimeProfileApi !== props.runtimeProfileApi ||
    source.deliveryApi !== props.deliveryApi ||
    source.deviceApi !== props.deviceApi ||
    source.modelApi !== props.modelApi
  ) {
    setSource({ ...props, revision: source.revision + 1 })
  }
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
      {...props}
      runtimeProfileApi={props.runtimeProfileApi}
    />
  )
}

function RuntimeSettingsContent(
  props: RuntimeSettingsPageProps & {
    runtimeProfileApi: NonNullable<RuntimeSettingsPageProps['runtimeProfileApi']>
  }
) {
  const { runtimeProfileApi } = props
  const { t } = useTranslation('common')
  const [resources] = useState(() => createRuntimeSettingsResources(props))
  const [createState, setCreateState] = useState<CreateState>({ status: 'closed' })
  const saving = createState.status === 'saving'
  const creating = createState.status === 'editing' || saving
  const snapshot = useSyncExternalStore(
    resources.profiles.subscribe,
    resources.profiles.getSnapshot
  )
  const projectSnapshot = useSyncExternalStore(
    resources.projects.subscribe,
    resources.projects.getSnapshot
  )
  const deviceSnapshot = useSyncExternalStore(
    resources.devices.subscribe,
    resources.devices.getSnapshot
  )
  const modelSnapshot = useSyncExternalStore(
    creating ? resources.models.subscribe : subscribeIdleResource,
    creating ? resources.models.getSnapshot : getIdleResourceSnapshot
  )
  const profiles = snapshot.data ?? []
  const { projects = [], projectDefaults = {} } = projectSnapshot.data ?? {}
  const devices = deviceSnapshot.data ?? []
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const pending = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [deviceDraft, setDeviceId] = useState<string | null>(null)
  const deviceId = deviceDraft ?? devices[0]?.device_id ?? ''
  const [modelDraft, setModel] = useState<string | null>(null)

  const perform = async (key: string, action: () => Promise<unknown>) => {
    if (pending.current) return
    pending.current = true
    setCreateState({ status: key === 'create' ? 'saving' : 'closed' })
    setBusyKey(key)
    setError(null)
    try {
      await action()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (key === 'create') {
        setCreateState({ status: 'editing', error: message })
      } else {
        setError(message)
      }
    } finally {
      pending.current = false
      setBusyKey(null)
    }
  }

  const selectedDevice = devices.find(device => device.device_id === deviceId)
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
  const selectedModel = useMemo(
    () => modelOptions.find(item => item.name === model),
    [modelOptions, model]
  )
  const canSave =
    busyKey === null && Boolean(name.trim() && selectedDevice?.device_id && selectedModel?.name)
  const profileOptions = profiles.map(profile => ({ value: profile.id, label: profile.name }))

  const openCreate = () => {
    setName('')
    setDeviceId(null)
    setModel(null)
    setCreateState({ status: 'editing' })
  }

  const cancelCreate = () => {
    setCreateState({ status: 'closed' })
  }

  const create = async () => {
    if (!canSave) return
    await perform('create', async () => {
      await runtimeProfileApi.create({
        name: name.trim(),
        executionEnvironment: environment,
        executionDeviceId: deviceId,
        model,
      })
      if (!resources.profiles.hasSubscribers()) return
      setCreateState({ status: 'saved' })
      await Promise.all([resources.profiles.reload(), resources.projects.reload()])
    })
  }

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

      {createState.status === 'saved' && (
        <p role="status" className="mb-3 text-sm text-text-secondary">
          {t('workbench.runtime_profile_saved')}
        </p>
      )}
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
          profiles.map(profile => (
            <SettingsRow
              key={profile.id}
              data-testid={`runtime-profile-${profile.id}`}
              label={profile.name}
              description={`${profile.model} · ${
                devices
                  .find(device => device.device_id === profile.executionDeviceId)
                  ?.name?.trim() || t('workbench.environment_device_unknown', '未知设备')
              }`}
              children={
                <DeleteIconButton
                  type="button"
                  data-testid={`runtime-profile-delete-${profile.id}`}
                  disabled={busyKey !== null}
                  onClick={() => {
                    void perform(`delete:${profile.id}`, async () => {
                      await runtimeProfileApi.delete(profile.id)
                      if (resources.profiles.hasSubscribers())
                        await Promise.all([
                          resources.profiles.reload(),
                          resources.projects.reload(),
                        ])
                    })
                  }}
                  aria-label={t('workbench.runtime_profile_delete')}
                  pending={busyKey === `delete:${profile.id}`}
                />
              }
            />
          ))
        )}
      </SettingsGroup>

      {projects.length > 0 && profiles.length > 0 ? (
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
                        const receipt = await runtimeProfileApi.setProjectDefault(
                          project.id,
                          profileId
                        )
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
                    disabled={busyKey !== null}
                  />
                }
              />
            ))}
          </SettingsGroup>
        </section>
      ) : null}

      {creating ? (
        <CloudTodoModal
          title={t('workbench.runtime_profile_create')}
          pending={saving}
          onClose={cancelCreate}
        >
          <div className="space-y-4" data-testid="runtime-profile-create-dialog">
            <p role="status" className="text-sm text-text-secondary">
              {saving
                ? t('workbench.runtime_profile_saving')
                : t('workbench.runtime_profile_create_hint')}
            </p>
            <Field>
              <FieldLabel>{t('workbench.runtime_profile_name')}</FieldLabel>
              <ControlInput
                data-testid="runtime-profile-name"
                required
                disabled={saving}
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
              disabled={saving}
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
                disabled={saving}
                models={modelOptions}
                selectedModel={selectedModel ?? null}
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
            {createState.status === 'editing' && createState.error !== undefined && (
              <p role="alert" className="text-sm text-destructive">
                {t('workbench.runtime_profile_save_failed', { error: createState.error })}
              </p>
            )}
            {failures}
            <div className="flex justify-end gap-2">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="runtime-profile-cancel"
                disabled={saving}
                onClick={cancelCreate}
                className="h-8 rounded-lg px-3 text-xs text-text-secondary hover:bg-muted disabled:opacity-50"
              >
                {t('common.cancel')}
              </ControlButton>
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid="runtime-profile-save"
                disabled={!canSave}
                onClick={() => void create()}
              >
                {saving ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                {saving ? t('workbench.saving') : t('common.save')}
              </ControlButton>
            </div>
          </div>
        </CloudTodoModal>
      ) : null}
    </SettingsPage>
  )
}
