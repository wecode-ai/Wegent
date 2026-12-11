import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  submitAcpMessageSequence,
  verifyAcpMessageSequence,
} from '../modules/acp-message-sequence.mjs'
import {
  ANTIGRAVITY_MODEL,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_SECOND_MODEL,
  createAntigravityModelFixture,
} from '../modules/antigravity-model-fixture.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { verifyAcpCollaboration } from '../modules/local-issue-dispatch.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import {
  readPersistedRuntimeWorkTask,
  waitForArchivedRuntimeTasks,
} from '../modules/runtime-task-evidence.mjs'
import {
  selectRiskyCommandApproval,
  verifyShellCommandResult,
} from '../modules/risky-command-approval-flow.mjs'
import { ACTIVE_COMPOSER_SELECTOR, fetchJson } from '../modules/shared.mjs'
import {
  initializeFixtureAssistant,
  prepareStandInOnboardingFixture,
} from '../modules/stand-in-onboarding-fixture.mjs'
import {
  openStoryPrimary,
  STORY_CHAT,
  verifyAssistantDelivery,
} from '../modules/stand-in-source-story-evidence.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
  reopenRuntimeConversation,
  stopRuntimeResponse,
} from '../modules/workspace-flows.mjs'

const PROVIDER = 'antigravity'
const PROJECT = 'Antigravity native conversation'
const MODEL_MENU = testId('model-selector-menu')
const MODEL_PICKER = testId('model-selector-button')
const MODEL_OPTION = `${MODEL_MENU} [data-testid^="model-option-"][data-model-provider-id="${PROVIDER}"]`
const ASSISTANT = testId('message-assistant')
const STOP = testId('pause-response-button')
const APPROVAL = testId('request-user-input-question-__mcp_approval')

export function antigravityPrerequisites(env = process.env) {
  assert.equal(env.WEWORK_E2E_WITHOUT_CODEX, '1', 'Antigravity must run in the Codex-free package')
  const executable = env.WEWORK_E2E_ANTIGRAVITY_BINARY
  assert.ok(
    executable && isAbsolute(executable),
    'Set WEWORK_E2E_ANTIGRAVITY_BINARY to the installed executable'
  )
  return { executable }
}

function modelsFrom(catalog) {
  return catalog.models.filter(model => model.provider_instance_id === PROVIDER)
}

async function selectModel(control, scope, model, capture) {
  const trigger = scope ? `${scope} ${MODEL_PICKER}` : MODEL_PICKER
  await control.command('clickWhenEnabled', trigger)
  const optionId = 'acp:' + JSON.stringify([PROVIDER, model.model_id])
  const option = `${MODEL_OPTION}[data-testid=${JSON.stringify(`model-option-${optionId}`)}]`
  const toggle = testId('model-advanced-toggle')
  if (
    Number(await control.command('getElementCount', option, { visible: true })) === 0 &&
    Number(await control.command('getElementCount', toggle, { visible: true })) === 1
  ) {
    await control.command('clickWhenEnabled', toggle)
  }
  await control.command('waitFor', option)
  await control.command('scrollIntoView', option)
  await control.command('waitFor', option, { visible: true })
  const otherProviders = `${MODEL_MENU} [data-testid^="model-option-"]:not([data-model-provider-id="${PROVIDER}"])`
  if (!scope) {
    assert.equal(Number(await control.command('getElementCount', otherProviders)), 0)
  }
  await capture?.('antigravity-00-model-list.png')
  await control.command('clickWhenEnabled', option)
  const effort = model.model_family?.effort?.id
  if (effort) {
    const reasoning = testId('model-control-reasoning-' + effort)
    await control.command('waitFor', reasoning, { visible: true })
    await capture?.('antigravity-00-reasoning-options.png')
    await control.command('clickWhenEnabled', reasoning)
  }
  if (Number(await control.command('getElementCount', MODEL_MENU, { visible: true })) > 0) {
    await control.command('press', trigger, { key: 'Escape' })
  }
  assert.equal(
    await control.command('getAttribute', trigger, { value: 'data-model-provider-id' }),
    PROVIDER
  )
}

