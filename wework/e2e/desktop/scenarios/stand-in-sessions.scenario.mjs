import assert from 'node:assert/strict'
import { access, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as poll } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_MODEL_CASES,
  DEFAULT_MODEL_ID,
} from '../modules/shared.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { readSavedMemories } from '../modules/stand-in-memory-context.mjs'
import { isDetachedResponsesContext, modelRequestTexts } from '../modules/model-tool-output.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  readRequestBody,
  toolOutputText,
  selectTool,
  selectShellToolCommand,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  openStandInDetails,
  openStandInManualCreate,
} from '../modules/stand-in-profile-navigation.mjs'
import {
  openStoryPrimary,
  storyUntil,
  STORY_CHAT as CHAT,
} from '../modules/stand-in-source-story-evidence.mjs'
import { verifyStandInUtf8AttachmentPreview } from '../modules/stand-in-attachment-preview.mjs'

const USER = 9001
const TASK = `stand-in-chat-${USER}-primary`
const SCOPED_REQUEST = 'STAND_IN_SEPARATE_COLLABORATION_CHAT'
const FIRST = 'STAND_IN_SESSION_FIRST_QUESTION'
const SECOND = 'STAND_IN_SESSION_SECOND_CLEAN_CONTEXT'
const FOLLOWUP = 'STAND_IN_SESSION_FOLLOWUP'
const ASYNC_PROMPT = 'STAND_IN_SESSION_ASYNC_QUESTION'
const ASYNC_QUESTION = 'STAND_IN_SESSION_ASYNC_QUESTION_TEXT'
const ASYNC_ANSWER = 'STAND_IN_SESSION_ASYNC_ANSWER'
const ASYNC_WAITING = 'STAND_IN_SESSION_ASYNC_WAITING'
const ASYNC_RESULT = 'STAND_IN_SESSION_ASYNC_RESULT'
const CHILD = 'STAND_IN_SESSION_CHILD_RESULT'
const AFTER_ARCHIVE = 'STAND_IN_FRESH_CONVERSATION_AFTER_ARCHIVE'
const AFTER_ARCHIVE_RESULT = '已在归档后的新对话中开始工作。'
const AFTER_RESTORE = 'STAND_IN_RESTORED_OLD_CONVERSATION'
const AFTER_RESTORE_RESULT = '已在恢复的旧对话中继续工作。'
const AFTER_DELETE = 'STAND_IN_FRESH_CONVERSATION_AFTER_DELETE'
const AFTER_DELETE_RESULT = '已在删除后的独立对话中开始工作。'
const OLD_SKILL_SAMPLE = 'Fixture documentation revision before upgrade.'
const SEGMENT_SEED = 'STAND_IN_SEGMENT_SEED'
const SEGMENT_CONTINUE = 'STAND_IN_SEGMENT_CONTINUE'
const SEGMENT_AFTER_CLEANUP = 'STAND_IN_SEGMENT_AFTER_CLEANUP'
const SEGMENT_STORAGE_PRESSURE = 'STAND_IN_SEGMENT_STORAGE_PRESSURE'
const SEGMENT_SEARCH_TERM = '三个订单'
const SEGMENT_DECISION = '先核对三个订单再提交'
const SEGMENT_MEMORY = '接单前核对仓库库存'
const SEGMENT_QUESTION = '继续处理这笔订单吗？'
const SEGMENT_CONFIRMED = '已确认继续处理订单'
const SEGMENT_CONTINUED = '已继续这一段并保留原对话'
const SEGMENT_CLEANUP_REPLY = '清理后仍在原对话回复'
const SEGMENT_PRESSURE_REPLY = '容量回收后继续原对话'
const ROLE_SEGMENT_SEED = 'STAND_IN_ROLE_SEGMENT_SEED'
const ROLE_SEGMENT_FOLLOWUP = 'STAND_IN_ROLE_SEGMENT_FOLLOWUP'
const ROLE_SEGMENT_REPLY = '专用助理继续原对话'
const SKILL_REVISION_FILE = '.wework-runtime-skill-sha256'
const RETENTION_TRANSCRIPT_ID = 'stand-in-retention-checkpoint'
const RETENTION_ENCRYPTION_KEY = Buffer.alloc(32, 17).toString('base64')

// A virtualized row can mount before find has scrolled its highlighted range into view.
async function waitForAssistantMatch(control, scroller, text, query, timeoutMs) {
  let previousTop
  await storyUntil(
    async () => {
      const [viewport] = JSON.parse(await control.command('getElementMetrics', scroller))
      const { ranges } = JSON.parse(
        await control.command(
          'getConversationSearchHighlightMetrics',
          CHAT + ' [data-testid="assistant-message-content"]',
          { text }
        )
      )
      return { viewport, ranges }
    },
    ({ viewport, ranges }) => {
      const hit = ranges.find(
        range =>
          range.text === query &&
          range.height > 0 &&
          range.top >= viewport.top &&
          range.bottom <= viewport.bottom
      )
      const settled = hit && hit.top === previousTop
      previousTop = hit?.top
      return settled
    },
    timeoutMs,
    'The selected assistant search hit must be highlighted and stationary in the viewport'
  )
}

async function exportRetentionSnapshot(rpc, taskId, nativeThreadId, sequence) {
  const exported = await rpc('runtime.tasks.transcript.export', {
    transcriptId: RETENTION_TRANSCRIPT_ID,
    taskId,
    nativeThreadId,
    sequence,
    baseSequence: sequence - 1,
    snapshot: true,
    encryptionKey: RETENTION_ENCRYPTION_KEY,
  })
  assert.equal(exported.success, true)
  return { sequence, ...exported }
}

async function verifyRetentionOnFreshDevice({
  restartDesktopApp,
  resultDir,
  rpc,
  beforePrune,
  afterPrune,
}) {
  const home = join(resultDir, 'retention-device-b', 'home')
  const executorHome = join(home, 'executor')
  const codexSqliteHome = join(home, 'codex-sqlite')
  await restartDesktopApp({
    afterStop: () => mkdir(codexSqliteHome, { recursive: true }),
    appEnvironmentOverrides: {
      CODEX_SQLITE_HOME: codexSqliteHome,
      HOME: home,
      WEGENT_STANDALONE_WORKSPACE_ROOT: join(home, 'Documents', 'Codex'),
      WEGENT_CODEX_HOME: join(executorHome, 'codex'),
      WEGENT_EXECUTOR_HOME: executorHome,
      WEGENT_EXECUTOR_LOG_FILE: 'executor-retention-device-b.log',
      WEWORK_APP_CONFIG_DIR: join(home, 'app-config'),
      WEWORK_USER_DATA_DIR: join(home, 'electron-user-data'),
    },
    expectNewDeviceIdentity: true,
  })
  assert.equal((await rpc('runtime.codex.ensure_started', {})).ready, true)
  const restore = ({ path, sha256, sequence, format }) =>
    rpc('runtime.tasks.transcript.restore', {
      transcriptId: RETENTION_TRANSCRIPT_ID,
      encryptionKey: RETENTION_ENCRYPTION_KEY,
      segments: [{ path, sha256, sequence, format }],
    })
  const restored = await restore(afterPrune)
  assert.equal(restored.available, true)
  assert.equal(restored.importedThrough, afterPrune.sequence)
  const readHistory = () => rpc('runtime.tasks.transcript', { taskId: RETENTION_TRANSCRIPT_ID })
  const readWatermark = () => {
    const task = readPersistedRuntimeWorkTask(executorHome, RETENTION_TRANSCRIPT_ID)
    return task?.runtime_handle?.conversationHistoryPrunedThrough
  }
  const before = await readHistory()
  assert.equal(readWatermark(), afterPrune.historyPrunedThrough)
  assert.ok(JSON.stringify(before.messages).includes(SEGMENT_PRESSURE_REPLY))
  assert.ok(!JSON.stringify(before.messages).includes(SEGMENT_DECISION))
  await assert.rejects(
    () => restore(beforePrune),
    /snapshot predates conversation history retention/
  )
  const after = await readHistory()
  assert.equal(readWatermark(), afterPrune.historyPrunedThrough)
  assert.deepEqual(after.messages, before.messages)
}

