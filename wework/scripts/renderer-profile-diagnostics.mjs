import { SourceMap } from 'node:module'
import { availableParallelism, loadavg } from 'node:os'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'

const nativeCpuFrameCategories = new Map([
  ['(root)', 'root'],
  ['(program)', 'program'],
  ['(idle)', 'idle'],
  ['(garbage collector)', 'gc'],
])

export async function readRendererCpuDiagnostics(command) {
  const system = { availableParallelism: availableParallelism(), loadAverage: loadavg() }
  try {
    const { metrics } = await withTimeout(
      command('Performance.getMetrics'),
      2000,
      'The renderer did not report CPU diagnostics'
    )
    return {
      system,
      renderer: Object.fromEntries(metrics.map(({ name, value }) => [name, value])),
    }
  } catch {
    return { system, rendererMetricsUnavailable: true }
  }
}

function rendererCpuFrame(frame = {}, rendererOrigin) {
  let asset
  try {
    const url = new URL(frame?.url)
    if (['http:', 'https:'].includes(url.protocol) && url.origin === rendererOrigin)
      asset = /^\/wework\/app\/assets\/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js)$/.exec(
        url.pathname
      )?.[1]
  } catch {}
  if (!asset) {
    return { category: nativeCpuFrameCategories.get(frame?.functionName) ?? 'non-application' }
  }
  return {
    category: 'application',
    asset,
    lineNumber: Number.isInteger(frame.lineNumber) ? frame.lineNumber : -1,
    columnNumber: Number.isInteger(frame.columnNumber) ? frame.columnNumber : -1,
  }
}

export function sanitizeRendererCpuProfile(profile, rendererOrigin) {
  const numbers = values => (Array.isArray(values) ? values.filter(Number.isSafeInteger) : [])
  return {
    startTime: Number.isFinite(profile.startTime) ? profile.startTime : null,
    endTime: Number.isFinite(profile.endTime) ? profile.endTime : null,
    nodes: profile.nodes
      .filter(node => Number.isSafeInteger(node.id))
      .map(node => ({
        id: node.id,
        callFrame: rendererCpuFrame(node.callFrame, rendererOrigin),
        children: numbers(node.children),
        ...(Number.isSafeInteger(node.hitCount) && { hitCount: node.hitCount }),
      })),
    samples: numbers(profile.samples),
    timeDeltas: numbers(profile.timeDeltas),
  }
}

// This function is serialized into the renderer; keep the static E2E key self-contained.
export function readRendererCatalogActivity() {
  const counters = globalThis[Symbol.for('wework:e2e:plugin-activity')]?.total
  return {
    started: counters?.started ?? 0,
    completed: counters?.completed ?? 0,
    failed: counters?.failed ?? 0,
    pending: counters?.pending ?? 0,
  }
}

/** Resolve frame scripts against the exact assets served by the isolated renderer. */
export async function resolveRendererLongFrames(log, origin, samples) {
  const frames = []
  const prefix = '[Wework] Runtime task create diagnostic '
  for (const line of log.split('\n')) {
    const index = line.indexOf(prefix)
    if (index < 0 || !line.includes('"stage":"browser-long-frame"')) continue
    try {
      const frame = JSON.parse(line.slice(index + prefix.length))
      const start = frame.startedAtUnixMs
      if (
        Number.isFinite(start) &&
        Number.isFinite(frame.duration) &&
        start <= samples.at(-1).atUnixMs &&
        start + frame.duration >= samples[0].atUnixMs
      )
        frames.push(frame)
    } catch {
      // A truncated log line must not discard the other samples.
    }
  }
  const asset = rendererAssets(origin)
  const longest = frames.sort((a, b) => b.duration - a.duration).slice(0, 8)
  return Promise.all(
    longest.map(async frame => ({
      ...frame,
      scripts: await Promise.all(
        frame.scripts.map(async script => {
          if (!Number.isSafeInteger(script.position) || script.position < 0) return script
          const files = await asset(script.source)
          if (!files || script.position >= files.bundle.length) return script
          const lines = files.bundle.slice(0, script.position).split('\n')
          const entry = files.map.findEntry(lines.length - 1, lines.at(-1).length)
          return {
            ...script,
            originalSource: entry.originalSource,
            originalLine: entry.originalLine,
            originalColumn: entry.originalColumn,
          }
        })
      ),
    }))
  )
}

function rendererAssets(origin, includeBundle = true) {
  const assets = new Map()
  return async source => {
    if (!/^[\w.-]+\.js$/.test(source)) return null
    const read = async suffix => {
      const url = new URL('/wework/app/assets/' + source + suffix, origin)
      const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      if (!result.ok) throw new Error('Renderer asset unavailable')
      return result.text()
    }
    if (!assets.has(source))
      assets.set(
        source,
        Promise.all([includeBundle ? read('') : null, read('.map')])
          .then(([bundle, map]) => ({ bundle, map: new SourceMap(JSON.parse(map)) }))
          .catch(() => null)
      )
    return assets.get(source)
  }
}

export async function resolveRendererSingleTaskHotspots(report, origin) {
  const { singleTaskWindowUs: window, traceEvents } = report
  const rendererThreads = new Set(
    traceEvents
      .filter(event => event.name === 'thread_name' && event.args.name === 'CrRendererMain')
      .map(event => event.tid)
  )
  const locations = new Map()
  for (const event of traceEvents) {
    if (
      event.name !== 'FunctionCall' ||
      !event.bundle ||
      !event.tdur ||
      !rendererThreads.has(event.tid) ||
      event.ts < window.start ||
      event.ts + event.dur > window.end
    )
      continue
    const key = JSON.stringify([event.bundle, event.line, event.column])
    const location = locations.get(key) ?? {
      bundle: event.bundle,
      line: event.line,
      column: event.column,
      cpuUs: 0,
      calls: 0,
    }
    location.cpuUs += event.tdur
    location.calls++
    locations.set(key, location)
  }
  const asset = rendererAssets(origin, false)
  return Promise.all(
    [...locations.values()]
      .sort((a, b) => b.cpuUs - a.cpuUs)
      .slice(0, 8)
      .map(async location => {
        const files = await asset(location.bundle)
        const entry = files?.map.findEntry(location.line - 1, location.column - 1)
        return {
          ...location,
          originalSource: entry?.originalSource,
          originalLine: entry?.originalLine,
          originalColumn: entry?.originalColumn,
        }
      })
  )
}
