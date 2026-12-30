import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fetchLocalRuntime } from './runtime-request.mjs'
import {
  extractZipFixture,
  createZipFixture,
  extractSingleRootZipFixture,
} from './zip-fixtures.mjs'

export const INSTALLATION_ID = 'dsh-e2e-smoke'
export const IMPORTED_INSTALLATION_ID = 'dsh-e2e-smoke-imported'
export const LEGACY_INSTALLATION_ID = 'dsh-e2e-legacy'
export const CREATED_INSTALLATION_ID = 'dsh-e2e-created'
export const APP_ROUTE = `/app/harness-${INSTALLATION_ID}`
export const MODEL_LABEL = 'Desktop E2E Chat'
export const RECIPIENT_NAME = 'smart-app-e2e-recipient'
export const STRANGER_NAME = 'smart-app-e2e-stranger'
export const USER_PASSWORD = 'smart-app-e2e-password'
export const SMART_APP_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
export const SMART_APP_ALT_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
export const SMART_APP_SCREENSHOT_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
export const SMART_APP_ALT_SCREENSHOT_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='
// Exercise large-entry EOF/backpressure in the real packaged Electron host.
export const ZIP_BACKPRESSURE_CONTENT = Array.from({ length: 4096 }, (_, index) =>
  createHash('sha256').update(String(index)).digest('hex').repeat(4)
).join('\n')

export async function requestJson(baseUrl, token, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const text = await response.text()
  const body = text ? JSON.parse(text) : null
  assert.equal(
    response.ok,
    true,
    `${options.method ?? 'GET'} ${pathname} failed with HTTP ${response.status}: ${text}`
  )
  return body
}

export async function setExperimentalFeatures(control, enabled, uiTimeoutMs) {
  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('waitFor', '[data-testid="general-experimental-features-toggle"]', {
    enabled: true,
    stableMs: 300,
    timeoutMs: uiTimeoutMs,
  })
  const expected = String(enabled)
  if (
    (await control.command('getAttribute', '[data-testid="general-experimental-features-toggle"]', {
      value: 'aria-checked',
    })) !== expected
  ) {
    await control.command('click', '[data-testid="general-experimental-features-toggle"]')
  }
  await control.command(
    'waitFor',
    `[data-testid="general-experimental-features-toggle"][aria-checked="${expected}"]`,
    {
      enabled: true,
      stableMs: 300,
      timeoutMs: uiTimeoutMs,
    }
  )
}

export async function openWorkbenchMenu(control, timeoutMs) {
  const options = { visible: true, timeoutMs }
  await control.command('clickWhenEnabled', '[data-testid="workbench-launcher"]', options)
  await control.command(
    'waitFor',
    '[data-testid="workbench-launcher-menu"] [data-testid="workspace-tab-add-smart-app"]',
    { ...options, text: '管理工作台' }
  )
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="workspace-tab-add-smart-app-experimental-badge"]'
      )
    ),
    0,
    'Workbench management must not be marked experimental'
  )
}

export async function verifyInstalledWorkbenchMenu(control, timeoutMs) {
  await openWorkbenchMenu(control, timeoutMs)
  const menu = '[data-testid="workbench-launcher-menu"]'
  const installed = `workspace-tab-add-smart-app-${INSTALLATION_ID}`
  await control.command('waitFor', `${menu} [data-testid="${installed}"]`, {
    visible: true,
    stableMs: 300,
    timeoutMs,
  })
  const [list, ...entries] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${menu} :is([data-testid="workbench-launcher-list"], [role="menuitem"], [role="separator"])`,
      { value: JSON.stringify({ includeText: true, attributeNames: ['role'] }) }
    )
  )
  const manage = entries.pop()
  const separator = entries.pop()
  assert.equal(list.testId, 'workbench-launcher-list')
  assert.equal(separator?.attributes.role, 'separator')
  assert.equal(manage?.testId, 'workspace-tab-add-smart-app', 'Manage workbenches must be last')
  assert.ok(list.bottom <= separator.top && separator.bottom <= manage.top)
  assert.ok(manage.hitTestVisible, 'Management must be reachable below the workbenches')
  assert.ok(
    entries.some(item => item.testId === installed),
    'Expected the installed workbench'
  )
  for (const item of entries) {
    assert.match(item.testId, /^workspace-tab-add-smart-app-/, 'Only show custom workbenches')
  }
}

export async function waitForElementCount(control, selector, expected, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (Number(await control.command('getElementCount', selector)) === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

export async function waitForManifestPlugin(manifestPath, pluginSpec, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (manifest.plugins?.some(plugin => plugin.spec === pluginSpec)) return manifest
    } catch {
      // The manifest can be temporarily unavailable while the package is being updated.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Smart app manifest did not include ${pluginSpec}`)
}

export async function exportedPackages(downloadsPath) {
  return new Set(
    await readdir(downloadsPath)
      .then(entries => entries.filter(entry => entry.endsWith('.zip')))
      .catch(() => [])
  )
}

export async function waitForNewExport(downloadsPath, before, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const entries = await exportedPackages(downloadsPath)
    const added = [...entries].find(entry => !before.has(entry))
    if (added) return join(downloadsPath, added)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Smart app export success did not create a ZIP in Downloads')
}

