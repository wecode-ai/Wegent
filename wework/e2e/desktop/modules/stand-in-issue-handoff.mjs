import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const START = '请在主站建立开发与测试任务，先按 status 字段验证页面。'
const CHANGE = '请派工运营后台返回 state=ready，完成后自动续接原主站开发和原测试。'
const INITIAL = '主站首轮开发与测试已完成。'
const FINAL = '原主站开发和原测试已使用运营后台的真实响应完成复测。'
const DEV = 'Implement the original site adapter.'
const QA = 'Prepare the original site regression check.'
const ADMIN = 'Return state from the new operations service.'
const ADAPT = 'Adapt the original site to this result: '
const RETEST = 'Run the original regression with this adapter: '
const RESPONSE = 'Admin response: {"state":"ready"}'
const ADAPTED = 'Site adapter ready: '
const PASSED = 'Original site regression passed.'
const run = promisify(execFile)

function requestRow(home, id) {
  const database = new DatabaseSync(join(home, 'data/tasks.sqlite'), { readOnly: true })
  try {
    return JSON.parse(
      database
        .prepare(
          "SELECT metadata FROM loop_items WHERE resource_type='stand_in_role_request' AND id=?"
        )
        .get(id).metadata
    )
  } finally {
    database.close()
  }
}

// The mention creates normal direct tasks. Only the later owner dispatch may
// enroll them. Both continuations use the actual preceding specialist output.
export function createIssueHandoff({ site, testRoleId, command, siteCommand, adminStep, worker }) {
  const dev = { key: 'site', roleId: site.roleId, brief: DEV }
  const qa = { key: 'test', roleId: testRoleId, brief: QA }
  const admin = { key: 'operations', roleId: site.roleId, brief: ADMIN }
  const originals = [dev, qa]
  let repos, phase
  const executions = []
  const admissions = []
  const check = (id, script, marker) => ({
    id,
    script,
    conclusion(output) {
      assert.ok(output.includes(marker), output)
      return marker
    },
  })

  function step(text) {
    if (text.includes(DEV)) return check('original-site', siteCommand, 'SPECIALIST_EXEC_OK')
    if (text.includes(QA))
      return check(
        'original-test',
        command(
          "assert.equal(fs.readFileSync('primary-develop.txt','utf8'),'PRIMARY_DEVELOP_OK');" +
            "fs.writeFileSync('test.cjs', 'module.exports = (render, response) => require(\\'node:assert/strict\\').equal(render(response), \\'ready\\')');" +
            "assert.equal(typeof require('./test.cjs'),'function');console.log('ORIGINAL_TEST_OK')"
        ),
        'ORIGINAL_TEST_OK'
      )
    if (text.includes(ADMIN)) return { ...adminStep(), id: 'operations-state' }
    if (text.includes(ADAPT)) {
      const raw = text
        .split(ADAPT + 'Admin response: ')
        .at(-1)
        .match(/^\{[^\n}]+\}/)?.[0]
      assert.ok(raw, text)
      assert.deepEqual(JSON.parse(raw), { state: 'ready' })
      const encoded = Buffer.from(raw).toString('base64')
      return {
        id: 'original-adaptation',
        script: command(
          "assert.match(fs.readFileSync('site.cjs','utf8'),/data.status/);" +
            "fs.writeFileSync('site.cjs','exports.render = data => data.state');" +
            `const response=JSON.parse(Buffer.from('${encoded}','base64').toString());` +
            "assert.equal(require('./site.cjs').render(response),'ready');" +
            "const file=fs.realpathSync('site.cjs');console.log('ADAPTER='+Buffer.from(JSON.stringify({file,response})).toString('base64'))"
        ),
        conclusion(output) {
          const evidence = output.match(/ADAPTER=([A-Za-z0-9+/=]+)/)?.[1]
          assert.ok(evidence, output)
          return ADAPTED + evidence
        },
      }
    }
    if (text.includes(RETEST)) {
      const evidence = text
        .split(RETEST + ADAPTED)
        .at(-1)
        .match(/^[A-Za-z0-9+/=]+/)?.[0]
      assert.ok(evidence, text)
      return check(
        'original-retest',
        command(
          `const {file,response}=JSON.parse(Buffer.from('${evidence}','base64').toString());` +
            "require('./test.cjs')(require(file).render,response);console.log('Original site regression passed.')"
        ),
        PASSED
      )
    }
  }

  function dispatch({ has, result, sendCalls, say }, tasks) {
    const calls = tasks.map(task => {
      const id = 'handoff-' + task.key
      const repository =
        task === admin
          ? { path: repos.secondaryRepo, branch: 'main' }
          : { path: repos.primaryRepo, branch: 'develop' }
      return {
        id,
        args: {
          roleId: task.roleId,
          requestId: id,
          title: task.key,
          message: task.brief,
          repositories: [repository],
        },
      }
    })
    if (calls.some(call => !has(call.id))) return sendCalls('delegate_role_task', calls)
    calls.forEach(({ id }, i) => {
      const receipt = result(id)
      assert.equal(receipt.accepted, true)
      tasks[i].id = receipt.taskId
    })
    say('本批任务已派发。')
  }

  function callback({ latestUserText, parent, has, result, single, say, onReport, sendCalls }) {
    if (latestUserText.includes(parent)) {
      const report = phase === 'initial' ? INITIAL : FINAL
      assert.equal(executions.length, phase === 'initial' ? 2 : 5)
      onReport(report)
      return say(report)
    }
    const source = [dev, qa, admin].find(task => task.id && latestUserText.includes(task.id))
    assert.ok(source, 'The callback must identify the original specialist')
    if (phase === 'initial') return say('主站首轮任务已完成。')
    const read = 'handoff-result-' + source.key
    if (!has(read)) return single('read_task', read, { taskId: source.id })
    const completed = result(read)
    assert.equal(completed.taskId, source.id)
    const conclusion = completed.messages
      .filter(row => row.role === 'assistant' && row.status === 'done')
      .at(-1)?.content
    if (source === qa) {
      assert.equal(conclusion, PASSED)
      return say(PASSED)
    }
    const target = source === admin ? dev : qa
    if (source === admin) assert.equal(conclusion, RESPONSE)
    else assert.ok(conclusion?.startsWith(ADAPTED), conclusion)
    const list = 'handoff-history-' + source.key
    if (!has(list)) return single('list_role_tasks', list, { scope: 'conversation' })
    const row = result(list).tasks.find(task => task.taskId === target.id)
    assert.equal(row?.roleId, target.roleId, JSON.stringify(result(list)))
    assert.equal(row.status, 'done')
    assert.equal(row.attempt, 0)
    const message = (source === admin ? ADAPT : RETEST) + conclusion
    const calls = ['first', 'replay'].map(label => {
      const id = `handoff-${target.key}-${label}`
      return { id, args: { taskId: target.id, roleId: target.roleId, requestId: id, message } }
    })
    if (calls.some(call => !has(call.id))) return sendCalls('delegate_role_task', calls)
    const receipts = calls.map(call => result(call.id))
    assert.deepEqual(receipts.map(item => item.alreadyAccepted).sort(), [false, true])
    for (const receipt of receipts) {
      assert.equal(receipt.accepted, true)
      assert.equal(receipt.taskId, target.id)
      assert.equal(receipt.deviceId, site.device)
      assert.equal(receipt.attempt, 1)
    }
    admissions.push({ source: source.id, target: target.id, receipts })
    say('已按真实结果续接原任务。')
  }

  return {
    handleModel(context) {
      if (!phase) return false
      const { latestUserText: text, completedResult } = context
      if (completedResult) callback(context)
      else if (text.includes(START)) dispatch(context, originals)
      else if (text.includes(CHANGE)) dispatch(context, [admin])
      else return worker(context, step(text), executions)
      return true
    },
    cleanup() {
      phase = undefined
    },
    async verify({
      repositories,
      request,
      mention,
      executorHome,
      project,
      issue,
      parent,
      waitForReport,
      sendOwner,
      rpc,
      resultDir,
      until,
      uiTimeoutMs,
    }) {
      repos = repositories
      phase = 'initial'
      try {
        const getTask = async id => (await rpc('runtime.tasks.get', { taskId: id })).task
        const row = task => requestRow(executorHome, task.id)
        await request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`, {
          body: START,
          mentions: mention(),
        })
        await waitForReport(INITIAL, 'Finish both original site tasks after a real Issue mention')
        for (const task of originals) {
          const record = row(task)
          assert.equal(record.intent.issueDelegationGrant.coordination, null)
          assert.equal(record.attempt ?? 0, 0)
          task.original = await getTask(task.id)
          assert.ok(task.original.threadId)
          task.root = record.root
        }
        assert.equal(dev.root, qa.root)
        assert.notEqual(dev.id, qa.id)
        assert.notEqual(dev.roleId, qa.roleId)
        // The two specialists run in parallel, each in its own real worktree.
        await run(
          process.execPath,
          [
            '-e',
            "require(process.argv[1])(require(process.argv[2]).render,{status:'ready'})",
            join(qa.original.workspacePath, 'test.cjs'),
            join(dev.original.workspacePath, 'site.cjs'),
          ],
          { timeout: uiTimeoutMs, windowsHide: true }
        )
        phase = 'result'
        await sendOwner(CHANGE, 'handoff')
        // No owner input or prepared action follows the second dispatch.
        for (const [i, [id, target]] of [
          ['operations-state', admin],
          ['original-adaptation', dev],
          ['original-retest', qa],
        ].entries()) {
          // The parent reads the real result and confirms both admission receipts
          // before the specialist's execution can be judged against its own budget.
          await until(
            async () => (i === 0 ? admin.id : admissions[i - 1]?.target),
            taskId => Boolean(taskId) && taskId === target.id,
            `Accept ${id} on the expected specialist task`
          )
          await until(
            async () => executions[i + 2],
            value => value === id,
            `Run ${id} once from the preceding result`,
            uiTimeoutMs
          )
        }
        await waitForReport(
          FINAL,
          'Report the completed cross-batch adaptation and original retest'
        )
        assert.deepEqual(
          admissions.map(item => [item.source, item.target]),
          [
            [admin.id, dev.id],
            [dev.id, qa.id],
          ]
        )
        const backend = row(admin)
        assert.notEqual(backend.root, dev.root)
        assert.equal(backend.intent.issueDelegationGrant.coordination.taskId, admin.id)
        const evidence = []
        for (const task of [admin, ...originals]) {
          const saved = row(task)
          const actual = await getTask(task.id)
          assert.equal(actual.status, 'done')
          assert.equal(saved.intent.sourceTaskId, parent)
          assert.equal(saved.intent.targetDevice, site.device)
          assert.equal(saved.intent.roleId, task.roleId)
          assert.equal(saved.intent.issueDelegationGrant.coordination.taskId, task.id)
          assert.equal(saved.pendingPreparedCoordination, undefined)
          if (task !== admin) {
            assert.equal(saved.root, task.root)
            assert.equal(actual.threadId, task.original.threadId)
            assert.equal(actual.workspacePath, task.original.workspacePath)
            assert.equal(saved.attempt, 1)
            assert.equal(saved.coordinatedResult.triggerTaskId, task === dev ? admin.id : dev.id)
            assert.equal(saved.coordinatedResult.triggerAttempt, task === dev ? 0 : 1)
          }
          const source = task === admin ? repos.secondaryRepo : repos.primaryRepo
          assert.equal(actual.workspaceKind, 'worktree')
          assert.notEqual(await realpath(actual.workspacePath), await realpath(source))
          const gitDir = (
            await run(
              'git',
              [
                '-C',
                actual.workspacePath,
                'rev-parse',
                '--path-format=absolute',
                '--git-common-dir',
              ],
              { timeout: uiTimeoutMs, windowsHide: true }
            )
          ).stdout.trim()
          assert.equal(await realpath(gitDir), await realpath(join(source, '.git')))
          evidence.push({
            taskId: task.id,
            roleId: task.roleId,
            threadId: actual.threadId,
            workspace: actual.workspacePath,
            root: saved.root,
            attempt: saved.attempt ?? 0,
          })
        }
        await run(
          process.execPath,
          [
            '-e',
            'require(process.argv[1])(require(process.argv[2]).render,require(process.argv[3]).read())',
            join(evidence[2].workspace, 'test.cjs'),
            join(evidence[1].workspace, 'site.cjs'),
            join(evidence[0].workspace, 'admin.cjs'),
          ],
          { timeout: uiTimeoutMs, windowsHide: true }
        )
        await writeFile(
          join(resultDir, 'issue-cross-batch-handoff.json'),
          JSON.stringify(
            { issueId: issue.id, parent, executions, admissions, tasks: evidence },
            null,
            2
          )
        )
      } finally {
        phase = undefined
      }
    },
  }
}
