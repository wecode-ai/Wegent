import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { waitForValue, withTimeout } from './wait.mjs'

const steps = [
  {
    roleId: 'reciprocal-desktop-preparer',
    title: '整理发布清单',
    message: '整理桌面发布清单。',
    result: '桌面发布清单编号 R-713。',
    permission: { permissionMode: 'full-access', commandApproval: 'ai' },
  },
  {
    roleId: 'reciprocal-desktop-reviewer',
    title: '复核发布清单',
    message: '根据已交付清单复核。',
    result: '桌面复核通过 R-713。',
    permission: { permissionMode: 'workspace-write' },
  },
]

function writableDefinitions(account) {
  return account.definitions.map(definition => ({
    roleId: definition.roleId,
    name: definition.team.metadata.displayName ?? '',
    prompt: definition.ghost.spec.systemPrompt,
  }))
}

async function completedNativeResult(rpc, taskId, text, userId, timeoutMs) {
  const { task } = await waitForValue(
    () => rpc('runtime.tasks.get', { taskId }),
    value => value.task?.status === 'done' && Boolean(value.task.runtimeHandle?.lastTurnId),
    `Executor did not persist the completed reciprocal task ${taskId}`,
    timeoutMs
  )
  const { origin, lastTurnId, taskPermissions } = task.runtimeHandle
  assert.equal(task.taskId, taskId)
  assert.equal(origin.userId, userId)
  assert.ok(task.threadId)
  const history = await rpc('runtime.tasks.transcript', { taskId, refresh: true, limit: 20 })
  assert.equal(history.taskId, taskId)
  assert.equal(history.sessionThreadId ?? history.threadId, task.threadId)
  const answers = history.messages.filter(
    row => row.role === 'assistant' && row.status === 'done' && row.content === text
  )
  assert.equal(answers.length, 1, `Task ${taskId} must persist one completed result`)
  assert.equal(answers[0].turnId, lastTurnId)
  assert.ok(history.turns.some(turn => turn.id === lastTurnId))
  return {
    taskId,
    origin,
    threadId: task.threadId,
    turnId: lastTurnId,
    taskPermissions,
    status: task.status,
  }
}

async function assertAppliedSandbox(path, { taskId, threadId, turnId }, profile, reviewer) {
  const lines = (await readFile(path, 'utf8')).split('\n')
  const turn = `Task ${taskId} turn ${turnId}`
  const nativeStart = lines.findIndex(
    line =>
      line.includes('codex native turn boundary received method=turn/started ') &&
      line.includes(` thread_id=${threadId} `) &&
      `${line} `.includes(` turn_id=${turnId} `)
  )
  assert.ok(nativeStart >= 0, `${turn} must start on thread ${threadId}`)
  assert.ok(
    lines.some(
      line =>
        line.includes(`runtime native turn boundary applying local_task_id=${taskId} `) &&
        line.includes(` method=turn/started turn_id=${turnId} `)
    ),
    `${turn} must be bound to its runtime task`
  )

  // The sandbox is logged during thread setup, before the native turn ID is available.
  const preceding = lines.slice(0, nativeStart)
  const previousTurnEnd = preceding.findLastIndex(
    line =>
      line.includes('codex native turn boundary received method=turn/completed ') &&
      line.includes(` thread_id=${threadId} `)
  )
  const policies = preceding
    .slice(previousTurnEnd + 1)
    .filter(
      line =>
        line.includes('codex source sandbox applied ') && line.includes(` thread_id=${threadId} `)
    )
  assert.ok(policies.length, `${turn} must log its applied sandbox policy`)
  for (const applied of policies) {
    assert.ok(
      applied.includes(` task_id=${taskId} `) || applied.includes(' task_id= thread_id='),
      `${turn} sandbox policy must belong to its runtime task`
    )
    assert.ok(applied.includes(String.raw`\"id\":\"${profile}\"`), `${turn} must use ${profile}`)
    assert.ok(
      applied.includes(String.raw`reviewer="\"${reviewer}\""`),
      `${turn} must use reviewer ${reviewer}`
    )
  }
}

