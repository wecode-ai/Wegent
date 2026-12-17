import * as automationModule from '../../../dsh/ui-automations/src/route'
import { installDshUiTestContributions } from '@/test/setup.dom'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, test, vi } from 'vitest'
import { runnerModelIdentity, runnerModelKey, type RunnerModel } from '@wegent/collaboration'
import {
  newStandInPrimaryRole,
  newStandInRole,
  type PersonalStandInSettings,
} from '@/api/personalStandIn'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { AuthContext, type AuthContextValue } from '@/features/auth/useAuth'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { PersonalAssistantDefinitionSaveError } from './personalAssistantDeviceSettings'
import { personalStandInFixture } from './personalStandInSettings.testFixtures'
import { standInOverviewFixture } from './StandInOverviewPage.testFixtures'
import { StandInCreateTeam } from './StandInCreateTeam'
import { StandInPrimaryProfile } from './StandInPrimaryProfile'
import { StandInReviewAdoption } from './StandInReviewAdoption'
import { StandInGhostRevisionPanel } from './StandInGhostRevisionPanel'

import { useStandInModels } from './useStandInModels'
import { modelSelectionKey } from '@wegent/collaboration/controls/model-ui'
import { StandInSettingsPage } from './StandInSettingsPage'
import type { StandInSettingsHandle } from './StandInSettingsPage'

test.each(['claude_code', 'acp'] as const)(
  'loads the saved %s model without reading the Codex catalog until the picker opens',
  async runtime => {
    const { services } = standInOverviewFixture().props
    const provider = runtime === 'acp' ? 'example-instance' : 'anthropic'
    const model: RunnerModel = {
      runtime,
      provider,
      model_id: 'native-model',
      local_model_id: 'native-model',
      label: 'Native model',
      account_label: 'Example',
      is_default: true,
      ...(runtime === 'acp'
        ? {
            provider_model_aliases: ['legacy-model'],
            model_family: {
              id: 'example',
              label: 'Example Model',
              effort: { id: 'low', label: 'Low', order: 0 },
            },
          }
        : {}),
    }
    const nativeModels = model.model_family
      ? [
          model,
          {
            ...model,
            model_id: 'native-model-high',
            is_default: false,
            provider_model_aliases: undefined,
            model_family: {
              ...model.model_family,
              effort: { id: 'high', label: 'High', order: 1 },
            },
          },
        ]
      : [model]
    const catalog = vi.fn(async () => ({ models: nativeModels, runtimes: [runtime] }))
    const listModels = vi.fn(async () => ({ data: [] }))
    services.standInApi!.catalog = catalog
    services.modelApi.listModels = listModels
    const saved = runtime === 'acp' ? { ...model, model_id: 'legacy-model' } : model
    const draft = {
      enabled: true,
      prompt: '',
      version: 1,
      executionDeviceId: 'device',
      model: saved,
    }
    const { result } = renderHook(() => useStandInModels(services, draft))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.selectedModel?.displayName).toBe(
      runtime === 'acp' ? 'legacy-model' : 'Native model'
    )
    expect(result.current.resolve(result.current.selectedModel)?.model_id).toBe(saved.model_id)
    expect(result.current.models).toHaveLength(1)
    if (runtime === 'acp') {
      expect(result.current.selectedModel?.config?.providerModelByReasoning).toBeUndefined()
      expect(
        result.current.resolve(result.current.models[0], { reasoning: 'high' })?.model_id
      ).toBe('native-model-high')
    }
    expect(catalog.mock.calls).toEqual([['device', { includeCodex: false }]])
    expect(listModels).toHaveBeenCalledWith({ cloudOnly: true, forceRefresh: false })

    act(() => window.dispatchEvent(new Event(LOCAL_MODEL_SETTINGS_CHANGED_EVENT)))
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(2))
    expect(listModels).toHaveBeenCalledTimes(1)

    act(() => result.current.openPicker())
    await waitFor(() => expect(catalog).toHaveBeenLastCalledWith('device', { includeCodex: true }))
    expect(listModels).toHaveBeenCalledTimes(1)

    act(() => result.current.refresh())
    await waitFor(() => expect(listModels).toHaveBeenCalledTimes(2))
    expect(listModels).toHaveBeenLastCalledWith({ cloudOnly: true, forceRefresh: true })
  }
)

