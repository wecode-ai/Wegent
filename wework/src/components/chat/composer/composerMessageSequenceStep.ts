import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import {
  applyComposerReferenceInsertion,
  materializeComposerReferences,
  workspacePathReferences,
  type ComposerInputHandle,
  type ComposerPathTransfer,
  type ComposerPosition,
  type MapComposerPosition,
} from '@wegent/collaboration/composer'
import type { Attachment } from '@/types/api'

export interface PendingSequenceTransfer {
  result: Promise<ComposerPathTransfer>
  position: ComposerPosition
}

export type ComposerMessageStep = QuickPhraseStep & {
  id: string
  attachments?: Attachment[]
  files?: File[]
  pendingTransfers?: PendingSequenceTransfer[]
  pathTransferFailed?: boolean
}

export class SequenceTransferError extends Error {
  readonly stepId: string
  readonly transfer: PendingSequenceTransfer

  constructor(stepId: string, transfer: PendingSequenceTransfer) {
    super('Message sequence attachment transfer failed')
    this.stepId = stepId
    this.transfer = transfer
  }
}

export function updateStepContent(
  step: ComposerMessageStep,
  content: string,
  mapPosition?: MapComposerPosition
) {
  return {
    content,
    pendingTransfers: mapPosition
      ? step.pendingTransfers?.map(transfer => ({
          ...transfer,
          position: mapPosition(transfer.position),
        }))
      : step.pendingTransfers,
  }
}

export function applyStepTransfer(
  step: ComposerMessageStep,
  transfer: PendingSequenceTransfer,
  result: ComposerPathTransfer,
  applyExternalInsertion?: ComposerInputHandle['applyExternalInsertion']
): ComposerMessageStep {
  const references = workspacePathReferences(result.referenceEntries)
  const anchor = transfer.position
  const insertion = references.length
    ? (applyExternalInsertion?.(step.content, anchor, references) ??
      applyComposerReferenceInsertion(step.content, anchor, references))
    : undefined
  const index = step.pendingTransfers?.indexOf(transfer) ?? -1
  return {
    ...step,
    content: insertion?.value ?? step.content,
    files: [...(step.files ?? []), ...result.attachmentFiles],
    pendingTransfers: step.pendingTransfers?.flatMap((pending, pendingIndex) => {
      if (pending === transfer) return []
      if (!insertion) return [pending]
      return [
        {
          ...pending,
          position: insertion.mapPosition(pending.position, pendingIndex > index ? 1 : -1),
        },
      ]
    }),
  }
}

export async function resolveSequenceStepTransfers(step: ComposerMessageStep) {
  if (!step.pendingTransfers?.length) return step
  const transfers = await Promise.all(
    step.pendingTransfers.map(async transfer => {
      try {
        return { anchor: transfer.position, result: await transfer.result }
      } catch {
        throw new SequenceTransferError(step.id, transfer)
      }
    })
  )
  const files = [...(step.files ?? [])]
  const insertions = transfers.flatMap(({ anchor, result }) => {
    for (const file of result.attachmentFiles) files.push(file)
    const references = workspacePathReferences(result.referenceEntries)
    return references.length ? [{ anchor, references }] : []
  })
  return {
    ...step,
    content: materializeComposerReferences(step.content, insertions),
    files,
    pendingTransfers: undefined,
  }
}
