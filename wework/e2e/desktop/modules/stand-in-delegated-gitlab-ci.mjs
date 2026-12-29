// Protocol integration fixture for external GitLab MR API; Wework, Executor,
// DSH connection-git provider, Codex, and Backend stay real. Live GitLab
// compatibility is outside this automated fixture.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { readConversationEventReceipt } from './conversation-event-receipt.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { modelMessageText } from './response-protocol.mjs'

const run = promisify(execFile)

const PROVIDER_ID = '@wegent/dsh-connection-git/gitlab'
const REPOSITORY = 'group/sub/repo'
const MR_NUMBER = 17
const HEAD_SHA = 'c'.repeat(40)
const SUBSCRIPTION_KEY = 'delegated-gitlab-mr-ci-wait'
const REQUEST = 'Delegate the GitLab MR CI monitor and report the verified pipeline outcome.'
const BRIEF =
  'Subscribe to the delegated GitLab MR CI pipeline, yield while waiting, and report the verified failure after resuming.'
const CONTINUATION =
  'GitLab MR #17 CI pipeline finished; inspect the delivered event and report the verified outcome.'
const WAITING_REPLY = '已订阅 GitLab MR #17 CI 流水线结果，等待事件唤醒。'
const FINAL_SPECIALIST_RESULT = `GitLab MR #17 pipeline #808 failed on head ${HEAD_SHA}.`
const PUBLIC_COMMENT = 'GitLab MR #17 CI 核验已完成：流水线失败。'
const REPORT = '看板事项汇总：已完成 GitLab MR CI 订阅、事件唤醒与结果结算。'

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const windowsQuote = value => `"${value.replaceAll('%', '%%')}"`

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('error', reject)
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
  })
}

const GLAB_SHIM_SCRIPT = `const url = process.env.WEWORK_E2E_GITLAB_CI_URL
if (!url) {
  console.error('Missing WEWORK_E2E_GITLAB_CI_URL')
  process.exit(64)
}
const args = process.argv.slice(2)
if (args.length === 1 && (args[0] === '--version' || args[0] === 'version')) {
  process.stdout.write('glab version 1.50.0 (e2e-protocol-fixture)\\n')
  process.exit(0)
}
if (args[0] !== 'api') {
  console.error('Unsupported glab command: ' + args.join(' '))
  process.exit(64)
}
let hostname = ''
let method = 'GET'
const fields = {}
let endpoint = ''
for (let index = 1; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--include') continue
  if (arg === '--hostname') {
    hostname = args[++index] ?? ''
  } else if (arg === '--method') {
    method = args[++index] ?? 'GET'
  } else if (arg === '--raw-field') {
    const raw = args[++index] ?? ''
    const separator = raw.indexOf('=')
    if (separator > 0) fields[raw.slice(0, separator)] = raw.slice(separator + 1)
  } else if (!arg.startsWith('-')) {
    endpoint = arg
  }
}
if (hostname !== 'git.example') {
  console.error('Unexpected GitLab fixture hostname: ' + hostname)
  process.exit(64)
}
const response = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ hostname, method, endpoint, fields }),
})
const body = await response.text()
process.stdout.write(
  'HTTP/1.1 ' + response.status + ' ' + (response.ok ? 'OK' : 'Error') + '\\r\\ncontent-type: application/json\\r\\n\\r\\n' + body
)
process.exit(response.ok ? 0 : 1)
`

