// @vitest-environment node

import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import { initializeSettingsPage } from '../resources/bundled-plugins/wework-personal/plugins/wework-web-search-builtin/scripts/settings-client.mjs'
import { startSettings } from '../resources/bundled-plugins/wework-personal/plugins/wework-web-search-builtin/scripts/settings.mjs'

const execute = promisify(execFile)
const weworkRoot = fileURLToPath(new URL('..', import.meta.url))
const name = 'wework-web-search-builtin'
const marketplaceRoot = join(weworkRoot, 'resources/bundled-plugins/wework-personal')
const sourceRoot = join(marketplaceRoot, 'plugins', name)

test('bundled search plugin is independently runnable with private configuration and real protocol contracts', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'wework-search-bundle-'))
  const pluginRoot = join(temporary, 'plugin')
  const allowed = new Set([
    'PATH',
    'LANG',
    'LC_ALL',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
  ])
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key)))
  try {
    const codex = JSON.parse(
      await readFile(join(marketplaceRoot, '.agents/plugins/marketplace.json'), 'utf8')
    ).plugins.find(plugin => plugin.name === name)
    const claude = JSON.parse(
      await readFile(join(marketplaceRoot, '.claude-plugin/marketplace.json'), 'utf8')
    ).plugins.find(plugin => plugin.name === name)
    expect(codex.policy.installation).toBe('INSTALLED_BY_DEFAULT')
    expect(codex.source.path).toBe(`./plugins/${name}`)
    expect(claude.source).toBe(codex.source.path)

    // Importing a plugin must not depend on another installed plugin or repository files.
    await cp(sourceRoot, pluginRoot, { recursive: true })
    const configuration = JSON.parse(
      await readFile(join(pluginRoot, 'wework.configuration.json'), 'utf8')
    )
    expect(configuration.mode).toBe('interactive')
    const { stdout } = await execute(
      process.execPath,
      [
        '--test',
        '--test-reporter=tap',
        'tests/config.test.mjs',
        'scripts/settings.test.mjs',
        'tests/runtime.test.mjs',
      ],
      {
        cwd: pluginRoot,
        env: {
          ...env,
          HOME: temporary,
          USERPROFILE: temporary,
          WEWORK_SEARCH_CONFIG: join(temporary, 'config.json'),
        },
        timeout: 25_000,
        maxBuffer: 1024 * 1024,
      }
    )
    expect(stdout).toMatch(/# fail 0\b/)
    expect(stdout).toMatch(/# skipped 0\b/)
    expect(Number(stdout.match(/# tests (\d+)/)?.[1])).toBeGreaterThan(0)
    await execute(process.execPath, ['scripts/vendor-plugin-settings.mjs', '--check'], {
      cwd: weworkRoot,
      env,
      timeout: 5000,
    })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}, 30_000)

function observeSettings(window, predicate, description, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const observer = new window.MutationObserver(check)
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Search settings did not ${description}.`))
    }, 5000)
    function cleanup() {
      clearTimeout(timer)
      observer.disconnect()
      signal?.removeEventListener('abort', abort)
    }
    function abort() {
      cleanup()
      reject(new Error(`Search settings observation cancelled: ${description}.`))
    }
    function check() {
      if (!predicate()) return
      cleanup()
      resolve()
    }
    observer.observe(window.document, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    else check()
  })
}

async function waitForSearchEvent(promise, description, { signal } = {}) {
  let timer
  let abort
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Search settings did not ${description}.`)), 3000)
      }),
      new Promise((_, reject) => {
        abort = () => reject(new Error(`Search settings observation cancelled: ${description}.`))
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

async function withSearchObservations(observe, act) {
  const controller = new AbortController()
  const pending = Promise.all(observe(controller.signal))
  try {
    act()
    await pending
  } finally {
    controller.abort()
    await pending.catch(() => {})
  }
}

async function withSettingsPage(run, configuration) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-search-settings-dom-'))
  const filename = join(directory, 'config.json')
  const initial = configuration ?? {
    version: 1,
    default_provider: 'primary',
    providers: {
      primary: {
        name: 'Primary search',
        adapter: 'generic_json',
        base_url: 'https://search.example.org/search',
        auth: { mode: 'none' },
        request: { query_param: 'q', limit_param: 'limit' },
        response: {
          items_path: 'results',
          fields: { title: 'title', url: 'url', snippet: 'snippet' },
        },
      },
    },
  }
  const original = JSON.stringify(initial)
  let address
  let outcome
  let dom
  try {
    await writeFile(filename, original, { mode: 0o600 })
    let opened
    const ready = new Promise(resolve => {
      opened = resolve
    })
    outcome = startSettings({ openBrowser: opened, timeoutMs: 15_000, configFile: filename })
    address = new URL(
      await Promise.race([
        ready,
        outcome.then(() => {
          throw new Error('Search settings closed before opening.')
        }),
      ])
    )
    async function reopen({ reload = false } = {}) {
      const pageUrl = reload ? dom.window.location.href : address.href
      const retained = reload
        ? Object.fromEntries(
            Array.from({ length: dom.window.sessionStorage.length }, (_, index) => {
              const key = dom.window.sessionStorage.key(index)
              return [key, dom.window.sessionStorage.getItem(key)]
            })
          )
        : {}
      if (reload) dom.window.dispatchEvent(new dom.window.Event('pagehide'))
      const response = await fetch(pageUrl)
      expect(response.status).toBe(200)
      dom?.window.close()
      dom = new JSDOM(await response.text(), { url: pageUrl, runScripts: 'outside-only' })
      for (const [key, value] of Object.entries(retained)) {
        dom.window.sessionStorage.setItem(key, value)
      }
      dom.window.fetch = (route, options = {}) => {
        const headers = new Headers(options.headers)
        headers.set('Origin', address.origin)
        return fetch(new URL(route, address), { ...options, headers })
      }
      await initializeSettingsPage(dom.window)
      return { window: dom.window, field: id => dom.window.document.getElementById(id) }
    }
    await run({ ...(await reopen()), reopen, filename, directory, original })
  } finally {
    if (address) {
      await fetch(new URL('/api/cancel', address), {
        method: 'POST',
        headers: {
          Origin: address.origin,
          'Content-Type': 'application/json',
          'X-Search-Settings-Token': address.hash.slice(1),
        },
        body: '{}',
      }).catch(() => {})
    }
    if (outcome) await outcome
    dom?.window.close()
    await rm(directory, { recursive: true, force: true })
  }
}

function editField(window, field, id, value, event = 'input') {
  field(id).value = value
  field(id).dispatchEvent(new window.Event(event, { bubbles: true }))
}

test('search settings preserve invalid drafts and keep saved credentials write-only across reopening', async () => {
  await withSettingsPage(
    async ({ window, field, reopen, filename, original }) => {
      const initial = JSON.parse(original)
      const key = 'SYNTHETIC-SEARCH-HEADER-CREDENTIAL'
      editField(window, field, 'base_url', 'ftp://search.example.org/search')
      const invalidUrl = observeSettings(
        window,
        () => field('base_url').getAttribute('aria-invalid') === 'true' && !field('save').disabled,
        'associate the endpoint error with its persistent hint'
      )
      field('save').click()
      await invalidUrl
      expect(field('base_url').getAttribute('aria-describedby')).toBe('url-hint status')
      editField(window, field, 'base_url', 'https://search.example.org/search')
      expect(field('base_url').hasAttribute('aria-invalid')).toBe(false)
      expect(field('base_url').getAttribute('aria-describedby')).toBe('url-hint')

      editField(window, field, 'auth_mode', 'header', 'change')
      const missingKey = observeSettings(
        window,
        () => field('api_key').getAttribute('aria-invalid') === 'true' && !field('save').disabled,
        'associate a missing credential with its persistent hint'
      )
      field('save').click()
      await missingKey
      expect(field('api_key').getAttribute('aria-describedby')).toBe('key-hint status')
      field('add').click()
      expect(field('api_key').getAttribute('aria-describedby')).toBe('key-hint')
      editField(window, field, 'profile', 'primary', 'change')
      expect(field('api_key').hasAttribute('aria-invalid')).toBe(false)
      expect(field('api_key').getAttribute('aria-describedby')).toBe('key-hint')
      editField(window, field, 'auth_header', 'Authorization')
      editField(window, field, 'api_key', key)
      editField(window, field, 'name', 'Updated primary')
      editField(window, field, 'extra_params', '{"format":')
      field('advanced').open = false
      const invalid = observeSettings(
        window,
        () =>
          field('extra_params').getAttribute('aria-invalid') === 'true' &&
          field('advanced').open &&
          window.document.activeElement === field('extra_params') &&
          !field('save').disabled,
        'focus invalid JSON and retain the unsaved profile'
      )
      field('save').click()
      await invalid
      expect(field('api_key').value).toBe(key)
      expect(field('name').value).toBe('Updated primary')
      expect(await readFile(filename, 'utf8')).toBe(original)
      expect(window.document.body.textContent).not.toContain(key)
      expect(field('replace-response-field').hidden).toBe(false)
      expect(field('response-mapping').disabled).toBe(true)
      expect(field('items_path').value).toBe('')

      editField(window, field, 'extra_params', '{"format":"compact","offset":0}')
      editField(window, field, 'query_param', 'search')
      const saved = observeSettings(
        window,
        () => field('api_key').value === '' && !field('save').disabled,
        'save the private credential and clear its input'
      )
      field('save').click()
      await saved
      const config = JSON.parse(await readFile(filename, 'utf8'))
      const provider = config.providers.primary
      expect(provider.name).toBe('Updated primary')
      expect(provider.auth.mode).toBe('header')
      expect(provider.auth.header).toBe('Authorization')
      expect((await readFile(provider.auth.value_file, 'utf8')).trim()).toBe(key)
      expect(JSON.stringify(config)).not.toContain(key)
      expect(provider.request.extra_params).toEqual({ format: 'compact', offset: 0 })
      expect(provider.request.query_param).toBe('search')
      expect(provider.response).toEqual(initial.providers.primary.response)
      expect(field('api_key').getAttribute('aria-describedby')).toBe('key-hint')
      expect(field('base_url').getAttribute('aria-describedby')).toBe('url-hint')

      const reopened = await reopen({ reload: true })
      expect(reopened.field('profile').value).toBe('primary')
      expect(reopened.window.location.hash).toBe('')
      expect(reopened.field('api_key').value).toBe('')
      expect(reopened.field('name').value).toBe('Updated primary')
      expect(reopened.field('auth_mode').value).toBe('header')
      expect(reopened.window.document.body.textContent).not.toContain(key)
      editField(reopened.window, reopened.field, 'name', 'Reopened primary')
      const resaved = observeSettings(
        reopened.window,
        () =>
          !reopened.field('save').disabled &&
          /Reopened primary/.test(reopened.field('profile').selectedOptions[0]?.textContent ?? ''),
        'save a reopened profile while retaining its credential'
      )
      reopened.field('save').click()
      await resaved
      const updated = JSON.parse(await readFile(filename, 'utf8')).providers.primary
      expect(updated.name).toBe('Reopened primary')
      expect(updated.auth.value_file).toBe(provider.auth.value_file)
      expect((await readFile(updated.auth.value_file, 'utf8')).trim()).toBe(key)
      expect(JSON.stringify({ ...reopened.window.sessionStorage })).not.toContain(key)

      reopened.field('replace_response').click()
      expect(reopened.field('response-mapping').disabled).toBe(false)
      expect(reopened.field('items_path').value).toBe('results')
      editField(reopened.window, reopened.field, 'items_path', 'replacement.items')
      reopened.field('discard').click()
      expect(reopened.field('replace_response').checked).toBe(false)
      expect(reopened.field('response-mapping').disabled).toBe(true)
      expect(JSON.parse(await readFile(filename, 'utf8')).providers.primary.response).toEqual(
        initial.providers.primary.response
      )

      reopened.field('replace_response').click()
      editField(reopened.window, reopened.field, 'items_path', 'replacement.items')
      reopened.field('add').click()
      editField(reopened.window, reopened.field, 'profile', 'primary', 'change')
      expect(reopened.field('replace_response').checked).toBe(true)
      expect(reopened.field('response-mapping').disabled).toBe(false)
      expect(reopened.field('items_path').value).toBe('replacement.items')
      const replaced = observeSettings(
        reopened.window,
        () => reopened.field('replace-response-field').hidden && !reopened.field('save').disabled,
        'replace only the explicitly selected redacted mapping after restoring a draft'
      )
      reopened.field('save').click()
      await replaced
      const replacedProfile = JSON.parse(await readFile(filename, 'utf8')).providers.primary
      expect(replacedProfile.response).toEqual({
        items_path: 'replacement.items',
        fields: { title: 'title', url: 'url', snippet: 'snippet' },
      })
      expect(replacedProfile.request).toEqual(updated.request)
      const cancelled = observeSettings(
        reopened.window,
        () =>
          reopened.field('cancel').disabled &&
          /closed|已关闭/.test(reopened.field('status').textContent),
        'clear the retained session authentication after explicit cancellation'
      )
      reopened.field('cancel').click()
      await cancelled
      expect(reopened.window.sessionStorage.getItem('wework-web-search-settings-token')).toBeNull()
    },
    {
      version: 1,
      default_provider: 'primary',
      providers: {
        primary: {
          name: 'Primary search',
          adapter: 'generic_json',
          base_url: 'https://search.example.org/search',
          auth: { mode: 'none' },
          request: { query_param: 'q', limit_param: 'limit' },
          response: {
            items_path: 'data.hits',
            fields: { title: 'name', url: 'link', snippet: 'description' },
            private_token: 'SYNTHETIC-PRIVATE-MAPPING',
          },
        },
      },
    }
  )
}, 10_000)

test('search settings clear stale results after a real HTTP timeout and cancel an in-flight search', async () => {
  let started
  let aborted
  let timeoutStarted
  let timeoutAborted
  const requestStarted = new Promise(resolve => {
    started = resolve
  })
  const requestAborted = new Promise(resolve => {
    aborted = resolve
  })
  const timeoutRequestStarted = new Promise(resolve => {
    timeoutStarted = resolve
  })
  const timeoutRequestAborted = new Promise(resolve => {
    timeoutAborted = resolve
  })
  const sockets = new Set()
  const server = createServer((request, response) => {
    const query = new URL(request.url, 'http://localhost').searchParams.get('q')
    if (query === 'success') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          results: [
            {
              title: 'Earlier successful result',
              url: 'https://example.org/earlier',
              content: 'Earlier query',
            },
          ],
        })
      )
      return
    }
    response.once('close', () => {
      if (!response.writableEnded) (query === 'timeout' ? timeoutAborted : aborted)()
    })
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.flushHeaders()
    if (query === 'timeout') timeoutStarted()
    else started()
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await withSettingsPage(
      async ({ window, field, reopen, filename }) => {
        // This protocol integration check uses a real local HTTP transport.
        editField(window, field, 'test_query', 'success')
        await withSearchObservations(
          signal => [
            observeSettings(
              window,
              () => field('results').querySelector('a') && !field('test').disabled,
              'render the successful query result before the next test',
              { signal }
            ),
          ],
          () => field('test').click()
        )
        expect(field('results').querySelector('a').href).toBe('https://example.org/earlier')

        editField(window, field, 'test_query', 'timeout')
        await withSearchObservations(
          signal => [
            observeSettings(
              window,
              () => field('status').dataset.error === 'true' && !field('test').disabled,
              'report the second query timeout without retaining the earlier links',
              { signal }
            ),
            waitForSearchEvent(timeoutRequestStarted, 'start the timeout query upstream', {
              signal,
            }),
            waitForSearchEvent(timeoutRequestAborted, 'abort the timed-out upstream response', {
              signal,
            }),
          ],
          () => {
            field('test').click()
            expect(field('results').children.length).toBe(0)
          }
        )
        expect(field('status').textContent).toMatch(/timed out|超时/)
        expect(field('results').children.length).toBe(0)

        // A separate persisted deadline prevents timeout from satisfying cancellation.
        editField(window, field, 'timeout_seconds', '30')
        await withSearchObservations(
          signal => [
            observeSettings(
              window,
              () => !field('save').disabled && /saved|已保存/.test(field('status').textContent),
              'save the longer cancellation deadline through the settings API',
              { signal }
            ),
          ],
          () => field('save').click()
        )
        expect(JSON.parse(await readFile(filename, 'utf8')).providers.primary.timeout_seconds).toBe(
          30
        )
        const cancellation = await reopen({ reload: true })
        const cancelField = cancellation.field
        expect(cancelField('timeout_seconds').value).toBe('30')
        editField(cancellation.window, cancelField, 'test_query', 'cancel')
        await withSearchObservations(
          signal => [
            observeSettings(
              cancellation.window,
              () => cancelField('editor').disabled && !cancelField('cancel').disabled,
              'keep cancellation available while a search is running',
              { signal }
            ),
            waitForSearchEvent(requestStarted, 'start the upstream request', { signal }),
          ],
          () => cancelField('test').click()
        )
        await withSearchObservations(
          signal => [
            observeSettings(
              cancellation.window,
              () =>
                cancelField('cancel').disabled &&
                /closed|已关闭/.test(cancelField('status').textContent),
              'close setup when cancellation is requested during search',
              { signal }
            ),
            waitForSearchEvent(
              requestAborted,
              'abort the upstream response before the 30-second deadline',
              { signal }
            ),
          ],
          () => cancelField('cancel').click()
        )
        expect(cancelField('status').dataset.error).toBe('false')
      },
      {
        version: 1,
        default_provider: 'primary',
        providers: {
          primary: {
            name: 'Cancellable local search',
            adapter: 'searxng',
            base_url: `http://127.0.0.1:${server.address().port}/search`,
            auth: { mode: 'none' },
            timeout_seconds: 1,
          },
        },
      }
    )
  } finally {
    const stopped = new Promise(resolve => server.close(resolve))
    for (const socket of sockets) socket.destroy()
    await stopped
  }
}, 10_000)