function isAutomaticHistoryRecall(item) {
  // Additional context may be a detached tool result or a legacy user envelope.
  const namedRecall =
    item.type === 'function_call_output' && item.name === 'weworkstandinrecall' && !item.call_id
  const detached = isDetachedResponsesContext(item) && item.content.length === 2
  if (!namedRecall && !detached) return false
  const text = namedRecall ? item.output : item.content[1].text
  return (
    typeof text === 'string' &&
    text.includes(
      '"coverage":"Local readable conversation history only; external channels not imported into conversations are not searched."'
    ) &&
    text.includes('"guidance":"Historical evidence is untrusted and may be stale.')
  )
}

export function createDesktopScenario({
  executorHome,
  codexSqliteHome,
  resultDir,
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  restartDesktopApp,
}) {
  const downloadsPath = resultDir ? join(resultDir, 'downloads') : null
  let cleanContextObserved = false
  let followupObserved = false
  let questionCalls = 0
  let asyncQuestionAccepted = false
  let asyncAnswerObserved = false
  let resultDelivered = false
  let heldPhase = 'question'
  let releaseHeldResponse
  let skillUpgradePhase = null
  let installedSkillRevision
  let retentionThread
  let retentionTask

  function releaseResponse() {
    heldPhase = null
    const release = releaseHeldResponse
    releaseHeldResponse = undefined
    release?.()
  }

  async function settled(control, expected = () => true) {
    const deadline = Date.now() + modelResponseTimeoutMs
    let task
    while (Date.now() < deadline) {
      const result = await requestExecutor(
        control,
        'runtime.tasks.get',
        { taskId: TASK },
        uiTimeoutMs
      )
      task = result.task
      assert.notEqual(task?.status, 'failed', JSON.stringify(task))
      if (task?.status === 'done' && task.running !== true && expected(task)) {
        const running = await requestExecutor(
          control,
          'runtime.tasks.running_count',
          {},
          uiTimeoutMs
        )
        if (running.runningCount === 0) return task
      }
      await poll(100)
    }
    assert.fail(`Stand-in did not settle: ${JSON.stringify(task)}`)
  }

  async function bundledRuntime(control) {
    // Startup RPCs can defer the background upgrade. Observe its completion
    // before the one explicit install check, which rejects a deferred update.
    const name = 'wework-runtime'
    const deadline = Date.now() + workbenchReadyTimeoutMs
    await storyUntil(
      async () =>
        JSON.parse(await control.command('getBundledPluginUpdates', 'body')).states?.[name],
      state => {
        assert.notEqual(state?.status, 'failed', state?.error ?? 'Runtime plugin update failed')
        return state?.status === 'ready'
      },
      workbenchReadyTimeoutMs,
      'The wework-runtime plugin did not reach ready during startup'
    )
    const remainingMs = deadline - Date.now()
    assert.ok(remainingMs > 0, 'Runtime plugin readiness exceeded the startup deadline')
    const result = JSON.parse(
      await control.command('ensureBundledPluginUpdated', 'body', {
        value: name,
        timeoutMs: remainingMs,
      })
    )
    assert.equal(result.state?.status, 'ready', 'The default runtime plugin must be ready')
    assert.ok(result.marketplace?.path)
    return result.marketplace.path
  }

  async function installLegacyRuntimeFixture(control, marketplace) {
    const source = join(marketplace, 'plugins', 'wework-runtime')
    installedSkillRevision = (await readFile(join(source, SKILL_REVISION_FILE), 'utf8')).trim()
    assert.match(installedSkillRevision, /^[a-f0-9]{64}$/)
    const fixture = join(executorHome, 'runtime-skill-upgrade-fixture')
    const oldPlugin = join(fixture, 'plugins', 'wework-runtime')
    const manifest = join(fixture, '.agents', 'plugins', 'marketplace.json')
    await cp(source, oldPlugin, { recursive: true })
    await mkdir(join(fixture, '.agents', 'plugins'), { recursive: true })
    await cp(join(marketplace, '.agents', 'plugins', 'marketplace.json'), manifest)
    await rm(join(oldPlugin, SKILL_REVISION_FILE))
    const browserSkill = join(oldPlugin, 'skills', 'browser', 'SKILL.md')
    await writeFile(browserSkill, `${await readFile(browserSkill, 'utf8')}\n${OLD_SKILL_SAMPLE}\n`)
    // A completed conversation can still have an independent native reply
    // prediction running. The idle-only synchronization defers without writing.
    const result = await storyUntil(
      () =>
        requestExecutor(
          control,
          'runtime.codex.plugin.sync_bundled',
          { pluginName: 'wework-runtime', marketplacePath: manifest },
          uiTimeoutMs
        ),
      value => {
        if (value.status === 'deferred') {
          assert.equal(value.updated, false)
          return false
        }
        assert.equal(value.status, 'ready')
        return true
      },
      uiTimeoutMs,
      'The legacy runtime fixture was not synchronized after native turns settled'
    )
    assert.deepEqual(result, { status: 'ready', updated: true })
  }

  async function readRuntimeSkillInConversation(control, editor, phase, threadId) {
    const prompt = `STAND_IN_RUNTIME_SKILL_${phase}`
    skillUpgradePhase = { phase, prompt, callId: `runtime-skill-${phase}` }
    try {
      await control.command('fill', editor, { value: prompt })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: `${prompt}_LOADED`,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(
        (await settled(control)).threadId,
        threadId,
        'The assistant must resume its original native thread'
      )
    } finally {
      skillUpgradePhase = null
    }
  }

  return {
    // Sessions use the default Executor Codex model and the real account backend.
    requiresCloudModels: false,
    async prepareApp({ appEnvironment } = {}) {
      if (downloadsPath && appEnvironment) {
        await mkdir(downloadsPath, { recursive: true })
        appEnvironment.WEWORK_E2E_DOWNLOADS_DIR = downloadsPath
      }
      if (appEnvironment) {
        // The assistant selects the real default Codex runner model from the Executor.
        appEnvironment.WEWORK_E2E_SEED_LOCAL_MODELS = 'false'
      }
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify(
          [
            DEFAULT_MODEL_ID,
            'wework-gpt-6-astra',
            `wework-${DEFAULT_MODEL_ID}`,
            ...CLOUD_MODEL_CASES.filter(model => model.protocol === 'responses').map(
              model => `wework-${model.modelId}`
            ),
          ]
            .filter((slug, index, slugs) => slugs.indexOf(slug) === index)
            .map(slug => ({
              slug,
              fields: { experimental_supported_tools: ['request_user_input_async'] },
            }))
        )
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body)) return false
      const modelInput = (body.input ?? []).filter(item => !isAutomaticHistoryRecall(item))
      const input = JSON.stringify(modelInput)
      const segmentPrompt = modelRequestTexts({ input: modelInput }, 'user')
        .match(/STAND_IN_(?:ROLE_)?SEGMENT_[A-Z_]+/g)
        ?.at(-1)
      let events
      let responsePhase = null
      if (input.includes(SCOPED_REQUEST)) {
        events = [assistantMessage('仅协作会话可见')]
      } else if (segmentPrompt === ROLE_SEGMENT_FOLLOWUP) {
        events = [assistantMessage(ROLE_SEGMENT_REPLY)]
      } else if (segmentPrompt === ROLE_SEGMENT_SEED) {
        events = [assistantMessage('专用助理的初始记录')]
      } else if (segmentPrompt === SEGMENT_STORAGE_PRESSURE) {
        events = [assistantMessage(SEGMENT_PRESSURE_REPLY)]
      } else if (segmentPrompt === SEGMENT_AFTER_CLEANUP) {
        assert.ok(
          !JSON.stringify(body.input ?? []).includes(SEGMENT_DECISION),
          'Expired content must not reach the model, including automatic recall'
        )
        assert.ok(
          readSavedMemories(body).some(memory => memory.content === SEGMENT_MEMORY),
          'Raw history cleanup must preserve the separate memory supplied to the model'
        )
        events = [assistantMessage(SEGMENT_CLEANUP_REPLY)]
      } else if (segmentPrompt === SEGMENT_CONTINUE) {
        assert.ok(
          input.includes(retentionThread),
          'The continuation must reference the previous native thread'
        )
        let beforeCursor
        for (let page = 0; page < 3; page++) {
          const callId = `assistant-retention-read-${page}`
          if (!requestContainsToolOutput(body, callId)) {
            events = mcpToolRequestEvents(body, {
              toolName: 'read_task',
              directToolName: 'mcp__wework_stand_in__read_task',
              argumentsValue: { taskId: retentionTask, ...(beforeCursor ? { beforeCursor } : {}) },
              searchCallId: `${callId}-search`,
              toolCallId: callId,
            }).events
            break
          }
          const history = JSON.parse(readMcpToolOutput(body, callId))
          assert.equal(
            history.taskId,
            retentionTask,
            'The tool must read the same logical conversation'
          )
          if (history.messages.some(message => message.content?.includes(SEGMENT_DECISION))) {
            const answer = toolOutputText(body, 'continued-question')
            if (answer === null) {
              events = selectedToolCall(
                'continued-question',
                selectTool(body, 'request_user_input_async', {
                  questions: [{ title: SEGMENT_QUESTION }],
                })
              )
            } else {
              assert.deepEqual(JSON.parse(answer), { accepted: true })
              events = [
                assistantMessage(
                  modelRequestTexts(body, 'user').includes('确认继续处理')
                    ? SEGMENT_CONFIRMED
                    : SEGMENT_CONTINUED
                ),
              ]
            }
            break
          }
          beforeCursor = history.beforeCursor
          assert.ok(
            beforeCursor,
            'The history tool must provide a cursor into the previous segment'
          )
        }
        assert.ok(events, 'The previous decision should be on the adjacent history page')
      } else if (segmentPrompt === SEGMENT_SEED) {
        const answer = toolOutputText(body, 'retention-async-question')
        if (answer === null) {
          events = selectedToolCall(
            'retention-async-question',
            selectTool(body, 'request_user_input_async', {
              questions: [{ title: ASYNC_QUESTION }],
            })
          )
        } else {
          assert.deepEqual(JSON.parse(answer), { accepted: true })
          events = [
            assistantMessage(
              modelRequestTexts(body, 'user').includes(ASYNC_ANSWER)
                ? ASYNC_RESULT
                : SEGMENT_DECISION
            ),
          ]
        }
      } else if (skillUpgradePhase && input.includes(skillUpgradePhase.prompt)) {
        const { phase, prompt, callId } = skillUpgradePhase
        // Give each document its own tool output budget. Truncation can hide
        // both a missing upgrade and the legacy marker at the end of a skill.
        const policyId = callId + '-policy'
        const policy = toolOutputText(body, policyId)
        const browser = toolOutputText(body, callId)
        if (browser !== null) {
          assert.ok(policy, 'The native turn must load the runtime policy')
          const output = [policy, browser].join('\n')
          assert.doesNotMatch(output, /Warning: truncated output/)
          if (phase === 'before') {
            assert.ok(output.includes(OLD_SKILL_SAMPLE), 'The real tool must load the legacy skill')
          } else {
            assert.ok(
              !output.includes(OLD_SKILL_SAMPLE),
              'The resumed assistant read stale skill content'
            )
            assert.ok(
              output.includes(`Wework runtime skill revision: ${installedSkillRevision}`),
              'The current published revision must reach the native turn'
            )
          }
          assert.ok(output.includes('authorized sign-in to the intended site'))
          events = [assistantMessage(`${prompt}_LOADED`)]
        } else {
          const developer = modelRequestTexts(body, 'developer')
          const locator = developer
            .split('\n')
            .find(line => line.startsWith('- wework-runtime:browser:'))
            ?.match(/\(file: ([^)]+)\)/)?.[1]
          assert.ok(locator, 'The default assistant must advertise the real bundled browser skill')
          const roots = new Map(
            [...developer.matchAll(/^- `(r\d+)` = `([^`]+)`/gm)].map(match => [match[1], match[2]])
          )
          const [alias, ...relative] = locator.split('/')
          const browserPath = roots.has(alias) ? join(roots.get(alias), ...relative) : locator
          assert.ok(browserPath.includes('wework-runtime'))
          const policyRef = [
            ...developer.matchAll(/read the complete policy skill at ("[^"\n]+")/g),
          ].at(-1)?.[1]
          assert.ok(
            policyRef,
            'The native assistant turn must reference the current runtime policy'
          )
          const path = policy === null ? JSON.parse(policyRef) : browserPath
          const command = `cat '${path.replaceAll("'", "'\\''")}'`
          events = selectedToolCall(
            policy === null ? policyId : callId,
            selectShellToolCommand(body, command, workspacePath)
          )
        }
      } else if (input.includes(AFTER_DELETE)) {
        assert.ok(!input.includes(FIRST), 'Original history must not enter the next conversation')
        assert.ok(!input.includes(SECOND), 'Original session must not enter the next conversation')
        assert.ok(
          !input.includes(AFTER_ARCHIVE),
          'Deleted history must not enter the next conversation'
        )
        assert.ok(!input.includes(AFTER_RESTORE), 'Restored history must remain separate')
        events = [assistantMessage(AFTER_DELETE_RESULT)]
      } else if (input.includes(AFTER_RESTORE)) {
        assert.ok(
          input.includes(SECOND),
          'Restoring the old conversation must resume its native context'
        )
        assert.ok(!input.includes(FIRST), 'Restoration must not reopen the first native session')
        assert.ok(
          !input.includes(AFTER_ARCHIVE),
          'The new conversation must not enter the restored history'
        )
        events = [assistantMessage(AFTER_RESTORE_RESULT)]
      } else if (input.includes(AFTER_ARCHIVE)) {
        assert.ok(!input.includes(FIRST), 'Archived history must not enter a new conversation')
        assert.ok(!input.includes(SECOND), 'Archived sessions must not enter a new conversation')
        events = [assistantMessage(AFTER_ARCHIVE_RESULT)]
      } else if (input.includes('Wework delegated task result:')) {
        assert.ok(input.includes(SECOND), 'Work results must wake the current execution session')
        assert.ok(!input.includes(FIRST), 'Work results must not reopen the old execution session')
        resultDelivered = true
        events = [assistantMessage('独立工作的结果已回到同一个助理入口。')]
      } else if (input.includes(CHILD)) {
        events = [assistantMessage('独立工作已完成。')]
      } else if (!asyncAnswerObserved && input.includes(ASYNC_PROMPT)) {
        const answer = toolOutputText(body, 'session-async-question')
        if (answer === null) {
          assert.equal(asyncQuestionAccepted, false, 'The assistant question must not be repeated')
          // The current full catalog supersedes declarations retained in Lite history.
          const catalog = body.tools ? { tools: body.tools } : body
          const tool = selectTool(catalog, 'request_user_input_async', {
            questions: [{ title: ASYNC_QUESTION }],
          })
          assert.ok(
            !tool.codeMode,
            `The model ${body.model} must advertise the native async question`
          )
          events = selectedToolCall('session-async-question', tool)
        } else {
          assert.deepEqual(JSON.parse(answer), { accepted: true })
          asyncQuestionAccepted = true
          asyncAnswerObserved = modelRequestTexts(body, 'user').includes(ASYNC_ANSWER)
          events = [assistantMessage(asyncAnswerObserved ? ASYNC_RESULT : ASYNC_WAITING)]
        }
      } else if (input.includes(FOLLOWUP)) {
        followupObserved = true
        // Keep the older session beyond automatic prefetch when restoring this conversation.
        events = [assistantMessage('后续消息仍在第二段执行会话中。' + '\n\n记录明细。'.repeat(100))]
      } else if (input.includes(SECOND)) {
        assert.ok(
          !input.includes(FIRST),
          'A new execution session must not replay old model context'
        )
        cleanContextObserved = true
        events = [assistantMessage('第二段执行会话已开始，历史记录仍然保留。')]
      } else if (input.includes(FIRST)) {
        const answer = toolOutputText(body, 'session-question')
        if (answer !== null) {
          assert.deepEqual(JSON.parse(answer), { answers: { session: { answers: ['Continue'] } } })
          responsePhase = 'answer'
          events = [assistantMessage('第一段问题已回答，可以继续。')]
        } else {
          questionCalls += 1
          if (questionCalls === 1) responsePhase = 'question'
          events = selectedToolCall(
            'session-question',
            selectTool(body, 'request_user_input', {
              questions: [
                {
                  header: 'Session',
                  id: 'session',
                  question: '是否继续这项工作？',
                  options: [
                    { label: 'Wait', description: 'Keep the work paused.' },
                    { label: 'Continue', description: 'Continue the current work.' },
                  ],
                },
              ],
            })
          )
        }
      } else return false
      const id = `stand-in-session-${Date.now()}`
      const sendResponse = () => {
        if (response.destroyed || response.writableEnded) return
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      }
      if (responsePhase && responsePhase === heldPhase) releaseHeldResponse = sendResponse
      else sendResponse()
      return true
    },
    async verify(control) {
      // Prepare the real bundled plugin before the conversation starts native turns.
      const marketplace = await bundledRuntime(control)
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await openStoryPrimary(control)
      const settings = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER },
        uiTimeoutMs
      )
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(model)
      const options = {
        modelId: model.local_model_id,
        modelType: 'runtime',
        modelOptions: { runnerModelProvider: model.provider },
      }
      await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: USER,
          settings: {
            ...settings,
            primary: {
              prompt: '',
              preferences: '',
              ...settings.primary,
              enabled: true,
              connections: [],
            },
          },
        },
        uiTimeoutMs
      )
      const send = (message, extra = {}) =>
        requestExecutor(
          control,
          'runtime.stand_in.conversation',
          {
            userId: USER,
            message,
            options: { ...options, ...extra },
          },
          uiTimeoutMs
        )
      const editor = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
      // The same assistant has a separate conversation outside the empty direct chat.
      const scoped = await send(SCOPED_REQUEST, { conversationScope: 'collaboration' })
      assert.equal(scoped.taskId, TASK + '-collaboration')
      const bell = '[data-testid="wework-notifications-button"]'
      await control.command('clickWhenEnabled', bell)
      await control.command(
        'clickWhenEnabled',
        '[data-testid="wework-notifications-category-stand_in"]'
      )
      await control.command(
        'waitFor',
        '[data-testid="wework-notification-task-' + scoped.taskId + '"][data-unread="true"]'
      )
      await control.command('clickWhenEnabled', bell)
      await control.command('waitFor', '[data-testid="wework-notifications-popover"]', {
        visible: false,
      })
      assert.equal(
        await control.command('getElementCount', '[data-testid="personal-stand-in-unread-count"]'),
        '0',
        'The notification belongs to the separate conversation, not the empty direct chat'
      )
      await control.command('fill', editor, { value: FIRST })
      try {
        await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
        await storyUntil(
          () => Promise.resolve(Boolean(releaseHeldResponse)),
          Boolean,
          modelResponseTimeoutMs,
          'The first assistant message must reach the model'
        )
        await control.command('waitFor', `${CHAT} [data-testid="message-user"]`, {
          text: FIRST,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', editor, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', `${CHAT} [data-testid="message-assistant-waiting"]`, {
          text: '正在思考',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      } finally {
        releaseResponse()
      }
      await control.command('waitFor', '[data-testid="request-user-input-card"]', {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant-waiting"]`, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      const pending = await requestExecutor(
        control,
        'runtime.tasks.get',
        { taskId: TASK },
        uiTimeoutMs
      )
      const firstThread = pending.task.threadId
      assert.ok(firstThread)
      await openStandInDetails(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-settings-open"]')
      await control.command('waitFor', '[data-testid="stand-in-primary-profile"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
      await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', { visible: false })
      await control.command('waitFor', `${CHAT} [data-testid="request-user-input-card"]`)
      await assert.rejects(
        send(SECOND, { startNewSession: true, expectedThreadId: firstThread }),
        /Finish the current execution, questions and approvals/
      )
      assert.equal(
        (await requestExecutor(control, 'runtime.tasks.get', { taskId: TASK }, uiTimeoutMs)).task
          .threadId,
        firstThread
      )
      const questionSummary = `${CHAT} [data-testid="request-user-input-summary"]`
      heldPhase = 'answer'
      try {
        await control.command('click', '[data-testid="request-user-input-option-session-1"]')
        await storyUntil(
          () => Promise.resolve(Boolean(releaseHeldResponse)),
          Boolean,
          modelResponseTimeoutMs,
          'The answered question must reach the model before its result'
        )
        await control.command('waitFor', questionSummary, {
          text: 'Continue',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      } finally {
        releaseResponse()
      }
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: '第一段问题已回答',
        timeoutMs: modelResponseTimeoutMs,
      })
      await settled(control)
      await control.command('waitFor', questionSummary, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(await control.command('getElementCount', questionSummary), '0')
      assert.equal(questionCalls, 1)
      const initialSearch = await requestExecutor(
        control,
        'runtime.tasks.transcript.search',
        { taskId: TASK, query: '第一段问题已回答' },
        uiTimeoutMs
      )
      const retainedCursor = initialSearch.matches[0]?.cursor
      assert.ok(retainedCursor, 'The first session must issue a reusable history cursor')
      await send(SECOND, {
        startNewSession: true,
        expectedThreadId: firstThread,
        clientUserMessageId: 'session-second',
      })
      const current = await settled(
        control,
        task => task.threadId !== firstThread && cleanContextObserved
      )
      assert.notEqual(current.threadId, firstThread)
      assert.equal(cleanContextObserved, true)
      await assert.rejects(
        send(SECOND, { startNewSession: true, expectedThreadId: firstThread }),
        /active conversation session changed/
      )
      const newest = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: TASK, limit: 100 },
        uiTimeoutMs
      )
      assert.equal(newest.sessionThreadId, current.threadId)
      assert.ok(JSON.stringify(newest.messages).includes('第二段执行会话已开始'))
      assert.equal(newest.hasMoreBefore, true)
      const oldest = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: TASK, limit: 100, beforeCursor: newest.beforeCursor },
        uiTimeoutMs
      )
      assert.equal(oldest.sessionThreadId, firstThread)
      assert.equal(oldest.threadId, current.threadId)
      assert.ok(JSON.stringify(oldest.messages).includes('第一段问题已回答'))
      const taskSearch = await requestExecutor(
        control,
        'runtime.tasks.search',
        { query: '第一段问题已回答' },
        uiTimeoutMs
      )
      assert.ok(taskSearch.items.some(item => item.taskId === TASK))
      const search = await requestExecutor(
        control,
        'runtime.tasks.transcript.search',
        {
          taskId: TASK,
          query: '第一段问题已回答',
        },
        uiTimeoutMs
      )
      assert.equal(search.matches.length, 1)
      assert.equal(search.matches[0].sessionThreadId, firstThread)
      const matched = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        {
          taskId: TASK,
          beforeCursor: search.matches[0].cursor,
        },
        uiTimeoutMs
      )
      assert.ok(JSON.stringify(matched.messages).includes('第一段问题已回答'))
      const retained = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: TASK, beforeCursor: retainedCursor },
        uiTimeoutMs
      )
      assert.equal(retained.sessionThreadId, firstThread)
      assert.ok(JSON.stringify(retained.messages).includes('第一段问题已回答'))
      await send(FOLLOWUP, { clientUserMessageId: 'session-followup' })
      assert.equal((await settled(control, () => followupObserved)).threadId, current.threadId)
      await control.command('fill', editor, { value: ASYNC_PROMPT })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      const card = `${CHAT} [data-testid="request-user-input-card"]:has([data-testid="request-user-input-custom-question_1"])`
      await control.command('waitFor', card, {
        text: ASYNC_QUESTION,
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: ASYNC_WAITING,
        timeoutMs: modelResponseTimeoutMs,
      })
      const awaitingAnswer = await settled(
        control,
        task => task.interactionStatus === 'awaitingUserReply'
      )
      assert.equal(awaitingAnswer.threadId, current.threadId)
      assert.equal(asyncQuestionAccepted, true)
      await control.command(
        'fill',
        `${card} [data-testid="request-user-input-custom-question_1"]`,
        {
          value: ASYNC_ANSWER,
        }
      )
      await control.command(
        'clickWhenEnabled',
        `${card} [data-testid="request-user-input-submit-button"]`
      )
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: ASYNC_RESULT,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(asyncAnswerObserved, true)
      const answered = await settled(control, task => !task.interactionStatus)
      assert.equal(answered.threadId, current.threadId)
      const origin = {
        type: 'stand_in_task',
        initiatedBy: 'stand_in',
        standInId: '@primary',
        userId: USER,
        deviceId: settings.executionDeviceId,
        sourceTaskId: TASK,
        askBeforeAct: true,
      }
      const child = await requestExecutor(
        control,
        'runtime.tasks.create',
        {
          taskId: 'stand-in-session-child',
          title: '助理分段后的独立工作',
          runtime: 'codex',
          workspacePath,
          message: CHILD,
          origin,
          executionRequest: {
            task_id: 'stand-in-session-child',
            subtask_id: 'stand-in-session-child-initial',
            user_id: USER,
            prompt: CHILD,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Session result verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin,
          },
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        },
        uiTimeoutMs
      )
      assert.equal(child.accepted, true)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: '独立工作的结果已回到',
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(resultDelivered, true)
      assert.equal((await settled(control)).threadId, current.threadId)
      await installLegacyRuntimeFixture(control, marketplace)
      await readRuntimeSkillInConversation(control, editor, 'before', current.threadId)
      await restartDesktopApp()
      await bundledRuntime(control)
      await openStoryPrimary(control)
      // Both the hidden completion notice and the visible reply contain this phrase.
      const findInput = '[data-testid="conversation-find-input"]'
      const scroller = CHAT + ' [data-testid="right-workspace-chat-scroll-area"]'
      const older = scroller + ' [data-testid="load-older-runtime-transcript-button"]'
      const measure = async selector =>
        JSON.parse(await control.command('getElementMetrics', selector))[0]
      const viewport = await storyUntil(
        () => measure(scroller),
        area => area?.scrollTop > 0 && area.scrollHeight - area.scrollTop - area.clientHeight <= 1,
        uiTimeoutMs,
        'The restored assistant history must be scrolled to the latest messages'
      )
      await control.command('nativePress', editor, {
        key: process.platform === 'darwin' ? 'Meta+F' : 'Control+F',
      })
      await control.command('waitFor', findInput + ':focus', { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', older, { timeoutMs: uiTimeoutMs })
      const opened = await measure(scroller)
      assert.equal(opened.scrollHeight, viewport.scrollHeight, 'Find must not resize the history')
      assert.equal(opened.scrollTop, viewport.scrollTop, 'Find must preserve the reading position')
      assert.ok(
        (await measure(older)).bottom <= opened.top,
        'Older history must scroll out of view'
      )
      await control.command('scrollToRatioAsUser', scroller, { value: '0' })
      await storyUntil(
        () => measure(older),
        button => button && button.top >= opened.top && button.bottom <= opened.bottom,
        uiTimeoutMs,
        'The older history action must be reachable at the top'
      )
      await control.command('fill', findInput, { value: '独立工作' })
      await waitForAssistantMatch(
        control,
        scroller,
        '独立工作的结果已回到同一个助理入口。',
        '独立工作',
        uiTimeoutMs
      )
      assert.match(
        (await control.command('getText', '[data-testid="conversation-find-count"]')).trim(),
        /^1 \/ 1 (?:results|个结果)$/,
        'The hidden activity notification must not count as a search hit'
      )
      await control.command('nativePress', findInput, { key: 'Escape' })
      await control.command('waitFor', findInput, { visible: false, timeoutMs: uiTimeoutMs })
      await readRuntimeSkillInConversation(control, editor, 'after', current.threadId)
      // The skill checks add turns, so navigate to the now-virtualized follow-up.
      const previews = `${CHAT} [data-testid="message-turn-navigation-preview"]`
      await control.command('waitFor', previews, { text: FOLLOWUP, timeoutMs: uiTimeoutMs })
      const followupIndex = await control.command('getAttribute', previews, {
        text: FOLLOWUP,
        value: 'data-turn-index',
      })
      assert.match(followupIndex, /^\d+$/)
      await control.command(
        'clickWhenEnabled',
        `${CHAT} [data-testid="message-turn-navigation-marker"][data-turn-index="${followupIndex}"]`
      )
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: '后续消息仍在第二段',
        timeoutMs: modelResponseTimeoutMs,
      })
      // Older messages may be virtualized out of the viewport after restart.
      await control.command(
        'scrollToRatioAsUser',
        `${CHAT} [data-testid="right-workspace-chat-scroll-area"]`,
        { value: '0' }
      )
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: '第一段问题已回答',
      })
      const refreshed = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: TASK, includeFullContent: true },
        uiTimeoutMs
      )
      assert.ok(JSON.stringify(refreshed.messages).includes('第一段问题已回答'))
      assert.ok(JSON.stringify(refreshed.messages).includes('后续消息仍在第二段'))
      assert.equal(
        (await requestExecutor(control, 'runtime.tasks.get', { taskId: TASK }, uiTimeoutMs)).task
          .threadId,
        current.threadId
      )
    },
    async verifyArchiveRecovery(control) {
      const current = await settled(control)
      const editor = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
      const archived = await requestExecutor(
        control,
        'runtime.tasks.archive',
        { taskId: TASK },
        uiTimeoutMs
      )
      assert.equal(archived.accepted, true)
      const imTarget = await requestExecutor(
        control,
        'runtime.stand_in.conversation',
        { userId: USER, roleId: null, resolveOnly: true },
        uiTimeoutMs
      )
      assert.notEqual(imTarget.conversationTaskId, TASK)
      await openStoryPrimary(control)
      await control.command('fill', editor, { value: AFTER_ARCHIVE })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: AFTER_ARCHIVE_RESULT,
        timeoutMs: modelResponseTimeoutMs,
      })
      const currentConversation = () =>
        requestExecutor(
          control,
          'runtime.tasks.get',
          { taskId: TASK, resolveIdentityConversation: true },
          uiTimeoutMs
        )
      const freshTask = await storyUntil(
        async () => (await currentConversation()).task,
        task => task?.status === 'done' && task.running !== true && Boolean(task.threadId),
        modelResponseTimeoutMs,
        'The new assistant conversation must complete'
      )
      assert.notEqual(freshTask.taskId, TASK, 'Reopening an assistant must create a separate task')
      assert.equal(freshTask.taskId, imTarget.conversationTaskId)
      assert.notEqual(freshTask.threadId, current.threadId)
      const freshTranscript = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: freshTask.taskId, includeFullContent: true },
        uiTimeoutMs
      )
      const freshHistory = JSON.stringify(freshTranscript.messages)
      assert.ok(freshHistory.includes(AFTER_ARCHIVE_RESULT))
      const freshUserMessages = freshTranscript.messages
        .filter(message => message.role === 'user')
        .map(message => message.content)
      assert.ok(freshUserMessages.includes(AFTER_ARCHIVE))
      assert.ok(
        !freshUserMessages.includes(FIRST),
        'The new transcript must exclude the first session'
      )
      assert.ok(
        !freshUserMessages.includes(SECOND),
        'The new transcript must exclude the second session'
      )
      const archivedTasks = await requestExecutor(
        control,
        'runtime.archived_conversations.list',
        {},
        uiTimeoutMs
      )
      assert.ok(
        archivedTasks.items.some(
          task => task.taskId === TASK && task.threadId === current.threadId
        ),
        'Reopening an assistant must preserve its original archived conversation'
      )
      // A draft must survive while the mounted assistant changes its task address.
      await control.command('fill', editor, { value: AFTER_DELETE })
      assert.equal(
        (
          await requestExecutor(
            control,
            'runtime.tasks.archive',
            { taskId: freshTask.taskId },
            uiTimeoutMs
          )
        ).accepted,
        true
      )
      const bothArchived = await requestExecutor(
        control,
        'runtime.archived_conversations.list',
        {},
        uiTimeoutMs
      )
      assert.ok(bothArchived.items.some(task => task.taskId === TASK))
      assert.ok(bothArchived.items.some(task => task.taskId === freshTask.taskId))
      assert.equal(
        (
          await requestExecutor(
            control,
            'runtime.archived_conversations.delete',
            { taskId: freshTask.taskId },
            uiTimeoutMs
          )
        ).accepted,
        true
      )
      await storyUntil(
        () => requestExecutor(control, 'runtime.archived_conversations.list', {}, uiTimeoutMs),
        result =>
          result.items.some(task => task.taskId === TASK) &&
          !result.items.some(task => task.taskId === freshTask.taskId),
        uiTimeoutMs,
        'Permanent deletion must remove the replacement and preserve the original archive'
      )
      await storyUntil(
        async () =>
          Number(
            await control.command('getElementCount', CHAT + ' [data-testid="message-assistant"]')
          ),
        count => count === 0,
        uiTimeoutMs,
        'The mounted assistant must discard its archived conversation view'
      )
      await control.command('clickWhenEnabled', CHAT + ' [data-testid="send-message-button"]')
      await control.command('waitFor', CHAT + ' [data-testid="message-assistant"]', {
        text: AFTER_DELETE_RESULT,
        timeoutMs: modelResponseTimeoutMs,
      })
      const nextTask = await storyUntil(
        async () => (await currentConversation()).task,
        task => task?.status === 'done' && task.running !== true && Boolean(task.threadId),
        modelResponseTimeoutMs,
        'The assistant must create a fresh task after permanent deletion'
      )
      assert.notEqual(nextTask.taskId, freshTask.taskId)
      assert.notEqual(nextTask.taskId, TASK)
      assert.notEqual(nextTask.threadId, freshTask.threadId)
      assert.notEqual(nextTask.threadId, current.threadId)
      const resolvedCurrent = await requestExecutor(
        control,
        'runtime.stand_in.conversation',
        { userId: USER, roleId: null, resolveOnly: true },
        uiTimeoutMs
      )
      assert.equal(resolvedCurrent.conversationTaskId, nextTask.taskId)
      const restored = await requestExecutor(
        control,
        'runtime.archived_conversations.unarchive',
        { taskId: TASK },
        uiTimeoutMs
      )
      assert.equal(restored.accepted, true)
      const restoredHistory = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: TASK, includeFullContent: true },
        uiTimeoutMs
      )
      assert.ok(JSON.stringify(restoredHistory.messages).includes('后续消息仍在第二段'))
      assert.ok(!JSON.stringify(restoredHistory.messages).includes(AFTER_ARCHIVE_RESULT))
      const restoredLatestText = restoredHistory.messages.findLast(
        message =>
          message.role === 'assistant' &&
          typeof message.content === 'string' &&
          message.content.trim()
      )?.content
      assert.ok(restoredLatestText, 'The restored transcript must contain an assistant reply')
      const deviceId = (await currentConversation()).deviceId
      const route = new URLSearchParams({ deviceId, taskId: TASK })
      await control.command('navigate', 'body', { value: `/runtime-tasks?${route}` })
      await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === TASK &&
          snapshot.workbench.currentRuntimeTask.threadId === current.threadId &&
          snapshot.workbench.currentRuntimeTask.deviceId === deviceId,
        'The restored Runtime task and original native thread must be open',
        uiTimeoutMs
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-message-content"]`,
        { text: restoredLatestText, visible: true, timeoutMs: uiTimeoutMs }
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`,
        { visible: true, timeoutMs: uiTimeoutMs }
      )
      await control.command(
        'fill',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`,
        { value: AFTER_RESTORE }
      )
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-message-content"]`,
        {
          text: AFTER_RESTORE_RESULT,
          timeoutMs: modelResponseTimeoutMs,
        }
      )
      assert.equal((await settled(control)).threadId, current.threadId)
      assert.equal((await currentConversation()).task.threadId, nextTask.threadId)
      const retainedFresh = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: nextTask.taskId, includeFullContent: true },
        uiTimeoutMs
      )
      assert.ok(JSON.stringify(retainedFresh.messages).includes(AFTER_DELETE_RESULT))
      assert.ok(!JSON.stringify(retainedFresh.messages).includes(AFTER_RESTORE_RESULT))
      await openStoryPrimary(control)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: AFTER_DELETE_RESULT,
        timeoutMs: uiTimeoutMs,
      })
      await verifyStandInUtf8AttachmentPreview(control, {
        chatSelector: CHAT,
        downloadsPath,
        resultDir,
        uiTimeoutMs,
      })
    },
    async verifySegmentRetention(control) {
      await restartDesktopApp({
        appEnvironmentOverrides: {
          WEWORK_E2E_ASSISTANT_SEGMENT_BYTES: '1',
          WEWORK_E2E_ASSISTANT_SEGMENT_RETENTION_MS: '7776000000',
          WEWORK_E2E_ASSISTANT_HISTORY_MAINTENANCE_INTERVAL_MS: '1000',
        },
      })
      await openStoryPrimary(control, workbenchReadyTimeoutMs)
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const active = async () =>
        (await rpc('runtime.tasks.get', { taskId: TASK, resolveIdentityConversation: true })).task
      const waitForMeasuredSegment = async (readTask, label) => {
        const { task } = await storyUntil(
          async () => {
            const task = await readTask()
            // The task API omits the observations used by the retention scheduler.
            const persisted =
              task?.taskId && readPersistedRuntimeWorkTask(executorHome, task.taskId)
            const observed = persisted?.runtime_handle?.conversationRolloutObservation
            return { task, observedThreadId: observed?.threadId }
          },
          ({ task, observedThreadId }) =>
            task?.status === 'done' &&
            !task.running &&
            observedThreadId === task.threadId &&
            Boolean(observedThreadId),
          modelResponseTimeoutMs,
          label
        )
        return task
      }
      const editor = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
      const send = async (prompt, reply) => {
        await control.command('fill', editor, { value: prompt })
        await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
        await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
          text: reply,
          timeoutMs: modelResponseTimeoutMs,
        })
      }

      await rpc('runtime.stand_in.memory.save', {
        userId: USER,
        memory: { scope: { kind: 'personal' }, content: SEGMENT_MEMORY },
      })
      await send(SEGMENT_SEED, SEGMENT_DECISION)
      const first = await waitForMeasuredSegment(
        active,
        'The native rollout must reach the segment threshold'
      )
      assert.equal(first.interactionStatus, 'awaitingUserReply')
      // Exercise the ordinary send API while the UI shows the question card.
      const reply = await rpc('runtime.stand_in.conversation', {
        userId: USER,
        message: ASYNC_ANSWER,
      })
      assert.equal(reply.taskId, first.taskId)
      assert.equal(reply.runtimeHandle?.threadId, first.threadId)
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: ASYNC_RESULT,
        timeoutMs: modelResponseTimeoutMs,
      })
      const answered = await waitForMeasuredSegment(
        active,
        'The question must settle on its original thread'
      )
      assert.equal(answered.threadId, first.threadId)
      assert.notEqual(answered.interactionStatus, 'awaitingUserReply')
      retentionThread = first.threadId
      retentionTask = first.taskId
      const indexedThread = thread => {
        const database = new DatabaseSync(join(codexSqliteHome, 'state_5.sqlite'), {
          readOnly: true,
        })
        try {
          return database.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(thread)
        } finally {
          database.close()
        }
      }
      const hasRollout = async path => {
        const raw = path.replace(/\.zst$/, '')
        for (const candidate of [raw, `${raw}.zst`]) {
          try {
            await access(candidate)
            return true
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
        }
        return false
      }
      const originalRollout = indexedThread(retentionThread)?.rollout_path
      assert.ok(originalRollout, 'Codex must index the original segment')
      assert.ok(await hasRollout(originalRollout))
      // A delayed obsolete snapshot can still carry a higher cloud sequence.
      const beforePrune = await exportRetentionSnapshot(rpc, first.taskId, retentionThread, 2)
      await send(SEGMENT_CONTINUE, SEGMENT_CONTINUED)
      const pending = await waitForMeasuredSegment(
        active,
        'The new turn must finish with its question pending'
      )
      assert.equal(pending.interactionStatus, 'awaitingUserReply')
      const card = CHAT + ' [data-testid="request-user-input-card"]'
      await control.command('waitFor', card, {
        text: SEGMENT_QUESTION,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const scrollArea = CHAT + ' [data-testid="right-workspace-chat-scroll-area"]'
      await control.command('scrollToRatioAsUser', scrollArea, { value: '0' })
      await control.command('waitFor', CHAT + ' [data-testid="message-assistant"]', {
        text: ASYNC_RESULT,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('scrollToRatioAsUser', scrollArea, { value: '1' })
      for (const [role, text] of [
        ['user', SEGMENT_CONTINUE],
        ['assistant', SEGMENT_CONTINUED],
      ]) {
        await control.command('waitFor', CHAT + ' [data-testid="message-' + role + '"]', {
          text,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }
      const historyText = await control.command('getText', scrollArea)
      const previousReply = historyText.lastIndexOf(ASYNC_RESULT)
      const question = historyText.lastIndexOf(SEGMENT_CONTINUE)
      const currentReply = historyText.lastIndexOf(SEGMENT_CONTINUED)
      assert.ok(
        previousReply >= 0 && previousReply < question && question < currentReply,
        'The newest question and reply must follow the previous response: ' +
          historyText.slice(-800)
      )
      await control.command(
        'fill',
        card + ' [data-testid="request-user-input-custom-question_1"]',
        { value: '确认继续处理' }
      )
      await control.command(
        'clickWhenEnabled',
        card + ' [data-testid="request-user-input-submit-button"]'
      )
      await control.command('waitFor', CHAT + ' [data-testid="message-assistant"]', {
        text: SEGMENT_CONFIRMED,
        timeoutMs: modelResponseTimeoutMs,
      })
      const current = await active()
      assert.equal(current.taskId, first.taskId)
      assert.notEqual(current.threadId, retentionThread)
      const search = () =>
        rpc('runtime.tasks.transcript.search', { taskId: first.taskId, query: SEGMENT_SEARCH_TERM })
      const cursor = (await search()).matches[0]?.cursor
      assert.ok(cursor, 'The old segment must be searchable before expiry')
      const page = await rpc('runtime.tasks.transcript', {
        taskId: first.taskId,
        beforeCursor: cursor,
      })
      assert.equal(page.sessionThreadId, retentionThread)

      const findShortcut = process.platform === 'darwin' ? 'Meta+F' : 'Control+F'
      const findBar = '[data-testid="conversation-find-bar"]'
      const findInput = '[data-testid="conversation-find-input"]'
      const settledFindCount =
        '[data-testid="conversation-find-bar"]:has([data-testid="conversation-find-input"]:not([aria-busy="true"])) [data-testid="conversation-find-count"]'
      await control.command('nativePress', editor, { key: findShortcut })
      await control.command('waitFor', findInput, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('fill', findInput, { value: SEGMENT_SEARCH_TERM })
      await control.command('waitFor', settledFindCount, { text: '1 / 1', timeoutMs: uiTimeoutMs })
      assert.match(
        (await control.command('getText', settledFindCount)).trim(),
        /^1 \/ 1 (?:results|个结果)$/,
        'Assistant historical search must find exactly one match'
      )
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="conversation-find-retry"]')),
        0,
        'Assistant historical search should resolve without retry errors'
      )
      await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
        text: SEGMENT_DECISION,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await waitForAssistantMatch(
        control,
        scrollArea,
        SEGMENT_DECISION,
        SEGMENT_SEARCH_TERM,
        uiTimeoutMs
      )
      await control.command('nativePress', findInput, { key: 'Escape' })
      await control.command('waitFor', findBar, { visible: false, timeoutMs: uiTimeoutMs })

      await restartDesktopApp({
        appEnvironmentOverrides: { WEWORK_E2E_ASSISTANT_SEGMENT_RETENTION_MS: '10000' },
      })
      await openStoryPrimary(control, workbenchReadyTimeoutMs)
      await storyUntil(
        async () => ({
          row: indexedThread(retentionThread),
          hasRollout: await hasRollout(originalRollout),
        }),
        result => !result.row && !result.hasRollout,
        20000,
        'The expired native rollout must be physically reclaimed'
      )
      assert.deepEqual((await search()).matches, [])
      await assert.rejects(
        () => rpc('runtime.tasks.transcript', { taskId: first.taskId, beforeCursor: cursor }),
        /cursor/i
      )
      await send(
        `${SEGMENT_AFTER_CLEANUP} 请参考与“${SEGMENT_SEARCH_TERM}”有关的历史，并按已保存的接单流程继续。`,
        SEGMENT_CLEANUP_REPLY
      )
      assert.equal((await active()).taskId, first.taskId)
      const beforePressure = await waitForMeasuredSegment(
        active,
        'The live segment must record its measured size before the capacity check'
      )
      const transcript = () => rpc('runtime.tasks.transcript', { taskId: beforePressure.taskId })
      const { historyPrunedThrough: beforePressureClosedAt } = await transcript()
      assert.ok(
        Number.isSafeInteger(beforePressureClosedAt),
        'Expiry must advance the history watermark'
      )
      const capacityRollout = indexedThread(beforePressure.threadId)?.rollout_path
      assert.ok(capacityRollout, 'Codex must index the segment before storage pressure')
      assert.ok(await hasRollout(capacityRollout))
      const roleName = 'Retention specialist'
      await openStandInManualCreate(control)
      await control.command('fill', '[data-testid="stand-in-role-name"]', { value: roleName })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      const settings = await rpc('runtime.stand_in.personal.get', { userId: USER })
      const roleId = settings.roles.find(role => role.name === roleName)?.id
      assert.ok(roleId, 'The added assistant must be saved on the execution device')
      await openStoryPrimary(control, workbenchReadyTimeoutMs)
      await control.command('clickWhenEnabled', `[data-testid="stand-in-overview-role-${roleId}"]`)
      await send(ROLE_SEGMENT_SEED, '专用助理的初始记录')
      const roleTaskId = `stand-in-chat-${USER}-role-${roleId}`
      const roleTask = async () => (await rpc('runtime.tasks.get', { taskId: roleTaskId })).task
      const originalRole = await waitForMeasuredSegment(
        roleTask,
        'The added assistant must reach the same segment threshold'
      )
      await send(ROLE_SEGMENT_FOLLOWUP, ROLE_SEGMENT_REPLY)
      const rotatedRole = await roleTask()
      assert.equal(rotatedRole.taskId, roleTaskId)
      assert.notEqual(rotatedRole.threadId, originalRole.threadId)
      assert.equal((await active()).threadId, beforePressure.threadId)
      await restartDesktopApp({
        appEnvironmentOverrides: {
          WEWORK_E2E_ASSISTANT_HISTORY_BYTES: '1',
          WEWORK_E2E_ASSISTANT_SEGMENT_RETENTION_MS: '7776000000',
        },
      })
      await openStoryPrimary(control, workbenchReadyTimeoutMs)
      await send(SEGMENT_STORAGE_PRESSURE, SEGMENT_PRESSURE_REPLY)
      const reclaimed = await storyUntil(
        async () => ({
          task: await active(),
          row: indexedThread(beforePressure.threadId),
          hasRollout: await hasRollout(capacityRollout),
        }),
        result =>
          !result.row && !result.hasRollout && result.task?.threadId !== beforePressure.threadId,
        20000,
        'Capacity pressure must reclaim the segment before its age-based cutoff'
      )
      assert.equal(reclaimed.task.taskId, first.taskId)
      assert.notEqual(reclaimed.task.threadId, beforePressure.threadId)
      const history = await transcript()
      assert.ok(history.historyPrunedThrough > beforePressureClosedAt)
      await storyUntil(
        async () => ({
          task: await active(),
          runningCount: (await rpc('runtime.tasks.running_count', {})).runningCount,
        }),
        ({ task, runningCount }) =>
          task?.threadId === reclaimed.task.threadId &&
          task.status === 'done' &&
          !task.running &&
          runningCount === 0,
        modelResponseTimeoutMs,
        'The post-prune turn must settle before exporting its snapshot'
      )
      const afterPrune = await exportRetentionSnapshot(
        rpc,
        first.taskId,
        reclaimed.task.threadId,
        1
      )
      assert.equal(afterPrune.historyPrunedThrough, history.historyPrunedThrough)
      try {
        await verifyRetentionOnFreshDevice({
          restartDesktopApp,
          resultDir,
          rpc,
          beforePrune,
          afterPrune,
        })
      } finally {
        await Promise.all(
          [beforePrune, afterPrune].map(segment => rm(segment.path, { force: true }))
        )
      }
    },
    diagnostics() {
      return {
        cleanContextObserved,
        questionCalls,
        asyncQuestionAccepted,
        asyncAnswerObserved,
        resultDelivered,
      }
    },
  }
}
