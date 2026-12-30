import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const weworkDirectory = dirname(scriptDirectory)
const sourceRoots = ['src', 'dsh', 'electron/src']
const sourceExtension = /\.(?:ts|tsx|js|mjs|cts|mts|cjs)$/
const testFilePattern =
  /\.(?:test|spec)\.(?:ts|tsx|js|mjs|cts|mts|cjs)$|\.test-fixtures\.(?:ts|tsx|js|mjs|cts|mts|cjs)$/
const concreteProviderDomains = ['codex', 'claudecode', 'acp']
const allowedRegistryFiles = new Set([
  'src/providers/registry.ts',
  'src/providers/descriptors.ts',
  'src/providers/transportMetadata.ts',
  'src/providers/runtimeLifecycle.ts',
  'electron/src/providers/registry.ts',
])
const allowedSettingsProviderBarrel = 'dsh/ui-core-settings/src/providers/index.ts'
const settingsProvidersRoot = 'dsh/ui-core-settings/src/providers'
const importPrefix = `(?:(?:from|import)\\s+|(?:import|require)\\s*\\(\\s*)`
const moduleSpecifierPattern = new RegExp(`${importPrefix}['"]([^'"]+)['"]`, 'g')
const forbiddenRendererProviderAggregators = new Set([
  'src/providers',
  'src/providers/registry',
  'src/providers/descriptors',
  'src/providers/runtimeLifecycle',
  'src/providers/transportMetadata',
])
const forbiddenElectronProviderAggregators = new Set([
  'electron/src/providers',
  'electron/src/providers/registry',
])
const forbiddenProviderRpcRules = [
  {
    owner: 'codex',
    allowedPrefixes: ['src/providers/codex/', 'electron/src/codex/'],
    pattern:
      /['"`](?:runtime\.codex\.[^'"`]*|codex\.app_server_request|executor\.codex_home\.[^'"`]*)['"`]/,
  },
  {
    owner: 'acp',
    allowedPrefixes: ['src/providers/acp/'],
    pattern: /['"`]runtime\.runner\.acp_provider\.[^'"`]*['"`]/,
  },
]

function owningDomainUnder(path, rootPrefix) {
  for (const domain of concreteProviderDomains) {
    if (path.startsWith(`${rootPrefix}/${domain}/`)) return domain
  }
  return null
}

function targetDomainUnder(canonicalTarget, rootPrefix) {
  for (const domain of concreteProviderDomains) {
    const prefix = `${rootPrefix}/${domain}`
    if (canonicalTarget === prefix || canonicalTarget.startsWith(`${prefix}/`)) return domain
  }
  return null
}

function resolveCanonicalTarget(fromPath, specifier) {
  let resolved
  if (specifier.startsWith('@/')) {
    resolved = posix.normalize(`src/${specifier.slice(2)}`)
  } else if (specifier.startsWith('.')) {
    resolved = posix.normalize(posix.join(posix.dirname(fromPath), specifier))
  } else {
    return null
  }
  resolved = resolved
    .replace(sourceExtension, '')
    .replace(/\/index$/, '')
    .replace(/\/+$/, '')
  return resolved
}

export function findProviderBoundaryViolations(files) {
  const violations = new Set()
  for (const [rawPath, source] of Object.entries(files)) {
    const path = rawPath.replaceAll('\\', '/')
    if (testFilePattern.test(path)) continue

    for (const rule of forbiddenProviderRpcRules) {
      if (
        !rule.allowedPrefixes.some(prefix => path.startsWith(prefix)) &&
        rule.pattern.test(source)
      ) {
        violations.add(
          `${path}: references concrete '${rule.owner}' RPC method outside its provider domain`
        )
      }
    }

    const rendererOwner = owningDomainUnder(path, 'src/providers')
    const electronOwner = owningDomainUnder(path, 'electron/src')
    const isRegistryFile = allowedRegistryFiles.has(path)

    moduleSpecifierPattern.lastIndex = 0
    let match
    while ((match = moduleSpecifierPattern.exec(source))) {
      const specifier = match[1]
      if (
        specifier.startsWith('@wegent/chat-core/codex-') &&
        !path.startsWith('src/providers/codex/')
      ) {
        violations.add(
          `${path}: imports concrete '@wegent/chat-core/codex-*' module outside Codex provider domain`
        )
        continue
      }

      if (isRegistryFile) continue

      const target = resolveCanonicalTarget(path, specifier)
      if (!target) continue

      const targetRendererDomain = targetDomainUnder(target, 'src/providers')
      if (targetRendererDomain) {
        if (rendererOwner) {
          if (rendererOwner !== targetRendererDomain) {
            violations.add(
              `${path}: provider domain '${rendererOwner}' imports another concrete provider`
            )
          }
        } else {
          violations.add(
            `${path}: imports concrete provider implementation instead of '@/providers'`
          )
        }
        continue
      }

      const targetElectronDomain = targetDomainUnder(target, 'electron/src')
      if (targetElectronDomain) {
        if (electronOwner) {
          if (electronOwner !== targetElectronDomain) {
            violations.add(
              `${path}: Electron provider domain '${electronOwner}' imports another concrete provider`
            )
          }
        } else {
          violations.add(
            `${path}: imports concrete Electron provider implementation instead of '../providers/index.js'`
          )
        }
        continue
      }

      if (rendererOwner && forbiddenRendererProviderAggregators.has(target)) {
        violations.add(
          `${path}: provider domain '${rendererOwner}' must not import provider barrel or registry`
        )
        continue
      }

      if (electronOwner && forbiddenElectronProviderAggregators.has(target)) {
        violations.add(
          `${path}: Electron provider domain '${electronOwner}' must not import provider barrel or registry`
        )
        continue
      }

      if (target === settingsProvidersRoot || target.startsWith(`${settingsProvidersRoot}/`)) {
        if (!path.startsWith('dsh/ui-core-settings/src/')) {
          violations.add(`${path}: imports concrete settings provider across package boundary`)
          continue
        }
        if (path !== allowedSettingsProviderBarrel) {
          const subMatch = new RegExp(`^${settingsProvidersRoot}/([^/]+)(?:/|$)`).exec(target)
          if (subMatch && !path.startsWith(`${settingsProvidersRoot}/${subMatch[1]}/`)) {
            violations.add(
              `${path}: imports concrete settings sub-provider instead of './providers' barrel`
            )
          }
        }
      }
    }
  }
  return [...violations].sort()
}

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(entry => {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'web') return []
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return sourceFiles(path)
      return entry.isFile() && sourceExtension.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

async function currentSource() {
  const files = await Promise.all(sourceRoots.map(root => sourceFiles(join(weworkDirectory, root))))
  const entries = await Promise.all(
    files.flat().map(async path => [relative(weworkDirectory, path), await readFile(path, 'utf8')])
  )
  return Object.fromEntries(entries)
}

async function main() {
  const violations = findProviderBoundaryViolations(await currentSource())
  if (violations.length === 0) return
  throw new Error(`Provider interface boundary violations:\n${violations.join('\n')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
