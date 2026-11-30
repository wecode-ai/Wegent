import assert from 'node:assert/strict'
import { TransportFaultProxy } from './transport-fault-proxy.mjs'

/** Preserve the actual cloud response envelope and authentication used by this scenario. */
export function createCollaborationExpCloudRequest(cloud, timeoutMs) {
  return async (path, body, options = {}) => {
    const response = await fetch(cloud.backendUrl + path, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Authorization: 'Bearer ' + (options.token ?? cloud.authToken),
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    assert.ok(response.ok, path + ': ' + response.status + ' ' + text)
    return text ? JSON.parse(text) : null
  }
}

/** Pause only the first account loads; forward their real replies after native role preparation. */
export async function pauseCollaborationExpAccountReads(cloud) {
  const proxy = new TransportFaultProxy(cloud.backendUrl)
  proxy.rule = entry =>
    entry.method === 'GET' && entry.path === '/api/v1/personal-assistant' ? 'pause-request' : null
  await proxy.start()
  return {
    backendUrl: proxy.url,
    proxy,
    async prepareNative(control, prepareRole) {
      try {
        await prepareRole(control)
      } catch (error) {
        await proxy.stop()
        throw error
      }
    },
    release() {
      proxy.rule = () => null
      for (const request of [...proxy.pausedRequests]) request.release()
    },
    cleanup: () => proxy.stop(),
  }
}

/** Confirm the saved native profile import from the active account setup page. */
export async function migrateCollaborationExpAssistant({
  control,
  request,
  settings,
  readBinding,
  nativeTaskIdentities,
  localIssueIdentities,
}) {
  const tasks = await nativeTaskIdentities()
  const issues = await localIssueIdentities()
  const binding = await readBinding()
  assert.equal(
    binding.status,
    'unbound',
    'The account import must start without an instance binding'
  )
  const confirm = '[data-testid="personal-assistant-account-migrate-confirm"]'
  await control.command('waitFor', confirm, { visible: true })
  assert.equal((await request('/api/v1/personal-assistant')).assistant, null)
  await control.command('clickWhenEnabled', confirm)
  await control.command('waitFor', '[data-testid="personal-assistant-account-setup"]', {
    visible: false,
  })
  const { assistant } = await request('/api/v1/personal-assistant')
  assertCollaborationExpMigratedAccount(assistant, settings)
  assert.deepEqual(await readBinding(), binding, 'Cloud migration must leave the instance unbound')
  assert.deepEqual(
    await nativeTaskIdentities(),
    tasks,
    'Cloud migration must preserve native task identities'
  )
  assert.deepEqual(
    await localIssueIdentities(),
    issues,
    'Cloud migration must preserve local Issue identities'
  )
}

export function assertCollaborationExpMigratedAccount(assistant, settings) {
  assert.ok(assistant, 'The confirmed migration must initialize the real cloud account')
  assert.deepEqual(
    assistant.definitions.map(definition => definition.roleId).sort(),
    ['@primary', ...settings.roles.map(role => role.id)].sort(),
    'Cloud migration must preserve every native role ID'
  )
  for (const role of settings.roles) {
    const definition = assistant.definitions.find(definition => definition.roleId === role.id)
    assert.deepEqual(
      {
        name: definition.team.metadata.displayName,
        prompt: definition.ghost.spec.systemPrompt,
        device: definition.bot.spec.execution_policy,
      },
      {
        name: role.name,
        prompt: role.prompt,
        device: { mode: 'fixed', environment_id: role.executionDeviceId },
      },
      'Cloud migration must preserve the role definition'
    )
  }
  const resourceRef = ({ name, namespace }) => ({ name, namespace })
  const teamRefs = new Set()
  for (const definition of assistant.definitions) {
    const { team, bot, ghost, members } = definition
    const teamRef = resourceRef(team.metadata)
    assert.ok(
      teamRef.name && teamRef.namespace,
      'The imported Team must have a persistent identity'
    )
    teamRefs.add(JSON.stringify(teamRef))
    assert.equal(team.spec.collaborationModel, 'solo', 'Each imported role must have a solo Team')
    assert.equal(team.spec.members.length, 1)
    assert.deepEqual(team.spec.members[0].botRef, resourceRef(bot.metadata))
    assert.deepEqual(members, [{ member: team.spec.members[0], bot, ghost }])
  }
  assert.equal(
    teamRefs.size,
    assistant.definitions.length,
    'Each imported role must have its own Team'
  )

  const primary = assistant.definitions.find(definition => definition.roleId === '@primary')
  assert.deepEqual(assistant.defaultTeamRef, resourceRef(primary.team.metadata))
  assert.equal(primary.ghost.spec.systemPrompt, settings.primary?.prompt ?? '')
  assert.deepEqual(primary.bot.spec.execution_policy, {
    mode: 'fixed',
    environment_id: settings.executionDeviceId,
  })
}
