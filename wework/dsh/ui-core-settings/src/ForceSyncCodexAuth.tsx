import { useMemo, useState } from 'react'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { createUserApi } from '@/api/users'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/devices'

interface Props {
  devices: DeviceInfo[]
  digest: string
  disabled: boolean
  sync: ReturnType<typeof createUserApi>['forceSyncCodexAuth']
  setNotice: (message: string | null) => void
  setError: (message: string | null) => void
}

export function ForceSyncCodexAuth({
  devices,
  digest,
  disabled,
  sync,
  setNotice,
  setError,
}: Props) {
  const { t } = useTranslation()
  const { targets, options } = useMemo(() => {
    const targets = new Map<string, DeviceInfo>()
    const options = devices
      .filter(device => device.device_type !== 'app')
      .map(device => {
        const key = String(device.id)
        targets.set(key, device)
        return (
          <SelectItem
            key={key}
            value={key}
            data-testid={`runtime-force-device-${device.device_id}`}
          >
            {device.name} ({device.device_id})
          </SelectItem>
        )
      })
    return { targets, options }
  }, [devices])
  const [selected, setSelected] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const target = selected ? targets.get(selected) : undefined
  const name = target?.name
  const id = target?.device_id
  async function submit() {
    if (!target || !id || !name || pending || disabled) return
    setPending(true)
    setError(null)
    setNotice(null)
    try {
      const result = await sync(target.id, id, digest)
      if (result.device_id !== id) throw new Error('Unexpected target')
      if (result.status === 'busy') {
        setError(t('workbench.runtime_force_busy', { name }))
      } else if (result.status === 'updated') {
        setNotice(t('workbench.runtime_force_updated', { name }))
      } else {
        throw new Error('Unexpected sync receipt')
      }
    } catch {
      setError(t('workbench.runtime_force_failed', { name }))
    } finally {
      setPending(false)
      setOpen(false)
    }
  }
  return (
    <>
      <label htmlFor="runtime-force-target" className="text-xs text-text-secondary">
        {t('workbench.runtime_force_target')}
      </label>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SelectRoot<string>
          value={target ? selected : null}
          onValueChange={setSelected}
          disabled={disabled || pending || !targets.size}
        >
          <SelectTrigger
            id="runtime-force-target"
            data-testid="runtime-force-target"
            className="w-[152px]"
          >
            <span className="min-w-0 flex-1 truncate">
              {name ||
                t(targets.size ? 'workbench.runtime_force_choose' : 'workbench.runtime_force_none')}
            </span>
          </SelectTrigger>
          <SelectContent>{options}</SelectContent>
        </SelectRoot>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="runtime-force-sync"
          disabled={!name || disabled || pending}
          onClick={() => setOpen(true)}
        >
          {t('workbench.runtime_force_action')}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        destructive
        pending={pending}
        confirmDisabled={!name || disabled}
        title={t('workbench.runtime_force_title')}
        description={t('workbench.runtime_force_description', {
          name,
          id,
          digest: digest.slice(0, 12),
        })}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('workbench.runtime_force_confirm')}
        confirmTestId="runtime-force-confirm"
        onClose={() => setOpen(false)}
        onConfirm={() => void submit()}
      />
    </>
  )
}
