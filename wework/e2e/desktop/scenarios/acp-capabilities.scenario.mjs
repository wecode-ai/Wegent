import assert from 'node:assert/strict'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readStoredConversation } from '../modules/acp-message-sequence.mjs'
import { MODEL_LABEL, providerPicker, send } from '../modules/acp-provider-tasks.mjs'
import { TASK_PICKER } from '../modules/composer-picker.mjs'
import { testId } from '../modules/plugin-regression-fixture.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { modelMessageText, readRequestBody } from '../modules/response-protocol.mjs'
import {
  readPersistedRuntimeWorkTask,
  readPersistedRuntimeWorkTasks,
} from '../modules/runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  IMAGE_ARTIFACT_BASE64,
} from '../modules/shared.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import {
  ACP_PROBE_SETTLE_MS,
  OPEN_CODE_MODEL_PATH,
  prepareOpenCodeModel,
  registerOpenCodeProvider,
  writeOpenCodeText,
} from './acp-conversation.scenario.mjs'

const PROJECT = 'ACP native capabilities'
const IMAGE = 'Inspect the attached product screenshot.'
const IMAGE_REPLY = 'ACP received the original screenshot.'
const REVIEW = 'Review the screenshot in the selected mode.'
const REVIEW_REPLY = 'The selected review mode received the conversation.'
const REVIEW_INSTRUCTION = 'You are the ACP screenshot reviewer.'
const BRANCH = 'Suggest an alternative privately in this temporary conversation.'
const BRANCH_REPLY = 'The branch retained the reviewed screenshot.'

async function prepareApp(context, resultDir) {
  await prepareOpenCodeModel(context, resultDir)
  const path = join(context.appEnvironment.XDG_CONFIG_HOME, 'opencode', 'opencode.json')
  const config = JSON.parse(await readFile(path, 'utf8'))
  config.agent = { review: { mode: 'primary', prompt: REVIEW_INSTRUCTION } }
  Object.assign(config.provider['acp-test'].models.e2e, {
    attachment: true,
    modalities: { input: ['text', 'image'], output: ['text'] },
  })
  await writeFile(path, JSON.stringify(config))
}

// The real OpenCode process constructs the model request. Only its model endpoint is simulated.
async function handleHttp(request, response, url) {
  if (request.method !== 'POST' || url.pathname !== OPEN_CODE_MODEL_PATH) return false
  const { messages, model, stream } = await readRequestBody(request)
  assert.equal(model, 'e2e')
  assert.equal(stream, true)
  const system = messages
    .filter(m => m.role === 'system')
    .map(modelMessageText)
    .join('\n')
  if (system.includes('You are a title generator.')) {
    writeOpenCodeText(response, 'title', PROJECT)
    return true
  }
  const user = messages.findLast(m => m.role === 'user')
  const text = modelMessageText(user)
  const history = messages.filter(m => m.role === 'assistant').map(modelMessageText)
  if (text.includes(BRANCH)) {
    assert.ok(history.includes(REVIEW_REPLY), 'The side chat lost its native parent history')
    writeOpenCodeText(response, 'branch', BRANCH_REPLY)
  } else if (text.includes(REVIEW)) {
    assert.ok(history.includes(IMAGE_REPLY), 'Changing the mode lost the original session')
    assert.ok(system.includes(REVIEW_INSTRUCTION), 'OpenCode did not apply the selected mode')
    writeOpenCodeText(response, 'review', REVIEW_REPLY)
  } else {
    assert.ok(text.includes(IMAGE), 'Missing screenshot prompt')
    assert.ok(Array.isArray(user.content), 'The model received only text for the screenshot')
    const images = user.content.filter(part => part.type === 'image_url')
    assert.equal(images.length, 1, 'The model must receive exactly one image')
    assert.equal(images[0].image_url.url, 'data:image/png;base64,' + IMAGE_ARTIFACT_BASE64)
    writeOpenCodeText(response, 'image', IMAGE_REPLY)
  }
  return true
}