export async function waitForMissing(control, selector, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (Number(await control.command('getElementCount', selector)) === 0) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for "${selector}" to disappear`)
}

export async function assertExportedPackage({
  archivePath,
  expectedName,
  expectedVersion,
  extractionPath,
}) {
  assert.ok((await stat(archivePath)).size > 0, 'The exported Smart app ZIP was empty')
  await extractZipFixture(archivePath, extractionPath)
  const manifest = JSON.parse(await readFile(join(extractionPath, 'plugin-manifest.json'), 'utf8'))
  assert.equal(manifest.name, expectedName)
  assert.equal(manifest.version, expectedVersion)
  await rm(archivePath)
}

export async function createHarnessPackage(
  resultDir,
  installationId,
  dshVersion,
  {
    archiveName = installationId,
    version = '0.1.0',
    cordisPatch = '- id: ui-model-selection\n  config:\n    provider: fixture\n    model: fixture\n',
    deliveryFiles = {},
  } = {}
) {
  const packagePath = join(resultDir, `${archiveName}.zip`)
  const root = `harness-e2e-plugin-${installationId}`
  await createZipFixture(packagePath, {
    ...Object.fromEntries(
      Object.entries(deliveryFiles).map(([name, bytes]) => [`${root}/${name}`, bytes])
    ),
    [`${root}/PLUGIN.md`]: '# Harness desktop E2E\n',
    [`${root}/INSTALL.zh-CN.md`]: '# 安装\n',
    [`${root}/plugin-manifest.json`]: JSON.stringify(
      {
        name: installationId,
        displayName: `DSH E2E Smoke ${dshVersion}`,
        version,
        type: 'deepseek-harness-plugin-bundle',
        description: 'Desktop E2E Harness smoke package',
        entry: {
          installPackage: 'packages/bundle/smoke-app',
          profile: 'smoke',
          webUrl: 'http://127.0.0.1:3080/',
        },
        requirements: {
          dsh: dshVersion,
          node: '>=22',
        },
        defaultModel: {
          provider: 'fixture',
          model: 'fixture',
          configPath: '$DSH_HOME/profiles/smoke/cordis.patch.yml',
        },
      },
      null,
      2
    ),
    [`${root}/packages/bundle/smoke-app/package.json`]: JSON.stringify(
      {
        name: '@wework/dsh-e2e-smoke',
        version: '0.1.0',
        type: 'module',
        main: 'lib/index.js',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2
    ),
    [`${root}/packages/bundle/smoke-app/lib/index.js`]: 'export default {}\n',
    [`${root}/packages/bundle/smoke-app/lib/zip-backpressure.txt`]: ZIP_BACKPRESSURE_CONTENT,
    [`${root}/packages/bundle/smoke-app/cordis.patch.yml`]: cordisPatch,
  })
  return packagePath
}

export async function createOfficialSource(resultDir, packagePath) {
  const source = join(resultDir, 'official-smart-app')
  await extractSingleRootZipFixture(packagePath, source)
  await writeFile(
    join(source, 'icon.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
  )
  await writeFile(
    join(source, 'smart-app-marketplace.json'),
    JSON.stringify({
      summary: 'Official desktop E2E Smart app',
      descriptionMd:
        '# DSH E2E Smoke 0.1.0-rc.8\n\n面向现场演示的智能资料处理应用。上传文件后，可以选择工作表与文本列并完成分类。\n\n## 主要能力\n\n- 自动检查文件结构和数据预览\n- 支持自定义分类标签和兜底分类\n- 实时展示处理进度与失败行\n- 保留原始文件并下载处理结果\n\n## 演示建议\n\n准备一个包含文本列的小型文件，使用正向、负向和中性作为标签，快速展示完整流程。',
      tags: ['data_analysis'],
      icon: 'icon.png',
      releaseNotes: 'Initial official E2E release',
      extensions: {
        schemaVersion: 1,
        'com.weibo.internal': { businessOwner: 'desktop-e2e' },
      },
      releaseExtensions: {
        'com.weibo.build': { pipeline: 'desktop-e2e-official' },
      },
    })
  )
  return source
}

export async function createLocalDshPlugin(resultDir) {
  const pluginPath = join(resultDir, 'local-dsh-plugin')
  await mkdir(pluginPath, { recursive: true })
  await writeFile(
    join(pluginPath, 'package.json'),
    JSON.stringify(
      {
        name: '@wework-e2e/local-dsh-plugin',
        version: '0.1.0',
        type: 'module',
        files: ['cordis.patch.yml'],
        dependencies: {
          'node-pty': '1.1.0',
        },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2
    )
  )
  await writeFile(join(pluginPath, 'cordis.patch.yml'), '[]\n')
  return pluginPath
}

export async function dshRequest(control, baseUrl, method, payload) {
  const response = await fetchLocalRuntime(
    control,
    new URL(`api/${method}`, normalizeBaseUrl(baseUrl)),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: payload },
      }),
      timeoutMs: 60_000,
    }
  )
  assert.equal(response.ok, true, `DSH ${method} returned HTTP ${response.status}`)
  const message = await response.json()
  assert.equal(message.type, 'server-response', `DSH ${method} returned an unexpected message`)
  assert.equal(
    message.result.ok,
    true,
    `DSH ${method} failed: ${JSON.stringify(message.result.error)}`
  )
  return message.result.value
}

function normalizeBaseUrl(baseUrl) {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
}

export async function waitForDshValue(
  read,
  accept,
  timeoutMs,
  message = 'DSH did not expose the expected model providers'
) {
  const startedAt = Date.now()
  let lastError = null
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await read()
      if (accept(value)) return value
    } catch (error) {
      lastError = error
    }
    await delay(200)
  }
  if (lastError) throw lastError
  throw new Error(message)
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
