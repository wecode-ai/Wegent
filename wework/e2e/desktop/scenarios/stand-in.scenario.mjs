import { seedStandInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import { waitForStandInSchedulerCycle } from '../modules/stand-in-flows.mjs'
import {
  clickStandInProfile,
  openStandInActivity,
  openStandInSettings,
  openStandInMemory,
} from '../modules/stand-in-profile-navigation.mjs'
import {
  openProjectStandIn,
  discardStandInDraft,
  editProjectSource,
} from '../modules/stand-in-flows.mjs'
import { verifyProjectIntakeBoundary } from '../modules/stand-in-project-intake-boundary.mjs'
import { issueCommentFormSelector } from '../modules/issue-comment-selectors.mjs'
import { toolDetailsMcpConfigToml } from '../modules/desktop-build-flows.mjs'
import { verifyStandInCatalogRecovery } from '../modules/stand-in-catalog-recovery.mjs'
import { storyUntil } from '../modules/stand-in-source-story-evidence.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { constants } from 'node:fs'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { localHarnessCliPath } from '../modules/local-harness-cli.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  createLocalCollaborationProject,
  configureFirstProjectExecutionEnvironment,
  reloadMainWindow,
} from '../modules/workspace-flows.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  delegatedTaskResultEvents,
  mcpToolRequestEvents,
  modelMessageText,
  readRequestBody,
  responseCompleted,
  responseCreated,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import {
  selectCollaborationProjectView,
  collaborationProjectViewSelector,
} from '../modules/collaboration-project-navigation.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const PROJECT = `助理交互-${process.pid}`
const MARKER = `STAND_IN_ASSIGNED_${process.pid}`
const AGENT_PROMPT = `STAND_IN_AGENT_INSTRUCTIONS_${process.pid}`
const DIRECT_FEEDBACK = `LOCAL_ISSUE_REPLY_${process.pid}`
const FOLLOW_FEEDBACK = `LOCAL_ISSUE_FOLLOW_${process.pid}`
const FOLLOW_REGISTERED = '这条事项已加入持续跟进。'
const FOLLOW_RECEIVED = '已收到事项的新反馈，并在原会话继续。'
const FOLLOW_CALL = 'local-issue-follow'
const USER_MCP_CALL = 'local-issue-user-mcp'
const AUTOMATIC_MCP_CALL = 'local-issue-automatic-mcp'
// The ordinary desktop fixture authenticates /api/users/me as this account.
const USER_ID = 9001

function userMcpInvocation(body, callId = USER_MCP_CALL) {
  return mcpToolRequestEvents(body, {
    toolName: 'js',
    directToolName: 'mcp__node_repl__js',
    argumentsValue: { code: '40 + 44' },
    searchCallId: `${callId}-search`,
    toolCallId: callId,
  }).events
}

