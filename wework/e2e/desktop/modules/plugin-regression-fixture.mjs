import assert from 'node:assert/strict'
import { open, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fetchLocalRuntime } from './runtime-request.mjs'

export const testId = value => `[data-testid="${value}"]`

export async function until(read, accept, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const result = await read()
    if (accept(result)) return result
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (Date.now() < deadline)
  throw new Error(message)
}

/** Start at the current end of the log and consume only newly completed lines. */
export async function observePluginLog(path) {
  let file = await open(path, 'r')
  let offset = (await file.stat()).size
  let remainder = ''
  const buffer = Buffer.alloc(64 * 1024)
  const read = async () => {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    offset += bytesRead
    const lines = (remainder + buffer.toString('utf8', 0, bytesRead)).split('\n')
    remainder = lines.pop().slice(-512)
    if (bytesRead < buffer.length) {
      const current = await stat(path)
      const opened = await file.stat()
      if (current.ino !== opened.ino || current.dev !== opened.dev || current.size < offset) {
        await file.close()
        file = await open(path, 'r')
        offset = 0
        remainder = ''
      }
    }
    return lines
  }
  return { read, close: () => file.close() }
}

export async function expectPluginLog(path, text, trigger, timeoutMs = 10_000) {
  const log = await observePluginLog(path)
  try {
    await trigger()
    await until(
      log.read,
      lines => lines.some(line => line.includes(text)),
      `Missing ${text} in ${path}`,
      timeoutMs
    )
  } finally {
    await log.close()
  }
}

