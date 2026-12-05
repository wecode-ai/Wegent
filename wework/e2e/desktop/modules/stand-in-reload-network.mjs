import { join } from 'node:path'
import {
  collectProtocolEvents,
  createDevtoolsClient,
  readCompletedPerformanceTrace,
  writeDiagnosticFile,
} from '../../../scripts/ai-verify-devtools.mjs'

const readSources = new Set(['account', 'legacy', 'local'])
const readPhases = new Set(['start', 'end', 'settled', 'invalidate'])
const readStages = new Set([
  'read',
  'setup',
  'identity',
  'account',
  'selection',
  'binding',
  'profile',
])
const readReasons = new Set([
  'current',
  'revision-changed',
  'owner-changed',
  'observation',
  'devices',
  'configured-device',
  'stop-intent',
  'profile',
])

/** Retain scheduling evidence without exporting arbitrary console payloads. */
export function summarizeStandInReloadReads(events) {
  const records = []
  for (const { method, params } of events) {
    if (method !== 'Runtime.consoleAPICalled') continue
    const [label, payload] = params.args ?? []
    if (label?.value !== '[Wework] Stand-in read diagnostic') continue
    if (typeof payload?.value !== 'string' || payload.value.length > 4096) continue
    let read
    try {
      read = JSON.parse(payload.value)
    } catch {
      continue
    }
    if (!read || !readSources.has(read.source) || !readPhases.has(read.phase)) continue
    const record = { source: read.source, phase: read.phase }
    if (readStages.has(read.stage)) record.stage = read.stage
    if (readReasons.has(read.reason)) record.reason = read.reason
    for (const key of ['revision', 'currentRevision', 'pendingRevision', 'elapsedMs']) {
      if (Number.isSafeInteger(read[key]) && read[key] >= 0) record[key] = read[key]
    }
    const timestamp = typeof read.timestamp === 'string' ? Date.parse(read.timestamp) : NaN
    if (Number.isFinite(timestamp)) record.timestamp = new Date(timestamp).toISOString()
    if (typeof read.pending === 'boolean') record.pending = read.pending
    if (records.length === 128) records.shift()
    records.push(record)
  }
  return records
}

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
      if (wallClockOffset !== undefined && Number.isFinite(params.timestamp)) {
        response.networkBodyReceivedAt = wallClockOffset + params.timestamp * 1000
        response.networkBodyMonotonicUs = params.timestamp * 1_000_000
      }
      response.protocolBodyObservedAt = timestamp
    }
  }
  return [...responses.values()]
}

function summarizeReloadThreads(trace) {
  const threads = new Map()
  for (const event of trace.traceEvents) {
    if (event.name === 'thread_name' && /^(CrRendererMain|CrBrowserMain)$/.test(event.args?.name)) {
      threads.set(`${event.pid}:${event.tid}`, {
        pid: event.pid,
        tid: event.tid,
        name: event.args.name,
        tasks: [],
      })
    }
  }
  for (const { pid, tid, ph, ts, dur, tdur, name } of trace.traceEvents) {
    if (ph !== 'X' || dur < 50_000 || !/^(RunTask|ThreadControllerImpl::RunTask)$/.test(name))
      continue
    threads
      .get(`${pid}:${tid}`)
      ?.tasks.push({ startUs: ts, durationUs: dur, threadDurationUs: tdur })
  }
  return [...threads.values()]
}

export async function observeStandInReloadNetwork(resultDir, timeoutMs, reload) {
  let client
  let target
  let before
  let tracing = false
  const command = (method, params) => client({ target, action: 'command', method, params })
  try {
    client = await createDevtoolsClient(resultDir, timeoutMs)
    const targets = await client({ action: 'targets' })
    const views = targets.filter(
      item => item.type === 'window' && new URL(item.url).pathname === '/wework/app/stand-in'
    )
    if (views.length !== 1) throw new Error('Expected one assistant workbench renderer')
    target = views[0].id
    await command('Network.enable', { maxPostDataSize: 0 })
    await command('Runtime.enable')
    before = await collectProtocolEvents(client, target)
    await command('Tracing.start', {
      categories: 'toplevel,devtools.timeline',
      transferMode: 'ReturnAsStream',
    })
    tracing = true
  } catch (error) {
    console.warn('[stand-in-cloud-device] Reload diagnostics setup failed:', error.message)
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
          await writeDiagnosticFile(join(resultDir, 'stand-in-reload-reads.json'), {
            lostEvents: batch.lost,
            reads: summarizeStandInReloadReads(batch.events),
          })
        }
      } catch (error) {
        console.warn('[stand-in-cloud-device] Network diagnostics capture failed:', error.message)
      } finally {
        if (tracing) {
          try {
            await command('Tracing.end')
            const { trace, traceDataLoss, lost } = await readCompletedPerformanceTrace(
              client,
              command,
              target,
              { after: before.cursor }
            )
            await writeDiagnosticFile(join(resultDir, 'stand-in-reload-threads.json'), {
              threads: summarizeReloadThreads(trace),
              traceDataLoss,
              lostEvents: lost,
            })
          } catch (error) {
            console.warn('[stand-in-cloud-device] Reload thread capture failed:', error.message)
          }
        }
        await client({ target, action: 'detach' }).catch(error => {
          console.warn('[stand-in-cloud-device] Network diagnostics detach failed:', error.message)
        })
      }
    }
  }
}
