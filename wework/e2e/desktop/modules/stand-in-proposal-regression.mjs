import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { requestExecutor } from './executor-rpc.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const execFileAsync = promisify(execFile)
const USER = 9001
const ROLE = 'identity-reviewer'
const CHAT = '[data-testid="stand-in-conversation"]'
const INPUT = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
const MARKER = 'PROPOSAL_ADD_SECOND_GROUP'
const WORKSPACE_MARKER = 'PROPOSAL_SWITCH_LOCAL_WORKTREE'
const WORKSPACE_DELEGATE_MARKER = 'PROPOSAL_WORKTREE_VERIFY_RUN'
const WORKSPACE_PROJECT_KEY = 'proposal-local-worktree-repo'
const WORKSPACE_PROJECT_NAME = 'Proposal Local Worktree Repo'
const PROVIDER = '@wegent/dsh-connection-dingtalk/dingtalk'

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function prepareWorktreeFixtureRepo(repoDir) {
  await mkdir(repoDir, { recursive: true })
  await runGit(repoDir, ['init', '-b', 'main'])
  await runGit(repoDir, ['config', 'user.email', 'e2e@wegent.local'])
  await runGit(repoDir, ['config', 'user.name', 'Wegent E2E'])
  await runGit(repoDir, ['config', 'commit.gpgSign', 'false'])
  await writeFile(join(repoDir, 'README.md'), 'main baseline\n', 'utf8')
  await runGit(repoDir, ['add', 'README.md'])
  await runGit(repoDir, ['commit', '-m', 'main baseline'])
  const mainSha = await runGit(repoDir, ['rev-parse', 'HEAD'])
  await runGit(repoDir, ['checkout', '-b', 'develop'])
  await writeFile(join(repoDir, 'develop-marker.txt'), 'DEVELOP_WORKTREE_OK\n', 'utf8')
  await runGit(repoDir, ['add', 'develop-marker.txt'])
  await runGit(repoDir, ['commit', '-m', 'develop commit'])
  const developSha = await runGit(repoDir, ['rev-parse', 'HEAD'])
  await runGit(repoDir, ['checkout', 'main'])
  assert.notEqual(developSha, mainSha)
  return { mainSha, developSha }
}

