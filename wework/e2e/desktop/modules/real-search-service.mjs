import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { acquireProcessLock } from '../../../scripts/lib/process-lock.mjs'
import { appendProcessOutput } from '../process-output.mjs'
import { reservePort } from '../port-reservation.mjs'
import { stopProcessGroup } from '../process-lifecycle.mjs'
import { waitForValue } from './wait.mjs'

// Official release asset digests pin this test-only search engine on every supported host.
const VERSION = '1.15.2'
const INDEXING_MEMORY_BUDGET = '64MiB'
const INDEXING_THREAD_LIMIT = 1
const DOWNLOAD_TIMEOUT_MS = 120_000
const DOWNLOAD_IDLE_MS = 30_000
const RELEASE = `https://github.com/meilisearch/meilisearch/releases/download/v${VERSION}`
const ASSETS = {
  'linux:x64': {
    name: 'meilisearch-linux-amd64',
    size: 122801304,
    sha256: '7c5160f9aebadfa7f33ed3d131090b52407dda074be53e4e9ac3ffe19d65eb8c',
  },
  'linux:arm64': {
    name: 'meilisearch-linux-aarch64',
    size: 120098496,
    sha256: '541ab847d57a56ffa7734d14724d1f03379887531277c94de3412889ad5d18bc',
  },
  'darwin:x64': {
    name: 'meilisearch-macos-amd64',
    size: 118120740,
    sha256: 'd4cbffcda047f3081d38f8a3f3bb0d3c02f6de7345949471da38e2cfd4067e1c',
  },
  'darwin:arm64': {
    name: 'meilisearch-macos-apple-silicon',
    size: 115384816,
    sha256: '681b91236204824a5592ad2186c65389ca9cc14ea0fbabb002d360313b48963f',
  },
  'win32:x64': {
    name: 'meilisearch-windows-amd64.exe',
    size: 119152128,
    sha256: 'a38b2c2a1f035b3adb0774af501c90571a883d8e5d8adfc23f3c5f2d7061f22c',
  },
}
const CACHE = fileURLToPath(
  new URL('../../../node_modules/.cache/desktop-search/', import.meta.url)
)

async function verifyBinary(path, asset) {
  assert.equal((await stat(path)).size, asset.size, 'Meilisearch binary size changed')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.equal(hash.digest('hex'), asset.sha256, 'Meilisearch binary SHA-256 changed')
}

async function downloadBinary(destination, asset) {
  const temporary = `${destination}.${randomUUID()}.partial`
  const startedAt = Date.now()
  let size = 0
  let nextProgressBytes = 256 * 1024
  const stalled = new AbortController()
  let idleTimer
  const recordProgress = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(
      () => stalled.abort(new Error('Meilisearch download stalled')),
      DOWNLOAD_IDLE_MS
    )
  }
  console.log(
    '[real-search-download]',
    JSON.stringify({ asset: asset.name, expectedBytes: asset.size })
  )
  try {
    recordProgress()
    const response = await fetch(`${RELEASE}/${asset.name}`, {
      signal: AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), stalled.signal]),
    })
    assert.ok(response.ok, `Meilisearch download failed: HTTP ${response.status}`)
    recordProgress()
    console.log(
      '[real-search-download]',
      JSON.stringify({ stage: 'headers', elapsedMs: Date.now() - startedAt })
    )
    const hash = createHash('sha256')
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        recordProgress()
        size += chunk.length
        if (size > asset.size)
          return callback(new Error('Meilisearch download exceeds pinned size'))
        hash.update(chunk)
        if (size >= nextProgressBytes) {
          console.log(
            '[real-search-download]',
            JSON.stringify({ stage: 'progress', bytes: size, elapsedMs: Date.now() - startedAt })
          )
          nextProgressBytes += 16 * 1024 * 1024
        }
        callback(null, chunk)
      },
    })
    await pipeline(
      Readable.fromWeb(response.body),
      verify,
      createWriteStream(temporary, { flags: 'wx', mode: 0o700 })
    )
    assert.equal(size, asset.size, 'Meilisearch download is incomplete')
    assert.equal(hash.digest('hex'), asset.sha256, 'Meilisearch download SHA-256 changed')
    await rename(temporary, destination)
    console.log(
      '[real-search-download]',
      JSON.stringify({ stage: 'verified', bytes: size, elapsedMs: Date.now() - startedAt })
    )
  } catch (error) {
    console.error(
      '[real-search-download]',
      JSON.stringify({
        stage: 'failed',
        bytes: size,
        elapsedMs: Date.now() - startedAt,
        error: error.name,
      })
    )
    throw error
  } finally {
    clearTimeout(idleTimer)
    await rm(temporary, { force: true })
  }
}

