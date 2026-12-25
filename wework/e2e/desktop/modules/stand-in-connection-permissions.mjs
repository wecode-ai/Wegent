import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  handleModelMaintenanceRequest,
  isReplyPredictionRequest,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { updateIssueAssistantDefinitions } from './stand-in-role-device-change.mjs'
import {
  restoreSourceStory,
  startSourceStory,
  storyUntil,
  STORY_USER,
} from './stand-in-source-story-evidence.mjs'

const ROLE = 'connection-runtime-permissions'
const SOURCE = 'permission-record'
const MARKER = 'EXTERNAL_CONNECTION_PERMISSION_E2E'
const ONCE_PROMPT = 'The owner requested native confirmation for this run only.'
const WORKSPACE_AI = { permissionMode: 'workspace-write', commandApproval: 'ai' }

/** Observe the native Codex permission profile and reviewer after real source dispatch. */
export function createConnectionPermissionsStory(options, providerId) {
  const state = { active: false, marker: MARKER }
  const holds = new Map(['held', 'once'].map(phase => [phase, Promise.withResolvers()]))
  const modelRequests = new Set()
  let request
  let setOwnerActive
  let deniedPermissionStatus
  let current
  const completion = phase => `${MARKER} result ${phase}`
  return {
    get active() {
      return state.active
    },
    setCloudEnvironment({ backendUrl, authToken: adminToken }, ownerToken) {
      request = async (path, body, token = ownerToken, method = body ? 'POST' : 'GET') => {
        const response = await fetch(`${backendUrl}/api${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(options.uiTimeoutMs),
        })
        assert.ok(response.ok, `${path}: HTTP ${response.status}`)
        return response.json()
      }
      setOwnerActive = active =>
        request(`/admin/users/${STORY_USER}`, { is_active: active }, adminToken, 'PUT')
      deniedPermissionStatus = async () => {
        const response = await fetch(`${backendUrl}/api/v1/personal-assistant?roleId=${ROLE}`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
          signal: AbortSignal.timeout(options.uiTimeoutMs),
        })
        await response.body?.cancel()
        return [401, 403].includes(response.status)
      }
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body)) return false
      if (handleModelMaintenanceRequest(body, response)) return true
      if (['prewarm', 'compaction'].includes(codexRequestKind(body))) return false
      const input = latestModelInputText(body)
      const phase = input.includes(ONCE_PROMPT)
        ? 'once'
        : ['missing', 'held', 'queued', 'read-ai', 'denied'].find(name =>
            input.includes(`${MARKER} ${name}`)
          )
      if (!phase) return false
      modelRequests.add(phase)
      await holds.get(phase)?.promise
      const id = `connection-permission-${phase}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(completion(phase)), responseCompleted(id)])
      )
      return true
    },
    async verify(control, rpc, records) {
      assert.ok(request, 'This scenario requires the real account permission endpoint')
      const before = await readFile(records, 'utf8')
      const events = []
      let original
      let accountRoleSaved = false
      let ownerDisabled = false
      let logsRead = 0
      const writeSource = () =>
        writeFile(
          records,
          JSON.stringify([...JSON.parse(before), { id: SOURCE, value: JSON.stringify(events) }])
        )
      const until = (load, ready, label) =>
        storyUntil(load, ready, options.modelResponseTimeoutMs, label)
      async function publish(phase) {
        events.push({
          id: phase,
          eventType: 'message.received',
          text: `${MARKER} ${phase}`,
          at: new Date().toISOString(),
        })
        await writeSource()
        const work = await until(
          async () => {
            const { items } = await rpc('runtime.stand_in.work.list', { userId: STORY_USER })
            return items.find(item => item.roleId === ROLE && item.messageCount === events.length)
          },
          Boolean,
          `The real source must collect ${phase} before manual start`
        )
        if (current)
          assert.equal(work.taskId, current.taskId, 'The source must reuse the original work')
        current = work
      }
      const run = async (extra = {}) => {
        const result = await rpc('runtime.stand_in.work.run', {
          userId: STORY_USER,
          workId: current.id,
          ...extra,
        })
        assert.equal(result.taskId, current.taskId)
      }
      const task = () => rpc('runtime.tasks.get', { taskId: current.taskId })
      const waitForModel = phase =>
        until(() => modelRequests.has(phase), Boolean, `The ${phase} turn must reach the model`)
      async function observe(phase, profile, reviewer) {
        if (holds.has(phase)) {
          await waitForModel(phase)
        } else {
          await until(
            () => rpc('runtime.tasks.transcript', { taskId: current.taskId, limit: 60 }),
            value =>
              value.messages?.some(
                row => row.role === 'assistant' && row.content?.includes(completion(phase))
              ),
            `The ${phase} model turn must complete`
          )
        }
        const log = await readFile(join(options.resultDir, 'executor.log'), 'utf8')
        const rows = log
          .split('\n')
          .filter(
            line =>
              line.includes('codex source sandbox applied') &&
              line.includes(` task_id=${current.taskId} `)
          )
        const latest = rows.at(-1)
        assert.ok(rows.length > logsRead, `No native permission acknowledgement for ${phase}`)
        assert.ok(latest.includes(`\\"id\\":\\"${profile}\\"`), latest)
        assert.ok(latest.includes(` reviewer="\\"${reviewer}\\""`), latest)
        logsRead = rows.length
      }
      try {
        const { id } = await request('/users/me')
        assert.equal(id, STORY_USER, 'The test account must own the subscription and workspace')
        await writeSource()
        const page = await rpc('runtime.connections.resources', {
          providerId,
          kind: 'record',
          query: SOURCE,
        })
        assert.equal(page.items.length, 1)
        const prepared = await startSourceStory(
          control,
          rpc,
          options,
          state,
          {
            ...page.items[0],
            policy: { automatic: false, askBeforeAct: false, sessionStrategy: 'reuse' },
          },
          ROLE
        )
        original = prepared.original
        const role = prepared.saved.roles.find(item => item.id === ROLE)
        const setGrant = async taskPermissions => {
          await updateIssueAssistantDefinitions(request, [{ ...role, taskPermissions }])
          accountRoleSaved = true
          const grant = await request(`/v1/personal-assistant?roleId=${ROLE}`)
          assert.equal(grant.taskPermissions?.permissionMode, taskPermissions.permissionMode)
          assert.equal(grant.taskPermissions?.commandApproval, taskPermissions.commandApproval)
        }

        await publish('missing')
        const beforeGrant = await request(`/v1/personal-assistant?roleId=${ROLE}`)
        assert.equal(beforeGrant.taskPermissions ?? null, null)
        await run()
        await observe('missing', 'wework-source-read', 'user')

        // Update the account role alone. The existing custom subscription is never resaved.
        await setGrant(WORKSPACE_AI)
        await publish('held')
        await run()
        await observe('held', ':workspace', 'auto_review')
        await publish('queued')
        await run()
        assert.equal(
          modelRequests.has('queued'),
          false,
          'The second run must wait for the first turn'
        )
        await setGrant({ permissionMode: 'read-only', commandApproval: 'manual' })
        holds.get('held').resolve()
        await observe('queued', 'wework-source-read', 'user')

        await setGrant({ permissionMode: 'read-only', commandApproval: 'ai' })
        await publish('read-ai')
        await run()
        await observe('read-ai', 'wework-source-read', 'auto_review')

        await setGrant(WORKSPACE_AI)
        await run({ confirmThisRun: true })
        await observe('once', ':workspace', 'user')
        const currentTurn = (
          await until(
            task,
            value => Boolean(value.task?.executionState?.turnId),
            'The confirmation turn must be active before sending the next event'
          )
        ).task.executionState.turnId

        await publish('denied')
        await run()
        assert.equal(modelRequests.has('denied'), false, 'The once turn must keep this run queued')
        ownerDisabled = true
        await setOwnerActive(false)
        await until(
          deniedPermissionStatus,
          Boolean,
          'The real account endpoint must reject the credential'
        )
        holds.get('once').resolve()
        const failed = await until(
          task,
          value => value.task?.status === 'failed',
          'The queued turn must fail after the account rejects the credential'
        )
        assert.equal(
          failed.task.executionState.latestTurnId,
          currentTurn,
          'Rejected work must not start a new native turn'
        )
        assert.equal(modelRequests.has('denied'), false, 'Rejected work must not reach the model')
      } finally {
        for (const hold of holds.values()) hold.resolve()
        try {
          if (ownerDisabled) await setOwnerActive(true)
          if (original) await restoreSourceStory(rpc, original, state)
        } finally {
          try {
            if (accountRoleSaved) await updateIssueAssistantDefinitions(request, [], [ROLE])
          } finally {
            await writeFile(records, before)
          }
        }
      }
    },
  }
}
