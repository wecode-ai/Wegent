import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { accountCommandResult } from './account-auth-command.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { assistantMessage, requestContainsToolOutput } from './response-protocol.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { fixtureAssistantRequest } from './stand-in-onboarding-fixture.mjs'
import { withTimeout } from './wait.mjs'

const execFileAsync = promisify(execFile)

export const MULTI_REPO_PROJECT_KEY = 'multi-repo-worktree-project'
export const multiRepoRole = {
  id: 'multi-repo-dev',
  name: '多仓开发助理',
  prompt: '在隔离工作树中联动开发多个仓库。',
}

const REQUEST = '请委派多仓开发助理在双仓工作树中联调主站和运营后台。'
const BRIEF = '请同时核验主站和运营后台基线并在两棵工作树写入探测文件。'
const SPECIALIST_RESULT = '多仓工作树开发完成。'
const FINAL_RESULT = '多仓联动任务已完成。'
const DIRECTORY_CALL = 'multi-repo-directory'
const OUTSIDE_REJECT_CALL = 'multi-repo-outside-reject'
const OUTSIDE_TITLE = '越界仓库拒绝测试'
const DELEGATE_CALL = 'multi-repo-delegate'
const CONTINUE_REJECT_CALL = 'multi-repo-continue-reject'
const PROBE_CALL = 'multi-repo-worktree-probe'
const PROBE_FILE = 'multi-repo-probe.txt'
const PROBE_CONTENT = 'MULTI_REPO_WORKTREE_WRITE_OK'

async function git(cwd, args) {
  await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true })
}

async function initRepo(repoPath, branches) {
  await mkdir(repoPath, { recursive: true })
  const [first, ...rest] = branches
  await git(repoPath, ['init', '-b', first.name])
  await git(repoPath, ['config', 'user.name', 'E2E User'])
  await git(repoPath, ['config', 'user.email', 'e2e@example.com'])
  await writeFile(join(repoPath, first.file), first.content, 'utf8')
  await git(repoPath, ['add', '.'])
  await git(repoPath, ['commit', '-m', `init ${first.name}`])
  for (const branch of rest) {
    await git(repoPath, ['checkout', '-b', branch.name])
    await writeFile(join(repoPath, branch.file), branch.content, 'utf8')
    await git(repoPath, ['add', '.'])
    await git(repoPath, ['commit', '-m', `commit ${branch.name}`])
  }
  await git(repoPath, ['checkout', first.name])
  return realpath(repoPath)
}

export async function prepareMultiRepoFixtures(workspacePath, { includeOutside = true } = {}) {
  const base = join(workspacePath, MULTI_REPO_PROJECT_KEY)
  const [primaryRepo, secondaryRepo, outsideRepo] = await Promise.all([
    initRepo(join(base, 'repo-primary'), [
      { name: 'main', file: 'primary-main.txt', content: 'PRIMARY_MAIN_ONLY' },
      { name: 'develop', file: 'primary-develop.txt', content: 'PRIMARY_DEVELOP_OK' },
    ]),
    initRepo(join(base, 'repo-secondary'), [
      { name: 'feature', file: 'secondary-feature.txt', content: 'SECONDARY_FEATURE_ONLY' },
      { name: 'main', file: 'secondary-main.txt', content: 'SECONDARY_MAIN_OK' },
    ]),
    includeOutside
      ? initRepo(join(base, 'repo-outside'), [
          { name: 'main', file: 'outside.txt', content: 'OUTSIDE_REPO_FORBIDDEN' },
        ])
      : undefined,
  ])
  return { primaryRepo, secondaryRepo, outsideRepo }
}

function combinedProbeCommand() {
  if (process.platform === 'win32') {
    return [
      "$p = (Get-Content -Raw 'primary-develop.txt').Trim()",
      "$s = (Get-Content -Raw '..\\repo-secondary\\secondary-main.txt').Trim()",
      `Set-Content -LiteralPath '${PROBE_FILE}' -Value '${PROBE_CONTENT}' -NoNewline`,
      `Set-Content -LiteralPath '..\\repo-secondary\\${PROBE_FILE}' -Value '${PROBE_CONTENT}' -NoNewline`,
      'Write-Output "$p|$s|WROTE_BOTH"',
    ].join('; ')
  }
  return [
    'p=$(cat primary-develop.txt)',
    's=$(cat ../repo-secondary/secondary-main.txt)',
    `printf '%s' '${PROBE_CONTENT}' > '${PROBE_FILE}'`,
    `printf '%s' '${PROBE_CONTENT}' > '../repo-secondary/${PROBE_FILE}'`,
    'printf "%s|%s|WROTE_BOTH\\n" "$p" "$s"',
  ].join(' && ')
}

