import {
  ACTIVE_WORKSPACE,
  expectReadDisabled,
  markSidebarTabRead,
  selectDesktopView,
} from './workbench-navigation.mjs'
import { startTaskFromStandIn } from './stand-in-profile-navigation.mjs'
import assert from 'node:assert/strict'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import {
  openStoryPrimary,
  STORY_USER as userId,
  storyUntil,
} from './stand-in-source-story-evidence.mjs'

export const UNREAD_REQUEST = 'STAND_IN_UNREAD_WHILE_AWAY'
export const UNREAD_TASK_REQUEST = `${UNREAD_REQUEST}_TASK`
const replyCount = 15
const taskBadge = `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-task-unread-count"]`
const backgroundTaskId = 'sidebar-read-background'
const taskDot = `${ACTIVE_WORKSPACE} [data-testid="runtime-local-task-unread-dot-${backgroundTaskId}"]`

async function createUnreadTask(control, rpc, options, timeoutMs, releaseTask) {
  try {
    const created = await rpc('runtime.tasks.create', {
      taskId: backgroundTaskId,
      runtime: 'codex',
      message: UNREAD_TASK_REQUEST,
      modelSelection: {
        modelName: options.modelId,
        modelType: options.modelType,
        options: options.modelOptions,
      },
      executionRequest: {
        task_id: backgroundTaskId,
        subtask_id: `${backgroundTaskId}-initial`,
        user_id: userId,
        prompt: UNREAD_TASK_REQUEST,
        new_session: true,
        standalone_chat_workspace: true,
        bot: [{ shell_type: 'Codex' }],
        model_config: {
          model_id: options.modelId,
          model_provider: options.modelOptions.runnerModelProvider,
        },
      },
    })
    assert.equal(created.accepted, true, created.error)
    await control.command('refreshRuntimeWork', 'body')
    await control.command(
      'waitFor',
      `${ACTIVE_WORKSPACE} [data-testid="runtime-local-task-running-${backgroundTaskId}"]`
    )
  } finally {
    releaseTask()
  }
  await control.command('waitFor', taskDot, { timeoutMs })
  await control.command('waitFor', taskBadge, { visible: true })
  await storyUntil(
    () => rpc('runtime.tasks.get', { taskId: backgroundTaskId }),
    result => result.task?.status === 'done',
    timeoutMs,
    'The background task must succeed before marking it read'
  )
}

export async function verifyAssistantUnread(control, rpc, options, timeoutMs, releaseTask) {
  const roleId = 'unread-specialist'
  const role = `[data-testid="stand-in-overview-role-${roleId}"]`
  const badge = `${ACTIVE_WORKSPACE} [data-testid="personal-stand-in-button"] [data-testid="personal-stand-in-unread-count"]`
  const read = () => rpc('runtime.stand_in.personal.get', { userId })
  const settings = await read()
  const specialist = {
    ...standInRoleFixture(settings.executionDeviceId, roleId),
    name: 'Unread specialist',
    enabled: true,
  }
  await startTaskFromStandIn(control)
  await createUnreadTask(control, rpc, options, timeoutMs, releaseTask)
  await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: { ...settings, roles: [...settings.roles, specialist] },
  })
  await openStoryPrimary(control)
  await control.command('waitFor', role)
  await control.command('waitFor', taskBadge, { visible: true })
  const previousTasks = await control.command('getText', taskBadge, { visible: true })
  const roleBadge = `${role} [data-testid="stand-in-role-unread-count"]`
  const sendReply = async (message, count) => {
    const turn = await rpc('runtime.stand_in.conversation', {
      userId,
      roleId,
      message: `${UNREAD_REQUEST} ${message}`,
      options,
    })
    await control.command('waitFor', roleBadge, { text: String(count), timeoutMs })
    assert.equal(await control.command('getText', roleBadge), String(count))
    return turn.taskId
  }
  const taskId = await sendReply('before read', 1)
  await startTaskFromStandIn(control)
  await markSidebarTabRead(control, 'assistant', badge, 'task')
  assert.equal(await control.command('getText', taskBadge, { visible: true }), previousTasks)
  await control.command('waitFor', taskDot)
  await openStoryPrimary(control)
  await control.command('waitFor', role)
  await control.command('waitFor', roleBadge, { visible: false })
  await expectReadDisabled(control, 'assistant')

  for (let count = 1; count <= replyCount; count++) {
    assert.equal(await sendReply(count, count), taskId)
  }
  await control.command('waitFor', badge, { text: String(replyCount) })
  assert.equal(await control.command('getText', badge), String(replyCount))
  console.log('[stand-in-sessions] The assistant and sidebar both show 15 unread messages')

  await startTaskFromStandIn(control)
  const navigationTimeoutMs = 10000
  const checkUnread = async view => {
    await control.command('waitFor', badge, {
      visible: true,
      text: String(replyCount),
      timeoutMs: navigationTimeoutMs,
    })
    assert.equal(await control.command('getElementCount', badge), '1', view)
    assert.equal(await control.command('getText', badge), String(replyCount), view)
    assert.equal(
      await control.command('getText', taskBadge, { visible: true }),
      previousTasks,
      `Assistant replies must leave the task count unchanged in ${view}`
    )
  }
  await checkUnread('task')
  // The Pending switcher uses the auxiliary workspace tab kind.
  for (const view of ['board', 'auxiliary', 'task']) {
    await selectDesktopView(control, view, navigationTimeoutMs)
    await checkUnread(view)
  }

  await openStoryPrimary(control)
  await control.command('waitFor', roleBadge, { text: String(replyCount), visible: true })
  await markSidebarTabRead(control, 'task', taskBadge, 'assistant')
  assert.equal(await control.command('getText', badge), String(replyCount))
  assert.equal(await control.command('getText', roleBadge), String(replyCount))

  await startTaskFromStandIn(control)
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE} [data-testid="runtime-local-task-row-${backgroundTaskId}"]`
  )
  await control.command('waitFor', taskDot, { visible: false })
  await expectReadDisabled(control, 'task')

  await openStoryPrimary(control)
  await control.command('waitFor', roleBadge, { text: String(replyCount), visible: true })
  await markSidebarTabRead(control, 'assistant', badge, 'assistant')
  await control.command('waitFor', roleBadge, { visible: false })
  assert.equal(await sendReply('after bulk read', 1), taskId)
  await control.command('waitFor', badge, { text: '1', visible: true })

  // Direct executor saves don't publish renderer events. Leave Assistants before
  // the external change so returning to it reads the updated device directory.
  await selectDesktopView(control, 'task', navigationTimeoutMs)
  await control.command('waitFor', badge, { text: '1', visible: true })
  assert.equal(await control.command('getText', badge), '1')

  // Remove the device-owned role without reading its conversation.
  const saved = await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: await read(),
    deleteRoleId: roleId,
  })
  assert.ok(!saved.roles.some(entry => entry.id === roleId))
  await openStoryPrimary(control)
  await control.command('waitFor', role, { visible: false })
  assert.equal((await rpc('runtime.tasks.get', { taskId })).task.taskId, taskId)
  await storyUntil(
    async () =>
      (await control.command('getElementCount', badge)) === '0'
        ? null
        : control.command('getText', badge),
    count => count === null,
    10000,
    'After removing the only unread assistant, the sidebar must match the remaining chats'
  )
  console.log('[stand-in-sessions] Sidebar cleared after removal, conversation preserved')
}
