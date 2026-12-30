import type { RuntimeAttachment, RuntimeUploadAsset } from '@/types/runtime'
import type { LocalRuntime } from './localRuntime'
import { mobileAbortError } from './mobileAbort'

/** Keep native copies provisional until the whole selection can enter the same draft. */
export async function uploadAttachmentBatch(
  assets: RuntimeUploadAsset[],
  signal: AbortSignal,
  upload: (asset: RuntimeUploadAsset) => Promise<RuntimeAttachment>,
  publish: (attachments: RuntimeAttachment[]) => void
): Promise<void> {
  let owner: { runtime: LocalRuntime; generation: number } | undefined
  let closed = false
  const receipts: string[] = []
  const registrations: Array<() => void> = []
  const stageLocalImport: NonNullable<RuntimeUploadAsset['stageLocalImport']> = (
    runtime,
    version,
    id,
    register
  ) => {
    if (
      closed ||
      signal.aborted ||
      (owner && (runtime !== owner.runtime || owner.generation !== version))
    ) {
      runtime.discardImports([id])
      if (closed || signal.aborted) throw mobileAbortError()
      throw new Error('导入期间本机执行环境已变化，请重新添加附件')
    }
    owner ??= { runtime, generation: version }
    receipts.push(id)
    registrations.push(register)
  }
  const discard = () => {
    closed = true
    owner?.runtime.discardImports(receipts)
    owner = undefined
  }
  const uploaded: RuntimeAttachment[] = []
  let next = 0
  const uploadNext = async () => {
    while (!closed && !signal.aborted && next < assets.length) {
      const index = next++
      uploaded[index] = await upload({ ...assets[index]!, signal, stageLocalImport })
    }
  }

  signal.addEventListener('abort', discard, { once: true })
  try {
    await Promise.all([uploadNext(), uploadNext()])
    if (signal.aborted) return
    if (owner) {
      const { runtime, generation } = owner
      owner = undefined
      runtime.finishImports(receipts, generation, signal)
      for (const register of registrations) register()
    }
    publish(uploaded)
  } finally {
    signal.removeEventListener('abort', discard)
    discard()
  }
}
