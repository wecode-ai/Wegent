import * as automationModule from '../../../dsh/ui-automations/src/route'
import { installDshUiTestContributions } from '@/test/setup.dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, test, vi } from 'vitest'
import { runnerModelKey, type RunnerModel } from '@wegent/collaboration'
import {
  newStandInPrimaryRole,
  newStandInRole,
  type PersonalStandInSettings,
} from '@/api/personalStandIn'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { AuthContext, type AuthContextValue } from '@/features/auth/useAuth'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { PersonalAssistantDefinitionSaveError } from './personalAssistantDeviceSettings'
import { personalStandInFixture } from './personalStandInSettings.testFixtures'
import { standInOverviewFixture } from './StandInOverviewPage.testFixtures'
import { StandInCreateTeam } from './StandInCreateTeam'
import { StandInPrimaryProfile } from './StandInPrimaryProfile'
import { StandInReviewAdoption } from './StandInReviewAdoption'
import { StandInSettingsPage } from './StandInSettingsPage'
import type { StandInSettingsHandle } from './StandInSettingsPage'

function openPrimaryProfile(
  selfLearningEnabled?: boolean,
  cloudDefinitionRevision?: string,
  teamRef?: string,
  routineRoleEnabled = false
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
    services.standInApi.catalog = async () => ({ models: [model] })
  }
  settings.primary = {
    enabled: true,
    selfLearningEnabled,
    ...(teamRef ? { teamRef } : {}),
    prompt: 'Ask for evidence',
    preferences: 'Private context',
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
    baseline: 'Original duties',
    candidate: 'Improved duties',
    receiptKey,
    linked: false,
    save,
  }
  const { rerender } = render(
    <StandInReviewAdoption {...props} version={1} current="Original duties" />
  )

  fireEvent.click(screen.getByTestId('stand-in-review-confirm'))
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已应用'))

  rerender(<StandInReviewAdoption {...props} version={2} current="Improved duties" />)
  expect(screen.getByRole('status')).toHaveTextContent('已应用')

  rerender(<StandInReviewAdoption {...props} version={3} current="Original duties" />)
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

test('choosing a learning model preserves the legacy instructions and review model setting', async () => {
  const { model, save } = openPrimaryProfile()
  const trigger = screen.getByTestId('stand-in-learning-model-select')
  await waitFor(() => expect(trigger).toHaveTextContent('选择模型'))
  expect(screen.queryByTestId('stand-in-learning-model-reset')).not.toBeInTheDocument()
  fireEvent.click(trigger)
  const menu = await screen.findByTestId('model-selector-menu')
  expect(menu).toHaveAttribute('data-panel', 'advanced')
  expect(trigger).toHaveTextContent('选择模型')
  const option = `model-option-${runnerModelKey(model)}`
  if (!screen.queryByTestId(option)) {
    fireEvent.click(await screen.findByTestId('model-group-codex-provider:fixture'))
  }
  fireEvent.click(await screen.findByTestId(option))
  fireEvent.click(trigger)
  expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
  expect(screen.getByTestId('stand-in-learning-model-reset')).toBeVisible()
  fireEvent.click(screen.getByTestId('stand-in-learning-model-reset'))
  expect(screen.queryByTestId('stand-in-learning-model-reset')).not.toBeInTheDocument()
  expect(trigger).toHaveTextContent('选择模型')

  fireEvent.click(trigger)
  expect(await screen.findByTestId('model-selector-menu')).toHaveAttribute('data-panel', 'advanced')
  fireEvent.click(await screen.findByTestId(option))
  const primary = save()
  expect(primary?.selfLearningModel?.model?.model_id).toBe(model.model_id)
  expect(primary?.model).toBeUndefined()
  expect(primary?.reviewModel).toBeUndefined()
  expect(primary?.prompt).toBe('Ask for evidence')
  expect(primary?.preferences).toBe('Private context')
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
