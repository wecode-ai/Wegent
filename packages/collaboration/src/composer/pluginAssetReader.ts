import type { RuntimeComposerPluginImage } from '@wegent/chat-core/runtime-composer-api'
import { splitAbsoluteWorkspaceFilePath } from '@wegent/chat-core/workspace-file-contract'
import type { SharedWorkspaceRuntimeApi } from '../ports/SharedWorkspaceApi'

function rpcErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** Resolve device-owned plugin images via the registered plugin image RPC or workspace reader. */
export function createComposerPluginAssetReader(
  read: SharedWorkspaceRuntimeApi['readWorkspaceFile'],
  deviceId: string,
  readPluginImage?: (deviceId: string, path: string) => Promise<RuntimeComposerPluginImage>
) {
  const pending = new Map<string, Promise<string>>()
  return (value: string): Promise<string> => {
    if (!/^(?:\/|[a-zA-Z]:[\\/]|file:)/.test(value)) return Promise.resolve(value)
    const existing = pending.get(value)
    if (existing) return existing
    const path = value.startsWith('file:')
      ? decodeURIComponent(new URL(value).pathname).replace(/^\/([a-zA-Z]:\/)/, '$1')
      : value
    const readViaWorkspaceFile = () => {
      const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(path)
      const extension = fileName.split('.').pop()?.toLowerCase()
      const mimeTypes: Record<string, string> = {
        svg: 'image/svg+xml',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
        avif: 'image/avif',
        ico: 'image/x-icon',
      }
      return read(
        { device_id: deviceId, workspace_path: parentPath, path: fileName },
        mimeTypes[extension ?? '']
      ).then(
        blob =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result))
            reader.onerror = () => reject(reader.error ?? new Error('Failed to read plugin image'))
            reader.readAsDataURL(blob)
          })
      )
    }
    const readAsset = readPluginImage
      ? readPluginImage(deviceId, path).then(
          image => `data:${image.mimeType};base64,${image.bytesBase64}`,
          (error: unknown) => {
            const code = rpcErrorCode(error)
            if (code === 'plugin_image_read_failed' || code === 'runtime_rpc_response_too_large')
              return ''
            if (code === 'unsupported_method') return readViaWorkspaceFile()
            throw error
          }
        )
      : readViaWorkspaceFile()
    const result = readAsset.finally(() => pending.delete(value))
    pending.set(value, result)
    return result
  }
}
