// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from 'react'
import { Button } from '../markdown/Button'
import type { AgentInstance, AgentInstances } from './agentInstance'
import type { MarketCopy } from './agentMarketModel'
import { ConfirmDialog } from './ConfirmDialog'
import { usePanelData } from './usePanelData'

type Copy = MarketCopy['instance']

export function instanceFailureMessage(error: unknown, copy: Copy, fallback = copy.loadFailed) {
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 403) return copy.forbidden
  // A missing route and a resource hidden from the caller can both return 404.
  return status === 404 ? copy.unavailable : fallback
}

export function instanceScope(instance: AgentInstance, copy: Copy) {
  return instance.namespace === 'default'
    ? copy.personal.replace('{{owner}}', instance.owner_id)
    : copy.group.replace('{{name}}', () => instance.namespace)
}

export function AgentInstancePanel({
  api,
  team,
  copy,
  onContact,
  manage = false,
}: {
  api: AgentInstances
  team: number
  copy: Copy
  onContact?(instanceId: string): void
  manage?: boolean
}) {
  const load = useCallback(() => api.get(team), [api, team])
  const { data, error, loading, refresh, setData } = usePanelData(load)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const enabled = Boolean(data?.instance_id)
  const change = async () => {
    if (!data?.can_manage || pending || loading) return
    setPending(true)
    setFailure(undefined)
    try {
      setData(await api.set(team, data, !enabled))
    } catch (reason) {
      setFailure(instanceFailureMessage(reason, copy, copy.changeFailed))
      await refresh()
    } finally {
      setConfirm(false)
      setPending(false)
    }
  }
  if (error !== undefined)
    return (
      <div className="flex flex-wrap items-center gap-2" role="alert">
        {instanceFailureMessage(error, copy)}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="agent-instance-retry"
          onClick={refresh}
        >
          {copy.retry}
        </Button>
      </div>
    )
  if (!data) return <span role="status">{copy.loading}</span>
  if (!manage && !enabled)
    return <p className="text-sm text-text-secondary">{instanceScope(data, copy)}</p>
  return (
    <section className="my-3 grid gap-2 text-sm" data-testid="agent-instance">
      <h3 className="font-medium">
        {copy.title} · {instanceScope(data, copy)}
      </h3>
      <p role="status" className="text-text-secondary">
        {enabled ? copy.active : data.can_manage ? copy.inactive : copy.inactiveContact}
      </p>
      {failure && <p role="alert">{failure}</p>}
      <div className="flex flex-wrap gap-2">
        {manage && data.can_manage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || loading}
            data-testid="agent-instance-toggle"
            onClick={() => (enabled ? setConfirm(true) : void change())}
          >
            {pending ? copy.saving : enabled ? copy.disable : copy.enable}
          </Button>
        )}
        {enabled && onContact && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || loading}
            data-testid="agent-instance-contact"
            onClick={() => onContact(data.instance_id!)}
          >
            {copy.contact}
          </Button>
        )}
      </div>
      {confirm && (
        <ConfirmDialog
          open
          title={copy.disable}
          description={copy.confirmDisable}
          pending={pending}
          cancelLabel={copy.cancel}
          confirmLabel={copy.disable}
          confirmTestId="agent-instance-confirm-disable"
          cancelTestId="agent-instance-cancel"
          onClose={() => setConfirm(false)}
          onConfirm={() => void change()}
        />
      )}
    </section>
  )
}
