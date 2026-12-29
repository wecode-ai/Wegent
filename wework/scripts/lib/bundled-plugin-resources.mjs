import { cp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { hashComponentPath } from './component-content-hash.mjs'
import { stageImageMcpBinary } from './image-mcp-binary.mjs'

// Leave room for base64 and JSON below the 512 KiB runtime RPC compression threshold.
const MAX_BUNDLED_ICON_BYTES = 256 * 1024

export async function materializeBundledPluginResources(weworkRoot, destination) {
  const pluginNames = await copyBundledPluginResources(weworkRoot, destination)
  if (pluginNames.has('wework-runtime')) {
    const runtime = join(destination, 'wework-personal/plugins/wework-runtime')
    // Codex uses the manifest version as the directory in its native skill catalog.
    const manifestPath = join(runtime, '.codex-plugin/plugin.json')
    const manifest = await readJson(manifestPath)
    manifest.version = 'local'
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const revision = await hashComponentPath(runtime)
    await writeFile(join(runtime, '.wework-runtime-skill-sha256'), revision + '\n')
  }
  if (pluginNames.has('wework-image-generation-builtin')) {
    await stageImageMcpBinary(weworkRoot, destination)
  }
}

/** Copy the marketplace, including documentation and DSH plugins from the same revision. */
export async function copyBundledPluginResources(weworkRoot, destination) {
  const source = join(weworkRoot, 'resources', 'bundled-plugins')
  await rm(destination, { recursive: true, force: true })
  await cp(source, destination, { recursive: true })

  const marketplaceRoot = join(destination, 'wework-personal')
  const pluginNames = await marketplacePluginNames(marketplaceRoot)
  if (pluginNames.has('smart-app-builder')) {
    const sdk = join(weworkRoot, '..', 'packages', 'smart-app-sdk')
    const tools = join(marketplaceRoot, 'plugins/smart-app-builder/scripts/project-sdk')
    for (const file of ['README.md', 'build.mjs', 'scaffold.mjs', 'wegent.js', 'wegent.d.ts']) {
      await cp(join(sdk, file), join(tools, file))
    }
  }
  if (pluginNames.has('wework-docs')) {
    const manualRoot = join(marketplaceRoot, 'plugins/wework-docs/skills/wework-docs/references')
    for (const language of ['zh', 'en']) {
      await cp(join(weworkRoot, '..', 'docs', language, 'wework'), join(manualRoot, language), {
        recursive: true,
      })
    }
  }
  const dshRoot = join(weworkRoot, 'dsh')
  const nestedManifests = new Map()
  const entries = await readdir(dshRoot, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const packageRoot = join(dshRoot, entry.name)
    const manifest = await readJson(join(packageRoot, 'package.json'))
    const codexPluginPath = manifest?.wework?.codexPlugin
    if (typeof codexPluginPath !== 'string' || !codexPluginPath.trim()) continue

    const codexPluginRoot = resolve(packageRoot, codexPluginPath)
    const nestedPath = relative(packageRoot, codexPluginRoot)
    if (nestedPath.startsWith('..') || isAbsolute(nestedPath)) {
      throw new Error(`${manifest.name} declares wework.codexPlugin outside its package`)
    }
    const pluginManifest = await readJson(join(codexPluginRoot, '.codex-plugin', 'plugin.json'))
    const pluginName = pluginManifest?.name
    if (typeof pluginName !== 'string' || !pluginName.trim()) {
      throw new Error(`${manifest.name} has an invalid nested Codex plugin manifest`)
    }
    if (!pluginNames.has(pluginName)) {
      throw new Error(
        `${manifest.name} nested Codex plugin ${pluginName} is missing from the bundled marketplace`
      )
    }
    const target = join(marketplaceRoot, 'plugins', pluginName)
    await rm(target, { recursive: true, force: true })
    await cp(codexPluginRoot, target, { recursive: true })
    nestedManifests.set(pluginName, pluginManifest)
  }
  await Promise.all(
    Array.from(pluginNames, async name => {
      const root = join(marketplaceRoot, 'plugins', name)
      const manifest =
        nestedManifests.get(name) ?? (await readJson(join(root, '.codex-plugin/plugin.json')))
      if (manifest?.interface) await checkBundledIcons(root, manifest.interface)
    })
  )
  return pluginNames
}

async function checkBundledIcons(root, { logo, logoDark, composerIcon }) {
  const paths = new Set()
  for (const value of [logo, logoDark, composerIcon]) {
    const icon = typeof value === 'string' ? value.trim() : ''
    if (!icon || /^(?:https?:|data:)/i.test(icon)) continue
    const path = resolve(root, icon)
    const local = relative(root, path)
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error(`Bundled icon outside plugin directory: ${root} (${icon})`)
    }
    paths.add(path)
  }
  for (const path of paths) {
    const file = await stat(path)
    if (!file.isFile() || file.size === 0 || file.size > MAX_BUNDLED_ICON_BYTES) {
      throw new Error(
        `Bundled icon ${path} is ${file.size} bytes, expected a file of 1 to ${MAX_BUNDLED_ICON_BYTES} bytes`
      )
    }
  }
}

async function marketplacePluginNames(marketplaceRoot) {
  const manifests = [
    join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'),
    join(marketplaceRoot, '.claude-plugin', 'marketplace.json'),
  ]
  const names = await Promise.all(
    manifests.map(async path => {
      const manifest = await readJson(path)
      return new Set(
        Array.isArray(manifest?.plugins)
          ? manifest.plugins
              .map(plugin => plugin?.name)
              .filter(name => typeof name === 'string' && name.trim())
          : []
      )
    })
  )
  if (names[0].size !== names[1].size || [...names[0]].some(name => !names[1].has(name))) {
    throw new Error('Bundled Codex and Claude plugin names must match')
  }
  return names[0]
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}
