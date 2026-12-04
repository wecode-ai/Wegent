import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { createStandInTeamFlow } from '../modules/stand-in-team-flows.mjs'
import { verifyTeamWriteRecovery } from '../modules/stand-in-team-storage-story.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  delegatedTaskResultEvents,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const USER = 9001
const TEAM = '周报团队'
const RELEASE_TEAM = '发布团队'
const STORIES = [
  {
    directory: 'weekly-directory',
    name: TEAM,
    duty: '核对周报指标',
    reply: '周报指标由数据助理核对。',
  },
  {
    directory: 'release-directory',
    name: RELEASE_TEAM,
    duty: '核对发布指标',
    reply: '发布指标由数据助理核对。',
  },
].map(story => ({ ...story, request: `请查看${story.name}的分工。` }))
const FOLLOWUP = {
  ...STORIES[1],
  directory: 'release-follow-up',
  request: '请再确认发布团队的分工。',
  reply: '已再次确认，数据助理仍负责核对发布指标。',
}
const HANDOVER = {
  directory: 'monthly-directory',
  name: '月报团队',
  duty: '核对月报指标',
  request: '请新负责人确认月报团队分工。',
  reply: '月报指标由复核助理核对。',
}
const reviewBrief = '请核对月报中的结算笔数。'
const reviewed = '月报结算笔数已核对为 318 笔。'
const OVERVIEW = '[data-testid="stand-in-overview"]'
const CHAT = `${OVERVIEW} [data-testid="stand-in-conversation"]`
const testId = id => `[data-testid="${id}"]`

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let sequence = 0
  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      const events = teamModelEvents(body)
      if (!events) return false
      const id = `assistant-team-${++sequence}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },

    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const read = () => rpc('runtime.stand_in.personal.get', { userId: USER })
      const before = await read()
      const catalog = await rpc('runtime.runner.catalog', {})
      const selected = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(selected, 'Team conversation needs a configured Codex model')
      const model = {
        runtime: selected.runtime,
        provider: selected.provider,
        model_id: selected.model_id,
      }
      const roles = [
        { id: 'data', name: '数据助理' },
        { id: 'outside', name: '公告助理' },
        { id: 'review', name: '复核助理' },
      ].map(role => ({
        ...role,
        enabled: true,
        prompt: '',
        model,
        executionDeviceId: before.executionDeviceId,
        collaboration: {
          enabled: false,
          allProjects: false,
          projects: [],
          excludedProjects: [],
          tags: [],
        },
      }))
      await rpc('runtime.stand_in.personal.save', {
        userId: USER,
        settings: {
          ...before,
          primary: { ...before.primary, enabled: true, prompt: '', preferences: '', model },
          roles,
        },
      })
      const assistantMessages = `${CHAT} ${testId('assistant-message-content')}`
      const waitForReply = reply =>
        control.command('waitFor', assistantMessages, {
          text: reply,
          visible: true,
          timeoutMs: modelResponseTimeoutMs,
        })
      const teamFlow = createStandInTeamFlow({
        control,
        readProfile: read,
        request: rpc,
        userId: USER,
        modelResponseTimeoutMs,
        chat: CHAT,
        uiTimeoutMs,
        composer: `${CHAT} ${testId('chat-message-input')}[contenteditable="true"]`,
      })
      const { click } = teamFlow
      const send = (team, story) =>
        teamFlow.send(story.request, async () => {
          const rendered = await waitForReply(story.reply)
          const turn = await teamFlow.verifyTurn(
            team,
            story.request,
            story.reply,
            'Local team executor'
          )
          return { rendered, ...turn }
        })
      const fill = (id, value) =>
        control.command('fill', testId(id), { value, timeoutMs: uiTimeoutMs })
      const failedWrite = action =>
        verifyTeamWriteRecovery({
          control,
          executorHome,
          userId: USER,
          click,
          read,
          testId,
          uiTimeoutMs,
          action,
        })
      await click('personal-stand-in-button')
      await click('stand-in-teams-open')

      const lang = await control.command('getAttribute', 'html', { value: 'lang' })
      const empty = lang.startsWith('en') ? 'No teams yet.' : '还没有团队。'
      await control.command('waitFor', testId('stand-in-teams-dialog'), {
        text: empty,
        timeoutMs: uiTimeoutMs,
      })

      for (const { name, duty } of STORIES) {
        await click('stand-in-team-create')
        await fill('stand-in-team-name', name)
        await click('stand-in-team-member-data')
        await fill('stand-in-team-duty-data', duty)
        if (name === TEAM) {
          await click('stand-in-teams-dialog-close')
          await control.command('waitFor', testId('stand-in-team-keep-editing'), {
            timeoutMs: uiTimeoutMs,
          })
          await captureScreenshot(control, '01a-confirm-discard.png')
          await click('stand-in-team-keep-editing')
          assert.equal(await control.command('getValue', testId('stand-in-team-name')), name)
          assert.equal(await control.command('getValue', testId('stand-in-team-duty-data')), duty)
          await captureScreenshot(
            control,
            '01-create-assistant-team.png',
            testId('stand-in-teams-dialog')
          )
        }
        const { teams } = await teamFlow.save(name)
        assert.equal(teams.find(team => team.name === name).members.data, duty)
      }
      const beforeDiscard = await read()
      await click('stand-in-team-create')
      await fill('stand-in-team-name', '   ')
      assert.equal(
        await control.command('getElementCount', testId('stand-in-team-save') + ':disabled'),
        '1'
      )
      assert.equal(
        await control.command(
          'getElementCount',
          testId('stand-in-team-member-@primary') + ':disabled'
        ),
        '1'
      )
      await fill('stand-in-team-name', '将放弃的团队')
      await click('stand-in-team-edit-cancel')
      await click('stand-in-team-discard')
      const afterDiscard = await teamFlow.readAfterWrite(TEAM)
      assert.deepEqual(
        afterDiscard.teams,
        beforeDiscard.teams,
        'Discarding must leave saved teams unchanged'
      )

      await captureScreenshot(
        control,
        '02-two-assistant-teams.png',
        testId('stand-in-teams-dialog')
      )
      const saved = await read()
      assert.equal(saved.roles.filter(role => role.id === 'data').length, 1)
      const team = saved.teams.find(team => team.name === TEAM)
      const openTeam = async name => {
        const selected = saved.teams.find(team => team.name === name)
        assert.ok(selected, `Missing saved team ${name}`)
        await teamFlow.open(selected.id)
        return selected
      }
      const firstTurns = new Map()
      for (const [index, story] of STORIES.entries()) {
        const selected = await openTeam(story.name)
        const { rendered, threadId, turnId } = await send(selected, story)
        firstTurns.set(selected.id, { threadId, turnId })
        assert.ok(
          STORIES.every(other => other === story || !rendered.includes(other.reply)),
          `${story.name} must only show its own conversation`
        )
        await control.command('waitFor', testId('stand-in-role-help'), {
          text: story.name,
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, `03-${index + 1}-team-conversation.png`, OVERVIEW)
        await click('stand-in-teams-open')
      }
      await openTeam(TEAM)
      const reopened = await waitForReply(STORIES[0].reply)
      assert.ok(
        !reopened.includes(STORIES[1].reply),
        'Reopening must restore only the selected team'
      )
      await click('stand-in-teams-open')
      await click(`stand-in-team-edit-${team.id}`)
      await fill('stand-in-team-duty-data', '核对周报同比指标')
      await click('stand-in-team-save')
      const edited = await teamFlow.readAfterWrite(TEAM)
      assert.equal(edited.teams.find(row => row.id === team.id).members.data, '核对周报同比指标')
      const release = edited.teams.find(row => row.name === RELEASE_TEAM)
      assert.equal(release.members.data, '核对发布指标')
      await click(`stand-in-team-edit-${team.id}`)
      await fill('stand-in-team-name', HANDOVER.name)
      await click('stand-in-team-lead')
      await click('stand-in-team-lead-option-outside')
      await click('stand-in-team-member-data')
      await click('stand-in-team-member-review')
      await fill('stand-in-team-duty-review', HANDOVER.duty)
      await failedWrite('stand-in-team-save')
      assert.equal(await control.command('getValue', testId('stand-in-team-name')), HANDOVER.name)
      await click('stand-in-team-save')
      const handover = await teamFlow.readAfterWrite(HANDOVER.name)
      const renamed = handover.teams.find(row => row.id === team.id)
      assert.equal(renamed.name, HANDOVER.name)
      assert.equal(renamed.leadId, 'outside')
      assert.deepEqual(renamed.members, { outside: '', review: HANDOVER.duty })
      await click(`stand-in-team-remove-${team.id}`)
      await click('stand-in-team-remove-cancel')
      await click(`stand-in-team-open-${team.id}`)
      const afterHandover = await send(renamed, HANDOVER)
      assert.notEqual(afterHandover.threadId, firstTurns.get(team.id).threadId)
      await waitForReply(reviewed)
      assert.ok(
        !afterHandover.rendered.includes(STORIES[0].reply),
        'The new lead starts a fresh conversation'
      )
      await click('stand-in-teams-open')
      await click(`stand-in-team-remove-${team.id}`)
      await captureScreenshot(
        control,
        '04-delete-team-confirmation.png',
        testId('stand-in-teams-dialog')
      )
      await click('stand-in-team-remove-confirm')
      const remaining = await teamFlow.readAfterWrite(release.name)
      assert.deepEqual(
        remaining.teams.map(row => row.id),
        [release.id]
      )
      assert.ok(
        remaining.roles.some(role => role.id === 'data'),
        'Deleting a team must keep its assistants'
      )
      await captureScreenshot(control, '05-remaining-team.png', testId('stand-in-teams-dialog'))
      await openTeam(RELEASE_TEAM)
      await waitForReply(STORIES[1].reply)
      const continued = await send(release, FOLLOWUP)
      assert.equal(continued.threadId, firstTurns.get(release.id).threadId)
      assert.notEqual(continued.turnId, firstTurns.get(release.id).turnId)
      await waitForReply(STORIES[1].reply)
      await control.command('waitFor', testId('stand-in-role-help'), {
        text: RELEASE_TEAM,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, '06-remaining-team-conversation.png', OVERVIEW)
      await click('stand-in-back-to-assistants')
      await control.command('waitFor', testId('stand-in-primary-open'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        await control.command('getElementCount', testId('stand-in-back-to-assistants')),
        '0'
      )
      await captureScreenshot(control, '07-back-to-assistants.png', OVERVIEW)
      await click('stand-in-teams-open')
      await click(`stand-in-team-remove-${release.id}`)
      await failedWrite('stand-in-team-remove-confirm')
      await click('stand-in-team-remove-confirm')
      await control.command('waitFor', testId(`stand-in-team-open-${release.id}`), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-team-create'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.deepEqual((await read()).teams ?? [], [])
      await click('stand-in-team-create')
      await click('stand-in-team-edit-cancel')
      await click('stand-in-team-create')
      await fill('stand-in-team-name', '临时团队')
      await click('stand-in-teams-dialog-close')
      await click('stand-in-team-discard')
      await control.command('waitFor', testId('stand-in-teams-dialog'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.deepEqual((await read()).teams ?? [], [])

      // A previously saved team may outlive its lead's local profile.
      const formerLead = 'former-lead'
      const legacy = {
        id: randomUUID(),
        name: '待交接团队',
        leadId: formerLead,
        members: { [formerLead]: '', data: '统计', review: '复核' },
        memberRoutes: {
          data: { name: '原统计助理', executionDeviceId: 'previous-device' },
          review: { name: '原复核助理', executionDeviceId: 'previous-device' },
        },
      }
      await rpc('runtime.stand_in.personal.save', {
        userId: USER,
        settings: { ...(await read()), teams: [legacy] },
      })
      await reloadMainWindow(control)
      await control.command('navigate', 'body', { value: '/stand-in' })
      await click('stand-in-teams-open')
      await click(`stand-in-team-edit-${legacy.id}`)
      await click('stand-in-team-lead')
      await control.command('waitFor', testId(`stand-in-team-lead-option-${formerLead}`), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await click('stand-in-team-lead-option-@primary')
      await click(`stand-in-team-member-${formerLead}`)
      await click('stand-in-team-member-device-data')
      await click(`stand-in-team-member-device-data-option-${before.executionDeviceId}`)
      await click('stand-in-team-member-review')
      await click('stand-in-team-save')
      const repaired = await teamFlow.readAfterWrite(legacy.name)
      assert.equal(repaired.teams[0].leadId, '@primary')
      assert.deepEqual(repaired.teams[0].members, { '@primary': '', data: '统计' })
      assert.deepEqual(repaired.teams[0].memberRoutes, {})
      await click(`stand-in-team-edit-${legacy.id}`)
      await click('stand-in-team-member-data')
      await click('stand-in-team-save')
      const single = await teamFlow.readAfterWrite(legacy.name)
      assert.deepEqual(single.teams[0].members, { '@primary': '' })
      await click(`stand-in-team-open-${legacy.id}`)
      await control.command('waitFor', testId('stand-in-role-help'), {
        text: legacy.name,
        timeoutMs: uiTimeoutMs,
      })
    },
  }
}

function teamModelEvents(body) {
  const result = delegatedTaskResultEvents(body, { includeExecutionMetadata: false })
  if (result) return result
  const latest = JSON.stringify(
    (body.input ?? []).filter(item => item.role === 'user').at(-1) ?? ''
  )
  if (latest.includes(reviewBrief)) return [assistantMessage(reviewed)]
  const story = [...STORIES, FOLLOWUP, HANDOVER].find(entry => latest.includes(entry.request))
  if (!story) return null

  const { directory } = story
  const tool = (name, id, args) =>
    mcpToolRequestEvents(body, {
      toolName: name,
      directToolName: 'mcp__wework_stand_in__' + name,
      argumentsValue: args,
      searchCallId: id + '-discovery',
      toolCallId: id,
    }).events
  if (!requestContainsToolOutput(body, directory)) return tool('list_delegate_roles', directory, {})

  const { roles } = JSON.parse(readMcpToolOutput(body, directory))
  assert.deepEqual(
    roles.map(role => [role.id, role.teamDuty]),
    [[story === HANDOVER ? 'review' : 'data', story.duty]]
  )
  if (story === HANDOVER) {
    const id = 'monthly-review'
    if (!requestContainsToolOutput(body, id)) {
      return tool('delegate_role_task', id, {
        roleId: 'review',
        requestId: id,
        title: '月报复核',
        message: reviewBrief,
      })
    }
    assert.ok(JSON.parse(readMcpToolOutput(body, id)).taskId)
  }
  return [assistantMessage(story.reply)]
}