test('retrying a failed cloud read preserves the pending device model and its result', async () => {
  const { services } = standInOverviewFixture().props
  const model: RunnerModel = {
    runtime: 'codex',
    provider: 'openai',
    model_id: 'configured',
    local_model_id: 'configured',
    label: 'Configured',
    account_label: 'Example',
    is_default: true,
  }
  let deliver!: () => void
  const catalog = vi.fn(
    () =>
      new Promise<{ models: RunnerModel[] }>(resolve => {
        deliver = () => resolve({ models: [model] })
      })
  )
  services.standInApi!.catalog = catalog
  services.modelApi.listModels = vi
    .fn(async () => ({ data: [] }))
    .mockRejectedValueOnce(new Error('offline'))
  const draft = { enabled: true, prompt: '', version: 1, executionDeviceId: 'device', model }
  const { result } = renderHook(() => useStandInModels(services, draft))
  await waitFor(() => expect(result.current.errors.cloud).toBeTruthy())
  act(() => result.current.retryCatalog())
  await waitFor(() => expect(result.current.cloudCatalog.models).toEqual([]))
  expect(catalog).toHaveBeenCalledOnce()
  await act(async () => deliver())
  expect(result.current.unavailable).toBe(false)
  expect(result.current.selectedModel?.displayName).toBe('Configured')
})

function openPrimaryProfile(
  selfLearningEnabled?: boolean,
  cloudDefinitionRevision?: string,
  teamRef?: string,
  routineRoleEnabled = false,
  nativeModels?: RunnerModel[]
) {
  const { settings } = personalStandInFixture()
  if (routineRoleEnabled)
    settings.roles[0] = { ...settings.roles[0], enabled: true, name: 'Summary specialist' }
  settings.cloudDefinitionRevision = cloudDefinitionRevision
  const { services } = standInOverviewFixture().props
  const model: RunnerModel = {
    runtime: 'codex',
    provider: 'fixture',
    model_id: 'other-model',
    local_model_id: 'other-model',
    label: 'Other model',
    account_label: 'Fixture',
    is_default: false,
  }
  if (services.standInApi) {
    if (teamRef)
      services.standInApi.personalGet = async () => ({
        ...settings,
        referencedTeamPrompt: 'Current source instructions',
      })
    services.standInApi.catalog = async () => ({ models: nativeModels ?? [model] })
  }
  settings.primary = {
    enabled: true,
    selfLearningEnabled,
    ...(teamRef ? { teamRef } : {}),
    prompt: 'Ask for evidence',
    preferences: 'Private context',
    ...(nativeModels?.[0] ? { model: runnerModelIdentity(nativeModels[0]) } : {}),
  }
  const onSave = vi
    .fn<(value: PersonalStandInSettings) => Promise<void>>()
    .mockResolvedValue(undefined)
  const profile = (value: PersonalStandInSettings) => (
    <AppPreferencesContext.Provider
      value={{
        preferences: { ...defaultAppPreferences, experimentalFeaturesEnabled: true },
        loaded: true,
      }}
    >
      <StandInPrimaryProfile
        settings={value}
        saving={false}
        error={null}
        onSave={onSave}
        onClose={() => {}}
        localDeviceId={settings.executionDeviceId}
        services={services}
        devices={[]}
        projects={[]}
        onSelectDevice={() => {}}
      />
    </AppPreferencesContext.Provider>
  )
  const view = render(profile(settings))
  return {
    model,
    onSave,
    settings,
    refresh: (value: PersonalStandInSettings) => view.rerender(profile(value)),
    save: () => {
      fireEvent.click(screen.getByTestId('stand-in-primary-save'))
      return onSave.mock.calls[0]?.[0].primary
    },
  }
}

async function enterUnfinishedProjectTag(connectionEntry: string) {
  fireEvent.click(screen.getByTestId(connectionEntry))
  fireEvent.click(await screen.findByTestId('stand-in-add-projects-connection'))
  fireEvent.click(screen.getByTestId('stand-in-project-open-scope-projects'))
  fireEvent.click(screen.getByTestId('stand-in-source-tags-toggle'))
  fireEvent.change(screen.getByTestId('stand-in-connection-tags-input'), {
    target: { value: 'x'.repeat(33) },
  })
  expect(await screen.findByTestId('stand-in-project-tags-draft-help')).toBeVisible()
}

test('an ordinary primary draft reconciles a cloud permission change before saving', () => {
  const { settings, refresh, save, onSave } = openPrimaryProfile(false, 'rev-1')
  const elevated = { permissionMode: 'full-access', commandApproval: 'automatic' } as const
  const revoked = { permissionMode: 'read-only' } as const
  refresh({ ...settings, primary: { ...settings.primary!, taskPermissions: elevated } })
  fireEvent.change(screen.getByTestId('stand-in-preferences'), {
    target: { value: 'Edited preferences' },
  })
  refresh({
    ...settings,
    cloudDefinitionRevision: 'rev-2',
    primary: { ...settings.primary!, taskPermissions: revoked },
  })

  expect(save()).toMatchObject({ preferences: 'Edited preferences', taskPermissions: revoked })
  expect(onSave).toHaveBeenCalledWith(
    expect.objectContaining({ cloudDefinitionRevision: 'rev-2' }),
    false
  )
})

