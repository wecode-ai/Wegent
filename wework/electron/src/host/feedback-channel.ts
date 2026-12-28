import { createHash, createHmac, randomBytes } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { feedbackProjectId } from './diagnostics-mcp.js'
import type {
  FeedbackTarget,
  FeedbackFailure,
  FeedbackDestination,
  FeedbackResult,
} from './feedback-contract.js'

const httpReasons: Partial<Record<number, FeedbackFailure['reason']>> = {
  401: 'login',
  403: 'forbidden',
  404: 'unavailable',
  409: 'changed',
  413: 'too_large',
  422: 'invalid',
  429: 'limited',
}

function destinationId(url: URL, project: string, bundle: boolean) {
  const scope = JSON.stringify([url.href, project, bundle])
  return (bundle ? 'bundle.' : 'text.') + createHash('sha256').update(scope).digest('hex')
}

export function acceptsBundle(target: FeedbackTarget) {
  return target.destinationId.startsWith('bundle.')
}

class ChannelError extends Error {
  constructor(
    readonly reason: FeedbackFailure['reason'],
    readonly status?: number,
    readonly uncertain = false
  ) {
    super(reason)
  }
}

function failure(error: unknown): FeedbackFailure {
  return { state: 'failed', reason: error instanceof ChannelError ? error.reason : 'unavailable' }
}

function diagnosticKind(error: unknown): string {
  if (error instanceof ChannelError) return error.reason
  if (!(error instanceof Error)) return 'unknown'
  const cause = error.cause instanceof Error ? error.cause : error
  if ('code' in cause && typeof cause.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(cause.code))
    return cause.code
  return error.name
}

function attachmentError(value: unknown) {
  return value === 'too_large' || value === 'unsupported' ? value : 'failed'
}

export class FeedbackChannel {
  private availabilityListener?: (includesDiagnostics: boolean | null) => void
  private checking?: Promise<FeedbackDestination>
  private readonly receiptKey = randomBytes(32)

  constructor(private readonly feedbackUrl?: string) {}

  private endpoint(target?: FeedbackTarget) {
    const url = new URL(this.feedbackUrl ?? '')
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw new ChannelError('unavailable')
    url.searchParams.delete('preview')
    if (
      target &&
      target.destinationId !== destinationId(url, target.projectId, acceptsBundle(target))
    )
      throw new ChannelError('changed')
    return url
  }

  confirmationHost(target: FeedbackTarget) {
    return this.endpoint(target).host
  }

  private reportForm(target: FeedbackTarget, reportId: string) {
    // Bind anonymous retries to this process without putting a secret in the ZIP or renderer.
    const proof = createHmac('sha256', this.receiptKey)
      .update(JSON.stringify([target.destinationId, reportId]))
      .digest('hex')
    const form = new FormData()
    form.set('expected_project_id', target.projectId)
    form.set('report_id', reportId)
    form.set('receipt_token', proof)
    return form
  }

  private async request(url: URL, form: FormData, preview: boolean) {
    if (preview) url.searchParams.set('preview', 'true')
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(preview ? 10_000 : 120_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      const reason = httpReasons[response.status]
      throw new ChannelError(reason ?? 'unavailable', response.status, !reason && !preview)
    }
    const result: unknown = await response.json()
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new Error('Invalid feedback response')
    return result as Record<string, unknown>
  }

  watchAvailability(notify: (includesDiagnostics: boolean | null) => void) {
    this.availabilityListener = notify
    // Prime the optional capability without delaying startup or a task.
    void this.destination()
    return () => {
      if (this.availabilityListener === notify) this.availabilityListener = undefined
    }
  }

  async destination(): Promise<FeedbackDestination> {
    if (!this.feedbackUrl?.trim()) return { state: 'unconfigured' }
    this.checking ??= this.checkDestination().then(result => {
      this.checking = undefined
      this.availabilityListener?.(
        result.state === 'configured' && feedbackProjectId.test(result.project_id)
          ? result.accepts_bundle
          : null
      )
      return result
    })
    return this.checking
  }

  private async checkDestination(): Promise<FeedbackDestination> {
    try {
      const url = this.endpoint()
      const result = await this.request(new URL(url), new FormData(), true)
      if (result.state === 'unconfigured') return { state: 'unconfigured' }
      if (
        result.state !== 'configured' ||
        typeof result.project_id !== 'string' ||
        !result.project_id
      )
        throw new Error('Invalid feedback destination')
      const bundle = result.accepts_bundle !== false
      return {
        state: 'configured',
        project_id: result.project_id,
        host: url.host,
        accepts_bundle: bundle,
        destination_id: destinationId(url, result.project_id, bundle),
      }
    } catch (error) {
      return failure(error)
    }
  }

  async lookup(target: FeedbackTarget, reportId: string): Promise<FeedbackResult> {
    try {
      const url = this.endpoint(target)
      const form = this.reportForm(target, reportId)
      const result = await this.request(url, form, true)
      if (result.state !== 'configured' || result.project_id !== target.projectId)
        return { state: 'failed', reason: 'changed' }
      if (typeof result.item_id !== 'string' || typeof result.attached !== 'boolean')
        return { state: 'unknown', report_id: reportId }
      const receipt = {
        report_id: reportId,
        item_id: result.item_id,
        project_id: target.projectId,
        duplicate: true,
      }
      return result.attached
        ? { ...receipt, state: 'submitted' }
        : {
            ...receipt,
            state: 'partial',
            attachment_error: attachmentError(result.attachment_error),
          }
    } catch (error) {
      return failure(error)
    }
  }

  async submit(
    target: FeedbackTarget,
    reportId: string,
    title: string,
    description: string,
    path?: string
  ): Promise<FeedbackResult> {
    const started = Date.now()
    let sending = false
    try {
      const url = this.endpoint(target)
      const form = this.reportForm(target, reportId)
      form.set('title', title)
      form.set('description', description)
      let bundleBytes = 0
      if (acceptsBundle(target)) {
        if (!path) throw new ChannelError('expired')
        const blob = await openAsBlob(path, { type: 'application/zip' })
        bundleBytes = blob.size
        form.set('bundle', blob, `wework-feedback-${reportId}.zip`)
      }
      console.info('[Wework] Feedback submission started', {
        reportId,
        host: url.host,
        bundleBytes,
      })
      sending = true
      const result = await this.request(url, form, false)
      if (
        result.report_id !== reportId ||
        result.project_id !== target.projectId ||
        typeof result.item_id !== 'string' ||
        !result.item_id ||
        typeof result.duplicate !== 'boolean'
      )
        throw new Error('Invalid feedback receipt')
      const receipt = {
        report_id: reportId,
        project_id: target.projectId,
        item_id: result.item_id,
        duplicate: result.duplicate,
      }
      const issue = result.attachment_error
      console.info('[Wework] Feedback submission completed', {
        ...receipt,
        partial: !!issue,
        elapsedMs: Date.now() - started,
      })
      if (issue)
        return {
          ...receipt,
          state: 'partial',
          attachment_error: attachmentError(issue),
        }
      return { ...receipt, state: 'submitted' }
    } catch (error) {
      const result =
        sending && (!(error instanceof ChannelError) || error.uncertain)
          ? { state: 'unknown' as const, report_id: reportId }
          : failure(error)
      console.warn('[Wework] Feedback submission failed', {
        reportId,
        elapsedMs: Date.now() - started,
        stage: sending ? 'request' : 'prepare',
        errorKind: diagnosticKind(error),
        status: error instanceof ChannelError ? error.status : undefined,
      })
      return result
    }
  }
}
