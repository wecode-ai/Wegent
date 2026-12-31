import {
  createComposerAttachmentsModel,
  useComposerAttachments,
  type ComposerAttachmentsModel,
  type ComposerAttachmentsOptions,
} from '@wegent/collaboration/composer'
import { uploadAttachment, deleteAttachment } from '@/api/attachments'
import { track } from '@/telemetry/client'
const onAction = (action: 'upload' | 'delete' | 'failed') => {
  if (action === 'failed') track('operation_failed', { operation: 'attachment_action' })
  else track('feature_action_completed', { domain: 'attachment', action })
}
export function useWorkbenchAttachments(
  options: Partial<Omit<ComposerAttachmentsOptions, 'onAction'>> = {},
  model?: ComposerAttachmentsModel
) {
  return useComposerAttachments(
    {
      ...options,
      uploadAttachment: options.uploadAttachment ?? uploadAttachment,
      deleteAttachment: options.deleteAttachment ?? deleteAttachment,
      onAction,
    },
    model
  )
}

const modelsByDraftOwner = new WeakMap<object, ComposerAttachmentsModel>()

/** Unsent files that live as long as the text drafts of the same owner, separated by scope. */
export function draftAttachmentsModel(draftOwner: object): ComposerAttachmentsModel {
  let model = modelsByDraftOwner.get(draftOwner)
  if (!model) {
    model = createComposerAttachmentsModel({ uploadAttachment, deleteAttachment, onAction })
    modelsByDraftOwner.set(draftOwner, model)
  }
  return model
}
