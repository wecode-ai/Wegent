import { sendStandInChat, verifyStandInDeviceTurn } from './stand-in-instance-flows.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

export function standInTeamTaskId(userId, team) {
  return `stand-in-team-chat-${userId}-${team.id}-${team.leadId ?? '@primary'}`
}

export function createStandInTeamFlow({
  control,
  readProfile,
  request,
  userId,
  modelResponseTimeoutMs,
  chat,
  uiTimeoutMs,
  composer = `${chat} ${testId('chat-message-input')}`,
}) {
  const click = id => control.command('clickWhenEnabled', testId(id), { timeoutMs: uiTimeoutMs })
  const fillName = name =>
    control.command('fill', testId('stand-in-team-name'), { value: name, timeoutMs: uiTimeoutMs })
  const readAfterWrite = async name => {
    await control.command('waitFor', testId('stand-in-teams-dialog'), {
      text: name,
      timeoutMs: uiTimeoutMs,
    })
    return readProfile()
  }
  const save = async name => {
    await click('stand-in-team-save')
    return readAfterWrite(name)
  }
  return {
    click,
    fillName,
    readAfterWrite,
    save,
    open: id => click(`stand-in-team-open-${id}`),
    verifyTurn: (team, prompt, completion, owner) =>
      verifyStandInDeviceTurn(
        request,
        standInTeamTaskId(userId, team),
        prompt,
        completion,
        owner,
        modelResponseTimeoutMs
      ),
    async send(request, verifyReply) {
      await sendStandInChat(control, chat, request, uiTimeoutMs, composer)
      return verifyReply()
    },
  }
}
