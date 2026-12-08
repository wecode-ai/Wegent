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
import {
  isCollaborationSubagentRequest,
  nativeSubagentCompletionPayload,
} from './subagent-request.mjs'

const CHILD = 'late_check'
const EARLY = '已委派检查，结果还没返回。'
const RESULT = '已核验子代理结果并完成后续处理。'

export function createNativeSubagentResumeStory() {
  let run

  return {
    handle(body, headers, response, reply) {
      if (!run || !JSON.stringify(body.input).includes(run.marker)) return false
      if (isCollaborationSubagentRequest(headers)) {
        run.child = () => reply(response, [assistantMessage(run.marker)])
        run.childResponse = response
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

      const spawn = toolOutputText(body, 'resume-spawn')
      if (spawn) run.childName = JSON.parse(spawn).task_name
      const input = (body.input ?? []).filter(item => item.role === 'user').map(modelMessageText)
      if (!input.some(message => message.includes('from the original request has completed'))) {
        reply(response, [assistantMessage(EARLY)])
        return true
      }

      const evidence = nativeSubagentCompletionPayload(body, run.childName)
      if (evidence === undefined) {
        reply(
          response,
          selectedToolCall(
            `resume-wait-${++run.waits}`,
            selectTool(body, 'wait_agent', {
              timeout_ms: 60000,
            })
          )
        )
        return true
      }
      assert.equal(evidence, run.marker)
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
      reply(response, [assistantMessage(RESULT)])
      return true
    },

    async verify({ rpc, request, until, user, project, roleId, participant, participantToken }) {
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
        run = { marker: `late-native-manual-${process.pid}`, waits: 0 }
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
          waits: 0,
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
      } finally {
        run?.childResponse?.destroy()
        run = undefined
      }
    },
  }
}
