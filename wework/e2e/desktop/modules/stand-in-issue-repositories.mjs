import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { accountCommandResult } from './account-auth-command.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { prepareMultiRepoFixtures } from './stand-in-role-multi-repo.mjs'
import { assertCiSnapshot, configureCiRemotes } from './stand-in-ci-remotes.mjs'
import { createIssueHandoff } from './stand-in-issue-handoff.mjs'

const run = promisify(execFile)
const REQUEST =
  'Implement the admin endpoint and coordinate with the existing site until integration passes.'
const ADMIN = 'Implement the admin endpoint in the operations repository.'
const FIX = 'Correct the admin endpoint to expose status in place of state.'
const VERIFY = 'Check the site against this admin response: '
const MAIN_FILE = 'site.cjs'
const ADMIN_FILE = 'admin.cjs'
const REPORT = '主站与运营后台联调通过，两个仓库已完成验证。'
const INCOMPATIBLE = 'Integration failed: site needs status, admin returned state.'
const COMPATIBLE = 'Integration passed: site rendered ready.'
const PAYLOAD = 'Admin response: '
const command = script =>
  `node -e "const fs=require('node:fs');const assert=require('node:assert/strict');${script}"`
const baseline = (file, text) => `assert.equal(fs.readFileSync('${file}','utf8'),'${text}');`

export const siteCommand = command(
  baseline('primary-develop.txt', 'PRIMARY_DEVELOP_OK') +
    `fs.writeFileSync('${MAIN_FILE}','exports.render = data => data.status');` +
    `assert.equal(require('./${MAIN_FILE}').render({status:'ready'}),'ready');` +
    "console.log('SPECIALIST_EXEC_OK')"
)

function specialistStep(text) {
  if (text.includes(ADMIN) || text.includes(FIX)) {
    const fix = text.includes(FIX)
    const field = fix ? 'status' : 'state'
    const before = fix ? `assert.match(fs.readFileSync('${ADMIN_FILE}','utf8'),/state/);` : ''
    return {
      id: fix ? 'admin-rework' : 'admin-develop',
      script: command(
        baseline('secondary-main.txt', 'SECONDARY_MAIN_OK') +
          before +
          `fs.writeFileSync('${ADMIN_FILE}', 'exports.read = () => (' + JSON.stringify({${field}:'ready'}) + ')');` +
          `console.log('ADMIN_PAYLOAD='+JSON.stringify(require('./${ADMIN_FILE}').read()))`
      ),
      conclusion(output) {
        const value = JSON.parse(output.match(/ADMIN_PAYLOAD=(\{[^\n]+\})/)?.[1] ?? 'null')
        assert.deepEqual(value, { [field]: 'ready' }, output)
        return PAYLOAD + JSON.stringify(value)
      },
    }
  }
  if (!text.includes(VERIFY)) return
  const data = JSON.parse(
    text
      .split(VERIFY)
      .at(-1)
      .match(/^\{[^\n}]+\}/)?.[0] ?? 'null'
  )
  const retest = data?.status === 'ready'
  assert.deepEqual(data, retest ? { status: 'ready' } : { state: 'ready' })
  const encoded = Buffer.from(JSON.stringify(data)).toString('base64')
  return {
    id: retest ? 'site-retest' : 'site-review',
    script: command(
      baseline('primary-develop.txt', 'PRIMARY_DEVELOP_OK') +
        `const response=JSON.parse(Buffer.from('${encoded}','base64').toString());` +
        `console.log('SITE_RESULT='+require('./${MAIN_FILE}').render(response))`
    ),
    conclusion(output) {
      const value = output.match(/SITE_RESULT=(\w+)/)?.[1]
      assert.equal(value, retest ? 'ready' : 'undefined', output)
      return value === 'ready' ? COMPATIBLE : INCOMPATIBLE
    },
  }
}

