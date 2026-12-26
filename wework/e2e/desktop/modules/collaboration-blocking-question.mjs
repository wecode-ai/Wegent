import assert from 'node:assert/strict'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { waitForValue } from './wait.mjs'

const question = '请回复隐私开关的默认值'
const answer = '默认关闭，仅用户主动开启'
const outcome = '已按用户补充的默认值完成验收'
const conclusion = '负责人收到补充后的最新交付'
const confirmation = '用户已核验默认值，请完成事项'
const closed = '已收到用户确认并完成事项'

export function blockingQuestion({ request, projectId, issueId, memberId, user }) {
  const item = `/api/v1/cloud-projects/${projectId}/loop-items/${issueId}`
  const comments = () => request(`${item}/activity-comments`)
  const scope = { space_id: String(projectId), item_id: issueId }
  let resumes = 0
  return {
    async events(body, role) {
      const text = JSON.stringify(body.input)
      const has = id => requestContainsToolOutput(body, id)
      const call = (toolName, id, args) => {
        const selection = mcpToolRequestEvents(body, {
          toolName,
          toolCallId: id,
          searchCallId: id + '-search',
          argumentsValue: args,
        })
        if (id === 'review-latest' && selection.mode === 'direct') resumes++
        return selection.events
      }
      if (role === 'member') {
        if (text.includes(answer)) {
          assert.ok(text.includes(question), 'Member lost its original question')
          return [assistantMessage(outcome)]
        }
        if (has('ask-member')) return [assistantMessage('等待补充默认值')]
        return call('add_board_item_comment', 'ask-member', {
          ...scope,
          body: question,
          mentions: [{ type: 'user', id: String(user.id), label: user.user_name }],
          wait_for_reply: true,
        })
      }
      if (has('finish-review')) return [assistantMessage(closed)]
      if (text.includes(confirmation)) {
        return call('update_issue_status', 'finish-review', {
          status: 'completed',
          reason: confirmation,
          comment: '确认交付通过',
        })
      }
      if (has('review-latest')) return [assistantMessage(conclusion)]
      if (text.includes('<collaboration_round_results>')) {
        assert.ok(text.includes(outcome), 'Manager resumed with the question instead of the answer')
        return call('update_issue_status', 'review-latest', {
          status: 'in_review',
          reason: outcome,
          comment: '请在负责人讨论中确认验收结果',
        })
      }
      if (has('assign-member')) return [assistantMessage('请执行成员确认默认值')]
      return call('submit_workflow_plan', 'assign-member', {
        plan: {
          round_id: 'question-round',
          summary: '确认开关默认值',
          items: [
            {
              assignment_id: 'question-member',
              title: '确认开关默认值',
              instructions: '在本次任务的讨论中询问用户并等待回复。',
              assignee_type: 'agent',
              assignee_id: memberId,
            },
          ],
        },
      })
    },
    async verify(reply, timeoutMs) {
      const asked = await waitForValue(
        comments,
        rows => rows.find(c => c.body === question),
        'Missing member question',
        timeoutMs
      )
      assert.ok(asked.mentions.some(m => m.type === 'user' && m.id === String(user.id)))
      const read = () => request(`/api/v1/loop-items/${issueId}`)
      const pending = await waitForValue(
        read,
        issue => issue.coordination?.assignments?.[0]?.status === 'waiting_for_reply',
        'Member ended without keeping the assignment pending',
        timeoutMs
      )
      assert.equal(pending.coordination.waitingForMembers, true)
      assert.equal(resumes, 0)
      await reply(`cloud-task-activity-card-${asked.id}`, answer)
      await waitForValue(
        read,
        issue => issue.status === 'in_review',
        'Manager did not evaluate the resumed member result',
        timeoutMs
      )
      assert.equal(resumes, 1)
      const handoff = await waitForValue(
        comments,
        rows => rows.find(c => c.body === conclusion && c.root_comment_id),
        'Missing manager handoff discussion',
        timeoutMs
      )
      await reply(`cloud-task-activity-card-${handoff.root_comment_id}`, confirmation)
      await waitForValue(
        read,
        issue => issue.status === 'completed',
        'Manager did not close the reviewed Issue after the user reply',
        timeoutMs
      )
      await waitForValue(
        comments,
        rows => rows.some(c => c.body === closed),
        'Manager confirmation turn did not finish',
        timeoutMs
      )
      assert.equal(resumes, 1)
    },
  }
}
