import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { requestFixtureExecutor } from '../modules/fixture-executor-stdio.mjs'
import { createRemoteIssueDispatch } from '../modules/remote-issue-dispatch.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import { selectAgentEnvironment, setAgentRuntimeExpanded } from '../modules/workspace-flows.mjs'
import {
  ACP_PROBE_SETTLE_MS,
  OPEN_CODE_MODEL,
  OPEN_CODE_MODEL_LABEL,
  OPEN_CODE_MODEL_PATH,
  OPEN_CODE_PROVIDER_LABEL,
  prepareOpenCodeModel,
  writeOpenCodeText,
} from './acp-conversation.scenario.mjs'

async function selectOpenCodeModel(control, environmentId, timeoutMs, providerId) {
  const dialog = 'wework-agent-resource-creator'
  const model = '[data-testid="wework-agent-model"]'
  await setAgentRuntimeExpanded(control, dialog, true, timeoutMs)
  assert.equal(
    await control.command('getValue', '[data-testid="wework-agent-runtime"]'),
    'ACP',
    'The definition must preserve the OpenCode runtime'
  )
  await selectAgentEnvironment(
    control,
    'wework-agent-environment',
    String(environmentId),
    timeoutMs
  )
  const identity = JSON.stringify(['acp', providerId, OPEN_CODE_MODEL])
  await control.command('scrollIntoView', model, { visible: true, timeoutMs })
  await control.command('setExpanded', model, { value: 'true', timeoutMs, visible: true })
  await control.command(
    'waitFor',
    `[data-testid="wework-agent-model-menu"] [role="option"][data-value='${identity}']`,
    { timeoutMs }
  )
  await control.command('select', model, { value: identity, timeoutMs })
  await setAgentRuntimeExpanded(control, dialog, false, timeoutMs)
  await control.command('waitFor', `[data-testid="${dialog}-runtime-summary"]`, {
    text: OPEN_CODE_MODEL_LABEL,
    timeoutMs,
  })
}

export async function createRemoteOpenCodeIssue({ executable, captureScreenshot, resultDir }) {
  await access(executable, constants.X_OK)
  let issue
  let executorBinary
  return {
    setExecutorBinary(binary) {
      executorBinary = binary
    },

    async prepareRemoteEnvironment({ modelServerUrl, dockerEnvironment }) {
      assert.ok(executorBinary, 'The fixture Executor binary must be resolved before setup')
      const home = dockerEnvironment.WEGENT_EXECUTOR_HOME
      await prepareOpenCodeModel(
        { appEnvironment: dockerEnvironment, control: { url: modelServerUrl } },
        home
      )
      // Keep the packaged Codex-free environment eligible for its launch validation.
      if (process.env.WEWORK_E2E_WITHOUT_CODEX !== '1') {
        dockerEnvironment.CODEX_BINARY_PATH = join(home, 'codex-not-installed')
      }
      dockerEnvironment.WEGENT_INHERIT_PROCESS_ENVIRONMENT = '1'
      const provider = await requestFixtureExecutor({
        binary: executorBinary,
        configPath: join(home, 'provider-setup-device.json'),
        env: {
          ...dockerEnvironment,
          DEVICE_TYPE: 'app',
          WEGENT_APP_IPC_DEVICE_ID: 'wework-e2e-opencode-provider-setup',
          WEGENT_BACKEND_URL: '',
          WEGENT_SOCKET_URL: '',
          WEGENT_AUTH_TOKEN: '',
          WEGENT_EXECUTOR_LOG_FILE: 'remote-opencode-provider-runtime.log',
        },
        logPath: join(resultDir, 'remote-opencode-provider-setup.log'),
        method: 'runtime.runner.acp_provider.save',
        params: { kind: 'acp', label: OPEN_CODE_PROVIDER_LABEL, executable, args: ['acp'] },
        timeoutMs: ACP_PROBE_SETTLE_MS,
      })
      assert.equal(provider.available, true, 'The fixture must discover OpenCode over ACP')
      assert.ok(provider.id)
      issue = createRemoteIssueDispatch({
        label: 'OpenCode',
        runtime: 'acp',
        providerId: provider.id,
        model: OPEN_CODE_MODEL,
        selectModel: (control, environmentId, timeoutMs) =>
          selectOpenCodeModel(control, environmentId, timeoutMs, provider.id),
        marker: 'WEWORK_OPENCODE_REMOTE_ISSUE',
        completion: 'OpenCode completed the remote Issue verification.',
        checkpoint: 'opencode-remote-issue',
        writeText: writeOpenCodeText,
        captureScreenshot,
      })
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || url.pathname !== OPEN_CODE_MODEL_PATH) return false
      const body = await readRequestBody(request)
      assert.equal(body.model, 'e2e', 'OpenCode must call the selected native model')
      assert.equal(body.stream, true, 'The OpenCode fixture expects a streamed completion')
      // OpenCode generates a native session title separately from the Issue turn.
      const titleRequest = body.messages.some(
        message =>
          message.role === 'system' &&
          JSON.stringify(message.content).includes('You are a title generator.')
      )
      if (titleRequest) {
        console.log('[desktop-e2e] OpenCode generated a native session title')
        writeOpenCodeText(response, 'title', 'Remote OpenCode Issue')
      } else if (!issue?.handleModel(body, response)) {
        writeOpenCodeText(response, 'auxiliary', '')
      }
      return true
    },

    async verify(control, cloud, uiTimeoutMs) {
      assert.ok(issue, 'The remote OpenCode provider was not provisioned')
      await issue.verify(control, cloud, uiTimeoutMs)
    },
  }
}
