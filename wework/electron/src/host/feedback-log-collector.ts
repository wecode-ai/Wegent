import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { redactFeedbackText } from '../runtime/log-redaction.js'

const DEFAULT_MAX_LOG_FAMILY_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_TOTAL_LOG_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_DIAGNOSTIC_FILE_BYTES = 256 * 1024
const DEFAULT_MAX_CHILD_LOG_FILE_BYTES = 512 * 1024
const MAX_DIAGNOSTIC_ENTRIES = 5
const MAX_CHILD_LOG_FILES_PER_SUBDIR = 3
const MAX_REMOTE_LOG_BYTES = 2 * 1024 * 1024

export interface RemoteDeviceLogFile {
  name: string
  content: string
  truncated?: boolean
  sourceBytes?: number
}

export interface RemoteDeviceLogBundle {
  deviceId: string
  deviceName?: string | null
  executorVersion?: string | null
  os?: string | null
  arch?: string | null
  logs: RemoteDeviceLogFile[]
  warning?: string | null
}

export interface LogCollectorTarget {
  entries: Array<{ archivePath: string; data: Buffer; previewable: boolean }>
  logFiles: Array<{ archivePath: string; sourceBytes: number }>
  warnings: Set<string>
  archivePaths: Set<string>
}

export async function collectRuntimeLogs(
  logDirectories: string[],
  maxLogFamilyBytes: number | undefined,
  target: LogCollectorTarget
): Promise<void> {
  const familyBudget = maxLogFamilyBytes ?? DEFAULT_MAX_LOG_FAMILY_BYTES
  let totalRemaining = Math.max(familyBudget, DEFAULT_MAX_TOTAL_LOG_BYTES)
  const seen = new Set<string>()
  const families = new Map<
    string,
    Array<{ fileName: string; path: string; order: number; size: number }>
  >()

  for (const directory of logDirectories) {
    const directoryEntries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        target.warnings.add('logs_unreadable')
      }
      return []
    })
    for (const entry of directoryEntries) {
      if (!entry.isFile() || !isRuntimeLogFile(entry.name)) continue
      const path = join(directory, entry.name)
      if (seen.has(path)) continue
      seen.add(path)
      const metadata = await lstat(path).catch(() => {
        target.warnings.add('logs_unreadable')
        return null
      })
      if (!metadata || !metadata.isFile()) continue
      const family = logFamilyDescriptor(entry.name)
      const key = `${directory}:${family.base}`
      const group = families.get(key) ?? []
      group.push({ fileName: entry.name, path, order: family.order, size: metadata.size })
      families.set(key, group)
    }
  }

  const orderedFamilies = [...families.values()].sort(
    (left, right) =>
      logFamilyPriority(left[0]?.fileName ?? '') - logFamilyPriority(right[0]?.fileName ?? '')
  )

  for (const group of orderedFamilies) {
    group.sort((left, right) => left.order - right.order)
    const familyLimitedByTotal = totalRemaining < familyBudget
    const initialFamilyBudget = Math.min(familyBudget, totalRemaining)
    let remaining = initialFamilyBudget
    let omittedOlderCount = 0
    for (const item of group) {
      if (remaining <= 0) {
        omittedOlderCount += 1
        continue
      }
      const tail = await readFileTailUtf8(item.path, remaining).catch(() => {
        target.warnings.add('logs_unreadable')
        return null
      })
      if (!tail) continue
      const archivePath = reserveLogArchivePath(item.fileName, target.archivePaths)
      const redactedBody = redactFeedbackText(tail.content)
      const redactedBytes = Buffer.byteLength(redactedBody, 'utf8')
      let truncated = tail.truncated
      let finalContent = redactedBody
      if (truncated || redactedBytes > remaining) {
        truncated = true
        const marker = tail.truncated
          ? `[truncated: omitted ${tail.omittedBytes} bytes from start of file]\n`
          : '[truncated: redacted log exceeded budget]\n'
        const markerBytes = Buffer.byteLength(marker, 'utf8')
        const bodyBudget = Math.max(0, remaining - markerBytes)
        const boundedBody =
          redactedBytes > bodyBudget
            ? truncateTextTailBytes(redactedBody, bodyBudget).text
            : redactedBody
        finalContent = `${marker}${boundedBody}`
      }
      if (truncated) {
        const budgetLabel = familyLimitedByTotal
          ? 'the total log budget'
          : 'the per-family log budget'
        target.warnings.add(
          `${archivePath} exceeded ${budgetLabel} and was truncated to the latest ${formatByteLimit(remaining)}`
        )
      }
      const data = Buffer.from(finalContent, 'utf8')
      target.entries.push({
        archivePath,
        data,
        previewable: true,
      })
      target.logFiles.push({ archivePath, sourceBytes: item.size })
      const consumed = data.byteLength
      remaining = truncated ? 0 : Math.max(0, remaining - consumed)
      totalRemaining = Math.max(0, totalRemaining - consumed)
    }
    if (omittedOlderCount > 0) {
      if (familyLimitedByTotal && initialFamilyBudget === 0) {
        target.warnings.add(
          `Skipped ${omittedOlderCount} file(s) for ${group[0]?.fileName ?? 'log'} after reaching the total log budget`
        )
      } else {
        const budgetDescription = familyLimitedByTotal
          ? `remaining total log budget (${formatByteLimit(initialFamilyBudget)})`
          : `${formatByteLimit(familyBudget)} per-family tail budget`
        target.warnings.add(
          `Skipped ${omittedOlderCount} older rotated file(s) for ${group[0]?.fileName ?? 'log'} after reaching the ${budgetDescription}`
        )
      }
    }
  }
}

