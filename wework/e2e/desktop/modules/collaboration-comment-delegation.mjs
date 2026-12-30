import assert from 'node:assert/strict'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { waitForValue } from './wait.mjs'

const ready = '已准备好回归清单，尚未派工。'
const retry = '再试试，派发独立验收。'
const delivered = '研发已交付回归清单。'
const result = '独立验收通过。'

export function commentDelegationStory(projectId, issueId, developerId, reviewerId) {
  let decisionFinished = false

  function events(body, role) {
    const text = JSON.stringify(body.input)
    if (role === 'member') {
      if (text.includes('请整理回归清单')) return [assistantMessage(delivered)]
      assert.ok(text.includes('请独立核对回归清单'))
      return [assistantMessage(result)]
    }
    assert.equal(role, 'manager')
    if (text.includes(result)) {
      assert.ok(text.includes('<collaboration_round_results>'))
      if (requestContainsToolOutput(body, 'retry-review')) {
        decisionFinished = true
        return [assistantMessage(result)]
      }
      return mcpToolRequestEvents(body, {
        toolName: 'update_issue_status',
        toolCallId: 'retry-review',
        searchCallId: 'retry-review-search',
        argumentsValue: { status: 'in_review', reason: result, comment: result },
      }).events
    }
    const reviewing = text.includes(retry)
    if (reviewing) assert.ok(text.includes(ready), 'Reply lost the original manager context')
    else if (text.includes(delivered)) return [assistantMessage(ready)]
    const planId = reviewing ? 'retry-plan' : 'initial-plan'
    if (requestContainsToolOutput(body, planId)) return [assistantMessage('已提交任务')]
    return mcpToolRequestEvents(body, {
      toolName: 'submit_workflow_plan',
      toolCallId: planId,
      searchCallId: planId + '-search',
      argumentsValue: {
        plan: {
          round_id: reviewing ? 'retry-qa' : 'initial-dev',
          summary: reviewing ? '回复后派工' : '初始派工',
          items: [
            {
              assignment_id: reviewing ? 'retry-check' : 'prepare',
              title: reviewing ? '验收' : '研发',
              instructions: reviewing ? '请独立核对回归清单' : '请整理回归清单',
              assignee_type: 'agent',
              assignee_id: reviewing ? reviewerId : developerId,
            },
          ],
        },
      },
    }).events
  }

  async function verify(request, reply, timeoutMs) {
    const base = `/api/v1/cloud-projects/${projectId}`
    const read = () => request(`/api/v1/loop-items/${issueId}`)
    const activity = await waitForValue(
      () => request(`${base}/loop-items/${issueId}/activity-comments`),
      rows => rows.find(row => row.body === ready && row.root_comment_id),
      'Manager did not publish its ordinary activity',
      timeoutMs
    )
    const { coordination } = await read()
    assert.ok(coordination.dispatchId)
    assert.equal(coordination.pendingReply, undefined)
    await reply(`cloud-task-activity-card-${activity.root_comment_id}`, retry)
    await waitForValue(
      read,
      item => decisionFinished && item.status === 'in_review',
      'Manager did not finish the QA handoff after the ordinary reply',
      timeoutMs
    )
    const { items } = await request(
      `${base}/executions?loop_item_id=${encodeURIComponent(issueId)}&include_terminal=true`
    )
    assert.equal(items.filter(row => row.executorType === 'collaboration_group_dispatch').length, 1)
    assert.equal(items.filter(row => String(row.agentId) === String(developerId)).length, 1)
    const reviews = items.filter(row => String(row.agentId) === String(reviewerId))
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].status, 'completed')
  }

  return { events, verify }
}

export function investigationStory(projectId, issueId, developerId, user, marker) {
  const start = '请发起确认。'
  const question = '是否允许修改实现？'
  const waiting = '已请求确认，尚未实施。'
  const inspect = '请先只读定位，保留确认。'
  const evidence = '只读检查已返回线索。'
  const done = '已取得线索，仍待原问题确认。'

  function events(body, role) {
    const text = JSON.stringify(body.input)
    if (role === 'member') {
      assert.ok(text.includes('只读检查日志'))
      return [assistantMessage(evidence)]
    }
    assert.equal(role, 'manager')
    if (text.includes(evidence)) {
      assert.ok(text.includes('<collaboration_round_results>'))
      return [assistantMessage(done)]
    }
    if (text.includes(inspect)) {
      if (requestContainsToolOutput(body, 'inspect-plan')) return [assistantMessage('已派发排查')]
      return mcpToolRequestEvents(body, {
        toolName: 'submit_workflow_plan',
        toolCallId: 'inspect-plan',
        searchCallId: 'inspect-search',
        argumentsValue: {
          plan: {
            round_id: 'inspect',
            summary: '只读排查',
            items: [
              {
                assignment_id: 'trace',
                title: '日志',
                // Sandboxed investigations omit the agent profile carrying the mock routing marker.
                instructions: `${marker} 只读检查日志`,
                assignee_type: 'investigator',
                assignee_id: developerId,
              },
            ],
          },
        },
      }).events
    }
    if (!text.includes(start)) return [assistantMessage(ready)]
    if (requestContainsToolOutput(body, 'ask-first')) return [assistantMessage(waiting)]
    return mcpToolRequestEvents(body, {
      toolName: 'add_board_item_comment',
      toolCallId: 'ask-first',
      searchCallId: 'ask-first-search',
      argumentsValue: {
        space_id: String(projectId),
        item_id: issueId,
        body: question,
        wait_for_reply: true,
        mentions: [{ type: 'user', id: String(user.id), label: user.user_name }],
      },
    }).events
  }

  async function verify(request, reply, timeoutMs) {
    const comments = () =>
      request(
        '/api/v1/cloud-projects/' + projectId + '/loop-items/' + issueId + '/activity-comments'
      )
    const read = () => request('/api/v1/loop-items/' + issueId)
    const activity = await waitForValue(
      comments,
      rows => rows.find(row => row.body === ready && row.root_comment_id),
      'Initial manager activity missing',
      timeoutMs
    )
    const card = 'cloud-task-activity-card-' + activity.root_comment_id
    await reply(card, start)
    const asked = await waitForValue(
      comments,
      rows => rows.some(c => c.body === waiting) && rows.find(c => c.body === question),
      'Ordinary reply could not ask for confirmation',
      timeoutMs
    )
    const before = (await read()).coordination
    assert.equal(before.pendingReply.questionId, asked.id)
    await reply(card, inspect)
    await waitForValue(
      comments,
      rows => rows.some(c => c.body === done),
      'Read-only member result did not reach manager',
      timeoutMs
    )
    const after = (await read()).coordination
    assert.equal(after.dispatchId, before.dispatchId)
    assert.deepEqual(after.pendingReply, before.pendingReply)
  }
  return { events, verify }
}
