import { verifyPrivate } from './private.mjs'
import { mainRenderer, pauseUntilExpired } from './pause.mjs'
import { revocations } from './revocation.mjs'
import { updateStatusArguments } from '../modules/collaboration-manager-resume-input.mjs'
import { issueExecution, terminalExecution } from '../modules/collaboration-cloud-story-checks.mjs'
import assert from 'node:assert/strict'
import { mkdir, copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  requestJson,
  waitForValue,
  firstRoundPlan,
  dismissTelemetryConsent,
} from '../modules/collaboration-cloud-story-checks.mjs'
import {
  configureFirstProjectExecutionEnvironment,
  selectCollaborationDomain,
} from '../modules/workspace-flows.mjs'
import { REMOTE_DOCKER_DEVICE_ID, CLOUD_DEVICE_ID } from '../modules/shared.mjs'
import {
  assistantMessage,
  codexRequestKind,
  readRequestBody,
  requestContainsToolOutput,
  toolOutputText,
  selectShellToolCommand,
  isReplyPredictionRequest,
} from '../modules/response-protocol.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import {
  CONTENT,
  LEADER,
  COLLECTOR,
  REVIEWER,
  MARKER,
  FIRST_TASK,
  SECOND_TASK,
  CALLS,
  scoped,
  createWorkspaceAndProject,
  addAgent,
  createCoordinateGroup,
  collaborationRequestRole,
  managerToolEvents,
  writeEvents,
} from '../scenarios/collaboration-remote-group-coordinate.scenario.mjs'
import { prepareRemoteEnvironment, faultUrl } from './outage.mjs'

// Serialized into the real Codex shell. Only expiry timestamps leave the plugin.
async function probe(path, origin, actor, name, gate, pauseUrl, privateTurn, expectedTask) {
  if (expectedTask && process.env.WEGENT_TASK_ID !== expectedTask)
    throw Error('Private message executed on another task')
  const { spawnSync } = require('node:child_process')
  const expiries = []
  for (let i = 0; i < (privateTurn ? 2 : gate ? 3 : 1); i++) {
    const previous = expiries.at(-1)
    if (previous)
      await new Promise(resolve =>
        setTimeout(resolve, Math.max(0, previous * 1000 - Date.now() + 150))
      )
    const run = spawnSync(
      process.env.WEGENT_EXECUTOR_BINARY,
      [
        'plugin-python',
        path,
        origin,
        String(actor),
        name,
        privateTurn ? (i ? 'renewed-private' : 'private') : gate ? 'once' : 'resident',
        ...(pauseUrl ? [pauseUrl] : []),
      ],
      { encoding: 'utf8', timeout: gate && i === 1 ? 52000 : 26000 }
    )
    if (run.status !== 0) throw Error('Knowledge plugin failed at invocation ' + i)
    if (pauseUrl && !run.stdout.includes('Verified launcher identity before renderer pause'))
      throw Error('Missing launcher identity evidence')
    const values = [...run.stdout.matchAll(/^VERIFIED (\d+)$/gm)].map(match => Number(match[1]))
    if (values.length !== (gate || privateTurn ? 1 : 3)) throw Error('Missing plugin evidence')
    expiries.push(...values)
    if (gate && i === 0) {
      const response = await fetch(gate + '/' + values[0], { signal: AbortSignal.timeout(18000) })
      if ((await response.text()) !== 'restored') throw Error('Socket outage failed')
    }
  }
  if (!expiries.every((exp, i) => !i || exp > expiries[i - 1]))
    throw Error('Credential did not advance')
  console.log(privateTurn ? 'PRIVATE_PASS' : 'KB_PASS', ...expiries)
}

