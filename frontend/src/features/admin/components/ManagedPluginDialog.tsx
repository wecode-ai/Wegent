'use client'

import { useEffect, useState, useMemo } from 'react'
import type { AdminUser } from '@/apis/admin'
import { apiClient } from '@/apis/client'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/hooks/useTranslation'

interface Selection {
  revision: number
  catalog: Record<string, string[]>
  versions: Record<string, string>
}

const endpoint = '/admin/managed-plugins'

export function ManagedPluginDialog({ user, close }: { user: AdminUser; close: () => void }) {
  const { t } = useTranslation('admin')
  const [draft, setDraft] = useState<Selection>()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [openId, setOpenId] = useState<string>()
  const [page, setPage] = useState(0)
  const [reload, setReload] = useState(0)
  const [loaded, setLoaded] = useState<Selection>()
  const [loadError, setLoadError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    apiClient
      .get<Selection>(endpoint + '?user_id=' + user.id, { signal })
      .then(result => {
        if (!signal.aborted) setLoaded(result)
      })
      .catch(() => {
        if (!signal.aborted) setLoadError(true)
      })
    return () => controller.abort()
  }, [user.id, reload])
  const data = draft ?? loaded
  const ids = useMemo(
    () =>
      loaded
        ? Array.from(new Set([...Object.keys(loaded.catalog), ...Object.keys(loaded.versions)]))
        : [],
    [loaded]
  )
  const history = useMemo(() => {
    if (!openId || !loaded) return []
    const order = new Intl.Collator('en', { numeric: true })
    return [...(loaded.catalog[openId] ?? [])].sort((a, b) => order.compare(b, a))
  }, [loaded, openId])
  const pageSize = 10
  const save = async () => {
    if (!draft || saving) return
    setSaving(true)
    try {
      await apiClient.put(endpoint, {
        user_id: user.id,
        revision: draft.revision,
        versions: draft.versions,
      })
      close()
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !saving) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('managed_plugins.title')}</DialogTitle>
          <DialogDescription>
            {t('managed_plugins.description', { name: user.user_name })}
          </DialogDescription>
        </DialogHeader>
        {failed || loadError ? (
          <div role="alert">
            <p>{t(failed ? 'managed_plugins.save_error' : 'managed_plugins.load_error')}</p>
            <Button
              data-testid="plugin-grants-reload"
              variant="outline"
              onClick={() => {
                setFailed(false)
                setDraft(undefined)
                setLoaded(undefined)
                setPage(0)
                setLoadError(false)
                setReload(n => n + 1)
              }}
            >
              {t('managed_plugins.reload')}
            </Button>
          </div>
        ) : !data ? (
          <p role="status">{t('managed_plugins.loading')}</p>
        ) : ids.length === 0 ? (
          <p>{t('managed_plugins.empty')}</p>
        ) : (
          <div className="max-h-[50vh] space-y-3 overflow-y-auto">
            {ids.slice(page * pageSize, (page + 1) * pageSize).map(id => {
              const versions = data.catalog[id] ?? []
              const selected = data.versions[id]
              return (
                <div key={id} className="space-y-1">
                  <label className="break-all text-sm" htmlFor={'plugin-' + id}>
                    {id}
                  </label>
                  <Select
                    disabled={saving}
                    onOpenChange={open => setOpenId(open ? id : undefined)}
                    value={selected ?? 'off'}
                    onValueChange={value => {
                      const next = { ...data.versions }
                      if (value === 'off') delete next[id]
                      else next[id] = value
                      setDraft({ ...data, versions: next })
                    }}
                  >
                    <SelectTrigger
                      className="min-h-11 md:min-h-9"
                      id={'plugin-' + id}
                      data-testid={'plugin-grant-' + id}
                    >
                      <SelectValue>{selected ?? t('managed_plugins.off')}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem data-testid={'plugin-off-' + id} value="off">
                        {t('managed_plugins.off')}
                      </SelectItem>
                      {selected && !versions.includes(selected) && (
                        <SelectItem disabled value={selected}>
                          {selected} ({t('managed_plugins.missing')})
                        </SelectItem>
                      )}
                      {openId === id &&
                        history.map(version => (
                          <SelectItem
                            key={version}
                            data-testid={'plugin-' + id + '-' + version}
                            value={version}
                          >
                            {version}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              )
            })}
            {ids.length > pageSize && (
              <div className="flex justify-between">
                <Button
                  data-testid="plugins-previous"
                  variant="outline"
                  disabled={page === 0}
                  onClick={() => setPage(page - 1)}
                >
                  {t('managed_plugins.previous')}
                </Button>
                <Button
                  data-testid="plugins-next"
                  variant="outline"
                  disabled={(page + 1) * pageSize >= ids.length}
                  onClick={() => setPage(page + 1)}
                >
                  {t('managed_plugins.next')}
                </Button>
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={saving}
            onClick={close}
            data-testid="plugin-grants-cancel"
          >
            {t('common:actions.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!draft || saving || failed || loadError}
            onClick={save}
            data-testid="plugin-grants-save"
          >
            {t('common:actions.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
