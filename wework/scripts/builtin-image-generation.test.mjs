// @vitest-environment node

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import { initializeSettingsPage } from '../resources/bundled-plugins/wework-personal/plugins/wework-image-generation-builtin/scripts/settings-client.mjs'
import { startSettings } from '../resources/bundled-plugins/wework-personal/plugins/wework-image-generation-builtin/scripts/settings.mjs'

const execute = promisify(execFile)
const pluginRoot = fileURLToPath(
  new URL(
    '../resources/bundled-plugins/wework-personal/plugins/wework-image-generation-builtin/',
    import.meta.url
  )
)

test('bundled image plugin passes real stdio, model protocol and local settings contracts', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'wework-image-contract-'))
  const names = [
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
  ]
  const env = Object.fromEntries(
    names.filter(name => process.env[name]).map(name => [name, process.env[name]])
  )
  try {
    const { stdout } = await execute(
      process.execPath,
      ['--test', '--test-reporter=tap', 'scripts/settings.test.mjs', 'tests/runtime.test.mjs'],
      {
        cwd: pluginRoot,
        env: {
          ...env,
          HOME: temporary,
          USERPROFILE: temporary,
          WEWORK_IMAGE_CONFIG: join(temporary, 'config.json'),
        },
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      }
    )
    expect(stdout).toMatch(/# fail 0\b/)
    expect(stdout).toMatch(/# skipped 0\b/)
    expect(Number(stdout.match(/# tests (\d+)/)?.[1])).toBeGreaterThanOrEqual(11)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}, 30_000)

function observeSettings(window, predicate, description) {
  return new Promise((resolve, reject) => {
    const observer = new window.MutationObserver(check)
    const timeout = setTimeout(() => {
      observer.disconnect()
      reject(new Error(`Settings page did not ${description}.`))
    }, 5000)
    function check() {
      if (!predicate()) return
      clearTimeout(timeout)
      observer.disconnect()
      resolve()
    }
    observer.observe(window.document, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    })
    check()
  })
}

async function withSettingsPage(run, configuration) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-image-settings-dom-'))
  const filename = join(directory, 'config.json')
  const previous = process.env.WEWORK_IMAGE_CONFIG
  const initial = configuration ?? {
    version: 1,
    default_provider: 'primary',
    providers: {
      primary: {
        adapter: 'openai-images',
        model: 'fixture-image-model',
        base_url: 'https://example.invalid/v1',
        auth: 'none',
        defaults: { n: 1 },
      },
    },
  }
  const original = JSON.stringify(initial)
  let dom
  let address
  let outcome
  try {
    await writeFile(filename, original, { mode: 0o600 })
    process.env.WEWORK_IMAGE_CONFIG = filename
    let opened
    const ready = new Promise(resolve => {
      opened = resolve
    })
    outcome = startSettings({ openBrowser: opened, timeoutMs: 15_000 })
    address = new URL(
      await Promise.race([
        ready,
        outcome.then(() => {
          throw new Error('Local image settings closed before opening.')
        }),
      ])
    )
    async function reopen() {
      const response = await fetch(address)
      expect(response.status).toBe(200)
      dom?.window.close()
      dom = new JSDOM(await response.text(), { url: address.href, runScripts: 'outside-only' })
      dom.window.fetch = (route, options = {}) => {
        const headers = new Headers(options.headers)
        headers.set('Origin', address.origin)
        return fetch(new URL(route, address), { ...options, headers })
      }
      await initializeSettingsPage(dom.window)
      const field = id => dom.window.document.getElementById(id)
      expect(field('profiles').value).toBe(initial.default_provider)
      return { window: dom.window, field }
    }
    await run({ ...(await reopen()), reopen, filename, directory, original })
  } finally {
    if (address) {
      await fetch(new URL('/api/cancel', address), {
        method: 'POST',
        headers: {
          Origin: address.origin,
          'Content-Type': 'application/json',
          'X-Image-Settings-Token': address.hash.slice(1),
        },
        body: '{}',
      }).catch(() => {})
    }
    if (outcome) await outcome
    dom?.window.close()
    if (previous === undefined) delete process.env.WEWORK_IMAGE_CONFIG
    else process.env.WEWORK_IMAGE_CONFIG = previous
    await rm(directory, { recursive: true, force: true })
  }
}

function editField(window, field, id, value, event = 'input') {
  field(id).value = value
  field(id).dispatchEvent(new window.Event(event, { bubbles: true }))
}

test('settings JSON errors reveal and focus the field without clearing secret drafts or saving', async () => {
  await withSettingsPage(async ({ window, field, filename, directory, original }) => {
    const key = 'SYNTHETIC-UNSAVED-KEY'
    const headers = '{"X-Draft":"SYNTHETIC-HEADER-SECRET"'
    editField(window, field, 'auth', 'bearer', 'change')
    editField(window, field, 'key', key)
    editField(window, field, 'model', 'unsaved-model')
    editField(window, field, 'headers', headers)
    const advanced = field('headers').closest('details')
    advanced.open = false
    const failed = observeSettings(
      window,
      () =>
        field('headers').getAttribute('aria-invalid') === 'true' &&
        advanced.open &&
        window.document.activeElement === field('headers') &&
        !field('save').disabled,
      'reveal and focus the invalid headers JSON field'
    )
    field('save').click()
    await failed

    expect(field('message').textContent).toMatch(/JSON/)
    expect(field('message').classList.contains('error')).toBe(true)
    expect(window.document.body.textContent).not.toContain(key)
    expect(window.document.body.textContent).not.toContain('SYNTHETIC-HEADER-SECRET')
    expect(field('key').value).toBe(key)
    expect(field('headers').value).toBe(headers)
    expect(field('model').value).toBe('unsaved-model')
    expect(await readFile(filename, 'utf8')).toBe(original)
    expect(await readdir(directory)).toEqual(['config.json'])
  })
}, 10_000)

test('settings show a real server URL validation error at its field and retain the unsaved draft', async () => {
  await withSettingsPage(async ({ window, field, filename, directory, original }) => {
    const key = 'SYNTHETIC-UNSAVED-KEY'
    const base = 'http://images.example.test/v1?private=SYNTHETIC-URL-SECRET'
    editField(window, field, 'auth', 'bearer', 'change')
    editField(window, field, 'key', key)
    editField(window, field, 'base', base)
    editField(window, field, 'defaults', '{"n":2}')
    const failed = observeSettings(
      window,
      () =>
        field('base').getAttribute('aria-invalid') === 'true' &&
        window.document.activeElement === field('base') &&
        !field('save').disabled,
      'focus the interface URL rejected by the real settings server'
    )
    field('save').click()
    await failed

    expect(field('message').textContent).toMatch(/HTTPS/)
    expect(field('message').classList.contains('error')).toBe(true)
    expect(window.document.body.textContent).not.toContain(key)
    expect(window.document.body.textContent).not.toContain('SYNTHETIC-URL-SECRET')
    expect(field('key').value).toBe(key)
    expect(field('base').value).toBe(base)
    expect(field('defaults').value).toBe('{"n":2}')
    expect(await readFile(filename, 'utf8')).toBe(original)
    expect(await readdir(directory)).toEqual(['config.json'])
  })
}, 10_000)

test('settings reopen safe headers, retain blank fields and focus an invalid default without discarding another service draft', async () => {
  const configuration = {
    version: 1,
    default_provider: 'openai',
    providers: {
      primary: {
        adapter: 'openai-images',
        model: 'fixture-image-model',
        base_url: 'https://example.invalid/v1',
        auth: 'none',
        defaults: { n: 1 },
      },
      openai: {
        adapter: 'openai-images',
        model: 'other-model',
        base_url: 'https://example.invalid/v1',
        api_key_file: '/nonexistent/settings-default-key-must-not-exist',
      },
    },
  }
  await withSettingsPage(async ({ window, field, reopen, filename }) => {
    const headers = { 'X-Client': 'routing-value', 'X-Task-User': '{{user.name}}' }
    const bindings = { 'X-Task-Binding': 'WEGENT_SKILL_USER_NAME' }
    editField(window, field, 'profiles', 'primary', 'change')
    editField(window, field, 'headers', JSON.stringify(headers))
    editField(window, field, 'header-env', JSON.stringify(bindings))
    const save = () => {
      let submitted = false
      const saved = observeSettings(
        window,
        () =>
          submitted &&
          field('message').textContent.includes('已保存此服务') &&
          !field('save').disabled,
        'save the current service using the real settings server'
      )
      submitted = true
      field('save').click()
      return saved
    }
    await save()
    ;({ window, field } = await reopen())
    editField(window, field, 'profiles', 'primary', 'change')
    expect(JSON.parse(field('headers').value)).toEqual(headers)
    expect(JSON.parse(field('header-env').value)).toEqual(bindings)
    expect(field('key').value).toBe('')
    expect(field('auth').value).toBe('none')

    editField(window, field, 'headers', '')
    editField(window, field, 'header-env', '   ')
    await save()
    let stored = JSON.parse(await readFile(filename, 'utf8'))
    expect(stored.providers.primary.headers).toEqual(headers)
    expect(stored.providers.primary.header_env).toEqual(bindings)
    expect(JSON.parse(field('headers').value)).toEqual(headers)
    expect(JSON.parse(field('header-env').value)).toEqual(bindings)

    editField(window, field, 'headers', '{}')
    editField(window, field, 'header-env', '{}')
    await save()
    stored = JSON.parse(await readFile(filename, 'utf8'))
    expect(stored.providers.primary.headers).toEqual({})
    expect(stored.providers.primary.header_env).toEqual({})
    expect(stored.providers.openai).toEqual(configuration.providers.openai)
    const beforeFinish = await readFile(filename, 'utf8')
    const failed = observeSettings(
      window,
      () =>
        field('default').getAttribute('aria-invalid') === 'true' &&
        window.document.activeElement === field('default') &&
        !field('finish').disabled,
      'identify the invalid default provider without blaming the edited service'
    )
    field('finish').click()
    editField(window, field, 'model', 'unsaved-model-during-finish')
    editField(window, field, 'headers', '{"X-Draft":"preserved-draft"}')
    await failed

    expect(field('message').textContent).toContain('默认服务“openai”')
    expect(field('message').textContent).toContain('API Key')
    expect(field('profiles').value).toBe('primary')
    expect(field('id').value).toBe('primary')
    expect(field('auth').value).toBe('none')
    expect(field('auth').getAttribute('aria-invalid')).not.toBe('true')
    expect(field('key').getAttribute('aria-invalid')).not.toBe('true')
    expect(field('model').value).toBe('unsaved-model-during-finish')
    expect(field('headers').value).toBe('{"X-Draft":"preserved-draft"}')
    expect(await readFile(filename, 'utf8')).toBe(beforeFinish)

    editField(window, field, 'default', 'primary', 'change')
    await save()
    const finished = observeSettings(
      window,
      () => field('message').textContent.includes('设置完成，可以关闭此页面'),
      'finish after saving a configured default provider'
    )
    field('finish').click()
    await finished
  }, configuration)
}, 10_000)
