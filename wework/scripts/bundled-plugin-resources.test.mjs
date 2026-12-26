// @vitest-environment node

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { materializeBundledPluginResources } from './lib/bundled-plugin-resources.mjs'
import { stageCloudBuiltinPlugins } from '../../scripts/stage-cloud-builtin-plugins.mjs'

let fixtureRoot

afterEach(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true })
  fixtureRoot = undefined
  vi.unstubAllEnvs()
})

describe('bundled plugin resources', () => {
  test('stages complete portable cloud releases from the default marketplace', async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'wework-cloud-builtin-resources-'))
    const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))
    await promisify(execFile)(process.execPath, [
      '--no-experimental-strip-types',
      '--input-type=module',
      '-e',
      'const { stageCloudBuiltinPlugins } = await import(process.argv[1]); await stageCloudBuiltinPlugins(process.argv[2], process.argv[3])',
      new URL('../../scripts/stage-cloud-builtin-plugins.mjs', import.meta.url).href,
      workspaceRoot,
      fixtureRoot,
    ])
    const root = join(fixtureRoot, 'wework-personal')
    const catalog = JSON.parse(
      await readFile(join(root, '.agents/plugins/marketplace.json'), 'utf8')
    )
    for (const entry of catalog.plugins) {
      if (entry.policy?.installation !== 'INSTALLED_BY_DEFAULT') continue
      const manifest = JSON.parse(
        await readFile(join(root, 'plugins', entry.name, '.codex-plugin/plugin.json'), 'utf8')
      )
      expect(manifest).toMatchObject({ name: entry.name, weworkBuiltin: true })
    }
    await expect(
      readFile(
        join(root, 'plugins/wework-docs/skills/wework-docs/references/zh/plugins-and-skills.md'),
        'utf8'
      )
    ).resolves.toContain('插件')
    await expect(
      readFile(
        join(root, 'plugins/wework-plugin-developer/skills/develop-wework-plugin/SKILL.md'),
        'utf8'
      )
    ).resolves.toContain('Wework')
    await expect(
      readFile(join(root, 'plugins/wework-image-generation-builtin/.mcp.json'), 'utf8')
    ).resolves.toContain('node')
    const tools = join(root, 'plugins/smart-app-builder/scripts/project-sdk')
    expect((await readdir(tools)).sort()).toEqual([
      'README.md',
      'build.mjs',
      'scaffold.mjs',
      'wegent.d.ts',
      'wegent.js',
    ])
    expect(await readdir(fixtureRoot)).not.toContain('bin')
  })
  test('builds an isolated project release even on a symlinked SDK path', async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'wework-project-sdk-'))
    const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url))
    const tools = join(fixtureRoot, 'project-sdk')
    await symlink(join(workspaceRoot, 'packages/smart-app-sdk'), tools, 'junction')
    const app = join(fixtureRoot, 'example')
    const release = join(fixtureRoot, 'release')
    const run = promisify(execFile)
    await run(process.execPath, [join(tools, 'scaffold.mjs'), app], { cwd: fixtureRoot })
    await writeFile(join(app, 'cases.json'), '[]')
    await run(process.execPath, [join(tools, 'build.mjs'), app, release], { cwd: fixtureRoot })
    expect((await readdir(release)).sort()).toEqual(['dist', 'project-app.json'])
    const { entry } = JSON.parse(await readFile(join(release, 'project-app.json'), 'utf8'))
    expect((await readFile(join(release, entry))).length).toBeGreaterThan(0)
    expect(await readFile(join(release, 'dist/wegent.js'))).toEqual(
      await readFile(join(workspaceRoot, 'packages/smart-app-sdk/wegent.js'))
    )
  })
  test('rejects invalid source provenance before materializing resources', async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'wework-cloud-builtin-provenance-'))
    vi.stubEnv('WEWORK_SOURCE_SHA', 'invalid-source-revision')
    await expect(stageCloudBuiltinPlugins(fixtureRoot)).rejects.toThrow('WEWORK_SOURCE_SHA')
    expect(await readdir(fixtureRoot)).toEqual([])
  })
  test('keeps the Wework Space release identity consistent across harnesses', async () => {
    const marketplaceRoot = fileURLToPath(
      new URL('../resources/bundled-plugins/wework-personal/', import.meta.url)
    )
    const [codexMarketplace, claudeMarketplace] = await Promise.all(
      ['.agents/plugins', '.claude-plugin'].map(async directory =>
        JSON.parse(await readFile(join(marketplaceRoot, directory, 'marketplace.json'), 'utf8'))
      )
    )
    const codexEntry = codexMarketplace.plugins.find(plugin => plugin.name === 'wework-space')
    const claudeEntry = claudeMarketplace.plugins.find(plugin => plugin.name === 'wework-space')
    expect(codexEntry.source).toEqual({ source: 'local', path: claudeEntry.source })
    expect(claudeEntry.version).toEqual(expect.any(String))
    for (const directory of ['.codex-plugin', '.claude-plugin']) {
      const manifest = JSON.parse(
        await readFile(join(marketplaceRoot, claudeEntry.source, directory, 'plugin.json'), 'utf8')
      )
      expect(manifest.name).toBe(claudeEntry.name)
      expect(manifest.version).toBe(claudeEntry.version)
    }
  })

  test('ships specialized runtime skills without a replacement for native coding guidance', async () => {
    const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))
    const runtimeRoot = join(
      repositoryRoot,
      'wework/resources/bundled-plugins/wework-personal/plugins/wework-runtime'
    )
    const skills = await readdir(join(runtimeRoot, 'skills'))
    expect(skills).not.toContain('coding')
    expect(skills).toEqual(
      expect.arrayContaining([
        'artifacts',
        'browser',
        'computer',
        'connector-auth',
        'conversations',
        'github',
        'repair-wework',
        'visualize',
      ])
    )
    await expect(
      readFile(join(repositoryRoot, 'shared/assets/codexProgressiveInstructions.md'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('checks the icon size limit when staging a nested official Codex plugin', async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'wework-bundled-plugin-resources-'))
    const weworkRoot = join(fixtureRoot, 'wework')
    const destination = join(fixtureRoot, 'resources')
    const marketplaceRoot = join(weworkRoot, 'resources', 'bundled-plugins', 'wework-personal')
    const marketplace = {
      name: 'wework-personal',
      plugins: [
        {
          name: 'developer',
          source: { source: 'local', path: './plugins/developer' },
        },
      ],
    }
    await json(join(marketplaceRoot, '.agents/plugins/marketplace.json'), marketplace)
    await json(join(marketplaceRoot, '.claude-plugin/marketplace.json'), {
      name: 'wework-personal',
      plugins: [{ name: 'developer', source: './plugins/developer' }],
    })
    await json(join(weworkRoot, 'dsh/developer/package.json'), {
      name: '@wework/developer',
      wework: { codexPlugin: './codex-plugin' },
    })
    const pluginRoot = join(weworkRoot, 'dsh/developer/codex-plugin')
    await json(join(pluginRoot, '.codex-plugin/plugin.json'), {
      name: 'developer',
      version: '0.1.1',
      skills: './skills/',
      interface: { logo: './assets/icon.png', logoDark: './assets/dark.png' },
    })
    const iconLimit = 256 * 1024
    await file(join(pluginRoot, 'assets/icon.png'), Buffer.alloc(iconLimit))
    await file(join(pluginRoot, 'assets/dark.png'), Buffer.alloc(iconLimit + 1))
    await file(
      join(weworkRoot, 'dsh/developer/codex-plugin/skills/develop/SKILL.md'),
      [
        '---',
        'name: develop',
        'description: Develop a Wework plugin.',
        '---',
        '[Catalog](references/extension-points.md)',
        '[Demo](assets/ui-extension-demo)',
        '',
      ].join('\n')
    )
    await file(
      join(weworkRoot, 'dsh/developer/codex-plugin/skills/develop/references/extension-points.md'),
      '# Extension points\n'
    )
    await file(
      join(
        weworkRoot,
        'dsh/developer/codex-plugin/skills/develop/assets/ui-extension-demo/client.js'
      ),
      "export const demo = 'usable'\n"
    )

    await expect(materializeBundledPluginResources(weworkRoot, destination)).rejects.toThrow(
      /developer.*dark\.png.*262145.*262144/
    )
    await file(join(pluginRoot, 'assets/dark.png'), Buffer.alloc(iconLimit))
    await materializeBundledPluginResources(weworkRoot, destination)

    await expect(
      readFile(
        join(destination, 'wework-personal/plugins/developer/.codex-plugin/plugin.json'),
        'utf8'
      ).then(JSON.parse)
    ).resolves.toMatchObject({ name: 'developer', version: '0.1.1' })
    await expect(
      readFile(
        join(destination, 'wework-personal/plugins/developer/skills/develop/SKILL.md'),
        'utf8'
      )
    ).resolves.toContain('Develop a Wework plugin.')
    await expect(
      readFile(
        join(
          destination,
          'wework-personal/plugins/developer/skills/develop/references/extension-points.md'
        ),
        'utf8'
      )
    ).resolves.toContain('Extension points')
    await expect(
      readFile(
        join(
          destination,
          'wework-personal/plugins/developer/skills/develop/assets/ui-extension-demo/client.js'
        ),
        'utf8'
      )
    ).resolves.toContain("demo = 'usable'")
  })
})

async function file(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

async function json(path, value) {
  await file(path, `${JSON.stringify(value)}\n`)
}
