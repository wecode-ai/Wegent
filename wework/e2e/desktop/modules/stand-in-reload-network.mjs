import { join } from 'node:path'
import {
  collectProtocolEvents,
  createDevtoolsClient,
  writeDiagnosticFile,
} from '../../../scripts/ai-verify-devtools.mjs'

export function summarizeStandInReloadResponses(events) {
  const wallClockOffsets = new Map()
  const responses = new Map()
  for (const { method, params, timestamp } of events) {
    if (method === 'Network.requestWillBeSent') {
      if (new URL(params.request.url).pathname !== '/wework/executor/v1/rpc') continue
      if (Number.isFinite(params.wallTime) && Number.isFinite(params.timestamp)) {
        wallClockOffsets.set(params.requestId, (params.wallTime - params.timestamp) * 1000)
      }
    } else if (method === 'Network.responseReceived') {
      const { url, headers, status, responseTime } = params.response
      if (new URL(url).pathname !== '/wework/executor/v1/rpc') continue
      const requestId = Object.entries(headers).find(
        ([name]) => name.toLowerCase() === 'x-request-id'
      )?.[1]
      if (typeof requestId !== 'string' || !/^wework-local-[a-f0-9-]+$/.test(requestId)) continue
      responses.set(params.requestId, {
        requestId,
        status,
        networkHeadersAt: responseTime,
        protocolHeadersObservedAt: timestamp,
      })
    } else if (method === 'Network.loadingFinished') {
      const response = responses.get(params.requestId)
      if (!response) continue
      // Response callbacks can be delivered after the body has reached Chromium.
      // Convert the network timestamp using the request's wall-clock anchor.
      const wallClockOffset = wallClockOffsets.get(params.requestId)
      if (wallClockOffset !== undefined && Number.isFinite(params.timestamp))
        response.networkBodyReceivedAt = wallClockOffset + params.timestamp * 1000
      response.protocolBodyObservedAt = timestamp
    }
  }
  return [...responses.values()]
}

export async function observeStandInReloadNetwork(resultDir, timeoutMs, reload) {
  let client
  let target
  let before
  try {
    client = await createDevtoolsClient(resultDir, timeoutMs)
    const targets = await client({ action: 'targets' })
    const views = targets.filter(
      item => item.type === 'window' && new URL(item.url).pathname === '/wework/app/stand-in'
    )
    if (views.length !== 1) throw new Error('Expected one assistant workbench renderer')
    target = views[0].id
    await client({
      target,
      action: 'command',
      method: 'Network.enable',
      params: { maxPostDataSize: 0 },
    })
    before = await collectProtocolEvents(client, target)
  } catch (error) {
    console.warn('[stand-in-cloud-device] Network diagnostics setup failed:', error.message)
  }
  try {
    await reload()
  } finally {
    if (target !== undefined) {
      try {
        if (before) {
          const batch = await collectProtocolEvents(client, target, before.cursor)
          await writeDiagnosticFile(join(resultDir, 'stand-in-reload-network.json'), {
            target,
            attached: batch.attached,
            lostEvents: batch.lost,
            responses: summarizeStandInReloadResponses(batch.events),
          })
        }
      } catch (error) {
        console.warn('[stand-in-cloud-device] Network diagnostics capture failed:', error.message)
      } finally {
        await client({ target, action: 'detach' }).catch(error => {
          console.warn('[stand-in-cloud-device] Network diagnostics detach failed:', error.message)
        })
      }
    }
  }
}