async function send(control, editor, button, prompt) {
  await control.command('fill', editor, { value: prompt })
  await control.command('clickWhenEnabled', button)
}

function replyPrompt(reply) {
  return `Reply with this exact token and use no tools: ${reply}`
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  modelResponseTimeoutMs,
  restartDesktopApp,
  uiTimeoutMs,
  workspacePath,
}) {
  const { executable } = antigravityPrerequisites()
  const modelFixture = createAntigravityModelFixture()
  let modelProxy
  let cloud
  return {
    supportsWithoutCodex: true,
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    requiresRemoteExecutor: false,
    backendEnv: {
      DB_INITIALIZATION_OWNER: 'rust',
      DB_AUTO_MIGRATE: 'true',
      ENVIRONMENT: 'development',
    },
    setCloudEnvironment(environment) {
      cloud = environment
    },
    handleHttp: modelFixture.handleHttp,
    diagnostics: () => ({ modelRequests: modelFixture.requests }),
    async prepareApp({ control }) {
      await access(executable, constants.X_OK)
      modelProxy = await new TransportFaultProxy(control.url).start()
      const directory = join(
        executorHome,
        'runtime-work',
        'antigravity-profiles',
        'default',
        'config'
      )
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'config.json'),
        JSON.stringify({
          gateway: {
            enabled: true,
            url: modelProxy.url + '/antigravity-model',
            apiKey: 'wework-antigravity-fixture',
            wireProtocol: 'openai',
          },
          models: {
            defaultModelId: ANTIGRAVITY_MODEL,
            list: ANTIGRAVITY_MODELS.map(modelId => ({
              modelId,
              maxTokens: 262_144,
              maxOutputTokens: 8192,
            })),
          },
        }),
        { mode: 0o600 }
      )
    },
    async cleanup() {
      await modelProxy?.stop()
    },
    async verify(control) {
      const capture = filename => captureScreenshot(control, filename)
      const rpc = (method, args = {}, timeout = uiTimeoutMs) =>
        requestExecutor(control, method, args, timeout)
      const provider = await rpc(
        'runtime.runner.acp_provider.save',
        {
          id: PROVIDER,
          kind: PROVIDER,
          executable,
        },
        25_000
      )
      assert.equal(provider.id, PROVIDER)
      assert.equal(
        provider.available,
        true,
        'The gateway profile must open a native ACP session without Google login'
      )
      const nativeModels = modelsFrom(await rpc('runtime.runner.catalog'))
      const ids = models => [...new Set(models.map(model => model.model_id))].sort()
      const before = ids(nativeModels)
      assert.deepEqual(before, [...ANTIGRAVITY_MODELS].sort())
      const model = nativeModels.find(row => row.model_id === ANTIGRAVITY_SECOND_MODEL)
      assert.ok(model, 'Antigravity must advertise the configured non-default model')
      await restartDesktopApp()
      const restarted = await until(
        () => rpc('runtime.runner.catalog'),
        catalog => modelsFrom(catalog).length > 0,
        'Antigravity models did not return after restart',
        uiTimeoutMs
      )
      assert.deepEqual(ids(modelsFrom(restarted)), before)

      await ensureExperimentalFeaturesEnabled(control)
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ name: PROJECT, path: workspacePath }),
      })
      await reloadMainWindow(control)
      const { projectId } = await waitForSingleProjectByTitle(
        control,
        PROJECT,
        'The Antigravity project was not visible',
        uiTimeoutMs
      )
      const project = testId(`project-row-${projectId}`)
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('waitFor', testId('local-runtime-initializer'), { visible: false })
      const tool = testId('workbench-harness-selector')
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model, capture)
      await capture('antigravity-01-tool-and-model.png')
      await selectRiskyCommandApproval(control, 'manual')

      const nonce = randomBytes(5).toString('hex')
      const leaf = `antigravity-stop-${nonce}.txt`
      const artifact = join(workspacePath, leaf)
      const sendTask = prompt =>
        send(control, ACTIVE_COMPOSER_SELECTOR, testId('send-message-button'), prompt)
      await sendTask(
        `Use one terminal command to create ${leaf} in the current project. Run precisely: printf '%s' 'ACP-STOP' > '${leaf}'. Do not use another tool.`
      )
      await control.command('waitFor', APPROVAL, { text: leaf, timeoutMs: modelResponseTimeoutMs })
      const { taskId } =
        currentRuntimeTaskFromDebugSnapshot(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        ) ?? {}
      assert.ok(taskId)
      const readHandle = id => readPersistedRuntimeWorkTask(executorHome, id)?.runtime_handle
      const handle = await until(
        () => readHandle(taskId),
        row => Boolean(row?.executorSession?.sessionId),
        'Antigravity native session was not stored',
        uiTimeoutMs
      )
      assert.equal(handle.providerInstanceId, PROVIDER)
      assert.equal(handle.executorSession.modelId, model.model_id)
      await assert.rejects(access(artifact), { code: 'ENOENT' })
      await capture('antigravity-02-pending-approval.png')
      const approvalCard = testId('request-user-input-card')
      const stopPendingResponse = approvalCard + ' ' + testId('request-user-input-pause-response')
      const cancelApproval = approvalCard + ' ' + testId('request-user-input-ignore-button')
      await control.command('waitFor', cancelApproval + ':enabled', { visible: true })
      await stopRuntimeResponse(control, {
        button: stopPendingResponse,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', APPROVAL, { visible: false })
      await assert.rejects(access(artifact), { code: 'ENOENT' })

      const reply = `ANTIGRAVITY_RESUME_${nonce}`
      await restartDesktopApp()
      await reopenRuntimeConversation(control, {
        taskId,
        row: testId(`runtime-local-task-open-${taskId}`),
        timeoutMs: uiTimeoutMs,
      })
      await sendTask(replyPrompt(reply))
      await control.command('waitFor', ASSISTANT, {
        text: reply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.equal(readHandle(taskId)?.executorSession?.sessionId, handle.executorSession.sessionId)
      await assert.rejects(access(artifact), { code: 'ENOENT' })
      await capture('antigravity-03-native-session-resumed.png')
      const row = testId('runtime-local-task-row-' + taskId)
      await control.command('hover', row)
      await control.command('clickWhenEnabled', testId('runtime-local-task-archive-' + taskId))
      await control.command('waitFor', row, { visible: false })
      await waitForArchivedRuntimeTasks(
        () => rpc('runtime.archived_conversations.list'),
        [taskId],
        uiTimeoutMs
      )

      const firstReply = `ANTIGRAVITY_SEQUENCE_FIRST_${nonce}`
      const secondReply = `ANTIGRAVITY_SEQUENCE_SECOND_${nonce}`
      const sequenceLeaf = `antigravity-sequence-${nonce}.txt`
      const sequenceArtifact = join(workspacePath, sequenceLeaf)
      const first = `Use one terminal command: printf '%s' '${firstReply}' > '${sequenceLeaf}'. After it finishes, reply with this exact token: ${firstReply}`
      const second = replyPrompt(secondReply)
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model)
      await selectRiskyCommandApproval(control, 'manual')
      await submitAcpMessageSequence(control, first, second)
      await control.command('waitFor', APPROVAL, {
        text: sequenceLeaf,
        timeoutMs: modelResponseTimeoutMs,
      })
      await assert.rejects(access(sequenceArtifact), { code: 'ENOENT' })
      const { taskId: sequenceTaskId } =
        currentRuntimeTaskFromDebugSnapshot(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        ) ?? {}
      assert.ok(sequenceTaskId)
      assert.notEqual(sequenceTaskId, taskId)
      const sequenceHandle = await until(
        () => readHandle(sequenceTaskId),
        row => Boolean(row?.executorSession?.sessionId),
        'The Antigravity message group did not create a native session',
        uiTimeoutMs
      )
      assert.equal(sequenceHandle.providerInstanceId, PROVIDER)
      const allowOption = testId('request-user-input-option-__mcp_approval-0') + ':enabled'
      const allow = `${testId('request-user-input-card')}:has(${APPROVAL}) ${allowOption}`
      await control.command('waitFor', allow)
      assert.match(await control.command('getText', allow), /Allow once|仅允许一次/i)
      await verifyShellCommandResult(control, {
        completionText: secondReply,
        allow,
        verifyBeforeApproval: () => assert.rejects(access(sequenceArtifact), { code: 'ENOENT' }),
        verifyExecuted: async () =>
          assert.equal(await readFile(sequenceArtifact, 'utf8'), firstReply),
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.ok(
        modelFixture.requests.some(
          request => request.marker === firstReply && request.toolResult === 'call_wework_shell'
        ),
        'The real shell result must return through the Antigravity gateway'
      )
      await verifyAcpMessageSequence(
        control,
        executorHome,
        sequenceTaskId,
        [
          [first, firstReply],
          [second, secondReply],
        ],
        uiTimeoutMs
      )
      assert.equal(
        readHandle(sequenceTaskId)?.executorSession?.sessionId,
        sequenceHandle.executorSession.sessionId
      )
      await capture('antigravity-03-message-sequence.png')

      await selectRiskyCommandApproval(control, 'automatic')
      const automaticLeaf = `antigravity-automatic-${nonce}.txt`
      const automaticReply = `ANTIGRAVITY_AUTOMATIC_${nonce}`
      await verifyShellCommandResult(control, {
        completionText: automaticReply,
        send: () =>
          sendTask(
            `Use one terminal command: printf '%s' '${automaticReply}' > '${automaticLeaf}'. After it finishes, reply with this exact token: ${automaticReply}`
          ),
        verifyExecuted: async () =>
          assert.equal(await readFile(join(workspacePath, automaticLeaf), 'utf8'), automaticReply),
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.ok(
        modelFixture.requests.some(
          request => request.marker === automaticReply && request.toolResult === 'call_wework_shell'
        ),
        'The automatically approved shell result must return through the Antigravity gateway'
      )

      assert.ok(cloud, 'The Antigravity assistant requires the real Backend fixture')
      const { id: userId } = await fetchJson(cloud.backendUrl + '/api/users/me', {
        headers: { Authorization: 'Bearer ' + cloud.authToken },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      assert.ok(deviceId, 'The signed desktop must expose its local execution device')
      await initializeFixtureAssistant(cloud.backendUrl, cloud.authToken, deviceId)
      await prepareStandInOnboardingFixture(control, cloud, uiTimeoutMs)
      await openStoryPrimary(control)
      await selectModel(control, STORY_CHAT, model)
      const assistantReply = `ANTIGRAVITY_ASSISTANT_${nonce}`
      await send(
        control,
        `${STORY_CHAT} ${testId('chat-message-input')}[contenteditable="true"]`,
        `${STORY_CHAT} ${testId('send-message-button')}`,
        replyPrompt(assistantReply)
      )
      const assistantTask = await verifyAssistantDelivery(control, {
        text: assistantReply,
        timeoutMs: modelResponseTimeoutMs,
        resolveTaskId: async () =>
          (await rpc('runtime.stand_in.conversation', { userId, resolveOnly: true }))
            .conversationTaskId,
        readTask: taskId => rpc('runtime.tasks.get', { taskId }),
        runtime: 'acp',
      })
      const assistantHandle = readHandle(assistantTask.taskId)
      assert.equal(assistantHandle?.providerInstanceId, PROVIDER)
      assert.ok(assistantHandle?.executorSession?.sessionId)
      await capture('antigravity-04-assistant.png')

      const issueReply = `ANTIGRAVITY_ISSUE_${nonce}`
      await verifyAcpCollaboration(control, {
        providerId: PROVIDER,
        model: model.model_id,
        timeoutMs: modelResponseTimeoutMs,
        agentName: 'Antigravity workspace agent',
        issuePrompt: 'Verify the real Antigravity collaboration execution',
        issueReply,
        issueDescription: replyPrompt(issueReply),
        capture: filename => capture(filename.replace('acp-conversation', 'antigravity')),
      })
      for (const marker of [reply, firstReply, secondReply, assistantReply, issueReply]) {
        assert.ok(
          modelFixture.requests.some(
            request => request.marker === marker && request.model === model.model_id
          ),
          'The selected Antigravity model did not reach the upstream for ' + marker
        )
      }
    },
  }
}
