import assert from 'node:assert/strict'
import { createStandInTeamFlow, standInTeamTaskId } from './stand-in-team-flows.mjs'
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
  prompt,
  completion,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const chat = testId('stand-in-conversation')
  const team = createStandInTeamFlow({
    control,
    readProfile: readCloudProfile,
    request: remoteRpc,
    userId,
    modelResponseTimeoutMs,
    chat,
    uiTimeoutMs,
  })
  const clickTeam = team.click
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
  await team.fillName(teamName)
  await clickTeam('stand-in-team-lead')
  await clickTeam(`stand-in-team-lead-option-${role.id}`)
  const { teams } = await team.save(teamName)
  const cloudTeam = teams.find(row => row.name === teamName)
  assert.equal(cloudTeam?.leadId, role.id)
  await team.open(cloudTeam.id)
  const teamTaskId = standInTeamTaskId(userId, cloudTeam)
  const sendTurn = (request, owner) =>
    team.send(request, () => team.verifyTurn(cloudTeam, request, completion, owner))
  const first = await sendTurn(prompt, 'Cloud team executor')
  const localProfile = await localRpc('runtime.stand_in.personal.get', { userId })
  assert.ok(!localProfile.teams?.some(team => team.id === cloudTeam.id))
  const localTeamTasks = await localRpc('runtime.tasks.list', {})
  assert.equal(localTeamTasks.coverage.authorized_index_complete, true)
  assert.equal(findRuntimeWorkTask(localTeamTasks, teamTaskId), undefined)
  await clickTeam('stand-in-teams-open')
  await clickTeam(`stand-in-team-edit-${cloudTeam.id}`)
  await team.fillName(teamName + ' renamed')
  const renamed = await team.save(teamName + ' renamed')
  assert.equal(renamed.teams.find(row => row.id === cloudTeam.id).name, teamName + ' renamed')
  await clickTeam('stand-in-teams-dialog-close')
  await clickTeam('stand-in-back-to-assistants')

  return async function reopenAfterDeviceRecovery() {
    await clickTeam('stand-in-teams-open')
    await team.open(cloudTeam.id)
    await control.command('waitFor', chat, { text: completion, timeoutMs: uiTimeoutMs })
    const nextPrompt = prompt + '_AFTER_DEVICE_RECOVERY'
    const next = await sendTurn(nextPrompt, 'Recovered cloud team')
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