export async function createDesktopScenario({
  resultDir,
  workspacePath,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const variant = process.env.WEWORK_E2E_RENEWAL_CASE
  const kind = variant.split('-').at(-1)
  const groupCase = variant.startsWith('group-')
  const outage = variant.startsWith('outage-')
  const ID = kind === 'remote' ? REMOTE_DOCKER_DEVICE_ID : CLOUD_DEVICE_ID
  const dir = join(workspacePath, 'runtime-renewal')
  const script = join(dir, 'knowledge.py')
  await mkdir(join(dir, '.codex-plugin'), { recursive: true })
  await copyFile(new URL('./knowledge.py', import.meta.url), script)
  const version = process.env.WEWORK_E2E_PLUGIN_PYTHON
  assert.match(version, /^3\.\d+$/)
  await writeFile(
    join(dir, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: 'runtime-renewal',
      runtimeRequirements: {
        python: { refreshRuntimeToken: !outage, systemFallback: { version, dependencies: [] } },
      },
    })
  )
  let cloudEnvironment, backendUrl, authToken, cmd, collectorAgentId, reviewerAgentId
  const request = (path, options) => requestJson(backendUrl, authToken, path, options)
  const results = {}
  let application, rendererPid, pauseUrl, resume
  const pausePath = '/pause-' + crypto.randomUUID()
  let privateStage
  let negative
  function command(user, expectedTask) {
    assert.match(backendUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    if (outage) assert.ok(faultUrl)
    const args = [
      script,
      backendUrl,
      user.id,
      user.user_name ?? user.username,
      outage && !privateStage ? faultUrl : null,
      pauseUrl,
      Boolean(privateStage),
      expectedTask,
    ]
    const source = '(' + probe.toString() + ')(...' + JSON.stringify(args) + ')'
    return "node -e '" + source.replaceAll("'", "'\\''") + "'"
  }
  return {
    requiresCloudEnvironment: true,
    appProcessStarted(child) {
      application = child
    },
    backendEnv: {
      WEGENT_E2E_RUNTIME_RENEWAL: kind === 'local' ? 'local-pause' : '1',
      // Isolate renewal from the periodic sweep that otherwise kills the
      // process before it can observe the renewal decision. Dispatch stays live.
      ...(groupCase ? { ROBOT_QUEUE_SCAN_INTERVAL_SECONDS: '600' } : {}),
    },
    prepareRemoteEnvironment: outage ? prepareRemoteEnvironment : undefined,
    setCloudEnvironment(c) {
      cloudEnvironment = c
    },
    async prepareCloud(c) {
      backendUrl = c.backendUrl
      authToken = c.authToken
      await c.executeDatabase(
        'INSERT INTO system_configs (config_key,config_value,version,updated_by,created_at,updated_at) VALUES (%s, %s, 1, 0, NOW(), NOW()) ON DUPLICATE KEY UPDATE config_value=VALUES(config_value)',
        ['admin_setup_completed', JSON.stringify({ completed: true })]
      )
    },
    async handleHttp(req, response, url) {
      if (pauseUrl && url.pathname === pausePath) {
        assert.equal(resume, undefined)
        resume = await pauseUntilExpired(application, rendererPid)
        response.end('paused')
        return true
      }
      if (!cmd || req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      const send = events => {
        writeEvents(response, 'renewal-' + Date.now(), events)
        return true
      }
      if (isReplyPredictionRequest(body)) return send([assistantMessage('{"suggestion":null}')])
      const requestText = JSON.stringify(body)
      if (
        ['prewarm', 'compaction'].includes(codexRequestKind(body)) ||
        (!negative && !requestText.includes(MARKER))
      )
        return send([assistantMessage('Ready')])
      if (negative) {
        const events = await negative.events(body)
        return send(events ?? [assistantMessage('Ready')])
      }
      if (privateStage && !requestText.includes(MARKER + ' ' + privateStage))
        return send([assistantMessage('Ready')])
      const role = collaborationRequestRole(body)
      const who = !groupCase
        ? (privateStage ?? 'ordinary')
        : role === 'manager'
          ? requestText.includes('<collaboration_round_results>')
            ? 'resumed'
            : 'leader'
          : role === 'member'
            ? requestText.includes(FIRST_TASK)
              ? 'collector'
              : 'reviewer'
            : null
      if (!who) return send([assistantMessage('Ready')])
      const call = 'verify-' + who
      if (!results[who]) {
        if (!requestContainsToolOutput(body, call))
          return send(
            selectedToolCall(
              call,
              selectShellToolCommand(body, cmd, undefined, { yieldTimeMs: outage ? 75000 : 28000 })
            )
          )
        const evidence = JSON.stringify(toolOutputText(body, call)).match(
          privateStage ? /PRIVATE_PASS (\d+) (\d+)/ : /KB_PASS (\d+) (\d+) (\d+)/
        )
        assert.ok(evidence, 'Missing knowledge renewal evidence: ' + variant + ' ' + who)
        results[who] = true
        console.log('Verified knowledge calls', variant, who, ...evidence.slice(1))
      }
      if (who === 'leader' && !requestContainsToolOutput(body, CALLS.firstPlan)) {
        return send(
          managerToolEvents(
            body,
            'submit_workflow_plan',
            CALLS.firstPlan,
            firstRoundPlan({
              marker: MARKER,
              firstTask: FIRST_TASK,
              secondTask: SECOND_TASK,
              collectorAgentId,
              reviewerAgentId,
            })
          ).events
        )
      }
      if (who === 'resumed' && !requestContainsToolOutput(body, CALLS.updateStatus)) {
        return send(
          managerToolEvents(
            body,
            'update_issue_status',
            CALLS.updateStatus,
            updateStatusArguments()
          ).events
        )
      }
      return send([assistantMessage(who + ' KB_PASS')])
    },
    async verify(control) {
      const owner = await request('/api/users/me')
      const remoteDevice =
        kind === 'local' ? null : await cloudEnvironment.waitForDeviceType(ID, kind)
      await ensureExperimentalFeaturesEnabled(control)
      if (!groupCase) {
        const rpc =
          kind === 'local'
            ? (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
            : (method, params) =>
                withCloudRuntimeRequest(cloudEnvironment, r => r(method, params, ID))
        const taskId = 'test-renewal-' + process.pid
        if (kind === 'local' && process.platform !== 'win32') {
          rendererPid = await mainRenderer(resultDir, uiTimeoutMs)
          pauseUrl = new URL(pausePath, control.url).href
        }
        const model = (await rpc('runtime.runner.catalog', {})).models.find(
          m => m.runtime === 'codex' && m.is_default
        )
        assert.ok(model)
        cmd = command(owner)
        const ack = await rpc('runtime.tasks.create', {
          ...(kind === 'cloud' ? {} : kind === 'remote' ? { task_id: taskId } : { taskId }),
          title: MARKER,
          workspacePath,
          runtime: 'codex',
          message: MARKER,
          clientUserMessageId: crypto.randomUUID(),
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
          executionRequest: {
            ...(kind === 'cloud' ? {} : { task_id: taskId }),
            subtask_id: 'ordinary-' + kind,
            prompt: MARKER,
            new_session: true,
            user_id: owner.id,
            bot: [{ shell_type: 'Codex', name: 'Life' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
          },
        })
        assert.ok(ack.accepted)
        if (kind === 'cloud') assert.match(ack.taskId, /^remote-task-/)
        else assert.equal(ack.taskId, taskId)
        try {
          await waitForValue(
            async () =>
              results.ordinary &&
              (await rpc('runtime.tasks.get', { taskId: ack.taskId })).task?.status === 'done',
            Boolean,
            'three knowledge calls and completed task ' + variant,
            outage ? 80000 : 50000
          )
          if (pauseUrl) assert.ok(resume, 'Local renderer pause was not exercised')
        } finally {
          resume?.()
        }
        if (outage)
          await withCloudRuntimeRequest(cloudEnvironment, send =>
            verifyPrivate({
              rpc: (method, params) => send(method, params, ID),
              userId: owner.id,
              model,
              marker: MARKER,
              kind,
              results,
              begin(stage, expectedTask) {
                privateStage = stage
                cmd = command(owner, expectedTask)
              },
            })
          )
        return
      }
      await dismissTelemetryConsent(control, workbenchReadyTimeoutMs)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('waitFor', scoped('[data-testid="collaboration-platform-root"]'), {
        timeoutMs: uiTimeoutMs,
      })
      await selectCollaborationDomain(control, CONTENT, 'cloud')
      const project = await createWorkspaceAndProject(control, request, uiTimeoutMs)
      await configureFirstProjectExecutionEnvironment(
        control,
        CONTENT,
        modelResponseTimeoutMs,
        remoteDevice.id
      )

      const leader = await addAgent(
        control,
        request,
        project.id,
        LEADER,
        `${MARKER}。你是负责人，通过 wework_space.submit_workflow_plan 分配独立任务，Executor 在本轮结果到齐后启动新的负责人运行，最终由你显式调用 update_issue_status。`,
        uiTimeoutMs,
        remoteDevice.id,
        'fixed'
      )
      const collector = await addAgent(
        control,
        request,
        project.id,
        COLLECTOR,
        `${MARKER}。你是执行成员，只完成负责人分配的采集任务并返回证据。`,
        uiTimeoutMs,
        remoteDevice.id,
        'deferred'
      )
      const reviewer = await addAgent(
        control,
        request,
        project.id,
        REVIEWER,
        `${MARKER}。你是执行成员，只完成负责人分配的复核任务并返回证据。`,
        uiTimeoutMs,
        remoteDevice.id,
        'fixed'
      )
      const group = await createCoordinateGroup(control, request, project.id, uiTimeoutMs)
      assert.equal(group.leaderId, leader.id)
      assert.equal(group.collectorId, collector.id)
      assert.equal(group.reviewerId, reviewer.id)
      collectorAgentId = group.collectorId
      reviewerAgentId = group.reviewerId
      const post = body => ({ method: 'POST', body: JSON.stringify(body) })
      const root = '/api/v1/cloud-projects/' + project.id
      const account = { user_name: 'test-peer-' + process.pid, password: crypto.randomUUID() }
      const peer = await request(
        '/api/admin/users',
        post({ ...account, role: 'user', auth_source: 'password' })
      )
      await request(root + '/members', post({ user_id: peer.id, role: 'Developer' }))
      const login = await request('/api/auth/login', post(account))
      const asPeer = (path, options) => requestJson(backendUrl, login.access_token, path, options)
      const actor = await asPeer('/api/users/me')
      assert.equal(actor.id, peer.id)
      assert.notEqual(actor.id, owner.id)
      cmd = command(actor)
      const issue = await asPeer(
        root + '/loop-items',
        post({ title: 'Peer ' + kind, description: 'Check identity', assignee_group_id: group.id })
      )
      await waitForValue(
        async () => Object.keys(results).length,
        n => n === 4,
        'manager, members and resumed manager knowledge calls',
        90000
      )
      assert.deepEqual(results, { leader: true, collector: true, reviewer: true, resumed: true })
      await waitForValue(
        async () => {
          const response = await request(root + '/executions?include_terminal=true')
          const rows = response.items.filter(row => issueExecution(row, issue.id))
          return rows.map(row => ({
            status: row.status,
            type: row.executorType ?? row.executor_type,
          }))
        },
        rows => {
          assert.ok(
            !rows.some(row => ['failed', 'cancelled'].includes(row.status)),
            JSON.stringify(rows)
          )
          return (
            rows.filter(row => row.type === 'project_robot').length === 2 &&
            rows.filter(row => row.type === 'collaboration_group_dispatch').length === 1 &&
            rows.every(terminalExecution)
          )
        },
        'Group and both members must complete',
        modelResponseTimeoutMs
      )
      await waitForValue(
        async () => (await request('/api/v1/loop-items/' + issue.id)).status,
        status => status === 'in_review',
        'Issue must be in review',
        uiTimeoutMs
      )
      console.log('Verified group completion', kind)
      negative = revocations({
        cloud: cloudEnvironment,
        actor,
        project: project.id,
        device: remoteDevice.id,
        asPeer,
        agent: reviewer.id,
        script,
        origin: backendUrl,
      })
      for (const reason of kind === 'remote' ? ['member', 'disabled'] : ['device', 'cancelled'])
        await negative.run(reason)
    },
  }
}