test('retrying settings requires discarding the profile draft separately from an unfinished project tag', async () => {
  const { settings, services } = personalStandInFixture()
  settings.primary = {
    enabled: true,
    prompt: '',
    preferences: 'Saved preferences',
    collaboration: {
      ...newStandInPrimaryRole(settings.executionDeviceId).collaboration,
      enabled: true,
      allProjects: true,
    },
  }
  const onReload = vi.fn()
  render(
    <StandInPrimaryProfile
      settings={settings}
      saving={false}
      error="Cloud definition changed"
      onSave={vi.fn()}
      onReload={onReload}
      onClose={vi.fn()}
      localDeviceId={settings.executionDeviceId}
      services={services}
      devices={[]}
      projects={[]}
      onSelectDevice={() => {}}
    />
  )
  fireEvent.change(screen.getByTestId('stand-in-preferences'), {
    target: { value: 'Unsaved preferences' },
  })
  await enterUnfinishedProjectTag('stand-in-primary-connections-open')

  fireEvent.click(screen.getByTestId('stand-in-primary-settings-retry'))
  fireEvent.click(await screen.findByTestId('stand-in-project-tags-discard'))
  expect(onReload).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByTestId('stand-in-primary-keep-editing'))
  expect(onReload).not.toHaveBeenCalled()

  fireEvent.click(screen.getByTestId('stand-in-primary-settings-retry'))
  fireEvent.click(await screen.findByTestId('stand-in-primary-discard'))
  expect(onReload).toHaveBeenCalledOnce()

  fireEvent.change(screen.getByTestId('stand-in-connection-tags-input'), {
    target: { value: 'y'.repeat(33) },
  })
  expect(await screen.findByTestId('stand-in-project-tags-draft-help')).toBeVisible()
  fireEvent.click(screen.getByTestId('stand-in-primary-settings-retry'))
  fireEvent.click(await screen.findByTestId('stand-in-project-tags-discard'))
  expect(onReload).toHaveBeenCalledTimes(2)
  expect(screen.queryByTestId('stand-in-primary-discard')).not.toBeInTheDocument()
})

test('saves the protected cloud model independently of an OpenCode role and can clear it', async () => {
  const role = {
    ...newStandInRole('device', 'opencode'),
    model: { runtime: 'acp', provider: 'acp-opencode', model_id: 'native-opencode' } as const,
    protectedOpenCodeModel: {
      name: 'older-model',
      type: 'public',
      namespace: 'default',
      resource_user_id: 0,
    } as const,
  }
  const model = {
    name: 'cloud-model',
    type: 'group',
    displayName: 'Team model',
    namespace: 'engineering',
    resourceUserId: 31,
    runtime: { family: 'claude.anthropic-messages' },
  } as const
  const { props, personalSave } = standInOverviewFixture([role])
  props.services.modelApi.listModels = vi.fn(async () => ({
    data: [model, { ...model, namespace: 'research' }],
  }))
  props.services.standInApi!.catalog = async () => ({
    models: [{ ...role.model, local_model_id: role.model.model_id }],
    runtimes: ['acp'],
  })
  render(<StandInSettingsPage {...props} initialProfileId={role.id} initialDeviceId="device" />)
  fireEvent.click(await screen.findByTestId('stand-in-advanced-open'))
  const select = await screen.findByTestId('stand-in-protected-opencode-model-select')
  expect(select).toHaveTextContent('older-model')
  fireEvent.click(select)
  const option = await screen.findByTestId(`model-option-${modelSelectionKey(model)}`)
  expect(option).toHaveTextContent('Team model · engineering')
  fireEvent.click(option)
  fireEvent.click(screen.getByTestId('stand-in-save'))
  await waitFor(() => expect(personalSave).toHaveBeenCalledOnce())
  expect(personalSave.mock.calls[0][1].roles[0]).toMatchObject({
    model: role.model,
    protectedOpenCodeModel: {
      name: model.name,
      type: model.type,
      namespace: model.namespace,
      resource_user_id: model.resourceUserId,
    },
  })
  if (!screen.queryByTestId('stand-in-protected-opencode-model-clear')) {
    fireEvent.click(await screen.findByTestId('stand-in-advanced-open'))
  }
  fireEvent.click(await screen.findByTestId('stand-in-protected-opencode-model-clear'))
  fireEvent.click(screen.getByTestId('stand-in-save'))
  await waitFor(() => expect(personalSave).toHaveBeenCalledTimes(2))
  expect(personalSave.mock.calls[1][1].roles[0].protectedOpenCodeModel).toBeUndefined()
})

