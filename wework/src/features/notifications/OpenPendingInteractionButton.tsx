import { requestUserInputPayloadKey } from '@/components/chat/requestUserInputMessages'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'

/** Leads from a blocked composer to the request that blocks it. */
export function OpenPendingInteractionButton({
  address,
  request,
}: {
  address: RuntimeTaskAddress | null
  request?: RequestUserInputPayload | null
}) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  if (!interactions || !address) return null
  const openRequest = () => {
    const items = interactions.pending.filter(
      ({ task }) =>
        task.address.deviceId === address.deviceId && task.address.taskId === address.taskId
    )
    const key = request && requestUserInputPayloadKey(request)
    const item =
      items.find(({ requestKey }) => requestKey === key) ??
      items.toSorted((a, b) => b.createdAt - a.createdAt)[0]
    interactions.open(item?.id)
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="min-h-11 shrink-0 text-current md:min-h-7"
      data-testid="open-pending-interaction"
      onClick={openRequest}
    >
      {t('standIn.native_input_pending_action')}
    </Button>
  )
}
