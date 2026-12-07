import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import {
  workspacePathReferenceText,
  type ComposerPathTransfer,
} from '@wegent/collaboration/composer'
import type { Attachment } from '@/types/api'

export interface PendingSequenceTransfer {
  result: Promise<ComposerPathTransfer>
  selectionOffset: number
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

export function updateStepContent(step: ComposerMessageStep, content: string) {
  if (!step.pendingTransfers?.length || content === step.content) return { content }

  const previous = step.content
  let start = 0
  let previousEnd = previous.length
  let nextEnd = content.length
  while (start < previousEnd && start < nextEnd && previous[start] === content[start]) start++
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1] === content[nextEnd - 1]
  ) {
    previousEnd--
    nextEnd--
  }
  return {
    content,
    pendingTransfers: step.pendingTransfers.map(transfer => {
      const offset = transfer.selectionOffset
      if (offset <= start) return transfer
      return {
        ...transfer,
        selectionOffset: offset < previousEnd ? nextEnd : offset + nextEnd - previousEnd,
      }
    }),
  }
}

function mergeStepTransfers(
  step: ComposerMessageStep,
  transfers: { selectionOffset: number; result: ComposerPathTransfer }[]
) {
  const files = [...(step.files ?? [])]
  const references = transfers.flatMap(({ selectionOffset, result }) => {
    for (const file of result.attachmentFiles) files.push(file)
    const text = workspacePathReferenceText(result.referenceEntries)
    return text ? [{ offset: Math.min(selectionOffset, step.content.length), text }] : []
  })
  references.sort((left, right) => left.offset - right.offset)

  let start = 0
  const content: string[] = []
  for (const { offset, text } of references) {
    content.push(step.content.slice(start, offset))
    if (offset > start) content.push(' ')
    content.push(text, ' ')
    start = offset
  }
  content.push(step.content.slice(start))
  return { content: content.join(''), files }
}

export function applyStepTransfer(
  step: ComposerMessageStep,
  transfer: PendingSequenceTransfer,
  result: ComposerPathTransfer
): ComposerMessageStep {
  const merged = mergeStepTransfers(step, [{ selectionOffset: transfer.selectionOffset, result }])
  const shift = merged.content.length - step.content.length
  const index = step.pendingTransfers?.indexOf(transfer) ?? -1
  return {
    ...step,
    ...merged,
    pendingTransfers: step.pendingTransfers?.flatMap((pending, pendingIndex) => {
      if (pending === transfer) return []
      const offset = pending.selectionOffset
      return [
        offset > transfer.selectionOffset ||
        (offset === transfer.selectionOffset && pendingIndex > index)
          ? { ...pending, selectionOffset: offset + shift }
          : pending,
      ]
    }),
  }
}

export async function resolveSequenceStepTransfers(step: ComposerMessageStep) {
  if (!step.pendingTransfers?.length) return step
  const transfers = await Promise.all(
    step.pendingTransfers.map(async transfer => {
      try {
        return { selectionOffset: transfer.selectionOffset, result: await transfer.result }
      } catch {
        throw new SequenceTransferError(step.id, transfer)
      }
    })
  )
  return { ...step, ...mergeStepTransfers(step, transfers), pendingTransfers: undefined }
}
