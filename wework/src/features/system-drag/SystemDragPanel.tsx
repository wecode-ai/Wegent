import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import { readWorkspacePathDragData } from '@/lib/workspace-path-transfer'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { AlertCircle, Archive, Check, CornerDownRight, MessageSquarePlus, X } from 'lucide-react'
import type { DragEvent } from 'react'
import { useCallback, useState, useSyncExternalStore } from 'react'
import type { DropAction } from './systemDragPanelModel'
import { createSystemDragPanelModel } from './systemDragPanelModel'

const panelMarkers = new WeakMap<
  HTMLElement,
  { owners: Set<object>; previous: string | undefined }
>()

export function SystemDragPanel() {
  const { t } = useTranslation('common')
  const [model] = useState(createSystemDragPanelModel)
  const { activeAction, conversationTitle, dropStatus } = useSyncExternalStore(
    model.subscribe,
    model.getSnapshot,
    model.getSnapshot
  )
  const dismiss = model.dismiss
  useEscapeKey(dismiss)
  const bindPanel = useCallback((node: HTMLElement | null) => {
    if (!node) return
    const root = node.ownerDocument.documentElement
    let marker = panelMarkers.get(root)
    if (!marker) {
      marker = { owners: new Set(), previous: root.dataset.systemDragPanel }
      panelMarkers.set(root, marker)
    }
    const owner = {}
    marker.owners.add(owner)
    root.dataset.systemDragPanel = 'true'
    return () => {
      if (!marker.owners.delete(owner) || marker.owners.size) return
      panelMarkers.delete(root)
      if (marker.previous === undefined) delete root.dataset.systemDragPanel
      else root.dataset.systemDragPanel = marker.previous
    }
  }, [])
  const handleTextDrop = (action: DropAction, event: DragEvent<HTMLDivElement>) => {
    const text = event.dataTransfer.getData('text/plain').trim()
    const paths = readWorkspacePathDragData(event.dataTransfer)?.map(entry => entry.path) ?? []
    event.preventDefault()
    model.drop(action, text, paths, performance.timeOrigin + event.timeStamp)
  }

  const zones = [
    {
      action: 'new-chat' as const,
      icon: MessageSquarePlus,
      title: t('workbench.system_drag_new_chat', '创建新对话'),
      detail: t('workbench.system_drag_new_chat_detail', '填入新对话草稿'),
    },
    {
      action: 'follow-up' as const,
      icon: CornerDownRight,
      title: t('workbench.system_drag_follow_up', '追问'),
      detail: conversationTitle ?? t('workbench.system_drag_follow_up_detail', '附加到当前对话'),
    },
    {
      action: 'stash' as const,
      icon: Archive,
      title: t('workbench.system_drag_stash', '临时暂存'),
      detail: t('workbench.system_drag_stash_detail', '保存到快捷短语暂存区'),
    },
  ]
  const completedZone = dropStatus
    ? zones.find(zone => zone.action === dropStatus.action)
    : undefined

  return (
    <main
      ref={bindPanel}
      data-testid="system-drag-panel"
      className="mx-auto h-[60px] w-[440px] bg-transparent p-1"
    >
      <section className="relative h-full overflow-hidden rounded-xl border border-border bg-background/95 shadow-lg backdrop-blur-md">
        <div className="flex h-full">
          <aside
            data-testid="system-drag-brand"
            className="pointer-events-none flex w-16 shrink-0 flex-col items-center justify-center gap-0.5 border-r border-border/70 bg-muted/40"
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-text-primary text-xs font-bold text-background">
              W
            </span>
            <span className="text-xs font-semibold leading-none tracking-tight text-text-secondary">
              Wework
            </span>
          </aside>
          {dropStatus && completedZone ? (
            <div
              data-testid={`system-drag-${dropStatus.kind}-feedback`}
              className="flex min-w-0 flex-1 items-center justify-center gap-2 px-4 text-center"
              role="status"
            >
              <span
                className={`flex h-7 w-7 items-center justify-center rounded-lg ${dropStatus.kind === 'success' ? 'bg-success/10 text-success' : 'bg-destructive/10 text-destructive'}`}
              >
                {dropStatus.kind === 'success' ? (
                  <Check className="h-4 w-4" />
                ) : (
                  <AlertCircle className="h-4 w-4" />
                )}
              </span>
              <div>
                <div className="text-xs font-medium">
                  {dropStatus.kind === 'success'
                    ? t('workbench.system_drag_added', '已添加')
                    : t('workbench.system_drag_failed', '添加失败')}
                </div>
                <div className="text-xs text-text-muted">{completedZone.title}</div>
              </div>
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-stretch p-1">
              {zones
                .filter(zone => zone.action !== 'follow-up' || conversationTitle)
                .map(({ action, icon: Icon, title, detail }) => (
                  <div
                    key={action}
                    data-testid={`system-drag-${action}-zone`}
                    className={`relative grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] content-center items-center rounded-lg border text-left text-xs leading-none transition-colors duration-150 after:absolute after:-right-0.5 after:top-2 after:h-[calc(100%-1rem)] after:w-px after:bg-border last:after:hidden ${conversationTitle ? 'gap-x-1 px-1' : 'gap-x-2 px-2'} ${activeAction === action ? 'border-text-primary/15 bg-muted shadow-sm' : 'border-transparent'}`}
                    onDragOver={event => {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'copy'
                      model.setActiveAction(action)
                    }}
                    onDrop={event => handleTextDrop(action, event)}
                  >
                    <span
                      className={`flex shrink-0 items-center justify-center rounded-md transition-colors ${conversationTitle ? 'size-4' : 'row-span-2 size-6'} ${activeAction === action ? 'bg-text-primary text-background' : 'bg-muted text-text-secondary'}`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </span>
                    <div className="font-medium">{title}</div>
                    <div
                      className={`text-text-muted ${conversationTitle ? 'col-span-2' : ''} ${action === 'follow-up' && activeAction !== action ? 'truncate' : ''}`}
                    >
                      {activeAction === action
                        ? t('workbench.system_drag_release', '松开即可添加')
                        : detail}
                    </div>
                  </div>
                ))}
            </div>
          )}
          <div
            className="flex w-8 shrink-0 items-center justify-center"
            onDragOver={event => event.preventDefault()}
            onDrop={event => {
              event.preventDefault()
              dismiss()
            }}
          >
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="system-drag-close-button"
              aria-label={t('common.close', '关闭')}
              showTooltip={false}
              onClick={dismiss}
              className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </ControlButton>
          </div>
        </div>
      </section>
    </main>
  )
}