export async function pluginApi(cloud, path, method = 'GET', { signal } = {}) {
  const timeout = AbortSignal.timeout(method === 'POST' ? 180_000 : 10_000)
  const response = await fetch(`${cloud.backendUrl}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${cloud.authToken}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  assert.ok(response.ok, `${method} ${path.split('?')[0]}: HTTP ${response.status}`)
  return response.status === 204 ? null : response.json()
}

export async function accountPlugin(cloud, slug) {
  return (await pluginApi(cloud, '/plugins/installed')).items.find(
    item => item.spec.source.pluginKey === slug
  )
}

export async function materializedPlugin(home, installedId) {
  let manifest
  try {
    manifest = JSON.parse(await readFile(resolve(home, 'capabilities/manifest-v2.json'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  return (
    Object.values(manifest.plugins ?? {}).find(
      plugin => Number(plugin.installed_plugin_id) === Number(installedId) && plugin.managed
    ) ?? null
  )
}

export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// A retained detail or settings page has its own route. Return to the catalog
// before leaving so reopening Plugins selects the same workspace.
export async function returnToPluginCatalog(control) {
  const back = [testId('plugin-management-back-button'), testId('plugin-detail-back-button')].join(
    ', '
  )
  if (!Number(await control.command('getElementCount', back, { visible: true }))) return
  await control.command('clickWhenEnabled', back, { visible: true })
  await control.command('waitFor', testId('plugins-search-input'), { visible: true })
}

export async function openPlugin(control, fixture, distribution = 'all') {
  await control.command('clickWhenEnabled', testId('plugins-button'), { visible: true })
  await control.command('clickIfPresent', testId('plugin-detail-back-button'))
  await control.command('waitFor', testId('plugins-search-input'), { visible: true })
  await control.command('click', testId(`plugins-distribution-tab-${distribution}`))
  await control.command('fill', testId('plugins-search-input'), { value: fixture.slug })
}

export async function uninstallInUi(control, fixture) {
  await openPlugin(control, fixture)
  // A concurrent automatic update replaces this menu with its progress status.
  await control.command(
    'clickWhenEnabled',
    testId(`plugin-marketplace-actions-${fixture.pluginId}`),
    {
      visible: true,
    }
  )
  await control.command('click', testId(`plugin-marketplace-uninstall-${fixture.pluginId}`))
  const startedAt = Date.now()
  await control.command('clickWhenEnabled', testId('plugin-uninstall-confirm-button'))
  return startedAt
}

export async function assertInstallButton(control, fixture, timeoutMs = 10_000) {
  // The pending status span intentionally shares this test ID. Wait for the
  // actual actionable button, not just the disappearance of the installed row.
  const selector = `button${testId(`plugin-marketplace-install-${fixture.pluginId}`)}:not(:disabled)`
  const label = await control.command('waitFor', selector, { enabled: true, timeoutMs })
  assert.match(label.trim(), /^(Install|安装)$/)
}

export async function inventory(control, timeoutMs) {
  return JSON.parse(
    await control.command('getComposerPluginInventoryDiagnostics', 'body', { timeoutMs })
  )
}

export async function completedApiResourceTimings(control, path) {
  assert.ok(path.startsWith('/api/') && !/[?#]/.test(path), 'Expected an API pathname')
  const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  assert.ok(Number.isFinite(snapshot.timeOrigin), 'Missing renderer performance time origin')
  return snapshot.network
    .filter(
      resource =>
        ['fetch', 'xmlhttprequest'].includes(resource.initiatorType) && resource.path === path
    )
    .map(resource => {
      const marker = resource.serverTiming?.find(timing => timing.name === 'wework-e2e-response')
      return {
        path,
        startedAt: snapshot.timeOrigin + resource.startTime,
        completedAt: snapshot.timeOrigin + resource.startTime + resource.duration,
        durationMs: resource.duration,
        ...(marker ? { responseTimingId: marker.description } : {}),
      }
    })
}

export async function requestPluginExecutor(control, method, params = {}, options = {}) {
  const origin = await control.command('getLocationOrigin', 'body')
  const defaultTimeoutMs = method === 'executor.plugins.local_sync' ? 305_000 : 10_000
  const response = await fetchLocalRuntime(control, `${origin}/wework/executor/v1/rpc`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ id: options.requestId ?? 'plugin-regression', method, params }),
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
  })
  return { status: response.status, payload: await response.json() }
}

const pickerMenu = testId('composer-plugin-picker')
const pickerButton = testId('composer-plugin-picker-button')

export async function openComposerPluginPicker(control) {
  if (Number(await control.command('getElementCount', pickerMenu, { visible: true }))) return
  await control.command('waitFor', pickerButton, { visible: true, enabled: true, stableMs: 250 })
  const expanded = await control.command('getAttribute', pickerButton, {
    value: 'aria-expanded',
    visible: true,
  })
  if (expanded !== 'true')
    await control.command('clickWhenEnabled', pickerButton, { visible: true })
  await control.command('waitFor', pickerMenu, { visible: true })
}

export async function closeComposerPluginPicker(control) {
  if (!Number(await control.command('getElementCount', pickerMenu, { visible: true }))) return
  // Deliver Escape inside the active combobox, not a retained task's trigger.
  await control.command('press', pickerMenu + ' ' + testId('composer-plugin-picker-search'), {
    key: 'Escape',
  })
  await control.command('waitFor', pickerMenu, { visible: false })
}

export async function assertSharedPluginInventory(control, slug, accept, timeoutMs = 10_000) {
  let lastState = null
  try {
    return await until(
      async () => {
        lastState = await inventory(control, timeoutMs)
        return lastState
      },
      state => accept(state.sharedInventory.installedPlugins.find(item => item.pluginKey === slug)),
      `Shared installation did not reach the expected state for ${slug}`,
      timeoutMs
    )
  } catch (error) {
    throw new Error(
      `${error.message}; sharedInventory=${JSON.stringify(lastState?.sharedInventory ?? null)} ` +
        `installedPlugins=${JSON.stringify(lastState?.installedPlugins ?? null)}`
    )
  }
}

export async function assertComposerPluginPickerEntry(control, slug, present, timeoutMs = 10_000) {
  const menu = testId('composer-plugin-picker')
  const entryId = `composer-plugin-picker-item-plugin:${slug}`
  const entry = `${menu} ${testId(entryId)}`
  await control.command('fill', `${menu} ${testId('composer-plugin-picker-search')}`, {
    value: slug,
  })
  if (present) {
    await control.command('waitFor', entry, { visible: true, enabled: true, timeoutMs })
    assert.equal(Number(await control.command('getElementCount', entry, { visible: true })), 1)
  } else {
    await until(
      async () => JSON.parse(await control.command('snapshot', menu, { timeoutMs })),
      picker => {
        assert.ok(!picker.testIds.includes('composer-plugin-picker-error'), 'Picker catalog failed')
        return (
          !picker.testIds.includes('composer-plugin-picker-loading') &&
          !picker.testIds.includes(entryId) &&
          (picker.testIds.includes('composer-plugin-picker-empty') ||
            picker.testIds.some(id => id.startsWith('composer-plugin-picker-item-')))
        )
      },
      `Picker did not settle without the exact plugin ${slug}`,
      timeoutMs
    )
    assert.equal(Number(await control.command('getElementCount', entry, { visible: true })), 0)
  }
}

export async function assertInventory(control, slug, present, timeoutMs = 10_000) {
  await assertSharedPluginInventory(control, slug, member => Boolean(member) === present, timeoutMs)
  await assertComposerPluginPicker(control, slug, present, timeoutMs)
}

export async function assertComposerPluginPicker(control, slug, present, timeoutMs = 10_000) {
  const isVisible = async id =>
    Number(await control.command('getElementCount', testId(id), { visible: true })) > 0
  const open = await isVisible('composer-plugin-picker')
  const switchFromPlugins = !open && !(await isVisible('composer-plugin-picker-button'))
  if (switchFromPlugins) {
    assert.ok(await isVisible('plugins-workspace'), 'Expected the current composer or Plugins page')
    await control.command('click', testId('new-chat-button'))
  }
  if (!open) await openComposerPluginPicker(control)
  await assertComposerPluginPickerEntry(control, slug, present, timeoutMs)
  if (!open) await closeComposerPluginPicker(control)
  if (switchFromPlugins) {
    await control.command('click', testId('plugins-button'), { visible: true })
    await control.command('waitFor', testId('plugins-workspace'), { visible: true, timeoutMs })
  }
}

export async function assertSurfaces(control, fixture, present, timeoutMs = 10_000) {
  assert.ok(
    Number.isSafeInteger(fixture.installedId) && fixture.installedId > 0,
    'Fixture installedId must be a positive safe integer'
  )
  await assertSharedPluginInventory(
    control,
    fixture.slug,
    member => Boolean(member) === present,
    timeoutMs
  )
  await control.command('click', testId('plugins-manage-button'))
  await control.command(
    'waitFor',
    `${testId('plugin-management-installed-list')}, ${testId('plugin-management-empty-state')}`
  )
  const manager = JSON.parse(
    await control.command('snapshot', testId('plugin-management-page-content'))
  )
  assert.equal(
    manager.testIds.includes(`installed-plugin-row-${fixture.installedId}`),
    present,
    'Manager disagrees with account membership'
  )
  await control.command('click', testId('new-chat-button'))
  await openComposerPluginPicker(control)
  await assertComposerPluginPickerEntry(control, fixture.slug, present, timeoutMs)
  await closeComposerPluginPicker(control)
}

export async function installFixture(cloud, control, slug, deviceId, timeoutMs, providedRelease) {
  const release =
    providedRelease ??
    (await cloud.publishPluginRelease({
      slug,
      version: '1.0.0',
      skills: { [slug]: `Use ${slug} for desktop regression verification` },
    }))
  await pluginApi(
    cloud,
    `/plugins/marketplace/${release.pluginId}/install?device_id=${encodeURIComponent(deviceId)}`,
    'POST'
  )
  const installed = await accountPlugin(cloud, slug)
  assert.ok(installed, 'Real install did not create account membership')
  const fixture = { ...release, slug, installedId: Number(installed.metadata.labels.id) }
  await openPlugin(control, fixture)
  await control.command('clickWhenEnabled', testId('plugins-refresh-button'))
  await control.command('waitFor', testId(`plugin-marketplace-actions-${fixture.pluginId}`), {
    timeoutMs,
  })
  // Composer plugin catalogs load on demand. Exercise the real picker path
  // before asserting that the installed plugin reached the composer projection.
  await control.command('click', testId('new-chat-button'))
  await openComposerPluginPicker(control)
  await assertComposerPluginPickerEntry(control, slug, true, timeoutMs)
  await closeComposerPluginPicker(control)
  return fixture
}
