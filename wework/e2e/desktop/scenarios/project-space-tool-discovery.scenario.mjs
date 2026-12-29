import assert from 'node:assert/strict'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { projectIterationSteps } from '../modules/project-iteration-tools.mjs'
import { requestJson } from '../modules/collaboration-cloud-story-checks.mjs'
import { readCloudProjectTask } from '../modules/cloud-attachment-flow.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const PROMPT = 'WEWORK_E2E_SPACE_DISCOVERY: find the project spaces and inspect the target Issue.'
const PRIVATE_DESCRIPTION = 'SPACE_DISCOVERY_DESCRIPTION_FETCHED_ON_DEMAND'
const COMMENT = 'SPACE_DISCOVERY_COMMENT_PERSISTED'
const COMPLETE = 'SPACE_DISCOVERY_COMPLETE'
const FOLLOWUP =
  'WEWORK_E2E_SPACE_FOLLOWUP: re-read the same Issue and use its current description.'
const EDITED_DESCRIPTION = 'SPACE_DISCOVERY_DESCRIPTION_AFTER_EDIT'
const FOLLOWUP_COMPLETE = 'SPACE_FOLLOWUP_COMPLETE'
const CONTEXT_GATE = 'cloud-follow-up-background-context'
const BOARD_TAB = '[data-testid="workspace-tab-select-fixed-board"]'
const TASK_TAB = '[data-testid="workspace-tab-select-fixed-task"]'
const ASSISTANTS = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`

// A standalone personal session: only model responses are synthetic.
function createDiscoveryStory({ uiTimeoutMs, modelResponseTimeoutMs }) {
  let project
  let issue
  let steps
  let stepIndex = 0
  let firstRequest = true
  let followup = false
  let firstFollowupRequest = true
  let completedFollowups = 0
  const assertUnbound = value => assert.equal(value.bound, false)
  const args = () => ({ space_id: project.id, item_id: issue.id })

  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body)
      if (!followup) {
        assert.ok(input.includes(PROMPT))
        if (firstRequest) assert.equal(input.includes(PRIVATE_DESCRIPTION), false)
      } else if (firstFollowupRequest) {
        assert.ok(input.includes(FOLLOWUP))
        assert.equal(input.includes(EDITED_DESCRIPTION), false)
        firstFollowupRequest = false
      }
      const callId = () => `space-discovery-${stepIndex}`
      if (requestContainsToolOutput(body, callId())) {
        const result = readMcpToolOutput(body, callId())
        assert.doesNotThrow(() => JSON.parse(result), `${steps[stepIndex].name}: ${result}`)
        await steps[stepIndex].verify(JSON.parse(result))
        stepIndex++
      }
      const responseId = followup ? 'space-followup' : 'space-discovery'
      const step = steps[stepIndex]
      let events
      if (step) {
        const selection = mcpToolRequestEvents(body, {
          toolName: step.name,
          argumentsValue: step.args(),
          directToolName: `mcp__wework_space__${step.name}`,
          searchCallId: `${callId()}-search`,
          toolCallId: callId(),
        })
        if (firstRequest) {
          assert.equal(selection.mode, 'search', 'Project-space tools must be deferred')
          firstRequest = false
        }
        events = [...selection.events, responseCompleted(responseId)]
      } else {
        if (followup) completedFollowups++
        events = [
          assistantMessage(followup ? FOLLOWUP_COMPLETE : COMPLETE),
          responseCompleted(responseId),
        ]
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(responseId), ...events]))
      return true
    },
    async verify(control, { prepareIssue, openProject, readComments, cloudFollowup }) {
      const target = await prepareIssue()
      project = target.project
      issue = target.issue
      let space
      const runningIssue = Promise.withResolvers()
      const linkedIssues = Promise.withResolvers()
      let createdId
      steps = [
        { name: 'get_current_context', args: () => ({}), verify: assertUnbound },
        {
          name: 'list_spaces',
          args: () => ({}),
          verify: value => {
            const discovered = value.items.find(item => item.id === project.id)
            assert.ok(discovered)
            space = discovered.space
            assert.equal(value.matched_total, value.items.length)
            assert.equal(value.next_cursor, null)
            assert.equal(value.coverage.complete, true)
            assert.ok(value.coverage.sources.every(source => source.state === 'complete'))
          },
        },
        {
          name: 'get_board_item',
          args,
          verify: value => {
            assert.equal(value.id, issue.id)
            assert.equal(value.description, PRIVATE_DESCRIPTION)
            if (!cloudFollowup) assert.equal(value.status, issue.status)
          },
        },
        {
          name: 'add_board_item_comment',
          args: () => ({ ...args(), body: COMMENT }),
          verify: value => assert.equal(value.body, COMMENT),
        },
        { name: 'get_current_context', args: () => ({}), verify: assertUnbound },
      ]
      steps.push(...projectIterationSteps(() => space))
      if (target.member) {
        let memberId
        steps.push(
          {
            name: 'search_board_item_collaborator_candidates',
            args: () => ({ ...args(), query: target.member.user_name }),
            verify: value => {
              const matches = value.users.filter(user => user.user_name === target.member.user_name)
              assert.deepEqual(
                matches.map(user => user.id),
                [target.member.id]
              )
              memberId = matches[0].id
            },
          },
          {
            name: 'add_board_item_collaborator',
            args: () => ({ ...args(), user_id: memberId }),
            verify: value => assert.equal(value.user_id, memberId),
          },
          {
            name: 'list_board_item_collaborators',
            args,
            verify: value => assert.ok(value.some(user => user.user_id === memberId)),
          },
          {
            name: 'list_space_members',
            args: () => ({ space }),
            verify: value => assert.ok(!value.members.some(user => user.user_id === memberId)),
          },
          {
            name: 'remove_board_item_collaborator',
            args: () => ({ ...args(), user_id: memberId }),
            verify: value => assert.deepEqual(value, {}),
          },
          {
            name: 'list_board_item_collaborators',
            args,
            verify: value => assert.ok(!value.some(user => user.user_id === memberId)),
          },
          {
            name: 'search_space_member_candidates',
            args: () => ({ space, query: target.member.user_name }),
            verify: value => {
              const matches = value.users.filter(user => user.user_name === target.member.user_name)
              assert.equal(matches.length, 1)
              memberId = matches[0].id
              assert.equal(memberId, target.member.id)
            },
          },
          {
            name: 'add_space_member',
            args: () => ({ space, user_id: memberId }),
            verify: value => assert.equal(value.direct_role, 'Developer'),
          },
          {
            name: 'list_space_members',
            args: () => ({ space }),
            verify: value => {
              assert.equal(value.members.find(user => user.user_id === memberId)?.role, 'Developer')
            },
          }
        )
      }
      if (!cloudFollowup) {
        steps.push(
          {
            name: 'link_current_task',
            args: () => ({ space, item_id: issue.id }),
            verify: value => {
              assert.equal(value.state, 'linked')
              // The scheduler projects the running task after the link transaction commits.
              runningIssue.resolve(
                waitForValue(
                  target.readIssue,
                  item => item.status === 'in_progress',
                  'The linked Issue did not reflect the running task',
                  uiTimeoutMs
                )
              )
              return runningIssue.promise
            },
          },
          {
            name: 'get_current_context',
            args: () => ({}),
            verify: value => {
              assert.deepEqual(value.space_ref, space)
              assert.equal(value.item_id, issue.id)
              assert.equal(value.item.status, 'in_progress')
            },
          },
          {
            name: 'create_board_item',
            args: () => ({ space_id: project.id, item: { title: 'Second linked Issue' } }),
            verify: value => {
              createdId = value.id
              assert.ok(createdId && createdId !== issue.id)
              assert.equal(value.current_task_link.state, 'linked')
              assert.equal(value.current_task_link.item_id, createdId)
            },
          },
          {
            name: 'get_current_context',
            args: () => ({}),
            verify: value => {
              assert.deepEqual(value.space_ref, space)
              assert.equal(value.item_id, createdId)
              linkedIssues.resolve(target.readLinks(createdId))
              return linkedIssues.promise
            },
          },
          {
            name: 'unlink_current_task',
            args: () => ({ space, item_id: createdId }),
            verify: value => {
              assert.equal(value.state, 'unlinked')
              assert.equal(value.item_id, createdId)
            },
          },
          { name: 'get_current_context', args: () => ({}), verify: assertUnbound },
          {
            name: 'get_board_item',
            args,
            verify: value => {
              assert.equal(value.id, issue.id)
              assert.equal(value.status, 'in_progress')
            },
          },
          {
            name: 'link_current_task',
            args: () => ({ space, item_id: issue.id }),
            verify: value => {
              assert.equal(value.state, 'linked')
              assert.equal(value.item_id, issue.id)
            },
          },
          {
            name: 'get_current_context',
            args: () => ({}),
            verify: value => {
              assert.deepEqual(value.space_ref, space)
              assert.equal(value.item_id, issue.id)
            },
          }
        )
      }
      async function sendAndWait(prompt, completion) {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
          { enabled: true, timeoutMs: uiTimeoutMs }
        )
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        if (!cloudFollowup) {
          // Keep the renderer control channel free until both local reads complete.
          await withTimeout(
            Promise.all([runningIssue.promise, linkedIssues.promise]),
            modelResponseTimeoutMs,
            'Missing local Issue links'
          )
        }
        if (prompt === FOLLOWUP) {
          assert.ok(
            (
              await control.command(
                'getText',
                `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
              )
            ).includes(FOLLOWUP),
            'The cloud follow-up must appear immediately while its background context is pending'
          )
        }
        await control.command('waitFor', ASSISTANTS, {
          text: completion,
          timeoutMs: modelResponseTimeoutMs,
        })
      }
      await openProject()
      const prompt = target.member
        ? `${PROMPT} Invite ${target.member.user_name} to the Issue only, verify and revoke that invitation, then add them to the project and verify their role.`
        : PROMPT +
          ' Link this conversation to that Issue, create another Issue and unlink only the second. Check that no Issue is selected and the first is still in progress, then link the first again.'
      await sendAndWait(prompt, COMPLETE)
      if (!cloudFollowup) {
        const before = await linkedIssues.promise
        assert.equal(before.length, 2)
        const original = before.find(link => link.loop_item_id === issue.id)
        const second = before.find(link => link.loop_item_id === createdId)
        assert.ok(original && second)
        assert.equal(second.device_id, original.device_id)
        assert.equal(second.task_id, original.task_id)
        const remaining = await target.readLinks(createdId)
        assert.deepEqual(
          remaining.map(link => link.id),
          [original.id]
        )
        await control.command(
          'waitFor',
          ACTIVE_WORKBENCH_SELECTOR + ' [data-testid="work-item-guide-summary-title"]',
          {
            text: issue.title,
            timeoutMs: uiTimeoutMs,
          }
        )
      }
      assert.equal(stepIndex, steps.length)
      const comments = await readComments(project, issue)
      assert.equal(comments.filter(comment => comment === COMMENT).length, 1)
      if (target.member) {
        const roster = await cloudFollowup.readMembers(project.id)
        assert.equal(
          roster.find(user => user.user_id === target.member.id)?.direct_role,
          'Developer'
        )
      }
      if (cloudFollowup) {
        await waitForTranscriptState(
          control,
          snapshot => snapshot.pane?.status?.isBusy === false,
          'The original cloud task did not become idle before the source edit',
          uiTimeoutMs
        )
        const original = await cloudFollowup.readTask()
        steps.push({
          name: 'get_board_item',
          args,
          verify: value => {
            assert.equal(value.id, issue.id)
            assert.equal(value.description, EDITED_DESCRIPTION)
          },
        })
        followup = true
        await cloudFollowup.duringPendingContext(issue, original, async () => {
          await cloudFollowup.editIssue(issue, EDITED_DESCRIPTION)
          await sendAndWait(FOLLOWUP, FOLLOWUP_COMPLETE)
        })
        await waitForTranscriptState(
          control,
          snapshot => snapshot.pane?.status?.isBusy === false,
          'The follow-up did not settle on its original cloud task',
          uiTimeoutMs
        )
        assert.deepEqual(await cloudFollowup.readTask(), original)
        assert.equal(stepIndex, steps.length)
        assert.equal(completedFollowups, 1, 'The cloud follow-up must complete exactly once')
        const transcript = await control.command('getText', ASSISTANTS)
        assert.equal(transcript.split(FOLLOWUP_COMPLETE).length - 1, 1)
      }
      // The checkpoint runner discards its isolated Executor home and workspace.
    },
  }
}

