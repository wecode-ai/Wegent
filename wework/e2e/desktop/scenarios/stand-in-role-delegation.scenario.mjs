import assert from 'node:assert/strict'
import { fixtureAssistantRequest } from '../modules/stand-in-onboarding-fixture.mjs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { selectDesktopView } from '../modules/workbench-navigation.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { ACTIVE_WORKBENCH_SELECTOR, DEFAULT_MODEL_ID } from '../modules/shared.mjs'
import {
  shellCommandPollResponse,
  shellCommandResponse,
} from '../modules/shell-command-response.mjs'
import { createRoleReworkStory } from '../modules/stand-in-role-rework.mjs'
import {
  createOwnerFollowupStory,
  ownerFollowupRoles,
} from '../modules/stand-in-role-owner-followup.mjs'
import {
  MULTI_REPO_PROJECT_KEY,
  createMultiRepoDelegationStory,
  grantMultiRepoRoleWritePermission,
  multiRepoRole,
  prepareMultiRepoFixtures,
} from '../modules/stand-in-role-multi-repo.mjs'
import { openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import { storyUntil } from '../modules/stand-in-source-story-evidence.mjs'
import {
  createNativeProfileWaiter,
  createStandInRoleBrowserChecks,
} from '../modules/stand-in-role-browser-checks.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  delegatedTaskResultEvents,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  modelMessageText,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'

const USER = 9001
const ROOT = '[data-testid="stand-in-overview"]'
const PRIMARY = '[data-testid="stand-in-role-selector"] [data-testid="stand-in-primary-open"]'
const CHAT = `${ROOT} [data-testid="stand-in-conversation"]`
const EDITOR = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
const CARD = `${CHAT} [data-testid="stand-in-delegated-work"]`
const TOGGLE = `${CARD} [data-testid="stand-in-delegated-work-toggle"]`
const ROW = `${CARD} [data-testid="stand-in-delegated-work-open"]`
const DETAILS = '[data-testid="stand-in-details-open"]'
const POPOVER = '[data-testid="stand-in-details-popover"]'
const ACTIVE = `${POPOVER} [data-testid="stand-in-details-active-delegations"]`
const PANEL_TOGGLE = '[data-testid="stand-in-delegation-panel-toggle"]'
const PANEL = '[data-testid="stand-in-delegation-panel"]'
const ORDINARY_TASK = '核对发布日历'
const ORDINARY_RESULT = '发布日历已核对。'
const REQUEST = '请准备周五的发布方案，核实迁移风险，并交给公告编辑起草公告。'
const AMBIGUOUS = '这次发布有些风险，找合适的角色帮我看看。'
const CLARIFICATION = '整体发布风险由发布工程核对，迁移和回滚由数据库角色核对。你希望先查哪一块？'
const FOLLOW_UP = '发布窗口定在周五下午，我还能继续跟你聊吗？'
const FOLLOW_UP_REPLY = '可以，分工仍在进行。'
const AUDIENCE_QUESTION = '这份发布公告面向哪些读者？'
const AUDIENCE_CALL = 'release-announcement-audience'
const WORKSPACE_WRITE_CALL = 'role-workspace-permission-write'
const READ_ONLY_WRITE_CALL = 'role-readonly-permission-write'
const WORKSPACE_FILE = 'role-workspace-permission.txt'
const READ_ONLY_FILE = 'role-readonly-permission.txt'
const WRITE_ALLOWED = 'ROLE_WORKSPACE_WRITE_ALLOWED'
const WRITE_BLOCKED = 'ROLE_WORKSPACE_WRITE_BLOCKED'
const READ_ONLY_FOLLOW_UP = '请核对这条任务恢复只读后的工作区写入权限。'
const READ_ONLY_RESULT = '已确认只读任务无法直接写入工作区。'
const FINAL = '发布方案已汇总：迁移可回滚，公告草稿已就绪。'
const CANCEL_REQUEST = '请并行核对下次发布窗口和公告读者。'
const RETRY_REQUEST = '请分别核验备用环境和通知渠道。'
const RETRY_WORK = [
  { title: '核验备用环境', message: '核验备用环境是否就绪。' },
  { title: '核验通知渠道', message: '核验维护通知渠道是否就绪。' },
]
const RETRY_FINAL = '备用环境和通知渠道均已核验。'
const CANCEL_WORK = [
  { title: '核对下次发布窗口', message: '核对下一次发布的窗口安排，等待排期数据。' },
  { title: '核对公告读者', message: '核对下一次发布公告的读者范围，等待名单数据。' },
]
const roles = [
  { id: 'release-engineering', name: '发布工程', prompt: '核实发布风险' },
  { id: 'release-writing', name: '公告编辑', prompt: '起草发布公告' },
  { id: 'release-database', name: '数据库', prompt: '核实迁移和回滚' },
]
const work = [
  { title: '核实发布风险', message: '核实这次发布的整体风险，必要时请数据库角色协助。' },
  { title: '起草公告', message: '起草周五发布公告，留待主助理汇总。' },
  { title: '核实迁移回滚', message: '检查本次数据库迁移是否支持回滚，并给出核验结论。' },
]

function writeProbe(file) {
  return process.platform === 'win32'
    ? `try { Set-Content -LiteralPath '${file}' -Value '${WRITE_ALLOWED}' -NoNewline -ErrorAction Stop; Write-Output '${WRITE_ALLOWED}' } catch { Write-Output '${WRITE_BLOCKED}' }`
    : `if printf '%s' '${WRITE_ALLOWED}' > '${file}'; then printf '%s\\n' '${WRITE_ALLOWED}'; else printf '%s\\n' '${WRITE_BLOCKED}'; fi`
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
  workspacePath,
}) {
  const taskIds = new Map()
  const reported = new Map()
  const waitingModels = new Map()
  const cancellationTasks = new Map()
  const retryTasks = new Map()
  const retryRuns = [0, 0]
  let readOnlyFollowUpReported = false
  let writingWorkspace
  let sequence = 0
  const reply = (response, events) => {
    const id = `role-delegation-${++sequence}`
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  }
  const tool = (body, name, id, args = {}, server = 'wework_stand_in') =>
    mcpToolRequestEvents(body, {
      toolName: name,
      directToolName: `mcp__${server}__${name}`,
      argumentsValue: args,
      searchCallId: `${id}-discovery`,
      toolCallId: id,
    }).events
  const browserChecks = createStandInRoleBrowserChecks(reply)

  const rework = createRoleReworkStory({
    roles,
    reply,
    tool,
    writeProbe,
    writeAllowed: WRITE_ALLOWED,
    uiTimeoutMs,
    modelResponseTimeoutMs,
  })
  const ownerFollowup = createOwnerFollowupStory({ reply, tool })
  const multiRepo = createMultiRepoDelegationStory({ reply, tool, modelResponseTimeoutMs })

  function delegate(body, index) {
    const role = roles[index]
    return tool(body, 'delegate_role_task', role.id, {
      roleId: role.id,
      requestId: role.id,
      ...work[index],
    })
  }

  function readAcceptance(body, index) {
    const role = roles[index]
    if (!requestContainsToolOutput(body, role.id)) return false
    const output = readMcpToolOutput(body, role.id)
    assert.ok(output.startsWith('{'), `The role ${role.name} could not accept its task: ${output}`)
    const result = JSON.parse(output)
    assert.ok(result.taskId && result.success !== false, JSON.stringify(result))
    taskIds.set(role.id, result.taskId)
    return true
  }

  const audienceQuestion = body =>
    selectedToolCall(
      AUDIENCE_CALL,
      selectTool(body, 'request_user_input', {
        questions: [
          {
            header: '公告读者',
            id: 'audience',
            question: AUDIENCE_QUESTION,
            options: [
              { label: '内部团队', description: '为参与发布的同事起草。' },
              { label: '产品用户', description: '为使用产品的用户起草。' },
            ],
          },
        ],
      })
    )

  let cloud
  let assistantOwnerToken
  return {
    setCloudEnvironment(environment, token) {
      cloud = environment
      assistantOwnerToken = token
    },
    // The permission probes need an actual filesystem sandbox. Without a
    // Windows backend, Codex asks for approval before running the probe.
    codexConfigToml: process.platform === 'win32' ? '[windows]\nsandbox = "unelevated"\n' : '',
    async prepareApp() {
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify([
          {
            slug: DEFAULT_MODEL_ID,
            fields: { experimental_supported_tools: ['request_user_input_async'] },
          },
        ])
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
    },
    async handleHttp(request, response, url) {
      if (browserChecks.handleHttp(request, response, url)) return true
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      if (
        isReplyPredictionRequest(body) ||
        ['prewarm', 'compaction'].includes(codexRequestKind(body))
      ) {
        return false
      }
      const latestUser = (body.input ?? []).findLast(item => item.role === 'user')
      const latest = JSON.stringify(latestUser ?? '')
      if (browserChecks.handleModel(body, latest, response)) return true
      if (latest.includes(READ_ONLY_FOLLOW_UP)) {
        const result = accountCommandResult(body.input, READ_ONLY_WRITE_CALL)
        if (!result) {
          reply(
            response,
            shellCommandResponse(
              body,
              READ_ONLY_WRITE_CALL,
              writeProbe(READ_ONLY_FILE),
              writingWorkspace
            )
          )
        } else if (result.sessionId) {
          reply(response, shellCommandPollResponse(body, result.pollId, result.sessionId))
        } else {
          assert.match(result.output, new RegExp(WRITE_BLOCKED))
          reply(response, [assistantMessage(READ_ONLY_RESULT)])
        }
        return true
      }
      const answer = toolOutputText(body, AUDIENCE_CALL)
      if (answer !== null) {
        assert.deepEqual(JSON.parse(answer), { answers: { audience: { answers: ['内部团队'] } } })
        reply(response, [assistantMessage('面向内部团队的公告草稿已就绪。')])
        return true
      }
      if (latest.includes(work[1].message)) {
        const result = accountCommandResult(body.input, WORKSPACE_WRITE_CALL)
        if (result) {
          if (result.sessionId) {
            reply(response, shellCommandPollResponse(body, result.pollId, result.sessionId))
          } else {
            assert.match(result.output, new RegExp(WRITE_ALLOWED))
            reply(response, audienceQuestion(body))
          }
          return true
        }
      }
      const results = delegatedTaskResultEvents(body)
      if (results) {
        const child = latest.match(/taskId=([^,]+),/)?.[1]
        if (results[0]?.item?.role === 'assistant' && [...retryTasks.values()].includes(child)) {
          const completedRetry = child === retryTasks.get(0) && latest.includes('status=done,')
          if (completedRetry) assert.ok(JSON.stringify(results).includes('备用环境已就绪。'))
          reply(response, completedRetry ? [assistantMessage(RETRY_FINAL)] : [])
          return true
        }
        if (rework.handleResult(body, response, child, latest, results)) return true
        if (multiRepo.handleResult(body, response, child, latest, results)) return true
        if ([...cancellationTasks.values()].includes(child)) {
          reply(response, [])
          return true
        }
        const finalResult = results[0]?.item?.role === 'assistant'
        if (finalResult && [taskIds.get(roles[0].id), taskIds.get(roles[1].id)].includes(child)) {
          const resultId = latest.match(/resultId=([^,]+),/)?.[1]
          assert.ok(resultId, 'A branch report must identify its execution result')
          if (
            child === taskIds.get(roles[1].id) &&
            JSON.stringify(results).includes(READ_ONLY_RESULT)
          ) {
            assert.equal(readOnlyFollowUpReported, false, 'The follow-up must report once')
            assert.ok(reported.has(child), 'The original branch must have reported first')
            assert.notEqual(resultId, reported.get(child), 'The follow-up must have a new result')
            assert.ok(latest.includes('status=done,'), 'The follow-up must complete successfully')
            readOnlyFollowUpReported = true
            reply(response, [])
            return true
          }
          if (
            browserChecks.handleDelegatedResult({
              child,
              writingTaskId: taskIds.get(roles[1].id),
              resultId,
              reported,
              results,
              latest,
              response,
            })
          )
            return true
          assert.equal(
            reported.has(child),
            false,
            'A branch must report only after aggregating its children'
          )
          reported.set(child, resultId)
          reply(response, reported.size === 2 ? [assistantMessage(FINAL)] : [])
        } else {
          reply(response, results)
        }
        return true
      }
      if (rework.handleRequest(body, response, latest)) return true
      if (ownerFollowup.handleRequest(body, response, latest, url.origin)) return true
      if (multiRepo.handleRequest(body, response, modelMessageText(latestUser))) return true
      for (const [index, item] of RETRY_WORK.entries()) {
        if (!latest.includes(item.message)) continue
        retryRuns[index] += 1
        if (index === 0 && retryRuns[index] === 1) {
          const id = `role-failure-${++sequence}`
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            createSse([
              responseCreated(id),
              {
                type: 'response.failed',
                response: {
                  id,
                  status: 'failed',
                  error: {
                    code: 'invalid_prompt',
                    message: 'The model rejected this execution attempt.',
                  },
                },
              },
            ])
          )
        } else if (index === 0) {
          waitingModels.set('retry', { response, body })
        } else {
          reply(response, [assistantMessage('通知渠道已就绪。')])
        }
        return true
      }
      if (latest.includes(RETRY_REQUEST)) {
        for (const [index, item] of RETRY_WORK.entries()) {
          const id = `retry-delegation-${index}`
          if (!requestContainsToolOutput(body, id)) {
            reply(
              response,
              tool(body, 'delegate_role_task', id, {
                roleId: roles[index].id,
                requestId: id,
                ...item,
              })
            )
            return true
          }
          const result = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(result.accepted, true)
          retryTasks.set(index, result.taskId)
        }
        reply(response, [assistantMessage('已分派两项核验。')])
        return true
      }
      for (const [index, work] of CANCEL_WORK.entries()) {
        if (!latest.includes(work.message)) continue
        waitingModels.set(`cancel-${index}`, { response, body })
        return true
      }
      if (latest.includes(CANCEL_REQUEST)) {
        for (const [index, work] of CANCEL_WORK.entries()) {
          const id = `cancel-delegation-${index}`
          if (!requestContainsToolOutput(body, id)) {
            reply(
              response,
              tool(body, 'delegate_role_task', id, {
                roleId: roles[index].id,
                requestId: id,
                ...work,
              })
            )
            return true
          }
          const result = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(result.accepted, true)
          cancellationTasks.set(index, result.taskId)
        }
        reply(response, [assistantMessage('两项核对已分派。')])
        return true
      }
      if (latest.includes(work[1].message) || latest.includes(work[2].message)) {
        const index = latest.includes(work[1].message) ? 1 : 2
        assert.equal(waitingModels.has(index), false, `Role ${index} must start once`)
        waitingModels.set(index, { response, body })
        return true
      }
      if (latest.includes(work[0].message)) {
        reply(
          response,
          readAcceptance(body, 2) ? [assistantMessage('等待数据库核验。')] : delegate(body, 2)
        )
        return true
      }
      if (latest.includes(AMBIGUOUS)) {
        if (!requestContainsToolOutput(body, 'ambiguity-directory')) {
          reply(response, tool(body, 'list_delegate_roles', 'ambiguity-directory'))
        } else {
          const directory = JSON.parse(readMcpToolOutput(body, 'ambiguity-directory')).roles
          assert.ok(directory.some(role => role.id === roles[0].id && role.available))
          assert.ok(directory.some(role => role.id === roles[2].id && role.available))
          reply(response, [assistantMessage(CLARIFICATION)])
        }
        return true
      }
      if (latest.includes(ORDINARY_TASK)) {
        reply(response, [assistantMessage(ORDINARY_RESULT)])
        return true
      }
      if (latest.includes(FOLLOW_UP)) {
        reply(response, [assistantMessage(FOLLOW_UP_REPLY)])
        return true
      }
      if (!latest.includes(REQUEST)) return false
      if (!requestContainsToolOutput(body, 'role-directory')) {
        reply(response, tool(body, 'list_delegate_roles', 'role-directory'))
        return true
      }
      const directory = JSON.parse(readMcpToolOutput(body, 'role-directory')).roles
      assert.ok(
        roles.every(role => directory.some(entry => entry.id === role.id && entry.available))
      )
      reply(
        response,
        !readAcceptance(body, 0)
          ? delegate(body, 0)
          : !readAcceptance(body, 1)
            ? delegate(body, 1)
            : [assistantMessage('已交给发布工程和公告编辑。')]
      )
      return true
    },

    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      browserChecks.prepare(control)
      await ensureExperimentalFeaturesEnabled(control)
      await selectDesktopView(control, 'board', uiTimeoutMs)
      await selectDesktopView(control, 'task', uiTimeoutMs)
      const before = await rpc('runtime.stand_in.personal.get', { userId: USER })
      const catalog = await rpc('runtime.runner.catalog', {})
      const selected = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(selected, 'A real Codex execution route is required')
      const configuredRoles = [...roles, ...ownerFollowupRoles]
      const [workspaces, multiRepos] = await Promise.all([
        Promise.all(
          configuredRoles.map(async role => {
            const path = join(workspacePath, role.id)
            await mkdir(path, { recursive: true })
            return realpath(path)
          })
        ),
        prepareMultiRepoFixtures(workspacePath),
      ])
      multiRepo.setRepos(multiRepos)
      writingWorkspace = workspaces[1]
      for (const [index, role] of configuredRoles.entries()) {
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({
            projectKey: role.id,
            name: role.name,
            path: workspaces[index],
          }),
        })
      }
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({
          projectKey: MULTI_REPO_PROJECT_KEY,
          name: multiRepoRole.name,
          roots: [multiRepos.primaryRepo, multiRepos.secondaryRepo],
        }),
      })
      const model = {
        runtime: selected.runtime,
        provider: selected.provider,
        model_id: selected.model_id,
      }
      await rpc('runtime.stand_in.personal.save', {
        userId: USER,
        settings: {
          ...before,
          primary: {
            ...before.primary,
            enabled: true,
            prompt: before.primary?.prompt ?? '',
            preferences: before.primary?.preferences ?? '',
            model,
          },
          roles: [
            ...configuredRoles.map((role, index) => ({
              ...role,
              enabled: true,
              version: 0,
              model,
              executionDeviceId: before.executionDeviceId,
              workspace: {
                projectKey: role.id,
                workspacePath: workspaces[index],
                executionMode: 'current_workspace',
              },
              collaboration: {
                enabled: false,
                allProjects: false,
                projects: [],
                excludedProjects: [],
                tags: [],
              },
            })),
            {
              ...multiRepoRole,
              enabled: true,
              version: 0,
              model,
              executionDeviceId: before.executionDeviceId,
              workspace: {
                projectKey: MULTI_REPO_PROJECT_KEY,
                executionMode: 'git_worktree',
                branch: 'develop',
              },
              collaboration: {
                enabled: false,
                allProjects: false,
                projects: [],
                excludedProjects: [],
                tags: [],
              },
            },
          ],
        },
      })
      try {
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command('clickWhenEnabled', PRIMARY)
        await control.command('waitFor', CHAT)
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-overview-role-release-writing"]'
        )
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', '[data-testid="stand-in-advanced-open"]')
        const settingsMode =
          '[data-testid="stand-in-task-permissions"] [data-testid="permission-mode-menu-button"]'
        await control.command('clickWhenEnabled', `${settingsMode}[aria-label*="只读"]`)
        await control.command('clickWhenEnabled', '[data-testid="permission-mode-workspace-write"]')
        await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
        await control.command('waitFor', '[data-testid="stand-in-saved"]')
        await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
        await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
          visible: false,
        })
        await control.command('clickWhenEnabled', PRIMARY)
        await control.command('waitFor', EDITOR)
        const executorLog = join(resultDir, 'executor.log')
        const waitForNativeProfile = createNativeProfileWaiter(executorLog, uiTimeoutMs)
        const ordinaryTaskId = 'stand-in-delegation-story-ordinary-task'
        const ordinaryProjectKey = 'stand-in-delegation-story-ordinary-project'
        const ordinaryWorkspace = join(workspacePath, ordinaryProjectKey)
        await mkdir(ordinaryWorkspace, { recursive: true })
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({
            projectKey: ordinaryProjectKey,
            name: 'Release calendar',
            path: await realpath(ordinaryWorkspace),
          }),
        })
        const origin = {
          type: 'stand_in_task',
          initiatedBy: 'stand_in',
          standInId: '@primary',
          userId: USER,
          deviceId: before.executionDeviceId,
        }
        const ordinaryTask = await rpc('runtime.tasks.create', {
          taskId: ordinaryTaskId,
          title: ORDINARY_TASK,
          runtime: 'codex',
          workspacePath: ordinaryWorkspace,
          message: ORDINARY_TASK,
          origin,
          executionRequest: {
            task_id: ordinaryTaskId,
            subtask_id: ordinaryTaskId,
            user_id: USER,
            prompt: ORDINARY_TASK,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Calendar verification' }],
            model_config: { model_id: model.model_id, model_provider: model.provider },
            origin,
          },
          modelSelection: {
            modelName: model.model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        })
        assert.equal(ordinaryTask.accepted, true)
        const send = async text => {
          await control.command('waitFor', EDITOR, { visible: true, timeoutMs: uiTimeoutMs })
          await control.command('fill', EDITOR, { value: text })
          await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
        }
        const waitForReply = text =>
          control.command('waitFor', `${CHAT} [data-testid="assistant-message-content"]`, {
            text,
            timeoutMs: modelResponseTimeoutMs,
          })
        let card = CARD
        let toggle = TOGGLE
        let row = ROW
        const readBranches = () =>
          rpc('runtime.stand_in.role_task.branches', {
            userId: USER,
            taskId: 'stand-in-chat-9001-primary',
          })
        const waitForLocalCompletion = ids =>
          storyUntil(
            readBranches,
            ({ items }) =>
              ids.every(taskId =>
                items.some(
                  branch =>
                    branch.taskId === taskId &&
                    branch.status === 'done' &&
                    branch.statusSource === 'local_execution'
                )
              ),
            uiTimeoutMs,
            'The dispatcher must report completed local executions'
          )
        const selectDelegation = async taskId => {
          const { items } = await storyUntil(
            readBranches,
            ({ items }) => items.some(branch => branch.taskId === taskId),
            uiTimeoutMs,
            `Delegation group should contain ${taskId}`
          )
          const root = items.find(branch => branch.taskId === taskId).root
          card = `${CARD}[data-delegation-root="${root}"]`
          toggle = `${card} [data-testid="stand-in-delegated-work-toggle"]`
          row = `${card} [data-testid="stand-in-delegated-work-open"]`
        }
        const expandDelegation = async () => {
          if (
            Number(await control.command('getElementCount', `${toggle}[aria-expanded="true"]`)) ===
            0
          ) {
            await control.command('clickWhenEnabled', toggle)
          }
          await control.command('waitFor', `${toggle}[aria-expanded="true"]`, {
            visible: true,
            timeoutMs: uiTimeoutMs,
          })
        }
        await send(AMBIGUOUS)
        await waitForReply(CLARIFICATION)
        assert.equal(taskIds.size, 0)
        assert.equal(Number(await control.command('getElementCount', card)), 0)
        await captureScreenshot(control, '01-role-clarification.png', ROOT)
        await send(REQUEST)
        await control.command('waitFor', card, { timeoutMs: modelResponseTimeoutMs })
        await expandDelegation()
        for (const role of roles) {
          await control.command('waitFor', row, {
            text: role.name,
            timeoutMs: modelResponseTimeoutMs,
          })
        }
        assert.equal(Number(await control.command('getElementCount', row)), 3)
        await control.command('waitFor', toggle, { text: '进行中' })
        await captureScreenshot(control, '02-specialist-branches.png', ROOT)
        await control.command('clickWhenEnabled', DETAILS)
        await control.command('waitFor', ACTIVE, { text: '起草公告', visible: true })
        await control.command('waitFor', ACTIVE, { text: '等待子任务', visible: true })
        await storyUntil(
          readBranches,
          ({ items }) =>
            items.some(
              branch =>
                branch.taskId === taskIds.get(roles[0].id) &&
                branch.status === 'running' &&
                branch.statusSource === 'local_execution' &&
                branch.waitingForChildren === true
            ),
          uiTimeoutMs,
          'The dispatcher must retain the settled parent until its child finishes'
        )
        await captureScreenshot(control, '02a-active-delegations-in-details.png')
        await control.command('press', POPOVER, { key: 'Escape' })
        await control.command('waitFor', POPOVER, { visible: false })
        await storyUntil(
          () => Promise.resolve(waitingModels.has(1) && waitingModels.has(2)),
          Boolean,
          modelResponseTimeoutMs,
          'Both independent branches must reach their model before either is released'
        )
        await send(FOLLOW_UP)
        await waitForReply(FOLLOW_UP_REPLY)
        await captureScreenshot(control, '03-conversation-remains-available.png', ROOT)
        const timeline = JSON.parse(
          await control.command(
            'getElementMetrics',
            `${CHAT} [data-testid="user-message-content"], ${card}`,
            { value: 'includeText' }
          )
        )
        const requestIndex = timeline.findIndex(element => element.text === REQUEST)
        const followUpIndex = timeline.findIndex(element => element.text === FOLLOW_UP)
        const cardIndex = timeline.findIndex(
          element => element.testId === 'stand-in-delegated-work'
        )
        assert.ok(
          requestIndex >= 0 && requestIndex < cardIndex && cardIndex < followUpIndex,
          `The delegation stays between request and follow-up: request=${requestIndex}, card=${cardIndex}, follow-up=${followUpIndex}`
        )
        reply(waitingModels.get(2).response, [assistantMessage('数据库迁移支持回滚。')])
        const writing = waitingModels.get(1)
        reply(
          writing.response,
          shellCommandResponse(
            writing.body,
            WORKSPACE_WRITE_CALL,
            writeProbe(WORKSPACE_FILE),
            writingWorkspace
          )
        )
        await control.command('waitFor', card, {
          text: AUDIENCE_QUESTION,
          timeoutMs: modelResponseTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          `${card} [data-testid="stand-in-delegated-work-reply"]`
        )
        await captureScreenshot(control, '04-specialist-question-inline.png', ROOT)
        await control.command('clickWhenEnabled', `${card} [data-testid="interaction-answer-0"]`)
        await waitForReply(FINAL)
        assert.equal(taskIds.size, 3)
        await waitForLocalCompletion([...taskIds.values()])
        await control.command('waitFor', toggle, {
          text: '已完成 3/3',
          timeoutMs: uiTimeoutMs,
        })
        await expandDelegation()
        assert.equal(
          await control.command(
            'getElementCount',
            `${card} [data-testid="stand-in-delegated-work-cancel-branch"], ${card} [data-testid="stand-in-delegated-work-cancel-all"]`
          ),
          '0',
          'Completed delegated tasks no longer offer cancellation'
        )
        await captureScreenshot(control, '05-result-in-original-chat.png', ROOT)
        await control.command('clickWhenEnabled', DETAILS)
        await control.command('waitFor', POPOVER, { visible: true })
        assert.equal(Number(await control.command('getElementCount', ACTIVE)), 0)
        await captureScreenshot(control, '05a-completed-delegation-out-of-details.png')
        await control.command('press', POPOVER, { key: 'Escape' })
        await control.command('waitFor', POPOVER, { visible: false })
        const [chatBeforeDelegation] = JSON.parse(await control.command('getElementMetrics', CHAT))
        await control.command('clickWhenEnabled', PANEL_TOGGLE)
        await control.command('waitFor', `${PANEL}[role="dialog"]`, {
          text: '已完成 3/3',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        const [chatWithDelegation] = JSON.parse(await control.command('getElementMetrics', CHAT))
        assert.ok(chatBeforeDelegation?.width > 0, 'The assistant conversation is visible')
        assert.equal(
          chatWithDelegation?.width,
          chatBeforeDelegation.width,
          'The delegation popover must not resize the assistant conversation'
        )
        await control.command('waitFor', `${PANEL} [data-testid="stand-in-sidebar-task"]`, {
          text: ORDINARY_TASK,
          visible: true,
        })
        const activityList = `${PANEL} [data-testid="stand-in-sidebar-activity-list"]`
        await control.command(
          'waitFor',
          `${activityList} > li > [data-testid="stand-in-delegated-work"]`,
          {
            visible: true,
          }
        )
        await control.command(
          'waitFor',
          `${activityList} > li > [data-testid="stand-in-sidebar-task"]`,
          {
            text: ORDINARY_TASK,
            visible: true,
          }
        )
        await captureScreenshot(control, '05b-delegation-and-tasks-panel.png')
        await control.command('press', PANEL, { key: 'Escape' })
        await control.command('waitFor', PANEL, { visible: false })
        assert.equal(reported.size, 2)
        for (const [index, role] of roles.entries()) {
          const { task } = await rpc('runtime.tasks.get', { taskId: taskIds.get(role.id) })
          assert.equal(task.runtimeHandle.origin.standInId, role.id)
          assert.equal(await realpath(task.workspacePath), workspaces[index])
        }
        const writingTaskId = taskIds.get(roles[1].id)
        await waitForNativeProfile(writingTaskId, ':workspace')
        await waitForNativeProfile(taskIds.get(roles[0].id), 'wework-source-read')
        assert.equal(await readFile(join(writingWorkspace, WORKSPACE_FILE), 'utf8'), WRITE_ALLOWED)
        // A compact viewport can unmount the original request after the result and panel visit.
        await control.command(
          'scrollToRatioAsUser',
          `${CHAT} [data-testid="right-workspace-chat-scroll-area"]`,
          {
            value: '0',
          }
        )
        await control.command('clickElementWithText', row, {
          text: '核实迁移回滚',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="assistant-message-content"]', {
          text: '数据库迁移支持回滚。',
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, '06-specialist-task-open.png')

        await control.command('navigate', 'body', { value: '/stand-in' })
        await control.command('clickWhenEnabled', PRIMARY)
        await control.command('waitFor', EDITOR, { visible: true, timeoutMs: uiTimeoutMs })
        await send(CANCEL_REQUEST)
        await waitForReply('两项核对已分派。')
        await storyUntil(
          () => Promise.resolve(waitingModels.has('cancel-0') && waitingModels.has('cancel-1')),
          Boolean,
          modelResponseTimeoutMs,
          'Both specialist executions should start before cancellation'
        )
        await selectDelegation(cancellationTasks.get(0))
        await expandDelegation()
        const branchButton = `${card} [data-testid="stand-in-delegated-work-cancel-branch"][aria-label="取消「核对下次发布窗口」"]`
        const confirm = '[data-testid="stand-in-delegated-work-confirm-cancel"]'
        await control.command('clickWhenEnabled', branchButton, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', confirm, { visible: true, timeoutMs: uiTimeoutMs })
        await captureScreenshot(control, '07-confirm-branch-cancellation.png')
        await control.command('clickWhenEnabled', confirm, { timeoutMs: uiTimeoutMs })
        const readTask = index => rpc('runtime.tasks.get', { taskId: cancellationTasks.get(index) })
        const cancelled = ({ task }) => task?.status === 'cancelled' && !task.running
        await storyUntil(
          () => readTask(0),
          cancelled,
          uiTimeoutMs,
          'The selected branch should stop'
        )
        assert.equal((await readTask(1)).task.running, true, 'The sibling should keep executing')
        await control.command('waitFor', row, { text: '已取消', timeoutMs: uiTimeoutMs })
        await captureScreenshot(control, '08-cancel-one-branch.png', ROOT)
        await control.command(
          'clickWhenEnabled',
          `${card} [data-testid="stand-in-delegated-work-cancel-all"]`
        )
        await control.command('clickWhenEnabled', confirm, { timeoutMs: uiTimeoutMs })
        await storyUntil(
          () => readTask(1),
          cancelled,
          uiTimeoutMs,
          'Cancel delegation should stop its remaining branch'
        )
        await control.command('waitFor', toggle, {
          text: '委派已取消',
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, '09-cancel-delegation.png', ROOT)

        await rework.verify({
          control,
          send,
          rpc,
          waitForReply,
          waitForLocalCompletion,
          openCard: async taskId => {
            await selectDelegation(taskId)
            await expandDelegation()
            return { row, card, toggle }
          },
          expandDelegation,
          capture: name => captureScreenshot(control, name, ROOT),
          workspace: workspaces[0],
          userId: USER,
        })
        await send(RETRY_REQUEST)
        await waitForReply('已分派两项核验。')
        await selectDelegation(retryTasks.get(0))
        await control.command('waitFor', toggle, {
          text: '失败',
          timeoutMs: modelResponseTimeoutMs,
        })
        await expandDelegation()
        const retry = `${card} [data-testid="stand-in-delegated-work-retry"]`
        await control.command('waitFor', retry, { text: '重试', timeoutMs: uiTimeoutMs })
        await control.command('waitFor', row, {
          text: '查看详情',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        const original = await rpc('runtime.tasks.get', { taskId: retryTasks.get(0) })
        await captureScreenshot(control, '12-failed-branch.png', ROOT)
        await control.command('clickWhenEnabled', retry)
        await storyUntil(
          () => Promise.resolve(waitingModels.has('retry')),
          Boolean,
          modelResponseTimeoutMs,
          'The failed specialist should start again'
        )
        const branches = await readBranches()
        const retried = branches.items.find(branch => branch.taskId === retryTasks.get(0))
        assert.equal(retried.attempt, 1)
        assert.equal(retried.taskAddress.taskId, retryTasks.get(0))
        const resumed = await rpc('runtime.tasks.get', { taskId: retryTasks.get(0) })
        assert.ok(original.task.threadId)
        assert.equal(resumed.task.threadId, original.task.threadId)
        assert.deepEqual(retryRuns, [2, 1])
        await captureScreenshot(control, '13-retrying-same-task.png', ROOT)
        reply(waitingModels.get('retry').response, [assistantMessage('备用环境已就绪。')])
        await waitForReply(RETRY_FINAL)
        const completedRetry = await waitForLocalCompletion([...retryTasks.values()])
        assert.equal(
          completedRetry.items.find(branch => branch.taskId === retryTasks.get(0)).attempt,
          1
        )
        await control.command('waitFor', toggle, {
          text: '已完成 2/2',
          timeoutMs: uiTimeoutMs,
        })
        await expandDelegation()
        await captureScreenshot(control, '14-retry-result.png', ROOT)
        const earlier = branches.items.find(branch => branch.taskId === rework.prerequisiteId)
        const earlierCard = `${PANEL} [data-testid="stand-in-delegated-work"][data-delegation-root="${earlier.root}"]`
        await control.command('clickWhenEnabled', PANEL_TOGGLE)
        const earlierToggle = `${earlierCard} [data-testid="stand-in-delegated-work-toggle"]`
        await control.command('waitFor', earlierToggle, { text: '已完成 2/2', visible: true })
        await control.command('clickWhenEnabled', earlierToggle)
        await control.command(
          'waitFor',
          `${earlierCard} [data-testid="stand-in-delegated-work-open"]`,
          {
            text: '评审初稿',
            visible: true,
            timeoutMs: uiTimeoutMs,
          }
        )
        await captureScreenshot(control, '15-open-earlier-delegation.png')
        await control.command(
          'clickElementWithText',
          `${PANEL} [data-testid="stand-in-sidebar-task"]`,
          {
            text: ORDINARY_TASK,
            visible: true,
            timeoutMs: uiTimeoutMs,
          }
        )
        await control.command('waitFor', '[data-testid="assistant-message-content"]', {
          text: ORDINARY_RESULT,
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, '16-ordinary-task-open.png')

        await browserChecks.verify({
          control,
          rpc,
          userId: USER,
          uiTimeoutMs,
          modelResponseTimeoutMs,
          writingTaskId,
          executorLog,
          waitForNativeProfile,
          readOnlyWorkspace: {
            prompt: READ_ONLY_FOLLOW_UP,
            result: READ_ONLY_RESULT,
            file: join(writingWorkspace, READ_ONLY_FILE),
            reported: () => readOnlyFollowUpReported,
          },
          reopenDelegatedTask: async () => {
            await control.command('navigate', 'body', { value: '/stand-in' })
            await control.command('clickWhenEnabled', PRIMARY)
            await control.command('waitFor', EDITOR, { visible: true, timeoutMs: uiTimeoutMs })
            await control.command(
              'scrollToRatioAsUser',
              `${CHAT} [data-testid="right-workspace-chat-scroll-area"]`,
              { value: '0' }
            )
            await selectDelegation(writingTaskId)
            await expandDelegation()
            await control.command('clickElementWithText', row, {
              text: '起草公告',
              visible: true,
              timeoutMs: uiTimeoutMs,
            })
          },
        })
        const saved = await fixtureAssistantRequest(cloud, assistantOwnerToken, {
          roleId: roles[1].id,
        })
        assert.equal(
          saved.taskPermissions?.permissionMode,
          'workspace-write',
          'Changing one task must leave its role default intact'
        )
        await control.command('navigate', 'body', { value: '/stand-in' })
        const specialist = ownerFollowupRoles[1]
        await control.command(
          'clickWhenEnabled',
          `[data-testid="stand-in-overview-role-${specialist.id}"]`
        )
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', '[data-testid="stand-in-advanced-open"]')
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-task-permissions"] [data-testid="permission-mode-menu-button"]'
        )
        await control.command('waitFor', '[data-testid="command-approval-ai"][aria-current="true"]')
        await control.command('clickWhenEnabled', '[data-testid="command-approval-manual"]')
        await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
        await control.command('waitFor', '[data-testid="stand-in-saved"]')
        assert.deepEqual(
          (await fixtureAssistantRequest(cloud, assistantOwnerToken, { roleId: specialist.id }))
            .taskPermissions,
          { permissionMode: 'read-only', commandApproval: 'manual' }
        )
        await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
        await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
          visible: false,
        })
        await ownerFollowup.verify({
          control,
          rpc,
          send,
          waitForReply,
          userId: USER,
          uiTimeoutMs,
          modelResponseTimeoutMs,
        })
        await grantMultiRepoRoleWritePermission(
          cloud,
          assistantOwnerToken,
          before.executionDeviceId
        )
        await multiRepo.verify({
          control,
          primarySelector: PRIMARY,
          editorSelector: EDITOR,
          uiTimeoutMs,
          rpc,
          send,
          waitForReply,
        })
      } finally {
        rework.close()
        for (const { response } of waitingModels.values()) {
          if (!response.writableEnded) response.end()
        }
      }
    },
  }
}
