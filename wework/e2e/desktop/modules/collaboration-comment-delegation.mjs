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
