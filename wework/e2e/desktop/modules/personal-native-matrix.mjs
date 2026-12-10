import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { findRolloutPath } from './running-history-fixtures.mjs'
import {
  checkPersonalBotTurn,
  installPersonalBotCapability,
  startPersonalBotProbe,
} from './personal-bot-capabilities.mjs'
import { isCollaborationSubagentRequest } from './subagent-request.mjs'
import {
  approvePersonalClaude,
  handleNegativeProbe,
  verifyNegativeProbes,
} from './personal-claude-approvals.mjs'
import { createPersonalTeamCloudAdoption } from './personal-team-cloud-adoption.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { finishStandInOnboarding } from './stand-in-instance-flows.mjs'
import { ensureExperimentalFeaturesEnabled } from './preferences-automation-flows.mjs'
import {
  isReplyPredictionRequest,
  selectTool,
  selectedToolCall,
  createSse,
  responseCreated,
  responseCompleted,
} from './response-protocol.mjs'

const sharedSkill = {
  name: 'personal-native-global-skill-probe',
  marker: 'Standalone Skill provided by the Wework device',
  token: 'synthetic-mcp-secret-0',
}

export function personalNativeMatrix({
  captureScreenshot,
  codexHome,
  homePath,
  resultDir,
  uiTimeoutMs,
  writeText,
  writeToolCall,
}) {
  let cell
  function handleModel(body, response, headers) {
    if (!cell || isReplyPredictionRequest(body)) return false
    const input = JSON.stringify(body.input ?? [])
    const instructions = JSON.stringify(body.instructions ?? '')
    const request = JSON.stringify(body)
    if (!request.includes(cell.id)) return false
    cell.modelCalls++
    assert.ok(!cell.denied, 'Unequal native Coordinate grants reached the model')
    if (cell.runtime === 'codex') {
      assert.equal(
        input.includes(sharedSkill.name),
        cell.usesDeviceCapabilities,
        'Global Skill visibility must follow the Bot capability mode'
      )
    }
    const child =
      cell.mode === 'coordinate' &&
      (cell.runtime === 'codex'
        ? isCollaborationSubagentRequest(headers)
        : input.includes(cell.assignment) && !input.includes(cell.prompt))
    const reviewer =
      child ||
      (cell.mode === 'pipeline' && request.includes(cell.second) && input.includes(cell.handoff))
    assert.ok(request.includes(reviewer ? cell.second : cell.first), 'Unexpected Bot instructions')
    if (handleNegativeProbe(cell, body, response, writeText, writeToolCall)) return true
    if (checkPersonalBotTurn({ cell, reviewer, body, headers, response, writeToolCall }))
      return true
    if (reviewer) {
      cell.reviewed = true
      writeText(response, cell.id + '-second', child ? cell.handoff : cell.result)
    } else if (cell.mode === 'coordinate' && !input.includes(cell.handoff)) {
      const spawn = !cell.spawned
      cell.spawned = true
      if (cell.runtime === 'claude_code') {
        if (!spawn) {
          const launch = body.input.find(
            item => item.type === 'function_call_output' && item.call_id === cell.id + '-delegate'
          )
          const agentId = launch?.output.match(
            /Async agent launched successfully[\s\S]*?agentId:\s*([\w-]+)/
          )?.[1]
          assert.ok(agentId, 'Expected the native Claude background agent launch receipt')
          cell.backgroundAgentId = agentId
          writeText(response, cell.id + '-waiting', 'Waiting for the reviewer.')
          return true
        }
        const name = body.tools.find(tool => ['Agent', 'Task'].includes(tool.name))?.name
        assert.ok(name, 'Claude must advertise the native delegation tool')
        writeToolCall(response, cell.id, cell.id + '-delegate', name, {
          description: 'Review delivery',
          subagent_type: cell.boundBots[1].name + '-' + cell.boundBots[1].id,
          prompt: cell.assignment,
        })
      } else {
        const tool = spawn
          ? selectTool(body, 'spawn_agent', {
              task_name: 'review',
              agent_type: cell.boundBots[1].name + '-' + cell.boundBots[1].id,
              fork_turns: 'none',
              message: cell.assignment,
            })
          : selectTool(body, 'wait_agent', { timeout_ms: 30000 })
        const id = cell.id + '-' + ++cell.calls
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          createSse([responseCreated(id), ...selectedToolCall(id, tool), responseCompleted(id)])
        )
      }
    } else {
      assert.ok(
        instructions.includes(cell.first) || input.includes(cell.first),
        'The saved lead Bot must run'
      )
      if (cell.backgroundAgentId) {
        const completed = body.input.some(
          item =>
            item.role === 'user' &&
            item.content?.some(part =>
              [
                ...(part.text ?? '').matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g),
              ].some(
                ([notice]) =>
                  notice.includes('<task-id>' + cell.backgroundAgentId + '</task-id>') &&
                  notice.includes('<status>completed</status>') &&
                  notice.includes(cell.handoff)
              )
            )
        )
        assert.ok(completed, 'Expected a completed notification from the delegated Claude agent')
      }
      writeText(response, cell.id + '-lead', cell.mode === 'pipeline' ? cell.handoff : cell.result)
    }
    return true
  }

  async function verify(control, cloud) {
    const user = await fetch(cloud.backendUrl + '/api/users/me', {
      headers: { Authorization: 'Bearer ' + cloud.authToken },
    })
    assert.ok(user.ok)
    const userId = (await user.json()).id
    const probe = await startPersonalBotProbe(resultDir)
    const skillDirectory = join(codexHome, 'skills', sharedSkill.name)
    const setDeviceMcp = value =>
      requestExecutor(
        control,
        'runtime.codex.app_server.request',
        {
          method: 'config/value/write',
          params: { keyPath: 'mcp_servers.personalprobe', value, mergeStrategy: 'replace' },
        },
        uiTimeoutMs
      )
    try {
      await mkdir(skillDirectory, { recursive: true })
      await writeFile(
        join(skillDirectory, 'SKILL.md'),
        `---\nname: ${sharedSkill.name}\ndescription: E2E fixture for the shared Codex Skill root.\n---\n${sharedSkill.marker}\n`
      )
      await setDeviceMcp({
        url: probe.config.url,
        http_headers: { 'X-Test-Token': sharedSkill.token },
      })
      const capabilities = await Promise.all(
        [1, 2].map(slot => installPersonalBotCapability(cloud, resultDir, slot, probe))
      )
      await verifyMatrix(control, cloud, userId, capabilities, probe)
    } finally {
      await Promise.all([
        setDeviceMcp(null),
        probe.close(),
        rm(skillDirectory, { recursive: true, force: true }),
      ])
    }
  }

  async function verifyMatrix(control, cloud, userId, capabilities, probe) {
    const evidence = []
    const cells = []
    const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
    const catalog = await rpc('runtime.runner.catalog', {})
    const models = await fetch(
      cloud.backendUrl +
        '/api/models/unified?scope=all&include_config=false&model_category_type=llm&client_origin=wework',
      { headers: { Authorization: 'Bearer ' + cloud.authToken } }
    )
    assert.ok(models.ok, 'The signed-in user must be able to list cloud models')
    const candidates = (await models.json()).data.filter(
      row => row.type === 'public' && row.name === 'desktop-e2e-cloud-responses'
    )
    assert.equal(candidates.length, 1, 'Expected one seeded public Responses model')
    const [model] = candidates
    assert.ok(model.namespace && model.resourceUserId != null && model.isActive !== false)
    const adoption = await createPersonalTeamCloudAdoption(cloud, userId, model)
    const profile = await rpc('runtime.stand_in.personal.get', { userId })
    const deviceId = profile.executionDeviceId
    const binding = await rpc('runtime.stand_in.binding', { operation: 'get' })
    await rpc('runtime.stand_in.binding', {
      operation: 'bind',
      version: binding.version,
      target: { userId, deviceId, backendUrl: cloud.backendUrl },
    })
    await rpc('runtime.stand_in.personal.lifecycle', { userId, operation: 'start' })
    await ensureExperimentalFeaturesEnabled(control)
    for (const [runtime, shell] of [
      ['codex', 'Codex'],
      ['claude_code', 'ClaudeCode'],
    ]) {
      assert.ok(catalog.runtimes.includes(runtime), 'Missing installed harness: ' + runtime)
      const unequal = runtime === 'codex' ? 'coordinate-shared' : 'coordinate-denied'
      for (const variant of ['solo', 'pipeline', 'coordinate', unequal]) {
        const denied = variant === 'coordinate-denied'
        const shared = variant === 'coordinate-shared'
        const mode = variant === unequal ? 'coordinate' : variant
        const usesDeviceCapabilities = runtime === 'codex' && mode === 'solo'
        const id = 'personal-' + runtime.replace('_', '-') + '-' + variant
        const definition = {
          id,
          runtime,
          mode,
          first: id + ' lead instructions',
          second: id + ' reviewer instructions',
          prompt: id + ' prepare release',
          assignment: id + ' delegated review',
          handoff: id + ' verified evidence',
          result: id + ' complete',
          calls: 0,
          modelCalls: 0,
          capabilities: usesDeviceCapabilities ? [sharedSkill, capabilities[1]] : capabilities,
          usesDeviceCapabilities,
          denied,
          shared,
          probe,
          observed: {},
        }
        const settings = await rpc('runtime.stand_in.personal.get', { userId })
        const role = {
          ...standInRoleFixture(settings.executionDeviceId, id),
          name: id,
          migrationSource: JSON.stringify(['source-device', userId, id]),
        }
        const bots = [
          {
            id: 1,
            name: 'leader',
            role: 'leader',
            system_prompt: definition.first,
            shell_type: shell,
            requireConfirmation: false,
            contextPassing: 'previous_bot',
          },
        ]
        if (mode !== 'solo')
          bots.push({
            id: 2,
            name: 'reviewer',
            role: 'worker',
            shell_type: shell,
            system_prompt: definition.second,
            description: 'Check the delivery',
          })
        const source =
          runtime === 'codex' && !shared && mode !== 'solo'
            ? await adoption.createSource(id, mode, bots)
            : { name: id, bot: bots, collaboration_model: mode }
        const team = {
          ...source,
          model_policy: {
            mode: 'fixed',
            model: {
              runtime,
              provider: model.provider || 'openai-responses',
              model_id: model.modelId || model.name,
              source: 'cloud',
              cloud_model: {
                type: model.type,
                name: model.name,
                namespace: model.namespace,
                resource_user_id: model.resourceUserId,
              },
            },
          },
        }
        const saved = await rpc('runtime.stand_in.personal.save', {
          userId,
          transferRoleId: id,
          settings: { ...settings, roles: [...settings.roles, role] },
          portableTeam: team,
        })
        const teamRef = saved.roles.find(row => row.id === id)?.teamRef
        assert.ok(teamRef)
        const { portableTeam } = await rpc('runtime.stand_in.personal.get', {
          userId,
          exportTeamRoleId: id,
        })
        const boundBots = portableTeam.bot.map(({ id, name, role }) => ({ id, name, role }))
        assert.deepEqual(
          boundBots,
          team.bot.map(({ id, name, role }) => ({ id, name, role }))
        )
        const provisioned = usesDeviceCapabilities
          ? saved
          : await rpc('runtime.stand_in.personal.save', {
              userId,
              settings: saved,
              ownedTeam: {
                roleId: id,
                botGrants: team.bot.map((bot, index) => ({
                  id: bot.id,
                  ...capabilities[mode === 'pipeline' || variant === unequal ? index : 0].grants,
                  ...(shared &&
                    index === 1 && {
                      mcp_servers: {
                        personalprobe_review: capabilities[1].grants.mcp_servers.personalprobe,
                      },
                    }),
                })),
              },
            })
        assert.equal(provisioned.roles.find(row => row.id === id)?.teamRef, teamRef)
        cells.push({ ...definition, teamRef, boundBots })
      }
    }
    const adopted = await adoption.adopt(cells, async team => {
      const settings = await rpc('runtime.stand_in.personal.get', { userId })
      const others = (settings.teams ?? []).filter(row => row.id !== team.id)
      await rpc('runtime.stand_in.personal.save', {
        userId,
        settings: { ...settings, teams: [...others, team] },
      })
    })
    await control.command('navigate', 'body', {
      value: '/stand-in?view=messages',
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="personal-assistant-account-migrate-confirm"]'
    )
    await control.command('waitFor', '[data-testid="stand-in-overview"]')
    await finishStandInOnboarding(control)
    for (const configured of cells) {
      cell = configured
      const { id, runtime, mode, teamRef } = configured
      const role = `[data-testid="stand-in-overview-role-${id}"]`
      await control.command('clickWhenEnabled', role)
      const chat =
        '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-conversation"]'
      const input = `${chat} [data-testid="chat-message-input"]`
      await control.command('waitFor', `${role}[aria-current="page"]`, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', input, { timeoutMs: uiTimeoutMs })
      await control.command('fill', input, { value: cell.prompt })
      await captureScreenshot(control, id + '-entry.png', chat)
      const initialReceipts = probe.receipts.length
      await control.command('clickWhenEnabled', chat + ' [data-testid="send-message-button"]')
      const taskId = `stand-in-chat-${userId}-role-${id}`
      if (cell.denied) {
        const reason = 'native subagents cannot isolate distinct Bot tool grants'
        await control.command(
          'clickWhenEnabled',
          chat + ' [data-testid="assistant-error-details-toggle"]',
          {
            timeoutMs: 30000,
          }
        )
        await control.command('waitFor', chat + ' [data-testid="assistant-error-details"]', {
          text: reason,
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, id + '-denied.png', chat)
        assert.equal(cell.modelCalls, 0)
        assert.equal(probe.receipts.length, initialReceipts)
        const { task } = await rpc('runtime.tasks.get', { taskId })
        assert.equal(task.taskId, taskId)
        evidence.push({
          taskId: task.taskId,
          boundBots: cell.boundBots,
          teamRef,
          runtime,
          mode,
          reason,
          outcome: 'denied',
          mcpCalls: 0,
          modelCalls: cell.modelCalls,
        })
        await writeFile(
          join(resultDir, 'personal-native-execution.json'),
          JSON.stringify(evidence, null, 2)
        )
        cell = null
        continue
      }
      const approvalContext = {
        control,
        chat,
        cell,
        deviceId,
        taskId,
        captureScreenshot,
        handled: new Set(),
      }
      const approvals =
        runtime === 'claude_code' ? await approvePersonalClaude(approvalContext) : undefined
      await control.command('waitFor', chat + ' [data-testid="message-assistant"]', {
        text: cell.result,
        timeoutMs: 60000,
      })
      if (mode !== 'solo') assert.ok(cell.reviewed, 'The worker Bot must execute before delivery')
      await captureScreenshot(control, id + '-delivery.png', chat)
      const { task } = await rpc('runtime.tasks.get', { taskId })
      assert.equal(task.taskId, taskId)
      assert.equal(task.runtime, runtime)
      assert.deepEqual(
        Object.keys(cell.observed).sort(),
        cell.boundBots.map(bot => String(bot.id)).sort()
      )
      const observed = Object.values(cell.observed)
      if (runtime === 'codex' && (mode === 'pipeline' || cell.usesDeviceCapabilities)) {
        const threads = new Set(observed.map(bot => bot.threadId))
        assert.equal(threads.size, cell.boundBots.length)
        assert.ok(threads.has(task.threadId), 'The task must retain its final native thread')
        for (const bot of observed) {
          assert.ok(bot.threadId, 'The model request must identify the Bot thread')
          if (mode === 'pipeline') {
            const botHome = join(
              homePath,
              '.wegent',
              'workbench',
              'personal-teams',
              String(userId),
              teamRef,
              'bots',
              String(bot.botId)
            )
            assert.ok(
              await findRolloutPath(join(botHome, 'sessions'), bot.threadId),
              `Bot ${bot.botId} must persist its rollout in its dedicated Home`
            )
          }
          assert.equal(
            Boolean(await findRolloutPath(join(codexHome, 'sessions'), bot.threadId)),
            cell.usesDeviceCapabilities,
            `Bot ${bot.botId} must persist its thread in the Home for its capability mode`
          )
        }
      }
      assert.deepEqual(
        observed.map(row => row.receipt).sort(),
        probe.receipts
          .slice(initialReceipts)
          .map(row => row.receipt)
          .sort()
      )
      const run = {
        boundBots: cell.boundBots,
        botCapabilities: Object.values(cell.observed),
        approvals,
        negativeProbes:
          runtime === 'claude_code' && mode === 'solo'
            ? await verifyNegativeProbes(approvalContext)
            : undefined,
        taskId: task.taskId,
        teamRef,
        mode,
        usesDeviceCapabilities: cell.usesDeviceCapabilities,
        runtime: task.runtime,
        result: cell.result,
      }
      if (cell.usesDeviceCapabilities) {
        await until(
          () => rpc('runtime.tasks.get', { taskId }),
          value => value.task?.status === 'done' && value.task.running === false,
          'The device-capability turn did not settle before granting explicit capabilities'
        )
        const settings = await rpc('runtime.stand_in.personal.get', { userId })
        await rpc('runtime.stand_in.personal.save', {
          userId,
          settings,
          ownedTeam: {
            roleId: id,
            botGrants: [{ id: cell.boundBots[0].id, ...capabilities[0].grants }],
          },
        })
        const transitionId = id + '-after-grant'
        cell = {
          ...cell,
          id: transitionId,
          capabilities,
          usesDeviceCapabilities: false,
          observed: {},
          result: transitionId + ' complete',
        }
        await control.command('fill', input, { value: transitionId + ' verify new grants' })
        await control.command('clickWhenEnabled', chat + ' [data-testid="send-message-button"]')
        await control.command('waitFor', chat + ' [data-testid="message-assistant"]', {
          text: cell.result,
          timeoutMs: 60000,
        })
        const { task: continued } = await rpc('runtime.tasks.get', { taskId })
        const [bot] = Object.values(cell.observed)
        assert.ok(bot?.threadId, 'The explicitly granted Bot must execute')
        assert.equal(continued.threadId, bot.threadId)
        assert.notEqual(
          continued.threadId,
          task.threadId,
          'The Home change must start a new thread'
        )
        const sessions = join(
          homePath,
          '.wegent',
          'workbench',
          'personal-teams',
          String(userId),
          teamRef,
          'sessions'
        )
        assert.ok(
          await findRolloutPath(sessions, bot.threadId),
          'Expected the new dedicated rollout'
        )
        run.threadAfterGrant = bot.threadId
        const transcript = await rpc('runtime.tasks.transcript', {
          taskId,
          includeFullContent: true,
        })
        assert.ok(
          transcript.messages.some(
            message =>
              message.sessionThreadId === task.threadId &&
              JSON.stringify(message).includes(run.result)
          ),
          'The archived device thread must retain its readable transcript after the Home changes'
        )
        const search = await rpc('runtime.tasks.transcript.search', {
          taskId,
          query: run.result,
        })
        assert.ok(search.matches.length > 0, 'The archived device thread must remain searchable')
      }
      evidence.push(run)
      await writeFile(
        join(resultDir, 'personal-native-execution.json'),
        JSON.stringify(evidence, null, 2)
      )
      cell = null
    }
    const deliveries = Object.keys(adopted.sources).map(id => {
      const cell = cells.find(cell => cell.id === id)
      const run = evidence.find(run => run.teamRef === cell.teamRef)
      assert.equal(run.result, cell.result)
      assert.deepEqual(
        run.botCapabilities.map(row => row.botId),
        adopted.sources[id].definition.bot.map(bot => bot.id)
      )
      return {
        roleId: id,
        taskId: run.taskId,
        teamRef: run.teamRef,
        result: run.result,
        botReceipts: run.botCapabilities.map(({ botId, receipt }) => ({ botId, receipt })),
      }
    })
    assert.equal(
      new Set(deliveries.flatMap(row => row.botReceipts.map(bot => bot.receipt))).size,
      4
    )
    await writeFile(
      join(resultDir, 'personal-team-cloud-adoption.json'),
      JSON.stringify({ ...adopted, deliveries }, null, 2)
    )
  }
  return { handleModel, verify }
}
