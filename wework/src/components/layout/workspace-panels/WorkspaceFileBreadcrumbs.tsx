import type { MenuPosition } from '@/components/common/ActionMenu'
import { Tooltip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { WorkspaceFileApi, WorkspaceFileEntry, WorkspaceTarget } from '@/types/workspace-files'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopupSurface } from '@wegent/collaboration/controls/recipes'
import { ChevronRight } from 'lucide-react'
import { Fragment, useState } from 'react'
import { WorkspaceDirectoryPicker } from './WorkspaceDirectoryPicker'
import { workspaceFileBreadcrumbs } from './workspaceFileBreadcrumbModel'

export function WorkspaceFileBreadcrumbs({
  path,
  isDirectory,
  target,
  api,
  onSelect,
  onPathContextMenu,
}: {
  path: string
  isDirectory: boolean
  target: WorkspaceTarget
  api: WorkspaceFileApi
  onSelect: (entry: WorkspaceFileEntry) => void
  onPathContextMenu: (path: string, isDirectory: boolean, position: MenuPosition) => void
}) {
  const { prefix, crumbs } = workspaceFileBreadcrumbs(path, target.path, isDirectory)
  const [openPath, setOpenPath] = useState<string | null>(null)
  return (
    <div className="flex min-w-0 flex-row-reverse overflow-x-auto scrollbar-none">
      <div className="flex w-max shrink-0 items-center">
        <span className="sr-only">{prefix}</span>
        {crumbs.map((crumb, index) => {
          const file = index === crumbs.length - 1 && !isDirectory
          return (
            <Fragment key={crumb.path}>
              {index > 0 && (
                <>
                  <span className="sr-only">{crumbs[index - 1].path.endsWith('/') ? '' : '/'}</span>
                  <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-text-muted" />
                </>
              )}
              <Popover
                open={openPath === crumb.path}
                onOpenChange={(open, details) => {
                  const target = details.event?.target
                  if (
                    details.reason === 'outside-press' &&
                    target instanceof Element &&
                    target.closest(
                      '[data-testid="workspace-file-context-menu"], [data-testid="workspace-file-open-with-submenu"]'
                    )
                  ) {
                    details.cancel()
                    return
                  }
                  setOpenPath(current =>
                    open ? crumb.path : current === crumb.path ? null : current
                  )
                }}
              >
                <Tooltip label={crumb.path} onlyWhenTruncated="not-full">
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        data-testid={
                          file
                            ? 'workspace-file-name-button'
                            : `workspace-file-breadcrumb-${crumb.path}`
                        }
                        onContextMenu={event => {
                          event.preventDefault()
                          event.stopPropagation()
                          onPathContextMenu(crumb.path, !file, {
                            left: event.clientX,
                            top: event.clientY,
                          })
                        }}
                        onKeyDown={event => {
                          if (
                            !(
                              event.key === 'ContextMenu' ||
                              (event.shiftKey && event.key === 'F10')
                            )
                          )
                            return
                          event.preventDefault()
                          event.stopPropagation()
                          const rect = event.currentTarget.getBoundingClientRect()
                          onPathContextMenu(crumb.path, !file, {
                            left: rect.left,
                            top: rect.bottom,
                          })
                        }}
                        className="flex h-11 shrink-0 items-center whitespace-nowrap rounded-md px-1.5 text-sm hover:bg-muted data-[open]:bg-muted focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus md:h-7"
                      />
                    }
                  >
                    <span
                      className={
                        file
                          ? 'font-medium text-text-primary'
                          : index === 0
                            ? 'text-text-primary'
                            : undefined
                      }
                    >
                      {crumb.label}
                    </span>
                  </PopoverTrigger>
                </Tooltip>
                <>
                  <PopoverContent
                    data-testid={
                      file ? 'workspace-file-siblings-menu' : 'workspace-file-directory-menu'
                    }
                    aria-label={crumb.path}
                    align="start"
                    sideOffset={1}
                    collisionPadding={8}
                    className={cn(
                      controlPopupSurface,
                      'h-80 max-h-[var(--available-height)] w-80 max-w-[calc(100vw-1rem)] p-1'
                    )}
                  >
                    <WorkspaceDirectoryPicker
                      directoryPath={crumb.directoryPath}
                      activePath={crumb.activePath}
                      expandActive={crumb.expandActive}
                      target={target}
                      api={api}
                      onSelect={entry => {
                        setOpenPath(null)
                        onSelect(entry)
                      }}
                      onPathContextMenu={onPathContextMenu}
                    />
                  </PopoverContent>
                </>
              </Popover>
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}