export async function collectDiagnosticsSubdirectories(
  directories: string[],
  target: LogCollectorTarget
): Promise<void> {
  if (directories.length === 0) return
  for (const root of directories) {
    const topEntries = await readdir(root, { withFileTypes: true }).catch(() => [])
    const candidates: Array<{
      archiveName: string
      path: string
      mtimeMs: number
      size: number
    }> = []
    for (const entry of topEntries) {
      if (entry.isSymbolicLink()) continue
      const entryPath = join(root, entry.name)
      if (entry.isFile()) {
        if (!isDiagnosticArtifactFile(entry.name)) continue
        const meta = await lstat(entryPath).catch(() => null)
        if (!meta || !meta.isFile()) continue
        candidates.push({
          archiveName: sanitizePathSegment(entry.name),
          path: entryPath,
          mtimeMs: meta.mtimeMs,
          size: meta.size,
        })
        continue
      }
      if (!entry.isDirectory()) continue
      const dirMeta = await lstat(entryPath).catch(() => null)
      if (!dirMeta || !dirMeta.isDirectory() || dirMeta.isSymbolicLink()) continue
      const subEntries = await readdir(entryPath, { withFileTypes: true }).catch(() => [])
      for (const subEntry of subEntries) {
        if (!subEntry.isFile() || !isDiagnosticArtifactFile(subEntry.name)) continue
        const subPath = join(entryPath, subEntry.name)
        const subMeta = await lstat(subPath).catch(() => null)
        if (!subMeta || !subMeta.isFile()) continue
        candidates.push({
          archiveName: `${sanitizePathSegment(entry.name)}/${sanitizePathSegment(subEntry.name)}`,
          path: subPath,
          mtimeMs: subMeta.mtimeMs,
          size: subMeta.size,
        })
      }
    }
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
    for (const candidate of candidates.slice(0, MAX_DIAGNOSTIC_ENTRIES)) {
      const tail = await readFileTailUtf8(candidate.path, DEFAULT_MAX_DIAGNOSTIC_FILE_BYTES).catch(
        error => {
          target.warnings.add(
            redactFeedbackText(`Could not read diagnostic ${candidate.path}: ${error}`)
          )
          return null
        }
      )
      if (!tail) continue
      const archivePath = reserveArchivePath(
        `logs/diagnostics/${candidate.archiveName}`,
        target.archivePaths
      )
      const content = tail.truncated
        ? `[truncated: omitted ${tail.omittedBytes} bytes from start of file]\n${tail.content}`
        : tail.content
      target.entries.push({
        archivePath,
        data: Buffer.from(redactFeedbackText(content)),
        previewable: true,
      })
      target.logFiles.push({ archivePath, sourceBytes: candidate.size })
    }
  }
}

