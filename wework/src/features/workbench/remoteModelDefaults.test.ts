import { expect, it, vi } from 'vitest'
import type { UnifiedModel, User } from '@/types/api'
import { createRecentRuntimeModelSource, remoteDefaultModel } from './remoteModelDefaults'
import { observeRecentRuntimeModels } from './recentRuntimeModelEvents'

const official: UnifiedModel = {
  name: 'codex',
  type: 'runtime',
  config: { weworkModelKind: 'codex-official' },
}
const company: UnifiedModel = {
  name: 'company',
  type: 'public',
  resourceUserId: 0,
  config: { ui: { defaultModel: true } },
}
const personal: UnifiedModel = { name: 'personal', type: 'user', resourceUserId: 2 }
const reference = {
  modelName: personal.name,
  modelType: personal.type,
  options: { weworkCloudModelResourceUserId: '2' },
}

it('uses the recent exact model only while the target catalog can use it', () => {
  expect(remoteDefaultModel([official, company, personal], reference)).toBe(personal)
  for (const model of [
    { ...personal, resourceUserId: 1 },
    { ...personal, compatibilityDisabled: true },
  ]) {
    expect(remoteDefaultModel([official, model, company], reference)).toBe(company)
  }
  expect(
    remoteDefaultModel([official, company], { modelName: official.name, modelType: official.type })
  ).toBe(company)
  expect(remoteDefaultModel([official, personal], null)).toBeNull()
})

it('requires a device-specific catalogue before preferring a native model', () => {
  const native: UnifiedModel = {
    name: 'shared-name',
    type: 'runtime',
    config: { weworkModelKind: 'codex-provider', codexProviderId: 'provider-a' },
  }
  const recent = {
    modelName: native.name,
    modelType: native.type,
    options: { codexProviderId: 'provider-a' },
  }
  const otherDeviceModel: UnifiedModel = {
    ...native,
    config: { ...native.config, codexProviderId: 'provider-b' },
  }
  expect(remoteDefaultModel([native, company], recent, [native])).toBe(native)
  expect(remoteDefaultModel([company], recent, [native])).toBe(native)
  expect(remoteDefaultModel([native, company], recent, [otherDeviceModel])).toBe(company)
  expect(remoteDefaultModel([native, company], recent)).toBe(company)
})

it('writes only after an interactive turn produces output, and never records official Codex', async () => {
  const user: User = { id: 2, user_name: 'qa', email: '' }
  const write = vi.fn(async () => user)
  const source = createRecentRuntimeModelSource(null, {
    getCurrentUser: async () => user,
    updateCurrentUser: write,
  })
  const stream = observeRecentRuntimeModels(
    {
      modelApi: { listModels: async () => ({ data: [official, company, personal] }) },
      recentRuntimeModel: source,
    },
    () => true
  )
  const turn = { deviceId: 'remote', taskId: 'task', subtaskId: 'turn' }
  const task = { workspacePath: '/work', taskId: 'task', title: 'Task', runtime: 'codex' as const }
  source.trackInteractiveMessage('user-message')
  stream.onChatStart?.({
    ...turn,
    clientUserMessageId: 'user-message',
    task: { ...task, modelSelection: reference },
  })
  expect(source.getSnapshot()).toBeNull()
  stream.onBlockCreated?.({ ...turn, block: { id: 'text', type: 'text' } })
  expect(source.getSnapshot()).toBeNull()
  stream.onChatChunk?.({ ...turn, content: 'actual response' })
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  expect(source.getSnapshot()).toMatchObject(reference)
  stream.onChatDone?.({ ...turn, result: { value: 'actual response' } })
  source.record(official, Date.now() + 1)
  const scheduledTurn = { ...turn, subtaskId: 'schedule-turn' }
  stream.onChatStart?.({
    ...scheduledTurn,
    clientUserMessageId: 'schedule-generated-id',
    task: { ...task, modelSelection: { modelName: 'company', modelType: 'public' } },
  })
  stream.onChatChunk?.({ ...scheduledTurn, content: 'scheduled' })
  stream.onChatDone?.({ ...scheduledTurn, result: { value: 'scheduled output' } })
  const emptyTurn = { ...turn, subtaskId: 'empty-turn' }
  source.trackInteractiveMessage('empty-turn')
  stream.onChatStart?.({
    ...emptyTurn,
    clientUserMessageId: 'empty-turn',
    task: { ...task, modelSelection: { modelName: 'company', modelType: 'public' } },
  })
  stream.onChatDone?.({ ...emptyTurn, result: {} })
  await Promise.resolve()
  expect(source.getSnapshot()).toMatchObject(reference)
  expect(write).toHaveBeenCalledTimes(1)
})