function nativeProbe(body, call, command) {
  if (!requestContainsToolOutput(body, call)) {
    return { events: shellCommandResponse(body, call, command) }
  }
  for (let pending = call, index = 1; ; index += 1) {
    const output = toolOutputText(body, pending)
    const session = output.match(/^Process running with session ID (\d+)/m)
    const cell = output.match(/^Script running with cell ID (\S+)/)
    if (!session && !cell) {
      assert.match(output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
      return { output }
    }
    pending = `${call}-poll-${index}`
    if (!requestContainsToolOutput(body, pending)) {
      return {
        events: cell
          ? selectedToolCall(
              pending,
              selectTool(body, 'wait', { cell_id: cell[1], yield_time_ms: 1000 })
            )
          : shellCommandPollResponse(body, pending, Number(session[1])),
      }
    }
  }
}

export function createReciprocalDelegation(workerResult, parentResult, root = null) {
  const branchesSpec = root
    ? steps.map(step => ({
        ...step,
        roleId: step.roleId.replace('desktop', 'cloud'),
        title: `云端${step.title}`,
        message: `云端${step.message}`,
        result: step.result.replace('桌面', '云端'),
      }))
    : steps
  const fixtureRoles = [...branchesSpec, ...(root ? [root.owner, root.worker] : [])]
  const isFixtureRole = roleId => fixtureRoles.some(role => role.roleId === roleId)
  const callPrefix = root ? 'reciprocal-remote' : 'reciprocal'
  let ownerDevice
  let workerDevice
  let workerTaskId
  let ownerDeliveries = 0
  const dispatched = Promise.withResolvers()
  const branchReceipts = branchesSpec.map(() => Promise.withResolvers())
  const ownerReceipt = Promise.withResolvers()
  const branches = []
  const modelOrder = []
  const returned = []
  const release = Promise.withResolvers()
  let prerequisite
  let workspaceWriteVerified = false
  const readDirectories = []
  const workerGrant = { permissionMode: 'full-access', commandApproval: 'ai' }

  async function prepareRoles(device, other, userId, specs) {
    if (specs.length === 0) return
    const catalog = await device.rpc('runtime.runner.catalog', {})
    const model = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
    assert.ok(model, 'The specialists need the native Codex model')
    const roles = specs.map(({ roleId, title }) => ({
      ...standInRoleFixture(device.identity.deviceId, roleId),
      enabled: true,
      name: title,
      model,
    }))
    const settings = await device.rpc('runtime.stand_in.personal.get', { userId })
    await device.rpc('runtime.stand_in.personal.save', {
      userId,
      settings: { ...settings, roles: [...settings.roles, ...roles] },
    })
    let otherSettings = await other.rpc('runtime.stand_in.personal.get', { userId })
    for (const role of roles) {
      otherSettings = await other.rpc('runtime.stand_in.personal.save', {
        userId,
        delegationRoute: {
          roleId: role.id,
          version: otherSettings.version,
          route: { ...role, executionDeviceId: device.identity.backendDeviceId },
        },
      })
    }
  }

  const dispatch = (body, { roleId, title, message }, id, dependsOn) =>
    mcpToolRequestEvents(body, {
      toolName: 'delegate_role_task',
      directToolName: 'mcp__wework_stand_in__delegate_role_task',
      argumentsValue: { roleId, title, message, requestId: id, ...(dependsOn && { dependsOn }) },
      toolCallId: id,
      searchCallId: id + '-search',
    }).events

  return {
    isInitialRequest: body =>
      !(body.input ?? []).some(item => item.call_id?.startsWith(`${callPrefix}-`)),
    async waitForBranchResults(timeoutMs) {
      for (const [index, branch] of branchesSpec.entries()) {
        await withTimeout(
          branchReceipts[index].promise,
          timeoutMs,
          `The worker did not receive the real outcome of ${branch.title}`
        )
      }
    },
    waitForDispatch: timeoutMs =>
      withTimeout(
        dispatched.promise,
        timeoutMs,
        'The worker did not dispatch the dependent branch'
      ),
    waitForOwnerResult: timeoutMs =>
      withTimeout(
        ownerReceipt.promise,
        timeoutMs,
        'The cloud owner did not receive the final result from the local worker'
      ),
    startOwner: userId =>
      ownerDevice.rpc('runtime.stand_in.conversation', {
        userId,
        roleId: root.owner.roleId,
        message: root.message,
      }),
    release: () => release.resolve(),

    async prepare({ local, cloud, account, userId }) {
      const localId = await local('runtime.stand_in.device_identity', {})
      const cloudId = await cloud('runtime.stand_in.device_identity', {})
      assert.ok(localId.backendDeviceId)
      assert.ok(cloudId.backendDeviceId)
      assert.notEqual(localId.deviceId, cloudId.deviceId)
      const localDevice = { rpc: local, identity: localId, name: 'local' }
      const cloudDevice = { rpc: cloud, identity: cloudId, name: 'cloud' }
      ownerDevice = root ? cloudDevice : localDevice
      workerDevice = root ? localDevice : cloudDevice
      const { assistant } = await account()
      assert.ok(assistant, 'The fixture must use its migrated personal assistant account')
      const definitions = writableDefinitions(assistant)
      assert.ok(definitions.every(item => !isFixtureRole(item.roleId)))
      await account({
        revision: assistant.revision,
        desired: {
          definitions: [
            ...definitions,
            ...fixtureRoles.map(({ roleId, title, permission }) => ({
              roleId,
              name: title,
              prompt: '',
              executionDeviceId: (roleId === root?.worker.roleId ? workerDevice : ownerDevice)
                .identity.backendDeviceId,
              taskPermissions: roleId === root?.worker.roleId ? workerGrant : permission,
            })),
          ],
        },
      })
      await prepareRoles(ownerDevice, workerDevice, userId, [
        ...branchesSpec,
        ...(root ? [root.owner] : []),
      ])
      if (root) await prepareRoles(workerDevice, ownerDevice, userId, [root.worker])
    },

    async cleanup({ local, cloud, account, userId }) {
      release.resolve()
      await Promise.all([
        ...[local, cloud].map(async rpc => {
          let settings = await rpc('runtime.stand_in.personal.get', { userId })
          const roles = settings.roles.filter(role => !isFixtureRole(role.id))
          if (roles.length !== settings.roles.length) {
            settings = await rpc('runtime.stand_in.personal.save', {
              userId,
              settings: { ...settings, roles },
            })
          }
          const routes = (settings.delegationRoutes ?? []).filter(role => isFixtureRole(role.id))
          for (const role of routes) {
            settings = await rpc('runtime.stand_in.personal.save', {
              userId,
              delegationRoute: { roleId: role.id, version: settings.version, route: null },
            })
          }
        }),
        (async () => {
          const { assistant } = await account()
          if (!assistant) return
          const definitions = writableDefinitions(assistant)
          const retained = definitions.filter(definition => !isFixtureRole(definition.roleId))
          if (retained.length !== definitions.length) {
            await account({ revision: assistant.revision, desired: { definitions: retained } })
          }
        })(),
      ])
    },

    delegate(body) {
      const probe = nativeProbe(
        body,
        `${callPrefix}-workspace-write`,
        `node -e "const fs=require('node:fs');const path=require('node:path');const dir=fs.mkdtempSync(path.join(process.cwd(),'reciprocal-'));try{const file=path.join(dir,'probe');fs.writeFileSync(file,'RECIPROCAL_CLOUD_WRITE');console.log(fs.readFileSync(file,'utf8'))}finally{fs.rmSync(dir,{recursive:true})}"`
      )
      if (probe.events) return probe.events
      assert.match(probe.output, /RECIPROCAL_CLOUD_WRITE/)
      workspaceWriteVerified = true
      for (const [index, { roleId, title, message }] of branchesSpec.entries()) {
        const id = `${callPrefix}-${index}`
        if (!requestContainsToolOutput(body, id)) {
          return dispatch(body, { roleId, title, message }, id, index === 1 ? [branches[0]] : null)
        }
        const receipt = JSON.parse(readMcpToolOutput(body, id))
        assert.equal(receipt.accepted, true)
        assert.equal(receipt.deviceId, ownerDevice.identity.backendDeviceId)
        assert.ok(receipt.taskId)
        if (index === 1) {
          assert.equal(receipt.status, 'waiting_for_dependencies')
          assert.notEqual(receipt.taskId, branches[0])
        }
        branches[index] = receipt.taskId
      }
      release.resolve()
      dispatched.resolve()
      return [
        assistantMessage(root ? '已向云端派发清单整理与复核。' : '已向本机派发清单整理与复核。'),
      ]
    },

    async handleModel(body, latest) {
      if (root && latest.includes(root.message)) {
        const id = `${callPrefix}-worker`
        if (!requestContainsToolOutput(body, id)) return dispatch(body, root.worker, id)
        const receipt = JSON.parse(readMcpToolOutput(body, id))
        assert.equal(receipt.accepted, true)
        assert.equal(receipt.deviceId, workerDevice.identity.backendDeviceId)
        assert.ok(receipt.taskId)
        workerTaskId = receipt.taskId
        return [assistantMessage('已派发跨设备核验。')]
      }
      if (root && latest.includes(root.worker.message)) return this.delegate(body)
      if (latest.includes('A specialist task on another device has finished.')) {
        if (root && latest.includes(root.worker.title)) {
          assert.ok(latest.includes(workerTaskId))
          assert.ok(latest.includes(workerResult))
          ownerDeliveries++
          ownerReceipt.resolve()
          return [assistantMessage(parentResult)]
        }
        const index = branchesSpec.findIndex(step => latest.includes(step.title))
        if (index === -1) return
        assert.ok(latest.includes(branches[index]), 'Result must identify its exact branch')
        assert.ok(
          latest.includes(branchesSpec[index].result),
          'The intermediate task must receive real output'
        )
        returned.push(branches[index])
        branchReceipts[index].resolve()
        return [
          assistantMessage(
            returned.length === branchesSpec.length ? workerResult : branchesSpec[index].result
          ),
        ]
      }
      const index = branchesSpec.findIndex(step => latest.includes(step.message))
      if (index === -1) return
      await release.promise
      const probe = nativeProbe(body, `${callPrefix}-branch-read-${index}`, 'pwd')
      if (probe.events) return probe.events
      const cwd = probe.output
        .split('\n')
        .map(line => line.trim())
        .find(line => line.startsWith('/'))
      assert.ok(cwd, 'The native sandbox must allow reading its working directory')
      readDirectories[index] = cwd
      modelOrder.push(branches[index])
      if (index === 1) {
        assert.ok(latest.includes('Results of the declared prerequisites.'))
        assert.ok(latest.includes(branches[0]))
        assert.ok(latest.includes(branchesSpec[0].result))
        prerequisite = branches[0]
      }
      return [assistantMessage(branchesSpec[index].result)]
    },

    async verify({
      accountGrant,
      parent,
      intermediate = workerTaskId,
      workerRoleId = root?.worker.roleId,
      userId,
      localLogPath,
      remoteLogPath,
      timeoutMs,
    }) {
      if (root) assert.equal(ownerDeliveries, 1)
      assert.equal(
        workspaceWriteVerified,
        true,
        'The directly authorized role must perform real work'
      )
      assert.deepEqual(modelOrder, branches, 'Both dependent branches must run once in order')
      assert.deepEqual([...returned].sort(), [...branches].sort(), 'Each result must return once')
      assert.equal(prerequisite, branches[0], 'Dependent branch must consume the first result')
      const owner = await completedNativeResult(
        ownerDevice.rpc,
        parent,
        parentResult,
        userId,
        timeoutMs
      )
      assert.equal(owner.origin.deviceId, ownerDevice.identity.deviceId)
      assert.equal(owner.origin.standInId, root?.owner.roleId ?? '@primary')
      assert.equal(owner.origin.type, 'stand_in_identity')

      const worker = await completedNativeResult(
        workerDevice.rpc,
        intermediate,
        workerResult,
        userId,
        timeoutMs
      )
      assert.equal(worker.origin.deviceId, workerDevice.identity.deviceId)
      assert.equal(worker.origin.sourceDeviceId, ownerDevice.identity.deviceId)
      assert.equal(worker.origin.standInId, workerRoleId)
      assert.equal(worker.origin.sourceTaskId, parent)
      const directGrant = await accountGrant(workerRoleId)
      assert.equal(directGrant.roleId, workerRoleId)
      assert.ok(directGrant.taskPermissions, 'The owner must have saved a direct specialist grant')
      assert.deepEqual(worker.taskPermissions, directGrant.taskPermissions)
      assert.equal(worker.taskPermissions.permissionMode, 'full-access')
      if (root) assert.deepEqual(worker.taskPermissions, workerGrant)
      const workerReviewer =
        worker.taskPermissions.commandApproval === 'ai' ? 'auto_review' : 'user'
      const logs = { local: localLogPath, cloud: remoteLogPath }
      await assertAppliedSandbox(
        logs[workerDevice.name],
        worker,
        ':danger-full-access',
        workerReviewer
      )

      const dependentBranches = []
      for (const [index, taskId] of branches.entries()) {
        const { roleId, result, permission } = branchesSpec[index]
        const { origin, threadId, turnId, taskPermissions, status } = await completedNativeResult(
          ownerDevice.rpc,
          taskId,
          result,
          userId,
          timeoutMs
        )
        assert.deepEqual(await accountGrant(roleId), { roleId, taskPermissions: permission })
        assert.equal(origin.standInId, roleId)
        assert.equal(origin.deviceId, ownerDevice.identity.deviceId)
        assert.equal(origin.sourceDeviceId, workerDevice.identity.deviceId)
        assert.equal(origin.sourceTaskId, intermediate)
        assert.deepEqual(origin.roleDelegation.ancestors, [parent, intermediate])
        assert.equal(origin.roleDelegation.root, worker.origin.roleDelegation.root)
        assert.equal(origin.askBeforeAct, true)
        assert.equal(taskPermissions, undefined, 'Nested requests must not inherit account grants')
        await assertAppliedSandbox(
          logs[ownerDevice.name],
          { taskId, threadId, turnId },
          'wework-source-read',
          'user'
        )
        dependentBranches.push({
          taskId,
          turnId,
          threadId,
          status,
          userId,
          roleId,
          deviceId: origin.deviceId,
          accountGrant: permission,
          appliedProfile: 'wework-source-read',
          permittedReadDirectory: readDirectories[index],
        })
      }
      return {
        parent: {
          taskId: parent,
          threadId: owner.threadId,
          turnId: owner.turnId,
          status: owner.status,
          userId,
          deviceId: owner.origin.deviceId,
        },
        worker: {
          taskId: intermediate,
          threadId: worker.threadId,
          turnId: worker.turnId,
          status: worker.status,
          userId,
          deviceId: worker.origin.deviceId,
          roleId: workerRoleId,
          permissions: worker.taskPermissions,
          appliedProfile: ':danger-full-access',
          reviewer: workerReviewer,
          workspaceWriteVerified,
        },
        dependentBranches,
        prerequisite,
        returned,
      }
    },
  }
}
