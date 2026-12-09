import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import vm from 'node:vm'
import {
  injectDevelopmentReload,
  matchesIfNoneMatch,
  serveWeworkApp,
  weworkAssetCacheControl,
  weworkIndexInjection,
} from './index.js'

test('injects reload polling only into the original development application', () => {
  const html = '<html><head></head><body></body></html>'
  assert.equal(injectDevelopmentReload(html, {}, 'build-1'), html)

  const developmentHtml = injectDevelopmentReload(html, { WEWORK_APP_HOT_RELOAD: '1' }, 'build-1')
  assert.match(developmentHtml, /x-wework-app-build-id/)
  assert.match(developmentHtml, /"build-1"/)
  assert.match(developmentHtml, /window\.weworkElectronFiles/)
  assert.match(developmentHtml, /window\.location\.reload/)
})

test('does not poll for application builds outside Electron', () => {
  const intervals = []
  runDevelopmentReloadScript({
    buildId: 'build-1',
    intervals,
    window: { location: { reload: () => assert.fail('unexpected reload') } },
  })

  assert.deepEqual(intervals, [])
})

test('attempts to reload each completed build only once when loading fails', async () => {
  const intervals = []
  const responses = ['build-2', 'build-2', 'build-3', 'build-3']
  let reloads = 0
  runDevelopmentReloadScript({
    buildId: 'build-1',
    intervals,
    window: {
      location: {
        reload: () => {
          reloads += 1
        },
      },
      weworkElectronFiles: {},
    },
    fetch: async () => ({
      headers: { get: () => responses.shift() ?? null },
    }),
  })

  assert.equal(intervals.length, 1)
  await intervals[0]()
  await intervals[0]()
  assert.equal(reloads, 1)

  await intervals[0]()
  await intervals[0]()
  assert.equal(reloads, 2)
})

test('disables application asset caching while development hot reload is active', () => {
  assert.equal(
    weworkAssetCacheControl('assets/main-Cj_fgQl9.js', {}),
    'public, max-age=31536000, immutable'
  )
  assert.equal(
    weworkAssetCacheControl('assets/main-Cj_fgQl9.js', { WEWORK_APP_HOT_RELOAD: '1' }),
    'no-store'
  )
})

