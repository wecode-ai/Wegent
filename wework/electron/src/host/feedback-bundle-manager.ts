import { ZipArchive } from 'archiver'
import { createWriteStream, openAsBlob } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { ensureDirectory } from './ensure-directory.js'

const MAX_LOG_BYTES = 200 * 1024 * 1024
const MAX_ENTRY_PREVIEW_CHARS = 20_000
const MAX_ATTACHMENT_COUNT = 20
const MAX_ATTACHMENT_TOTAL_BYTES = 100 * 1024 * 1024
const MAX_WEBVIEW_DIAGNOSTICS_BYTES = 256 * 1024

interface FeedbackAttachment {
  name: string
  mimeType: string
  dataBase64: string
}

export interface FeedbackExportRequest {
  includeRuntimeLogs: boolean
  includeTaskInfo: boolean
  includeScreenshot: boolean
  includeSystemInfo: boolean
  note: string
  taskContext: unknown | null
  composerDiagnostics: unknown | null
  conversationDiagnostics?: unknown | null
  attachments: FeedbackAttachment[]
}

interface PendingEntry {
  archivePath: string
  data: Buffer
  previewable: boolean
}

interface PendingBundle {
  reportId: string
  createdAtUnixMs: number
  entries: PendingEntry[]
  warnings: string[]
  included: string[]
  skipped: string[]
  logFiles: Array<{ archivePath: string; sourceBytes: number }>
}

export interface FeedbackEntryPreview {
  category: string
  archivePath: string
  sizeBytes: number
  previewable: boolean
  content: string | null
  truncated: boolean
}

export interface FeedbackPreviewResult {
  stagingId: string
  reportId: string
  entries: FeedbackEntryPreview[]
  skipped: string[]
  warnings: string[]
  finalFileName: string
}

interface StagedBundle {
  path: string
  reportId: string
}

export class FeedbackBundleManager {
  private readonly staged = new Map<string, StagedBundle>()
  private readonly submittingReports = new Set<string>()

  constructor(
    private readonly options: {
      appVersion: () => string
      cacheDirectory: string
      downloadsDirectory: () => string
      logDirectories: string[]
      captureScreenshot: () => Promise<Buffer | null>
      feedbackUrl?: string
    }
  ) {}

  async preview(request: FeedbackExportRequest): Promise<FeedbackPreviewResult> {
    validateRequest(request)
    // Finish restoring the window even if log or attachment collection fails.
    const [prepared, capture] = await Promise.allSettled([
      this.buildBundle(request),
      request.includeScreenshot ? this.options.captureScreenshot() : null,
    ])
    if (prepared.status === 'rejected') throw prepared.reason
    const bundle = prepared.value
    if (request.includeScreenshot) {
      const screenshot = capture.status === 'fulfilled' ? capture.value : null
      if (screenshot?.length) {
        bundle.entries.push({ archivePath: 'screenshot.png', data: screenshot, previewable: false })
        bundle.included.push('screenshot')
      } else {
        bundle.skipped.push('screenshot')
      }
    }
    const stagingId = await this.stageBundle(bundle)
    return {
      stagingId,
      reportId: bundle.reportId,
      entries: bundle.entries.map(previewEntry),
      skipped: bundle.skipped,
      warnings: bundle.warnings,
      finalFileName: `wework-feedback-${bundle.reportId}.zip`,
    }
  }

  async destination(): Promise<
    { state: 'unconfigured' } | { state: 'configured'; project_id: string }
  > {
    if (!this.options.feedbackUrl?.trim()) return { state: 'unconfigured' }
    const url = this.feedbackEndpoint()
    url.searchParams.set('preview', 'true')
    const result = await this.requestFeedback(url, new FormData(), 10_000)
    if (result.state === 'unconfigured') return { state: 'unconfigured' }
    if (
      result.state === 'configured' &&
      typeof result.project_id === 'string' &&
      result.project_id
    ) {
      return { state: 'configured', project_id: result.project_id }
    }
    throw new Error('Could not verify the configured feedback channel')
  }

