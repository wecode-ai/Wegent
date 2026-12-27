import type { WorkspaceTarget } from '@/types/workspace-files'
import type { OpenWorkspaceFileTab } from './workspaceFileTabs'
import type { MarkdownFileOpenOptions } from '@wegent/collaboration/markdown'
import { resolveMarkdownFilePath } from './workspaceFilePaths'
import { useCallback, useState } from 'react'

export function useWorkspaceMarkdownFileNavigation({
  target,
  documentPath,
  onOpenFile,
  navigateWithDirtyGuard,
  onOpenFileTab,
}: {
  target: WorkspaceTarget | null
  documentPath?: string
  onOpenFile: (path: string, options?: MarkdownFileOpenOptions) => void
  navigateWithDirtyGuard: (action: () => void) => void
  onOpenFileTab?: OpenWorkspaceFileTab
}) {
  const [errorDocumentPath, setErrorDocumentPath] = useState<string | null>(null)
  const openFile = useCallback(
    (path: string, options?: MarkdownFileOpenOptions) => {
      if (!documentPath) return
      setErrorDocumentPath(null)
      try {
        const resolvedPath = path ? resolveMarkdownFilePath(documentPath, path) : documentPath
        navigateWithDirtyGuard(() => {
          if (target && onOpenFileTab && !options?.isDirectory && resolvedPath !== documentPath) {
            onOpenFileTab(target, resolvedPath, options)
          } else {
            onOpenFile(resolvedPath, options)
          }
        })
      } catch {
        setErrorDocumentPath(documentPath)
      }
    },
    [target, documentPath, onOpenFile, onOpenFileTab, navigateWithDirtyGuard]
  )
  return { openFile, navigationError: Boolean(documentPath && errorDocumentPath === documentPath) }
}
