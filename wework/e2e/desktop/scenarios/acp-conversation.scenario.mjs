import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  readAcpMessageQueue,
  readStoredConversation,
  storedConversationContains,
  submitAcpMessageSequence,
  verifyAcpMessageSequence,
  verifyPausedAcpSequence,
} from '../modules/acp-message-sequence.mjs'
import { ACP_ISSUE_PROMPT, ACP_ISSUE_RESULT } from '../modules/local-issue-dispatch.mjs'
import { verifyAntigravityAccountMenuQuota } from '../modules/antigravity-quota-menu.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { localHarnessCliPath } from '../modules/local-harness-cli.mjs'
import { createModelResponseGates } from '../modules/model-response-gates.mjs'
import {
  ensureExperimentalFeaturesDisabled,
  ensureExperimentalFeaturesEnabled,
} from '../modules/preferences-automation-flows.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { createProjectStateMigration } from '../modules/project-state-migration.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import {
  findRuntimeWorkTask,
  readPersistedRuntimeWorkTask,
  waitForArchivedRuntimeTasks,
} from '../modules/runtime-task-evidence.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from '../modules/shared.mjs'
import { openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import {
  openStoryPrimary,
  STORY_CHAT,
  STORY_USER,
} from '../modules/stand-in-source-story-evidence.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
  reopenRuntimeConversation,
  stopRuntimeResponse,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'

const CLI_DIR = fileURLToPath(
  new URL('../../../../.github/claude-code-cli/node_modules/.bin/', import.meta.url)
)
const LABEL = 'OpenCode ACP E2E'
const OPENCODE_PRESET = 'acp-opencode'
const PROJECT = 'ACP conversation'
const MODEL = 'acp-test/e2e'
const MODEL_LABEL = 'ACP E2E Model'
const MODEL_PATH = '/acp-conversation/v1/chat/completions'
const SOURCE = 'Start a conversation with the custom ACP instance.'
const SOURCE_REPLY = 'Custom ACP recorded the source turn.'
const INITIAL = 'Check that this conversation runs through the OpenCode ACP instance.'
const INITIAL_REPLY = 'OpenCode delivered the first ACP reply.'
const SECOND_TASK = 'Start a second OpenCode ACP task for sidebar pinning and drag ordering.'
const SECOND_TASK_REPLY = 'OpenCode delivered the second ACP task reply.'
const RESUME = 'Verify that OpenCode resumed the same ACP session.'
const RESUME_REPLY = 'The original OpenCode ACP session was restored.'
const ALLOW = 'Write the allowed ACP artifact.'
const AFTER_APPROVAL = 'Continue the ACP group after approval.'
const AFTER_APPROVAL_REPLY = 'The next ACP message ran after approval.'
const ALLOW_REPLY = 'The allowed ACP operation finished.'
const DENY = 'Write the denied ACP artifact.'
const STOP = 'Hold the ACP model stream until I stop the response.'
const RECOVER = 'Send a new turn after stopping the ACP response.'
const ASSISTANT_PROMPT = 'Verify the ordinary local Wework assistant through ACP.'
const ASSISTANT_REPLY = 'OpenCode delivered the ACP assistant reply.'
const ASSISTANT_FOLLOW_UP = 'Verify that the local ACP assistant keeps its native session.'
const ASSISTANT_CONTINUATION = 'The ACP assistant continued its original conversation.'
const RECOVERY_REPLY = 'The ACP conversation recovered after stop.'
const ARTIFACT_CONTENT = 'Written by OpenCode through ACP.\n'
const ACTIVE_APPROVAL =
  '[data-testid="request-user-input-card"]:has([data-testid="request-user-input-option-__mcp_approval-0"]:enabled)'
// A cold executable probe runs the real ACP startup handshake before saving.
const ACP_PROBE_SETTLE_MS = 25_000
const ADVANCED_MODELS = testId('model-advanced-toggle')
const ASSISTANT = testId('message-assistant')

function chunk(response, delta = {}, finishReason = null) {
  const event = {
    id: 'acp-e2e-model',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'e2e',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  response.write(`data: ${JSON.stringify(event)}\n\n`)
}

function beginModelStream(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  chunk(response, { role: 'assistant' })
}

function finishModelStream(response, finishReason) {
  chunk(response, {}, finishReason)
  response.end('data: [DONE]\n\n')
}

export function writeOpenCodeText(response, _id, text) {
  beginModelStream(response)
  chunk(response, { content: text })
  finishModelStream(response, 'stop')
}

export {
  ACP_PROBE_SETTLE_MS,
  LABEL as OPEN_CODE_PROVIDER_LABEL,
  MODEL as OPEN_CODE_MODEL,
  MODEL_LABEL as OPEN_CODE_MODEL_LABEL,
  MODEL_PATH as OPEN_CODE_MODEL_PATH,
}

async function configureOpenCode(control, executablePath, resultDir, timeoutMs, capture) {
  await ensureExperimentalFeaturesEnabled(control)
  await control.command('clickWhenEnabled', testId('settings-button'))
  await control.command('clickWhenEnabled', testId('settings-menu-button'))
  await control.command('clickWhenEnabled', testId('settings-nav-harnesses'))
  await control.command('waitFor', testId('conversation-provider-setup-antigravity'))
  await capture('acp-conversation-01-settings.png')
  await control.command('clickWhenEnabled', testId('conversation-provider-connect-opencode'))
  await control.command('waitFor', testId(`conversation-provider-refresh-${OPENCODE_PRESET}`), {
    visible: true,
    timeoutMs: ACP_PROBE_SETTLE_MS,
  })
  assert.equal(
    Number(await control.command('getElementCount', testId('conversation-provider-form'))),
    0,
    'The OpenCode preset must connect without requesting a command or arguments'
  )
  await control.command('clickWhenEnabled', testId('conversation-provider-add-acp'))
  await control.command('fill', testId('conversation-provider-name'), { value: LABEL })
  const executable = testId('conversation-provider-executable')
  const form = testId('conversation-provider-form')
  const save = testId('conversation-provider-save')
  await control.command('fill', executable, { value: executablePath })
  await control.command('fill', testId('conversation-provider-arguments'), { value: 'acp' })
  await control.command('clickWhenEnabled', save)
  await control.command('waitFor', form, { visible: false, timeoutMs: ACP_PROBE_SETTLE_MS })
  const list = () => requestExecutor(control, 'runtime.runner.acp_provider.list', {}, timeoutMs)
  const { provider_instances: instances } = await list()
  const antigravity = instances.findIndex(instance => instance.id === 'antigravity')
  assert.deepEqual(
    instances.slice(antigravity, antigravity + 2).map(instance => instance.id),
    ['antigravity', OPENCODE_PRESET],
    'Connecting OpenCode and adding an ACP instance must preserve the built-in settings order'
  )
  const configured = instances.find(instance => instance.label === LABEL)
  assert.equal(
    configured?.available,
    true,
    'Settings did not connect to the actual OpenCode process'
  )
  assert.notEqual(instances.find(instance => instance.id === 'codex')?.available, true)
  const edit = testId('conversation-provider-edit-' + configured.id)
  await control.command('clickWhenEnabled', edit)
  const missingExecutable = join(resultDir, 'missing-opencode')
  await control.command('fill', executable, { value: missingExecutable })
  await control.command('clickWhenEnabled', save)
  await control.command('waitFor', `${form} [role="alert"]`, { timeoutMs: ACP_PROBE_SETTLE_MS })
  assert.equal(await control.command('getValue', executable), missingExecutable)
  const { provider_instances: afterFailure } = await list()
  const retained = afterFailure.find(instance => instance.id === configured.id)
  assert.equal(retained?.available, true, 'A failed edit must keep the working provider available')
  assert.equal(retained.executable, executablePath, 'A failed edit replaced the working executable')
  await capture('acp-conversation-02-provider-edit-error.png')
  await control.command('fill', executable, { value: executablePath })
  await control.command('clickWhenEnabled', save)
  await control.command('waitFor', form, { visible: false, timeoutMs: ACP_PROBE_SETTLE_MS })
  await control.command('waitFor', edit)
  await control.command('clickWhenEnabled', testId('settings-back-button'))
  return configured.id
}

async function selectOpenCodeModel(control, providerId, timeoutMs, capture, scope = 'body') {
  const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, timeoutMs)
  assert.ok(
    catalog.models.some(row => row.model_id === MODEL && row.provider_instance_id === providerId),
    'The real OpenCode ACP catalog did not advertise the configured model'
  )
  const target = `[data-model-provider-id="${providerId}"][data-testid^="model-option-"]`
  const trigger = `${scope} ${testId('model-selector-button')}`
  const menu = testId('model-selector-menu')
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', menu, { visible: true })
  const snapshot = JSON.parse(await control.command('snapshot', menu))
  if (snapshot.testIds.includes('model-advanced-toggle')) {
    await control.command('clickWhenEnabled', ADVANCED_MODELS)
  }
  await control.command('waitFor', target, { text: MODEL_LABEL })
  if (capture) {
    const otherProvider = `${testId('model-selector-menu')} [data-testid^="model-option-"]:not([data-model-provider-id="${providerId}"])`
    assert.equal(
      Number(await control.command('getElementCount', otherProvider)),
      0,
      'Only models for the selected ACP provider instance should appear'
    )
    await capture('acp-conversation-03-model-group.png')
  }
  await control.command('clickWhenEnabled', target)
  await control.command('waitFor', trigger, { text: MODEL_LABEL })
  assert.equal(
    await control.command('getAttribute', trigger, { value: 'data-model-provider-id' }),
    providerId,
    'The composer must keep the selected ACP provider instance'
  )
  // Selecting a model can leave the desktop menu open for option changes.
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', menu, { visible: false })
}

async function verifyLocalAssistant(control, providerId, timeoutMs, capture, previousTask) {
  const switching =
    previousTask &&
    (previousTask.runtime !== 'acp' ||
      previousTask.modelSelection?.options?.providerInstanceId !== providerId)
  if (switching) {
    const send = `${STORY_CHAT} ${testId('send-message-button')}`
    await control.command('waitFor', `${send}:disabled`)
    await control.command('clickWhenEnabled', testId('stand-in-conversation-new-session'))
    await control.command('clickWhenEnabled', testId('stand-in-conversation-confirm-new-session'))
  }
  const editor = `${STORY_CHAT} ${testId('chat-message-input')}[contenteditable="true"]`
  await control.command('fill', editor, { value: ASSISTANT_PROMPT })
  await control.command('clickWhenEnabled', `${STORY_CHAT} ${testId('send-message-button')}`)
  await control.command('waitFor', `${STORY_CHAT} ${ASSISTANT}`, {
    text: ASSISTANT_REPLY,
    timeoutMs,
  })
  const address = await requestExecutor(
    control,
    'runtime.stand_in.conversation',
    {
      userId: STORY_USER,
      resolveOnly: true,
    },
    timeoutMs
  )
  if (switching) {
    assert.notEqual(
      address.conversationTaskId,
      previousTask.taskId,
      'Changing execution tools must keep the original assistant conversation separate'
    )
    const { task: historicalTask } = await requestExecutor(
      control,
      'runtime.tasks.get',
      { taskId: previousTask.taskId },
      timeoutMs
    )
    assert.equal(historicalTask?.taskId, previousTask.taskId)
    assert.equal(historicalTask.runtime, previousTask.runtime)
    assert.equal(historicalTask.runtimeHandle.threadId, previousTask.runtimeHandle.threadId)
    assert.equal(historicalTask.runtimeHandle.standInIdentityHistorical, true)
  }
  const { task } = await requestExecutor(
    control,
    'runtime.tasks.get',
    {
      taskId: address.conversationTaskId,
    },
    timeoutMs
  )
  assert.equal(task?.runtime, 'acp')
  assert.equal(task.modelSelection?.options?.providerInstanceId, providerId)
  const readSession = async () =>
    findRuntimeWorkTask(
      await requestExecutor(control, 'runtime.tasks.list', {}, timeoutMs),
      address.conversationTaskId
    )?.runtimeHandle?.executorSession?.sessionId
  const sessionId = await readSession()
  assert.ok(sessionId, 'An ordinary assistant must have a native ACP session')
  await control.command('fill', editor, { value: ASSISTANT_FOLLOW_UP })
  await control.command('clickWhenEnabled', `${STORY_CHAT} ${testId('send-message-button')}`)
  await control.command('waitFor', `${STORY_CHAT} ${ASSISTANT}`, {
    text: ASSISTANT_CONTINUATION,
    timeoutMs,
  })
  assert.equal(await readSession(), sessionId)
  await capture('acp-conversation-07-assistant-result.png')
}

async function allowLocalExecution(control) {
  const menu = testId('permission-mode-menu-button')
  await control.command('clickWhenEnabled', menu)
  for (const mode of ['read-only', 'workspace-write']) {
    await control.command(
      'waitFor',
      `${testId(`permission-mode-${mode}`)}:is([aria-disabled="true"],[data-disabled],:disabled)`
    )
  }
  const fullAccess = testId('permission-mode-full-access')
  const alreadySelected =
    (await control.command('getAttribute', fullAccess, { value: 'aria-current' })) === 'true'
  await control.command('clickWhenEnabled', fullAccess)
  if (alreadySelected) return
  await control.command('waitFor', testId('command-approval-confirm-option-manual'), {
    visible: false,
  })
  await control.command('clickWhenEnabled', testId('full-access-confirm-submit'))
}

async function send(control, prompt) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
  await control.command('clickWhenEnabled', testId('send-message-button'))
}

