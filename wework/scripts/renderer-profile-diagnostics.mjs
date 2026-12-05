import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { availableParallelism, loadavg } from 'node:os'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withTimeout } from '../e2e/desktop/modules/shared.mjs'

export function sampleNativeProcess(pid, seconds, directory, name) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Native sampling requires an owned PID')
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 30)
  assert.ok(['renderer-single', 'executor-pending'].includes(name))
  let markReady
  const ready = new Promise(resolve => (markReady = resolve))
  let child
  let settled = false
  const completed = new Promise(resolve => {
    child = execFile(
      '/usr/bin/sample',
      [String(pid), String(seconds), '2', '-file', join(directory, `${name}.sample.txt`)],
      { timeout: 60_000 },
      error => {
        settled = true
        markReady(false)
        if (error)
          console.warn('[renderer-profile] Native sample failed:', {
            sample: name,
            code: error.code,
            killed: error.killed,
            signal: error.signal,
          })
        resolve()
      }
    )
    let output = ''
    child.stderr?.on('data', data => {
      output = (output + data.toString()).slice(-1024)
      if (output.includes('Sampling process ')) markReady(true)
    })
  })
  return {
    ready,
    completed,
    cancel: () => {
      if (!settled) child.kill('SIGTERM')
    },
  }
}

const nativeCpuFrameCategories = new Map([
  ['(root)', 'root'],
  ['(program)', 'program'],
  ['(idle)', 'idle'],
  ['(garbage collector)', 'gc'],
])
const rendererAssetPath = /^\/wework\/app\/assets\/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js)$/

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

export function rendererCpuFrame(frame = {}, rendererOrigin) {
  let asset
  try {
    const url = new URL(frame?.url)
    if (['http:', 'https:'].includes(url.protocol) && url.origin === rendererOrigin)
      asset = rendererAssetPath.exec(url.pathname)?.[1]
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

function assertInside(root, path) {
  const child = relative(root, path)
  assert.ok(
    child &&
      child !== '..' &&
      !child.startsWith('../') &&
      !child.startsWith('..\\') &&
      !isAbsolute(child)
  )
}

async function packagedRendererAssets(appBinary, userDataDirectory) {
  const resources = resolve(dirname(appBinary), '../Resources')
  const { components } = JSON.parse(await readFile(join(resources, 'components.json'), 'utf8'))
  const digest = components.weworkCorePlugins.archive.sha256
  assert.match(digest, /^[a-f0-9]{64}$/)
  // Startup already verified and materialized this exact delivered component.
  const parent = await realpath(
    join(userDataDirectory, 'managed-components/packaged/weworkCorePlugins')
  )
  const component = await realpath(join(parent, digest))
  assertInside(parent, component)
  const assets = await realpath(join(component, 'wework-app/web/assets'))
  assertInside(component, assets)
  return assets
}

/** Archive only sampled, packaged assets after recording, never Runtime script sources. */
export async function archiveRendererAssets(report, { appBinary, userDataDirectory, directory }) {
  const started = performance.now()
  const assets = await packagedRendererAssets(appBinary, userDataDirectory)
  const names = new Set()
  const include = name => {
    if (
      typeof name === 'string' &&
      rendererAssetPath.exec(`/wework/app/assets/${name}`)?.[1] === name
    )
      names.add(name)
  }
  for (const node of report.cpuProfile?.nodes ?? []) include(node.callFrame?.asset)
  for (const node of report.allocations?.nodes ?? []) include(node.callFrame?.asset)
  for (const event of report.traceEvents ?? []) include(event.bundle)
  const destination = join(directory, 'renderer-assets')
  await mkdir(join(destination, 'assets'), { recursive: true, mode: 0o700 })
  const files = []
  const unavailable = []
  let totalBytes = 0
  for (const name of names) {
    for (const suffix of ['', '.map']) {
      const filename = name + suffix
      const source = join(assets, filename)
      const metadata = await lstat(source).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!metadata && suffix) continue
      const entry = { name: `assets/${filename}` }
      if (!metadata?.isFile()) {
        unavailable.push({ ...entry, reason: metadata ? 'not_regular_file' : 'not_found' })
        break
      }
      const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
      let bytes
      try {
        bytes = await file.readFile()
      } finally {
        await file.close()
      }
      await writeFile(join(destination, entry.name), bytes, { mode: 0o600 })
      totalBytes += bytes.length
      files.push({
        ...entry,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
  const manifest = { schemaVersion: 1, complete: unavailable.length === 0, files, unavailable }
  await writeFile(join(destination, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  })
  return {
    complete: manifest.complete,
    files: files.length,
    bytes: totalBytes,
    elapsedMs: Math.round(performance.now() - started),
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