// The model sees each real tool output. Only a result can select the next turn.
export function createIssueRepositoryStory(site, testRoleId) {
  let repos, projectKey, adminId, pendingAdmin, adminReady
  const executions = []
  const admissions = []

  const handoff = createIssueHandoff({
    site,
    testRoleId,
    command,
    siteCommand,
    adminStep: () => specialistStep(ADMIN),
    worker,
  })

  function worker({ body, response, reply, say }, step, runs) {
    if (!step) return false
    const result = accountCommandResult(body.input, step.id)
    if (!result)
      reply(response, shellCommandResponse(body, step.id, step.script, undefined, { login: false }))
    else if (result.sessionId)
      reply(response, shellCommandPollResponse(body, result.pollId, result.sessionId))
    else {
      assert.ok(!runs.includes(step.id), `Specialist ran twice: ${step.id}`)
      runs.push(step.id)
      const outcome = step.conclusion(result.output)
      if (step.id === 'admin-develop') {
        pendingAdmin = response
        adminReady = () => say(outcome)
      } else say(outcome)
    }
    return true
  }

  function onResult({ latestUserText, has, result, single, say, parent, sendCalls, onReport }) {
    if (latestUserText.includes(parent)) {
      assert.deepEqual(
        executions,
        ['admin-develop', 'site-review', 'admin-rework', 'site-retest'],
        'Report only after a successful site retest'
      )
      if (!has('read-dual-issue')) return single('read_task', 'read-dual-issue', { taskId: parent })
      assert.ok(
        result('read-dual-issue').messages.some(
          row => row.role === 'assistant' && row.content === COMPATIBLE
        )
      )
      onReport(REPORT)
      return say(REPORT)
    }

    const sourceId = [site.taskId, adminId].find(id => id && latestUserText.includes(id))
    assert.ok(sourceId, 'Only the two delegated conversations can advance integration')
    const step = executions.findLast(id =>
      id.startsWith(sourceId === site.taskId ? 'site-' : 'admin-')
    )
    const read = `read-${step}`
    if (!has(read)) return single('read_task', read, { taskId: sourceId })
    const completed = result(read)
    assert.equal(completed.taskId, sourceId)
    const conclusion = completed.messages
      .filter(row => row.role === 'assistant' && row.status === 'done')
      .at(-1)?.content
    if (conclusion === COMPATIBLE) {
      assert.equal(sourceId, site.taskId)
      return say(COMPATIBLE)
    }
    const toSite = sourceId === adminId
    if (toSite) assert.ok(conclusion?.startsWith(PAYLOAD), conclusion)
    else assert.equal(conclusion, INCOMPATIBLE)
    const list = `list-${step}`
    if (!has(list)) return single('list_role_tasks', list, { scope: 'conversation' })
    const target = result(list).tasks.find(task => task.taskId === (toSite ? site.taskId : adminId))
    assert.equal(
      target?.status,
      'done',
      `Expected completed target in another batch: ${JSON.stringify(result(list))}`
    )
    assert.equal(target.roleId, site.roleId)
    assert.equal(target.deviceId, site.device)
    const id = `continue-${step}`
    const message = toSite ? VERIFY + conclusion.slice(PAYLOAD.length) : FIX
    const args = { roleId: target.roleId, taskId: target.taskId, requestId: id, message }
    const calls = [{ id, args }]
    if (step === 'admin-develop') {
      const retry = `${id}-regenerated`
      calls.push({ id: retry, args: { ...args, requestId: retry } })
    }
    if (calls.some(call => !has(call.id))) return sendCalls('delegate_role_task', calls)
    const receipts = calls.map(call => result(call.id))
    assert.equal(receipts.filter(receipt => !receipt.alreadyAccepted).length, 1)
    for (const receipt of receipts) {
      assert.equal(receipt.accepted, true)
      assert.equal(receipt.taskId, target.taskId)
      assert.equal(receipt.attempt, target.attempt + 1)
      assert.equal(receipt.deviceId, target.deviceId)
    }
    admissions.push({
      step,
      sourceId,
      targetId: target.taskId,
      attempt: target.attempt + 1,
      receipts: receipts.length,
    })
    say(toSite ? '已请求主站验证后台实际返回值。' : '主站校验失败，已请后台修正字段。')
  }

  return {
    async prepare({ control, workspacePath, project }) {
      repos = await prepareMultiRepoFixtures(join(workspacePath, 'issue-batches'), {
        includeOutside: false,
      })
      await configureCiRemotes(repos.primaryRepo)
      projectKey = `issue-repositories-${project.id}`
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({
          projectKey,
          name: project.name,
          roots: [repos.primaryRepo, repos.secondaryRepo],
        }),
      })
      return { projectKey, executionMode: 'git_worktree', branch: 'develop' }
    },
    siteRepositories() {
      return [{ path: repos.primaryRepo, branch: 'develop' }]
    },
    handleModel(context) {
      if (handoff.handleModel(context)) return true
      const { completedResult, latestUserText, has, result, single, say } = context
      if (completedResult) {
        onResult(context)
        return true
      }
      if (worker(context, specialistStep(latestUserText), executions)) return true
      if (!latestUserText.includes(REQUEST)) return false
      const id = 'start-admin-batch'
      if (!has(id))
        single('delegate_role_task', id, {
          roleId: site.roleId,
          requestId: id,
          title: '运营后台接口',
          message: ADMIN,
          repositories: [{ path: repos.secondaryRepo, branch: 'main' }],
        })
      else {
        const receipt = result(id)
        assert.equal(receipt.accepted, true)
        adminId = receipt.taskId
        assert.notEqual(adminId, site.taskId)
        say('已在运营后台仓库派工。')
      }
      return true
    },

    async verify(options) {
      const {
        sendOwner,
        waitForReport,
        until,
        readBranches,
        rpc,
        resultDir,
        project,
        issue,
        parent,
        uiTimeoutMs,
      } = options
      const getTask = async taskId => (await rpc('runtime.tasks.get', { taskId })).task
      const coordinator = await getTask(parent)
      assert.equal(await realpath(coordinator.workspacePath), repos.primaryRepo)
      assertCiSnapshot(options.executorHome, site.taskId)
      await sendOwner(REQUEST, 'integration')
      await until(
        async () => Boolean(adminReady && adminId),
        Boolean,
        'Start the second repository in an independent Issue batch'
      )
      const firstAdmin = await getTask(adminId)
      assert.ok(firstAdmin.threadId)
      assert.notEqual(firstAdmin.threadId, site.originalTask.threadId)
      // From here on there are no owner messages or pre-registered continuations.
      adminReady()
      pendingAdmin = undefined
      for (const [index, step] of ['site-review', 'admin-rework', 'site-retest'].entries()) {
        await until(
          async () => executions[index + 1],
          value => value === step,
          `Run ${step} from the preceding real result`
        )
      }
      await waitForReport(REPORT, 'Report the integrated result after both repositories pass')
      const rows = await readBranches()
      const main = rows.find(row => row.taskId === site.taskId)
      const admin = rows.find(row => row.taskId === adminId)
      assert.equal(main.root, site.root)
      assert.notEqual(main.root, admin.root)
      assert.equal(main.attempt, site.attempt + 2)
      assert.equal(admin.attempt, 1)
      assert.deepEqual(
        admissions.map(item => [item.sourceId, item.targetId, item.attempt, item.receipts]),
        [
          [adminId, site.taskId, site.attempt + 1, 2],
          [site.taskId, adminId, 1, 1],
          [adminId, site.taskId, site.attempt + 2, 1],
        ]
      )
      const { items } = await rpc('runtime.worktrees.list', {})
      const evidence = []
      for (const [row, first, source, file] of [
        [main, site.originalTask, repos.primaryRepo, MAIN_FILE],
        [admin, firstAdmin, repos.secondaryRepo, ADMIN_FILE],
      ]) {
        assert.equal(row.parentTaskId, parent)
        assert.equal(row.status, 'done')
        assert.equal(row.deviceId, site.device)
        const task = await getTask(row.taskId)
        assert.equal(task.threadId, first.threadId)
        assert.equal(task.workspaceKind, 'worktree')
        assert.equal(task.workspacePath, first.workspacePath)
        const linked = items.filter(item =>
          item.conversations?.some(conversation => conversation.taskId === row.taskId)
        )
        assert.equal(linked.length, 1)
        assert.equal(await realpath(linked[0].sourcePath), source)
        const path = await realpath(linked[0].path)
        assert.equal(
          await realpath(task.workspacePath),
          path,
          `Task ${row.taskId} must execute in its linked worktree`
        )
        assert.notEqual(path, source)
        const git = async (cwd, ...args) =>
          (
            await run('git', ['-C', cwd, ...args], { timeout: uiTimeoutMs, windowsHide: true })
          ).stdout.trim()
        const common = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
        assert.equal(await realpath(common), await realpath(join(source, '.git')))
        assert.equal(await git(source, 'status', '--porcelain'), '')
        const code = await readFile(join(path, file), 'utf8')
        assert.ok(code.includes('status'), code)
        evidence.push({
          taskId: row.taskId,
          root: row.root,
          attempt: row.attempt,
          threadId: task.threadId,
          source,
          worktree: path,
          file,
          code,
        })
      }
      const script =
        "const assert=require('node:assert/strict');const payload=require(process.argv[2]).read();assert.equal(require(process.argv[1]).render(payload),'ready')"
      await run(
        process.execPath,
        ['-e', script, ...evidence.map(item => join(item.worktree, item.file))],
        { timeout: uiTimeoutMs, windowsHide: true }
      )
      await writeFile(
        join(resultDir, 'issue-cross-batch-repositories.json'),
        JSON.stringify(
          {
            projectId: project.id,
            projectKey,
            coordinatorWorkspace: coordinator.workspacePath,
            issueId: issue.id,
            parent,
            executions,
            admissions,
            repositories: evidence,
            integration: 'passed',
          },
          null,
          2
        )
      )
      await handoff.verify({ ...options, repositories: repos })
    },
    cleanup() {
      handoff.cleanup()
      pendingAdmin?.destroy()
    },
  }
}