// This installed agent acknowledges authenticate without contacting an external identity service.
async function authenticate(control, id, timeoutMs) {
  await control.command('clickWhenEnabled', testId('settings-button'))
  await control.command('clickWhenEnabled', testId('settings-menu-button'))
  await control.command('clickWhenEnabled', testId('settings-nav-harnesses'))
  await control.command('clickWhenEnabled', testId('conversation-provider-edit-' + id), {
    timeoutMs: ACP_PROBE_SETTLE_MS,
  })
  await control.command('clickWhenEnabled', testId('provider-account-' + id))
  const status = testId('provider-account-status')
  await control.command('waitFor', status + '[data-state="unknown"]', {
    timeoutMs: ACP_PROBE_SETTLE_MS,
  })
  await control.command('clickWhenEnabled', testId('provider-account-login-0'))
  await control.command('waitFor', status + '[data-state="authenticated"]', { timeoutMs })
  assert.equal(
    Number(await control.command('getElementCount', testId('provider-account-logout'))),
    0
  )
  await control.command('clickWhenEnabled', testId('provider-account-close'))
  await control.command('clickWhenEnabled', testId('conversation-provider-cancel'))
  await control.command('clickWhenEnabled', testId('settings-back-button'))
}

async function openProject(control, workspacePath, timeoutMs) {
  await control.command('setAppPreferences', 'body', {
    value: JSON.stringify({ experimentalFeaturesEnabled: true }),
  })
  await control.command('seedLocalProject', 'body', {
    value: JSON.stringify({ name: PROJECT, path: await realpath(workspacePath) }),
  })
  await reloadMainWindow(control)
  const { projectId } = await waitForSingleProjectByTitle(
    control,
    PROJECT,
    'The ACP screenshot project did not appear',
    timeoutMs
  )
  const { id } = await registerOpenCodeProvider(control)
  await authenticate(control, id, timeoutMs)
  const row = testId('project-row-' + projectId)
  await control.command('hover', row)
  await control.command('clickWhenEnabled', row + ' ' + testId('project-new-conversation-button'))
  await control.command('waitFor', testId('local-runtime-initializer'), {
    visible: false,
    timeoutMs,
  })
  await control.command('clickWhenEnabled', TASK_PICKER)
  await control.command('clickWhenEnabled', testId('workbench-conversation-tool-acp:' + id))
  await control.command('waitFor', providerPicker(id), { text: MODEL_LABEL, timeoutMs })
  await control.command('setExpanded', TASK_PICKER, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false, timeoutMs })
  return id
}

async function waitForTurn(control, text, timeoutMs) {
  await control.command('waitFor', testId('message-assistant'), { text, timeoutMs })
  const snapshot = await waitForWorkbenchDebugState(
    control,
    state => state.pane?.status?.canSendQueuedMessage === true,
    'The ACP conversation did not become idle after ' + text
  )
  return currentRuntimeTaskFromDebugSnapshot(snapshot).taskId
}

