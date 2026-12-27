import type { MarkdownFileOpenOptions } from '@wegent/collaboration/markdown'
import { resolveMarkdownFilePath } from './workspaceFilePaths'
import { useCallback, useState } from 'react'

export function useWorkspaceMarkdownFileNavigation({
  documentPath,
  onOpenFile,
  navigateWithDirtyGuard,
  onOpenFileTab,
}: {
  documentPath?: string
  onOpenFile: (path: string, options?: MarkdownFileOpenOptions) => void
  navigateWithDirtyGuard: (action: () => void) => void
  onOpenFileTab?: (path: string) => void
}) {
  const [errorDocumentPath, setErrorDocumentPath] = useState<string | null>(null)
  const openFile = useCallback(
    (path: string, options?: MarkdownFileOpenOptions) => {
      if (!documentPath) return
      setErrorDocumentPath(null)
      try {
        const resolvedPath = path ? resolveMarkdownFilePath(documentPath, path) : documentPath
        const targeted =
          options?.lineStart !== undefined || options?.fragment || options?.isDirectory
        if (onOpenFileTab && !targeted) {
          navigateWithDirtyGuard(() => onOpenFileTab(resolvedPath))
        } else {
          const open = () => onOpenFile(resolvedPath, options)
          if (targeted) navigateWithDirtyGuard(open)
          else open()
        }
      } catch {
        setErrorDocumentPath(documentPath)
      }
    },
    [documentPath, onOpenFile, onOpenFileTab, navigateWithDirtyGuard]
  )
  return { openFile, navigationError: Boolean(documentPath && errorDocumentPath === documentPath) }
}