test('revalidates stable plugin entry points via ETag across reloads and packaged builds', async () => {
  assert.equal(weworkAssetCacheControl('plugins/wework-ui-core-apps.js', {}), 'no-cache')
  assert.equal(
    weworkAssetCacheControl('plugins/wework-ui-core-apps.js', { WEWORK_APP_HOT_RELOAD: '1' }),
    'no-store'
  )
  assert.equal(matchesIfNoneMatch('W/"abc"', 'W/"abc"'), true)
  assert.equal(matchesIfNoneMatch('"other", "abc"', 'W/"abc"'), true)
  assert.equal(matchesIfNoneMatch('*', 'W/"abc"'), true)
  assert.equal(matchesIfNoneMatch('W/"def"', 'W/"abc"'), false)
  assert.equal(matchesIfNoneMatch(undefined, 'W/"abc"'), false)

  const directory = await mkdtemp(join(tmpdir(), 'wework-app-plugin-etag-'))
  try {
    await writeFile(join(directory, 'index.html'), '<html></html>')
    await mkdir(join(directory, 'plugins'), { recursive: true })
    const pluginPath = join(directory, 'plugins/wework-ui-core-apps.js')
    await writeFile(pluginPath, 'export default "build-1"\n')

    const first = await requestAsset(
      '/wework/app/plugins/wework-ui-core-apps.js?wework-build=sha1',
      {},
      { webRoot: directory, environment: {} }
    )
    assert.equal(first.status, 200)
    assert.equal(first.headers['cache-control'], 'no-cache')
    assert.match(first.headers.etag, /^W\/"[0-9a-f]{32}"$/)
    assert.equal(first.body, 'export default "build-1"\n')

    const revalidated = await requestAsset(
      '/wework/app/plugins/wework-ui-core-apps.js?wework-build=sha1',
      { 'if-none-match': first.headers.etag },
      { webRoot: directory, environment: {} }
    )
    assert.equal(revalidated.status, 304)
    assert.equal(revalidated.headers['cache-control'], 'no-cache')
    assert.equal(revalidated.headers.etag, first.headers.etag)
    assert.equal(revalidated.body, '')

    await writeFile(pluginPath, 'export default "build-2-updated"\n')
    const upgraded = await requestAsset(
      '/wework/app/plugins/wework-ui-core-apps.js?wework-build=sha1',
      { 'if-none-match': first.headers.etag },
      { webRoot: directory, environment: {} }
    )
    assert.equal(upgraded.status, 200)
    assert.notEqual(upgraded.headers.etag, first.headers.etag)
    assert.equal(upgraded.body, 'export default "build-2-updated"\n')

    const hotReload = await requestAsset(
      '/wework/app/plugins/wework-ui-core-apps.js',
      { 'if-none-match': upgraded.headers.etag },
      { webRoot: directory, environment: { WEWORK_APP_HOT_RELOAD: '1' } }
    )
    assert.equal(hotReload.status, 200)
    assert.equal(hotReload.headers['cache-control'], 'no-store')
    assert.equal(hotReload.headers.etag, undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('cold stable asset loads and concurrent misses read and hash the file only once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-app-etag-dedupe-'))
  try {
    const assetPath = join(directory, 'stable.js')
    await writeFile(assetPath, 'export const version = 1;\n')
    let readCalls = 0
    let releaseRead
    const readStarted = new Promise(resolve => {
      releaseRead = resolve
    })
    let finishRead
    const gate = new Promise(resolve => {
      finishRead = resolve
    })
    const readAssetFile = async path => {
      readCalls += 1
      releaseRead()
      await gate
      return readFile(path)
    }
    const firstPromise = requestAsset(
      '/wework/app/stable.js',
      {},
      { webRoot: directory, environment: {}, readAssetFile }
    )
    await readStarted
    const secondPromise = requestAsset(
      '/wework/app/stable.js',
      {},
      { webRoot: directory, environment: {}, readAssetFile }
    )
    finishRead()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(readCalls, 1)
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(first.body, 'export const version = 1;\n')
    assert.equal(second.body, 'export const version = 1;\n')
    assert.equal(first.headers.etag, second.headers.etag)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reads the current application assets and build id for every page injection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-app-hot-reload-'))
  const indexPath = join(directory, 'index.html')
  const buildIdPath = join(directory, '.wework-build-id')

  try {
    await writeFile(
      indexPath,
      '<html><head><script type="module" src="/assets/first.js"></script></head></html>'
    )
    await writeFile(buildIdPath, 'build-1\n')
    const firstInjection = weworkIndexInjection({ WEWORK_APP_HOT_RELOAD: '1' }, indexPath)

    await writeFile(
      indexPath,
      '<html><head><script type="module" src="/assets/second-build.js"></script></head></html>'
    )
    const unpublishedInjection = weworkIndexInjection({ WEWORK_APP_HOT_RELOAD: '1' }, indexPath)
    await writeFile(buildIdPath, 'build-2\n')
    const secondInjection = weworkIndexInjection({ WEWORK_APP_HOT_RELOAD: '1' }, indexPath)

    assert.match(firstInjection[0].html, /first\.js/)
    assert.match(firstInjection[2].html, /"build-1"/)
    assert.match(unpublishedInjection[0].html, /second-build\.js/)
    assert.match(unpublishedInjection[2].html, /"build-1"/)
    assert.match(secondInjection[0].html, /second-build\.js/)
    assert.match(secondInjection[2].html, /"build-2"/)
    assert.notEqual(firstInjection[2].html, secondInjection[2].html)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function runDevelopmentReloadScript({ buildId, fetch, intervals, window }) {
  const html = injectDevelopmentReload(
    '<html><head></head><body></body></html>',
    { WEWORK_APP_HOT_RELOAD: '1' },
    buildId
  )
  const script = html.match(/<script>(.*)<\/script>/s)?.[1]
  assert.ok(script)
  vm.runInNewContext(script, {
    fetch,
    setInterval: callback => {
      intervals.push(callback)
    },
    window,
  })
}

async function requestAsset(url, headers, options, method = 'GET') {
  let status = null
  let responseHeaders = {}
  const chunks = []
  const response = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      callback()
    },
  })
  response.writeHead = (code, headerMap = {}) => {
    status = code
    responseHeaders = Object.fromEntries(
      Object.entries(headerMap).map(([key, value]) => [key.toLowerCase(), value])
    )
  }
  const finished = new Promise((resolveFinish, rejectFinish) => {
    response.once('finish', resolveFinish)
    response.once('error', rejectFinish)
  })
  await serveWeworkApp({ method, url, headers }, response, options)
  await finished
  return {
    status,
    headers: responseHeaders,
    body: Buffer.concat(chunks).toString('utf8'),
  }
}
