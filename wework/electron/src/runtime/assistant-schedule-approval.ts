const confirmation = 'runtime.assistant_schedule.confirmation'
const dismiss = 'runtime.assistant_schedule.dismiss'
const requestIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

interface OwnerConnection {
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

// Keep the preview and the one-shot reply on the exact socket that received the
// wake-up. They must never go through the general renderer request bridge.
export class AssistantScheduleApproval {
  private active?: { id: string; controller: AbortController }

  constructor(private readonly owner: OwnerConnection) {}

  consume(event: string, payload: Record<string, unknown>): boolean {
    if (event !== confirmation && event !== dismiss) return false
    const id = payload.requestId
    if (typeof id !== 'string' || !requestIdPattern.test(id)) return true
    if (event === dismiss) {
      if (this.active?.id === id) this.dismiss()
    } else if (!this.active) {
      const controller = new AbortController()
      this.active = { id, controller }
      void this.review(id, controller.signal)
    }
    return true
  }

  dismiss() {
    this.active?.controller.abort()
    this.active = undefined
  }

  private async review(requestId: string, signal: AbortSignal) {
    const request = (action: 'preview' | 'approve' | 'cancel') =>
      this.owner.request(
        confirmation,
        { requestId, action },
        AbortSignal.any([signal, AbortSignal.timeout(3_000)])
      )
    let approved = false
    let received = false
    try {
      const preview = await request('preview')
      received = true
      if (signal.aborted) return
      const { confirmAssistantSchedule } = await import('../host/assistant-schedule-approval.js')
      approved = await confirmAssistantSchedule(preview, signal)
    } catch {
      // The native dialog may be unavailable, or the request may have expired.
      // Neither the account nor any of the proposed task text belongs in logs.
      if (!signal.aborted) console.warn('[Wework] Assistant calendar confirmation unavailable')
    } finally {
      if (this.active?.id === requestId) this.active = undefined
      if (received && !signal.aborted) {
        await request(approved ? 'approve' : 'cancel').catch(() => {
          console.warn('[Wework] Assistant calendar confirmation expired or disconnected')
        })
      }
    }
  }
}
