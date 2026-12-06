import assert from 'node:assert/strict'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import {
  openWorkspaceAgentConfiguration,
  selectWorkspaceIssueAgent,
} from './workspace-agent-setup.mjs'
import {
  configureFirstProjectExecutionEnvironment,
  createLocalCollaborationProject,
  openProjectAgentCreator,
  setAgentRuntimeExpanded,
  inCollaborationSidebar,
  waitForTestIdByText,
} from './workspace-flows.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const ACTIVITY_MESSAGE_PREFIX = 'cloud-task-activity-message-'
const PROJECT = 'ACP issue dispatch'
const AGENT = 'OpenCode workspace agent'
export const ACP_ISSUE_PROMPT = 'Verify the local collaboration ACP execution.'
export const ACP_ISSUE_RESULT = 'OpenCode completed the assigned ACP issue.'
const scoped = id => `${CONTENT} ${testId(id)}`

async function selectAgentModel(control, { runtime, runtimeLabel, modelKey }, timeoutMs) {
  const prefix = 'cloud-project-chat-agent'
  const environment = testId(`${prefix}-environment`)
  const runtimeSelector = testId(`${prefix}-runtime`)
  const modelSelector = testId(`${prefix}-model`)
  const configuredDevice = `${testId(`${prefix}-environment-menu`)} [role="option"]:not([data-testid$="policy:project_pool"]):not([data-testid$="policy:user_select"])`
  const identity = JSON.stringify(modelKey)
  const modelOption = `${testId(`${prefix}-model-menu`)} [role="option"][data-value='${identity}']`
  await setAgentRuntimeExpanded(control, `${prefix}-editor`, true, timeoutMs)
  await control.command('clickWhenEnabled', environment)
  await control.command('clickWhenEnabled', configuredDevice)
  await control.command('select', runtimeSelector, { value: runtime, timeoutMs })
  await control.command('waitFor', runtimeSelector, { text: runtimeLabel, timeoutMs })
  await control.command('scrollIntoView', modelSelector)
  await control.command('setExpanded', modelSelector, { value: 'true', timeoutMs, visible: true })
  await control.command('waitFor', modelOption, { timeoutMs })
  await control.command('scrollIntoView', modelOption)
  await control.command('select', modelSelector, { value: identity, timeoutMs })
  await control.command('waitFor', `${modelSelector}[data-value='${identity}']`, { timeoutMs })
}

async function setupAssignedAgent(
  control,
  rpc,
  { selection, timeoutMs, capture, agentName, projectName, modelScreenshot }
) {
  await control.command('clickWhenEnabled', testId('workspace-tab-select-fixed-board'))
  await createLocalCollaborationProject(control, CONTENT, projectName)
  await configureFirstProjectExecutionEnvironment(control, CONTENT, timeoutMs)
  const project = (await rpc('projects.list', {})).find(candidate => candidate.name === projectName)
  assert.ok(project, 'The local collaboration project must be persisted')
  await openWorkspaceAgentConfiguration(control, CONTENT, 'wework-local-workspace')
  await openProjectAgentCreator(control, scoped('project-agent-add'), timeoutMs)
  await control.command('fill', testId('cloud-project-chat-agent-display-name'), {
    value: agentName,
  })
  await selectAgentModel(control, selection, timeoutMs)
  await capture(modelScreenshot)
  await control.command('clickWhenEnabled', testId('cloud-project-chat-agent-save'))
  await control.command('waitFor', testId('cloud-project-chat-agent-editor'), { visible: false })
  const sourceRow = await waitForTestIdByText(
    control,
    scoped('project-agent-list'),
    'project-agent-row-',
    agentName,
    timeoutMs
  )
  const sourceId = sourceRow.slice('project-agent-row-'.length)
  await control.command(
    'clickWhenEnabled',
    inCollaborationSidebar(testId(`collaboration-workspace-project-${project.id}`), CONTENT)
  )
  return { project, sourceId }
}