async function prepareBinary() {
  const asset = ASSETS[`${process.platform}:${process.arch}`]
  assert.ok(asset, `No pinned Meilisearch binary for ${process.platform}/${process.arch}`)
  const override = process.env.WEWORK_E2E_MEILISEARCH_BIN?.trim()
  if (override) {
    await verifyBinary(override, asset)
    return { path: override, cacheHit: true, sha256: asset.sha256 }
  }
  await mkdir(CACHE, { recursive: true })
  const path = join(CACHE, `${VERSION}-${asset.name}`)
  const release = await waitForValue(
    () => acquireProcessLock(`${path}.lock`, { wait: false }),
    value => value,
    'Timed out acquiring the Meilisearch binary cache lock',
    DOWNLOAD_TIMEOUT_MS + 5000
  )
  let cacheHit = true
  try {
    try {
      await verifyBinary(path, asset)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      cacheHit = false
      await downloadBinary(path, asset)
    }
    await chmod(path, 0o700)
    return { path, cacheHit, sha256: asset.sha256 }
  } finally {
    await release()
  }
}

async function seedIndex(request, query, expectedResult, timeoutMs) {
  const waitTask = async ({ taskUid }) => {
    assert.ok(Number.isInteger(taskUid), 'Meilisearch did not acknowledge the indexing task')
    await waitForValue(
      () => request(`/tasks/${taskUid}`),
      task => {
        assert.ok(
          !['failed', 'canceled'].includes(task.status),
          `Indexing failed: ${task.error?.message}`
        )
        return task.status === 'succeeded'
      },
      'Real Meilisearch indexing did not complete',
      timeoutMs
    )
  }
  await waitTask(await request('/indexes', 'POST', { uid: 'desktop_search', primaryKey: 'id' }))
  await waitTask(
    await request('/indexes/desktop_search/documents', 'POST', [
      { id: 'target', search_token: query, ...expectedResult },
      {
        id: 'decoy',
        title: 'Unrelated document',
        url: 'https://example.org/decoy',
        snippet: 'No match',
      },
    ])
  )
}

function serviceSettings(resultDir, port) {
  const directory = join(resultDir, 'real-search-data')
  return {
    port,
    directory,
    endpoint: 'http://127.0.0.1:' + port,
    credential: join(directory, 'credential'),
    masterKey: randomBytes(32).toString('hex'),
  }
}

function serviceEnvironment({ port, directory, masterKey }) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('MEILI_'))
  )
  return {
    ...inherited,
    MEILI_HTTP_ADDR: '127.0.0.1:' + port,
    MEILI_DB_PATH: join(directory, 'index'),
    MEILI_MASTER_KEY: masterKey,
    MEILI_ENV: 'development',
    MEILI_LOG_LEVEL: 'ERROR',
    MEILI_MAX_INDEXING_MEMORY: INDEXING_MEMORY_BUDGET,
    MEILI_MAX_INDEXING_THREADS: String(INDEXING_THREAD_LIMIT),
  }
}

async function preparePrivateFiles({ directory, credential, masterKey }) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(credential, masterKey, { mode: 0o600 })
}

function startSearchProcess(binary, resultDir, settings) {
  const service = spawn(binary.path, ['--no-analytics'], {
    cwd: settings.directory,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: serviceEnvironment(settings),
  })
  let spawnError
  service.once('error', error => {
    spawnError = error
  })
  appendProcessOutput(service.stdout, join(resultDir, 'real-search-service.log'), service)
  appendProcessOutput(service.stderr, join(resultDir, 'real-search-service.log'), service)
  return {
    service,
    assertRunning() {
      if (spawnError) throw spawnError
      assert.equal(service.exitCode, null, 'Real Meilisearch exited before readiness')
    },
  }
}

function createStop(readProcess, directory) {
  let stopping
  return () => {
    stopping ??= (async () => {
      try {
        const service = readProcess()?.service
        if (service) await stopProcessGroup(service)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })()
    return stopping
  }
}

async function waitForHealth(processState, endpoint, timeoutMs) {
  await waitForValue(
    async () => {
      processState.assertRunning()
      try {
        const response = await fetch(endpoint + '/health', {
          signal: AbortSignal.timeout(1000),
        })
        assert.ok(response.ok, 'Real Meilisearch health: HTTP ' + response.status)
        return response.json()
      } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') return null
        throw error
      }
    },
    value => value?.status === 'available',
    'Real Meilisearch did not become healthy',
    timeoutMs
  )
}

