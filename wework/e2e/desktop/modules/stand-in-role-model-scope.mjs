import assert from 'node:assert/strict'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { PEER_PROVIDER_ID, prepareAcpProvider } from './remote-model-sync.mjs'
import { findRuntimeWorkTask, waitForCompletedOwnerTask } from './runtime-task-evidence.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  fetchJson,
  DEFAULT_MODEL_ID,
  MODEL_PROVIDER_ID,
  selectE2EModel,
} from './shared.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { STORY_CHAT } from './stand-in-source-story-evidence.mjs'

// The follow-up request repeats the first message, so the latest message comes first.
const TURNS = [
  { prompt: 'LOCAL_ASSISTANT_FOLLOW_UP', reply: 'LOCAL_ASSISTANT_FOLLOW_UP_CONFIRMED' },
  { prompt: 'LOCAL_ASSISTANT_FIRST_MESSAGE', reply: 'LOCAL_ASSISTANT_FIRST_MESSAGE_CONFIRMED' },
]
export const REMOTE_TURN = {
  prompt: 'MAIN_WORKSPACE_ON_OTHER_DEVICE',
  reply: 'MAIN_WORKSPACE_ON_OTHER_DEVICE_CONFIRMED',
}
// Custom models follow the user to every device. This Codex model stays on the role's device,
// because the scenario hides it on the other one.
const CHOSEN_MODEL = {
  id: 'gpt-5.6-terra',
  labels: ['GPT-5.6-Terra', 'GPT-5.6 Terra', 'GPT 5.6 Terra'],
}
export const REMOTE_MODEL_OVERRIDES = [{ slug: CHOSEN_MODEL.id, fields: { visibility: 'hide' } }]
const testId = value => `[data-testid=${JSON.stringify(value)}]`
const MENU = testId('model-selector-menu')
export const modelOption = id =>
  `${MENU} ${testId(`model-option-${id}`)}[data-model-provider-id="${MODEL_PROVIDER_ID}"]`

/** Replies to the role only when its turn runs on the model chosen in its conversation. */
export function localRoleReply(body) {
  if (body.model !== CHOSEN_MODEL.id) return null
  const input = JSON.stringify(body.input ?? [])
  return TURNS.find(({ prompt }) => input.includes(prompt))?.reply ?? null
}

export async function openModelMenu(control, scope, timeoutMs) {
  const trigger = `${scope} ${testId('model-selector-button')}`
  await control.command('clickWhenEnabled', trigger, { timeoutMs })
  await control.command('waitFor', MENU, { visible: true, timeoutMs })
  const toggle = testId('model-advanced-toggle')
  if (Number(await control.command('getElementCount', toggle, { visible: true })) === 1)
    await control.command('clickWhenEnabled', toggle)
  await control.command('waitFor', `${MENU} [data-testid^="model-option-"]`, { timeoutMs })
  return async () => {
    if (Number(await control.command('getElementCount', MENU, { visible: true })) > 0)
      await control.command('press', trigger, { key: 'Escape' })
    await control.command('waitFor', MENU, { visible: false, timeoutMs })
  }
}

/**
 * A role without a saved model offers only the models of its own tool and continues on the one
 * that its conversation remembers. The steps reuse one of the scenario's assistants, its account
 * update, window reload and assistant navigation, so that they add little backend load. Only the
 * main workspace needs one conversation of its own, on another device than the role.
 */