test('search settings keep multiple provider profiles and a separately selected default after reopening', async () => {
  await withSettingsPage(async ({ window, field, reopen, filename }) => {
    field('add').click()
    editField(window, field, 'id', 'secondary')
    editField(window, field, 'name', 'Secondary search')
    editField(window, field, 'adapter', 'searxng', 'change')
    editField(window, field, 'base_url', 'http://localhost:8080/search')
    editField(window, field, 'max_results', '6')
    const saved = observeSettings(
      window,
      () =>
        field('profile').value === 'secondary' &&
        field('profile').options.length === 2 &&
        !field('save').disabled,
      'save the second provider without replacing the first'
    )
    field('save').click()
    await saved
    expect(JSON.parse(await readFile(filename, 'utf8')).default_provider).toBe('primary')

    const selected = observeSettings(
      window,
      () =>
        field('set-default').disabled &&
        /默认|Default/.test(field('profile').selectedOptions[0]?.textContent ?? ''),
      'select the saved second provider as default'
    )
    field('set-default').click()
    await selected
    const config = JSON.parse(await readFile(filename, 'utf8'))
    expect(config.default_provider).toBe('secondary')
    expect(Object.keys(config.providers)).toEqual(['primary', 'secondary'])
    expect(config.providers.secondary.adapter).toBe('searxng')
    expect(config.providers.secondary.max_results).toBe(6)
    expect(config.providers.primary.adapter).toBe('generic_json')

    const reopened = await reopen()
    expect(reopened.field('profile').value).toBe('secondary')
    editField(reopened.window, reopened.field, 'profile', 'primary', 'change')
    expect(reopened.field('id').value).toBe('primary')
    expect(reopened.field('adapter').value).toBe('generic_json')
    expect(reopened.field('base_url').value).toBe('https://search.example.org/search')
    expect(JSON.parse(await readFile(filename, 'utf8')).default_provider).toBe('secondary')

    editField(reopened.window, reopened.field, 'name', 'Unsaved primary draft')
    editField(reopened.window, reopened.field, 'profile', 'secondary', 'change')
    const retained = observeSettings(
      reopened.window,
      () =>
        reopened.field('profile').value === 'primary' &&
        reopened.field('name').value === 'Unsaved primary draft' &&
        reopened.field('status').dataset.error === 'true',
      'return to another profile with unsaved changes instead of closing setup'
    )
    reopened.field('finish').click()
    await retained
    expect(JSON.parse(await readFile(filename, 'utf8')).providers.primary.name).toBe(
      'Primary search'
    )
    expect(reopened.field('discard').disabled).toBe(false)
    reopened.field('discard').click()
    expect(reopened.field('name').value).toBe('Primary search')
    expect(reopened.field('discard').disabled).toBe(true)
    const finished = observeSettings(
      reopened.window,
      () =>
        reopened.field('finish').disabled &&
        /complete|已完成/.test(reopened.field('status').textContent),
      'finish setup after explicitly discarding the unrelated draft'
    )
    reopened.field('finish').click()
    await finished
    expect(reopened.window.sessionStorage.getItem('wework-web-search-settings-token')).toBeNull()
    expect(JSON.parse(await readFile(filename, 'utf8')).default_provider).toBe('secondary')
  })
}, 10_000)