export async function collectChildLogDirectories(
  subdirs: Array<{ prefix: string; directory: string }>,
  target: LogCollectorTarget
): Promise<void> {
  if (subdirs.length === 0) return
  for (const { prefix, directory } of subdirs) {
    const dirEntries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    const candidates: Array<{ fileName: string; path: string; mtimeMs: number; size: number }> = []
    for (const entry of dirEntries) {
      if (!isRuntimeLogFile(entry.name)) continue
      const filePath = join(directory, entry.name)
      const meta = await lstat(filePath).catch(() => null)
      if (!meta || !meta.isFile()) continue
      candidates.push({
        fileName: entry.name,
        path: filePath,
        mtimeMs: meta.mtimeMs,
        size: meta.size,
      })
    }
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
    const safePrefix = sanitizePathSegment(prefix)
    for (const candidate of candidates.slice(0, MAX_CHILD_LOG_FILES_PER_SUBDIR)) {
      const tail = await readFileTailUtf8(candidate.path, DEFAULT_MAX_CHILD_LOG_FILE_BYTES).catch(
        error => {
          target.warnings.add(
            redactFeedbackText(`Could not read subprocess log ${candidate.path}: ${error}`)
          )
          return null
        }
      )
      if (!tail) continue
      const archivePath = reserveArchivePath(
        `logs/subprocesses/${safePrefix}/${sanitizePathSegment(candidate.fileName)}`,
        target.archivePaths
      )
      const content = tail.truncated
        ? `[truncated: omitted ${tail.omittedBytes} bytes from start of file]\n${tail.content}`
        : tail.content
      target.entries.push({
        archivePath,
        data: Buffer.from(redactFeedbackText(content)),
        previewable: true,
      })
      target.logFiles.push({ archivePath, sourceBytes: candidate.size })
    }
  }
}

export function collectRemoteDeviceLogs(
  bundles: RemoteDeviceLogBundle[],
  target: LogCollectorTarget
): void {
  if (bundles.length === 0) return
  for (const bundle of bundles) {
    const deviceSegment = sanitizePathSegment(bundle.deviceId || 'remote-device')
    if (bundle.warning) {
      target.warnings.add(`Remote device ${deviceSegment}: ${redactFeedbackText(bundle.warning)}`)
    }
    const headerParts = [
      bundle.deviceName ? `deviceName=${redactFeedbackText(bundle.deviceName)}` : null,
      bundle.executorVersion ? `executorVersion=${bundle.executorVersion}` : null,
      bundle.os ? `os=${bundle.os}` : null,
      bundle.arch ? `arch=${bundle.arch}` : null,
    ].filter(Boolean)
    const headerLine = headerParts.length > 0 ? `# remote-device ${headerParts.join(' ')}\n` : ''
    for (const file of bundle.logs ?? []) {
      if (typeof file.name !== 'string' || typeof file.content !== 'string') continue
      const safeSegments = file.name
        .split(/[\\/]+/)
        .filter(segment => segment && segment !== '.' && segment !== '..')
        .map(sanitizePathSegment)
      if (safeSegments.length === 0) continue
      const boundedContent = truncateTextTailBytes(file.content, MAX_REMOTE_LOG_BYTES)
      const truncated = Boolean(file.truncated || boundedContent.truncated)
      const body = `${headerLine}${truncated ? '[truncated: remote log tail]\n' : ''}${boundedContent.text}`
      const archivePath = reserveArchivePath(
        `logs/remote/${deviceSegment}/${safeSegments.join('/')}`,
        target.archivePaths
      )
      target.entries.push({
        archivePath,
        data: Buffer.from(redactFeedbackText(body)),
        previewable: true,
      })
      target.logFiles.push({
        archivePath,
        sourceBytes:
          typeof file.sourceBytes === 'number' && Number.isFinite(file.sourceBytes)
            ? file.sourceBytes
            : Buffer.byteLength(file.content, 'utf8'),
      })
    }
  }
}

export function serializeBoundedDiagnostics(
  name: string,
  diagnostics: unknown,
  maxBytes: number,
  warnings: Set<string>,
  redactJson: (value: unknown) => unknown
): string | null {
  const redacted = redactJson(diagnostics)
  const full = JSON.stringify(redacted, null, 2)
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full
  if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
    const record = redacted as Record<string, unknown>
    if (Array.isArray(record.events)) {
      const events = record.events
      const rest = { ...record }
      delete rest.events
      let low = 0
      let high = events.length
      let best: string | null = null
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const candidate = JSON.stringify(
          {
            ...rest,
            truncated: true,
            omittedEventCount: events.length - mid,
            events: events.slice(events.length - mid),
          },
          null,
          2
        )
        if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
          best = candidate
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
      if (best != null) {
        warnings.add(`${name} diagnostics exceeded 256 KB and were truncated to the latest events`)
        return best
      }
    }
  }
  warnings.add(`${name} diagnostics exceeded 256 KB and were skipped`)
  return null
}

