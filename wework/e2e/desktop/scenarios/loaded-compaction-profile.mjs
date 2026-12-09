import assert from 'node:assert/strict'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'

const PATH = '/loaded-compaction-native/v1'
export const loadedCompactionModelUrl = base => base + PATH
const SUMMARY = 'WEWORK_LOADED_NATIVE_COMPACTION_SUMMARY'

/** Switch a loaded API-backed thread to a native provider before compacting it. */
export function createLoadedCompactionProfileVerification({
  modelResponseTimeoutMs,
  workspacePath,
}) {
  let compactionRequest

  return {
    prepareApp({ appEnvironment, control }) {
      // Ollama uses the native provider path without requiring a real account.
      // Only its model endpoint is simulated; Electron, executor and Codex remain real.
      appEnvironment.CODEX_OSS_BASE_URL = loadedCompactionModelUrl(control.url)
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || url.pathname !== `${PATH}/responses`) return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const kind = codexRequestKind(body)
      assert.ok(['prewarm', 'compaction'].includes(kind), `Unexpected native request: ${kind}`)
      if (kind === 'compaction') compactionRequest = body
      const id = `loaded-native-compaction-${Date.now()}`
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        createSse([
          responseCreated(id),
          assistantMessage(kind === 'compaction' ? SUMMARY : ''),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(
      control,
      request = (method, params) => requestExecutor(control, method, params, modelResponseTimeoutMs)
    ) {
      const snapshot = await waitForWorkbenchDebugState(
        control,
        state => Boolean(state.pane?.currentRuntimeTask?.threadId) && !state.pane?.status?.isBusy,
        'The source thread must settle before changing its inference profile'
      )
      const { taskId, threadId } = snapshot.pane.currentRuntimeTask
      const result = await request('runtime.tasks.compact', {
        taskId,
        workspacePath,
        modelConfig: {
          model: 'gpt-6.1-sol',
          model_id: 'gpt-6.1-sol',
          codex_model_provider: 'ollama',
          runtime_config: { codex: { use_user_config: true } },
        },
      })
      assert.equal(result.success, true, JSON.stringify(result))
      assert.ok(result.compactionItemId, 'Native compaction did not produce a history item')
      assert.ok(compactionRequest, 'Compaction retained the previous proxy provider')
      assert.equal(compactionRequest.client_metadata.thread_id, threadId)
      assert.equal(compactionRequest.model, 'gpt-6.1-sol')
    },
  }
}