  async submit(
    stagingIdInput: string,
    title: string,
    description: string,
    expectedProjectId?: string
  ) {
    const { stagingId, staged } = await this.resolveStaged(stagingIdInput)
    const startedAt = Date.now()
    let bundleBytes: number | undefined
    try {
      const bundle = await openAsBlob(staged.path, { type: 'application/zip' })
      bundleBytes = bundle.size
      const form = new FormData()
      if (expectedProjectId !== undefined) form.set('expected_project_id', expectedProjectId)
      form.set('report_id', staged.reportId)
      form.set('title', title)
      form.set('description', description)
      form.set('bundle', bundle, `wework-feedback-${staged.reportId}.zip`)
      const result = await this.sendReport(staged.reportId, form)
      await this.discard(stagingId).catch(() => undefined)
      return result
    } catch (error) {
      console.warn('[Wework] Feedback submission failed', {
        reportId: staged.reportId,
        bundleBytes,
        elapsedMs: Date.now() - startedAt,
        errorKind: feedbackFailureKind(error),
      })
      throw error
    }
  }

  async submitReport(projectId: string, reportId: string, title: string, description: string) {
    const bundle = await this.buildBundle(
      {
        includeRuntimeLogs: true,
        includeSystemInfo: true,
        includeTaskInfo: false,
        includeScreenshot: false,
        note: description,
        taskContext: null,
        composerDiagnostics: null,
        attachments: [],
      },
      reportId
    )
    const stagingId = await this.stageBundle(bundle)
    try {
      return await this.submit(stagingId, title, description, projectId)
    } catch (error) {
      await this.discard(stagingId).catch(() => undefined)
      throw error
    }
  }

  private async sendReport(reportId: string, form: FormData) {
    const url = this.feedbackEndpoint()
    url.searchParams.delete('preview')
    if (this.submittingReports.has(reportId)) throw new Error('Feedback submission is in progress')
    this.submittingReports.add(reportId)
    try {
      const result = await this.requestFeedback(url, form, 120_000)
      if (
        result.report_id !== reportId ||
        typeof result.project_id !== 'string' ||
        (form.has('expected_project_id') &&
          result.project_id !== form.get('expected_project_id')) ||
        typeof result.item_id !== 'string' ||
        typeof result.duplicate !== 'boolean'
      ) {
        throw new Error('Invalid feedback response')
      }
      return {
        report_id: reportId,
        project_id: result.project_id,
        item_id: result.item_id,
        duplicate: result.duplicate,
      }
    } finally {
      this.submittingReports.delete(reportId)
    }
  }

  get feedbackHost(): string {
    return this.feedbackEndpoint().host
  }