export function createDesktopScenario(options) {
  let cloud
  let story = createDiscoveryStory(options)
  const { resultDir, workspacePath, uiTimeoutMs } = options
  return {
    requiresCloudEnvironment: true,
    setCloudEnvironment(environment) {
      cloud = environment
    },
    handleHttp(...args) {
      return story.handleHttp(...args)
    },
    async verify(control) {
      const local = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      await story.verify(control, {
        async prepareIssue() {
          const project = await local('projects.create', { name: 'On-demand project discovery' })
          const issue = await local('todos.create', {
            project_id: project.id,
            todo: { title: 'On-demand Issue', description: PRIVATE_DESCRIPTION },
          })
          return {
            project,
            issue,
            readIssue: () => local('todos.get', { project_id: project.id, task_id: issue.id }),
            readLinks: otherId => local('todos.bindings.batch', { task_ids: [issue.id, otherId] }),
          }
        },
        async openProject() {
          await createSingleRootLocalProject(control, workspacePath, 'project-space-discovery')
          await selectE2EModel(control)
        },
        async readComments(project, issue) {
          const comments = await local('todos.comment.list', {
            project_id: project.id,
            task_id: issue.id,
          })
          return comments.map(comment => comment.content)
        },
      })
      story = createDiscoveryStory(options)
      const backend = (path, body, method = 'POST') =>
        requestJson(
          cloud.backendUrl,
          cloud.authToken,
          path,
          body && {
            method,
            body: JSON.stringify(body),
          }
        )
      await story.verify(control, {
        async prepareIssue() {
          const workspace = await backend('/api/v1/workspaces', {
            name: 'On-demand discovery workspace',
          })
          const project = await backend(`/api/v1/workspaces/${workspace.id}/projects`, {
            name: 'On-demand cloud project discovery',
            task_provider: 'local',
            visibility: 'private',
          })
          const issue = await backend(`/api/v1/cloud-projects/${project.id}/loop-items`, {
            title: 'On-demand cloud Issue',
            description: PRIVATE_DESCRIPTION,
          })
          const username = `yingeng-${project.id}`
          const member = await backend('/api/admin/users', {
            user_name: username,
            password: `discovery-password-${project.id}`,
            role: 'user',
            auth_source: 'password',
          })
          return { project: { id: String(project.id) }, issue: { id: String(issue.id) }, member }
        },
        openProject: () => createCloudProjectFixture(control, workspacePath),
        cloudFollowup: {
          readMembers: projectId => backend(`/api/v1/cloud-projects/${projectId}/members`),
          readTask: () => readCloudProjectTask(control, cloud, workspacePath),
          async duringPendingContext(issue, address, followup) {
            const binding = await backend('/api/v1/loop-items/' + issue.id + '/tasks', {
              deviceId: address.deviceId,
              taskId: address.taskId,
              executionContext: { workspacePath: address.workspacePath },
            })
            assert.equal(binding.task_id, address.taskId)
            const projectId = binding.cloud_project_id
            const second = await backend(`/api/v1/cloud-projects/${projectId}/loop-items`, {
              title: 'Second cloud Issue',
            })
            const path = `/api/v1/loop-items/${second.id}/tasks`
            const task = {
              deviceId: address.deviceId,
              taskId: address.taskId,
              expectedProjectId: projectId,
            }
            const linked = await backend(path, { ...task, expectedBindingId: binding.id })
            assert.equal(linked.loop_item_id, String(second.id))
            assert.notEqual(linked.id, binding.id)
            const receipt = await backend(path, { ...task, expectedBindingId: linked.id }, 'DELETE')
            assert.equal(receipt.current, null)
            // Only an explicit selection can reuse the first link for the follow-up.
            const selected = await backend('/api/v1/loop-items/' + issue.id + '/tasks', {
              ...task,
              expectedBindingId: '',
              executionContext: { workspacePath: address.workspacePath },
            })
            assert.equal(selected.id, binding.id)
            assert.equal(selected.cloud_project_id, projectId)
            assert.equal(selected.loop_item_id, issue.id)
            const gates = runtimeTransportGates(control)
            await control.command('clickWhenEnabled', BOARD_TAB)
            await gates.arm({
              id: CONTEXT_GATE,
              kind: 'response',
              name: 'runtime_tasks.cloud_context',
              where: [
                { path: 'params.device_id', equals: address.deviceId },
                { path: 'params.task_id', equals: address.taskId },
              ],
            })
            try {
              await control.command('clickWhenEnabled', TASK_TAB)
              const held = await gates.wait(CONTEXT_GATE, undefined, uiTimeoutMs)
              assert.equal(String(held.value.result.loop_item?.id), issue.id)
              await followup()
              assert.equal(
                (await gates.read(CONTEXT_GATE)).deliveries,
                0,
                'Cloud follow-up must complete while the original Issue context is pending'
              )
              await gates.save(resultDir, 'cloud-follow-up-background-context.json', [CONTEXT_GATE])
            } finally {
              await gates.reset()
            }
          },
          async editIssue(issue, description) {
            const path = '/api/v1/loop-items/' + issue.id
            const current = await backend(path)
            const updated = await backend(path, { description, version: current.version }, 'PATCH')
            assert.equal(updated.description, description)
          },
        },
        async readComments(project, issue) {
          const comments = await backend(
            `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
          )
          return comments.map(comment => comment.body)
        },
      })
    },
  }
}
