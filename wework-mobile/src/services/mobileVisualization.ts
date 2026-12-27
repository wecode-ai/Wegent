import { MAX_INLINE_VISUALIZATION_BYTES } from '../../../packages/chat-core/src/inline-visualization'
import { collectWorkspaceFileBytes } from '../../../packages/chat-core/src/workspace-file-bytes'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import { throwIfAborted } from './mobileAbort'
import type { RuntimeApi } from './runtimeApi'

// A fragment must be complete before any of its scripts run. Text previews can be truncated.
export async function readMobileVisualization(
  api: Pick<RuntimeApi, 'readWorkspaceFileChunk'>,
  target: MobileWorkspaceFileTarget,
  path: string,
  signal: AbortSignal
): Promise<string> {
  const bytes = await collectWorkspaceFileBytes(async offset => {
    throwIfAborted(signal)
    const chunk = await api.readWorkspaceFileChunk(
      target.deviceId,
      path,
      offset,
      target.path,
      target.taskId,
      signal
    )
    throwIfAborted(signal)
    if (chunk.size > MAX_INLINE_VISUALIZATION_BYTES)
      throw new Error('交互内容超过 1 MiB，无法预览。')
    return chunk
  }, 'html')
  const fragment = new TextDecoder().decode(bytes)
  if (!fragment.trim()) throw new Error('交互内容为空，请确认原文件已生成。')
  return fragment
}