  private feedbackEndpoint(): URL {
    const url = new URL(this.options.feedbackUrl ?? '')
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Invalid configured feedback URL')
    }
    return url
  }

  private async requestFeedback(
    url: URL,
    form: FormData,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`Feedback service returned HTTP ${response.status}`)
    const result: unknown = await response.json()
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Invalid feedback response')
    }
    return result as Record<string, unknown>
  }

  async confirm(stagingIdInput: string): Promise<{ reportId: string; path: string }> {
    const { stagingId, staged } = await this.resolveStaged(stagingIdInput)
    const downloadsDirectory = this.options.downloadsDirectory()
    await ensureDirectory(downloadsDirectory)
    const destination = join(downloadsDirectory, `wework-feedback-${staged.reportId}.zip`)
    try {
      await rename(staged.path, destination)
    } catch (moveError) {
      try {
        await copyFile(staged.path, destination)
        await rm(staged.path)
      } catch (copyError) {
        throw new Error(`Failed to save the feedback bundle after move failed: ${moveError}`, {
          cause: copyError,
        })
      }
    }
    this.staged.delete(stagingId)
    return { reportId: staged.reportId, path: destination }
  }

  async discard(stagingIdInput: string): Promise<void> {
    const stagingId = validateStagingId(stagingIdInput)
    const staged = this.staged.get(stagingId)
    this.staged.delete(stagingId)
    const path =
      staged?.path ?? join(this.options.cacheDirectory, 'feedback-staging', `${stagingId}.zip`)
    await rm(path, { force: true }).catch(error => {
      throw new Error(`Failed to discard the feedback bundle: ${error}`)
    })
  }

  private async resolveStaged(stagingIdInput: string): Promise<{
    stagingId: string
    staged: StagedBundle
  }> {
    const stagingId = validateStagingId(stagingIdInput)
    const staged = this.staged.get(stagingId)
    if (!staged || !(await stat(staged.path).catch(() => null))?.isFile()) {
      throw new Error('The prepared feedback bundle expired; export again')
    }
    return { stagingId, staged }
  }

  private async stageBundle(bundle: PendingBundle): Promise<string> {
    const stagingId = `${Date.now().toString(16)}-${process.pid.toString(16)}-${randomToken()}`
    const stagingDirectory = join(this.options.cacheDirectory, 'feedback-staging')
    const stagingPath = join(stagingDirectory, `${stagingId}.zip`)
    await mkdir(stagingDirectory, { recursive: true })
    await writeBundleArchive(bundle, stagingPath)
    this.staged.set(stagingId, { path: stagingPath, reportId: bundle.reportId })
    return stagingId
  }

  private async buildBundle(
    request: FeedbackExportRequest,
    requestedReportId?: string
  ): Promise<PendingBundle> {
    const createdAtUnixMs = Date.now()
    const reportId = requestedReportId ?? `WF-${createdAtUnixMs.toString(16).toUpperCase()}`
    const included: string[] = []
    const skipped: string[] = []
    const warnings = new Set<string>()
    const logFiles: Array<{ archivePath: string; sourceBytes: number }> = []
    const entries: PendingEntry[] = [
      textEntry(
        'report.md',
        `# Wework feedback\n\n- Report ID: ${reportId}\n- Created: ${createdAtUnixMs}\n\n## Additional information\n\n${request.note.trim()}\n`
      ),
      textEntry(
        'redaction-report.json',
        JSON.stringify(
          { applied: true, rules: ['authorization', 'credentials', 'urlUserInfo'] },
          null,
          2
        )
      ),
    ]

    if (request.includeRuntimeLogs) {
      const entryCount = entries.length
      await this.collectLogs(entries, logFiles, warnings)
      for (const [name, diagnostics] of [
        ['composer', request.composerDiagnostics],
        ['conversation', request.conversationDiagnostics],
      ] as const) {
        if (diagnostics == null) continue
        const content = JSON.stringify(redactJson(diagnostics), null, 2)
        if (Buffer.byteLength(content) <= MAX_WEBVIEW_DIAGNOSTICS_BYTES) {
          entries.push(textEntry(`logs/webview/${name}-diagnostics.json`, content))
        } else {
          warnings.add(`${name}_too_large`)
        }
      }
      if (entries.length === entryCount) skipped.push('runtimeLogs')
      else included.push('runtimeLogs')
    }

    if (request.includeTaskInfo) {
      if (emptyValue(request.taskContext)) {
        skipped.push('taskInfo')
      } else {
        entries.push(
          textEntry('context/task.json', JSON.stringify(redactJson(request.taskContext), null, 2))
        )
        included.push('taskInfo')
      }
    }

    if (request.includeSystemInfo) {
      entries.push(
        textEntry(
          'environment.json',
          JSON.stringify(
            {
              weworkVersion: this.options.appVersion(),
              os: process.platform,
              architecture: process.arch,
              debugBuild: !process.defaultApp,
            },
            null,
            2
          )
        )
      )
      included.push('systemInfo')
    }

    if (request.attachments.length > 0) {
      let totalBytes = 0
      request.attachments.forEach((attachment, index) => {
        const estimatedBytes = Math.floor((attachment.dataBase64.length * 3) / 4)
        if (totalBytes + estimatedBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
          throw new Error('Feedback attachments are larger than 100 MB')
        }
        const data = decodeBase64(attachment.dataBase64, attachment.name)
        totalBytes += data.length
        if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
          throw new Error('Feedback attachments are larger than 100 MB')
        }
        entries.push({
          archivePath: `attachments/${sanitizeAttachmentName(attachment.name, index)}`,
          data,
          previewable: isPreviewableAttachment(attachment.mimeType),
        })
      })
      included.push('attachments')
    }

    return {
      reportId,
      createdAtUnixMs,
      entries,
      warnings: [...warnings],
      included,
      skipped,
      logFiles,
    }
  }

  private async collectLogs(
    entries: PendingEntry[],
    logFiles: Array<{ archivePath: string; sourceBytes: number }>,
    warnings: Set<string>
  ): Promise<void> {
    const seen = new Set<string>()
    const archivePaths = new Set<string>()
    for (const directory of this.options.logDirectories) {
      const directoryEntries = await readdir(directory, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          // Optional log directories are created only when their component writes a log.
          if (error.code !== 'ENOENT') warnings.add('logs_unreadable')
          return []
        }
      )
      for (const entry of directoryEntries) {
        if (!entry.isFile() || !isRuntimeLogFile(entry.name)) continue
        const path = join(directory, entry.name)
        if (seen.has(path)) continue
        seen.add(path)
        const metadata = await stat(path).catch(() => {
          warnings.add('logs_unreadable')
          return null
        })
        if (!metadata) continue
        if (metadata.size > MAX_LOG_BYTES) {
          throw new Error(
            `Log file ${path} is larger than 200 MB; remove old logs or export it separately`
          )
        }
        const content = await readFile(path, 'utf8').catch(() => {
          warnings.add('logs_unreadable')
          return null
        })
        if (content == null) continue
        const archivePath = reserveLogArchivePath(entry.name, archivePaths)
        entries.push(textEntry(archivePath, redact(content)))
        logFiles.push({ archivePath, sourceBytes: metadata.size })
      }
    }
  }
}

