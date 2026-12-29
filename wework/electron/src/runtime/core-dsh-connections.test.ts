import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'
import { CORE_DSH_VERSION, prepareCoreDshRuntime } from './core-dsh-runtime.js'
import { writeRuntime } from './core-dsh-runtime-fixture.js'
import { temporaryDirectory } from './test-helpers.js'

test('links packaged dependencies for direct Node imports from managed connection runtime packages', async () => {
  const root = await temporaryDirectory('core-dsh-connection-worker-dependencies-')
  try {
    const runtime = await writeRuntime(root.path, CORE_DSH_VERSION, 'b')
    const packages = ['@wegent/dsh-plugin-runtime', '@wegent/dsh-connection-host'] as const
    const dependency = join(runtime.root, 'node_modules', 'semver')
    await mkdir(dependency, { recursive: true })
    await writeFile(
      join(dependency, 'package.json'),
      JSON.stringify({ name: 'semver', version: '7.8.5' })
    )
    await writeFile(join(dependency, 'index.js'), 'module.exports.satisfies = () => true')
    for (const name of packages) {
      await writeFile(
        join(runtime.pluginRoots[name], 'package.json'),
        JSON.stringify({ name, type: 'module', dependencies: { semver: '7.8.5' } })
      )
      await writeFile(
        join(runtime.pluginRoots[name], 'worker.js'),
        "import { satisfies } from 'semver'; process.stdout.write(String(satisfies()))"
      )
    }
    const options = {
      runtimeRoot: runtime.root,
      dataDirectory: join(root.path, 'data'),
      environment: { WEWORK_CORE_PLUGIN_ROOT: runtime.pluginsRoot },
    }
    const launch = await prepareCoreDshRuntime(options)
    for (const name of packages) {
      const plugin = join(
        launch.dshHome,
        'profiles',
        'wework-core',
        'node_modules',
        ...name.split('/')
      )
      const runWorker = () =>
        promisify(execFile)(process.execPath, [join(plugin, 'worker.js')], {
          cwd: root.path,
          env: {},
        })
      expect((await runWorker()).stdout).toBe('true')
      await rm(join(plugin, 'node_modules', 'semver'))
      await prepareCoreDshRuntime(options)
      expect((await runWorker()).stdout).toBe('true')
    }
  } finally {
    await root.remove()
  }
})

test('keeps an optional connection plugin disabled when preparing a changed runtime profile', async () => {
  const root = await temporaryDirectory('core-dsh-disabled-connection-')
  try {
    const runtime = await writeRuntime(root.path, CORE_DSH_VERSION, 'c')
    const options = {
      runtimeRoot: runtime.root,
      dataDirectory: join(root.path, 'data'),
      environment: {
        WEWORK_CORE_PLUGIN_ROOT: runtime.pluginsRoot,
        WEWORK_NODE_PATH: '/managed/node',
      },
    }
    const launch = await prepareCoreDshRuntime(options)
    const profile = join(launch.dshHome, 'profiles', 'wework-core')
    await writeFile(
      join(profile, '.wework-core-plugins.json'),
      JSON.stringify({
        version: 1,
        order: ['@wegent/dsh-connection-dingtalk'],
        disabled: ['@wegent/dsh-connection-dingtalk'],
      })
    )
    await prepareCoreDshRuntime({
      ...options,
      environment: { ...options.environment, WEWORK_CORE_PLUGINS_SHA256: 'f'.repeat(64) },
    })
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).not.toContain('@wegent/dsh-connection-dingtalk')
    expect(manifest.dsh.profile.bundles).toContain('@wegent/dsh-connection-runtime')
  } finally {
    await root.remove()
  }
})

test('keeps the generic connection host when both built-in connection plugins are disabled', async () => {
  const root = await temporaryDirectory('core-dsh-disabled-providers-')
  try {
    const runtime = await writeRuntime(root.path, CORE_DSH_VERSION, 'd')
    const options = {
      runtimeRoot: runtime.root,
      dataDirectory: join(root.path, 'data'),
      environment: {
        WEWORK_CORE_PLUGIN_ROOT: runtime.pluginsRoot,
        WEWORK_NODE_PATH: '/managed/node',
      },
    }
    const launch = await prepareCoreDshRuntime(options)
    const profile = join(launch.dshHome, 'profiles', 'wework-core')
    await writeFile(
      join(profile, '.wework-core-plugins.json'),
      JSON.stringify({
        version: 1,
        order: [],
        disabled: ['@wegent/dsh-connection-runtime', '@wegent/dsh-connection-dingtalk'],
      })
    )
    await prepareCoreDshRuntime({
      ...options,
      environment: { ...options.environment, WEWORK_CORE_PLUGINS_SHA256: 'e'.repeat(64) },
    })
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).toContain('@wegent/dsh-connection-host')
    expect(manifest.dsh.profile.bundles).not.toContain('@wegent/dsh-connection-runtime')
    expect(manifest.dsh.profile.bundles).not.toContain('@wegent/dsh-connection-dingtalk')
  } finally {
    await root.remove()
  }
})

test('keeps the generic host and mail connection when the Git connection plugin is disabled', async () => {
  const root = await temporaryDirectory('core-dsh-disabled-git-connection-')
  try {
    const runtime = await writeRuntime(root.path, CORE_DSH_VERSION, 'a')
    const options = {
      runtimeRoot: runtime.root,
      dataDirectory: join(root.path, 'data'),
      environment: {
        WEWORK_CORE_PLUGIN_ROOT: runtime.pluginsRoot,
        WEWORK_NODE_PATH: '/managed/node',
      },
    }
    const launch = await prepareCoreDshRuntime(options)
    const profile = join(launch.dshHome, 'profiles', 'wework-core')
    await writeFile(
      join(profile, '.wework-core-plugins.json'),
      JSON.stringify({
        version: 1,
        order: [],
        disabled: ['@wegent/dsh-connection-git'],
      })
    )
    await prepareCoreDshRuntime({
      ...options,
      environment: { ...options.environment, WEWORK_CORE_PLUGINS_SHA256: 'b'.repeat(64) },
    })
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).toContain('@wegent/dsh-connection-host')
    expect(manifest.dsh.profile.bundles).toContain('@wegent/dsh-connection-runtime')
    expect(manifest.dsh.profile.bundles).toContain('@wegent/dsh-connection-dingtalk')
    expect(manifest.dsh.profile.bundles).not.toContain('@wegent/dsh-connection-git')
  } finally {
    await root.remove()
  }
})
