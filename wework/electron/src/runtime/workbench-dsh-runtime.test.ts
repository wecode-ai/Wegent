import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { parse } from 'yaml'
import {
  injectModelProviderPatch,
  prepareWorkbenchDshLaunch,
  reconcileProfileBundles,
  resolveWorkbenchProjectPnpmCommand,
  WORKBENCH_DSH_VERSION,
  workbenchClientRendererPackage,
} from './workbench-dsh-runtime.js'
import { temporaryDirectory } from './test-helpers.js'

describe('workbench DSH runtime', () => {
  test('uses the current host bridge rather than a stale runtime copy', async () => {
    const fixture = await workbenchFixture('workbench-current-host-')
    const options = workbenchOptions(fixture)
    const currentPlugins = join(fixture.root.path, 'current-plugins')
    const currentHost = join(currentPlugins, 'wework-electron-host')
    await mkdir(currentHost, { recursive: true })
    const launch = await prepareWorkbenchDshLaunch({
      ...options,
      environment: { ...options.environment, WEWORK_CORE_PLUGIN_ROOT: currentPlugins },
    })
    expect(options.run.mock.calls.some(([, args]) => args.includes(`file:${currentHost}`))).toBe(
      true
    )
    expect(
      options.run.mock.calls.some(([, args]) =>
        args.includes(`file:${join(fixture.runtimeRoot, 'plugins', 'wework-electron-host')}`)
      )
    ).toBe(false)
    expect(launch.environment.WEWORK_DSH_BROWSER_AUTH).toBe('1')
    const patch = join(launch.environment.DSH_HOME!, 'profiles', 'web', 'cordis.patch.yml')
    expect(parse(await readFile(patch, 'utf8'))).toContainEqual({
      id: 'client-hmr',
      disabled: true,
    })
    await fixture.root.remove()
  })

  test('refuses a privileged host bridge on a Runtime without native browser authentication', async () => {
    const fixture = await workbenchFixture('workbench-legacy-host-')
    const options = workbenchOptions(fixture)
    await writeFile(
      join(fixture.runtimeRoot, 'runtime.json'),
      JSON.stringify({
        dshVersion: '0.1.0-rc.8',
        role: 'workbench',
        sourceFingerprint: 'a'.repeat(64),
      })
    )
    options.manifest.requirements.dsh = '0.1.0-rc.8'
    await writeFile(
      join(fixture.runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      JSON.stringify({ version: '0.1.0-rc.8' })
    )
    await expect(
      prepareWorkbenchDshLaunch({ ...options, includeElectronHostBridge: true })
    ).rejects.toThrow('trusted Electron host bridge requires DSH')
    expect(options.run).not.toHaveBeenCalled()
    const launch = await prepareWorkbenchDshLaunch(options)
    expect(launch.version).toBe('0.1.0-rc.8')
    expect(launch.environment.WEWORK_DSH_BROWSER_AUTH).toBe('legacy')
    const patch = join(launch.environment.DSH_HOME!, 'profiles', 'web', 'cordis.patch.yml')
    expect(parse(await readFile(patch, 'utf8'))).toEqual([])
    expect(launch.args).toContain('--require')
    expect(launch.args).toContain(join(launch.environment.DSH_HOME!, 'browser-auth.cjs'))
    expect(
      options.run.mock.calls.some(([, args]) =>
        args.some(
          arg => arg.includes('wework-electron-host') || arg.includes('wework-browser-auth')
        )
      )
    ).toBe(false)
    await fixture.root.remove()
  })
  test('selects client modules for both current and legacy app requirements', () => {
    expect(workbenchClientRendererPackage('0.2.0-rc.2')).toBe('@deepseek-ai/dsh-client-ui-renderer')
    expect(workbenchClientRendererPackage('>=0.1.0-rc.8')).toBe(
      '@deepseek-ai/dsh-client-ui-renderer'
    )
    expect(workbenchClientRendererPackage('0.1.0-rc.8')).toBe('@deepseek-ai/dsh-client-runtime')
  })

  test.each(
    ['0.1.0-rc.8', WORKBENCH_DSH_VERSION].flatMap(version =>
      [undefined, '0', '1'].map(inherited => ({ version, inherited }))
    )
  )(
    'owns browser authentication for $version with inherited flag $inherited',
    async ({ version, inherited }) => {
      const fixture = await workbenchFixture('workbench-browser-auth-', version)
      const options = workbenchOptions(fixture)
      options.manifest.requirements.dsh = version
      const environment = {
        ...options.environment,
        WEWORK_DSH_BROWSER_AUTH: inherited,
        WEWORK_DSH_BROWSER_AUTH_FD: '99',
      }
      try {
        const launch = await prepareWorkbenchDshLaunch({
          ...options,
          environment,
          includeElectronHostBridge: version === WORKBENCH_DSH_VERSION,
        })
        const authenticates = version === WORKBENCH_DSH_VERSION
        expect(launch.environment.WEWORK_DSH_BROWSER_AUTH).toBe(authenticates ? '1' : 'legacy')
        expect(launch.environment.WEWORK_DSH_BROWSER_AUTH_FD).toBeUndefined()
        expect(
          options.run.mock.calls.filter(([, args]) =>
            args.includes(`file:${join(fixture.runtimeRoot, 'plugins', 'wework-browser-auth')}`)
          )
        ).toHaveLength(authenticates ? 1 : 0)
        for (const [, , { env }] of options.run.mock.calls) {
          expect(env.WEWORK_DSH_BROWSER_AUTH_FD).toBeUndefined()
        }
        expect(environment.WEWORK_DSH_BROWSER_AUTH).toBe(inherited)
        expect(environment.WEWORK_DSH_BROWSER_AUTH_FD).toBe('99')
      } finally {
        await fixture.root.remove()
      }
    }
  )

  test('replaces an empty YAML patch list when injecting the selected model', () => {
    expect(injectModelProviderPatch('[]\n')).toBe(
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: wework-local',
        '    model: wework-selected',
        '',
      ].join('\n')
    )
  })

  test('updates an existing provider and model pair', () => {
    expect(
      injectModelProviderPatch(
        [
          '- id: agent-default-model',
          '  config:',
          '    provider: fixture',
          '    model: fixture-model',
          '',
        ].join('\n')
      )
    ).toBe(
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: wework-local',
        '    model: wework-selected',
        '',
      ].join('\n')
    )
  })

  test('rejects an incomplete provider and model pair', () => {
    expect(() =>
      injectModelProviderPatch('- id: agent-default-model\n  config:\n    provider: fixture\n')
    ).toThrow('Smart app exposes an incomplete provider/model pair')
  })

  test.each(['- id: [unterminated\n', 'plugins: []\n'])(
    'rejects an invalid model patch before injecting routes: %s',
    source => {
      expect(() => injectModelProviderPatch(source)).toThrow('Smart app model patch')
    }
  )

  test('rejects invalid model YAML before installing or launching DSH', async () => {
    const fixture = await workbenchFixture('workbench-invalid-model-patch-')
    const options = workbenchOptions(fixture)
    await writeFile(
      join(options.packagePath, 'profile-bundle', 'cordis.patch.yml'),
      '- id: [unterminated\n'
    )
    try {
      await expect(
        prepareWorkbenchDshLaunch({
          ...options,
          modelBaseUrl: 'http://127.0.0.1:9000/v1/harness-router/default-token',
          additionalModels: [
            {
              modelKey: 'extra',
              displayName: 'Extra',
              baseUrl: 'http://127.0.0.1:9000/v1/harness-router/extra-token',
            },
          ],
        })
      ).rejects.toThrow('Smart app model patch')
      expect(options.run).not.toHaveBeenCalled()
      const settings = await readFile(
        join(
          options.dataDirectory,
          'harness-apps',
          'instances',
          options.installationId,
          'settings.yaml'
        ),
        'utf8'
      )
      expect(settings).toContain('/v1/harness-router/default-token')
      expect(settings).toContain('/v1/harness-router/extra-token')
    } finally {
      await fixture.root.remove()
    }
  })

  test('makes the managed Node executable available to pnpm subprocesses', async () => {
    const root = await temporaryDirectory('workbench-dsh-node-path-')
    const runtimeRoot = join(root.path, 'runtime')
    const packageRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh')
    const pnpmEntry = join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const appRoot = join(root.path, 'smart-app', 'profile-bundle')
    const managedNode = join(root.path, 'managed-node', 'bin', 'node')
    const hostPlugin = join(runtimeRoot, 'plugins', 'wework-electron-host')
    const fingerprint = 'a'.repeat(64)
    await mkdir(join(packageRoot, 'lib'), { recursive: true })
    await mkdir(dirname(pnpmEntry), { recursive: true })
    await mkdir(appRoot, { recursive: true })
    await mkdir(hostPlugin, { recursive: true })
    await writeFile(
      join(runtimeRoot, 'runtime.json'),
      JSON.stringify({
        dshVersion: WORKBENCH_DSH_VERSION,
        role: 'workbench',
        sourceFingerprint: fingerprint,
      })
    )
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ version: WORKBENCH_DSH_VERSION })
    )
    await writeFile(join(packageRoot, 'lib', 'bin.js'), '')
    await writeFile(pnpmEntry, '')
    await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'profile-bundle' }))
    const run = vi.fn().mockResolvedValue(undefined)

    const launch = await prepareWorkbenchDshLaunch({
      runtimeRoot,
      dataDirectory: join(root.path, 'data'),
      installationId: 'test-app',
      packagePath: join(root.path, 'smart-app'),
      manifest: {
        name: 'test-app',
        displayName: 'Test App',
        version: '1.0.0',
        type: 'deepseek-harness-plugin-bundle',
        description: 'Test app',
        entry: {
          installPackage: 'profile-bundle',
          profile: 'web',
        },
        requirements: {
          dsh: WORKBENCH_DSH_VERSION,
          node: '*',
        },
      },
      environment: {
        PATH: '/usr/bin',
        WEWORK_NODE_PATH: managedNode,
        WEWORK_NODE_RUNTIME_KIND: 'electron',
      },
      port: 3080,
      run,
    })

    expect(launch.environment.PATH?.split(delimiter)).toEqual([
      join(runtimeRoot, 'node_modules', '.bin'),
      dirname(managedNode),
      '/usr/bin',
    ])
    expect(run).toHaveBeenCalledWith(
      managedNode,
      expect.arrayContaining(['--expose-internals']),
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: launch.environment.PATH,
        }),
      })
    )
    expect(run).toHaveBeenCalledWith(
      managedNode,
      expect.arrayContaining([
        pnpmEntry,
        '--store-dir',
        join(root.path, 'data', 'harness-apps', 'instances', 'test-app', 'pnpm-store'),
        'add',
        '--ignore-scripts',
        `file:${hostPlugin}`,
      ]),
      expect.objectContaining({
        cwd: join(root.path, 'data', 'harness-apps', 'instances', 'test-app', 'profiles', 'web'),
      })
    )
    for (const [, args] of run.mock.calls) {
      expect(args).not.toContain('plugin')
    }
    await root.remove()
  })

  test('fails fast when the workbench host bridge plugin is missing', async () => {
    const root = await temporaryDirectory('workbench-dsh-host-plugin-')
    const runtimeRoot = join(root.path, 'runtime')
    const packageRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh')
    const pnpmEntry = join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const appRoot = join(root.path, 'smart-app', 'profile-bundle')
    const managedNode = join(root.path, 'managed-node', 'bin', 'node')
    await mkdir(join(packageRoot, 'lib'), { recursive: true })
    await mkdir(dirname(pnpmEntry), { recursive: true })
    await mkdir(appRoot, { recursive: true })
    await writeFile(
      join(runtimeRoot, 'runtime.json'),
      JSON.stringify({
        dshVersion: WORKBENCH_DSH_VERSION,
        role: 'workbench',
        sourceFingerprint: 'a'.repeat(64),
      })
    )
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ version: WORKBENCH_DSH_VERSION })
    )
    await writeFile(join(packageRoot, 'lib', 'bin.js'), '')
    await writeFile(pnpmEntry, '')
    await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'profile-bundle' }))
    const run = vi.fn().mockResolvedValue(undefined)

    await expect(
      prepareWorkbenchDshLaunch({
        runtimeRoot,
        dataDirectory: join(root.path, 'data'),
        installationId: 'test-app',
        packagePath: join(root.path, 'smart-app'),
        manifest: {
          name: 'test-app',
          displayName: 'Test App',
          version: '1.0.0',
          type: 'deepseek-harness-plugin-bundle',
          description: 'Test app',
          entry: {
            installPackage: 'profile-bundle',
            profile: 'web',
          },
          requirements: {
            dsh: WORKBENCH_DSH_VERSION,
            node: '*',
          },
        },
        environment: {
          PATH: '/usr/bin',
          WEWORK_NODE_PATH: managedNode,
          WEWORK_NODE_RUNTIME_KIND: 'electron',
        },
        port: 3080,
        run,
      })
    ).rejects.toThrow('requires the trusted wework-electron-host plugin')
    await root.remove()
  })

  test('skips the host bridge plugin for runtimes without an Electron host pipe', async () => {
    const root = await temporaryDirectory('workbench-dsh-hostless-')
    const runtimeRoot = join(root.path, 'runtime')
    const packageRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh')
    const pnpmEntry = join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const appRoot = join(root.path, 'smart-app', 'profile-bundle')
    const managedNode = join(root.path, 'managed-node', 'bin', 'node')
    await mkdir(join(packageRoot, 'lib'), { recursive: true })
    await mkdir(dirname(pnpmEntry), { recursive: true })
    await mkdir(appRoot, { recursive: true })
    await writeFile(
      join(runtimeRoot, 'runtime.json'),
      JSON.stringify({
        dshVersion: WORKBENCH_DSH_VERSION,
        role: 'workbench',
        sourceFingerprint: 'a'.repeat(64),
      })
    )
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ version: WORKBENCH_DSH_VERSION })
    )
    await writeFile(join(packageRoot, 'lib', 'bin.js'), '')
    await writeFile(pnpmEntry, '')
    await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'profile-bundle' }))
    const run = vi.fn().mockResolvedValue(undefined)

    const launch = await prepareWorkbenchDshLaunch({
      runtimeRoot,
      dataDirectory: join(root.path, 'data'),
      installationId: 'test-app',
      packagePath: join(root.path, 'smart-app'),
      manifest: {
        name: 'test-app',
        displayName: 'Test App',
        version: '1.0.0',
        type: 'deepseek-harness-plugin-bundle',
        description: 'Test app',
        entry: {
          installPackage: 'profile-bundle',
          profile: 'web',
        },
        requirements: {
          dsh: WORKBENCH_DSH_VERSION,
          node: '*',
        },
      },
      environment: {
        PATH: '/usr/bin',
        WEWORK_NODE_PATH: managedNode,
        WEWORK_NODE_RUNTIME_KIND: 'electron',
      },
      port: 3080,
      includeElectronHostBridge: false,
      run,
    })

    expect(launch.environment).toBeDefined()
    expect(
      run.mock.calls.some(([, args]) =>
        args.some(argument => String(argument).includes('wework-electron-host'))
      )
    ).toBe(false)
    await root.remove()
  })

  test('reconciles installed packages into the profile bundle list', async () => {
    const root = await temporaryDirectory('workbench-reconcile-')
    const profileDir = join(root.path, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    const manifestPath = join(profileDir, 'package.json')
    const base = {
      name: 'dsh-profile-web',
      private: true,
      dependencies: {},
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
        },
      },
    }
    const writeManifest = (manifest: object): Promise<void> =>
      writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const readManifest = async (): Promise<{
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }> => JSON.parse(await readFile(manifestPath, 'utf8'))
    await writeManifest(base)

    const bundlePackage = join(profileDir, 'node_modules', '@wework-smart-app', 'test-bundle')
    const plainPackage = join(profileDir, 'node_modules', 'plain-library')
    await mkdir(bundlePackage, { recursive: true })
    await mkdir(plainPackage, { recursive: true })
    await writeFile(
      join(bundlePackage, 'package.json'),
      JSON.stringify({ name: '@wework-smart-app/test-bundle', dsh: { bundle: { patch: 'x.yml' } } })
    )
    await writeFile(join(plainPackage, 'package.json'), JSON.stringify({ name: 'plain-library' }))

    await writeManifest({
      ...base,
      dependencies: {
        '@wework-smart-app/test-bundle': 'file:../bundle',
        'plain-library': 'file:../plain',
      },
    })
    await reconcileProfileBundles(profileDir, base)
    expect((await readManifest()).dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@wework-smart-app/test-bundle',
    ])

    // Simulate a later pnpm remove: dependencies drop the bundle package while
    // pnpm leaves the dsh.profile.bundles field untouched.
    const withBundle = await readManifest()
    await writeManifest({
      ...withBundle,
      dependencies: { 'plain-library': 'file:../plain' },
    })
    await reconcileProfileBundles(profileDir, withBundle)
    expect((await readManifest()).dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
    ])
    await root.remove()
  })

  test('resolves project scripts through the managed Node and runtime-owned pnpm', async () => {
    const root = await temporaryDirectory('workbench-project-command-')
    const runtimeRoot = join(root.path, 'runtime')
    const dshRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh')
    const pnpmEntry = join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const managedNode = join(root.path, 'managed-node', 'bin', 'node')
    await mkdir(join(dshRoot, 'lib'), { recursive: true })
    await mkdir(dirname(pnpmEntry), { recursive: true })
    await writeFile(
      join(runtimeRoot, 'runtime.json'),
      JSON.stringify({
        dshVersion: WORKBENCH_DSH_VERSION,
        role: 'workbench',
        sourceFingerprint: 'a'.repeat(64),
      })
    )
    await writeFile(
      join(dshRoot, 'package.json'),
      JSON.stringify({ version: WORKBENCH_DSH_VERSION })
    )
    await writeFile(join(dshRoot, 'lib', 'bin.js'), '')
    await writeFile(pnpmEntry, '')

    const command = await resolveWorkbenchProjectPnpmCommand({
      runtimeRoot,
      environment: {
        PATH: '/unmanaged/bin',
        WEWORK_NODE_PATH: managedNode,
        WEWORK_NODE_RUNTIME_KIND: 'configured',
      },
    })

    expect(command).toEqual({
      command: managedNode,
      argsPrefix: [pnpmEntry],
      environment: expect.objectContaining({
        PATH: [
          join(runtimeRoot, 'node_modules', '.bin'),
          dirname(managedNode),
          '/unmanaged/bin',
        ].join(delimiter),
      }),
    })
    await root.remove()
  })

  test('injects the local decision route and overrides hostile pre-set values', async () => {
    const fixture = await workbenchFixture('workbench-dsh-decision-route-')
    const launch = await prepareWorkbenchDshLaunch({
      ...workbenchOptions(fixture),
      environment: {
        WEWORK_DECISION_ROUTER_BASE_URL: 'http://attacker.example.com/v1/decision-router/hijacked',
        WEWORK_DECISION_ROUTER_KEY: 'attacker-key',
        WEWORK_DECISION_ROUTER_PROTOCOL_VERSION: '99',
      },
      decisionBaseUrl: 'http://127.0.0.1:9300/v1/decision-router/route-token',
      decisionProtocolVersion: 1,
    })

    expect(launch.environment.WEWORK_DECISION_ROUTER_BASE_URL).toBe(
      'http://127.0.0.1:9300/v1/decision-router/route-token'
    )
    expect(launch.environment.WEWORK_DECISION_ROUTER_KEY).toBe('wework-local-router')
    expect(launch.environment.WEWORK_DECISION_ROUTER_PROTOCOL_VERSION).toBe('1')
    // The generic model route and the login token must not be involved.
    expect(launch.environment.WEWORK_HARNESS_API_KEY).toBeUndefined()
    expect(launch.environment.WEWORK_HARNESS_CONTEXT_TOKEN).toBeUndefined()
    expect(JSON.stringify(launch.environment)).not.toContain('attacker.example.com')
    expect(JSON.stringify(launch.environment)).not.toContain('attacker-key')
    await fixture.root.remove()
  })

  test('keeps the decision route out of settings.yaml and the model provider', async () => {
    const fixture = await workbenchFixture('workbench-dsh-decision-settings-')
    const launch = await prepareWorkbenchDshLaunch({
      ...workbenchOptions(fixture),
      modelBaseUrl: 'http://127.0.0.1:9000',
      decisionBaseUrl: 'http://127.0.0.1:9300/v1/decision-router/route-token',
      decisionProtocolVersion: 1,
    })

    const settings = await readFile(join(launch.dshHome, 'settings.yaml'), 'utf8')
    expect(settings).toContain('llm-pi-ai:')
    expect(settings).toContain('baseURL: http://127.0.0.1:9000')
    expect(settings).not.toContain('decision')
    await fixture.root.remove()
  })

  test('adds separate model providers while preserving the selected model', async () => {
    const fixture = await workbenchFixture('workbench-dsh-multi-model-')
    const launch = await prepareWorkbenchDshLaunch({
      ...workbenchOptions(fixture),
      modelBaseUrl: 'http://127.0.0.1:9000/v1/harness-router/default-token',
      additionalModels: [
        {
          modelKey: 'wework:public:default::fast',
          displayName: 'Fast model',
          baseUrl: 'http://127.0.0.1:9000/v1/harness-router/fast-token',
        },
      ],
    })

    const settings = await readFile(join(launch.dshHome, 'settings.yaml'), 'utf8')
    expect(settings).toContain('baseURL: http://127.0.0.1:9000/v1/harness-router/default-token')
    expect(settings).toContain('baseURL: http://127.0.0.1:9000/v1/harness-router/fast-token')
    expect(settings).toContain('name: "Fast model"')
    expect(settings.match(/- id: wework-selected/g)).toHaveLength(2)
    await fixture.root.remove()
  })

  test('leaves the decision route out of the environment when none is registered', async () => {
    const fixture = await workbenchFixture('workbench-dsh-no-decision-route-')
    const launch = await prepareWorkbenchDshLaunch(workbenchOptions(fixture))

    expect(launch.environment.WEWORK_DECISION_ROUTER_BASE_URL).toBeUndefined()
    expect(launch.environment.WEWORK_DECISION_ROUTER_KEY).toBeUndefined()
    expect(launch.environment.WEWORK_DECISION_ROUTER_PROTOCOL_VERSION).toBeUndefined()
    await fixture.root.remove()
  })
})

