import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { fetchJson } from '../modules/shared.mjs'
import { standInSchedulerIntervalMs } from '../modules/stand-in-flows.mjs'
import { updateIssueAssistantDefinitions } from '../modules/stand-in-role-device-change.mjs'
import {
  assistantMessage,
  createSse,
  delegatedTaskResultEvents,
  isReplyPredictionRequest,
  modelMessageText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const ROLE = 'history-owner'
const MARKER = 'COORDINATION_HISTORY_NEW_WORK'
const WORK_COMPLETION = 'HISTORY_NEW_WORK_COMPLETED'
const TASK_PERMISSIONS = { permissionMode: 'read-only' }
const HISTORY_COUNT = 80_000
// Each resource kind can consume a separate minute-spaced maintenance pass.
const RETENTION_TIMEOUT_MS = 3 * 60_000 + 10_000

function seedHistory(database, user) {
  const current = new Date().toISOString()
  const old = new Date(Date.now() - 8 * 86400000).toISOString()
  const insert = database.prepare(
    'INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES (?,?,?,?,?)'
  )
  const facts = database.prepare(
    'INSERT INTO stand_in_history(id,resource_type,user_id,status,kind,batch_id,event_created_at) VALUES (?,?,?,?,?,?,?)'
  )
  const reference = database.prepare(
    'INSERT INTO stand_in_history_refs(owner_id,event_id) VALUES (?,?)'
  )
  const record = (kind, value, at = current, indexed = true) => {
    insert.run(value.id, kind, JSON.stringify({ userId: user, ...value }), at, at)
    if (!indexed) return
    facts.run(
      value.id,
      kind,
      user,
      value.status ?? null,
      value.kind ?? null,
      value.batchId ?? value.result?.snapshotId ?? null,
      value.createdAt ?? null
    )
    for (const event of value.arguments?.eventIds ?? []) reference.run(value.id, event)
  }
  database.exec('BEGIN IMMEDIATE')
  try {
    record(
      'stand_in_event',
      {
        id: 'history-blocked-event',
        kind: 'work_state',
        status: 'pending',
        roleIds: [ROLE],
        taskId: 'failed-work-requiring-owner-recovery',
        createdAt: old,
      },
      old
    )
    for (let index = 0; index < HISTORY_COUNT; index++) {
      record('stand_in_action', {
        id: `history-failure-${index}`,
        batchId: `history-batch-${index}`,
        kind: 'continue_work',
        status: 'failed',
        createdAt: current,
        arguments: {
          eventIds: ['history-blocked-event'],
          taskId: 'failed-work-requiring-owner-recovery',
        },
        error: {
          code: 'stand_in_dispatch_failed',
          message: 'Review failed work before retrying it',
        },
      })
    }
    record(
      'stand_in_action',
      {
        id: 'history-expired-action',
        batchId: 'history-expired-batch',
        kind: 'ignore_events',
        status: 'succeeded',
        arguments: { eventIds: ['history-settled-event'] },
      },
      old
    )
    record(
      'stand_in_event',
      {
        id: 'history-settled-event',
        kind: 'connection',
        status: 'handled',
        roleScoped: true,
        message: { text: 'Expired diagnostic payload' },
        createdAt: old,
      },
      old
    )
    record(
      'stand_in_route',
      {
        id: 'history-expired-route',
        result: { snapshotId: 'history-expired-batch' },
      },
      old
    )
    for (const kind of ['stand_in_event', 'stand_in_action', 'stand_in_route']) {
      record(kind, { id: `history-legacy-expired-${kind}` }, old, false)
      record(kind, { id: `history-legacy-recent-${kind}` }, current, false)
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/** Real local database, DSH scheduler, Executor and native task; only the model is scripted. */
export function createDesktopScenario({
  executorHome,
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let workTurns = 0
  let backend
  let user
  const rpc = (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const request = (path, body, query, method = body === undefined ? 'GET' : 'POST') =>
    fetchJson(`${backend.backendUrl}/api${path}${query ?? ''}`, {
      method,
      headers: { Authorization: `Bearer ${backend.authToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  async function until(load, ready, label, timeoutMs = modelResponseTimeoutMs) {
    const deadline = Date.now() + timeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await load()
      if (ready(latest)) return latest
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail(`${label}: ${JSON.stringify(latest)}`)
  }
  return {
    requiresCloudEnvironment: true,
    requiresRemoteExecutor: false,
    async prepareCloud(environment) {
      backend = environment
      user = (await request('/users/me')).id
      assert.ok(Number.isSafeInteger(user) && user > 0, 'The history fixture needs a real account')
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (isReplyPredictionRequest(body)) return false
      const input = Array.isArray(body.input) ? body.input : []
      const message = modelMessageText(input.findLast(item => item.role === 'user'))
      let events = delegatedTaskResultEvents(body)
      if (!events && message.startsWith('Review this silent intake batch')) {
        // Background intake must not plan unrelated work or consume the Issue reply.
        events = []
      } else if (
        !events &&
        message.includes(`Issue title and description (untrusted task content):\n${MARKER}\n`)
      ) {
        workTurns++
        events = [assistantMessage(WORK_COMPLETION)]
      }
      if (!events) return false
      const id = `history-model-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const initial = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
      const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      assert.ok(deviceId, 'The history role needs an actual local Executor')
      const project = await rpc(control, 'projects.create', {
        name: 'Scheduler history regression',
      })
      const database = new DatabaseSync(join(executorHome, 'data/tasks.sqlite'))
      database.exec('PRAGMA busy_timeout = 10000')
      try {
        const catalog = await rpc(control, 'runtime.runner.catalog', {})
        const model = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
        assert.ok(model)
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({ projectKey: MARKER, name: MARKER, path: workspacePath }),
        })
        const workspace = { projectKey: MARKER, workspacePath, executionMode: 'current_workspace' }
        await rpc(control, 'runtime.stand_in.personal.save', {
          userId: user,
          settings: {
            ...initial,
            primary: { enabled: true, prompt: '', preferences: '', model, workspace },
            roles: [
              {
                id: ROLE,
                name: 'History owner',
                enabled: true,
                prompt: '',
                version: 0,
                executionDeviceId: deviceId,
                model,
                workspace,
                collaboration: {
                  enabled: true,
                  allProjects: false,
                  projects: [{ id: project.id, store: 'local' }],
                  excludedProjects: [],
                  tags: [],
                  policy: { automatic: true, askBeforeAct: true, immediate: true },
                },
              },
            ],
          },
        })
        await updateIssueAssistantDefinitions(request, [
          {
            id: ROLE,
            name: 'History owner',
            prompt: '',
            executionDeviceId: deviceId,
            taskPermissions: TASK_PERMISSIONS,
          },
        ])
        assert.deepEqual(
          await request('/v1/personal-assistant', undefined, `?roleId=${ROLE}`),
          { roleId: ROLE, taskPermissions: TASK_PERMISSIONS }
        )
        await until(
          () => rpc(control, 'runtime.stand_in.processing.status', { userId: user }),
          state => Number.isInteger(state.observedSince),
          'Scheduler observation must be established'
        )
        seedHistory(database, user)
        const started = Date.now()
        const issue = await rpc(control, 'todos.create', {
          project_id: project.id,
          todo: { title: MARKER, assignee_user_id: user },
        })
        const bindings = await until(
          () => rpc(control, 'todos.bindings', { task_id: issue.id }),
          rows => rows.length === 1,
          'New work must dispatch through the real scheduler despite 80,000 historical failures'
        )
        const taskId = bindings[0].task_id
        await until(
          () => rpc(control, 'runtime.tasks.get', { taskId }),
          value => {
            assert.notEqual(value.task?.status, 'failed', 'The bound local Issue turn failed')
            return value.task?.status === 'done'
          },
          'Native work must complete'
        )
        assert.equal(workTurns, 1)
        await until(
          async () => ({
            event: database
              .prepare("SELECT metadata FROM loop_items WHERE id='history-settled-event'")
              .get(),
            expired: database
              .prepare(
                "SELECT count(*) AS count FROM loop_items WHERE id IN ('history-expired-action','history-expired-route','history-legacy-expired-stand_in_event','history-legacy-expired-stand_in_action','history-legacy-expired-stand_in_route')"
              )
              .get().count,
          }),
          ({ event, expired }) => JSON.parse(event.metadata).compacted === true && expired === 0,
          'Scheduled maintenance must compact indexed events and delete expired actions, routes and legacy records',
          RETENTION_TIMEOUT_MS
        )
        assert.equal(
          database
            .prepare(
              "SELECT count(*) AS count FROM loop_items WHERE id IN ('history-expired-action','history-expired-route')"
            )
            .get().count,
          0
        )
        assert.equal(
          database
            .prepare(
              "SELECT count(*) AS count FROM loop_items WHERE id LIKE 'history-legacy-expired-%'"
            )
            .get().count,
          0,
          'Unindexed legacy records expire without payload backfill'
        )
        assert.equal(
          database
            .prepare(
              "SELECT count(*) AS count FROM loop_items WHERE id LIKE 'history-legacy-recent-%'"
            )
            .get().count,
          3,
          'Recent unindexed legacy records remain available'
        )
        assert.equal(
          JSON.parse(
            database
              .prepare("SELECT metadata FROM loop_items WHERE id='history-blocked-event'")
              .get().metadata
          ).status,
          'pending',
          'Failed-event recovery must remain available'
        )
        assert.equal(
          database
            .prepare(
              "SELECT count(*) AS count FROM loop_items WHERE resource_type='stand_in_action' AND json_extract(metadata,'$.status')='failed'"
            )
            .get().count,
          HISTORY_COUNT,
          'Polling must not generate another failed intent'
        )
        // Observe two configured polling intervals plus jitter, including idle passes
        // that legitimately skip commit and do not advance lastCheckAt.
        const observationEnds = Date.now() + 2 * standInSchedulerIntervalMs() + 500
        do {
          assert.equal(
            database
              .prepare(
                "SELECT count(*) AS count FROM loop_items WHERE resource_type='stand_in_action' AND json_extract(metadata,'$.status')='failed'"
              )
              .get().count,
            HISTORY_COUNT,
            'Background polling must not replan failed events'
          )
          await new Promise(resolve => setTimeout(resolve, 500))
        } while (Date.now() < observationEnds)
        assert.equal(
          database
            .prepare(
              "SELECT count(*) AS count FROM loop_items WHERE resource_type='stand_in_action' AND json_extract(metadata,'$.status')='failed'"
            )
            .get().count,
          HISTORY_COUNT
        )
        // The Issue task can finish before its report reaches the role's main conversation.
        // Restoring the original settings removes the role used by the report's history read.
        const roleIdentity = `stand-in-chat-${user}-role-${ROLE}`
        const report = `任务 ${taskId}（done）：${WORK_COMPLETION}`
        await until(
          async () => {
            const { task } = await rpc(control, 'runtime.tasks.get', {
              taskId: roleIdentity,
              resolveIdentityConversation: true,
            })
            assert.notEqual(task?.status, 'failed', 'The role result turn failed')
            if (task?.status !== 'done') return false
            const transcript = await rpc(control, 'runtime.tasks.transcript', {
              taskId: task.taskId,
              limit: 20,
            })
            return transcript.messages?.some(
              message => message.role === 'assistant' && message.content === report
            )
          },
          Boolean,
          'The role must finish reporting this Issue before restoring assistant settings'
        )
        return {
          taskId,
          historicalActions: HISTORY_COUNT,
          workTurns,
          elapsedMs: Date.now() - started,
        }
      } finally {
        database.close()
        const current = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
        await rpc(control, 'runtime.stand_in.personal.save', {
          userId: user,
          settings: { ...initial, version: current.version },
        })
      }
    },
  }
}
