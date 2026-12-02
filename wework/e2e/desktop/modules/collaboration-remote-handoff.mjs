import assert from 'node:assert/strict'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  selectTool,
  selectedToolCall,
} from './response-protocol.mjs'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'
import { waitForTestIdByText } from './workspace-flows.mjs'

const QUESTION = '远端任务的发布范围是什么？'
const ANSWER = '只交付内部版本，保留远端任务原线程。'
const COMPLETE = '远端任务已收到原事项的人工答复。'
const CALL = 'remote-issue-handoff-question'
const BLOCK = 'remote-issue-handoff-block'
const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const id = name => `[data-testid=${JSON.stringify(name)}]`
const scoped = name => `${ACTIVE} ${id(name)}`

export function createRemoteHandoff({
  request,
  waitForValue,
  deviceId,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let issue
  let project
  let answered = 0
  const requests = async () =>
    (await request(`/api/v1/loop-items/${issue.id}/human-requests`)).items

  return {
    async events(body, serialized) {
      if (!issue) return null
      const answeredQuestion = serialized.includes(ANSWER)
      const nativeQuestionReturned = requestContainsToolOutput(body, CALL)
      const markedBlocking = requestContainsToolOutput(body, BLOCK)
      if (
        !answeredQuestion &&
        !nativeQuestionReturned &&
        !markedBlocking &&
        !serialized.includes(`cloud://projects/${project.id}/todos/${issue.id}`)
      )
        return null
      if (answeredQuestion) {
        assert.equal(++answered, 1, 'The original task must consume the human answer once')
        return [assistantMessage(COMPLETE)]
      }
      if (markedBlocking) {
        const result = JSON.parse(readMcpToolOutput(body, BLOCK))
        assert.equal(result.blocks_progress, true)
        return [assistantMessage('等待用户确认发布范围。')]
      }
      if (nativeQuestionReturned) {
        const question = await waitForValue(
          requests,
          items => items.find(item => item.question === QUESTION),
          'The remote Runtime did not persist its native question',
          uiTimeoutMs
        )
        return mcpToolRequestEvents(body, {
          toolName: 'set_human_request_blocking',
          directToolName: 'mcp__wework_space__set_human_request_blocking',
          argumentsValue: {
            space_id: project.id,
            item_id: issue.id,
            request_id: question.id,
            version: question.version,
            runtime_device_id: deviceId,
            blocks_progress: true,
          },
          searchCallId: BLOCK + '-search',
          toolCallId: BLOCK,
        }).events
      }
      return selectedToolCall(
        CALL,
        selectTool(body, 'request_user_input_async', {
          questions: [{ title: QUESTION, options: ['内部版本', '公开发布'] }],
        })
      )
    },

    async verify(control, options) {
      project = options.project
      const title = `远端人工阻塞交接-${process.pid}`
      await selectCollaborationProjectView(control, ACTIVE, 'board')
      await control.command('clickWhenEnabled', scoped('collaboration-issue-create'))
      await control.command('fill', scoped('cloud-todo-title'), { value: title })
      await control.command('fill', scoped('cloud-todo-detail-description'), { value: QUESTION })
      await control.command('clickWhenEnabled', scoped('cloud-todo-create-confirm'))
      issue = await waitForValue(
        async () => (await request(`/api/v1/cloud-projects/${project.id}/loop-items`)).items,
        items => items.find(item => item.title === title),
        'The cloud project did not persist the handoff Issue',
        uiTimeoutMs
      )
      await control.command('waitFor', scoped('collaboration-issue-detail'), { text: title })
      await control.command('clickWhenEnabled', scoped('cloud-todo-detail-assignee'))
      const option = await waitForTestIdByText(
        control,
        'body',
        'cloud-todo-detail-assignee-option-agent:',
        options.leader,
        uiTimeoutMs
      )
      await control.command('clickWhenEnabled', id(option))
      const question = await waitForValue(
        requests,
        items => items.find(item => item.question === QUESTION && item.blocks_progress),
        'The remote agent did not mark its Issue question blocking',
        modelResponseTimeoutMs
      )
      assert.equal(question.runtime_device_id, deviceId)
      assert.ok(question.runtime_task_id)
      const before = await waitForValue(
        () => options.readThread(question.runtime_task_id),
        transcript =>
          transcript.threadId &&
          transcript.messages?.some(
            entry => entry.role === 'assistant' && entry.content.includes('等待用户确认发布范围。')
          ),
        'The blocking question must be addressed to a persisted remote thread',
        modelResponseTimeoutMs
      )
      const surface = scoped(`issue-human-request-${question.id}`)
      if (String(question.recipient_user_id) !== String(options.ownerId)) {
        await control.command(
          'select',
          surface + ' ' + id(`issue-human-request-assignee-${question.id}`),
          {
            value: String(options.ownerId),
          }
        )
        await waitForValue(
          requests,
          items =>
            items.find(
              item =>
                item.id === question.id &&
                String(item.recipient_user_id) === String(options.ownerId)
            ),
          'The assignment did not persist for the active user',
          uiTimeoutMs
        )
      }
      const pending = id('workspace-tab-select-pending-interactions')
      const interaction = JSON.stringify([
        deviceId,
        question.runtime_task_id,
        `item:${question.item_id}`,
      ])
      const row =
        scoped('interaction-list-item') + `[data-interaction-id=${JSON.stringify(interaction)}]`
      await control.command('clickWhenEnabled', pending)
      await control.command('waitFor', scoped('runtime-interactions-page'))
      await control.command('clickWhenEnabled', scoped('interactions-refresh'))
      await control.command('waitFor', row, { text: QUESTION, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', row)
      await control.command('waitFor', surface, { text: QUESTION })
      await control.command(
        'fill',
        surface + ' ' + id(`request-user-input-custom-${question.questions[0].id}`),
        {
          value: ANSWER,
        }
      )
      await control.command(
        'clickWhenEnabled',
        surface + ' ' + id('request-user-input-submit-button')
      )
      const resolved = await waitForValue(
        requests,
        items => items.find(item => item.id === question.id && item.status === 'resolved'),
        'The owning Runtime did not accept the original Issue answer',
        modelResponseTimeoutMs
      )
      assert.equal(resolved.runtime_task_id, question.runtime_task_id)
      assert.ok(resolved.answer_message_id)
      assert.deepEqual(
        resolved.events.slice(-2).map(event => event.type),
        ['answered', 'accepted']
      )
      await waitForValue(
        () => options.readThread(question.runtime_task_id),
        value =>
          value.threadId === before.threadId &&
          value.messages?.some(
            entry => entry.role === 'assistant' && entry.content.includes(COMPLETE)
          ),
        'The answer did not complete on the original remote thread',
        modelResponseTimeoutMs
      )
      assert.equal(answered, 1)
      const inbox = await request('/api/v1/wework-human-requests')
      assert.ok(!inbox.items.some(item => item.id === question.id))
      await control.command('clickWhenEnabled', scoped('interactions-refresh'))
      await control.command('waitFor', row, { visible: false, timeoutMs: uiTimeoutMs })
    },
  }
}
