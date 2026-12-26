import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'

export const workspaceExportFormats = {
  document: ['pdf', 'docx', 'txt'],
  spreadsheet: ['pdf', 'xlsx', 'csv', 'tsv'],
  presentation: ['pdf', 'pptx'],
}
type Kind = keyof typeof workspaceExportFormats
type ExportTarget =
  | { ok: true; url: string; format: string; kind: Kind }
  | { ok: false; error: { code: string; message: string; recoverable: boolean } }

const officeParts = new Map([
  ['docx', 'word/document.xml'],
  ['xlsx', 'xl/workbook.xml'],
  ['pptx', 'ppt/presentation.xml'],
])
const editorPath =
  /^(\/(document|spreadsheets|presentation)\/(?:u\/[0-9]+\/)?d\/[A-Za-z0-9_-]+\/)(edit|view|preview|present)\/?$/

function rejected(code: string, message: string): ExportTarget {
  return { ok: false, error: { code, message, recoverable: true } }
}

export function workspaceExportTarget(pageUrl: string, format: unknown): ExportTarget {
  const page = typeof pageUrl === 'string' && pageUrl.length <= 8192 ? URL.parse(pageUrl) : null
  const match = page && editorPath.exec(page.pathname)
  if (
    !match ||
    page.origin !== 'https://docs.google.com' ||
    pageUrl.split(/[?#]/, 1)[0] !== page.origin + page.pathname ||
    (match[3] === 'present' && match[2] !== 'presentation')
  ) {
    return rejected('workspace_document_required', 'Open a Google Docs, Sheets or Slides document.')
  }
  const [, documentPath, product] = match
  const kind = product === 'spreadsheets' ? 'spreadsheet' : (product as Kind)
  const allowed = workspaceExportFormats[kind]
  if (typeof format !== 'string' || !allowed.includes(format)) {
    return rejected('invalid_export_format', 'Select a supported format: ' + allowed.join(', '))
  }

  // Build from the editor path only. Never replay sharing keys or other URL parameters.
  const target = new URL(documentPath + 'export', page.origin)
  if (kind === 'presentation') target.pathname += '/' + format
  else target.searchParams.set('format', format)
  if (format === 'csv' || format === 'tsv') {
    // A workbook export has no gid. A single-sheet export uses the active gid or
    // Google's first-sheet default if the open URL does not specify a selection.
    const ids = new Set([
      ...page.searchParams.getAll('gid'),
      ...new URLSearchParams(page.hash.slice(1)).getAll('gid'),
    ])
    const [gid] = ids
    if (
      ids.size > 1 ||
      (gid !== undefined && (!/^\d{1,10}$/.test(gid) || Number(gid) > 2147483647))
    ) {
      return rejected('invalid_sheet_gid', 'Select a single worksheet and try again.')
    }
    if (gid !== undefined) target.searchParams.set('gid', gid)
  }
  return { ok: true, url: target.href, kind, format }
}

async function hasOfficePart(
  file: FileHandle,
  part: string,
  signal?: AbortSignal
): Promise<boolean> {
  // The FileHandle owns the descriptor. Never inflate downloaded entries or
  // walk an unbounded directory on the Electron main process.
  const { fromFdPromise } = await import('yauzl')
  signal?.throwIfAborted()
  const zip = await fromFdPromise(file.fd, { autoClose: false, strictFileNames: true })
  let metadataBytes = 0
  for await (const entry of zip.eachEntry()) {
    signal?.throwIfAborted()
    metadataBytes += entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength
    if (entry.isEncrypted() || metadataBytes > 256 * 1024) return false
    if (entry.fileName === part && entry.uncompressedSize > 0) {
      const local = await zip.readLocalFileHeaderPromise(entry)
      return local.fileName.toString('utf8') === part && entry.compressedSize > 0
    }
    if (zip.entriesRead >= 256) return false
  }
  return false
}

function isExportText(prefix: Buffer, partial: boolean): boolean {
  const text = new TextDecoder('utf-8', { fatal: true })
    .decode(prefix, { stream: partial })
    .trimStart()
  return (
    text.length > 0 &&
    !text.includes('\0') &&
    !/^(?:%PDF-|<!doctype\b|<!--|<\?xml|<(?:html|head|title|meta|body|script|form|error)\b|\{\s*"error"\s*:)/i.test(
      text
    )
  )
}

export async function validateWorkspaceExport(
  filePath: string,
  format: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    signal?.throwIfAborted()
    const officePart = officeParts.get(format)
    if (!officePart && !['pdf', 'txt', 'csv', 'tsv'].includes(format)) return false
    const before = await lstat(filePath)
    signal?.throwIfAborted()
    if (!before.isFile() || !before.size) return false
    const file = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    )
    try {
      signal?.throwIfAborted()
      const current = await file.stat()
      signal?.throwIfAborted()
      if (
        !current.isFile() ||
        current.ino !== before.ino ||
        current.dev !== before.dev ||
        current.size !== before.size
      )
        return false
      const prefix = Buffer.alloc(Math.min(4096, current.size))
      if ((await file.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length) return false
      signal?.throwIfAborted()
      if (officePart) {
        return (
          prefix.length >= 4 &&
          prefix.readUInt32LE(0) === 0x04034b50 &&
          (await hasOfficePart(file, officePart, signal))
        )
      }
      if (format !== 'pdf') return isExportText(prefix, current.size > prefix.length)
      if (!/^%PDF-[12]\.\d\b/.test(prefix.toString('latin1', 0, 9))) return false
      if (current.size <= prefix.length) return prefix.includes('%%EOF')
      const tail = Buffer.alloc(1024)
      const result = await file.read(tail, 0, tail.length, current.size - tail.length)
      return result.bytesRead === tail.length && tail.includes('%%EOF')
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}