function isRuntimeLogFile(fileName: string): boolean {
  return /\.log(?:\.\d+|\.bak)?$/i.test(fileName)
}

function isDiagnosticArtifactFile(fileName: string): boolean {
  return /\.(?:log|json|txt)$/i.test(fileName)
}

function logFamilyDescriptor(fileName: string): { base: string; order: number } {
  const numbered = /^(.*\.log)\.(\d+)$/i.exec(fileName)
  if (numbered) {
    return { base: numbered[1].toLowerCase(), order: Number.parseInt(numbered[2], 10) }
  }
  const backup = /^(.*\.log)\.bak$/i.exec(fileName)
  if (backup) {
    return { base: backup[1].toLowerCase(), order: Number.MAX_SAFE_INTEGER }
  }
  return { base: fileName.toLowerCase(), order: 0 }
}

async function readFileTailUtf8(
  path: string,
  maxBytes: number
): Promise<{ content: string; truncated: boolean; omittedBytes: number }> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(path, flags)
  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw new Error('Not a regular file')
    }
    const size = fileStat.size
    if (size === 0) {
      return { content: '', truncated: false, omittedBytes: 0 }
    }
    const readLength = Math.min(size, maxBytes)
    const offset = Math.max(0, size - readLength)
    const buffer = Buffer.alloc(readLength)
    let totalRead = 0
    while (totalRead < readLength) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        readLength - totalRead,
        offset + totalRead
      )
      if (bytesRead <= 0) break
      totalRead += bytesRead
    }
    let start = 0
    const truncated = offset > 0
    if (truncated) {
      while (start < totalRead && (buffer[start] & 0xc0) === 0x80) start += 1
    }
    let text = buffer.subarray(start, totalRead).toString('utf8')
    if (truncated) {
      const newlineIndex = text.indexOf('\n')
      // Always discard the incomplete leading line on truncation so a leading
      // credential label (e.g. `password=`) cannot be stripped before redaction.
      text = newlineIndex >= 0 ? text.slice(newlineIndex + 1) : ''
    }
    return { content: text, truncated, omittedBytes: offset }
  } finally {
    await handle.close()
  }
}

function logFamilyPriority(fileName: string): number {
  const lower = fileName.toLowerCase()
  if (lower.startsWith('executor.log')) return 0
  if (lower.startsWith('wework-main.log')) return 1
  if (lower.startsWith('dsh-core-runtime.log')) return 2
  if (lower.startsWith('frontend') || lower.startsWith('webview')) return 3
  return 10
}

function truncateTextTailBytes(
  value: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: value.length > 0 }
  if (value.length * 3 <= maxBytes) return { text: value, truncated: false }
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return { text: value, truncated: false }
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
  let text = bytes.subarray(start).toString('utf8')
  const newlineIndex = text.indexOf('\n')
  text = newlineIndex >= 0 ? text.slice(newlineIndex + 1) : ''
  return { text, truncated: true }
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function sanitizePathSegment(value: string): string {
  const cleaned = [...value]
    .map(character =>
      character.charCodeAt(0) < 32 ||
      character.charCodeAt(0) === 127 ||
      '/\\:*?"<>|'.includes(character)
        ? '_'
        : character
    )
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '')
  return cleaned || 'item'
}

function reserveArchivePath(requested: string, used: Set<string>): string {
  if (!used.has(requested)) {
    used.add(requested)
    return requested
  }
  const extension = extname(requested)
  const stem = extension ? requested.slice(0, -extension.length) : requested
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}-${suffix}${extension}`
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
  }
}

function reserveLogArchivePath(fileName: string, used: Set<string>): string {
  const lower = fileName.toLowerCase()
  const source = lower.includes('executor')
    ? 'executor'
    : lower.includes('frontend') || lower.includes('webview')
      ? 'webview'
      : 'app'
  return reserveArchivePath(`logs/${source}/${fileName}`, used)
}
