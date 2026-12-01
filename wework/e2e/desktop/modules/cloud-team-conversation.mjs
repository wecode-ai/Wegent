import assert from 'node:assert/strict'
import { verifyStandInDeviceTurn } from './stand-in-instance-flows.mjs'
import { findRuntimeWorkTask } from './runtime-task-evidence.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

export async function verifyCloudTeamConversation({
  control,
  role,
  localTeam,
  userId,
  readCloudProfile,
  localRpc,
  remoteRpc,
  sendChat,
  prompt,
  completion,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const clickTeam = id =>
    control.command('clickWhenEnabled', testId(id), { timeoutMs: uiTimeoutMs })
  await clickTeam('stand-in-teams-open')
  await control.command('waitFor', testId('stand-in-team-create'), {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  assert.equal(
    await control.command('getElementCount', testId(`stand-in-team-open-${localTeam.id}`)),
    '0'
  )
  await clickTeam('stand-in-team-create')
  const teamName = 'Cloud release team'
  await control.command('fill', testId('stand-in-team-name'), { value: teamName })
  await clickTeam('stand-in-team-lead')
  await clickTeam(`stand-in-team-lead-option-${role.id}`)
  await clickTeam('stand-in-team-save')
  await control.command('waitFor', testId('stand-in-teams-dialog'), {
    text: teamName,
    timeoutMs: uiTimeoutMs,
  })
  const cloudTeam = readCloudProfile().teams.find(team => team.name === teamName)
  assert.equal(cloudTeam?.leadId, role.id)
  await clickTeam(`stand-in-team-open-${cloudTeam.id}`)
  const teamTaskId = `stand-in-team-chat-${userId}-${cloudTeam.id}-${role.id}`
  await sendChat(control, testId('stand-in-conversation'), prompt)
  const first = await verifyStandInDeviceTurn(
    remoteRpc,
    teamTaskId,
    prompt,
    completion,
    'Cloud team executor',
    modelResponseTimeoutMs
  )
  const localProfile = await localRpc('runtime.stand_in.personal.get', { userId })
  assert.ok(!localProfile.teams?.some(team => team.id === cloudTeam.id))
  const localTeamTasks = await localRpc('runtime.tasks.list', {})
  assert.equal(localTeamTasks.coverage.authorized_index_complete, true)
  assert.equal(findRuntimeWorkTask(localTeamTasks, teamTaskId), undefined)
  await clickTeam('stand-in-teams-open')
  await clickTeam(`stand-in-team-edit-${cloudTeam.id}`)
  await control.command('fill', testId('stand-in-team-name'), { value: teamName + ' renamed' })
  await clickTeam('stand-in-team-save')
  await control.command('waitFor', testId('stand-in-teams-dialog'), {
    text: teamName + ' renamed',
    timeoutMs: uiTimeoutMs,
  })
  assert.equal(
    readCloudProfile().teams.find(row => row.id === cloudTeam.id).name,
    teamName + ' renamed'
  )
  await clickTeam('stand-in-teams-dialog-close')
  await clickTeam('stand-in-back-to-assistants')

  return async function reopenAfterDeviceRecovery() {
    await clickTeam('stand-in-teams-open')
    await clickTeam(`stand-in-team-open-${cloudTeam.id}`)
    const chat = testId('stand-in-conversation')
    await control.command('waitFor', chat, { text: completion, timeoutMs: uiTimeoutMs })
    const nextPrompt = prompt + '_AFTER_DEVICE_RECOVERY'
    await sendChat(control, chat, nextPrompt)
    const next = await verifyStandInDeviceTurn(
      remoteRpc,
      teamTaskId,
      nextPrompt,
      completion,
      'Recovered cloud team',
      modelResponseTimeoutMs
    )
    assert.equal(next.threadId, first.threadId)
    assert.notEqual(next.turnId, first.turnId)
    await clickTeam('stand-in-teams-open')
    await clickTeam(`stand-in-team-remove-${cloudTeam.id}`)
    await clickTeam('stand-in-team-remove-confirm')
    await control.command('waitFor', testId('stand-in-team-create'), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.ok(!readCloudProfile().teams.some(row => row.id === cloudTeam.id))
    assert.ok(
      (await localRpc('runtime.stand_in.personal.get', { userId })).teams.some(
        row => row.id === localTeam.id
      )
    )
    await clickTeam('stand-in-teams-dialog-close')
    await clickTeam('stand-in-primary-open')
  }
}