test('creating an assistant has no instance stop action', async () => {
  const { props } = standInOverviewFixture([newStandInRole('device', 'existing')])
  render(
    <StandInSettingsPage
      {...props}
      initialCreate
      initialDeviceId="device"
      footerLeading={<button>Stop assistant</button>}
    />
  )
  expect(await screen.findByTestId('stand-in-create-team')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Stop assistant' })).toBeNull()
})

test('StandInCreateTeam hides internal teamRef and marks missing referenced teams unavailable', async () => {
  const { props } = standInOverviewFixture([])
  const { rerender } = render(
    <StandInCreateTeam
      api={props.services.standInApi!}
      userId={7}
      deviceId="device"
      teamRef="stand-in-team-eb5c79529a5f9e1654ba470dfb5e3872ce1f44edba"
      disabled={false}
      onSelect={vi.fn()}
    />
  )
  const trigger = await screen.findByTestId('stand-in-create-team')
  expect(trigger).toHaveAttribute('data-value', 'new')
  expect(trigger).not.toHaveTextContent(/stand-in-team-/)

  rerender(
    <StandInCreateTeam
      api={props.services.standInApi!}
      userId={7}
      deviceId="device"
      teamRef="LA-missing-team"
      disabled={false}
      onSelect={vi.fn()}
    />
  )
  await waitFor(() => expect(trigger).toHaveAttribute('data-value', 'LA-missing-team'))
  expect(trigger).not.toHaveTextContent(/LA-missing-team/)
  expect(trigger).toHaveTextContent('已选智能体不可用，请重新选择')
})

test('StandInReviewAdoption clears applied confirmation when adopted duties are reverted', async () => {
  const receiptKey = 'stand-in-review-receipt-test'
  localStorage.removeItem(receiptKey)
  const save = vi.fn(async () => 2)
  const props = {
    name: 'Assistant',
    reload: vi.fn(),
    baseline: 'Original duties',
    candidate: 'Improved duties',
    receiptKey,
    requestLeave: (leave: () => void) => leave(),
    linked: false,
    save,
  }
  const { rerender } = render(
    <StandInReviewAdoption {...props} version={1} current="Original duties" />
  )

  fireEvent.click(screen.getByTestId('stand-in-review-toggle-editor'))
  fireEvent.change(screen.getByTestId('stand-in-review-editor'), {
    target: { value: 'Edited duties' },
  })
  fireEvent.click(screen.getByTestId('stand-in-review-confirm'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已应用'))

  rerender(<StandInReviewAdoption {...props} version={2} current="Edited duties" />)
  expect(await screen.findByTestId('stand-in-review-undo')).toBeVisible()
  rerender(<StandInReviewAdoption {...props} version={2} current="Cloud edit" />)
  expect(await screen.findByText('职责已在整理后发生变化。请按当前职责重新整理。')).toBeVisible()
  expect(screen.queryByTestId('stand-in-review-undo')).toBeNull()
  expect(screen.getByRole('status')).not.toHaveTextContent('已应用')
  rerender(<StandInReviewAdoption {...props} version={2} current="Edited duties" />)
  save.mockRejectedValueOnce(
    new PersonalAssistantDefinitionSaveError(
      { ...personalStandInFixture().settings, version: 3 },
      new Error('Cloud is offline')
    )
  )
  fireEvent.click(await screen.findByTestId('stand-in-review-undo'))
  await waitFor(() => expect(props.reload).toHaveBeenCalledOnce())
  rerender(<StandInReviewAdoption {...props} version={3} current="Cloud edit" />)
  expect(await screen.findByText('职责已在整理后发生变化。请按当前职责重新整理。')).toBeVisible()
  expect(screen.queryByTestId('stand-in-review-undo')).toBeNull()
  rerender(<StandInReviewAdoption {...props} version={3} current="Edited duties" />)
  fireEvent.click(await screen.findByTestId('stand-in-review-undo'))
  await waitFor(() => expect(localStorage.getItem(receiptKey)).toBeNull())
  expect(save).toHaveBeenLastCalledWith('Edited duties', 'Original duties', 3)
  rerender(<StandInReviewAdoption {...props} version={4} current="Original duties" />)
  expect(screen.getByRole('status')).not.toHaveTextContent('已应用')
  expect(screen.getByTestId('stand-in-review-confirm')).toBeVisible()
  localStorage.removeItem(receiptKey)
})

test('closing role settings confirms unsaved role changes after discarding an unfinished project tag', async () => {
  const role = newStandInRole('device', 'default')
  const { props } = standInOverviewFixture([
    {
      ...role,
      name: 'Saved role',
      enabled: true,
      collaboration: { ...role.collaboration, enabled: true },
    },
  ])
  const onCancel = vi.fn()
  render(
    <StandInSettingsPage
      {...props}
      initialProfileId={role.id}
      initialDeviceId={role.executionDeviceId}
      footerLeading={<button>Stop assistant</button>}
      onCancel={onCancel}
    />
  )
  fireEvent.change(await screen.findByTestId('stand-in-role-name'), {
    target: { value: 'Unsaved role' },
  })
  expect(screen.getByRole('button', { name: 'Stop assistant' })).toBeVisible()
  await enterUnfinishedProjectTag('stand-in-connections-open')

  fireEvent.click(screen.getByTestId('stand-in-close'))
  fireEvent.click(await screen.findByTestId('stand-in-project-tags-discard'))
  expect(onCancel).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByTestId('stand-in-keep-editing'))
  expect(onCancel).not.toHaveBeenCalled()

  fireEvent.click(screen.getByTestId('stand-in-close'))
  fireEvent.click(await screen.findByTestId('stand-in-discard'))
  expect(onCancel).toHaveBeenCalledOnce()
})

test('retrying deletion after a partial save keeps the original assistant as the target', async () => {
  const review = { ...newStandInRole('device', 'review'), name: 'review' }
  const target = { ...newStandInRole('device', 'target'), name: '123' }
  const { props, personalSave } = standInOverviewFixture([review, target])
  personalSave.mockImplementationOnce(async (_user, settings) => {
    throw new PersonalAssistantDefinitionSaveError(
      { ...settings, version: settings.version + 1 },
      new Error('Cloud is offline')
    )
  })
  const onDeleted = vi.fn()
  render(
    <StandInSettingsPage
      {...props}
      initialProfileId={target.id}
      initialDeviceId={target.executionDeviceId}
      onDeleted={onDeleted}
    />
  )

  fireEvent.click(await screen.findByTestId('stand-in-role-delete'))
  fireEvent.click(screen.getByTestId('stand-in-role-delete-confirm'))
  await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('未确认保存'))
  expect(screen.getByRole('alertdialog')).toHaveTextContent('123')
  expect(screen.queryByTestId('stand-in-role-name')).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId('stand-in-role-delete-confirm'))
  await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce())
  expect(await props.services.standInApi!.personalGet(7, 'device')).toMatchObject({
    version: 1,
    roles: [review],
  })
})