async function prepareAcpHandoff(control, customProviderId, executorHome, modelResponseTimeoutMs) {
  // Both instances expose the same native model. The tool ID must select the session.
  const custom = testId(`workbench-conversation-tool-acp:${customProviderId}`)
  const preset = testId(`workbench-conversation-tool-acp:${OPENCODE_PRESET}`)
  const trigger = testId('model-selector-button')
  await control.command('setLocalHarnessExecutablePaths', 'body', {
    value: JSON.stringify({ claude_code: localHarnessCliPath(CLI_DIR, 'claude') }),
  })
  await control.command('clickWhenEnabled', testId('workbench-harness-selector'))
  await control.command('clickWhenEnabled', custom)
  await control.command('waitFor', `${trigger}[data-model-provider-id="${customProviderId}"]`, {
    text: MODEL_LABEL,
  })
  await send(control, SOURCE)
  await control.command('waitFor', ASSISTANT, {
    text: SOURCE_REPLY,
    timeoutMs: modelResponseTimeoutMs,
  })
  const snapshot = await waitForWorkbenchDebugState(
    control,
    value => value.pane?.status?.canSendQueuedMessage === true,
    'Custom ACP must finish before switching execution tools'
  )
  const { taskId } = currentRuntimeTaskFromDebugSnapshot(snapshot)
  const readHandle = () => readPersistedRuntimeWorkTask(executorHome, taskId).runtime_handle
  const source = readHandle()
  assert.equal(source.providerInstanceId, customProviderId)
  const sessionId = source.executorSession?.sessionId
  assert.ok(sessionId, 'The custom ACP turn must have its own session')

  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', `${custom}[data-checked]`)
  const claude = testId('workbench-harness-option-claude_code')
  const goalDraft = 'Keep this objective as a Goal.'
  const picker = `:is(${trigger},${testId('workbench-harness-model-selector')})`
  await control.command('clickWhenEnabled', claude)
  await control.command('waitFor', `${claude}[data-checked]`)
  await control.command('setExpanded', picker, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('clickWhenEnabled', testId('add-context-button'))
  await control.command('clickWhenEnabled', testId('set-goal-button'))
  await control.command('waitFor', testId('goal-draft-pill'))
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: goalDraft })
  await control.command('clickWhenEnabled', picker, { visible: true })
  await control.command('clickWhenEnabled', preset)
  await control.command('waitFor', `${preset}[data-checked]`)
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('waitFor', testId('pending-handoff-banner'), { text: MODEL_LABEL })
  await control.command('clickWhenEnabled', testId('send-message-button'))
  await control.command('waitFor', testId('chat-input-error'))
  assert.match(
    await control.command('getText', testId('chat-input-error')),
    /does not support continuing a goal|暂不支持持续完成目标/
  )
  assert.equal(await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR), goalDraft)
  await control.command('waitFor', testId('goal-draft-pill'))
  await control.command('waitFor', testId('pending-handoff-banner'), { text: MODEL_LABEL })
  assert.equal(readHandle().executorSession?.sessionId, sessionId)
  await control.command('clickWhenEnabled', testId('cancel-goal-draft-button'))
  await control.command('waitFor', testId('goal-draft-pill'), { visible: false })
  return { taskId, sessionId, readHandle }
}

