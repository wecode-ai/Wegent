import type { ProjectChatMessage } from '@wegent/chat-core'
import { useState } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'

export function ExternalTaskActions({
  message,
  actorId,
  cancel,
  translate: t,
}: {
  message: ProjectChatMessage
  actorId?: string | number | null
  cancel?(message: ProjectChatMessage): Promise<void>
  translate: CollaborationTranslate
}) {
  const [state, setState] = useState<'ready' | 'pending' | 'failed'>('ready')
  const ref = message.metadata.a2a as Record<string, unknown>
  if (ref.continued || message.status === 'cancelled') return null
  if (ref.state === 'TASK_STATE_REJECTED') return <p role="status">{t('externalAgent.rejected')}</p>
  if (message.status === 'completed' || message.status === 'failed') return null
  const hint =
    ref.state === 'TASK_STATE_INPUT_REQUIRED'
      ? t('externalAgent.waiting')
      : ref.state === 'TASK_STATE_AUTH_REQUIRED'
        ? t('externalAgent.authenticate')
        : null
  const mine = actorId != null && String(actorId) === ref.actorId
  if (!mine || !cancel) return null
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 text-sm text-text-secondary">
      {hint ? <span role="status">{hint}</span> : null}
      <Button
        type="button"
        variant="secondary"
        disabled={state === 'pending'}
        data-testid={`external-agent-cancel-${message.messageId}`}
        onClick={async () => {
          setState('pending')
          try {
            await cancel(message)
          } catch {
            setState('failed')
          }
        }}
      >
        {t(state === 'pending' ? 'externalAgent.cancelling' : 'externalAgent.cancel')}
      </Button>
      {state === 'failed' ? <span role="alert">{t('externalAgent.failed')}</span> : null}
    </div>
  )
}