test('discarding a referenced Team prompt restores the retained role editor', async () => {
  const role = { ...newStandInRole('device', 'default'), teamRef: 'LA-original' }
  const { props } = standInOverviewFixture([role])
  const api = props.services.standInApi!
  const personalGet = api.personalGet
  api.personalGet = async (...args) => ({
    ...(await personalGet(...args)),
    referencedTeamPrompt: 'Current source instructions',
  })
  const ref = createRef<StandInSettingsHandle>()
  render(
    <StandInSettingsPage {...props} ref={ref} initialProfileId={role.id} initialDeviceId="device" />
  )

  const editor = await screen.findByTestId('stand-in-prompt')
  await waitFor(() => expect(editor).toHaveTextContent('Current source instructions'))
  const user = userEvent.setup()
  await user.click(editor)
  await user.paste('Discarded instructions')
  expect(editor).toHaveTextContent('Discarded instructions')
  const leave = vi.fn()
  act(() => ref.current?.requestLeave(leave))
  expect(leave).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByTestId('stand-in-discard'))

  expect(leave).toHaveBeenCalledOnce()
  await waitFor(() =>
    expect(screen.getByTestId('stand-in-prompt').textContent).toBe('Current source instructions')
  )
  act(() => ref.current?.requestLeave(leave))
  expect(leave).toHaveBeenCalledTimes(2)
})

