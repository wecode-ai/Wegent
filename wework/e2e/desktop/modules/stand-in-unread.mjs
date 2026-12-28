import assert from 'node:assert/strict'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import {
  openStoryPrimary,
  STORY_USER as userId,
  storyUntil,
} from './stand-in-source-story-evidence.mjs'

export const UNREAD_REQUEST = 'STAND_IN_UNREAD_WHILE_AWAY'
const replyCount = 15

export async function verifyAssistantUnread(control, rpc, options, timeoutMs) {
  const roleId = 'unread-specialist'
  const role = `[data-testid="stand-in-overview-role-${roleId}"]`
  const badge = '[data-testid="personal-stand-in-unread-count"]'
  const read = () => rpc('runtime.stand_in.personal.get', { userId })
  const settings = await read()
  const specialist = {
    ...standInRoleFixture(settings.executionDeviceId, roleId),
    name: 'Unread specialist',
    enabled: true,
  }
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]')
  await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
  await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: { ...settings, roles: [...settings.roles, specialist] },
  })
  await openStoryPrimary(control)
  await control.command('waitFor', role)
  const roleBadge = `${role} [data-testid="stand-in-role-unread-count"]`
  let taskId
  for (let count = 1; count <= replyCount; count++) {
    const turn = await rpc('runtime.stand_in.conversation', {
      userId,
      roleId,
      message: `${UNREAD_REQUEST} ${count}`,
      options,
    })
    taskId ??= turn.taskId
    assert.equal(turn.taskId, taskId)
    await control.command('waitFor', roleBadge, { text: String(count), timeoutMs })
    assert.equal(await control.command('getText', roleBadge), String(count))
  }
  await control.command('waitFor', badge, { text: String(replyCount) })
  assert.equal(await control.command('getText', badge), String(replyCount))
  console.log('[stand-in-sessions] The assistant and sidebar both show 15 unread messages')

  // Remove the device-owned role without reading its conversation.
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]')
  await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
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
