import assert from 'node:assert/strict'
import { findEventFact } from './conversation-event-model.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import { selectCollaborationIssueAgent } from './workspace-flows.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
  selectedToolCall,
} from './response-protocol.mjs'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'

const QUESTION = '远端任务的发布范围是什么？'
const ANSWER = '只交付内部版本，保留远端任务原线程。'
const PROGRESS = '等待用户确认发布范围。'
const COMPLETE = '远端任务已收到原事项的人工答复。'
const CALL = 'remote-issue-handoff-question'
const BLOCK = 'remote-issue-handoff-block'
const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const id = name => `[data-testid=${JSON.stringify(name)}]`
const scoped = name => `${ACTIVE} ${id(name)}`

const INBOX = '/api/v1/wework-human-requests'
const hasQuestion = (inbox, requestId) => inbox.items.some(item => item.id === requestId)

async function createHandoffRecipient(request, projectId, issueId) {
  const userName = `remote-handoff-recipient-${process.pid}`
  const password = 'remote-handoff-recipient-e2e-password'
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) })
  const recipient = await post('/api/admin/users', {
    user_name: userName,
    password,
    role: 'user',
    auth_source: 'password',
  })
  await post(`/api/v1/cloud-projects/${projectId}/members`, {
    user_id: recipient.id,
    role: 'Developer',
  })
  await post(`/api/v1/loop-items/${issueId}/collaborators`, { user_id: recipient.id })
  const login = await post('/api/auth/login', { user_name: userName, password })
  return {
    id: recipient.id,
    inbox: () => request(INBOX, { headers: { Authorization: `Bearer ${login.access_token}` } }),
  }
}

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
  let resumed = 0
  const wake = 'Issue timer resumed on the original thread'
  const discover = 'issue-timer-resource'
  const subscribe = 'issue-timer-subscribe'
  let held
  const requests = async () =>
    (await request(`/api/v1/loop-items/${issue.id}/human-requests`)).items

  function releaseModelResponse() {
    if (!held) return
    const { response, responseId, message } = held
    held = undefined
    if (!response.writableEnded && !response.destroyed)
      response.end(createSse([responseCompleted(responseId, [message.item])]))
  }

  return {
    cleanup: releaseModelResponse,
    async events(body, serialized, response, responseId) {
      if (!issue) return null
      if (modelRequestTexts(body, 'user').includes('"eventType":"timer.elapsed"')) {
        assert.equal(++resumed, 1, 'Only one task continuation may result from this wait')
        return [assistantMessage(wake)]
      }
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
      if (answeredQuestion && !requestContainsToolOutput(body, subscribe)) {
        const found = requestContainsToolOutput(body, discover)
        const toolName = found ? 'subscribe_connection_events' : 'list_connection_event_resources'
        const toolCallId = found ? subscribe : discover
        const source = found
          ? findEventFact(
              readMcpToolOutput(body, discover),
              value => value.providerId === 'wework/timer'
            )
          : undefined
        if (found) assert.equal(source?.kind, 'delay')
        return mcpToolRequestEvents(body, {
          toolName,
          directToolName: 'mcp__wework_space__' + toolName,
          toolCallId,
          searchCallId: toolCallId + '_search',
          argumentsValue: found
            ? {
                subscription_key: 'remote-handoff',
                source,
                continuation: 'Check the original Issue after the timer',
              }
            : { provider_id: 'wework/timer', kind: 'delay', query: '0.05' },
        }).events
      }
      if (answeredQuestion) {
        const armed = findEventFact(
          readMcpToolOutput(body, subscribe),
          value => value.subscription
        )?.subscription
        assert.equal(armed?.status, 'armed')
        assert.equal(++answered, 1, 'The original task must consume the human answer once')
        return [assistantMessage(COMPLETE)]
      }
      if (markedBlocking) {
        const result = JSON.parse(readMcpToolOutput(body, BLOCK))
        assert.equal(result.blocks_progress, true)
        assert.equal(
          held,
          undefined,
          'The blocking question must leave exactly one model turn running'
        )
        const message = assistantMessage(PROGRESS)
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.write(createSse([responseCreated(responseId), message]))
        held = { response, responseId, message }
        return true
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
      const recipient = await createHandoffRecipient(request, project.id, issue.id)
      await selectCollaborationIssueAgent(
        control,
        scoped('cloud-todo-detail-assignee'),
        options.agent.id,
        uiTimeoutMs
      )
      await control.command('waitFor', scoped('cloud-todo-state-assignee'), {
        text: options.agent.name,
        timeoutMs: uiTimeoutMs,
      })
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
        transcript => Boolean(held && transcript.threadId),
        'The blocking question must be addressed to a persisted remote thread',
        modelResponseTimeoutMs
      )
      const surface = scoped(`issue-human-request-${question.id}`)
      const assignee = surface + ' ' + id(`issue-human-request-assignee-${question.id}`)
      const assign = async recipientId => {
        // The assignment sends the version held by the renderer. Wait for it to
        // observe the model's blocking update, which has already advanced that version.
        await control.command('waitFor', surface, {
          text: '相关步骤等待回答，其他工作继续',
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', assignee + ':not(:disabled)', { timeoutMs: uiTimeoutMs })
        await control.command('select', assignee, { value: String(recipientId) })
        return waitForValue(
          requests,
          items =>
            items.find(
              item =>
                item.id === question.id && String(item.recipient_user_id) === String(recipientId)
            ),
          'The remote question assignment did not persist for the selected user',
          uiTimeoutMs
        )
      }
      const ownerId = Number(options.ownerId)
      const initial =
        Number(question.recipient_user_id) === ownerId ? question : await assign(ownerId)
      const transfer = (current, recipientId) =>
        request(`/api/v1/loop-items/${issue.id}/human-requests/${question.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            version: current.version,
            recipient_user_id: recipientId,
            blocks_progress: current.blocks_progress,
          }),
        })
      const transferred = await transfer(initial, recipient.id)
      assert.equal(transferred.version, initial.version + 1)
      assert.equal(transferred.waiting_since, transferred.updated_at)
      assert.equal(transferred.status, 'pending')
      assert.equal(transferred.runtime_task_id, question.runtime_task_id)
      assert.equal(transferred.runtime_device_id, deviceId)
      assert.equal(hasQuestion(await request(INBOX), question.id), false)
      assert.equal(hasQuestion(await recipient.inbox(), question.id), true)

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
      await control.command('waitFor', row, { visible: false, timeoutMs: uiTimeoutMs })

      const returned = await transfer(transferred, ownerId)
      assert.equal(returned.version, transferred.version + 1)
      assert.equal(returned.waiting_since, returned.updated_at)
      assert.equal(returned.blocks_progress, true)
      assert.equal(returned.runtime_task_id, question.runtime_task_id)
      assert.equal(returned.runtime_device_id, deviceId)
      assert.deepEqual(
        returned.events
          .filter(event => event.type === 'assigned')
          .slice(-2)
          .map(event => [event.from_user_id, event.to_user_id]),
        [
          [ownerId, recipient.id],
          [recipient.id, ownerId],
        ]
      )
      assert.equal(hasQuestion(await recipient.inbox(), question.id), false)
      assert.equal(hasQuestion(await request(INBOX), question.id), true)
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
      const queued = await waitForValue(
        requests,
        items => items.find(item => item.id === question.id && item.status === 'answering'),
        'The remote answer was not saved as queued while the original turn was running',
        uiTimeoutMs
      )
      assert.ok(queued.answer_message_id)
      assert.equal(queued.waiting_since, returned.waiting_since)
      assert.equal(queued.blocks_progress, true)
      assert.equal(queued.runtime_device_id, deviceId)
      assert.equal(queued.runtime_task_id, question.runtime_task_id)
      assert.ok(held, 'The original cloud model stream must remain open while the answer is queued')
      const running = await options.readTask(question.runtime_task_id)
      assert.equal(running.running, true)
      assert.equal(running.threadId, before.threadId)
      assert.equal(
        answered,
        0,
        'The model must not receive the answer while the prior turn is held'
      )
      releaseModelResponse()
      const resolved = await waitForValue(
        requests,
        items => items.find(item => item.id === question.id && item.status === 'resolved'),
        'The owning Runtime did not accept the original Issue answer',
        modelResponseTimeoutMs
      )
      assert.equal(resolved.runtime_task_id, question.runtime_task_id)
      assert.equal(resolved.answer_message_id, queued.answer_message_id)
      assert.deepEqual(
        resolved.events.slice(-2).map(event => event.type),
        ['answered', 'accepted']
      )
      await waitForValue(
        () => options.readThread(question.runtime_task_id),
        value =>
          value.threadId === before.threadId &&
          value.messages?.some(
            entry => entry.role === 'assistant' && entry.content.includes(PROGRESS)
          ) &&
          value.messages?.some(
            entry => entry.role === 'assistant' && entry.content.includes(COMPLETE)
          ),
        'The answer did not complete on the original remote thread',
        modelResponseTimeoutMs
      )
      await waitForValue(
        () => options.readThread(question.runtime_task_id),
        value =>
          value.threadId === before.threadId &&
          value.messages?.some(entry => entry.role === 'assistant' && entry.content.includes(wake)),
        'The Issue timer did not wake the original remote agent thread',
        modelResponseTimeoutMs
      )
      assert.equal(resumed, 1)
      assert.equal(answered, 1)
      const inbox = await request(INBOX)
      assert.equal(hasQuestion(inbox, question.id), false)
      await control.command('clickWhenEnabled', scoped('interactions-refresh'))
      await control.command('waitFor', row, { visible: false, timeoutMs: uiTimeoutMs })
    },
  }
}
