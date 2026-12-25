import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import {
  resolveRuntimeProviderExtension,
  type CustomMcpEdit,
  type CustomMcpList,
} from '@/providers'
import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { DeleteIconButton } from '@wegent/collaboration/controls/DeleteIconButton'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { Button } from '@wegent/collaboration/markdown/Button'
import { LoaderCircle, Pencil, Plus, Server } from 'lucide-react'
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { CustomMcpEditor } from './CustomMcpEditor'

export function CustomMcpManagement({ onCloseShortcut }: { onCloseShortcut?: () => void }) {
  const [editor, setEditor] = useState<CustomMcpEdit | 'new' | null>(null)
  return (
    <section
      id="plugin-management-mcp-panel"
      role="tabpanel"
      aria-labelledby="plugin-management-mcp-tab"
      data-testid="plugin-management-mcp-panel"
      className="space-y-4"
    >
      {editor || onCloseShortcut ? (
        <CustomMcpEditor
          editing={editor && editor !== 'new' ? editor : undefined}
          onClose={onCloseShortcut ?? (() => setEditor(null))}
        />
      ) : (
        <CustomMcpListView onEdit={setEditor} />
      )}
    </section>
  )
}

function CustomMcpListView({ onEdit }: { onEdit(editor: CustomMcpEdit | 'new'): void }) {
  const { t } = useTranslation('common')
  const api = resolveRuntimeProviderExtension('plugins').customMcp
  const resource = useMemo(() => createAsyncResource('custom-mcp', () => api.list()), [api])
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const busy = pending || snapshot.status !== 'ready'
  const error =
    failure ?? (snapshot.status === 'error' ? t('workbench.custom_mcp.load_failed') : null)

  const refresh = useCallback(() => {
    setFailure(null)
    void resource.reload()
  }, [resource])

  const edit = useCallback(
    async (name: string) => {
      setPending(true)
      setFailure(null)
      try {
        onEdit(await api.read(name))
      } catch {
        setFailure(t('workbench.custom_mcp.read_failed', { name }))
      } finally {
        setPending(false)
      }
    },
    [api, onEdit, t]
  )

  const version = snapshot.data?.version
  const update = useCallback(
    async (name: string, enabled?: boolean) => {
      if (!version) return
      setPending(true)
      setFailure(null)
      try {
        if (enabled === undefined) await api.remove(name, version)
        else await api.setEnabled(name, enabled, version)
        refresh()
      } catch {
        setFailure(
          t(
            enabled === undefined
              ? 'workbench.custom_mcp.remove_failed'
              : 'workbench.custom_mcp.toggle_failed',
            { name }
          )
        )
      } finally {
        setPending(false)
        setConfirmation(null)
      }
    },
    [api, version, refresh, t]
  )

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {(pending || (snapshot.settled && snapshot.status === 'loading')) && (
          <LoaderCircle className="h-4 w-4 animate-spin text-text-secondary" aria-hidden />
        )}
        <p className="min-w-0 grow basis-48 text-sm text-text-secondary">
          {t('workbench.custom_mcp.scope')}
        </p>
        <Button
          type="button"
          size="sm"
          data-testid="plugin-mcp-add"
          disabled={pending}
          onClick={() => onEdit('new')}
        >
          <Plus aria-hidden />
          {t('workbench.custom_mcp.add')}
        </Button>
      </div>
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {error}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="plugin-mcp-retry"
            onClick={refresh}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      )}
      {!snapshot.settled && (
        <p role="status" className="text-sm text-text-secondary">
          {t('common.loading')}
        </p>
      )}
      {snapshot.status === 'ready' && snapshot.data?.items.length === 0 && (
        <p className="py-8 text-center text-sm text-text-secondary">
          {t('workbench.custom_mcp.empty')}
        </p>
      )}
      {!!snapshot.data?.items.length && (
        <fieldset className="min-w-0" disabled={busy} aria-busy={busy}>
          <ServerList
            items={snapshot.data.items}
            onEdit={edit}
            onRemove={setConfirmation}
            onToggle={update}
          />
        </fieldset>
      )}
      {confirmation && (
        <ConfirmDialog
          open
          title={t('workbench.custom_mcp.remove_title', { name: confirmation })}
          description={t('workbench.custom_mcp.remove_description')}
          cancelLabel={t('common.cancel')}
          confirmLabel={t('common.remove')}
          confirmTestId="plugin-mcp-confirm-remove"
          dialogTestId="plugin-mcp-remove-dialog"
          destructive
          pending={pending}
          onClose={() => setConfirmation(null)}
          onConfirm={() => void update(confirmation)}
        />
      )}
    </>
  )
}

const ServerList = memo(function ServerList({
  items,
  onEdit,
  onRemove,
  onToggle,
}: {
  items: CustomMcpList['items']
  onEdit(name: string): void
  onRemove(name: string): void
  onToggle(name: string, enabled: boolean): void
}) {
  const { t } = useTranslation('common')
  return (
    <div className="divide-y divide-border/30 rounded-xl border border-border/40">
      {items.map(({ name, transport, enabled }) => (
        <article
          key={name}
          data-testid={'plugin-mcp-row-' + name}
          className="flex min-h-[72px] items-center gap-2 px-3 py-3 md:gap-3 md:px-4"
        >
          <div className="hidden h-10 w-10 shrink-0 place-items-center rounded-lg bg-surface text-text-secondary md:grid">
            <Server className="h-4 w-4" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="break-words font-medium">{name}</h2>
            <p className="text-sm text-text-secondary">
              {transport === 'stdio' ? 'STDIO' : t('workbench.custom_mcp.http')}
            </p>
          </div>
          <Switch
            data-testid={'plugin-mcp-toggle-' + name}
            aria-label={t('workbench.custom_mcp.enable', { name })}
            checked={enabled}
            onCheckedChange={checked => void onToggle(name, checked)}
          />
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              type="button"
              data-testid={'plugin-mcp-edit-' + name}
              aria-label={t('workbench.custom_mcp.edit_named', { name })}
              onClick={() => void onEdit(name)}
            >
              <Pencil aria-hidden />
            </IconButton>
            <DeleteIconButton
              type="button"
              data-testid={'plugin-mcp-remove-' + name}
              aria-label={t('workbench.custom_mcp.remove_named', { name })}
              onClick={() => onRemove(name)}
            />
          </div>
        </article>
      ))}
    </div>
  )
})
