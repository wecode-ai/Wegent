import assert from 'node:assert/strict'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'
import { rendererCpuFrame } from './renderer-profile-diagnostics.mjs'

const samplingInterval = 65_536
const maximumEntries = 50_000

export function sanitizeRendererAllocations(profile, rendererOrigin) {
  assert.ok(Array.isArray(profile.samples) && profile.samples.length <= maximumEntries)
  const pending = [profile.head]
  const ids = new Set()
  const nodes = []
  while (pending.length) {
    const node = pending.pop()
    assert.ok(nodes.length < maximumEntries && Number.isSafeInteger(node.id) && !ids.has(node.id))
    assert.ok(Number.isFinite(node.selfSize) && node.selfSize >= 0)
    assert.ok(Array.isArray(node.children) && node.children.length <= maximumEntries)
    assert.ok(nodes.length + pending.length + node.children.length < maximumEntries)
    ids.add(node.id)
    nodes.push({
      id: node.id,
      selfSize: node.selfSize,
      callFrame: rendererCpuFrame(node.callFrame, rendererOrigin),
      children: node.children.map(child => child.id),
    })
    for (const child of node.children) pending.push(child)
  }
  const samples = profile.samples.map(sample => {
    assert.ok(ids.has(sample.nodeId) && Number.isSafeInteger(sample.ordinal))
    assert.ok(Number.isFinite(sample.size) && sample.size >= 0)
    return { nodeId: sample.nodeId, ordinal: sample.ordinal, size: sample.size }
  })
  return { samplingIntervalBytes: samplingInterval, nodes, samples }
}

export function createRendererAllocationSampling(command, rendererOrigin) {
  let enabled = false
  let recording = false
  let acknowledged = false
  let result = null
  const send = (method, params) =>
    withTimeout(command(method, params), 5000, `Allocation sampling did not finish ${method}`)
  const unavailable = (stage, error) => {
    result = { complete: false, unavailable: true, stage, errorName: error.name }
    console.warn('[renderer-profile] Allocation sampling unavailable:', stage, error.name)
  }
  const stop = async complete => {
    if (!recording) return
    let stage = 'stop'
    try {
      const { profile } = await send('HeapProfiler.stopSampling')
      recording = false
      stage = 'export'
      result = {
        complete: complete && acknowledged,
        ...sanitizeRendererAllocations(profile, rendererOrigin),
      }
    } catch (error) {
      unavailable(stage, error)
    }
  }
  return {
    get result() {
      return result
    },
    async mark(phase) {
      if (phase === 'concurrent-conversation-end') return stop(true)
      if (phase !== 'concurrent-conversation-start') return
      try {
        enabled = true
        await send('HeapProfiler.enable')
        // A lost response may still have started native sampling.
        recording = true
        await send('HeapProfiler.startSampling', {
          samplingInterval,
          stackDepth: 64,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        })
        acknowledged = true
      } catch (error) {
        unavailable('start', error)
      }
    },
    async cleanup() {
      await stop(false)
      if (!enabled) return
      try {
        await send('HeapProfiler.disable')
        enabled = false
      } catch (error) {
        console.warn('[renderer-profile] Allocation sampling cleanup failed:', error.name)
      }
    },
  }
}