test('keeps a schedule draft within its device scope and clears its editor after a device change', async () => {
  const { settings, services } = personalStandInFixture()
  settings.primary = { enabled: true, prompt: '', preferences: 'Saved preferences' }
  const ref = createRef<StandInSettingsHandle>()
  const switchDevice = vi.fn()
  const onSave = vi.fn()
  const workbench = {
    state: { user: null, devices: [], projects: [], currentRuntimeTask: null },
    projectChat: { models: [], selectedModel: null, selectedModelOptions: {} },
    services: {
      ...services,
      automationApi: { listAutomations: vi.fn(async () => ({ items: [] })) },
    },
  } as unknown as WorkbenchContextValue
  const auth = { user: null, logout: vi.fn() } as unknown as AuthContextValue
  const profile = (value: PersonalStandInSettings) => (
    <AuthContext.Provider value={auth}>
      <WorkbenchContext.Provider value={workbench}>
        <StandInPrimaryProfile
          ref={ref}
          settings={value}
          saving={false}
          error={null}
          onSave={onSave}
          onClose={vi.fn()}
          initialCalendar
          localDeviceId={settings.executionDeviceId}
          services={services}
          devices={[]}
          projects={[]}
          onSelectDevice={switchDevice}
        />
      </WorkbenchContext.Provider>
    </AuthContext.Provider>
  )
  await installDshUiTestContributions({}, { 'plugins/wework-ui-automations.js': automationModule })
  const view = render(profile(settings))
  fireEvent.click(await screen.findByTestId('create-automation-button'))
  fireEvent.change(await screen.findByTestId('automation-name-input'), {
    target: { value: 'Unsaved schedule' },
  })
  expect(screen.queryByTestId('stand-in-primary-save')).not.toBeInTheDocument()

  view.rerender(profile({ ...settings, version: 2 }))
  expect(screen.getByTestId('automation-name-input')).toHaveValue('Unsaved schedule')
  act(() => ref.current?.requestLeave(() => switchDevice('new-device')))
  fireEvent.click(await screen.findByTestId('automation-keep-editing'))
  expect(switchDevice).not.toHaveBeenCalled()
  expect(screen.getByTestId('automation-name-input')).toHaveValue('Unsaved schedule')

  act(() => ref.current?.requestLeave(() => switchDevice('new-device')))
  fireEvent.click(await screen.findByTestId('automation-discard'))
  expect(switchDevice).toHaveBeenCalledExactlyOnceWith('new-device')
  fireEvent.click(await screen.findByTestId('create-automation-button'))
  expect(await screen.findByTestId('automation-name-input')).toBeVisible()

  view.rerender(profile({ ...settings, version: 3, executionDeviceId: 'new-device' }))
  expect(screen.queryByTestId('automation-name-input')).not.toBeInTheDocument()
  expect(await screen.findByTestId('create-automation-button')).toBeVisible()
  expect(screen.getByTestId('stand-in-primary-save')).toBeDisabled()
  fireEvent.click(screen.getByTestId('stand-in-connections-back'))
  fireEvent.click(screen.getByTestId('stand-in-primary-back-to-settings'))
  fireEvent.change(screen.getByTestId('stand-in-preferences'), {
    target: { value: 'New device preferences' },
  })
  expect(screen.getByTestId('stand-in-primary-save')).toBeEnabled()
  expect(onSave).not.toHaveBeenCalled()
})

test('a model change keeps the unified instructions for a profile without learning', async () => {
  const { model, save } = openPrimaryProfile()
  expect(screen.getByTestId('stand-in-preferences')).toHaveValue(
    'Ask for evidence\n\nPrivate context'
  )
  const environment = screen.getByTestId('stand-in-primary-execution-toggle')
  expect(screen.queryByTestId('model-selector-button')).not.toBeInTheDocument()
  fireEvent.click(environment)
  expect(screen.getByTestId('stand-in-path-advanced')).toHaveAttribute('aria-current', 'page')
  expect(screen.queryByTestId('stand-in-preferences')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('model-selector-button'))
  const modelOption = `model-option-${runnerModelKey(model)}`
  if (!screen.queryByTestId(modelOption)) {
    fireEvent.click(await screen.findByTestId('model-group-codex-provider:fixture'))
  }
  fireEvent.click(await screen.findByTestId(modelOption))
  fireEvent.click(screen.getByTestId('stand-in-primary-back-to-settings'))
  expect(screen.getByTestId('stand-in-preferences')).toBeInTheDocument()
  expect(save()).toMatchObject({
    prompt: '',
    preferences: 'Ask for evidence\n\nPrivate context',
    model: { model_id: model.model_id },
  })
})

test('saves a background review model independently from the assistant model', async () => {
  const { model, save } = openPrimaryProfile()
  fireEvent.click(screen.getByTestId('stand-in-primary-execution-toggle'))
  fireEvent.click(screen.getByTestId('stand-in-review-model-select'))
  const modelOption = `model-option-${runnerModelKey(model)}`
  if (!screen.queryByTestId(modelOption)) {
    fireEvent.click(await screen.findByTestId('model-group-codex-provider:fixture'))
  }
  fireEvent.click(await screen.findByTestId(modelOption))
  const primary = save()
  expect(primary?.reviewModel?.model?.model_id).toBe(model.model_id)
  expect(primary?.model).toBeUndefined()
})

