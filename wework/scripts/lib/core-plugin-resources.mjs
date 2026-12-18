import { createPublicKey } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const INTERNAL_CORE_PLUGIN_MANIFEST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../wecode/dsh/core-plugins.json'
)
export const INTERNAL_CORE_PLUGINS = existsSync(INTERNAL_CORE_PLUGIN_MANIFEST)
  ? JSON.parse(readFileSync(INTERNAL_CORE_PLUGIN_MANIFEST, 'utf8'))
  : []

const CORE_PLUGIN_TARGETS = {
  'app-wework': 'wework-app',
  'conversation-export': 'wework-conversation-export',
  'browser-runtime': 'wework-browser-runtime',
  'electron-host': 'wework-electron-host',
  'executor-runtime': 'wework-executor-runtime',
  'secure-storage': 'wework-secure-storage',
  'terminal-runtime': 'wework-terminal-runtime',
  'transcript-sync': 'wework-transcript-sync',
  'plugin-runtime': 'wework-plugin-runtime',
  'connection-host': 'wework-connection-host',
  'connection-runtime': 'wework-connection-runtime',
  'coordination-runtime': 'wework-coordination-runtime',
  'connection-dingtalk': 'wework-connection-dingtalk',
  'connection-git': 'wework-connection-git',
  'ui-core-apps': 'wework-ui-core-apps',
  'ui-core-settings': 'wework-ui-core-settings',
  'ui-plugin-center': 'wework-ui-plugin-center',
  'ui-applications': 'wework-ui-applications',
  'ui-collaboration-exp': 'wework-ui-collaboration-exp',
  'ui-automations': 'wework-ui-automations',
  'ui-reply-predictions': 'wework-ui-reply-predictions',
  'ui-process-explorer': 'wework-ui-process-explorer',
  'ui-cloud-work': 'wework-ui-cloud-work',
  'plugin-developer': 'wework-plugin-developer',
  'ui-home-focus': 'wework-ui-home-focus',
  'ui-home-developer': 'wework-ui-home-developer',
  'ui-git': 'wework-ui-git',
  'ui-outputs': 'wework-ui-outputs',
  'ui-feedback': 'wework-ui-feedback',
  'voice-input': 'wework-voice-input',
}

export const CORE_PLUGIN_DIRECTORIES = [
  ...Object.keys(CORE_PLUGIN_TARGETS),
  ...INTERNAL_CORE_PLUGINS.map(plugin => plugin.source),
]

export function corePluginTarget(directory) {
  const target =
    CORE_PLUGIN_TARGETS[directory] ||
    INTERNAL_CORE_PLUGINS.find(plugin => plugin.source === directory)?.directory
  if (!target) throw new Error(`Unsupported Wework core plugin directory: ${directory}`)
  return target
}

export function corePluginSource(weworkRoot, directory) {
  const internal = INTERNAL_CORE_PLUGINS.find(plugin => plugin.source === directory)
  return internal
    ? join(weworkRoot, 'wecode', 'dsh', internal.source)
    : join(weworkRoot, 'dsh', directory)
}

export async function writeManagedKeys(directory, destination) {
  if (directory === 'plugin-runtime' && process.env.WEWORK_MANAGED_PUBLIC_KEYS) {
    const entries = JSON.parse(readFileSync(process.env.WEWORK_MANAGED_PUBLIC_KEYS, 'utf8'))
    const ids = new Set()
    const keys = entries.map(({ id, publicKey }) => {
      const key = createPublicKey(publicKey)
      if (
        !/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
        ids.has(id) ||
        key.asymmetricKeyType !== 'ed25519' ||
        !publicKey.startsWith('-----BEGIN PUBLIC KEY-----')
      )
        throw Error('Invalid managed plugin public key')
      ids.add(id)
      return { id, publicKey: key.export({ type: 'spki', format: 'pem' }) }
    })
    await writeFile(join(destination, 'managed-trust.json'), JSON.stringify(keys) + '\n')
  }
}
