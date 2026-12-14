'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import client, { ApiError } from '@/apis/client'
import { getGroup } from '@/apis/groups'
import { Button } from '@/components/ui/button'
import { useUser } from '@/features/common/UserContext'
import { useSessionToken } from '@/hooks/useSessionToken'
import { useTranslation } from '@/hooks/useTranslation'
import type { Group } from '@/types/group'
import { GroupMembersDialog } from './GroupMembersDialog'

export function GroupDeepLink({ onSuccess }: { onSuccess: () => void }) {
  const params = useSearchParams()
  const pathname = usePathname()
  const router = useRouter()
  const { user } = useUser()
  useSessionToken()
  const name = params.get('group')
  if (!name || !user) return null
  const scope = client.getCacheScope()
  const close = () => {
    const next = new URLSearchParams(params.toString())
    next.delete('group')
    router.replace(`${pathname}?${next.toString()}`, { scroll: false })
  }
  return (
    <GroupTarget
      key={JSON.stringify([name, user.id, scope])}
      name={name}
      scope={scope}
      userId={user.id}
      onClose={close}
      onSuccess={onSuccess}
    />
  )
}

type TargetState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; group: Group }

function GroupTarget({
  name,
  scope,
  userId,
  onClose,
  onSuccess,
}: {
  name: string
  scope: unknown
  userId: number
  onClose: () => void
  onSuccess: () => void
}) {
  const { t } = useTranslation('groups')
  const [state, setState] = useState<TargetState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [closed, setClosed] = useState(false)
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let active = true
    setState({ status: 'loading' })
    getGroup(name)
      .then(group => {
        if (active && client.getCacheScope() === scope) setState({ status: 'ready', group })
      })
      .catch((error: unknown) => {
        if (!active || client.getCacheScope() !== scope) return
        const status = error instanceof ApiError ? error.status : null
        const message =
          status === 403 || status === 401
            ? 'targetForbidden'
            : status === 404
              ? 'targetMissing'
              : 'targetFailed'
        setState({ status: 'error', message })
      })
    return () => {
      active = false
    }
  }, [name, scope, attempt])
  const current = () => alive.current && client.getCacheScope() === scope
  const close = () => {
    if (!current()) return
    setClosed(true)
    onClose()
  }
  if (closed) return null
  if (state.status === 'loading') return <p role="status">{t('groupManager.targetLoading')}</p>
  if (state.status === 'error')
    return (
      <div role="alert" className="space-y-2">
        <p>{t(`groupManager.${state.message}`)}</p>
        <Button
          variant="outline"
          className="min-h-11 min-w-11"
          data-testid="group-target-retry"
          onClick={() => setAttempt(value => value + 1)}
        >
          {t('groupManager.targetRetry')}
        </Button>
        <Button
          variant="ghost"
          className="min-h-11 min-w-11"
          data-testid="group-target-dismiss"
          onClick={close}
        >
          {t('groupManager.targetDismiss')}
        </Button>
      </div>
    )
  return (
    <GroupMembersDialog
      isOpen
      group={state.group}
      currentUserId={userId}
      onClose={close}
      onSuccess={() => {
        if (current()) onSuccess()
      }}
    />
  )
}