async function createAssignedIssue(control, sourceId, timeoutMs, issuePrompt, issueDescription) {
  await selectCollaborationProjectView(control, CONTENT, 'board', timeoutMs)
  await control.command('clickWhenEnabled', scoped('collaboration-issue-create'))
  await control.command('fill', scoped('cloud-todo-title'), { value: issuePrompt })
  await control.command('fill', scoped('cloud-todo-detail-description'), {
    value: issueDescription,
  })
  await selectWorkspaceIssueAgent(
    control,
    scoped('cloud-todo-create-assignee'),
    sourceId,
    timeoutMs,
    'create'
  )
  await control.command('clickWhenEnabled', scoped('cloud-todo-create-confirm'))
  await control.command('waitFor', scoped('collaboration-issue-detail'), {
    text: issuePrompt,
    visible: true,
  })
}

export async function verifyLocalIssueDispatch(
  control,
  {
    selection,
    timeoutMs,
    capture,
    agentName,
    projectName,
    issuePrompt,
    issueReply,
    modelScreenshot,
    replyScreenshot,
    verifyModel,
    issueDescription = 'Respond with the result of this isolated verification in the Issue activity.',
  }
) {
  const rpc = (method, params) => requestExecutor(control, method, params, timeoutMs)
  const { project, sourceId } = await setupAssignedAgent(control, rpc, {
    selection,
    timeoutMs,
    capture,
    agentName,
    projectName,
    modelScreenshot,
  })
  await createAssignedIssue(control, sourceId, timeoutMs, issuePrompt, issueDescription)
  const issue = (await rpc('todos.list', { project_id: project.id })).find(
    row => row.title === issuePrompt
  )
  assert.ok(issue?.id)
  const execution = await until(
    async () => {
      const executions = await rpc('executions.list', {
        project_id: project.id,
        include_terminal: true,
      })
      return executions.find(row => row.loop_item_id === issue.id && row.runtime_task_id)
    },
    Boolean,
    'Local collaboration must bind the issued execution to a standard runtime task',
    timeoutMs
  )
  const { task } = await rpc('runtime.tasks.get', { taskId: execution.runtime_task_id })
  assert.equal(task?.runtime, selection.runtime)
  verifyModel(task.modelSelection)
  const replyId = await waitForTestIdByText(
    control,
    scoped('cloud-task-activity-list'),
    ACTIVITY_MESSAGE_PREFIX,
    issueReply,
    timeoutMs
  )
  const reply = scoped(replyId)
  await control.command('scrollIntoView', reply)
  await control.command('waitFor', reply, { text: issueReply, visible: true, timeoutMs })
  await capture(replyScreenshot)

  const messageId = replyId.slice(ACTIVITY_MESSAGE_PREFIX.length)
  const persistedReply = await until(
    async () => {
      const comments = await rpc('todos.comment.list', {
        project_id: project.id,
        task_id: issue.id,
      })
      return comments.find(comment => comment.message_id === messageId)
    },
    comment => comment?.status === 'completed' && comment.content?.includes(issueReply),
    'The local Issue must persist the complete displayed reply',
    timeoutMs
  )
  assert.equal(persistedReply.sender_type, 'agent')
  const copyReply = scoped(`cloud-task-activity-copy-markdown-${messageId}`)
  await control.command('scrollIntoView', copyReply, { timeoutMs })
  await control.command('clickWhenEnabled', copyReply, { timeoutMs })
  await control.command('waitFor', copyReply, { text: '已复制', timeoutMs })
  assert.equal(
    await control.command('getClipboardText', ''),
    persistedReply.content,
    'The Electron clipboard must contain the complete persisted local Issue reply'
  )
  return { issueId: issue.id, taskId: execution.runtime_task_id }
}

export function verifyAcpCollaboration(control, { providerId, model, ...options }) {
  return verifyLocalIssueDispatch(control, {
    agentName: AGENT,
    projectName: PROJECT,
    issuePrompt: ACP_ISSUE_PROMPT,
    issueReply: ACP_ISSUE_RESULT,
    ...options,
    selection: { runtime: 'acp', runtimeLabel: 'ACP', modelKey: ['acp', providerId, model] },
    modelScreenshot: 'acp-conversation-08-collaboration-model.png',
    replyScreenshot: 'acp-conversation-09-collaboration-result.png',
    verifyModel: selection => assert.equal(selection?.options?.providerInstanceId, providerId),
  })
}