async function replyToApproval(control, allow) {
  const option = `${ACTIVE_APPROVAL} ${testId(`request-user-input-option-__mcp_approval-${allow ? 0 : 1}`)}`
  await control.command('waitFor', option)
  assert.match(
    await control.command('getText', option),
    allow ? /Allow once|仅允许一次/ : /Deny|拒绝/,
    'The active ACP form must expose the intended localized approval choice'
  )
  await control.command('clickWhenEnabled', option)
  await control.command('waitFor', ACTIVE_APPROVAL, { visible: false })
}

function writeToolCall(response, filePath) {
  chunk(response, {
    tool_calls: [
      {
        index: 0,
        id: filePath.endsWith('acp-allowed.txt') ? 'acp-write-allow' : 'acp-write-deny',
        type: 'function',
        function: {
          name: 'write',
          arguments: JSON.stringify({ filePath, content: ARTIFACT_CONTENT }),
        },
      },
    ],
  })
  finishModelStream(response, 'tool_calls')
}

export async function prepareOpenCodeModel({ appEnvironment, control }, resultDir) {
  appEnvironment.XDG_DATA_HOME = join(resultDir, 'xdg-data')
  appEnvironment.XDG_CONFIG_HOME = join(resultDir, 'xdg-config')
  appEnvironment.XDG_CACHE_HOME = join(resultDir, 'xdg-cache')
  const configDirectory = join(appEnvironment.XDG_CONFIG_HOME, 'opencode')
  const catalogCache = join(appEnvironment.XDG_CACHE_HOME, 'opencode')
  await Promise.all([
    mkdir(configDirectory, { recursive: true }),
    mkdir(catalogCache, { recursive: true }),
  ])
  // The configured model is the entire test catalog. Avoid fetching default
  // model metadata from a second upstream during the real CLI handshake.
  await writeFile(join(catalogCache, 'models.json'), '{}\n')
  await writeFile(
    join(configDirectory, 'opencode.json'),
    JSON.stringify({
      autoupdate: false,
      model: MODEL,
      enabled_providers: ['acp-test'],
      permission: { edit: 'ask' },
      provider: {
        'acp-test': {
          npm: '@ai-sdk/openai-compatible',
          name: LABEL,
          options: {
            baseURL: `${control.url}/acp-conversation/v1`,
            apiKey: 'wework-e2e-fixture-key',
          },
          models: { e2e: { name: MODEL_LABEL } },
        },
      },
    })
  )
}