function isRuntimeLogFile(fileName: string): boolean {
  return /\.log(?:\.\d+)?$/i.test(fileName)
}

function feedbackFailureKind(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  const status = /^Feedback service returned HTTP (\d{3})$/.exec(error.message)
  if (status) return `http_${status[1]}`
  if (error.name === 'TimeoutError') return 'timeout'
  if (error instanceof SyntaxError || error.message === 'Invalid feedback response') {
    return 'invalid_response'
  }
  const cause = error.cause instanceof Error ? error.cause : error
  if ('code' in cause && typeof cause.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(cause.code)) {
    return cause.code
  }
  return error.message === 'fetch failed' ? 'network' : 'unknown'
}

async function writeBundleArchive(bundle: PendingBundle, destination: string): Promise<void> {
  const incomplete = `${destination}.incomplete`
  await rm(incomplete, { force: true })
  const output = createWriteStream(incomplete, { flags: 'wx' })
  const archive = new ZipArchive({ zlib: { level: 6 } })
  const completed = new Promise<void>((resolveArchive, rejectArchive) => {
    output.once('close', resolveArchive)
    output.once('error', rejectArchive)
    archive.once('error', rejectArchive)
  })
  archive.pipe(output)
  for (const entry of bundle.entries) archive.append(entry.data, { name: entry.archivePath })
  archive.append(
    JSON.stringify(
      {
        schemaVersion: 1,
        reportId: bundle.reportId,
        createdAtUnixMs: bundle.createdAtUnixMs,
        included: bundle.included,
        skipped: bundle.skipped,
        logFiles: bundle.logFiles,
        warnings: bundle.warnings,
      },
      null,
      2
    ),
    { name: 'manifest.json' }
  )
  try {
    await archive.finalize()
    await completed
    await rename(incomplete, destination)
  } catch (error) {
    archive.abort()
    output.destroy()
    await rm(incomplete, { force: true })
    throw new Error('Failed to create feedback bundle', { cause: error })
  }
}

