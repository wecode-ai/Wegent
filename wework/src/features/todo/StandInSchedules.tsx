import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  EmbeddedAutomations,
  type AutomationNavigationHandle,
  type ScheduleOwner,
} from '@/features/dsh-runtime/EmbeddedAutomations'
import { useTranslation } from '@/hooks/useTranslation'
import { ArrowLeft } from 'lucide-react'
import type { StandInRole } from '@/api/personalStandIn'

import {
  ScheduleContext,
  ScheduleEditorContext,
  useStandInSchedules,
  type ScheduleController,
  type InitialSchedule,
  type Scope,
} from './standInScheduleContext'

function ownerKey(owner: ScheduleOwner) {
  return JSON.stringify([owner.roleId, owner.deviceId])
}

export function StandInScheduleProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState<{ mode: Scope; initialSchedule?: InitialSchedule } | null>(null)
  const editorRef = useRef<AutomationNavigationHandle>(null)
  const controller = useMemo<ScheduleController>(() => {
    const change = (next: Scope | null, action?: () => void, initialSchedule?: InitialSchedule) => {
      const apply = () => {
        setPage(next ? { mode: next, initialSchedule } : null)
        action?.()
      }
      if (editorRef.current) editorRef.current.requestLeave(apply)
      else apply()
    }
    return {
      mode: page?.mode ?? null,
      initialSchedule: page?.initialSchedule,
      show(next, draft) {
        if (page?.mode !== next) change(next, undefined, draft)
      },
      requestLeave(action) {
        change(null, action)
      },
    }
  }, [page])
  return (
    <ScheduleContext.Provider value={controller}>
      <ScheduleEditorContext.Provider value={editorRef}>{children}</ScheduleEditorContext.Provider>
    </ScheduleContext.Provider>
  )
}

interface Directory {
  userId: number
  primaryDeviceId?: string
  roles: readonly StandInRole[]
  retired: ReadonlySet<string>
}

export function StandInSchedulePane({
  owner,
  directory,
  onBack,
  active = true,
}: {
  owner?: ScheduleOwner
  active?: boolean
  directory?: Directory
  onBack?: () => void
}) {
  const { t } = useTranslation('common')
  const schedules = useStandInSchedules()
  const editorRef = useContext(ScheduleEditorContext)
  const personal = schedules?.mode === 'personal'
  const [detail, setDetail] = useState<{ id: string; owner: ScheduleOwner }>()
  const { userId, roles, primaryDeviceId, retired } = directory ?? {}
  const catalog = useMemo(() => {
    if (!personal || !roles || userId == null) return
    const members = new Map<string, ScheduleOwner>()
    const byRole = new Map<string, ScheduleOwner>()
    function add(member: ScheduleOwner) {
      members.set(ownerKey(member), member)
      byRole.set(member.roleId, member)
    }
    if (primaryDeviceId && !retired?.has('@primary'))
      add({
        userId,
        roleId: '@primary',
        deviceId: primaryDeviceId,
        name: t('standIn.personal.default_role'),
      })
    for (const role of roles) {
      if (!role.executionDeviceId || retired?.has(role.id)) continue
      add({
        userId,
        roleId: role.id,
        deviceId: role.executionDeviceId,
        name: role.name?.trim() || t('standIn.personal.unnamed_assistant'),
      })
    }
    return {
      userId,
      members,
      byRole,
      preferred:
        owner && owner.userId === userId && members.has(ownerKey(owner))
          ? ownerKey(owner)
          : undefined,
      open: (id: string, target: ScheduleOwner) => setDetail({ id, owner: target }),
    }
  }, [personal, roles, userId, primaryDeviceId, retired, t, owner])
  if (!schedules?.mode) return null
  const selected = personal ? detail?.owner : owner
  const valid =
    !detail ||
    (catalog &&
      selected &&
      catalog.userId === selected.userId &&
      catalog.byRole.has(selected.roleId))
  const initial = schedules.initialSchedule
  const matchingDraft =
    !personal &&
    initial &&
    selected &&
    selected.userId === initial.owner.userId &&
    ownerKey(selected) === ownerKey(initial.owner)
      ? initial
      : undefined
  return (
    <section
      data-testid="stand-in-schedules"
      data-scope={schedules.mode}
      aria-label={t(personal ? 'workbench.automation' : 'standIn.workspace.time_connection')}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {!directory && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="stand-in-schedule-back"
          className="shrink-0 self-start gap-1 py-2 font-normal text-text-secondary hover:bg-sidebar-hover"
          onClick={() => schedules.requestLeave(() => onBack?.())}
        >
          <ArrowLeft aria-hidden="true" />
          {t('standIn.workspace.schedule_back')}
        </Button>
      )}
      <div
        className={
          selected
            ? 'mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col overflow-y-auto px-5 py-3'
            : 'flex min-h-0 flex-1 flex-col overflow-y-auto'
        }
      >
        {!valid || (!personal && !selected) ? (
          <p role="status" className="p-5 text-sm text-text-secondary">
            {t('standIn.workspace.schedule_no_owner')}
          </p>
        ) : (
          <EmbeddedAutomations
            key={
              selected
                ? JSON.stringify([selected.userId, selected.roleId, selected.deviceId, detail?.id])
                : 'personal'
            }
            ref={editorRef}
            active={active}
            scheduleDirectory={selected ? undefined : catalog}
            detailOnly={!!detail}
            initialAutomationId={detail?.id}
            onClose={detail ? () => setDetail(undefined) : undefined}
            scheduleOwnerName={selected?.name}
            initialSchedule={matchingDraft}
            standInOwner={selected && { userId: selected.userId, roleId: selected.roleId }}
            standInDeviceId={selected?.deviceId}
          />
        )}
      </div>
    </section>
  )
}
