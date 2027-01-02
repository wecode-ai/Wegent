// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useState, useCallback, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Tag } from '@/components/ui/tag'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { type LucideIcon, Loader2 } from 'lucide-react'
import { PencilIcon, TrashIcon, GlobeAltIcon } from '@heroicons/react/24/outline'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import { AlertDialogAction, AlertDialogCancel } from '@/components/ui/alert-dialog'
import { ConfirmationDialog } from '@/components/common/ConfirmationDialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { AdminPublicConfig, PublicConfigCreate, PublicConfigUpdate } from '@/apis/admin'
import UnifiedAddButton from '@/components/common/UnifiedAddButton'
import { useApiScope, useCurrentApiScope } from '@/hooks/useApiScope'
import { useScopedResource } from '@/hooks/useScopedResource'

interface Props<T extends AdminPublicConfig> {
  resource: 'ghost' | 'shell' | 'bot'
  editor?: React.ComponentType<EditorProps<T>>
  icon: LucideIcon
  list: (page: number, limit: number, signal?: AbortSignal) => Promise<{ items: T[] }>
  create: (data: PublicConfigCreate) => Promise<T>
  update: (id: number, data: PublicConfigUpdate) => Promise<T>
  remove: (id: number) => Promise<void>
  summary: (item: T) => React.ReactNode
}

const successKeys = {
  create: 'success.created',
  update: 'success.updated',
  delete: 'success.deleted',
}
type Mutate = (action: keyof typeof successKeys, run: () => Promise<unknown>) => Promise<void>

const emptyForm = { name: '', namespace: 'default', config: '{}', is_active: true }

export default function PublicConfigList<T extends AdminPublicConfig>(props: Props<T>) {
  const { key, scope } = useApiScope()
  return <Catalog key={key} scope={scope} {...props} />
}

