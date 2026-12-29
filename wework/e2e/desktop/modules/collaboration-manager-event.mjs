import assert from 'node:assert/strict'
import { readProjectChatMessages } from './project-chat-snapshot.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { findEventFact, timerSubscriptionEvents } from './conversation-event-model.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { waitForValue } from './collaboration-cloud-story-checks.mjs'

const followup = '之前的任务失败了，请重试。等检查结束，核对 QA 结果后转待确认。'
const outcome = 'QA 已核对回归清单，验收用例全部通过。'
const qa = '本轮检查已完成，QA 通过，可以转待确认。'
const key = 'manager_wake'
const resumed = '已在原负责人会话接收事件，核对完毕。'

export function managerEventStory(projectId, issueId, reviewerId) {
  let retryKey
  let decisionFinished = false
  function events(body, role) {
    if (role === 'member') {
      assert.ok(JSON.stringify(body.input).includes('请核对回归清单'))
      return [assistantMessage(outcome)]
    }
    assert.equal(role, 'manager')
    const input = modelRequestTexts(body, 'user')
    const retryAt = input.lastIndexOf(followup)
    const wakeAt = input.lastIndexOf('"eventType":"timer.elapsed"')
    if (retryAt >= 0) {
      // Reuse the first decision's client key with identical arguments. The
      // old receipt is terminal and cannot wake this new comment execution.
      if (wakeAt < retryAt) {
        const calls = timerSubscriptionEvents(body, key, { scoped: true, callPrefix: 'retry' })
        if (calls) return calls
        const output = readMcpToolOutput(body, 'retry_subscribe')
        const wait = findEventFact(output, value => value.subscription)?.subscription
        assert.ok(wait?.subscription_key && wait.subscription_key !== key)
        retryKey = wait.subscription_key
        return [assistantMessage('已重新登记等待，检查结束后继续。')]
      }
      assert.ok(input.includes(outcome), 'The second wake lost the QA result')
      assert.ok(retryKey, 'The retry must arm its own subscription before a new event')
      if (requestContainsToolOutput(body, 'manager-root-review')) {
        decisionFinished = true
        return [assistantMessage(qa)]
      }
      return mcpToolRequestEvents(body, {
        toolName: 'update_issue_status',
        toolCallId: 'manager-root-review',
        searchCallId: 'manager-root-review-search',
        argumentsValue: { status: 'in_review', reason: '事件和本单证据已核实', comment: qa },
      }).events
    }
    if (input.includes('<collaboration_round_results>')) {
      assert.ok(input.includes(outcome), 'Manager did not receive the QA result')
      if (requestContainsToolOutput(body, 'manager-event-comment')) {
        return [assistantMessage('已登记事件。')]
      }
      return mcpToolRequestEvents(body, {
        toolName: 'add_board_item_comment',
        toolCallId: 'manager-event-comment',
        searchCallId: 'manager-event-comment-search',
        argumentsValue: { space_id: String(projectId), item_id: issueId, body: resumed },
      }).events
    }
    if (wakeAt >= 0) {
      if (requestContainsToolOutput(body, 'manager-event-plan')) {
        return [assistantMessage('已派发 QA 核验任务。')]
      }
      return mcpToolRequestEvents(body, {
        toolName: 'submit_workflow_plan',
        toolCallId: 'manager-event-plan',
        searchCallId: 'manager-event-plan-search',
        argumentsValue: {
          plan: {
            round_id: 'event-qa',
            summary: '检查结束后核对回归清单',
            items: [
              {
                assignment_id: 'review-event',
                title: 'QA 核验',
                instructions: '请核对回归清单，返回验收结果。',
                assignee_type: 'agent',
                assignee_id: reviewerId,
              },
            ],
          },
        },
      }).events
    }
    return (
      timerSubscriptionEvents(body, key, { scoped: true }) ?? [
        assistantMessage('已订阅事件，等待唤醒。'),
      ]
    )
  }

  async function verify(control, scoped, request, timeoutMs, cloud, leaderId) {
    const base = `/api/v1/cloud-projects/${projectId}`
    const comments = () => request(`${base}/loop-items/${issueId}/activity-comments`)
    await waitForValue(
      comments,
      rows => rows.some(row => row.body === resumed),
      'The event did not restore manager comment access',
      timeoutMs
    )
    // A fresh subscriber must see the original turn and timer wake-up
    // settled separately, even though they reuse the same manager session.
    const turns = await waitForValue(
      async () => {
        const messages = await readProjectChatMessages(cloud, String(issueId), timeoutMs)
        return messages
          .filter(
            message =>
              message.sender.id === String(leaderId) &&
              message.metadata.collaboration_turn_start === true
          )
          .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
          .slice(0, 2)
      },
      rows =>
        rows.length === 2 &&
        rows.every(row => row.metadata.collaboration_turn_status === 'completed'),
      'Manager wake-up did not persist independent turn outcomes',
      timeoutMs
    )
    assert.notEqual(turns[0].messageId, turns[1].messageId)
    for (const turn of turns) {
      assert.ok(
        Date.parse(turn.updatedAt) >= Date.parse(turn.createdAt),
        'A terminal receipt must not predate its start message'
      )
    }
    const form = scoped('[data-testid="task-comment-form"]')
    await control.command('fill', `${form} [data-testid="cloud-task-activity-composer"]`, {
      value: followup,
    })
    await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`, {
      timeoutMs,
    })
    await waitForValue(
      () => request(`/api/v1/loop-items/${issueId}`),
      item => item.status === 'in_review',
      'The top-level comment did not resume the manager decision',
      timeoutMs
    )
    const rows = await waitForValue(
      comments,
      list => decisionFinished && list.some(row => row.body === qa),
      'The resumed decision did not publish its QA conclusion',
      timeoutMs
    )
    assert.equal(rows.filter(row => row.body === qa).length, 1)
    assert.equal(rows.filter(row => row.body === resumed).length, 1)
    assert.ok(retryKey)
    const root = rows.find(row => row.body === followup)
    assert.ok(root)
    assert.equal(root.reply_to_comment_id, null)
    const executions = `${base}/executions?loop_item_id=${encodeURIComponent(issueId)}&include_terminal=true`
    const { items } = await waitForValue(
      () => request(executions),
      ({ items }) => {
        const dispatch = items.find(row => row.executorType === 'collaboration_group_dispatch')
        if (dispatch?.status !== 'completed') return false
        const taskId = `${dispatch.runtimeTaskId}-manager-initial`
        return items.some(row => row.runtimeTaskId === taskId && row.status === 'completed')
      },
      'The comment execution did not finish in the original manager session',
      timeoutMs
    )
    const dispatches = items.filter(row => row.executorType === 'collaboration_group_dispatch')
    assert.equal(dispatches.length, 1)
    const reviews = items.filter(row => String(row.agentId) === String(reviewerId))
    assert.equal(reviews.length, 1, 'Retry must not dispatch another QA assignment')
    assert.equal(reviews[0].status, 'completed')
    assert.equal(
      items.filter(row => row.runtimeTaskId === `${dispatches[0].runtimeTaskId}-manager-initial`)
        .length,
      1
    )
  }
  return { events, verify }
}
