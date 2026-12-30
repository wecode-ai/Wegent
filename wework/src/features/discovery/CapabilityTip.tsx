import { useCallback, useRef, useState } from 'react'
import { useIntersectionEvent } from '@wegent/collaboration/dom-events'
import { Lightbulb, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { workbenchOwnershipKey } from '@/features/workbench/workbenchOwnership'
import { capabilities, claimSuggestion, type Capability } from './capabilitySuggestions'

export function CapabilityTip({ id, source }: { id: Capability; source: string }) {
  const connection = useCloudConnection()
  const scope = workbenchOwnershipKey(connection, connection.user)
  return <Tip key={JSON.stringify([scope, id, source])} scope={scope} id={id} source={source} />
}

function Tip({ scope, id, source }: { scope: string; id: Capability; source: string }) {
  const { t } = useTranslation('common')
  const anchor = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [dismiss, setDismiss] = useState<'waiting' | null | (() => void)>('waiting')
  const observe = useCallback<IntersectionObserverCallback>(
    (entries, observer) => {
      if (!entries.at(-1)?.isIntersecting) return
      observer.disconnect()
      void claimSuggestion(scope, id, source).then(action => setDismiss(() => action ?? null))
    },
    [scope, id, source]
  )
  useIntersectionEvent(anchor, observe, { enabled: dismiss === 'waiting' })
  if (dismiss === 'waiting') return <div ref={anchor} />
  if (!dismiss) return null
  const copy = capabilities[id]
  return (
    <aside
      data-testid="capability-tip"
      className="my-2 flex items-start gap-2 rounded-xl bg-muted/50 px-3 py-2 text-sm text-text-secondary"
    >
      <Lightbulb aria-hidden className="mt-2 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="py-1.5">{t(copy.label)}</span>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="px-0"
            data-testid="capability-tip-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? 'discovery.collapse' : 'discovery.learn')}
          </Button>
        </div>
        {expanded && <p className="pb-1 leading-relaxed">{t(copy.instructions)}</p>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        data-testid="capability-tip-dismiss"
        aria-label={t('discovery.dismiss')}
        onClick={() => {
          void dismiss()
          setDismiss(null)
        }}
      >
        <X aria-hidden />
      </Button>
    </aside>
  )
}
