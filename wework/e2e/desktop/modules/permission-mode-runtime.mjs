import { DEFAULT_MODEL_ID, DEFAULT_STEP_TIMEOUT_MS, assert, join, resultDir } from './shared.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { findRuntimeWorkTask } from './runtime-task-evidence.mjs'

export function localPermissionModeRuntime(control) {
  const invoke = async (method, params) =>
    JSON.parse(
      await control.command(method, 'body', {
        value: params === undefined ? undefined : JSON.stringify(params),
      })
    )
  return {
    rpc: (method, params, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) =>
      requestExecutor(control, method, params, timeoutMs),
    restartWhenIdle: () => invoke('restartLocalCodexAppServerIfIdle'),
    async readTask(taskId) {
      return findRuntimeWorkTask(await invoke('getLocalRuntimeWork'), taskId)
    },
    transcript: taskId => invoke('getLocalRuntimeTranscript', { taskId }),
    answer: params => invoke('answerRuntimeUserInputDirectly', params),
    ensureCatalogReady: timeoutMs =>
      control.command('ensureLocalModelCatalogReady', 'body', { timeoutMs }),
    logPath: join(resultDir, 'executor.log'),
  }
}

export function remotePermissionModeRuntime(rpc, requestAck) {
  return {
    rpc,
    restartWhenIdle: () => rpc('runtime.codex.app_server.restart', { ifIdle: true }),
    async readTask(taskId) {
      return (await rpc('runtime.tasks.get', { taskId })).task
    },
    transcript: taskId => rpc('runtime.tasks.transcript', { taskId }),
    async answer(params) {
      const ack = await requestAck('runtime.tasks.send', params)
      return ack.ok ? ack.result : { success: false, code: ack.error?.code }
    },
    async ensureCatalogReady() {
      const { data } = await rpc('runtime.codex.models.list', {
        includeHidden: true,
      })
      assert.ok(
        data?.some(model => model.id === DEFAULT_MODEL_ID),
        'The cloud Codex catalog does not contain the fixture model'
      )
    },
    logPath: join(resultDir, 'cloud-executor-runtime.log'),
  }
}
