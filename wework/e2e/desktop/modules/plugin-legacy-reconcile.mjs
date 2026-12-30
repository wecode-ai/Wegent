import assert from 'node:assert/strict'
import { request } from 'node:http'
import { commandOutputAsync, fetchJson, redisCliBinary } from './shared.mjs'

export async function createReconcileKey(cloud) {
  const credential = await fetchJson(`${cloud.backendUrl}/api/api-keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `legacy-plugin-reconcile-${process.pid}` }),
    signal: AbortSignal.timeout(10_000),
  })
  assert.ok(credential.key?.startsWith('wg-'), 'Expected a personal device key')
  return credential
}

// fetch injects User-Agent, which the old Executor did not send.
async function reconcile(cloud, route, key, json) {
  const url = new URL('/api/plugins/installed/sync-device', cloud.backendUrl)
  url.searchParams.set('device_id', route)
  url.searchParams.set('reconcile', 'true')
  const headers = { Authorization: `Bearer ${key}`, Accept: '*/*' }
  if (json) headers['Content-Type'] = 'application/json'
  const response = await new Promise((resolve, reject) => {
    const options = { headers, method: 'POST', signal: AbortSignal.timeout(10_000) }
    request(url, options, resolve).on('error', reject).end()
  })
  let body = ''
  response.setEncoding('utf8')
  for await (const chunk of response) body += chunk
  assert.equal(response.statusCode, 200, json ? 'JSON reconciliation' : 'Legacy timer')
  const result = JSON.parse(body)
  assert.equal(result.reconciled, true)
  assert.equal(result.sync.success, true)
  return result
}

async function generations(cloud, deviceId) {
  const base = `$.spec.devices.${JSON.stringify(deviceId)}`
  const rows = await cloud.queryDatabase(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.generation')) AS allocated,
            JSON_UNQUOTE(JSON_EXTRACT(json, %s)) AS acknowledged
       FROM kinds WHERE user_id = %s AND namespace = %s AND kind = %s AND name = %s AND is_active = TRUE`,
    [`${base}.complete_generation`, 1, 'plugin-sync', 'PluginSyncState', 'account']
  )
  assert.equal(rows.length, 1)
  return { allocated: Number(rows[0].allocated), acknowledged: Number(rows[0].acknowledged) }
}

export async function verifyLegacyReconcile(cloud, target, credential, evidence) {
  const { deviceRouteId, persistedDeviceId, observation } = target
  const online = JSON.parse(
    await commandOutputAsync(redisCliBinary(), [
      '-p',
      String(cloud.redisPort),
      '--raw',
      'GET',
      `device:online:1:${deviceRouteId}`,
    ])
  )
  assert.equal(online.personal_key_id, Number(credential.id))
  assert.equal(online.runtime_instance_id, target.device.runtime_instance_id)
  const before = await generations(cloud, persistedDeviceId)
  assert.ok(before.allocated >= before.acknowledged && before.acknowledged > 0)
  const start = observation.capabilities.length
  const snapshots = () =>
    observation.capabilities.slice(start).filter(frame => frame.scope === 'plugins')
  const timer = await reconcile(cloud, deviceRouteId, credential.key, false)
  assert.equal(timer.deviceId, persistedDeviceId)
  assert.equal(timer.unchanged, true)
  assert.deepEqual(await generations(cloud, persistedDeviceId), before)
  // A complete dispatch must traverse this socket before HTTP success.
  assert.deepEqual(snapshots(), [], 'Legacy timer sent a redundant snapshot')

  const manual = await reconcile(cloud, deviceRouteId, credential.key, true)
  assert.notEqual(manual.unchanged, true)
  const deliveries = snapshots()
  assert.equal(deliveries.length, 1, 'JSON reconciliation must dispatch a snapshot')
  const [frame] = deliveries
  assert.equal(frame.deviceId, deviceRouteId)
  assert.equal(frame.pluginSync.version, 2)
  assert.equal(frame.pluginSync.complete, true)
  assert.ok(frame.pluginSync.generation > before.allocated)
  const after = await generations(cloud, persistedDeviceId)
  assert.equal(after.acknowledged, frame.pluginSync.generation)
  evidence.push({ case: 'legacy-timer-reuse-and-json-full-sync', before, after })
}
