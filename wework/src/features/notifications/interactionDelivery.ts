import { issueAnswerBody } from '@wegent/collaboration'
import { dequal } from 'dequal'
import type { TFunction } from 'i18next'
import {
  isAsyncRequestUserInputPayload,
  isImplementationPlanRequestUserInput,
  requestUserInputResponseAttachments,
  requestUserInputResponseKey,
  requestUserInputResponseText,
} from '@wegent/chat-core/runtime-user-input'
import { prepareRuntimeQuestionResponse } from '@/features/workbench/useWorkbenchRuntimeMessaging'
import { createIssueQuestionEnricher } from './enrichIssueQuestions'
import { replyToInteractionProject } from './interactionProjectReply'
import type { TaskSource } from './NotificationTaskSourceContext'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import {
  canReplyToInteraction,
  canRetryOwnerReply,
  hasMultipleQuestions,
  interactionResponse,
  interactionReplyTarget,
  readRuntimeInteractions,
  type RuntimeInteraction,
} from './runtimeInteractions'

interface Delivery {
  item: RuntimeInteraction
  answer: string
  options: Parameters<RuntimeInteractionsValue['respond']>[2]
  source: TaskSource
  t: TFunction
  active(): boolean
  inbox(): readonly RuntimeInteraction[]
}

type DeliveryResult = 'sent' | 'inactive' | { settled: RuntimeInteraction }

/** A pending private answer cannot be redirected to an Issue discussion or another owner. */
async function revalidate({ item, source, t, inbox, active, options }: Delivery) {
  const ownerReply = interactionReplyTarget(item) === 'owner' || canRetryOwnerReply(item)
  if (
    ownerReply &&
    (options?.send ||
      (options?.response && requestUserInputResponseKey(options.response) !== item.requestKey))
  )
    throw new Error(t('interactions.failed'))
  // Both reads are bound to the selected request under its cross-window lock.
  const enrich = ownerReply
    ? createIssueQuestionEnricher(source.services, source.userId, inbox)
    : undefined
  const lookup = enrich?.preload(item)
  if (item.replyLookupFailed && !(await lookup))
    throw new Error(t('interactions.lookup_retry_failed'))
  const requests = await readRuntimeInteractions(
    item.task,
    source.services!.runtimeWorkApi!,
    source
  )
  const live = requests.find(row => row.id === item.id)
  if (!active()) return
  if (
    !live ||
    !dequal(live.project, item.project) ||
    !dequal(live.standInOwner, item.standInOwner) ||
    !dequal(live.payload.questions, item.payload.questions)
  )
    throw new Error(t('interactions.expired'))
  if (live.answered) return live
  if (!canReplyToInteraction(live)) throw new Error(t('interactions.expired'))
  if (enrich) {
    const verified = await enrich.enrich(live)
    if (verified?.replyLookupFailed) throw new Error(t('interactions.lookup_retry_failed'))
    if (verified?.replyUnavailable) throw new Error(t('interactions.failed'))
    if (!verified || verified.sharedRequest) throw new Error(t('interactions.expired'))
    return verified
  }
  return live
}

function deliveryText({ item, options, t, answer }: Delivery) {
  if (!hasMultipleQuestions(item) || isImplementationPlanRequestUserInput(item.payload))
    return answer
  const questions = item.payload.questions!
  const answers = questions.map(({ id }) => {
    const entry = options?.response?.answers[id!]
    const text = entry?.answers.join('\n').trim()
    if (text) return text
    if (entry?.attachments?.length) return entry.attachments.map(file => file.filename).join(', ')
    throw new Error(t('interactions.incomplete_answers'))
  })
  if (!item.sharedRequest && !item.project?.rootCommentId) return answer
  return issueAnswerBody(
    questions.map(q => ({ question: q.question?.trim() || q.id! })),
    answers
  )
}

async function deliverShared(delivery: Delivery, message: string) {
  const { item, options, source, t } = delivery
  if (options?.send) {
    if (!(await options.send())) throw new Error(t('interactions.failed'))
  } else {
    await replyToInteractionProject(
      item,
      message,
      options?.clientMessageId ?? crypto.randomUUID(),
      source.services!,
      t('interactions.failed'),
      options?.response ? requestUserInputResponseAttachments(options.response) : []
    )
  }
}

/** Reuse the same client id for an unconfirmed send, including an attachment retry. */
export function createInteractionDelivery() {
  const clientIds = new Map<string, { answer: string; id: string }>()
  return async (delivery: Delivery): Promise<DeliveryResult> => {
    const { item, options, source, active, t } = delivery
    const answer = deliveryText(delivery)
    if (item.sharedRequest) {
      await deliverShared(delivery, answer)
      return 'sent'
    }
    const live = await revalidate(delivery)
    if (!live || !active()) return 'inactive'
    if (live.answered) return { settled: live }
    const asyncInput = isAsyncRequestUserInputPayload(live.payload)
    const originalResponse = {
      ...(options?.response ??
        interactionResponse(live.payload, {
          [live.payload.questions![0].id!]: { answers: [answer] },
        })),
      ...(asyncInput ? { delivery: 'async' as const } : {}),
    }
    const target = interactionReplyTarget(live)
    const projectReply = target === 'thread'
    const services = source.services!
    const response = projectReply
      ? originalResponse
      : await prepareRuntimeQuestionResponse(
          originalResponse,
          live.task.address.deviceId,
          source.devices ?? [],
          services.attachmentApi?.uploadLocalAttachmentToCloud
        )
    if (!active()) return 'inactive'
    const deadline = live.payload.expiresAtUnixMs
    if (typeof deadline === 'number' && Number.isFinite(deadline) && deadline <= Date.now())
      return { settled: { ...live, answered: true } }
    const previousClient = clientIds.get(item.id)
    const id =
      options?.clientMessageId ??
      (previousClient?.answer === answer ? previousClient.id : crypto.randomUUID())
    clientIds.set(item.id, { answer, id })
    const message = projectReply ? answer : requestUserInputResponseText(response)
    const attachments = requestUserInputResponseAttachments(response)
    if (options?.send) {
      if (!(await options.send())) throw new Error(t('interactions.failed'))
    } else if (projectReply) {
      await replyToInteractionProject(
        live,
        message,
        id,
        services,
        t('interactions.failed'),
        attachments
      )
    } else {
      // A structured response resumes its own task with the original model and permissions.
      const result = await services.runtimeWorkApi!.sendRuntimeMessage({
        address: live.task.address,
        message,
        ...(target === 'owner' ? { conversationContext: 'private_discussion' as const } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(asyncInput ? { queueIfBusy: true } : {}),
        requestUserInputResponse: response,
        clientUserMessageId: id,
      })
      if (!(result.accepted ?? ('success' in result && result.success)))
        throw new Error(result.error || t('notifications.failed'))
    }
    clientIds.delete(item.id)
    return 'sent'
  }
}