export function createLocalRoleModelScope({
  control,
  cloud,
  executorHome,
  role,
  remoteDevice,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const [followUp, first] = TURNS
  const roleTask = `stand-in-chat-1-role-${role.roleId}`

  const openRole = async () => {
    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${role.roleId}`), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', STORY_CHAT, { timeoutMs: uiTimeoutMs })
  }
  const send = async ({ prompt, reply }) => {
    await control.command(
      'fill',
      `${STORY_CHAT} ${testId('chat-message-input')}[contenteditable="true"]`,
      { value: prompt }
    )
    await control.command('clickWhenEnabled', `${STORY_CHAT} ${testId('send-message-button')}`, {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', `${STORY_CHAT} ${testId('message-assistant')}`, {
      text: reply,
      timeoutMs: modelResponseTimeoutMs,
    })
    const { task } = await waitForCompletedOwnerTask(
      async id =>
        findRuntimeWorkTask(JSON.parse(await control.command('getLocalRuntimeWork', 'body')), id),
      roleTask,
      modelResponseTimeoutMs
    )
    assert.notEqual(task.status, 'failed', `${prompt} did not complete`)
  }

  return {
    /** Runs before the account update that adds the role. */
    async prepare() {
      const provider = await rpc('runtime.runner.acp_provider.save', {
        id: PEER_PROVIDER_ID,
        kind: 'antigravity',
        executable: await prepareAcpProvider(executorHome, {
          sessionsPath: join(executorHome, 'role-acp-sessions.json'),
          tracePath: join(executorHome, 'role-acp-trace.jsonl'),
        }),
      })
      assert.equal(provider.available, true, 'This device did not discover its other tool')
      const catalog = await rpc('runtime.runner.catalog', { includeCodex: true })
      assert.ok(
        catalog.models.some(model => model.provider === PEER_PROVIDER_ID),
        'This device must offer models of a tool that the role cannot use'
      )
      assert.ok(
        catalog.models.some(
          model => model.runtime === 'codex' && model.model_id === CHOSEN_MODEL.id
        ),
        'This device must offer the model that the other device hides'
      )
      // The Executor reads the role's own settings from its device when a turn starts.
      const settings = await rpc('runtime.stand_in.personal.get', { userId: 1 })
      await rpc('runtime.stand_in.personal.save', {
        userId: 1,
        settings: {
          ...settings,
          roles: [
            ...settings.roles,
            {
              ...standInRoleFixture(role.executionDeviceId, role.roleId),
              name: role.name,
              prompt: role.prompt,
            },
          ],
        },
      })
    },

    /** Shows a conversation of the other device in the main workspace, then the assistants. */
    async openAssistantsFromRemoteConversation() {
      const modelSelection = {
        modelName: CLOUD_PUBLIC_MODEL_NAME,
        modelType: 'public',
        options: CLOUD_PUBLIC_MODEL_OPTIONS,
      }
      const created = await fetchJson(`${cloud.backendUrl}/api/runtime-work/create`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: 2,
          deviceId: remoteDevice,
          standaloneChatWorkspace: true,
          workspaceKind: 'chat',
          runtime: 'codex',
          message: REMOTE_TURN.prompt,
          modelId: modelSelection.modelName,
          modelType: modelSelection.modelType,
          modelOptions: modelSelection.options,
          modelSelection,
        }),
        signal: AbortSignal.timeout(workbenchReadyTimeoutMs),
      })
      assert.equal(created.accepted, true, created.error)
      await control.command('navigate', 'body', { value: '/' })
      await control.command('refreshRuntimeWork', 'body')
      const row = testId(`runtime-local-task-open-${created.taskId}`)
      await control.command('waitFor', row, { visible: true, timeoutMs: workbenchReadyTimeoutMs })
      await control.command('clickWhenEnabled', row, { timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} ${testId('message-assistant')}`,
        { text: REMOTE_TURN.reply, timeoutMs: workbenchReadyTimeoutMs }
      )
      // The main workspace lists the other device's models, so the role cannot borrow its catalog.
      const closeMenu = await openModelMenu(control, ACTIVE_WORKBENCH_SELECTOR, uiTimeoutMs)
      await control.command('waitFor', modelOption(DEFAULT_MODEL_ID), { timeoutMs: uiTimeoutMs })
      await until(
        () => control.command('getElementCount', modelOption(CHOSEN_MODEL.id)),
        count => count === '0',
        'The main workspace still lists a model that only the role device has',
        uiTimeoutMs
      )
      await closeMenu()
      await control.command('clickWhenEnabled', testId('personal-stand-in-button'))
    },

    /** Starts on the assistant overview. */
    async chooseModelAndSend() {
      await openRole()
      await selectE2EModel(
        control,
        CHOSEN_MODEL.id,
        CHOSEN_MODEL.labels,
        STORY_CHAT,
        MODEL_PROVIDER_ID
      )
      const closeMenu = await openModelMenu(control, STORY_CHAT, uiTimeoutMs)
      // The menu lists this device, which also has the other tool.
      await control.command('waitFor', modelOption(CHOSEN_MODEL.id), { timeoutMs: uiTimeoutMs })
      assert.equal(
        await control.command(
          'getElementCount',
          `${MENU} [data-model-provider-id="${PEER_PROVIDER_ID}"]`
        ),
        '0',
        'The role must not offer models of a tool that it cannot use'
      )
      await closeMenu()
      await send(first)
    },

    /** Starts on another assistant, so that the model comes from what the role remembers. */
    async reopenAndSend() {
      await openRole()
      await send(followUp)
      await rpc('runtime.runner.acp_provider.remove', { id: PEER_PROVIDER_ID })
    },
  }
}
