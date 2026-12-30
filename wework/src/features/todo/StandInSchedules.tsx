import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  EmbeddedAutomations,
  type AutomationNavigationHandle,
  type ScheduleOwner,
  type ScheduleOwnerAddress,
} from '@/features/dsh-runtime/EmbeddedAutomations'
import { useTranslation } from '@/hooks/useTranslation'
import { ArrowLeft } from 'lucide-react'
import { scheduleOwnerKey } from '../../../dsh/ui-automations/src/contract'
import { standInRoleChoices } from './standInRoleChoices'
import type { StandInRoleCatalog } from './useStandInRoleCatalog'

import {
  ScheduleContext,
  ScheduleEditorContext,
  useStandInSchedules,
  type ScheduleController,
  type InitialSchedule,
  type Scope,
} from './standInScheduleContext'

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
        else if (next === 'personal') editorRef.current?.returnToList?.()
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

export function StandInSchedulePane({
  owner,
  preferredOwner = owner,
  directory,
  directoryIncomplete,
  userId,
  showBack,
  active = true,
}: {
  owner?: ScheduleOwner
  preferredOwner?: ScheduleOwnerAddress
  active?: boolean
  directory: StandInRoleCatalog
  directoryIncomplete?: boolean
  userId: number
  showBack?: boolean
}) {
  const { t } = useTranslation('common')
  const schedules = useStandInSchedules()
  const editorRef = useContext(ScheduleEditorContext)
  const personal = schedules?.mode === 'personal'
  const { roles, primaryDeviceId, retired } = directory
  const catalog = useMemo(() => {
    if (!personal) return
    const members = new Map<string, ScheduleOwner>()
    const deviceIds = new Set<string>()
    function add(member: ScheduleOwner) {
      members.set(scheduleOwnerKey(member), member)
      deviceIds.add(member.deviceId)
    }
    if (primaryDeviceId && !retired.has('@primary'))
      add({
        userId,
        roleId: '@primary',
        deviceId: primaryDeviceId,
        name: t('standIn.personal.default_role'),
      })
    const { directory: byKey, choices } = standInRoleChoices(
      roles,
      t('standIn.personal.unnamed_assistant')
    )
    for (const { value, label } of choices) {
      const role = byKey.get(value)!
      if (!role.executionDeviceId || retired.has(role.id)) continue
      for (const id of role.previousExecutionDevices ?? []) deviceIds.add(id)
      add({
        userId,
        roleId: role.id,
        deviceId: role.executionDeviceId,
        name: label,
      })
    }
    return {
      userId,
      members,
      deviceIds: [...deviceIds].sort(),
    }
  }, [personal, roles, userId, primaryDeviceId, retired, t])
  if (!schedules?.mode) return null
  const selected = personal ? undefined : owner
  const initial = schedules.initialSchedule
  const matchingDraft =
    !personal &&
    initial &&
    selected &&
    selected.userId === initial.owner.userId &&
    scheduleOwnerKey(selected) === scheduleOwnerKey(initial.owner)
      ? initial
      : undefined
  return (
    <section
      data-testid="stand-in-schedules"
      data-scope={schedules.mode}
      aria-label={t(personal ? 'workbench.automation' : 'standIn.workspace.time_connection')}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {showBack && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="stand-in-schedule-back"
          className="shrink-0 self-start gap-1 py-2 font-normal text-text-secondary hover:bg-sidebar-hover"
          onClick={() => schedules.requestLeave(() => undefined)}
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
        {!personal && !selected ? (
          <p role="status" className="p-5 text-sm text-text-secondary">
            {t('standIn.workspace.schedule_no_owner')}
          </p>
        ) : (
          <EmbeddedAutomations
            key={
              selected
                ? JSON.stringify([selected.userId, selected.roleId, selected.deviceId])
                : `personal-${userId}`
            }
            ref={editorRef}
            active={active}
            scheduleDirectory={catalog}
            preferredScheduleOwner={personal ? preferredOwner : undefined}
            directoryIncomplete={directoryIncomplete}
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