test.each(['review', 'learning'] as const)(
  'the %s picker excludes native models the Executor cannot save for background work',
  async kind => {
    const nativeModels = (['claude_code', 'acp', 'codex'] as const).map(runtime => ({
      runtime,
      provider: 'fixture',
      model_id: `fixture-${runtime}`,
      local_model_id: `fixture-${runtime}`,
      label: `Fixture ${runtime}`,
      account_label: 'Fixture',
      is_default: false,
    }))
    openPrimaryProfile(undefined, undefined, undefined, false, nativeModels)
    if (kind === 'review') fireEvent.click(screen.getByTestId('stand-in-primary-execution-toggle'))
    fireEvent.click(screen.getByTestId(`stand-in-${kind}-model-select`))
    if (!screen.queryByTestId(`model-option-${runnerModelKey(nativeModels[2])}`)) {
      fireEvent.click(await screen.findByTestId('model-group-codex-provider:fixture'))
    }
    expect(
      await screen.findByTestId(`model-option-${runnerModelKey(nativeModels[2])}`)
    ).toBeVisible()
    const menu = within(screen.getByTestId('model-selector-menu'))
    expect(menu.queryByText('Fixture claude_code')).not.toBeInTheDocument()
    expect(menu.queryByText('Fixture acp')).not.toBeInTheDocument()
  }
)

test('choosing a learning model preserves the legacy instructions and review model setting', async () => {
  const { model, save } = openPrimaryProfile()
  fireEvent.click(screen.getByTestId('stand-in-learning-model-select'))
  const option = `model-option-${runnerModelKey(model)}`
  if (!screen.queryByTestId(option)) {
    fireEvent.click(await screen.findByTestId('model-group-codex-provider:fixture'))
  }
  fireEvent.click(await screen.findByTestId(option))
  const primary = save()
  expect(primary?.selfLearningModel?.model?.model_id).toBe(model.model_id)
  expect(primary?.model).toBeUndefined()
  expect(primary?.reviewModel).toBeUndefined()
  expect(primary?.prompt).toBe('Ask for evidence')
  expect(primary?.preferences).toBe('Private context')
})

test('the shared reasoning slider saves the exact assistant provider model', async () => {
  const models = ['low', 'high'].map(
    (effort, order): RunnerModel => ({
      runtime: 'acp',
      provider: 'antigravity',
      model_id: 'hydrogen-' + effort,
      local_model_id: 'hydrogen-' + effort,
      label: 'Hydrogen ' + effort,
      account_label: 'Antigravity',
      is_default: order === 0,
      model_family: {
        id: 'hydrogen',
        label: 'Hydrogen',
        effort: { id: effort, label: effort, order },
      },
    })
  )
  const { save, onSave } = openPrimaryProfile(undefined, undefined, undefined, false, models)
  fireEvent.click(screen.getByTestId('stand-in-primary-execution-toggle'))
  await waitFor(() =>
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Hydrogen')
  )
  fireEvent.click(screen.getByTestId('model-selector-button'))
  fireEvent.click(await screen.findByTestId('model-control-reasoning-high'))
  expect(onSave).not.toHaveBeenCalled()
  expect(save()).toMatchObject({
    model: { runtime: 'acp', provider: 'antigravity', model_id: 'hydrogen-high' },
    modelOptions: { reasoning: 'high' },
  })
  expect(onSave).toHaveBeenCalledTimes(1)
})

test('keeps the default tool reviewer when granting full access', async () => {
  const user = userEvent.setup()
  const { save } = openPrimaryProfile()
  await user.click(screen.getByTestId('stand-in-primary-execution-toggle'))
  const trigger = screen.getByTestId('permission-mode-menu-button')
  expect(trigger).toHaveTextContent('只读')

  await user.click(trigger)
  await user.click(screen.getByTestId('permission-mode-full-access'))
  await user.click(screen.getByTestId('full-access-confirm-submit'))
  expect(screen.getByTestId('stand-in-manual-tool-review')).not.toBeChecked()
  expect(save()).toMatchObject({
    taskPermissions: { permissionMode: 'full-access' },
  })
})