function validateRequest(request: FeedbackExportRequest): void {
  if (!request || typeof request !== 'object') throw new Error('Feedback request is required')
  if (!Array.isArray(request.attachments)) throw new Error('Feedback attachments are invalid')
  if (request.attachments.length > MAX_ATTACHMENT_COUNT) {
    throw new Error(`Feedback supports at most ${MAX_ATTACHMENT_COUNT} attachments`)
  }
}

function previewEntry(entry: PendingEntry): FeedbackEntryPreview {
  const text = entry.previewable ? entry.data.toString('utf8') : null
  const characters = text ? [...text] : []
  const truncated = characters.length > MAX_ENTRY_PREVIEW_CHARS
  return {
    category: categorizeEntry(entry.archivePath),
    archivePath: entry.archivePath,
    sizeBytes: entry.data.length,
    previewable: entry.previewable,
    content: text == null ? null : characters.slice(0, MAX_ENTRY_PREVIEW_CHARS).join(''),
    truncated,
  }
}

function textEntry(archivePath: string, content: string): PendingEntry {
  return { archivePath, data: Buffer.from(content), previewable: true }
}

function categorizeEntry(path: string): string {
  if (path === 'report.md' || path === 'redaction-report.json') return 'report'
  if (path.startsWith('logs/')) return 'logs'
  if (path === 'context/task.json') return 'task'
  if (path === 'environment.json') return 'system'
  if (path === 'screenshot.png') return 'screenshot'
  if (path.startsWith('attachments/')) return 'attachments'
  return 'other'
}

function sanitizeAttachmentName(name: string, index: number): string {
  const leaf = basename(name)
  const sanitized = [...leaf]
    .map(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || '/\\:'.includes(character)
        ? '_'
        : character
    )
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '')
  return `${index + 1}-${sanitized || `attachment-${index + 1}`}`
}

function isPreviewableAttachment(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    ['application/json', 'application/xml', 'application/javascript'].includes(mimeType)
  )
}

function decodeBase64(value: string, name: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error(`Failed to decode attachment ${name}: invalid base64`)
  }
  return Buffer.from(value, 'base64')
}

function emptyValue(value: unknown): boolean {
  if (value == null) return true
  if (Array.isArray(value)) return value.length === 0
  return typeof value === 'object' && Object.keys(value).length === 0
}

function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /^(authorization|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|password)$/i.test(
          key
        )
          ? '[REDACTED]'
          : redactJson(item),
      ])
    )
  }
  return typeof value === 'string' ? redact(value) : value
}

export function redact(content: string): string {
  const patterns: Array<[RegExp, string]> = [
    [/(authorization\s*[:=]\s*bearer\s+)[^\s,]+/gi, '$1[REDACTED]'],
    [
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)\s*[=:]\s*["']?)[^\s,"']+/gi,
      '$1[REDACTED]',
    ],
    [/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]'],
    [/(https?:\/\/[^\s/:]+:)[^@\s]+@/gi, '$1[REDACTED]@'],
  ]
  const redacted = patterns.reduce(
    (value, [pattern, replacement]) => value.replace(pattern, replacement),
    content
  )
  const home = homedir()
  if (!home) return redacted
  return redacted.split(home).join('~').split(home.replaceAll('\\', '\\\\')).join('~')
}

function reserveLogArchivePath(fileName: string, used: Set<string>): string {
  const lower = fileName.toLowerCase()
  const source = lower.includes('executor')
    ? 'executor'
    : lower.includes('frontend') || lower.includes('webview')
      ? 'webview'
      : 'app'
  const requested = `logs/${source}/${fileName}`
  if (!used.has(requested)) {
    used.add(requested)
    return requested
  }
  const extension = extname(fileName)
  const stem = extension ? fileName.slice(0, -extension.length) : fileName
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `logs/${source}/${stem}-${suffix}${extension}`
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
  }
}

function validateStagingId(value: string): string {
  if (!value || !/^[A-Za-z0-9-]+$/.test(value)) {
    throw new Error('Invalid feedback staging identifier')
  }
  return value
}

function randomToken(): string {
  return randomUUID().replaceAll('-', '')
}
