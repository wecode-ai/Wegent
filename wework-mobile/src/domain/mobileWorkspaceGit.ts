import {
  getDiffStats,
  getDiffFileStatus,
  parseUnifiedDiff,
} from '../../../packages/collaboration/src/conversation/parseUnifiedDiff'
import type { MobileWorkspaceChangedFile } from '@/types/workspaceGit'

/** Use the same file boundaries, status and line counts as the PC review pane. */
export function mobileWorkspaceChangedFiles(diff: string): MobileWorkspaceChangedFile[] {
  return parseUnifiedDiff(diff).map(section => ({
    ...section,
    ...getDiffStats(section.lines),
    status: getDiffFileStatus(section),
  }))
}

// Git -z paths are literal. User-input path normalizers trim valid filenames.
export function gitRelativePath(root: string, name: string): string {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(root)
  const separators = (value: string) => (windows ? value.replace(/\\/g, '/') : value)
  const prefix = separators(root).replace(/\/+$/, '') + '/'
  const path = separators(name)
  const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
  if (
    !relative ||
    relative.includes('\0') ||
    relative.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
    (windows && /^[a-z]:/i.test(relative))
  )
    throw new Error(!name ? '文件差异路径无效' : '当前更改中没有该文件的差异')
  return relative
}

export function selectedGitPatch(text: string, path: string): string {
  if (text.startsWith('diff --cc ') || text.startsWith('* Unmerged path ')) return text
  // Parse only file headers. Large hunks must stay intact for fullscreen reuse.
  const matches: string[] = []
  let renamed: string | undefined
  for (const chunk of text.split(/(?=^diff --git )/m)) {
    const boundary = chunk.indexOf('\n@@')
    const [header] = parseUnifiedDiff(boundary < 0 ? chunk : chunk.slice(0, boundary))
    if (header?.path === path) matches.push(chunk)
    else if (header?.oldPath === path) renamed = chunk
  }
  const selected = matches.length ? matches.join('') : renamed
  if (!selected) throw new Error('当前更改中没有该文件的差异')
  return selected
}