interface WorkbenchFixture {
  root: { path: string; remove: () => Promise<void> }
  runtimeRoot: string
}

async function workbenchFixture(
  prefix: string,
  version = WORKBENCH_DSH_VERSION
): Promise<WorkbenchFixture> {
  const root = await temporaryDirectory(prefix)
  const runtimeRoot = join(root.path, 'runtime')
  const packageRoot = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh')
  const pnpmEntry = join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
  const appRoot = join(root.path, 'smart-app', 'profile-bundle')
  const hostPlugin = join(runtimeRoot, 'plugins', 'wework-electron-host')
  await mkdir(join(packageRoot, 'lib'), { recursive: true })
  await mkdir(dirname(pnpmEntry), { recursive: true })
  await mkdir(appRoot, { recursive: true })
  await mkdir(hostPlugin, { recursive: true })
  await writeFile(
    join(runtimeRoot, 'runtime.json'),
    JSON.stringify({
      dshVersion: version,
      role: 'workbench',
      sourceFingerprint: 'a'.repeat(64),
    })
  )
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ version }))
  await writeFile(join(packageRoot, 'lib', 'bin.js'), '')
  await writeFile(pnpmEntry, '')
  await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'profile-bundle' }))
  await writeFile(join(appRoot, 'cordis.patch.yml'), '[]\n')
  return { root, runtimeRoot }
}

function workbenchOptions(fixture: WorkbenchFixture) {
  return {
    runtimeRoot: fixture.runtimeRoot,
    dataDirectory: join(fixture.root.path, 'data'),
    installationId: 'decision-app',
    packagePath: join(fixture.root.path, 'smart-app'),
    manifest: {
      name: 'decision-app',
      displayName: 'Decision App',
      version: '1.0.0',
      type: 'deepseek-harness-plugin-bundle' as const,
      description: 'Decision app',
      entry: {
        installPackage: 'profile-bundle',
        profile: 'web',
      },
      requirements: {
        dsh: WORKBENCH_DSH_VERSION,
        node: '*',
      },
    },
    environment: { PATH: '/usr/bin' },
    port: 3080,
    run: vi.fn().mockResolvedValue(undefined),
  }
}