function Catalog<T extends AdminPublicConfig>({
  scope,
  resource,
  icon: Icon,
  editor: Editor = ConfigEditor,
  list,
  create,
  update,
  remove,
  summary,
}: Props<T> & { scope: unknown }) {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const label = (key: string, options?: { name?: string }) =>
    t('public_' + resource + 's.' + key, options)
  const isCurrent = useCurrentApiScope(scope)
  const load = useCallback((signal: AbortSignal) => list(1, 100, signal), [list])
  const page = useScopedResource(load, isCurrent)
  const items = page.data?.items ?? []
  const loading = page.status === 'loading'
  const [editing, setEditing] = useState<T | null>(null)
  const [open, setOpen] = useState(false)
  const [deleting, setDeleting] = useState<T | null>(null)
  const [saving, setSaving] = useState(false)

  function openEditor(item: T | null) {
    setEditing(item)
    setOpen(true)
  }

  async function mutate(action: 'create' | 'update' | 'delete', run: () => Promise<unknown>) {
    if (!isCurrent() || saving) return
    setSaving(true)
    try {
      await run()
      if (!isCurrent()) return
      toast({ title: label(successKeys[action]) })
      if (action !== 'delete') {
        setOpen(false)
        setEditing(null)
      }
      page.reload()
    } catch (error) {
      if (isCurrent())
        toast({
          variant: 'destructive',
          title: label('errors.' + action + '_failed'),
          description: (error as Error).message,
        })
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold text-text-primary mb-1">{label('title')}</h2>
        <p className="text-sm text-text-muted">{label('description')}</p>
      </div>

      {/* Content Container */}
      <div className="bg-base border border-border rounded-md p-2 w-full max-h-[70vh] flex flex-col overflow-y-auto">
        {page.status === 'failed' && (
          <div role="alert">
            {label('errors.load_failed')}
            <Button variant="outline" onClick={page.reload} data-testid={resource + '-retry'}>
              {t('common:actions.retry')}
            </Button>
          </div>
        )}
        {loading && (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-text-muted" />
          </div>
        )}

        {/* Empty State */}
        {page.status === 'ready' && items.length === 0 && (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <Icon className="w-12 h-12 text-text-muted mb-4" />
            <p className="text-text-muted">{label('no_' + resource + 's')}</p>
          </div>
        )}

        {/* Resource List */}
        {items.length > 0 && (
          <div className="flex-1 overflow-y-auto space-y-3 p-1">
            {items.map(item => {
              const detail = summary(item)
              return (
                <Card
                  key={item.id}
                  className="p-4 bg-base hover:bg-hover transition-colors border-l-2 border-l-primary"
                >
                  <div className="flex items-center justify-between min-w-0">
                    <div className="flex items-center space-x-3 min-w-0 flex-1">
                      <GlobeAltIcon className="w-5 h-5 text-primary flex-shrink-0" />
                      <div className="flex flex-col justify-center min-w-0 flex-1">
                        <div className="flex items-center space-x-2 min-w-0">
                          <h3 className="text-base font-medium text-text-primary truncate">
                            {item.display_name || item.name}
                          </h3>
                          {item.is_active ? (
                            <Tag variant="success">{label('status.active')}</Tag>
                          ) : (
                            <Tag variant="error">{label('status.inactive')}</Tag>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-xs text-text-muted flex-wrap">
                          <span>
                            {label('form.name')}: {item.name}
                          </span>
                          {detail && (
                            <>
                              <span>*</span>
                              {detail}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0 ml-3">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        data-testid={resource + '-edit-' + item.id}
                        onClick={() => openEditor(item)}
                        title={label('edit_' + resource)}
                      >
                        <PencilIcon className="w-4 h-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 hover:text-error"
                        onClick={() => {
                          setDeleting(item)
                        }}
                        data-testid={resource + '-delete-' + item.id}
                        title={label('delete_' + resource)}
                      >
                        <TrashIcon className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </Card>
              )
            })}
          </div>
        )}

        {/* Add Button */}
        {(!loading || page.data) && (
          <div className="border-t border-border pt-3 mt-3 bg-base">
            <div className="flex justify-center">
              <UnifiedAddButton data-testid={resource + '-add'} onClick={() => openEditor(null)}>
                {label('create_' + resource)}
              </UnifiedAddButton>
            </div>
          </div>
        )}
      </div>
      <Dialog
        open={open}
        onOpenChange={visible => {
          setOpen(visible)
          if (!visible) setEditing(null)
        }}
      >
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <Editor
            isCurrent={isCurrent}
            resource={resource}
            editing={editing}
            create={create}
            update={update}
            mutate={mutate}
            saving={saving}
            close={() => {
              setOpen(false)
              setEditing(null)
            }}
          />
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        open={!!deleting}
        onOpenChange={visible => {
          if (!visible) setDeleting(null)
        }}
        title={label('confirm.delete_title')}
        description={label('confirm.delete_message', { name: deleting?.name })}
      >
        <AlertDialogCancel data-testid={resource + '-delete-cancel'}>
          {t('common.cancel')}
        </AlertDialogCancel>
        <AlertDialogAction
          data-testid={resource + '-delete-confirm'}
          disabled={saving}
          onClick={() => deleting && mutate('delete', () => remove(deleting.id))}
          className="bg-error hover:bg-error/90"
        >
          {t('common.delete')}
        </AlertDialogAction>
      </ConfirmationDialog>
    </div>
  )
}

function parseConfig(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export type EditorProps<T extends AdminPublicConfig> = Pick<
  Props<T>,
  'resource' | 'create' | 'update'
> & {
  editing: T | null
  mutate: Mutate
  saving: boolean
  close: () => void
  isCurrent: () => boolean
}

export function ConfigEditor<T extends AdminPublicConfig>({
  resource,
  editing,
  create,
  update,
  mutate,
  saving,
  close,
  editDescription,
  children,
}: EditorProps<T> & {
  editDescription?: React.ReactNode
  children?: (
    json: Record<string, unknown> | null,
    change: (next: Record<string, unknown>) => void
  ) => React.ReactNode
}) {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const label = (key: string, options?: { name?: string }) =>
    t('public_' + resource + 's.' + key, options)

  const prefix = editing ? 'edit-' : ''
  const [formData, setFormData] = useState(() =>
    editing
      ? {
          name: editing.name,
          namespace: editing.namespace,
          config: JSON.stringify(editing.json, null, 2),
          is_active: editing.is_active,
        }
      : emptyForm
  )
  const json = useMemo(() => parseConfig(formData.config), [formData.config])
  const configError = json
    ? ''
    : label(formData.config.trim() ? 'errors.config_invalid_json' : 'errors.config_required')
  function save() {
    const name = formData.name.trim()
    const namespace = formData.namespace.trim()
    if (!name) {
      toast({ variant: 'destructive', title: label('errors.name_required') })
      return
    }
    if (!json) {
      toast({ variant: 'destructive', title: configError })
      return
    }
    if (!editing) {
      return mutate('create', () => create({ name, namespace: namespace || 'default', json }))
    }
    const changes: PublicConfigUpdate = { json }
    if (name !== editing.name) changes.name = name
    if (namespace !== editing.namespace) changes.namespace = namespace || 'default'
    if (formData.is_active !== editing.is_active) changes.is_active = formData.is_active
    return mutate('update', () => update(editing.id, changes))
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{label((editing ? 'edit_' : 'create_') + resource)}</DialogTitle>
        {(!editing || editDescription) && (
          <DialogDescription>
            {editing ? editDescription : label('create_description')}
          </DialogDescription>
        )}
      </DialogHeader>
      <div className="space-y-4 py-4">
        <div className="space-y-2">
          <Label htmlFor={prefix + 'name'}>
            {label('form.name')}
            {!editing && ' *'}
          </Label>
          <Input
            id={prefix + 'name'}
            data-testid={resource + '-' + prefix + 'name'}
            value={formData.name}
            onChange={e => setFormData({ ...formData, name: e.target.value })}
            placeholder={label('form.name_placeholder')}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={prefix + 'namespace'}>{label('form.namespace')}</Label>
          <Input
            id={prefix + 'namespace'}
            data-testid={resource + '-' + prefix + 'namespace'}
            value={formData.namespace}
            onChange={e => setFormData({ ...formData, namespace: e.target.value })}
            placeholder={label('form.namespace_placeholder')}
          />
        </div>
        {children?.(json, next =>
          setFormData({ ...formData, config: JSON.stringify(next, null, 2) })
        )}
        <div className="space-y-2">
          <Label htmlFor={prefix + 'config'}>
            {label('form.config')}
            {!editing && ' *'}
          </Label>
          <Textarea
            id={prefix + 'config'}
            data-testid={resource + '-' + prefix + 'config'}
            value={formData.config}
            onChange={e => {
              setFormData({ ...formData, config: e.target.value })
            }}
            placeholder={label('form.config_placeholder')}
            className={`font-mono text-sm min-h-[200px] ${configError ? 'border-error' : ''}`}
          />
          {configError && <p className="text-xs text-error">{configError}</p>}
          {!editing && <p className="text-xs text-text-muted">{label('form.config_hint')}</p>}
        </div>
        {editing && (
          <div className="flex items-center justify-between">
            <Label htmlFor="edit-is-active">{label('columns.status')}</Label>
            <div className="flex items-center gap-2">
              <span className="text-sm text-text-muted">
                {formData.is_active ? label('status.active') : label('status.inactive')}
              </span>
              <Switch
                id="edit-is-active"
                data-testid={resource + '-edit-active'}
                checked={formData.is_active}
                onCheckedChange={checked => setFormData({ ...formData, is_active: checked })}
              />
            </div>
          </div>
        )}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={close} data-testid={resource + '-cancel'}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" onClick={save} disabled={saving} data-testid={resource + '-save'}>
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t(editing ? 'common.save' : 'common.create')}
        </Button>
      </DialogFooter>
    </>
  )
}