test('turning on learning alone preserves the existing Ghost and private preferences', () => {
  const { save } = openPrimaryProfile()
  fireEvent.click(screen.getByTestId('stand-in-self-learning-toggle'))
  expect(save()).toMatchObject({
    selfLearningEnabled: true,
    prompt: 'Ask for evidence',
    preferences: 'Private context',
  })
})

test('editing private preferences preserves the independently learned Ghost, including after learning is disabled', () => {
  const { save } = openPrimaryProfile(false)
  expect(screen.getByTestId('stand-in-primary-ghost-prompt')).toHaveValue('Ask for evidence')
  const preferences = screen.getByTestId('stand-in-preferences')
  expect(preferences).toHaveValue('Private context')
  fireEvent.change(preferences, { target: { value: 'Edited private context' } })
  expect(save()).toMatchObject({
    prompt: 'Ask for evidence',
    preferences: 'Edited private context',
  })
})

test('a migrated default assistant keeps its shared instructions when private preferences change', () => {
  const { save } = openPrimaryProfile(undefined, 'cloud-revision')
  expect(screen.getByTestId('stand-in-primary-ghost-prompt')).toHaveValue('Ask for evidence')
  fireEvent.change(screen.getByTestId('stand-in-preferences'), {
    target: { value: 'Edited private context' },
  })
  expect(save()).toMatchObject({
    prompt: 'Ask for evidence',
    preferences: 'Edited private context',
  })
})

test('saving edits to a referenced Team requires explicit copy confirmation', async () => {
  const { save, onSave } = openPrimaryProfile(undefined, undefined, 'LA-original')
  const editor = await screen.findByDisplayValue('Current source instructions')
  fireEvent.change(editor, {
    target: { value: 'New instructions' },
  })
  save()
  fireEvent.click(screen.getByTestId('stand-in-copy-team-cancel'))
  expect(onSave).not.toHaveBeenCalled()
  save()
  fireEvent.click(screen.getByTestId('stand-in-copy-team-confirm'))
  expect(onSave).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      primary: expect.objectContaining({ teamRef: 'LA-original', prompt: 'New instructions' }),
    }),
    false,
    true
  )
})

test('saving a connection scope notifies parent and warns when other role edits remain unsaved', async () => {
  const role = newStandInRole('device', 'default')
  const { props } = standInOverviewFixture([
    {
      ...role,
      name: 'Saved role',
      enabled: true,
      collaboration: { ...role.collaboration, enabled: true },
    },
  ])
  const onScopeSaved = vi.fn()
  render(
    <StandInSettingsPage
      {...props}
      initialProfileId={role.id}
      initialDeviceId={role.executionDeviceId}
      onScopeSaved={onScopeSaved}
    />
  )
  fireEvent.change(await screen.findByTestId('stand-in-role-name'), {
    target: { value: 'Unsaved renamed role' },
  })
  fireEvent.click(screen.getByTestId('stand-in-connections-open'))
  fireEvent.click(await screen.findByTestId('stand-in-add-projects-connection'))
  fireEvent.click(await screen.findByTestId('stand-in-project-add-scope'))
  fireEvent.click(await screen.findByTestId('stand-in-all-projects'))
  fireEvent.click(screen.getByTestId('stand-in-save'))

  await waitFor(() => expect(onScopeSaved).toHaveBeenCalledTimes(1))
  expect(screen.getByTestId('stand-in-saved')).toHaveTextContent('接收范围已保存，其他修改仍需保存')
})

test.each(['insufficient', 'busy', 'already_evaluated'] as const)(
  'uses the history review only for insufficient learning examples (%s)',
  async status => {
    const { services } = standInOverviewFixture().props
    const api = services.standInApi!
    api.learningReport = vi.fn(async () => ({ latest: null, revision: null, iterations: 0 }))
    api.runLearning = vi.fn(async () => ({ status }))
    const onReviewHistory = vi.fn(async () => {})
    render(
      <StandInGhostRevisionPanel
        api={api}
        userId={7}
        deviceId="device"
        roleId="default"
        identityName="Assistant"
        conversationTaskId="assistant-conversation"
        currentPrompt="Review releases"
        version={0}
        onReviewHistory={onReviewHistory}
        onUndo={() => {}}
        onApply={async () => 1}
        onOpenConversation={() => {}}
        requestLeave={leave => leave()}
      />
    )

    fireEvent.click(await screen.findByTestId('stand-in-learning-run-now'))
    if (status === 'insufficient') {
      await waitFor(() => expect(onReviewHistory).toHaveBeenCalledWith('Review releases'))
    } else {
      expect(await screen.findByTestId('stand-in-learning-run-notice')).toBeInTheDocument()
      expect(onReviewHistory).not.toHaveBeenCalled()
    }
  }
)