/** Reproduce a primary conversation changing an existing role, not primary sources. */
export function createStandInProposalRegression({
  uiTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
  resultDir,
  roleId = ROLE,
  userId = USER,
  targetRpc,
}) {
  let draft
  let generation = 1
  let workspaceRound = 0
  let workspacePhase = null
  let delegatedTaskId = null
  const rpc = (control, method, args) =>
    targetRpc ? targetRpc(method, args) : requestExecutor(control, method, args, uiTimeoutMs)
  const standInTool = (body, toolName, argumentsValue, toolCallId) =>
    mcpToolRequestEvents(body, {
      toolName,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      argumentsValue,
      searchCallId: `${toolCallId}-search`,
      toolCallId,
    }).events
  async function verifyWorkspace(control, saved) {
    if (!resultDir) return
    const repoDir = join(resultDir, 'proposal-workspace-repo')
    const { developSha } = await prepareWorktreeFixtureRepo(repoDir)
    const registered = await rpc(control, 'runtime.projects.upsert_local', {
      projectKey: WORKSPACE_PROJECT_KEY,
      name: WORKSPACE_PROJECT_NAME,
      roots: [repoDir],
      runtime: 'codex',
    })
    assert.equal(registered.success, true)
    assert.equal(registered.projectKey, WORKSPACE_PROJECT_KEY)
    const primaryBefore = await rpc(control, 'runtime.tasks.get', {
      taskId: `stand-in-chat-${userId}-primary`,
    })
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
    await control.command('waitFor', INPUT)

    workspacePhase = 'propose'
    workspaceRound += 1
    await control.command('fill', INPUT, { value: `${WORKSPACE_MARKER} reject` })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-workspace"]`, {
      text: WORKSPACE_PROJECT_NAME,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-workspace"]`, {
      text: 'develop',
    })
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-workspace-scope"]`)
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="stand-in-proposal-reject"]`)
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
      text: '配置未应用',
    })
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
      text: WORKSPACE_PROJECT_NAME,
    })
    assert.deepEqual(await rpc(control, 'runtime.stand_in.personal.get', { userId }), saved)

    workspaceRound += 1
    await control.command('fill', INPUT, { value: `${WORKSPACE_MARKER} accept` })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-workspace"]`, {
      text: WORKSPACE_PROJECT_NAME,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-workspace"]`, {
      text: 'develop',
    })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="stand-in-proposal-accept"]`)
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
      text: '配置已应用',
    })
    await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
      text: WORKSPACE_PROJECT_NAME,
    })
    const afterWorkspace = await rpc(control, 'runtime.stand_in.personal.get', { userId })
    const expectedWorkspace = {
      projectKey: WORKSPACE_PROJECT_KEY,
      executionMode: 'git_worktree',
      branch: 'develop',
    }
    assert.deepEqual(afterWorkspace.primary?.workspace, expectedWorkspace)
    assert.deepEqual(
      afterWorkspace.roles.find(role => role.id === roleId)?.workspace,
      expectedWorkspace
    )

    workspacePhase = 'delegate'
    await control.command('fill', INPUT, { value: `${WORKSPACE_MARKER} delegate` })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
    await control.command('waitFor', CHAT, {
      text: '已委派评审角色在新工作树中执行验证。',
      timeoutMs: modelResponseTimeoutMs,
    })
    assert.ok(delegatedTaskId, 'Delegated specialist task ID must be recorded')
    const deadline = Date.now() + modelResponseTimeoutMs
    let delegatedTask
    while (Date.now() < deadline) {
      const result = await rpc(control, 'runtime.tasks.get', { taskId: delegatedTaskId })
      delegatedTask = result.task
      assert.notEqual(delegatedTask?.status, 'failed', JSON.stringify(result))
      if (delegatedTask?.status === 'done') break
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    assert.equal(delegatedTask?.status, 'done', JSON.stringify(delegatedTask))
    assert.equal(delegatedTask.workspaceKind, 'worktree')
    assert.notEqual(delegatedTask.workspacePath, repoDir)
    assert.equal(await runGit(delegatedTask.workspacePath, ['rev-parse', 'HEAD']), developSha)
    assert.equal(
      (await readFile(join(delegatedTask.workspacePath, 'develop-marker.txt'), 'utf8')).replace(
        /\r\n/g,
        '\n'
      ),
      'DEVELOP_WORKTREE_OK\n'
    )
    await rename(repoDir, `${repoDir}-unavailable`)
    workspacePhase = 'continue-unavailable'
    await control.command('fill', INPUT, {
      value: `${WORKSPACE_MARKER} unavailable-continue`,
    })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
    await control.command('waitFor', CHAT, {
      text: '已有会话在新项目不可用后仍可继续。',
      timeoutMs: modelResponseTimeoutMs,
    })
    const primaryAfter = await rpc(control, 'runtime.tasks.get', {
      taskId: `stand-in-chat-${userId}-primary`,
    })
    assert.equal(primaryAfter.task.workspacePath, primaryBefore.task.workspacePath)
    workspacePhase = null
    return { primaryBefore: primaryBefore.task, primaryAfter: primaryAfter.task, delegatedTaskId }
  }

  return {
    async verifyCloudWorkspace(control) {
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await control.command('waitFor', INPUT)
      workspacePhase = 'baseline'
      await control.command('fill', INPUT, { value: `${WORKSPACE_MARKER} baseline` })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      await control.command('waitFor', CHAT, {
        text: '原云端会话已准备。',
        timeoutMs: modelResponseTimeoutMs,
      })
      const before = await rpc(control, 'runtime.stand_in.personal.get', { userId })
      const { primaryBefore, primaryAfter, delegatedTaskId } = await verifyWorkspace(
        control,
        before
      )
      assert.ok(primaryBefore.threadId, 'The cloud primary must have an original native thread')
      assert.equal(primaryAfter.threadId, primaryBefore.threadId)

      // Accepting the proposal advances the settings version. Restore only its
      // workspace changes, based on the current settings.
      const current = await rpc(control, 'runtime.stand_in.personal.get', { userId })
      const previousRoleWorkspace = before.roles.find(role => role.id === roleId)?.workspace
      const restored = await rpc(control, 'runtime.stand_in.personal.save', {
        userId,
        settings: {
          ...current,
          primary: { ...current.primary, workspace: before.primary.workspace },
          roles: current.roles.map(role =>
            role.id === roleId ? { ...role, workspace: previousRoleWorkspace } : role
          ),
        },
      })
      assert.deepEqual(restored.primary.workspace, before.primary.workspace)
      assert.deepEqual(
        restored.roles.find(role => role.id === roleId)?.workspace,
        previousRoleWorkspace
      )
      return { primaryThreadId: primaryAfter.threadId, delegatedTaskId }
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (
        isReplyPredictionRequest(body) ||
        ['prewarm', 'compaction'].includes(codexRequestKind(body))
      )
        return false
      const input = JSON.stringify(body.input ?? [])
      if (workspacePhase === 'baseline' && input.includes(`${WORKSPACE_MARKER} baseline`)) {
        const id = `worktree-baseline-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('原云端会话已准备。'),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (
        workspacePhase === 'continue-unavailable' &&
        input.includes(`${WORKSPACE_MARKER} unavailable-continue`)
      ) {
        const id = `worktree-unavailable-continue-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('已有会话在新项目不可用后仍可继续。'),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (workspacePhase === 'delegate' && input.includes(`${WORKSPACE_MARKER} delegate`)) {
        const callId = 'workspace-delegate-verify'
        let events
        if (requestContainsToolOutput(body, callId)) {
          const delegated = JSON.parse(readMcpToolOutput(body, callId))
          assert.ok(delegated.taskId && delegated.success !== false, JSON.stringify(delegated))
          delegatedTaskId = delegated.taskId
          events = [assistantMessage('已委派评审角色在新工作树中执行验证。')]
        } else {
          events = standInTool(
            body,
            'delegate_role_task',
            {
              roleId,
              requestId: 'workspace-proposal-verify-delegate',
              title: 'Verify proposed develop worktree',
              message: WORKSPACE_DELEGATE_MARKER,
            },
            callId
          )
        }
        const id = `worktree-delegate-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (input.includes(WORKSPACE_DELEGATE_MARKER) && !input.includes(WORKSPACE_MARKER)) {
        const id = `worktree-specialist-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('工作树验证任务已完成。'),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (workspacePhase === 'delegate' && input.includes('Verify proposed develop worktree')) {
        const id = `worktree-delegate-result-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('工作树验证结果已收到。'),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (workspacePhase === 'propose' && input.includes(WORKSPACE_MARKER)) {
        const prefix = `workspace-proposal-${workspaceRound}`
        const listId = `${prefix}-list`
        const profileId = `${prefix}-profile`
        const proposeId = `${prefix}-propose`
        let events
        if (requestContainsToolOutput(body, proposeId)) {
          const proposed = JSON.parse(readMcpToolOutput(body, proposeId))
          assert.equal(proposed.status, 'pending')
          events = [assistantMessage('已提交本地项目与 develop 分支工作树配置提案，请确认。')]
        } else if (requestContainsToolOutput(body, profileId)) {
          const discovered = JSON.parse(readMcpToolOutput(body, listId))
          const matched = discovered.items.find(item => item.key === WORKSPACE_PROJECT_KEY)
          assert.ok(matched, `Expected discovered local project ${WORKSPACE_PROJECT_KEY}`)
          const profile = JSON.parse(readMcpToolOutput(body, profileId))
          const nextWorkspace = {
            projectKey: matched.key,
            executionMode: 'git_worktree',
            branch: 'develop',
          }
          const updatedSettings = {
            ...profile,
            primary: profile.primary
              ? {
                  ...profile.primary,
                  workspace: nextWorkspace,
                }
              : profile.primary,
            roles: profile.roles.map(role =>
              role.id === roleId
                ? {
                    ...role,
                    workspace: nextWorkspace,
                  }
                : role
            ),
          }
          events = standInTool(
            body,
            'propose_profile',
            {
              summary:
                '将评审角色的本地项目切换为 Proposal Local Worktree Repo，使用 develop 分支工作树',
              settings: updatedSettings,
            },
            proposeId
          )
        } else if (requestContainsToolOutput(body, listId)) {
          events = standInTool(body, 'get_profile', {}, profileId)
        } else {
          events = standInTool(
            body,
            'list_task_execution_options',
            { kind: 'projects', query: WORKSPACE_PROJECT_NAME },
            listId
          )
        }
        const id = `worktree-proposal-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (!draft) return false
      if (!input.includes(MARKER)) return false
      const toolCallId = `add-group-proposal-${generation}`
      const events = requestContainsToolOutput(body, toolCallId)
        ? [assistantMessage('已提交新增群草案，保留原群，请确认。')]
        : mcpToolRequestEvents(body, {
            toolName: 'propose_profile',
            directToolName: 'mcp__wework_stand_in__propose_profile',
            argumentsValue: { summary: '新增平台管理组，保留原群', settings: draft },
            searchCallId: 'add-group-search',
            toolCallId,
          }).events
      const id = `add-group-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await control.command('click', '[data-testid="stand-in-primary-open"]')
      const previous = await rpc(control, 'runtime.stand_in.personal.get', { userId: USER })
      const source = (id, name) => ({
        id,
        name,
        providerId: PROVIDER,
        profile: 'connection-test-account',
        kind: 'group',
        policy: { automatic: true, askBeforeAct: true, immediate: true },
      })
      const base = await rpc(control, 'runtime.stand_in.personal.save', {
        userId: USER,
        settings: {
          ...previous,
          roles: previous.roles.map(role =>
            role.id === ROLE
              ? { ...role, enabled: true, connections: [source('original-group', '原群')] }
              : role
          ),
        },
      })
      // The fixture writes directly to the executor, outside the open assistant's settings store.
      await reloadMainWindow(
        control,
        'The assistant should load the original group from the executor'
      )
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command(
        'waitFor',
        `[data-testid="stand-in-overview-role-${ROLE}"][data-tooltip-label="原群"]`
      )
      draft = {
        ...base,
        roles: base.roles.map(role =>
          role.id === ROLE
            ? {
                ...role,
                connections: [...role.connections, source('platform-group', '平台管理组')],
              }
            : role
        ),
      }
      await control.command('waitFor', INPUT, { visible: true })
      await control.command('fill', INPUT, { value: MARKER })
      await control.command('waitFor', `${CHAT} [data-testid="send-message-button"]:enabled`)
      await control.command('press', INPUT, { key: 'Enter' })
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal"]`, {
        text: '平台管理组',
        timeoutMs: modelResponseTimeoutMs,
      })
      await captureScreenshot(control, '10-inline-group-confirmation.png')
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="stand-in-proposal-accept"]`)
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
        text: '配置已应用',
      })
      const saved = await rpc(control, 'runtime.stand_in.personal.get', { userId: USER })
      assert.deepEqual(
        saved.roles.find(role => role.id === ROLE).connections.map(row => row.id),
        ['original-group', 'platform-group']
      )
      assert.deepEqual(saved.primary, base.primary, 'Changing a role must not widen primary scope')
      const connections = saved.roles.find(role => role.id === ROLE).connections
      assert.equal(
        connections[0].enabledAfter,
        base.roles.find(role => role.id === ROLE).connections[0].enabledAfter
      )
      assert.ok(connections[1].enabledAfter, 'Confirmation must activate the new source boundary')
      await control.command('click', `[data-testid="stand-in-overview-role-${ROLE}"]`)
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-connections-open"]')
      await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
        text: '平台管理组',
      })
      await control.command('click', '[data-testid="stand-in-cancel"]')
      await control.command('click', '[data-testid="stand-in-primary-open"]')
      // The original conversation must show the actual application result.
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
        text: '平台管理组',
      })
      await captureScreenshot(control, '11-group-application-result.png')
      await control.command('navigate', 'body', { value: '/settings/appearance' })
      await control.command('clickWhenEnabled', '[data-testid="appearance-mode-dark"]')
      await control.command('waitFor', 'html[data-theme="dark"]')
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`)
      await captureScreenshot(control, '12-group-application-result-dark.png')
      await control.command('navigate', 'body', { value: '/settings/appearance' })
      await control.command('clickWhenEnabled', '[data-testid="appearance-mode-light"]')
      await control.command('navigate', 'body', { value: '/stand-in' })
      generation += 1
      draft = {
        ...saved,
        roles: saved.roles.map(role =>
          role.id === ROLE
            ? {
                ...role,
                connections: [...role.connections, source('discarded-group', '不应用的群')],
              }
            : role
        ),
      }
      await control.command('waitFor', INPUT, { visible: true })
      await control.command('fill', INPUT, { value: `${MARKER} reject` })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal"]`, {
        text: '不应用的群',
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('clickWhenEnabled', `${CHAT} [data-testid="stand-in-proposal-reject"]`)
      await control.command('waitFor', `${CHAT} [data-testid="stand-in-proposal-result"]`, {
        text: '配置未应用',
      })
      assert.deepEqual(await rpc(control, 'runtime.stand_in.personal.get', { userId: USER }), saved)
      await reloadMainWindow(control, 'The applied group settings should survive reload')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', `[data-testid="stand-in-overview-role-${ROLE}"]`)
      assert.deepEqual(await rpc(control, 'runtime.stand_in.personal.get', { userId: USER }), saved)

      await verifyWorkspace(control, saved)
    },
  }
}
