import { expect, test } from 'vitest'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { runtimeReplyPredictionSource, replyPredictionKey } from './replyPredictionService'

test('busy updates reuse prediction state until the turn settles with the latest model', () => {
  const store = new RuntimeTaskLifecycleStore('prediction-turn')
  const address = { deviceId: 'device', taskId: 'task', workspacePath: '/repo' }
  store.turnStarted(address, 'turn')
  const lifecycle = store.getTask(address)!
  const started = runtimeReplyPredictionSource(address, lifecycle)!
  expect(started.busy).toBe(true)
  const task = {
    taskId: address.taskId,
    workspacePath: address.workspacePath,
    title: 'Turn',
    runtime: 'codex' as const,
    modelSelection: { modelName: 'updated', modelType: 'runtime' as const },
  }
  const active = { ...lifecycle, task }
  expect(runtimeReplyPredictionSource(address, active, started)).toBe(started)
  expect(
    runtimeReplyPredictionSource({ ...address, workspacePath: '/other' }, active, started)?.scope
  ).not.toBe(started.scope)
  store.turnSettled(address, 'turn', 'succeeded')
  expect(runtimeReplyPredictionSource(address, store.getTask(address), started)?.busy).toBe(true)
  store.executorSettled(address)
  const settled = runtimeReplyPredictionSource(
    address,
    { ...store.getTask(address)!, task },
    started
  )!
  expect(settled.busy).toBe(false)
  expect(settled.modelSelection).toEqual(task.modelSelection)
  expect(replyPredictionKey(settled)).not.toBe(replyPredictionKey(started))
})
