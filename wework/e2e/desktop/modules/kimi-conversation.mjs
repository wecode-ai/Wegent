import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACP_PROBE_SETTLE_MS,
  writeOpenCodeText as writeChatCompletion,
} from '../scenarios/acp-conversation.scenario.mjs'
import { providerPicker, send } from './acp-provider-tasks.mjs'
import { TASK_PICKER } from './composer-picker.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { modelMessageText, readRequestBody } from './response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reopenRuntimeConversation,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const PROVIDER = 'acp-kimi-code'
export const KIMI_INITIAL = 'Suggest a name for the new workspace.'
export const KIMI_REPLY = 'I suggest Blue Harbor.'
const FOLLOW_UP = 'Which name did you suggest earlier?'
const CONTINUATION = 'I suggested Blue Harbor for the workspace.'
const PICKER = providerPicker(PROVIDER)
const ASSISTANT = testId('message-assistant')

// Both the native CLI and ACP read the same catalog in their own isolated homes.
export async function prepareKimiModel(control, directory) {
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'config.toml'),
    `default_model = "kimi-e2e"

[providers.local]
type = "openai"
base_url = "${control.url}/kimi-conversation/v1"
api_key = "wework-kimi-e2e"

[models.kimi-e2e]
provider = "local"
model = "e2e"
max_context_size = 65536
`,
    { flag: 'wx' }
  )
}

export function assertKimiHistory(messages) {
  const previous = messages.findLast(message => message.role === 'assistant')
  assert.equal(modelMessageText(previous), KIMI_REPLY, 'Kimi lost the first reply after reopening')
  assert.ok(
    messages.some(
      message => message.role === 'user' && modelMessageText(message).includes(KIMI_INITIAL)
    ),
    'Kimi lost the first prompt after reopening'
  )
}

export async function handleKimiModel(request, response, url) {
  if (request.method !== 'POST' || url.pathname !== '/kimi-conversation/v1/chat/completions')
    return false
  const body = await readRequestBody(request)
  assert.equal(body.model, 'e2e')
  assert.equal(body.stream, true)
  // Non-interactive Kimi appends a separate user-role reminder after the prompt.
  const prompt = modelMessageText(
    body.messages.findLast(
      message =>
        message.role === 'user' && !modelMessageText(message).startsWith('<system-reminder>')
    )
  )
  if (prompt.includes(FOLLOW_UP)) {
    assertKimiHistory(body.messages)
    writeChatCompletion(response, 'continued', CONTINUATION)
  } else {
    assert.ok(
      prompt.includes(KIMI_INITIAL),
      'The selected Kimi model did not receive the first prompt'
    )
    writeChatCompletion(response, 'initial', KIMI_REPLY)
  }
  return true
}

async function connectKimi(control, capturePage) {
  await control.command('clickWhenEnabled', TASK_PICKER)
  await control.command('clickWhenEnabled', testId('workbench-tool-add'))
  await control.command('clickWhenEnabled', testId('workbench-harness-setup-kimi_code'))
  await control.command('waitFor', testId('workbench-tool-connect'), { visible: true })
  await capturePage(control, 'local-harness-19-kimi-connect.png')
  await control.command('clickWhenEnabled', testId('workbench-tool-connect'))
  await control.command('waitFor', PICKER, {
    visible: true,
    text: 'e2e',
    timeoutMs: ACP_PROBE_SETTLE_MS,
  })
  await capturePage(control, 'local-harness-20-kimi-model.png')
  await control.command('setExpanded', PICKER, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
}

async function sendKimiTurn(control, executorHome, prompt, reply, timeoutMs) {
  await send(control, prompt)
  await control.command('waitFor', ASSISTANT, { text: reply, visible: true, timeoutMs })
  const snapshot = await waitForWorkbenchDebugState(
    control,
    value => value.pane?.status?.canSendQueuedMessage === true,
    'The Kimi conversation did not settle after ' + prompt
  )
  await control.command('waitFor', testId('context-usage-indicator'), { visible: true })
  const { taskId } = currentRuntimeTaskFromDebugSnapshot(snapshot)
  const handle = readPersistedRuntimeWorkTask(executorHome, taskId).runtime_handle
  assert.equal(handle.providerInstanceId, PROVIDER)
  const sessionId = handle.executorSession?.sessionId
  assert.ok(sessionId, 'The Kimi ACP session must be resumable')
  assert.equal(
    Number(await control.command('getElementCount', testId('central-harness-terminal'))),
    0,
    'A Kimi chat must not launch a terminal'
  )
  return { taskId, sessionId }
}

export async function verifyKimiConversation(
  control,
  { executorHome, modelResponseTimeoutMs, uiTimeoutMs, capturePage }
) {
  await connectKimi(control, capturePage)
  const first = await sendKimiTurn(
    control,
    executorHome,
    KIMI_INITIAL,
    KIMI_REPLY,
    modelResponseTimeoutMs
  )
  await capturePage(control, 'local-harness-21-kimi-first-turn.png')

  await control.command('clickWhenEnabled', testId('new-chat-button'))
  await control.command('waitFor', testId('desktop-empty-composer-frame'), { visible: true })
  await reopenRuntimeConversation(control, {
    taskId: first.taskId,
    row: testId(`runtime-local-task-row-${first.taskId}`),
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', PICKER, { text: 'e2e', visible: true })
  await control.command('waitFor', ASSISTANT, { text: KIMI_REPLY, visible: true })
  const next = await sendKimiTurn(
    control,
    executorHome,
    FOLLOW_UP,
    CONTINUATION,
    modelResponseTimeoutMs
  )
  assert.deepEqual(next, first, 'The follow-up must keep both the desktop task and Kimi session')
  await capturePage(control, 'local-harness-22-kimi-follow-up.png')
}