function normalizeComparablePath(value) {
  const normalized = String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export async function grantMultiRepoRoleWritePermission(cloud, token, executionDeviceId) {
  const { assistant } = await fixtureAssistantRequest(cloud, token)
  assert.ok(Array.isArray(assistant?.definitions), 'Expected assistant definitions from cloud')
  const writePermissions = { permissionMode: 'workspace-write', commandApproval: 'automatic' }
  let found = false
  const definitions = assistant.definitions.map(definition => {
    const isMultiRepo = definition.roleId === multiRepoRole.id
    if (isMultiRepo) found = true
    const existingDeviceId = definition.bot?.spec?.execution_policy?.environment_id
    return {
      roleId: definition.roleId,
      name: definition.team?.metadata?.displayName ?? '',
      prompt: definition.ghost?.spec?.systemPrompt ?? '',
      ...(existingDeviceId ? { executionDeviceId: existingDeviceId } : {}),
      ...(definition.settings ? { settings: definition.settings } : {}),
      ...(isMultiRepo
        ? { taskPermissions: writePermissions }
        : definition.taskPermissions
          ? { taskPermissions: definition.taskPermissions }
          : {}),
    }
  })
  if (!found) {
    definitions.push({
      roleId: multiRepoRole.id,
      name: multiRepoRole.name,
      prompt: multiRepoRole.prompt,
      ...(executionDeviceId ? { executionDeviceId } : {}),
      taskPermissions: writePermissions,
    })
  }
  const updated = await fixtureAssistantRequest(cloud, token, {
    method: 'PATCH',
    body: { revision: assistant.revision, desired: { definitions } },
  })
  const saved = updated.assistant?.definitions?.find(
    definition => definition.roleId === multiRepoRole.id
  )
  assert.deepEqual(
    saved?.taskPermissions,
    writePermissions,
    `Expected ${multiRepoRole.id} cloud taskPermissions to be saved`
  )
}

function assertOutsideRejection(body) {
  const outsideError = readMcpToolOutput(body, OUTSIDE_REJECT_CALL)
  assert.match(
    outsideError,
    /workspace_unavailable:.*does not belong to the assistant's bound local project/i,
    `Expected outside repository delegation to be rejected, got: ${outsideError}`
  )
}

export function createMultiRepoDelegationStory({ tool, reply, modelResponseTimeoutMs }) {
  const probeCompleted = Promise.withResolvers()
  let primaryRepo
  let secondaryRepo
  let outsideRepo
  let taskId

  return {
    setRepos(repos) {
      primaryRepo = repos.primaryRepo
      secondaryRepo = repos.secondaryRepo
      outsideRepo = repos.outsideRepo
    },

    handleResult(body, response, child, latest, results) {
      if (!taskId || child !== taskId) return false
      if (results[0]?.item?.role === 'assistant') {
        assert.ok(latest.includes('status=done,'), `Expected done result, got: ${latest}`)
        assert.ok(
          results[0].item.content.some(part => part.text?.includes(SPECIALIST_RESULT)),
          'The parent must read the dual-worktree result from the specialist'
        )
        if (!requestContainsToolOutput(body, CONTINUE_REJECT_CALL)) {
          reply(
            response,
            tool(body, 'delegate_role_task', CONTINUE_REJECT_CALL, {
              roleId: multiRepoRole.id,
              requestId: CONTINUE_REJECT_CALL,
              taskId,
              message: '尝试在已完成任务续跑时更换仓库',
              repositories: [{ path: primaryRepo, branch: 'develop' }],
            })
          )
          return true
        }
        const continueError = readMcpToolOutput(body, CONTINUE_REJECT_CALL)
        assert.match(
          continueError,
          /bad_request:.*cannot change workspace repositories when continuing an existing delegated task/i,
          `Expected continuation repositories change to be rejected, got: ${continueError}`
        )
        reply(response, [assistantMessage(FINAL_RESULT)])
      } else {
        reply(response, results)
      }
      return true
    },

    handleRequest(body, response, latest) {
      // A rejected local dispatch also reports its failure to the parent asynchronously.
      if (latest.startsWith('A specialist task could not start.')) {
        assertOutsideRejection(body)
        const failure = JSON.parse(latest.trimEnd().split('\n').at(-1))
        assert.equal(failure.roleId, multiRepoRole.id)
        assert.equal(failure.title, OUTSIDE_TITLE, 'Unexpected specialist dispatch failure')
        assert.equal(failure.status, 'failed')
        assert.equal(failure.errorCode, 'workspace_unavailable')
        assert.ok(failure.taskId && failure.taskId !== taskId)
        reply(response, [])
        return true
      }
      if (latest.includes(BRIEF)) {
        const result = accountCommandResult(body.input, PROBE_CALL)
        if (!result) {
          reply(response, shellCommandResponse(body, PROBE_CALL, combinedProbeCommand()))
        } else if (result.sessionId) {
          reply(response, shellCommandPollResponse(body, result.pollId, result.sessionId))
        } else {
          assert.ok(
            result.output.includes('PRIMARY_DEVELOP_OK|SECONDARY_MAIN_OK|WROTE_BOTH'),
            `Expected dual-worktree probe output, got: ${result.output}`
          )
          probeCompleted.resolve()
          reply(response, [assistantMessage(SPECIALIST_RESULT)])
        }
        return true
      }

      if (!latest.includes(REQUEST)) return false
      if (!requestContainsToolOutput(body, DIRECTORY_CALL)) {
        reply(response, tool(body, 'list_delegate_roles', DIRECTORY_CALL))
        return true
      }
      const directory = JSON.parse(readMcpToolOutput(body, DIRECTORY_CALL)).roles
      const entry = directory.find(role => role.id === multiRepoRole.id)
      assert.ok(
        entry?.available,
        `Multi-repo role missing from directory: ${JSON.stringify(entry)}`
      )
      assert.equal(entry.workspace?.executionMode, 'git_worktree')
      assert.equal(entry.workspace?.selectionSupported, true)
      assert.deepEqual(
        (entry.workspace?.roots ?? []).map(normalizeComparablePath),
        [primaryRepo, secondaryRepo].map(normalizeComparablePath)
      )

      if (!requestContainsToolOutput(body, OUTSIDE_REJECT_CALL)) {
        reply(
          response,
          tool(body, 'delegate_role_task', OUTSIDE_REJECT_CALL, {
            roleId: multiRepoRole.id,
            requestId: OUTSIDE_REJECT_CALL,
            title: OUTSIDE_TITLE,
            message: '不应允许访问未绑定项目的仓库',
            repositories: [{ path: outsideRepo, branch: 'main' }],
          })
        )
        return true
      }
      assertOutsideRejection(body)

      if (!requestContainsToolOutput(body, DELEGATE_CALL)) {
        reply(
          response,
          tool(body, 'delegate_role_task', DELEGATE_CALL, {
            roleId: multiRepoRole.id,
            requestId: DELEGATE_CALL,
            title: '双仓联动开发',
            message: BRIEF,
            repositories: [
              { path: primaryRepo, branch: 'develop' },
              { path: secondaryRepo, branch: 'main' },
            ],
          })
        )
        return true
      }
      const accepted = JSON.parse(readMcpToolOutput(body, DELEGATE_CALL))
      assert.equal(accepted.accepted, true, JSON.stringify(accepted))
      taskId = accepted.taskId
      reply(response, [])
      return true
    },

    async verify({
      control,
      primarySelector,
      editorSelector,
      uiTimeoutMs,
      rpc,
      send,
      waitForReply,
    }) {
      await control.command('clickWhenEnabled', primarySelector)
      await control.command('waitFor', editorSelector, { visible: true, timeoutMs: uiTimeoutMs })
      await send(REQUEST)
      // The parent reads the specialist's result and checks continuation in a separate turn.
      await withTimeout(
        control.guard(probeCompleted.promise),
        modelResponseTimeoutMs,
        'The specialist did not verify both worktree baselines and writes'
      )
      await waitForReply(FINAL_RESULT)
      assert.ok(taskId, 'Multi-repo delegation must record its taskId')

      const { task } = await rpc('runtime.tasks.get', { taskId })
      assert.equal(task.workspaceKind, 'worktree')
      assert.notEqual(task.workspacePath, primaryRepo)

      const { items } = await rpc('runtime.worktrees.list', {})
      assert.equal(
        items.some(
          item => normalizeComparablePath(item.sourcePath) === normalizeComparablePath(outsideRepo)
        ),
        false,
        `Rejected outside repository must never create a worktree: ${JSON.stringify(items)}`
      )
      const linked = items.filter(item =>
        (item.conversations ?? []).some(conversation => conversation.taskId === taskId)
      )
      assert.equal(
        linked.length,
        2,
        `Expected 2 managed worktrees linked to ${taskId}, got: ${JSON.stringify(linked)}`
      )
      for (const worktree of linked) {
        assert.notEqual(worktree.path, primaryRepo)
        assert.notEqual(worktree.path, secondaryRepo)
        const content = await readFile(join(worktree.path, PROBE_FILE), 'utf8')
        assert.equal(content, PROBE_CONTENT)
      }
      // Original repositories must remain completely untouched.
      for (const originalRepo of [primaryRepo, secondaryRepo]) {
        await assert.rejects(
          access(join(originalRepo, PROBE_FILE)),
          `Original repository ${originalRepo} must not be modified by worktree task`
        )
      }
    },
  }
}