function authenticatedRequest({ endpoint, masterKey }) {
  return async (path, method = 'GET', body) => {
    const response = await fetch(endpoint + path, {
      method,
      headers: { Authorization: 'Bearer ' + masterKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    })
    assert.ok(response.ok, 'Real Meilisearch ' + method + ' ' + path + ': HTTP ' + response.status)
    return response.json()
  }
}

async function verifyAuthentication(endpoint, query) {
  const response = await fetch(endpoint + '/indexes/desktop_search/search?q=' + query, {
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(response.status, 401, 'Real search must require the configured Bearer credential')
  await response.body.cancel()
}

function providerConfiguration({ endpoint, credential }) {
  return {
    adapter: 'generic_json',
    base_url: endpoint + '/indexes/desktop_search/search',
    auth: { mode: 'bearer', value_file: credential },
    request: { query_param: 'q', limit_param: 'limit' },
    response: {
      items_path: 'hits',
      fields: { title: 'title', url: 'url', snippet: 'snippet' },
    },
  }
}

function publicOutputAssertion({ masterKey, credential, endpoint }) {
  const paths = [credential, JSON.stringify(credential).slice(1, -1)]
  return output => {
    assert.equal(typeof output, 'string', 'Public search output must be text')
    assert.deepEqual(
      {
        containsCredential: output.includes(masterKey),
        containsCredentialPath: paths.some(path => output.includes(path)),
        containsPrivateEndpoint: output.includes(endpoint),
      },
      {
        containsCredential: false,
        containsCredentialPath: false,
        containsPrivateEndpoint: false,
      },
      'Search output disclosed private service data'
    )
  }
}

function searchDocuments() {
  const nonce = randomBytes(12).toString('hex')
  const query = 'weworksource' + nonce
  return {
    query,
    expectedResult: {
      title: 'Verified source ' + query,
      url: 'https://example.org/wework-search/' + nonce,
      snippet: 'REAL_SEARCH_CONTEXT_' + nonce,
    },
  }
}

function serviceEvidence({ binary, service, startedAt, binaryPreparationMs, serviceStartedAt }) {
  return {
    engine: 'Meilisearch',
    version: VERSION,
    sha256: binary.sha256,
    cacheHit: binary.cacheHit,
    indexedDocuments: 2,
    ownedPid: service.pid,
    binaryPreparationMs,
    servicePreparationMs: Date.now() - serviceStartedAt,
    preparedMs: Date.now() - startedAt,
    indexingMemoryBudget: INDEXING_MEMORY_BUDGET,
    indexingThreadLimit: INDEXING_THREAD_LIMIT,
  }
}

async function recordEvidence(resultDir, evidence) {
  await writeFile(join(resultDir, 'real-search-service.json'), JSON.stringify(evidence, null, 2))
  console.log('[real-search-service]', JSON.stringify(evidence))
}

/** Real indexing and HTTP search; the desktop checkpoint simulates only the model service. */
export async function startRealSearchService(resultDir, timeoutMs) {
  const startedAt = Date.now()
  const binary = await prepareBinary()
  const binaryPreparationMs = Date.now() - startedAt
  const serviceStartedAt = Date.now()
  const settings = serviceSettings(resultDir, await reservePort())
  let processState
  const stop = createStop(() => processState, settings.directory)
  try {
    await preparePrivateFiles(settings)
    processState = startSearchProcess(binary, resultDir, settings)
    const stepTimeout = Math.min(timeoutMs, 10_000)
    await waitForHealth(processState, settings.endpoint, stepTimeout)
    const { query, expectedResult } = searchDocuments()
    await seedIndex(authenticatedRequest(settings), query, expectedResult, stepTimeout)
    await verifyAuthentication(settings.endpoint, query)
    const evidence = serviceEvidence({
      binary,
      service: processState.service,
      startedAt,
      binaryPreparationMs,
      serviceStartedAt,
    })
    await recordEvidence(resultDir, evidence)
    return {
      provider: providerConfiguration(settings),
      query,
      expectedResult,
      stop,
      assertPublicOutput: publicOutputAssertion(settings),
      diagnostics: () => ({
        ...evidence,
        exitCode: processState.service.exitCode,
        signal: processState.service.signalCode,
      }),
    }
  } catch (error) {
    try {
      await stop()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Real search preparation and cleanup failed')
    }
    throw error
  }
}
