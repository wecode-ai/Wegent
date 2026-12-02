import assert from 'node:assert/strict'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { requestJson } from '../modules/collaboration-cloud-story-checks.mjs'
import { readCloudProjectTask } from '../modules/cloud-attachment-flow.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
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

// A standalone personal session: only model responses are synthetic.
function createDiscoveryStory({ uiTimeoutMs, modelResponseTimeoutMs }) {
  let project
  let issue
  let steps
  let stepIndex = 0
  let firstRequest = true
  const assertUnbound = value => assert.equal(value.bound, false)
  const args = () => ({ space_id: project.id, item_id: issue.id })

  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      assert.ok(JSON.stringify(body).includes(PROMPT))
      if (firstRequest) {
        assert.equal(JSON.stringify(body).includes(PRIVATE_DESCRIPTION), false)
      }
      const callId = () => `space-discovery-${stepIndex}`
      if (requestContainsToolOutput(body, callId())) {
        const result = readMcpToolOutput(body, callId())
        assert.doesNotThrow(() => JSON.parse(result), `${steps[stepIndex].name}: ${result}`)
        steps[stepIndex].verify(JSON.parse(result))
        stepIndex++
      }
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
        events = [...selection.events, responseCompleted('space-discovery')]
      } else {
        events = [assistantMessage(COMPLETE), responseCompleted('space-discovery')]
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated('space-discovery'), ...events]))
      return true
    },
    async verify(control, { prepareIssue, openProject, readComments }) {
      const target = await prepareIssue()
      project = target.project
      issue = target.issue
      steps = [
        { name: 'get_current_context', args: () => ({}), verify: assertUnbound },
        {
          name: 'list_spaces',
          args: () => ({}),
          verify: value => {
            assert.ok(value.items.some(item => item.id === project.id))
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
          },
        },
        {
          name: 'add_board_item_comment',
          args: () => ({ ...args(), body: COMMENT }),
          verify: value => assert.equal(value.body, COMMENT),
        },
        { name: 'get_current_context', args: () => ({}), verify: assertUnbound },
      ]
      await openProject()
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
        { enabled: true, timeoutMs: uiTimeoutMs }
      )
      await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: COMPLETE,
          timeoutMs: modelResponseTimeoutMs,
        }
      )
      assert.equal(stepIndex, steps.length)
      const comments = await readComments(project, issue)
      assert.equal(comments.filter(comment => comment === COMMENT).length, 1)
      // The checkpoint runner discards its isolated Executor home and workspace.
    },
  }
}

export function createDesktopScenario(options) {
  let cloud
  let story = createDiscoveryStory(options)
  const { workspacePath, uiTimeoutMs } = options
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
          return { project, issue }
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
      const backend = (path, body) =>
        requestJson(
          cloud.backendUrl,
          cloud.authToken,
          path,
          body && {
            method: 'POST',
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
          return { project: { id: String(project.id) }, issue: { id: String(issue.id) } }
        },
        openProject: () => createCloudProjectFixture(control, workspacePath),
        async readComments(project, issue) {
          const comments = await backend(
            `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
          )
          return comments.map(comment => comment.body)
        },
      })
      await readCloudProjectTask(control, cloud, workspacePath)
    },
  }
}
