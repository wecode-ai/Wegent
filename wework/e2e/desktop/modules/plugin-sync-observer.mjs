import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { requestIdHash } from './plugin-reconcile-runtime-observer.mjs'
import { until } from './plugin-regression-fixture.mjs'

// A complete snapshot can begin before baseline capture and finish afterwards.
// Tie ordering changes to the exact observed generation, never a polling timestamp.
export function observedRetainedPluginSync(observation, current, baseline, deviceId) {
  const generation = current?.plugin_sync_generation
  if (
    !Number.isSafeInteger(generation) ||
    !Number.isSafeInteger(baseline?.plugin_sync_generation) ||
    generation <= baseline.plugin_sync_generation
  )
    return null
  const installedId = String(baseline.installed_plugin_id)
  const request = observation.capabilities.find(
    value =>
      value.deviceId === deviceId &&
      (value.scope === 'plugins' || (value.scope === 'all' && value.mode === 'replace')) &&
      value.pluginSync?.version === 2 &&
      value.pluginSync.complete === true &&
      value.pluginSync.generation === generation &&
      value.pluginIds.includes(installedId) &&
      !(value.removedIds ?? []).includes(installedId)
  )
  if (!request) return null
  const acknowledgement = observation.acknowledgements.find(
    value =>
      value.at >= request.at &&
      value.id === request.id &&
      value.namespace === request.namespace &&
      value.success === true &&
      value.scope === request.scope &&
      value.pluginIds.includes(installedId) &&
      isDeepStrictEqual(value.pluginSync, request.pluginSync)
  )
  return { request, acknowledgement }
}

export function assertRetainedPluginUnchanged(current, baseline, observation, deviceId) {
  const sync = observedRetainedPluginSync(observation, current, baseline, deviceId)
  assert.deepEqual(
    sync?.acknowledgement
      ? { ...current, plugin_sync_generation: baseline.plugin_sync_generation }
      : current,
    baseline,
    'The lost change or reconciliation altered an unrelated plugin runtime'
  )
}

export async function waitForRetainedPluginUnchanged(
  readCurrent,
  baseline,
  observation,
  deviceId,
  timeoutMs = 10_000
) {
  let observedGeneration = null
  return until(
    async () => {
      const current = await readCurrent()
      observedGeneration = Number.isSafeInteger(current?.plugin_sync_generation)
        ? current.plugin_sync_generation
        : null
      const sync = observedRetainedPluginSync(observation, current, baseline, deviceId)
      if (current?.plugin_sync_generation > baseline.plugin_sync_generation) {
        assert.deepEqual(
          { ...current, plugin_sync_generation: baseline.plugin_sync_generation },
          baseline,
          'The lost change or reconciliation altered an unrelated plugin runtime'
        )
        if (!sync?.acknowledgement) return null
      }
      assertRetainedPluginUnchanged(current, baseline, observation, deviceId)
      return current
    },
    Boolean,
    'The retained plugin generation advanced without its exact successful complete-sync ACK',
    timeoutMs
  ).catch(error => {
    console.error('[plugin-sync] Retained generation evidence:', {
      installedId: Number.isSafeInteger(Number(baseline.installed_plugin_id))
        ? Number(baseline.installed_plugin_id)
        : null,
      baselineGeneration: Number.isSafeInteger(baseline.plugin_sync_generation)
        ? baseline.plugin_sync_generation
        : null,
      observedGeneration,
    })
    throw error
  })
}

function socketPacket(text, type) {
  const packet = text.match(new RegExp(`^${type}(\\/[^,]+,)?(\\d+)?(\\[.*)$`, 's'))
  if (!packet) return null
  return { namespace: packet[1] ?? '', id: packet[2] ?? '', data: JSON.parse(packet[3]) }
}

const pluginIds = items => (items ?? []).map(item => String(item.installed_plugin_id ?? item.id))