async function sendScreenshot(control, timeoutMs) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: IMAGE })
  await control.command('pasteFile', ACTIVE_COMPOSER_SELECTOR, {
    filename: 'screenshot.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('waitFor', testId('attachment-image-preview-button'), { timeoutMs })
  await control.command('clickWhenEnabled', testId('send-message-button'), { timeoutMs })
}

async function switchMode(control, timeoutMs) {
  await control.command('clickWhenEnabled', testId('acp-session-config'))
  await control.command('clickWhenEnabled', testId('acp-config-mode'), { timeoutMs })
  await control.command('clickWhenEnabled', testId('acp-config-mode-option-review'))
  await control.command('waitFor', testId('acp-config-mode') + '[data-value="review"]', {
    timeoutMs,
  })
  await control.command('clickWhenEnabled', testId('acp-config-save'))
  await control.command('waitFor', testId('acp-config-save'), { visible: false, timeoutMs })
}

export async function createDesktopScenario(options) {
  const { executorHome, resultDir, workspacePath, modelResponseTimeoutMs, uiTimeoutMs } = options
  return {
    supportsWithoutCodex: true,
    prepareApp: context => prepareApp(context, resultDir),
    handleHttp,
    async verify(control) {
      const providerId = await openProject(control, workspacePath, uiTimeoutMs)
      await sendScreenshot(control, uiTimeoutMs)
      const taskId = await waitForTurn(control, IMAGE_REPLY, modelResponseTimeoutMs)
      const handle = () => readPersistedRuntimeWorkTask(executorHome, taskId).runtime_handle
      assert.equal(handle().providerInstanceId, providerId)
      const sessionId = handle().executorSession?.sessionId
      assert.ok(sessionId, 'OpenCode must establish a native session')
      await switchMode(control, uiTimeoutMs)
      await send(control, REVIEW)
      assert.equal(await waitForTurn(control, REVIEW_REPLY, modelResponseTimeoutMs), taskId)
      assert.equal(handle().executorSession.sessionId, sessionId)
      await verifyHistory(control, sessionId, modelResponseTimeoutMs)
      await options.captureScreenshot(control, 'acp-native-history.png')
      await control.command('clickWhenEnabled', testId('acp-sessions-close'))
      await verifyBranch(control, uiTimeoutMs, modelResponseTimeoutMs)
      await options.captureScreenshot(control, 'acp-native-branch.png')
      assert.equal(handle().executorSession.sessionId, sessionId)
      const branches = Object.values(readPersistedRuntimeWorkTasks(executorHome)).filter(
        task => task.ephemeral && task.runtime_handle?.providerInstanceId === providerId
      )
      assert.equal(branches.length, 1, 'The side chat must belong to the same OpenCode instance')
      const childId = branches[0].runtime_handle.executorSession?.sessionId
      assert.ok(childId, 'The side chat must have a native session')
      assert.notEqual(childId, sessionId, 'A side chat may not write into its source session')
      const answers = readStoredConversation(executorHome, taskId)
        .filter(m => m.role === 'assistant')
        .map(m => m.content)
      assert.deepEqual(
        answers,
        [IMAGE_REPLY, REVIEW_REPLY],
        'History and fork must preserve the parent transcript'
      )
    },
  }
}

async function verifyHistory(control, sessionId, timeoutMs) {
  await control.command('clickWhenEnabled', '[data-testid^="workbench-pane-menu-"]', {
    visible: true,
  })
  await control.command('clickWhenEnabled', testId('acp-sessions-open'))
  await control.command('waitFor', testId('acp-sessions-loaded'), { text: sessionId, timeoutMs })
  assert.match(
    await control.command('getText', testId('acp-sessions-loaded')),
    /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:/,
    'The agent session list did not return an update time for the active session'
  )
  for (const name of ['rename', 'delete', 'options']) {
    assert.equal(
      Number(await control.command('getElementCount', testId('acp-sessions-' + name))),
      0,
      'OpenCode does not advertise ' + name
    )
  }
  await control.command('clickWhenEnabled', testId('acp-sessions-history'))
  const transcript = testId('acp-sessions-transcript')
  await control.command('waitFor', transcript, { text: REVIEW_REPLY, timeoutMs })
  const text = await control.command('getText', transcript)
  assert.ok(text.includes(IMAGE_REPLY), 'Native replay omitted the first screenshot answer')
  assert.ok(
    text.indexOf(IMAGE_REPLY) < text.indexOf(REVIEW_REPLY),
    'Native replay reversed the two turns'
  )
}

async function verifyBranch(control, timeoutMs, modelResponseTimeoutMs) {
  const shell = ACTIVE_WORKBENCH_SELECTOR + ' ' + testId('right-workspace-panel-shell')
  if (!Number(await control.command('getElementCount', shell, { visible: true }))) {
    await control.command('clickWhenEnabled', testId('toggle-right-workspace-panel-button'))
  }
  await control.command('waitFor', shell + '[data-panel-settled="true"]', {
    visible: true,
    timeoutMs,
  })
  const chat = testId('right-workspace-chat-option')
  if (!Number(await control.command('getElementCount', chat, { visible: true }))) {
    await control.command('clickWhenEnabled', testId('right-workspace-new-tab-button'))
  }
  await control.command('clickWhenEnabled', chat, { visible: true, timeoutMs })
  const panel = ACTIVE_WORKBENCH_SELECTOR + ' ' + testId('right-workspace-chat-panel') + ' '
  await control.command('fill', panel + testId('chat-message-input'), { value: BRANCH, timeoutMs })
  await control.command('clickWhenEnabled', panel + testId('send-message-button'), { timeoutMs })
  await control.command('waitFor', panel + testId('message-assistant'), {
    text: BRANCH_REPLY,
    timeoutMs: modelResponseTimeoutMs,
  })
}
