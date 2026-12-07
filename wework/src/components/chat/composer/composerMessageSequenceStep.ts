import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import {
  workspacePathReferenceText,
  type ComposerPathTransfer,
} from '@wegent/collaboration/composer'
import type { Attachment } from '@/types/api'

export type ComposerMessageStep = QuickPhraseStep & {
  id: string
  attachments?: Attachment[]
  files?: File[]
  pendingTransfers?: Promise<ComposerPathTransfer>[]
  pathTransferFailed?: boolean
}

export function appendStepTransfer(step: ComposerMessageStep, transfer: ComposerPathTransfer) {
  const references = workspacePathReferenceText(transfer.referenceEntries)
  return {
    content:
      references && step.content ? step.content + ' ' + references : references || step.content,
    files: [...(step.files ?? []), ...transfer.attachmentFiles],
  }
}

export async function resolveSequenceStepTransfers(step: ComposerMessageStep) {
  if (!step.pendingTransfers?.length) return step
  const transfers = await Promise.all(step.pendingTransfers)
  return transfers.reduce<ComposerMessageStep>(
    (current, transfer) => ({ ...current, ...appendStepTransfer(current, transfer) }),
    { ...step, pendingTransfers: undefined }
  )
}