async function waitForExecution(control, issueId, timeoutMs, roleIds = ['default']) {
  const deadline = Date.now() + timeoutMs
  let latest
  while (Date.now() < deadline) {
    const bindings = await requestExecutor(control, 'todos.bindings', { task_id: issueId }, 10000)
    assert.ok(
      bindings.length <= roleIds.length,
      'A stand-in created duplicate tasks for one assignment'
    )
    latest = []
    for (const binding of bindings) {
      const { task } = await requestExecutor(
        control,
        'runtime.tasks.get',
        { taskId: binding.task_id },
        10000
      )
      if (task?.status === 'failed') {
        const transcript = await requestExecutor(
          control,
          'runtime.tasks.transcript',
          { taskId: binding.task_id, limit: 10 },
          10000
        )
        assert.fail(JSON.stringify({ task, transcript }))
      }
      latest.push(task)
    }
    if (latest.length === roleIds.length && latest.every(task => task?.status === 'done')) {
      const owners = []
      for (const task of latest) {
        const transcript = await requestExecutor(
          control,
          'runtime.tasks.transcript',
          { taskId: task.taskId, limit: 5 },
          10000
        )
        owners.push(transcript.origin.standInId)
      }
      assert.deepEqual(
        owners.sort(),
        [...roleIds].sort(),
        'Every matching stand-in must own one execution'
      )
      return latest
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.fail(`Stand-in tasks did not complete: ${JSON.stringify(latest)}`)
}

/** Verify independent stand-in creation, historical binding migration and real assignment execution. */
export async function createDesktopScenario({
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
}) {
  const claudeBinary = localHarnessCliPath(
    fileURLToPath(
      new URL('../../../../.github/claude-code-cli/node_modules/.bin/', import.meta.url)
    ),
    'claude'
  )
  await access(claudeBinary, constants.X_OK)
  const claudeHome = join(executorHome, 'claude')
  await mkdir(claudeHome, { recursive: true })
  await writeFile(
    join(claudeHome, 'settings.json'),
    JSON.stringify({
      model: 'claude-catalog-e2e',
      env: {
        ANTHROPIC_BASE_URL: 'https://claude-gateway.example.invalid',
        ANTHROPIC_AUTH_TOKEN: 'synthetic-claude-token',
      },
    }),
    { flag: 'wx' }
  )
  let requests = 0
  let agentRequests = 0
  let feedbackTarget, followReceipt
  let directCalls = 0
  let followCalls = 0
  let userMcpReviewCount = 0
  const tagRequests = { review: 0, docs: 0 }
  return {
    appEnvironment: { WEGENT_CLAUDE_HOME: claudeHome, CLAUDE_BINARY_PATH: claudeBinary },
    codexConfigToml: toolDetailsMcpConfigToml('approve'),
    reviewApproval(body) {
      const action = JSON.stringify(body.input?.at(-1))
      if (followReceipt && action.includes('node_repl') && action.includes('40 + 44')) {
        userMcpReviewCount += 1
      }
      return {
        risk_level: 'low',
        user_authorization: 'high',
        outcome: 'allow',
        rationale: 'Execute the action scripted by this isolated E2E fixture.',
      }
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const resultEvents = delegatedTaskResultEvents(body)
      if (resultEvents) {
        const resultId = `stand-in-result-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(resultId), ...resultEvents, responseCompleted(resultId)])
        )
        return true
      }
      const text = JSON.stringify(body)
      const id = `stand-in-${Date.now()}`
      const kind = codexRequestKind(body)
      assert.ok(
        !text.includes('Select exactly one role for this task.'),
        'Connected stand-ins must not invoke a role selection model'
      )
      const latestUser = modelMessageText(body.input?.findLast(item => item.role === 'user'))
      if (feedbackTarget && kind !== 'prewarm' && kind !== 'compaction') {
        const respond = events => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
          return true
        }
        if (followReceipt && latestUser.includes(DIRECT_FEEDBACK)) {
          const result = toolOutputText(body, USER_MCP_CALL)
          if (result) {
            assert.match(result, /84/)
            assert.ok(userMcpReviewCount > 0, 'The user MCP must go through native AI review')
            return respond([assistantMessage(FOLLOW_REGISTERED)])
          }
          return respond(userMcpInvocation(body))
        }
        if (latestUser.includes(FOLLOW_FEEDBACK)) {
          assert.ok(followReceipt, 'The original Issue follow must exist before new feedback')
          const result = toolOutputText(body, AUTOMATIC_MCP_CALL)
          if (!result) return respond(userMcpInvocation(body, AUTOMATIC_MCP_CALL))
          assert.match(result, /status: 'executed', result: 84/)
          followCalls += 1
          return respond([assistantMessage(FOLLOW_RECEIVED)])
        }
        const followOutput = toolOutputText(body, FOLLOW_CALL)
        if (!followReceipt && followOutput) {
          assert.doesNotThrow(() => {
            followReceipt = JSON.parse(followOutput).follow
          }, `The native follow tool must return a receipt after approval: ${followOutput}`)
          assert.ok(
            followReceipt?.id,
            `The native follow tool must persist its receipt: ${followOutput}`
          )
          assert.equal(followReceipt.taskId, feedbackTarget.taskId)
          assert.equal(followReceipt.source.id, feedbackTarget.issueId)
          return respond(userMcpInvocation(body))
        }
        if (
          latestUser.includes(DIRECT_FEEDBACK) ||
          (!followReceipt && toolOutputText(body, `${FOLLOW_CALL}-search`))
        ) {
          assert.ok(!followReceipt, 'A persisted reply must not trigger a second follow execution')
          const invocation = mcpToolRequestEvents(body, {
            toolName: 'follow_issue',
            directToolName: 'mcp__wework_stand_in__follow_issue',
            argumentsValue: {
              projectStore: 'local',
              projectId: feedbackTarget.projectId,
              issueId: feedbackTarget.issueId,
            },
            searchCallId: `${FOLLOW_CALL}-search`,
            toolCallId: FOLLOW_CALL,
          })
          if (invocation.mode === 'direct') directCalls += 1
          return respond(invocation.events)
        }
      }
      if (text.includes(MARKER) && kind !== 'prewarm' && kind !== 'compaction') requests += 1
      if (text.includes(AGENT_PROMPT) && kind !== 'prewarm' && kind !== 'compaction')
        agentRequests += 1
      for (const tag of Object.keys(tagRequests)) {
        if (text.includes(`${MARKER}_${tag}`) && kind !== 'prewarm' && kind !== 'compaction')
          tagRequests[tag] += 1
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([
          responseCreated(id),
          assistantMessage(text.includes(MARKER) ? '已核对任务和验证结果。' : 'Ready'),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      const claudeCatalog = await requestExecutor(
        control,
        'runtime.runner.catalog',
        {},
        uiTimeoutMs
      )
      assert.ok(!claudeCatalog.errors.includes('claude_provider_required'))
      assert.ok(!claudeCatalog.errors.includes('claude_catalog_invalid'))
      assert.ok(claudeCatalog.runtimes.includes('claude_code'))
      const claude = claudeCatalog.models.find(model => model.model_id === 'claude-catalog-e2e')
      assert.ok(claude, 'Custom Claude models must load without a manually configured provider')
      assert.equal(claude.runtime, 'claude_code')
      assert.notEqual(claude.provider, 'anthropic')
      assert.equal(claude.account_label, 'Claude')
      assert.equal(claude.is_default, true)
      assert.ok(!JSON.stringify(claudeCatalog).includes('synthetic-claude-token'))
      assert.ok(!JSON.stringify(claudeCatalog).includes('claude-gateway.example.invalid'))
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await createLocalCollaborationProject(control, CONTENT, PROJECT)
      await configureFirstProjectExecutionEnvironment(control, CONTENT, uiTimeoutMs)
      await selectCollaborationProjectView(control, CONTENT, 'board')
      const projects = await requestExecutor(control, 'projects.list', {}, uiTimeoutMs)
      const project = projects.find(row => row.name === PROJECT)
      assert.ok(project)
      const old = await requestExecutor(
        control,
        'todos.create',
        { project_id: project.id, todo: { title: '启用前的任务', assignee_user_id: USER_ID } },
        uiTimeoutMs
      )
      await captureScreenshot(control, 'stand-in-01-project-entry.png')
      assert.equal(
        await control.command(
          'getElementCount',
          '[data-testid="stand-in-open"] svg[data-state="disabled"]'
        ),
        '1'
      )
      await control.command('click', `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-project-setup"]')
      await control.command('waitFor', '[data-testid="stand-in-project-assistant-@primary"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-toggle-@primary"]')
      await control.command(
        'waitFor',
        '[data-testid="stand-in-project-toggle-@primary"][data-checked]:not([disabled])'
      )
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-enabled"]`)
      const primaryOn = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.equal(primaryOn.primary?.enabled, true, 'Primary toggle must enable default assistant')
      assert.deepEqual(primaryOn.primary?.collaboration?.projects, [
        { id: project.id, store: 'local' },
      ])
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-toggle-@primary"]')
      await control.command(
        'waitFor',
        '[data-testid="stand-in-project-toggle-@primary"][aria-checked="false"]:not([disabled])'
      )
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-enabled"]`, {
        visible: false,
      })
      const primaryOff = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.deepEqual(
        primaryOff.primary?.collaboration?.projects ?? [],
        [],
        'Primary toggle off must disconnect this project'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-create"]')
      await control.command('waitFor', '[data-testid="stand-in-welcome-create-form"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await seedStandInRoleFixture(
        (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
        USER_ID
      )
      await control.command('clickWhenEnabled', `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-project-assistant-@primary"]')
      await control.command('waitFor', '[data-testid="stand-in-project-assistant-default"]')
      await captureScreenshot(
        control,
        'stand-in-project-01-picker.png',
        '[data-testid="stand-in-dialog"]'
      )
      await control.command('click', '[data-testid="stand-in-close"]')
      await control.command('waitFor', '[data-testid="stand-in-dialog"]', { visible: false })
      const cancelled = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.equal(cancelled.roles.length, 1, 'Close must not create a personal stand-in')
      assert.equal(
        cancelled.roles[0].collaboration.enabled,
        false,
        'Close must not connect the project'
      )
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
        requirements: false,
      })
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-auto"]'), '0')
      await captureScreenshot(
        control,
        'stand-in-02-single-role-main.png',
        '[data-testid="stand-in-settings"]'
      )
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await captureScreenshot(
        control,
        'stand-in-03-requirements.png',
        '[data-testid="stand-in-settings"]'
      )
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-agent"]'), '0')
      await control.command('fill', '[data-testid="stand-in-prompt"]', { value: '不保存的提示词' })
      await discardStandInDraft(control)
      const initial = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(initial.enabled, false)
      assert.equal(initial.prompt, '')
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
        connect: true,
        onConnections: () =>
          captureScreenshot(
            control,
            'stand-in-04-connections.png',
            '[data-testid="stand-in-settings"]'
          ),
      })
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await control.command('fill', '[data-testid="stand-in-prompt"]', { value: MARKER })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      const saved = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(saved.enabled, true)
      assert.ok(saved.executionDeviceId)
      assert.equal(saved.prompt, MARKER)
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-project-${project.id}"]`)
      // Wait for the status dot and both figures together in the refreshed project header.
      const standInButton = `${CONTENT} [data-testid="stand-in-open"]`
      const enabledIcon = 'svg[data-state="enabled"]'
      const enabledHeader = [
        standInButton,
        ':has([data-testid="stand-in-enabled"])',
        `:has(${enabledIcon} > use:only-of-type)`,
        `:has(${enabledIcon} .stand-in-icon-shadow > use:only-of-type)`,
      ].join('')
      await control.command('waitFor', enabledHeader, { visible: true })
      await captureScreenshot(control, 'stand-in-05-saved-project-status.png')
      await reloadMainWindow(control, 'Stand-in settings did not survive renderer reload')
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-project-${project.id}"]`)
      // Execution must not depend on the board being mounted or on composer navigation.
      await control.command('waitFor', collaborationProjectViewSelector(CONTENT, 'table'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await selectCollaborationProjectView(control, CONTENT, 'table')
      const issue = await requestExecutor(
        control,
        'todos.create',
        { project_id: project.id, todo: { title: '新分配给我的任务', assignee_user_id: USER_ID } },
        uiTimeoutMs
      )
      const other = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: { title: '分配给别人的任务', assignee_user_id: 2 },
        },
        uiTimeoutMs
      )
      const unassigned = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: { title: '未分配的任务' },
        },
        uiTimeoutMs
      )
      await waitForExecution(control, issue.id, modelResponseTimeoutMs)
      const oldBindings = await requestExecutor(
        control,
        'todos.bindings',
        { task_id: old.id },
        uiTimeoutMs
      )
      assert.equal(oldBindings.length, 0)
      const current = await requestExecutor(
        control,
        'todos.get',
        { project_id: project.id, task_id: issue.id },
        uiTimeoutMs
      )
      assert.equal(current.assignee_user_id, USER_ID)
      assert.equal(
        current.status,
        'in_review',
        'Completion must use the ordinary Runtime-to-Issue status projection'
      )
      assert.equal(requests, 1)
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
      assert.ok(model, 'The native default model is required for the legacy binding fixture')
      const agent = await requestExecutor(
        control,
        'chat_agents.create',
        {
          project_id: project.id,
          agent: {
            name: '助理专用助手',
            runtime: 'codex',
            system_prompt: AGENT_PROMPT,
            execution_policy: { mode: 'fixed', environment_id: saved.executionDeviceId },
            model_policy: {
              mode: 'fixed',
              model: { runtime: model.runtime, provider: model.provider, model_id: model.model_id },
            },
          },
        },
        uiTimeoutMs
      )
      await selectCollaborationProjectView(control, CONTENT, 'board')
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      // Establish a dirty draft before the concurrent write. Clean settings
      // may legitimately refresh while workbench services are recreated.
      await control.command('fill', '[data-testid="stand-in-prompt"]', {
        value: `${MARKER} 保留草稿`,
      })
      await control.command('waitFor', '[data-testid="stand-in-save"]:not(:disabled)')
      const concurrentSettings = await requestExecutor(
        control,
        'runtime.stand_in.get',
        {
          projectId: project.id,
          userId: USER_ID,
          projectStore: 'local',
        },
        uiTimeoutMs
      )
      await requestExecutor(
        control,
        'runtime.stand_in.save',
        {
          projectId: project.id,
          userId: USER_ID,
          projectStore: 'local',
          settings: concurrentSettings,
        },
        uiTimeoutMs
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"] [role="alert"]')
      assert.equal(
        await control.command('getValue', '[data-testid="stand-in-prompt"]'),
        `${MARKER} 保留草稿`
      )
      await discardStandInDraft(control)
      const legacy = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      legacy.roles[0].agentId = agent.id
      legacy.roles[0].agentProject = { id: project.id, store: 'local' }
      legacy.roles[0].collaboration.allProjects = true
      // Keep automatic execution enabled while migrating a primary with no project intake.
      legacy.primary = {
        enabled: true,
        prompt: 'Legacy primary instructions',
        preferences: 'Legacy primary preferences',
        agentId: agent.id,
        agentProject: { id: project.id, store: 'local' },
      }
      assert.equal(Object.hasOwn(legacy.primary, 'collaboration'), false)
      const expected = structuredClone(legacy)
      delete expected.roles[0].agentId
      delete expected.roles[0].agentProject
      expected.primary.teamRef =
        'stand-in-team-' +
        createHash('sha256')
          .update(JSON.stringify([USER_ID, '@primary']))
          .digest('hex')
      delete expected.primary.agentId
      delete expected.primary.agentProject
      expected.roles[0].collaboration.allProjects = false
      expected.roles[0].collaboration.projects = [{ id: project.id, store: 'local' }]
      const database = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'))
      try {
        database.exec('PRAGMA busy_timeout = 10000')
        const updated = database
          .prepare(
            "UPDATE loop_items SET metadata=? WHERE id=? AND resource_type='personal_stand_in'"
          )
          .run(JSON.stringify(legacy), `personal-stand-in:${USER_ID}`)
        assert.equal(updated.changes, 1)
        const migrated = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: USER_ID },
          uiTimeoutMs
        )
        assert.deepEqual(
          migrated,
          expected,
          'Migration must preserve identity, versions and grants'
        )
        assert.equal(Object.hasOwn(migrated.primary, 'collaboration'), false)
        const saved = await requestExecutor(
          control,
          'runtime.stand_in.personal.save',
          { userId: USER_ID, settings: migrated },
          uiTimeoutMs
        )
        const enabledAfter = identity => {
          assert.equal(typeof identity.enabledAfter, 'string')
          assert.ok(Number.isFinite(Date.parse(identity.enabledAfter)))
          return identity.enabledAfter
        }
        const { teamImportVersion, ...persistedSettings } = migrated
        assert.equal(teamImportVersion, 1)
        assert.deepEqual(saved, {
          ...persistedSettings,
          version: migrated.version + 1,
          primary: {
            ...migrated.primary,
            enabledAfter: enabledAfter(saved.primary),
            projectBoundaries: [],
          },
          roles: migrated.roles.map((role, index) => {
            const actual = saved.roles[index]
            const roleEnabledAfter = enabledAfter(actual)
            if (typeof role.enabledAfter === 'string')
              assert.equal(roleEnabledAfter, role.enabledAfter)
            return {
              ...role,
              version: role.version + 1,
              enabledAfter: roleEnabledAfter,
              projectBoundaries: role.collaboration.projects.map(project => {
                const boundary = actual.projectBoundaries.find(
                  row => row.id === project.id && row.store === project.store
                )
                assert.ok(boundary)
                const timestamp = enabledAfter(boundary)
                const previous = role.projectBoundaries?.find(
                  row => row.id === project.id && row.store === project.store
                )
                if (previous?.enabledAfter) assert.equal(timestamp, previous.enabledAfter)
                return { ...project, enabledAfter: timestamp }
              }),
            }
          }),
        })
        const persisted = database
          .prepare('SELECT metadata FROM loop_items WHERE id=?')
          .get(`personal-stand-in:${USER_ID}`)
        assert.deepEqual(JSON.parse(persisted.metadata), saved)
        assert.deepEqual(
          await requestExecutor(
            control,
            'runtime.stand_in.personal.get',
            { userId: USER_ID },
            uiTimeoutMs
          ),
          { ...saved, teamImportVersion },
          'Repeated reads must not change the migrated settings'
        )
      } finally {
        database.close()
      }
      // Personal settings close independently of the project board. Re-enter
      // the fixture project before using its project-scoped stand-in control.
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command(
        'click',
        `${CONTENT} [data-testid="collaboration-workspace-project-${project.id}"]`
      )
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-open"]`)
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-agent"]'), '0')
      await captureScreenshot(
        control,
        'stand-in-09-independent-settings.png',
        '[data-testid="stand-in-settings"]'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`)
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-agent"]'), '0')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      const agentIssue = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: { title: '旧绑定迁移后独立处理', assignee_user_id: USER_ID },
        },
        uiTimeoutMs
      )
      await waitForExecution(control, agentIssue.id, modelResponseTimeoutMs)
      assert.equal(agentRequests, 0, 'The migrated stand-in must not inherit the old agent prompt')
      // Editing an Issue must not create another task in later polling cycles.
      await requestExecutor(
        control,
        'todos.update',
        {
          project_id: project.id,
          task_id: issue.id,
          todo: { version: current.version, description: '更新描述仍属于同一次分配' },
        },
        uiTimeoutMs
      )
      // Observe a full configured scheduler interval plus timer jitter.
      await waitForStandInSchedulerCycle()
      assert.equal(requests, 2, 'Polling or editing duplicated a completed assignment')
      for (const excluded of [old, other, unassigned]) {
        assert.equal(
          (await requestExecutor(control, 'todos.bindings', { task_id: excluded.id }, uiTimeoutMs))
            .length,
          0
        )
      }
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`)
      await editProjectSource(control, false)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-sources-empty"]')
      await control.command('click', '[data-testid="stand-in-close"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command(
        'waitFor',
        `${CONTENT} [data-testid="stand-in-project-${project.id}"]`,
        { visible: false }
      )
      await control.command(
        'waitFor',
        `${CONTENT} [data-testid="stand-in-open"] svg[data-state="disabled"]`
      )
      assert.equal(
        await control.command(
          'getElementCount',
          '[data-testid="stand-in-open"] svg[data-state="disabled"]'
        ),
        '1'
      )
      const disabledIssue = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: { title: '停用后分配的任务', assignee_user_id: USER_ID },
        },
        uiTimeoutMs
      )
      // Observe a full configured scheduler interval plus timer jitter.
      await waitForStandInSchedulerCycle()
      assert.equal(
        (
          await requestExecutor(
            control,
            'todos.bindings',
            { task_id: disabledIssue.id },
            uiTimeoutMs
          )
        ).length,
        0
      )
      assert.equal(requests, 2)
      const profiles = []
      for (const id of ['review', 'docs']) {
        profiles.push(
          await requestExecutor(
            control,
            'runtime.stand_in.save',
            {
              projectId: project.id,
              userId: USER_ID,
              projectStore: 'local',
              settings: {
                id,
                name: `${id} 助理`,
                tags: [id],
                agentId: agent.id,
                enabled: true,
                prompt: `${MARKER}_${id}`,
                executionDeviceId: saved.executionDeviceId,
                version: 0,
              },
            },
            uiTimeoutMs
          )
        )
      }
      for (const profile of profiles) {
        assert.equal(Object.hasOwn(profile, 'agentId'), false)
        assert.equal(Object.hasOwn(profile, 'agentProject'), false)
      }
      const taggedIssues = []
      for (const tag of ['review', 'docs']) {
        taggedIssues.push(
          await requestExecutor(
            control,
            'todos.create',
            {
              project_id: project.id,
              todo: { title: `${tag} 标签路由`, tags: [tag], assignee_user_id: USER_ID },
            },
            uiTimeoutMs
          )
        )
      }
      const ambiguous = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: {
            title: '匹配两个助理时只自动接手一次',
            tags: ['review', 'docs'],
            assignee_user_id: USER_ID,
          },
        },
        uiTimeoutMs
      )
      for (const [index, tagged] of taggedIssues.entries())
        await waitForExecution(control, tagged.id, modelResponseTimeoutMs, [
          index === 0 ? 'review' : 'docs',
        ])
      // Automatic intake selects one matching role in configured order.
      await waitForExecution(control, ambiguous.id, modelResponseTimeoutMs, ['review'])
      // Observe a full configured scheduler interval plus timer jitter.
      await waitForStandInSchedulerCycle()
      assert.equal(requests, 5, 'Each assignment must execute once through its selected assistant')
      assert.equal(agentRequests, 0, 'Independent roles must not inherit agent prompts')
      assert.deepEqual(
        tagRequests,
        { review: 2, docs: 1 },
        'The first matching role must own an ambiguous assignment and use its own prompt'
      )
      assert.equal(
        (await requestExecutor(control, 'todos.bindings', { task_id: ambiguous.id }, uiTimeoutMs))
          .length,
        1
      )
      assert.equal(
        (
          await requestExecutor(
            control,
            'todos.bindings',
            { task_id: disabledIssue.id },
            uiTimeoutMs
          )
        ).length,
        0
      )
      await reloadMainWindow(control, 'Named Stand-in indicators did not survive reload')
      await control.command('waitFor', `${CONTENT} [data-testid="stand-in-project-${project.id}"]`)
      for (const profile of profiles) {
        const read = await requestExecutor(
          control,
          'runtime.stand_in.get',
          {
            projectId: project.id,
            userId: USER_ID,
            projectStore: 'local',
            standInId: profile.id,
          },
          uiTimeoutMs
        )
        assert.deepEqual(read.tags, profile.tags)
        await requestExecutor(
          control,
          'runtime.stand_in.save',
          {
            projectId: project.id,
            userId: USER_ID,
            projectStore: 'local',
            settings: { ...read, enabled: false },
          },
          uiTimeoutMs
        )
      }
      // Navigate from the project picker to the unified assistant creation flow.
      // Reloaded sidebar badges precede the asynchronously restored project header.
      await control.command('clickWhenEnabled', `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-project-setup"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-create"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-welcome-create-form"]')
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      await control.command('fill', '[data-testid="stand-in-role-name"]', { value: '项目协调' })
      await captureScreenshot(
        control,
        'stand-in-06-add-role.png',
        '[data-testid="stand-in-settings"]'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
        requirements: false,
      })
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      await captureScreenshot(
        control,
        'stand-in-07-multiple-roles.png',
        '[data-testid="stand-in-settings"]'
      )
      assert.equal(
        await control.command('getElementCount', '[data-testid="stand-in-scheduling-open"]'),
        '0'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      let personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.ok(!Object.hasOwn(personal, 'autoSelect'))
      assert.ok(personal.roles.some(role => role.name === '项目协调'))
      personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: USER_ID,
          settings: {
            ...personal,
            roles: personal.roles.map(role => ({
              ...role,
              enabled: ['review', 'docs'].includes(role.id),
            })),
          },
        },
        uiTimeoutMs
      )
      const overlappingIssue = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: {
            title: '重叠标签只由一个助理处理',
            tags: ['review', 'docs'],
            assignee_user_id: USER_ID,
          },
        },
        uiTimeoutMs
      )
      await waitForExecution(control, overlappingIssue.id, modelResponseTimeoutMs, ['review'])
      const beforeReorder = { requests, ...tagRequests }
      personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: USER_ID,
          settings: { ...personal, roles: [...personal.roles].reverse() },
        },
        uiTimeoutMs
      )
      // Observe a full configured scheduler interval plus timer jitter.
      await waitForStandInSchedulerCycle()
      assert.deepEqual(
        { requests, ...tagRequests },
        beforeReorder,
        'Saving roles must not replay completed work'
      )
      const singleIssue = await requestExecutor(
        control,
        'todos.create',
        {
          project_id: project.id,
          todo: { title: '仅文档助理接手', tags: ['docs'], assignee_user_id: USER_ID },
        },
        uiTimeoutMs
      )
      const [feedbackTask] = await waitForExecution(
        control,
        singleIssue.id,
        modelResponseTimeoutMs,
        ['docs']
      )
      personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.ok(!Object.hasOwn(personal, 'selectionErrors'))
      personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: USER_ID,
          settings: {
            ...personal,
            roles: personal.roles.map(role =>
              role.id === 'docs'
                ? {
                    ...role,
                    collaboration: {
                      ...role.collaboration,
                      projectTrigger: 'both',
                      projectCommentMode: 'off',
                      policy: {
                        ...role.collaboration.policy,
                        automatic: true,
                        askBeforeAct: false,
                        immediate: true,
                      },
                    },
                  }
                : role
            ),
          },
        },
        uiTimeoutMs
      )
      assert.ok(feedbackTask.threadId, 'The assigned assistant must have a native thread')
      feedbackTarget = {
        projectId: project.id,
        issueId: singleIssue.id,
        taskId: feedbackTask.taskId,
      }
      const comments = () =>
        requestExecutor(
          control,
          'todos.comment.list',
          {
            project_id: project.id,
            task_id: singleIssue.id,
          },
          uiTimeoutMs
        )
      const untilComment = (text, label) =>
        storyUntil(
          comments,
          rows => rows.some(row => row.content === text),
          Math.min(modelResponseTimeoutMs, 60000),
          label
        )
      const initialRows = await untilComment(
        '已核对任务和验证结果。',
        'Local assignment did not publish the assistant result'
      )
      const publicResult = initialRows.find(
        row => row.metadata.stand_in?.role_id === 'docs' && row.content === '已核对任务和验证结果。'
      )
      assert.ok(publicResult, 'The public comment must belong to the docs assistant')
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/local/${encodeURIComponent(project.id)}/issues/${encodeURIComponent(singleIssue.id)}`,
      })
      const activity = `${CONTENT} [data-testid="cloud-task-activity-${singleIssue.id}"]`
      const detail = `${CONTENT} [data-testid="cloud-todo-detail"]:has([data-testid="cloud-task-activity-${singleIssue.id}"])`
      const replyComposer = `${detail} [data-testid="issue-reply-composer"]`
      const form = `${CONTENT} ${issueCommentFormSelector(singleIssue.id)}`
      const editor = `${form} [data-testid="cloud-task-activity-composer"]`
      await control.command('waitFor', activity, { text: publicResult.content })
      await control.command(
        'click',
        `${activity} [data-testid="cloud-task-activity-reply-toggle-${publicResult.message_id}"]`
      )
      await control.command('waitFor', replyComposer)
      await control.command('fill', editor, { value: DIRECT_FEEDBACK })
      await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`)
      const directRows = await untilComment(
        FOLLOW_REGISTERED,
        'The automatic assistant did not register the Issue follow after a local reply without @'
      )
      assert.equal(
        await control.command('getElementCount', '[data-testid="request-user-input-card"]'),
        '0',
        'Following the bound Issue must finish without a human approval card'
      )
      const direct = directRows.find(row => row.content === DIRECT_FEEDBACK)
      assert.equal(direct.reply_to_message_id, publicResult.message_id)
      assert.deepEqual(direct.metadata.mentions, [])
      assert.equal(directCalls, 1)
      assert.equal(followReceipt.taskId, feedbackTask.taskId)
      const reviewsBeforeChange = userMcpReviewCount
      const taskPermissions = {
        permissionMode: 'full-access',
        commandApproval: 'automatic-confirmed',
      }
      const savedPermissions = await requestExecutor(
        control,
        'runtime.tasks.permissions.set',
        { taskId: feedbackTask.taskId, userId: USER_ID, taskPermissions },
        uiTimeoutMs
      )
      assert.deepEqual(savedPermissions.taskPermissions, taskPermissions)
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/local/${encodeURIComponent(project.id)}/issues/${encodeURIComponent(singleIssue.id)}`,
      })
      await control.command('waitFor', replyComposer, {
        visible: false,
      })
      await control.command('fill', editor, { value: FOLLOW_FEEDBACK })
      await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`)
      const followedRows = await untilComment(
        FOLLOW_RECEIVED,
        'An ordinary local comment did not continue the persisted Issue follow'
      )
      const plain = followedRows.find(row => row.content === FOLLOW_FEEDBACK)
      assert.equal(plain.reply_to_message_id, null)
      assert.deepEqual(plain.metadata.mentions, [])
      assert.equal(followCalls, 1)
      assert.equal(followedRows.filter(row => row.content === FOLLOW_RECEIVED).length, 1)
      const [continued] = await waitForExecution(control, singleIssue.id, modelResponseTimeoutMs, [
        'docs',
      ])
      assert.equal(continued.taskId, feedbackTask.taskId)
      assert.deepEqual(continued.runtimeHandle.taskPermissions, taskPermissions)
      assert.equal(userMcpReviewCount, reviewsBeforeChange, 'Automatic MCP must skip AI review')
      assert.equal(
        await control.command('getElementCount', '[data-testid="request-user-input-card"]'),
        '0',
        'Automatic MCP must finish without a human approval card'
      )
      assert.equal(
        continued.threadId,
        feedbackTask.threadId,
        'Local comments must retain native conversation history'
      )
      await control.command('waitFor', activity, { text: FOLLOW_RECEIVED })
      await control.command('click', `${CONTENT} [data-testid="cloud-todo-detail-close"]`)
      await control.command('waitFor', activity, { visible: false })
      await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: USER_ID,
          settings: {
            ...personal,
            roles: personal.roles.map(role => ({ ...role, enabled: false })),
          },
        },
        uiTimeoutMs
      )
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('clickWhenEnabled', `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command('waitFor', '[data-testid="stand-in-project-setup"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-create"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-welcome-create-form"]')
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      await control.command('fill', '[data-testid="stand-in-role-name"]', { value: '项目专用助理' })
      await control.command('fill', '[data-testid="stand-in-prompt"]', {
        value: '仅为此项目处理分配给我的任务',
      })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      const createdDraft = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      const createdRole = createdDraft.roles.find(row => row.name === '项目专用助理')
      assert.ok(createdRole, 'A created stand-in must belong to the personal document')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('clickWhenEnabled', `${CONTENT} [data-testid="stand-in-open"]`)
      await control.command(
        'clickWhenEnabled',
        `[data-testid="stand-in-project-toggle-${createdRole.id}"]`
      )
      await control.command(
        'waitFor',
        `[data-testid="stand-in-project-toggle-${createdRole.id}"][data-checked]:not([disabled])`
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
      await control.command('waitFor', '[data-testid="stand-in-dialog"]', { visible: false })
      const created = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      const newRole = created.roles.find(row => row.name === '项目专用助理')
      assert.ok(newRole, 'A project-created stand-in must belong to the personal document')
      assert.equal(created.userId, USER_ID)
      assert.equal(
        newRole.enabled,
        true,
        'Saving a new connected role enables it without a second intake switch'
      )
      assert.equal(newRole.collaboration.allProjects, false)
      assert.deepEqual(newRole.collaboration.projects, [{ id: project.id, store: 'local' }])
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', '[data-testid="stand-in-overview"]')
      await control.command('waitFor', '[data-testid="stand-in-overview-status"]')
      await control.command('waitFor', '[data-testid="stand-in-overview-role-default"]')
      await control.command('click', '[data-testid="stand-in-overview-role-default"]')
      await openStandInActivity(control)
      await control.command('waitFor', '[data-testid="stand-in-activity"]', { text: PROJECT })
      await captureScreenshot(control, 'stand-in-project-05-overview.png')
      await control.command('waitFor', `[data-testid="stand-in-overview-role-${newRole.id}"]`)
      await control.command('click', `[data-testid="stand-in-overview-role-${newRole.id}"]`)
      await openStandInSettings(control)
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      assert.equal(
        await control.command('getElementCount', '[data-testid="stand-in-role-select"]'),
        '0'
      )
      assert.equal(
        await control.command('getValue', '[data-testid="stand-in-role-name"]'),
        newRole.name
      )
      assert.equal(
        await control.command('getValue', '[data-testid="stand-in-prompt"]'),
        newRole.prompt
      )
      await captureScreenshot(control, 'stand-in-project-04-personal-ownership.png')
      const renamed = '项目代码审查'
      await control.command('fill', '[data-testid="stand-in-role-name"]', { value: renamed })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      await control.command('waitFor', `[data-testid="stand-in-overview-role-${newRole.id}"]`, {
        text: renamed,
      })
      const updated = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.deepEqual(
        updated.roles,
        created.roles.map(role => ({
          ...role,
          name: role.id === newRole.id ? renamed : role.name,
          version: role.version + 1,
        }))
      )
      assert.equal(
        await control.command('getAttribute', '[data-testid="stand-in-details-open"]', {
          value: 'aria-label',
        }),
        '助理详情'
      )
      await openStandInSettings(control)
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      assert.equal(await control.command('getValue', '[data-testid="stand-in-role-name"]'), renamed)
      await control.command('fill', '[data-testid="stand-in-role-name"]', { value: '未保存的名字' })
      await clickStandInProfile()
      await control.command('waitFor', '[data-testid="stand-in-discard"]')
      await control.command('click', '[data-testid="stand-in-keep-editing"]')
      assert.equal(
        await control.command('getValue', '[data-testid="stand-in-role-name"]'),
        '未保存的名字'
      )
      await clickStandInProfile()
      await control.command('clickWhenEnabled', '[data-testid="stand-in-discard"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      await openStandInMemory(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-memory-add"]')
      const scopeTrigger = '[data-testid="stand-in-memory-scope"]'
      const scopeOptions = '[data-testid="stand-in-memory-scope-options"]'
      await control.command('setExpanded', scopeTrigger, { value: 'true', visible: true })
      await control.command('waitFor', scopeOptions, { visible: true })
      const scopes = await control.command('getText', scopeOptions, { visible: true })
      assert.ok(scopes.includes(`${renamed}（与你聊天时）`), scopes)
      assert.ok(scopes.includes(`项目 · ${PROJECT}`), scopes)
      assert.ok(!scopes.includes('standIn.'), scopes)
      assert.ok(!scopes.includes(`项目 · ${project.id}`), scopes)
      await control.command('press', scopeTrigger, { key: 'Escape' })
      await control.command('waitFor', scopeOptions, { visible: false })
      await control.command('click', '[data-testid="stand-in-memory-cancel"]')
      await control.command('click', '[data-testid="stand-in-memory-close"]')
      await verifyProjectIntakeBoundary({
        control,
        rpc: (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
        userId: USER_ID,
        sourceProject: project,
        waitForExecution,
        timeoutMs: modelResponseTimeoutMs,
      })
      await verifyStandInCatalogRecovery(control, uiTimeoutMs)
    },
    diagnostics() {
      return { project: PROJECT, requests, agentRequests, tagRequests, directCalls, followCalls }
    },
  }
}