export async function registerOpenCodeProvider(control) {
  const provider = await requestExecutor(
    control,
    'runtime.runner.acp_provider.save',
    {
      kind: 'acp',
      label: LABEL,
      executable: localHarnessCliPath(CLI_DIR, 'opencode'),
      args: ['acp'],
    },
    ACP_PROBE_SETTLE_MS
  )
  assert.equal(provider.available, true, 'The assistant fixture needs a running OpenCode instance')
  await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
  return provider
}

export async function verifyOpenCodeAssistant(control, timeoutMs, capture) {
  const provider = await registerOpenCodeProvider(control)
  await openStoryPrimary(control, timeoutMs)
  const { conversationTaskId } = await requestExecutor(
    control,
    'runtime.stand_in.conversation',
    { userId: STORY_USER, resolveOnly: true },
    timeoutMs
  )
  const { task: previousTask } = await requestExecutor(
    control,
    'runtime.tasks.get',
    { taskId: conversationTaskId, resolveIdentityConversation: true },
    timeoutMs
  )
  await openStandInSettings(control)
  await control.command('clickWhenEnabled', testId('stand-in-primary-execution-toggle'))
  await selectOpenCodeModel(
    control,
    provider.id,
    timeoutMs,
    null,
    testId('stand-in-primary-execution')
  )
  await control.command('clickWhenEnabled', testId('stand-in-primary-save'))
  await control.command('waitFor', testId('stand-in-primary-profile'), { visible: false })
  const profile = await requestExecutor(
    control,
    'runtime.stand_in.personal.get',
    { userId: STORY_USER },
    timeoutMs
  )
  assert.equal(profile.primary.model.runtime, 'acp')
  assert.equal(profile.primary.model.provider, provider.id)
  assert.equal(profile.primary.model.model_id, MODEL)
  await verifyLocalAssistant(control, provider.id, timeoutMs, capture, previousTask)
  return { providerId: provider.id, model: MODEL }
}

