import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { materializedPlugin, pluginApi, until } from './plugin-regression-fixture.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import { currentRuntimeTaskFromDebugSnapshot } from './workspace-flows.mjs'

export async function openCloudPluginProject(
  control,
  cloud,
  fixture,
  version,
  workspacePath,
  timeoutMs,
  openProject
) {
  const home = dirname(cloud.remoteCodexHome)
  await pluginApi(
    cloud,
    `/plugins/marketplace/${fixture.pluginId}/install?device_id=${CLOUD_DEVICE_ID}`,
    'POST'
  )
  const record = await until(
    () => materializedPlugin(home, fixture.installedId),
    value =>
      value?.version === version && value.runtime?.codex_link && !value.runtime_recovery_error,
    `Cloud executor did not materialize ${fixture.slug} at ${version}`,
    timeoutMs
  )
  const { createCloudProjectFixture } = await import('./cloud-checkpoint-flows.mjs')
  await (openProject ?? createCloudProjectFixture)(control, workspacePath)
  return resolve(home, 'capabilities', record.runtime.codex_link)
}

export async function verifyCloudPluginTask(control, cloud, workspacePath) {
  const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const address = currentRuntimeTaskFromDebugSnapshot(snapshot)
  assert.equal(address?.deviceId, CLOUD_DEVICE_ID)
  assert.ok(address.taskId)
  await cloud.waitForRuntimeTask({ taskId: address.taskId, workspacePath })
}