export function createDelegatedGitlabCiStory({ delegatedMr, roleId, resultDir, siteRepositories }) {
  const instance = new URL(delegatedMr).origin
  let server = null
  const sockets = new Set()
  const requests = []
  let heldGraphqlReplies = []
  let released = false
  let graphqlPolls = 0
  let resolveFirstGraphqlPoll
  const firstGraphqlPoll = new Promise(resolve => {
    resolveFirstGraphqlPoll = resolve
  })
  let ciTaskId
  let discoveredSource
  let resumedCount = 0
  let parentReceivedResult = false

  function releaseCiFailure() {
    released = true
    const pending = heldGraphqlReplies
    heldGraphqlReplies = []
    for (const send of pending) send()
  }

  return {
    async prepareApp({ appEnvironment }) {
      if (server) return
      const directory = join(resultDir, 'gitlab-ci-protocol-bin')
      await mkdir(directory, { recursive: true })
      server = createServer(async (request, response) => {
        try {
          const payload = await readJsonBody(request)
          const { hostname, method, endpoint, fields } = payload
          requests.push({ hostname, method, endpoint, fields })
          if (hostname !== 'git.example') {
            return sendJson(response, 400, { message: `Unexpected hostname: ${hostname}` })
          }
          if (method === 'GET' && endpoint === 'user') {
            return sendJson(response, 200, { id: 7, username: 'e2e-gitlab-ci' })
          }
          if (method === 'GET' && endpoint === 'projects/group%2Fsub%2Frepo') {
            return sendJson(response, 200, { id: 42, path_with_namespace: REPOSITORY })
          }
          if (
            method === 'GET' &&
            endpoint === `projects/group%2Fsub%2Frepo/merge_requests/${MR_NUMBER}`
          ) {
            return sendJson(response, 200, {
              iid: MR_NUMBER,
              web_url: delegatedMr,
              title: 'Delegated GitLab CI MR',
              state: 'opened',
              sha: HEAD_SHA,
            })
          }
          if (method === 'POST' && endpoint === 'graphql') {
            if (fields?.path !== REPOSITORY || fields?.iid !== String(MR_NUMBER)) {
              return sendJson(response, 400, {
                message: `Unexpected GraphQL fields: ${JSON.stringify(fields)}`,
              })
            }
            graphqlPolls += 1
            resolveFirstGraphqlPoll?.(graphqlPolls)
            resolveFirstGraphqlPoll = undefined
            const replyGraphql = () => {
              if (response.writableEnded || response.destroyed) return
              sendJson(response, 200, {
                data: {
                  currentUser: { id: 'gid://gitlab/User/7' },
                  project: {
                    id: 'gid://gitlab/Project/42',
                    mergeRequest: {
                      iid: String(MR_NUMBER),
                      webUrl: delegatedMr,
                      title: 'Delegated GitLab CI MR',
                      state: 'OPENED',
                      draft: false,
                      mergedAt: null,
                      updatedAt: new Date().toISOString(),
                      sourceBranch: 'feat/delegated-ci',
                      diffHeadSha: HEAD_SHA,
                      detailedMergeStatus: 'MERGEABLE',
                      conflicts: false,
                      headPipeline: {
                        id: 'gid://gitlab/Ci::Pipeline/808',
                        sha: HEAD_SHA,
                        status: 'FAILED',
                        ref: 'feat/delegated-ci',
                      },
                    },
                  },
                },
              })
            }
            if (released) {
              replyGraphql()
            } else {
              heldGraphqlReplies.push(replyGraphql)
              response.once('close', () => {
                heldGraphqlReplies = heldGraphqlReplies.filter(item => item !== replyGraphql)
              })
            }
            return
          }
          if (
            method === 'GET' &&
            endpoint.startsWith(
              `projects/group%2Fsub%2Frepo/merge_requests/${MR_NUMBER}/discussions`
            )
          ) {
            return sendJson(response, 200, [])
          }
          if (
            method === 'GET' &&
            endpoint.startsWith(`projects/group%2Fsub%2Frepo/merge_requests/${MR_NUMBER}/approvals`)
          ) {
            return sendJson(response, 200, { approved_by: [] })
          }
          if (
            method === 'GET' &&
            endpoint.startsWith(`projects/group%2Fsub%2Frepo/merge_requests/${MR_NUMBER}/notes`)
          ) {
            return sendJson(response, 200, [])
          }
          return sendJson(response, 404, {
            message: `Unexpected GitLab fixture request: ${method} ${endpoint}`,
          })
        } catch (error) {
          return sendJson(response, 500, { message: error.message })
        }
      })
      server.on('connection', socket => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const port = server.address().port
      const scriptPath = join(directory, 'glab.mjs')
      await writeFile(scriptPath, GLAB_SHIM_SCRIPT, { mode: 0o600 })
      const shimPath = join(directory, process.platform === 'win32' ? 'glab.cmd' : 'glab')
      const launcher =
        process.platform === 'win32'
          ? `@echo off\r\n${[process.execPath, scriptPath].map(windowsQuote).join(' ')} %*\r\n`
          : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`
      await writeFile(shimPath, launcher, { mode: 0o755 })
      appEnvironment.WEWORK_E2E_GITLAB_CI_URL = `http://127.0.0.1:${port}`
      appEnvironment.WEWORK_RUNTIME_BIN = [directory, appEnvironment.WEWORK_RUNTIME_BIN]
        .filter(Boolean)
        .join(delimiter)
      const pathKey =
        process.platform === 'win32'
          ? (Object.keys(appEnvironment).find(key => key.toLowerCase() === 'path') ?? 'PATH')
          : 'PATH'
      const existingPath = appEnvironment[pathKey] ?? process.env[pathKey] ?? process.env.PATH ?? ''
      appEnvironment[pathKey] = existingPath ? `${directory}${delimiter}${existingPath}` : directory
      if (process.platform !== 'win32' && appEnvironment.HOME) {
        const profile = `\nexport PATH=${shellQuote(directory)}:"$PATH"\n`
        for (const name of ['.zprofile', '.bash_profile', '.profile']) {
          await appendFile(join(appEnvironment.HOME, name), profile, { mode: 0o600 })
        }
        appEnvironment.ZDOTDIR = appEnvironment.HOME
      }
      const probe = await run(process.platform === 'win32' ? shimPath : 'glab', ['--version'], {
        env: appEnvironment,
        shell: process.platform === 'win32',
        timeout: 10_000,
        windowsHide: true,
      })
      assert.match(
        probe.stdout,
        /glab version .*e2e-protocol-fixture/,
        `GitLab CI protocol shim probe failed: ${probe.stdout}`
      )
    },

    handleModel({
      body,
      userMessages,
      latestUserText,
      completedResult,
      has,
      result,
      readOutput,
      single,
      ciTool,
      say,
      parent,
      onReport,
    }) {
      if (completedResult) {
        if (ciTaskId && latestUserText.includes(ciTaskId)) {
          assert.equal(
            resumedCount,
            1,
            'Parent Issue must not receive a delegated CI result before event wakeup settles waiting_ci'
          )
          const readId = 'gitlab-ci-read-specialist'
          if (!has(readId)) {
            single('read_task', readId, { taskId: ciTaskId })
            return true
          }
          const completed = result(readId)
          assert.equal(completed.taskId, ciTaskId)
          assert.ok(
            completed.messages.some(
              message =>
                message.role === 'assistant' &&
                message.status === 'done' &&
                message.content === WAITING_REPLY
            ),
            'The specialist transcript must retain its initial subscribing turn'
          )
          assert.ok(
            completed.messages.some(
              message =>
                message.role === 'assistant' &&
                message.status === 'done' &&
                message.content === FINAL_SPECIALIST_RESULT
            ),
            'The Issue parent must read the CI-resumed specialist conclusion'
          )
          parentReceivedResult = true
          say(PUBLIC_COMMENT)
          return true
        }
        if (parent && latestUserText.includes(parent)) {
          assert.equal(
            parentReceivedResult,
            true,
            'The role main chat must wait until the GitLab CI specialist settles'
          )
          const readId = 'gitlab-ci-read-parent'
          if (!has(readId)) {
            single('read_task', readId, { taskId: parent })
            return true
          }
          assert.ok(
            readOutput(readId).includes(PUBLIC_COMMENT),
            'The role main chat must observe the settled GitLab CI Issue comment'
          )
          onReport(REPORT)
          say(REPORT)
          return true
        }
        return false
      }

      if (latestUserText.includes(CONTINUATION)) {
        assert.equal(resumedCount, 0, 'The GitLab MR CI event must wake the specialist once')
        assert.ok(
          JSON.stringify(body.input).includes(WAITING_REPLY),
          'The resumed turn must continue the original specialist conversation history'
        )
        const jsonStart = latestUserText.indexOf('\n{')
        assert.ok(jsonStart >= 0, `Delivered GitLab CI event payload missing: ${latestUserText}`)
        const delivered = JSON.parse(latestUserText.slice(jsonStart + 1))
        assert.equal(delivered.events?.length, 1, JSON.stringify(delivered))
        assert.equal(delivered.events[0].topicId, delegatedMr)
        assert.equal(delivered.events[0].external?.eventType, 'tracked.status')
        assert.equal(delivered.events[0].external?.headSha, HEAD_SHA)
        assert.equal(delivered.events[0].external?.payload?.head_pipeline?.status, 'failed')
        assert.equal(delivered.events[0].external?.payload?.head_pipeline?.id, 808)
        resumedCount += 1
        say(FINAL_SPECIALIST_RESULT)
        return true
      }

      if (userMessages.some(item => modelMessageText(item).includes(BRIEF))) {
        const deniedId = 'gitlab-ci-denied-mr'
        if (!has(deniedId)) {
          ciTool(deniedId, 'list_connection_event_resources', {
            provider_id: PROVIDER_ID,
            kind: 'repository',
            query: JSON.stringify({
              instance,
              repository: REPOSITORY,
              monitoredObjects: [{ entityKind: 'change_request', number: MR_NUMBER + 1 }],
            }),
          })
          return true
        }
        assert.match(readOutput(deniedId), /permission_denied/)

        const discoverId = 'gitlab-ci-discover-mr'
        if (!has(discoverId)) {
          ciTool(discoverId, 'list_connection_event_resources', {
            provider_id: PROVIDER_ID,
            kind: 'repository',
            query: JSON.stringify({
              instance,
              repository: REPOSITORY,
              monitoredObjects: [{ entityKind: 'change_request', number: MR_NUMBER }],
            }),
          })
          return true
        }
        const discovered = result(discoverId)
        assert.equal(discovered.items?.length, 1, JSON.stringify(discovered))
        discoveredSource = discovered.items[0]
        assert.equal(discoveredSource.providerId, PROVIDER_ID)
        assert.equal(discoveredSource.id, '42')
        assert.equal(discoveredSource.name, REPOSITORY)
        assert.equal(discoveredSource.profile, JSON.stringify([instance, '7']))
        assert.deepEqual(discoveredSource.monitoredObjects, [
          { entityKind: 'change_request', number: MR_NUMBER },
        ])

        const subscribeId = 'gitlab-ci-subscribe-mr'
        if (!has(subscribeId)) {
          ciTool(subscribeId, 'subscribe_connection_events', {
            subscription_key: SUBSCRIPTION_KEY,
            source: discoveredSource,
            git_wait: 'merge',
            head_sha: HEAD_SHA,
            wait_for_event: true,
            continuation: CONTINUATION,
          })
          return true
        }
        const subscribed = result(subscribeId)
        assert.equal(subscribed.subscription?.status, 'armed', JSON.stringify(subscribed))
        assert.equal(subscribed.subscription?.subscription_key, SUBSCRIPTION_KEY)
        assert.equal(subscribed.subscription?.wait_for_event, true)
        say(WAITING_REPLY)
        return true
      }

      if (latestUserText.includes(REQUEST)) {
        const callId = 'gitlab-ci-delegate-specialist'
        if (!has(callId)) {
          single('delegate_role_task', callId, {
            roleId,
            requestId: callId,
            title: 'GitLab MR CI 监听',
            message: BRIEF,
            repositories: siteRepositories(),
            ciChangeRequest: delegatedMr,
          })
          return true
        }
        const accepted = result(callId)
        assert.equal(accepted.accepted, true, JSON.stringify(accepted))
        ciTaskId = accepted.taskId
        say('已委派测试助理监听 GitLab MR #17 的 CI 流水线。')
        return true
      }
      return false
    },

    async verify({
      executorHome,
      sendOwner,
      waitForReport,
      until,
      readBranches,
      rpc,
      comments,
      issue,
      parent,
      resultDir: outputDir,
      uiTimeoutMs,
    }) {
      assert.ok(server, 'GitLab CI protocol fixture server must be prepared before verification')
      await sendOwner(REQUEST, 'gitlab_ci')
      const { task: waitingTask, persisted: persistedWaiting } = await until(
        async () => {
          if (!ciTaskId) return null
          const { task } = await rpc('runtime.tasks.get', { taskId: ciTaskId })
          if (!task || task.running || task.status !== 'done' || !task.threadId) return null
          const persisted = readPersistedRuntimeWorkTask(executorHome, ciTaskId)
          if (persisted?.runtime_handle?.standInResult?.status !== 'waiting_ci') return null
          return { task, persisted }
        },
        Boolean,
        'The delegated GitLab MR specialist must enter waiting_ci after arming its subscription'
      )

      const initialThreadId = waitingTask.threadId
      const initialTurnId = persistedWaiting.runtime_handle.lastTurnId
      assert.ok(initialThreadId, 'waiting_ci specialist must have a real native Codex threadId')
      assert.ok(initialTurnId, 'waiting_ci specialist must record its first native turnId')
      assert.equal(
        persistedWaiting.runtime_handle.origin.roleDelegation.ciChangeRequest,
        delegatedMr
      )
      assert.deepEqual(
        persistedWaiting.runtime_handle.delegatedCiRepositories,
        {},
        'Explicit ciChangeRequest must narrow even a specialist that has a workspace'
      )
      assert.equal(persistedWaiting.runtime_handle.standInResult.status, 'waiting_ci')
      assert.equal(
        Object.keys(persistedWaiting.runtime_handle.standInResult.ciWaits ?? {}).length,
        1
      )
      assert.equal(Object.keys(persistedWaiting.runtime_handle.delegatedCiWait ?? {}).length, 1)

      const armedReceipt = readConversationEventReceipt(executorHome, ciTaskId, SUBSCRIPTION_KEY)
      assert.equal(armedReceipt?.status, 'armed', JSON.stringify(armedReceipt))
      assert.equal(armedReceipt.sessionEngine, 'Codex')
      assert.equal(armedReceipt.sessionId, initialThreadId)
      assert.equal(armedReceipt.errorCode, null)
      assert.equal(resumedCount, 0)
      assert.equal(parentReceivedResult, false)

      const pollTimeoutMs = Math.max(uiTimeoutMs, 20_000)
      const [waitingBranches, waitingComments] = await Promise.all([
        readBranches(),
        comments(issue),
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Real DSH connection-git collector did not poll GitLab MR GraphQL status within ${pollTimeoutMs}ms`
                )
              ),
            pollTimeoutMs
          )
          firstGraphqlPoll.then(
            count => {
              clearTimeout(timer)
              resolve(count)
            },
            error => {
              clearTimeout(timer)
              reject(error)
            }
          )
        }),
      ])
      const waitingBranch = waitingBranches.find(row => row.taskId === ciTaskId)
      assert.equal(
        waitingBranch?.status,
        'running',
        `Parent must still see the waiting_ci specialist as running: ${JSON.stringify(waitingBranch)}`
      )
      assert.ok(
        waitingComments.every(row => row.body !== PUBLIC_COMMENT),
        'Parent Issue must not publish a result while the specialist is in waiting_ci'
      )

      releaseCiFailure()

      await waitForReport(
        REPORT,
        'Deliver GitLab MR CI event, resume original session, and settle waiting_ci'
      )
      const [issueComments, settledBranches] = await Promise.all([
        until(
          () => comments(issue),
          rows => rows.some(row => row.body === PUBLIC_COMMENT),
          'Parent Issue must publish the settled GitLab CI outcome'
        ),
        readBranches(),
      ])
      assert.ok(
        issueComments.every(row => !row.body.includes(FINAL_SPECIALIST_RESULT)),
        'Raw specialist CI result must stay private'
      )
      const settledBranch = settledBranches.find(row => row.taskId === ciTaskId)
      assert.equal(
        settledBranch?.status,
        'done',
        `Parent must see the settled GitLab CI specialist as done: ${JSON.stringify(settledBranch)}`
      )

      const { task: finalTask } = await rpc('runtime.tasks.get', { taskId: ciTaskId })
      assert.equal(finalTask.status, 'done')
      assert.equal(finalTask.running, false)
      assert.equal(
        finalTask.threadId,
        initialThreadId,
        'Delivered GitLab MR CI event must resume the original native session'
      )
      const persistedFinal = readPersistedRuntimeWorkTask(executorHome, ciTaskId)
      assert.equal(persistedFinal.thread_id, initialThreadId)
      assert.notEqual(
        persistedFinal.runtime_handle.lastTurnId,
        initialTurnId,
        'Resumed GitLab MR CI turn must execute a new native turn in the same session'
      )
      assert.equal(
        persistedFinal.runtime_handle.standInResult?.status,
        'done',
        'waiting_ci must settle to done after the resumed CI turn completes'
      )
      assert.equal(typeof persistedFinal.runtime_handle.standInResult?.completedAt, 'number')
      assert.equal(
        persistedFinal.runtime_handle.delegatedCiWait,
        undefined,
        'delegatedCiWait must be cleared after delivery and settlement'
      )

      const deliveredReceipt = readConversationEventReceipt(
        executorHome,
        ciTaskId,
        SUBSCRIPTION_KEY
      )
      assert.equal(deliveredReceipt?.status, 'delivered', JSON.stringify(deliveredReceipt))
      assert.equal(deliveredReceipt.sessionEngine, 'Codex')
      assert.equal(deliveredReceipt.sessionId, initialThreadId)
      assert.equal(deliveredReceipt.errorCode, null)
      assert.equal(resumedCount, 1)

      assert.ok(requests.some(row => row.method === 'GET' && row.endpoint === 'user'))
      assert.ok(
        requests.some(row => row.method === 'GET' && row.endpoint === 'projects/group%2Fsub%2Frepo')
      )
      assert.ok(
        requests.some(
          row =>
            row.method === 'GET' &&
            row.endpoint === `projects/group%2Fsub%2Frepo/merge_requests/${MR_NUMBER}`
        )
      )
      assert.ok(
        requests.some(
          row =>
            row.method === 'POST' &&
            row.endpoint === 'graphql' &&
            row.fields?.path === REPOSITORY &&
            row.fields?.iid === String(MR_NUMBER)
        )
      )

      await writeFile(
        join(outputDir, 'delegated-gitlab-ci-e2e.json'),
        JSON.stringify(
          {
            protocolIntegration: true,
            parentTaskId: parent,
            specialistTaskId: ciTaskId,
            delegatedMr,
            headSha: HEAD_SHA,
            initialThreadId,
            finalThreadId: finalTask.threadId,
            initialTurnId,
            finalTurnId: persistedFinal.runtime_handle.lastTurnId,
            waitingStatus: persistedWaiting.runtime_handle.standInResult.status,
            settledStatus: persistedFinal.runtime_handle.standInResult.status,
            receiptStatus: deliveredReceipt.status,
            graphqlPolls,
          },
          null,
          2
        )
      )
    },

    async cleanup() {
      releaseCiFailure()
      const activeServer = server
      server = null
      if (!activeServer) return
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => activeServer.close(resolve))
    },

    diagnostics() {
      return {
        ciTaskId,
        resumedCount,
        parentReceivedResult,
        graphqlPolls,
        requestCount: requests.length,
      }
    },
  }
}