export async function createDesktopScenario({
  captureScreenshot,
  executorHome,
  restartDesktopApp,
  modelResponseTimeoutMs,
  resultDir,
  uiTimeoutMs,
  workspacePath: fixtureWorkspacePath,
}) {
  // OpenCode resolves the workspace before deciding if a tool targets an external directory.
  const workspacePath = await realpath(fixtureWorkspacePath)
  const executablePath = localHarnessCliPath(CLI_DIR, 'opencode')
  await access(executablePath, constants.X_OK)
  const allowedArtifact = join(workspacePath, 'acp-allowed.txt')
  const deniedArtifact = join(workspacePath, 'acp-denied.txt')
  let stoppedStream = null
  let afterApprovalRequests = 0
  const handoffGates = createModelResponseGates()
  const sequenceGates = createModelResponseGates()
  const pauseGroup = 'Stop this queued ACP message.'
  const groupStarted = 'The queued ACP message is streaming.'
  let handoffPrompt
  const projectMigration =
    process.env.WEWORK_E2E_WITHOUT_CODEX === '1'
      ? createProjectStateMigration(executorHome, resultDir)
      : null

  return {
    supportsWithoutCodex: true,
    appEnvironment: {
      WEWORK_E2E_CLOUD_BACKEND_URL: '',
      VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
      WEWORK_E2E_CLOUD_TOKEN: '',
      VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    },

    async prepareApp({ appEnvironment, control }) {
      if (process.env.WEWORK_E2E_WITHOUT_CODEX !== '1') {
        const unavailableCodex = join(resultDir, 'codex-not-installed')
        appEnvironment.CODEX_BINARY_PATH = unavailableCodex
        appEnvironment.CODEX_BIN = unavailableCodex
      }
      appEnvironment.PATH = [dirname(executablePath), appEnvironment.PATH ?? process.env.PATH]
        .filter(Boolean)
        .join(delimiter)
      await prepareOpenCodeModel({ appEnvironment, control }, resultDir)
      await projectMigration?.prepare()
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || url.pathname !== MODEL_PATH) return false
      const body = await readRequestBody(request)
      assert.equal(body.model, 'e2e', 'OpenCode must call the selected ACP native model')
      assert.equal(body.stream, true)
      const lastUser = body.messages.findLast(message => message.role === 'user')
      const prompt = JSON.stringify(lastUser?.content ?? '')
      beginModelStream(response)
      if (prompt.includes(pauseGroup)) {
        const gate = sequenceGates.pause()
        response.once('close', gate.resolve)
        chunk(response, { content: groupStarted })
        await gate.promise
        if (!response.destroyed) finishModelStream(response, 'stop')
        return true
      }
      if (prompt.includes(INITIAL)) {
        const gate = handoffGates.pause()
        handoffPrompt = prompt
        response.once('close', gate.resolve)
        await gate.promise
        if (response.destroyed) return true
      } else if (prompt.includes(SOURCE)) {
        chunk(response, { content: SOURCE_REPLY })
        finishModelStream(response, 'stop')
        return true
      }
      if (prompt.includes(STOP)) {
        const state = { closed: false }
        stoppedStream = state
        response.on('close', () => {
          state.closed = true
        })
        chunk(response, { content: 'The ACP model is streaming.' })
        return true
      }
      if (prompt.includes(ALLOW) || prompt.includes(DENY)) {
        const userAt = body.messages.lastIndexOf(lastUser)
        const toolResult = body.messages.slice(userAt + 1).find(message => message.role === 'tool')
        if (!toolResult) {
          assert.ok(
            body.tools?.some(tool => tool.function?.name === 'write'),
            'OpenCode did not expose its write tool'
          )
          writeToolCall(response, prompt.includes(ALLOW) ? allowedArtifact : deniedArtifact)
          return true
        }
      }
      if (prompt.includes(AFTER_APPROVAL)) {
        afterApprovalRequests += 1
        assert.ok(
          JSON.stringify(body.messages).includes(ALLOW_REPLY),
          'The queued follow-up must see the previous native turn'
        )
        chunk(response, { content: AFTER_APPROVAL_REPLY })
        finishModelStream(response, 'stop')
        return true
      }
      if (prompt.includes(RESUME)) {
        assert.ok(
          JSON.stringify(body.messages).includes(INITIAL),
          'ACP continuation lost its native history after Executor restart'
        )
        assert.ok(
          body.messages.some(
            message =>
              message.role === 'assistant' &&
              JSON.stringify(message.content ?? '').includes(INITIAL_REPLY)
          ),
          'The resumed ACP session must contain its own first reply'
        )
        assert.ok(!prompt.includes('<wework_portable_handoff'), 'Continuation replayed the handoff')
      }
      if (prompt.includes(ASSISTANT_FOLLOW_UP)) {
        assert.ok(
          JSON.stringify(body.messages).includes(ASSISTANT_PROMPT),
          'ACP assistant follow-up lost its native context'
        )
        chunk(response, { content: ASSISTANT_CONTINUATION })
        finishModelStream(response, 'stop')
        return true
      }
      const reply = prompt.includes(RESUME)
        ? RESUME_REPLY
        : prompt.includes(SECOND_TASK)
          ? SECOND_TASK_REPLY
          : prompt.includes(ALLOW)
            ? ALLOW_REPLY
            : prompt.includes(DENY)
              ? 'The denied ACP operation finished.'
              : prompt.includes(RECOVER)
                ? RECOVERY_REPLY
                : prompt.includes(ACP_ISSUE_PROMPT)
                  ? ACP_ISSUE_RESULT
                  : prompt.includes(ASSISTANT_PROMPT)
                    ? ASSISTANT_REPLY
                    : INITIAL_REPLY
      chunk(response, { content: reply })
      finishModelStream(response, 'stop')
      return true
    },

    async verify(control) {
      const capture = filename => captureScreenshot(control, filename)
      const migratedProjectId = await projectMigration?.rename(control, capture)
      const unavailableCatalog = await requestExecutor(
        control,
        'runtime.composer.catalog.read',
        { scope: 'workspace', runtime: 'codex' },
        uiTimeoutMs
      )
      assert.equal(unavailableCatalog.partial, true)
      assert.ok(unavailableCatalog.unavailableSources.includes('codex-skills'))
      assert.ok(Array.isArray(unavailableCatalog.store.plugins))
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ name: PROJECT, path: workspacePath }),
      })
      await reloadMainWindow(control)
      const { projectId } = await waitForSingleProjectByTitle(
        control,
        PROJECT,
        'The OpenCode test project did not appear',
        uiTimeoutMs
      )
      const projectRow = testId(`project-row-${projectId}`)
      await control.command('hover', projectRow)
      await control.command(
        'clickWhenEnabled',
        `${projectRow} ${testId('project-new-conversation-button')}`
      )
      await control.command('waitFor', testId('local-runtime-initializer'), { visible: false })
      const customProviderId = await configureOpenCode(
        control,
        executablePath,
        resultDir,
        uiTimeoutMs,
        capture
      )
      assert.notEqual(customProviderId, OPENCODE_PRESET, 'Custom ACP has its own instance ID')
      const toolPicker = testId('workbench-harness-selector')
      await ensureExperimentalFeaturesDisabled(control)
      await control.command('waitFor', testId('model-selector-button'), { visible: true })
      await control.command('waitFor', toolPicker, { visible: true, timeoutMs: uiTimeoutMs })
      const providerId = OPENCODE_PRESET
      const openCodeTool = testId(`workbench-conversation-tool-acp:${providerId}`)
      if (process.env.WEWORK_E2E_WITHOUT_CODEX === '1') {
        const modelButton = `${testId('model-selector-button')}:disabled`
        await control.command('waitFor', modelButton, { visible: true, timeoutMs: uiTimeoutMs })
        assert.match(
          await control.command('getText', modelButton),
          /Choose an execution tool first|请先选择执行工具/
        )
      }
      await control.command('clickWhenEnabled', toolPicker)
      await control.command('waitFor', openCodeTool, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        testId(`workbench-conversation-tool-acp:${customProviderId}`),
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            '[data-testid="workbench-harness-option-opencode"], [data-testid="workbench-harness-option-kimi_code"], [data-testid="workbench-harness-terminal-separator"]'
          )
        ),
        0,
        'The new conversation menu must omit terminal launchers'
      )
      if (process.env.WEWORK_E2E_WITHOUT_CODEX === '1') {
        assert.equal(
          Number(
            await control.command('getElementCount', testId('workbench-harness-option-codex'))
          ),
          0,
          'A cached model must not make Codex selectable when its executable is absent'
        )
      }
      await capture('acp-conversation-03-execution-tools.png')
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${customProviderId}`)
      )
      await control.command('waitFor', toolPicker, { text: LABEL })
      await selectOpenCodeModel(control, customProviderId, uiTimeoutMs, filename =>
        capture(`custom-${filename}`)
      )

      await control.command('clickWhenEnabled', toolPicker)
      await control.command('clickWhenEnabled', openCodeTool)
      await control.command('waitFor', toolPicker, { text: 'OpenCode' })
      await selectOpenCodeModel(control, providerId, uiTimeoutMs, capture)
      await allowLocalExecution(control)

      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/plan' })
      await control.command('waitFor', testId('slash-command-option-plan'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', testId('slash-command-option-swarm'))),
        0,
        'Swarm mode must stay hidden for non-Antigravity ACP tools'
      )
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/swarm' })
      assert.equal(
        Number(await control.command('getElementCount', testId('slash-command-option-swarm'))),
        0,
        'Typing /swarm under OpenCode must not expose Antigravity Swarm mode'
      )
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/goal' })
      assert.equal(
        Number(await control.command('getElementCount', testId('slash-command-option-goal'))),
        0,
        'Typing /goal under OpenCode must not expose Goal mode'
      )

      const source = await prepareAcpHandoff(
        control,
        customProviderId,
        executorHome,
        modelResponseTimeoutMs
      )
      const readSegments = async () => {
        const { segments } = await requestExecutor(
          control,
          'runtime.tasks.handoff.segments',
          { taskId: source.taskId, segmentSeqs: [0, 1] },
          uiTimeoutMs
        )
        return segments
      }
      try {
        await send(control, INITIAL)
        await until(
          () => handoffPrompt,
          Boolean,
          'The ACP handoff did not reach OpenCode',
          modelResponseTimeoutMs
        )
        assert.ok(handoffPrompt.includes('<wework_portable_handoff'))
        assert.ok(
          handoffPrompt.includes(SOURCE) && handoffPrompt.includes(SOURCE_REPLY),
          'The new ACP provider must receive both sides of the source turn'
        )
        const [previous, pending] = await readSegments()
        assert.equal(previous.providerInstanceId, customProviderId)
        assert.equal(previous.nativeSessionId, source.sessionId)
        assert.equal(pending.providerInstanceId, providerId)
        assert.equal(pending.nativeSessionId, undefined, 'A pending ACP turn is not resumable')
        const handle = source.readHandle()
        assert.equal(handle.providerInstanceId, providerId)
        assert.equal(
          handle.executorSession?.sessionId,
          undefined,
          'The task bound ACP before its first reply'
        )
      } finally {
        handoffGates.cleanup()
      }
      await control.command('waitFor', ASSISTANT, {
        text: INITIAL_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      const task = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      assert.ok(task?.taskId, 'ACP conversation did not create a standard runtime task')
      assert.equal(task.taskId, source.taskId, 'Switching ACP instances must preserve the task')
      await control.command('waitFor', toolPicker, { visible: false, timeoutMs: uiTimeoutMs })
      const row = testId(`runtime-local-task-row-${task.taskId}`)

      await control.command('waitFor', testId('pause-response-button'), { visible: false })
      const getTask = async () =>
        findRuntimeWorkTask(
          await requestExecutor(control, 'runtime.tasks.list', {}, uiTimeoutMs),
          task.taskId
        )
      const segments = await until(
        readSegments,
        records => records[1]?.executionState === 'completed',
        'The first ACP reply did not commit its handoff session',
        uiTimeoutMs
      )
      const initialTask = await getTask()
      const sessionId = initialTask.runtimeHandle?.executorSession?.sessionId
      assert.ok(sessionId, 'The executor must persist a native ACP session ID')
      assert.notEqual(sessionId, source.sessionId, 'The new instance reused the outgoing session')
      assert.equal(initialTask.runtimeHandle?.providerInstanceId, providerId)
      assert.equal(source.readHandle().executorSession?.sessionId, sessionId)
      assert.equal(segments.length, 2)
      const active = segments[1]
      assert.equal(active.runtime, 'acp')
      assert.equal(active.providerInstanceId, providerId)
      assert.equal(active.nativeSessionId, sessionId)
      const divider = `${testId('handoff-segment-divider')}[data-segment-id="${active.segmentId}"]`
      await control.command('waitFor', divider, { text: MODEL_LABEL })
      const storedMessages = () => readStoredConversation(executorHome, task.taskId)
      const firstTurn = await until(
        storedMessages,
        messages => storedConversationContains(messages, INITIAL, INITIAL_REPLY),
        'SQLite must store both ACP messages for the first native turn under the task ID',
        uiTimeoutMs
      )
      assert.ok(storedConversationContains(firstTurn, SOURCE, SOURCE_REPLY))
      assert.equal(
        firstTurn.find(message => message.content === INITIAL)?.turnId,
        active.firstTurnId
      )

      // Create a second persisted ACP task in the same project to verify real sidebar
      // drag-reordering, pinning, restart persistence, and unpinning.
      await control.command('hover', projectRow)
      await control.command(
        'clickWhenEnabled',
        `${projectRow} ${testId('project-new-conversation-button')}`
      )
      await control.command('waitFor', testId('model-selector-button'), { visible: true })
      await control.command('waitFor', toolPicker, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', toolPicker)
      await control.command('clickWhenEnabled', openCodeTool)
      await selectOpenCodeModel(control, providerId, uiTimeoutMs)
      await send(control, SECOND_TASK)
      await control.command('waitFor', ASSISTANT, {
        text: SECOND_TASK_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', testId('pause-response-button'), { visible: false })
      const secondTask = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      assert.ok(
        secondTask?.taskId,
        'Second ACP conversation did not create a standard runtime task'
      )
      assert.notEqual(
        secondTask.taskId,
        task.taskId,
        'Second ACP conversation must have a distinct task ID'
      )

      const projectTaskSortable = testId(`project-runtime-task-sortable-${projectId}`)
      const firstRowTestId = `runtime-local-task-row-${task.taskId}`
      const secondRowTestId = `runtime-local-task-row-${secondTask.taskId}`
      const secondRow = testId(secondRowTestId)
      const projectFirstRow = `${projectTaskSortable} ${row}`
      const projectFirstDragActivator = `${projectTaskSortable} ${testId(
        `runtime-local-task-drag-activator-${task.taskId}`
      )}`
      const projectSecondRow = `${projectTaskSortable} ${secondRow}`
      await control.command('waitFor', projectFirstRow, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', projectSecondRow, { visible: true, timeoutMs: uiTimeoutMs })

      const readProjectPairOrder = async () =>
        JSON.parse(await control.command('getTestIdOrder', projectTaskSortable)).filter(
          id => id === firstRowTestId || id === secondRowTestId
        )
      const readProjectTasks = async () => {
        const listed = await requestExecutor(control, 'runtime.tasks.list', {}, uiTimeoutMs)
        return {
          first: findRuntimeWorkTask(listed, task.taskId),
          second: findRuntimeWorkTask(listed, secondTask.taskId),
        }
      }

      await until(
        readProjectPairOrder,
        order => order.length === 2 && order[0] === secondRowTestId && order[1] === firstRowTestId,
        'Newer ACP task must initially appear before the older ACP task',
        uiTimeoutMs
      )
      await control.command('drag', projectFirstDragActivator, {
        target: projectSecondRow,
        timeoutMs: uiTimeoutMs,
      })
      await until(
        readProjectPairOrder,
        order => order.length === 2 && order[0] === firstRowTestId && order[1] === secondRowTestId,
        'Dragging the older ACP task above the newer one did not reorder the project list',
        uiTimeoutMs
      )
      await until(
        readProjectTasks,
        ({ first, second }) =>
          typeof first?.sidebarOrder === 'number' &&
          typeof second?.sidebarOrder === 'number' &&
          first.sidebarOrder < second.sidebarOrder,
        'ACP manual drag order did not persist in runtime.tasks.list',
        uiTimeoutMs
      )

      const pinnedSection = testId('sidebar-pinned-section')
      const pinnedRow = `${pinnedSection} ${row}`
      const pinButton = testId(`runtime-local-task-mark-${task.taskId}`)
      await control.command('hover', projectFirstRow)
      await control.command('clickWhenEnabled', `${projectTaskSortable} ${pinButton}`)
      await control.command('waitFor', pinnedRow, { visible: true, timeoutMs: uiTimeoutMs })
      await until(
        getTask,
        summary => summary?.pinned === true,
        'Pinning the ACP task did not persist in runtime.tasks.list',
        uiTimeoutMs
      )

      await restartDesktopApp()
      await control.command('clickWhenEnabled', testId('new-chat-button'))
      await projectMigration?.verifyRestart(control, migratedProjectId, capture)

      await control.command('waitFor', pinnedRow, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(
        (await getTask())?.pinned,
        true,
        'Restart must preserve the pinned state of the ACP task'
      )
      await control.command('hover', pinnedRow)
      await control.command('clickWhenEnabled', `${pinnedSection} ${pinButton}`)
      await control.command('waitFor', pinnedRow, { visible: false, timeoutMs: uiTimeoutMs })
      await until(
        getTask,
        summary => summary?.pinned === false,
        'Unpinning the ACP task did not persist in runtime.tasks.list',
        uiTimeoutMs
      )
      const projectItemButton = `${projectRow} ${testId('project-item-button')}`
      if (
        (await control.command('getAttribute', projectItemButton, { value: 'aria-expanded' })) !==
        'true'
      ) {
        await control.command('click', projectItemButton)
      }
      await control.command('waitFor', projectFirstRow, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', projectSecondRow, { visible: true, timeoutMs: uiTimeoutMs })
      await until(
        readProjectPairOrder,
        order => order.length === 2 && order[0] === firstRowTestId && order[1] === secondRowTestId,
        'Restart and unpin must preserve the manually dragged order of ACP tasks',
        uiTimeoutMs
      )
      const persistedOrder = await readProjectTasks()
      assert.ok(
        typeof persistedOrder.first?.sidebarOrder === 'number' &&
          typeof persistedOrder.second?.sidebarOrder === 'number' &&
          persistedOrder.first.sidebarOrder < persistedOrder.second.sidebarOrder,
        'Restart must preserve ACP sidebarOrder values in runtime.tasks.list'
      )

      await reopenRuntimeConversation(control, { taskId: task.taskId, row, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', ASSISTANT, { text: SOURCE_REPLY })
      await control.command('waitFor', divider, { text: MODEL_LABEL })
      await control.command('waitFor', ASSISTANT, { text: INITIAL_REPLY })
      await control.command(
        'waitFor',
        `${testId('model-selector-button')}[data-model-provider-id="${providerId}"]`,
        { text: MODEL_LABEL }
      )
      assert.deepEqual(
        storedMessages(),
        firstTurn,
        'Restart must preserve the same SQLite messages'
      )
      await send(control, RESUME)
      await control.command('waitFor', ASSISTANT, {
        text: RESUME_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      const resumedTask = await getTask()
      assert.equal(resumedTask.runtimeHandle?.providerInstanceId, providerId)
      assert.equal(resumedTask.runtimeHandle?.executorSession?.sessionId, sessionId)
      assert.deepEqual(
        await readSegments(),
        segments,
        'Continuation must not create another handoff'
      )
      await until(
        storedMessages,
        messages => storedConversationContains(messages, RESUME, RESUME_REPLY),
        'SQLite must append the resumed ACP turn under the original task ID',
        uiTimeoutMs
      )
      await capture('acp-conversation-04-resumed-history.png')

      await waitForWorkbenchDebugState(
        control,
        value => value.pane?.status?.canSendQueuedMessage === true,
        'The resumed ACP turn must finish before testing a pending switch with a message group'
      )
      await submitAcpMessageSequence(control, ALLOW, AFTER_APPROVAL, {
        verifyModes: true,
        handoffProviderId: customProviderId,
      })
      await control.command('waitFor', ACTIVE_APPROVAL, { timeoutMs: modelResponseTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${ACTIVE_APPROVAL} [data-testid="request-user-input-submit-button"]:enabled`
          )
        ),
        0,
        'The approval card must require an explicit decision'
      )
      await assert.rejects(access(allowedArtifact), { code: 'ENOENT' })
      const queue = await until(
        () => readAcpMessageQueue(control, task.taskId, uiTimeoutMs),
        snapshot => snapshot.headDelivered === true,
        'The ACP approval must acknowledge the first queued message',
        uiTimeoutMs
      )
      assert.deepEqual(
        queue.steps.map(step => step.content),
        [ALLOW, AFTER_APPROVAL]
      )
      const sequencePanel = testId('composer-message-sequence-queue')
      const [first, second] = queue.steps
      await control.command(
        'waitFor',
        `${sequencePanel} ${testId(`conversation-queue-row-${second.id}`)}`,
        { text: AFTER_APPROVAL }
      )
      await control.command(
        'waitFor',
        `${sequencePanel} ${testId(`conversation-queue-row-${first.id}`)}`,
        { visible: false }
      )
      assert.equal(afterApprovalRequests, 0, 'The queued follow-up must wait for approval')
      assert.equal((await getTask()).runtimeHandle?.executorSession?.sessionId, sessionId)
      await capture('acp-conversation-05-approval.png')
      await replyToApproval(control, true)
      await control.command('waitFor', ASSISTANT, {
        text: ALLOW_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(await readFile(allowedArtifact, 'utf8'), ARTIFACT_CONTENT)

      await control.command('waitFor', ASSISTANT, {
        text: AFTER_APPROVAL_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      await verifyAcpMessageSequence(
        control,
        executorHome,
        task.taskId,
        [
          [SOURCE, SOURCE_REPLY],
          [INITIAL, INITIAL_REPLY],
          [RESUME, RESUME_REPLY],
          [ALLOW, ALLOW_REPLY],
          [AFTER_APPROVAL, AFTER_APPROVAL_REPLY],
        ],
        uiTimeoutMs
      )
      assert.equal(afterApprovalRequests, 1)
      assert.equal((await getTask()).runtimeHandle?.executorSession?.sessionId, sessionId)
      await capture('acp-conversation-05-message-sequence.png')

      await send(control, DENY)
      await control.command('waitFor', ACTIVE_APPROVAL, { timeoutMs: modelResponseTimeoutMs })
      await replyToApproval(control, false)
      await control.command('waitFor', testId('pause-response-button'), { visible: false })
      await assert.rejects(access(deniedArtifact), { code: 'ENOENT' })

      await send(control, STOP)
      await control.command('waitFor', ASSISTANT, {
        text: 'The ACP model is streaming.',
        timeoutMs: modelResponseTimeoutMs,
      })
      await stopRuntimeResponse(control, { timeoutMs: uiTimeoutMs })
      await until(
        () => stoppedStream?.closed === true,
        Boolean,
        'The real ACP model connection did not close',
        uiTimeoutMs
      )
      await send(control, RECOVER)
      await control.command('waitFor', ASSISTANT, {
        text: RECOVERY_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      await capture('acp-conversation-06-recovered.png')

      try {
        await verifyPausedAcpSequence(control, task.taskId, pauseGroup, groupStarted, {
          uiTimeoutMs,
          modelResponseTimeoutMs,
        })
      } finally {
        sequenceGates.cleanup()
      }
      assert.equal((await getTask()).runtimeHandle?.executorSession?.sessionId, sessionId)

      await control.command('hover', row)
      await control.command('clickWhenEnabled', testId(`runtime-local-task-archive-${task.taskId}`))
      await control.command('waitFor', row, { visible: false })
      await control.command('hover', secondRow)
      await control.command(
        'clickWhenEnabled',
        testId(`runtime-local-task-archive-${secondTask.taskId}`)
      )
      await control.command('waitFor', secondRow, { visible: false })
      await waitForArchivedRuntimeTasks(
        () => requestExecutor(control, 'runtime.archived_conversations.list', {}, uiTimeoutMs),
        [task.taskId, secondTask.taskId],
        uiTimeoutMs
      )

      await verifyAntigravityAccountMenuQuota({
        control,
        executorHome,
        projectRow,
        resultDir,
        probeTimeoutMs: ACP_PROBE_SETTLE_MS,
        uiTimeoutMs,
        capture,
      })
    },
  }
}
