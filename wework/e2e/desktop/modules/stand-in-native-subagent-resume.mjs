import { createExpiredResumeStory } from './stand-in-expired-resume.mjs'
import assert from 'node:assert/strict'
import { selectedToolCall } from './model-tool-calls.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { isCollaborationSubagentRequest } from './subagent-request.mjs'

const FIX = '已按评审意见修复，请复审。'
const REVIEW = '已在原会话复审修复。'
const CHILD = 'late_check'
const EARLY = '已委派检查，结果还没返回。'
const RESULT = '已核验子代理结果并完成后续处理。'

export function createNativeSubagentResumeStory() {
  const expired = createExpiredResumeStory()
  let run

  return {
    handle(body, headers, response, reply) {
      // A role's background report can quote an earlier Issue prompt, including its marker.
      // Let the scenario's delegatedTaskResultEvents read the real report instead.
      const latest = Array.isArray(body.input) && body.input.findLast(item => item.role === 'user')
      if (modelMessageText(latest).startsWith('Wework delegated task result:')) return false
      if (expired.handle(body, headers, response, reply)) return true
      if (!run) return false
      if (isCollaborationSubagentRequest(headers)) {
        if (!JSON.stringify(body.input).includes(run.marker)) return false
        run.child = () => reply(response, [assistantMessage(run.marker)])
        run.childResponse = response
        return true
      }
      const input = (body.input ?? []).filter(item => item.role === 'user').map(modelMessageText)
      const current = input.findLast(message => /late-native-(manual|assignment)-\d+/.test(message))
      if (!current?.includes(run.marker)) return false
      if (current.includes(FIX)) {
        assert.ok(run.followId)
        const closed = toolOutputText(body, 'review-close')
        if (!closed) {
          reply(
            response,
            mcpToolRequestEvents(body, {
              toolName: 'unfollow_issue',
              directToolName: 'mcp__wework_stand_in__unfollow_issue',
              searchCallId: 'review-close-search',
              toolCallId: 'review-close',
              argumentsValue: { followId: run.followId },
            }).events
          )
          return true
        }
        assert.equal(JSON.parse(closed).closed, true)
        reply(response, [assistantMessage(REVIEW)])
        return true
      }
      if (!run.spawned) {
        run.spawned = true
        reply(
          response,
          selectedToolCall(
            'resume-spawn',
            selectTool(body, 'spawn_agent', {
              task_name: CHILD,
              message: `Return the test evidence ${run.marker}.`,
              fork_turns: 'none',
            })
          )
        )
        return true
      }

      const continuation = current.includes('from the original request has completed') && current
      if (!continuation) {
        reply(response, [assistantMessage(EARLY)])
        return true
      }

      const evidence = continuation.trimEnd().split('\n').at(-1)
      assert.equal(evidence, `Native subagent evidence: ${JSON.stringify(run.marker)}`)
      assert.ok(run.released, 'The native result must come from the released child')
      if (run.issue && !requestContainsToolOutput(body, 'resume-assign')) {
        reply(
          response,
          mcpToolRequestEvents(body, {
            toolName: 'assign_board_item',
            directToolName: 'mcp__wework_space__assign_board_item',
            searchCallId: 'resume-assign-discovery',
            toolCallId: 'resume-assign',
            argumentsValue: {
              space_id: String(run.projectId),
              item_id: run.issue.id,
              assignee_type: 'user',
              assignee_id: String(run.senderId),
              notify_assignee: false,
            },
          }).events
        )
        return true
      }
      if (run.issue) {
        const receipt = toolOutputText(body, 'review-follow')
        if (!receipt) {
          reply(
            response,
            mcpToolRequestEvents(body, {
              toolName: 'follow_issue',
              directToolName: 'mcp__wework_stand_in__follow_issue',
              searchCallId: 'review-follow-search',
              toolCallId: 'review-follow',
              argumentsValue: {
                projectStore: 'cloud',
                projectId: run.projectId,
                issueId: run.issue.id,
              },
            }).events
          )
          return true
        }
        const { follow } = JSON.parse(receipt)
        assert.equal(follow.source.id, run.issue.id)
        assert.equal(follow.taskId, run.taskId)
        assert.ok(follow.id)
        run.followId = follow.id
      }
      reply(response, [assistantMessage(RESULT)])
      return true
    },

    async verify({
      control,
      executorHome,
      rpc,
      request,
      until,
      user,
      project,
      roleId,
      participant,
      participantToken,
    }) {
      const waitIdle = async (taskId, stage) =>
        (
          await until(
            () => rpc('runtime.tasks.get', { taskId }),
            value => value.task?.status === 'done' && value.task.running !== true,
            stage
          )
        ).task
      const releaseChild = async taskId => {
        await until(async () => Boolean(run.child), Boolean, 'The original native child must start')
        const before = await waitIdle(taskId, 'The parent must finish before the child is released')
        assert.ok(before.threadId)
        run.released = true
        run.child()
        run.childResponse = undefined
        await until(
          () => rpc('runtime.tasks.transcript', { taskId }),
          transcript => JSON.stringify(transcript).includes(RESULT),
          'A child completion must wake the original task without another user message'
        )
        const after = await waitIdle(taskId, 'The resumed native turn must finish')
        assert.equal(after.threadId, before.threadId)
      }

      try {
        run = { marker: `late-native-manual-${process.pid}` }
        const chat = await rpc('runtime.stand_in.conversation', {
          userId: user.id,
          roleId,
          message: `${run.marker}: delegate a check and report its result.`,
        })
        assert.ok(chat.taskId)
        await releaseChild(chat.taskId)

        await request(`/v1/cloud-projects/${project.id}/members`, {
          user_id: participant.id,
          role: 'Developer',
        })
        run = {
          marker: `late-native-assignment-${process.pid}`,
          projectId: project.id,
          senderId: participant.id,
        }
        const issue = await request(
          `/v1/cloud-projects/${project.id}/loop-items`,
          {
            title: `${run.marker}: 审查完成后将事项转回送审人`,
            tags: ['room'],
            assignee_user_id: user.id,
          },
          participantToken
        )
        run.issue = issue
        const [binding] = await until(
          () => request(`/v1/loop-items/${issue.id}/tasks`),
          rows => rows.length === 1,
          'The human assignment must automatically start the Issue assistant'
        )
        run.taskId = binding.task_id
        await releaseChild(binding.task_id)
        const updated = await request(`/v1/loop-items/${issue.id}`)
        assert.equal(String(updated.assignee_user_id), String(participant.id))
        const comments = await until(
          () =>
            request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`),
          rows => rows.some(row => row.body === RESULT),
          'The original Issue must receive the resumed conclusion'
        )
        assert.equal(comments.filter(row => row.body === RESULT).length, 1)
        assert.equal((await request(`/v1/loop-items/${issue.id}/tasks`)).length, 1)
        const before = await waitIdle(binding.task_id, 'The reviewer must finish the handoff')
        const path = `/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
        const fix = await request(path, { body: `${run.marker} ${FIX}` }, participantToken)
        assert.equal(fix.mentions?.length ?? 0, 0)
        assert.ok(!fix.reply_to_comment_id)
        const reviews = await until(
          () => request(path),
          rows => rows.some(row => row.body === REVIEW),
          'Explicit feedback after reassignment must resume the original reviewer'
        )
        assert.equal(reviews.filter(row => row.body === REVIEW).length, 1)
        const after = await waitIdle(binding.task_id, 'The re-review must finish')
        assert.equal(after.threadId, before.threadId)
        assert.ok(
          JSON.stringify(
            await rpc('runtime.tasks.transcript', { taskId: binding.task_id })
          ).includes(REVIEW)
        )
        assert.equal((await request(`/v1/loop-items/${issue.id}/tasks`)).length, 1)
        assert.equal(
          String((await request(`/v1/loop-items/${issue.id}`)).assignee_user_id),
          String(participant.id)
        )
        // The next story reuses this thread, including the completed review in its history.
        run = undefined
        await expired.verify({
          control,
          executorHome,
          rpc,
          until,
          user,
          binding,
          threadId: after.threadId,
          previous: REVIEW,
        })
      } finally {
        run?.childResponse?.destroy()
        run = undefined
      }
    },
  }
}