// Observe only allowlisted plugin and device metadata. Original traffic always
// flows through the real transport, except an explicitly held capability frame.
export function observePluginSyncTransport(proxy, { holdCapability = () => false } = {}) {
  const receivedGenerations = new Map()
  const observation = {
    capabilities: [],
    acknowledgements: [],
    registrations: [],
    heartbeats: [],
    receivedPluginGeneration: installedId => receivedGenerations.get(String(installedId)),
  }
  const gate = proxy.holdNextCapabilitySync(holdCapability)
  observation.gate = gate
  const receive = gate.receive
  gate.receive = (text, frames, output) => {
    const acknowledgement = socketPacket(text, '43')
    if (acknowledgement) {
      const registration = observation.registrations.findLast(
        value => value.id === acknowledgement.id && value.namespace === acknowledgement.namespace
      )
      const payload = acknowledgement.data[0]
      if (registration && payload?.success === true) {
        registration.acknowledgedAt = Date.now()
        registration.deviceRecordId = payload.device_record_id
        registration.deviceRouteId = payload.device_route_id
      }
    }
    const packet = socketPacket(text, '42')
    if (packet?.data[0] === 'device:sync_capabilities') {
      const payload = packet.data[1]
      const installedIds = pluginIds(payload.plugins)
      const removedIds = pluginIds(payload.removed_plugins)
      const generation = payload.plugin_sync?.generation
      if (
        payload.plugin_sync?.version === 2 &&
        Number.isSafeInteger(generation) &&
        generation >= 0
      ) {
        for (const id of [...installedIds, ...removedIds]) {
          receivedGenerations.set(id, Math.max(receivedGenerations.get(id) ?? 0, generation))
        }
      }
      observation.capabilities.push({
        at: Date.now(),
        namespace: packet.namespace,
        id: packet.id,
        deviceId: payload.device_id,
        mode: payload.mode,
        scope: payload.scope ?? 'all',
        pluginSync: payload.plugin_sync,
        pluginIds: installedIds,
        pluginPackages: Object.fromEntries(
          (payload.plugins ?? []).map(plugin => [
            String(plugin.installed_plugin_id ?? plugin.id),
            {
              pluginId: plugin.cloud_plugin_id,
              releaseId: plugin.release_id,
              version: plugin.version,
              checksum: plugin.checksum,
              enabled: plugin.enabled,
            },
          ])
        ),
        removedIds,
        skills: (payload.skills ?? []).map(item => item.name),
        mcps: (payload.mcps ?? []).map(item => item.name),
      })
    }
    return receive(text, frames, output)
  }
  const observeAcknowledgement = gate.observeAcknowledgement
  gate.observeAcknowledgement = text => {
    const packet = socketPacket(text, '42')
    if (packet?.data[0] === 'device:register') {
      const payload = packet.data[1]
      observation.registrations.push({
        at: Date.now(),
        id: packet.id,
        namespace: packet.namespace,
        deviceId: payload.device_id,
        runtimeInstanceId: payload.runtime_instance_id,
      })
    }
    if (packet?.data[0] === 'device:heartbeat') {
      observation.heartbeats.push({ at: Date.now(), deviceId: packet.data[1]?.device_id })
    }
    const acknowledgement = socketPacket(text, '43')
    if (
      acknowledgement &&
      observation.capabilities.some(
        request =>
          request.id === acknowledgement.id && request.namespace === acknowledgement.namespace
      )
    ) {
      const payload = acknowledgement.data[0]
      observation.acknowledgements.push({
        at: Date.now(),
        namespace: acknowledgement.namespace,
        id: acknowledgement.id,
        success: payload.success,
        scope: payload.scope,
        pluginSync: payload.plugin_sync,
        pluginIds: pluginIds(payload.plugins),
      })
    }
    return observeAcknowledgement(text)
  }

  Object.assign(observation, observePluginHttpTransport(proxy))
  assert.equal(proxy.websockets.size, 0, 'Configure the observer before opening its connection')
  return observation
}

export function observePluginHttpTransport(proxy) {
  const observation = { reconciliations: [], writes: [] }
  const forward = proxy.forward
  proxy.forward = function (request, response) {
    const url = new URL(request.url, this.target)
    if (url.pathname.startsWith('/api/plugins/')) {
      const entry = {
        at: Date.now(),
        method: request.method,
        path: url.pathname,
        deviceId: url.searchParams.get('device_id'),
        trigger: url.searchParams.get('trigger'),
      }
      const requestId = request.headers?.['x-request-id']
      if (typeof requestId === 'string') entry.requestIdFingerprint = requestIdHash(requestId)
      observation.writes.push(entry)
      if (request.method === 'POST' && url.pathname === '/api/plugins/builtin/reconcile') {
        response.once('finish', () => {
          entry.completedAt = Date.now()
          entry.statusCode = response.statusCode
        })
        response.once('close', () => {
          if (entry.completedAt === undefined) entry.closedAt = Date.now()
        })
      }
      if (request.method === 'POST' && url.pathname.endsWith('/sync-device')) {
        const reconciliation = {
          ...entry,
          reconcile: url.searchParams.get('reconcile') === 'true',
        }
        observation.reconciliations.push(reconciliation)
        response.once('finish', () => {
          reconciliation.completedAt = Date.now()
          reconciliation.statusCode = response.statusCode
        })
        response.once('close', () => {
          if (reconciliation.completedAt === undefined) reconciliation.closedAt = Date.now()
        })
      }
    }
    return forward.call(this, request, response)
  }
  return observation
}

export function latestPluginSyncRequest(requests) {
  return requests.reduce(
    (latest, request) =>
      !latest || request.pluginSync.generation > latest.pluginSync.generation ? request : latest,
    undefined
  )
}

// A later full sync may supersede a setup delta before the polling read. Require
// an exact successful transport ACK for the generation actually on disk.
export function acknowledgedPluginGeneration(observation, plugin, installedId, baseline) {
  const request = observation.capabilities.find(
    value =>
      value.at >= baseline.at &&
      value.at <= (baseline.beforeAt ?? Infinity) &&
      value.pluginSync?.generation === plugin?.plugin_sync_generation &&
      value.pluginSync.generation >= baseline.pluginSync.generation &&
      value.pluginIds.includes(String(installedId))
  )
  if (!request) return null
  return (
    observation.acknowledgements.find(
      value =>
        value.at >= request.at &&
        value.at <= (baseline.beforeAt ?? Infinity) &&
        value.id === request.id &&
        value.namespace === request.namespace &&
        value.success === true &&
        value.pluginIds.includes(String(installedId)) &&
        value.pluginSync?.version === request.pluginSync.version &&
        value.pluginSync?.generation === request.pluginSync.generation &&
        value.pluginSync?.complete === request.pluginSync.complete
    ) ?? null
  )
}
