import { APP_ACCESS_DECLINED } from './computer-use-driver-protocol.js'
import { randomUUID } from 'node:crypto'
import { ComputerUseAppAccess, ComputerUseAppResolver } from './computer-use-app-access.js'
import type { AppLaunch } from './computer-use-launch.js'
import type { ComputerUseRisk } from './computer-use-risk.js'
import type { ApprovalRisk, BatchStep } from './computer-use-targets.js'

export interface AppPrompt {
  requestId: string
  tool: string
  name: string
  executable?: string
  identifier?: string
  canRemember: boolean
  risk?: ComputerUseRisk
  step?: BatchStep
}
type Decision = 'once' | 'always' | 'deny'

/** The bridge admits a single action. Each script step may request another app. */
export class ComputerUseConsent {
  private readonly storage: ComputerUseAppAccess
  private active?: { prompt: AppPrompt; respond: (decision: Decision) => void }
  private identity?: { helper: ComputerUseAppResolver; owner: AbortController }
  private idle?: NodeJS.Timeout
  revision = 0

  constructor(
    home: string,
    private readonly platform: NodeJS.Platform,
    private readonly changed: () => void
  ) {
    this.storage = new ComputerUseAppAccess(home)
  }

  closeResolver() {
    clearTimeout(this.idle)
    this.identity?.owner.abort()
    this.identity = undefined
  }

  // Reuse only the helper process. Each lookup reads fresh identities, even after prompts.
  private async resolveApps(pids: number[], signal: AbortSignal) {
    signal.throwIfAborted()
    clearTimeout(this.idle)
    if (!this.identity) {
      const owner = new AbortController()
      this.identity = { owner, helper: new ComputerUseAppResolver(this.platform, owner.signal) }
    }
    const identity = this.identity
    const cancel = () => {
      if (this.identity === identity) this.closeResolver()
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const apps = await identity.helper.resolve(pids)
      signal.throwIfAborted()
      identity.owner.signal.throwIfAborted()
      this.idle = setTimeout(cancel, 15_000).unref()
      return apps
    } catch (error) {
      cancel()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  get pending() {
    return this.active?.prompt
  }

  async list(after?: string) {
    const apps = await this.storage.list(after)
    const more = apps.length > 25
    if (more) apps.pop()
    return { apps, next: more ? apps.at(-1)!.id : undefined }
  }

  async revoke(id: string) {
    await this.storage.revoke(id)
    this.revision++
  }

  resolve(id: string, decision: Decision) {
    const active = this.active
    if (
      !active ||
      active.prompt.requestId !== id ||
      (decision === 'always' && !active.prompt.canRemember)
    )
      throw new Error('App request is no longer available')
    this.active = undefined
    active.respond(decision)
  }

  private async ask(info: Omit<AppPrompt, 'requestId'>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.active) throw new Error('Another app request is pending')
    const prompt = { ...info, requestId: randomUUID() }
    let cancel: () => void
    try {
      const decision = await new Promise<Decision>((resolve, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        this.active = { prompt, respond: resolve }
        this.changed()
      })
      signal.throwIfAborted()
      if (decision === 'deny') throw new Error(APP_ACCESS_DECLINED)
      return decision
    } finally {
      signal.removeEventListener('abort', cancel!)
      if (this.pending === prompt) this.active = undefined
      this.changed()
    }
  }

  /** A launch grant binds to the same installed executable as subsequent window reads. */
  private async allowLaunch(launch: AppLaunch, signal: AbortSignal) {
    const { app } = launch
    const trusted = await this.storage.has(app.id, app)
    signal.throwIfAborted()
    const choice = trusted
      ? undefined
      : await this.ask(
          {
            name: app.name,
            tool: 'launch_app',
            executable: app.executable,
            identifier: app.id.slice(0, 8),
            canRemember: true,
          },
          signal
        )
    await launch.verify()
    signal.throwIfAborted()
    if (trusted && !(await this.storage.has(app.id, app)))
      throw new Error('Application approval revoked')
    if (choice === 'always') {
      await this.storage.allow(app)
      this.revision++
    }
  }

  /** One approval is scoped to this invocation, never to subsequent calls or another process. */
  forAction(signal: AbortSignal, pausePreview: () => void, launch?: AppLaunch) {
    const admitted = new Set<string>()
    return async (tool: string, pids: number[], risk?: ApprovalRisk) => {
      signal.throwIfAborted()
      if (launch) {
        if (tool !== 'launch_app' || pids.length || risk !== undefined)
          throw new Error('Unexpected application launch')
        pausePreview()
        return this.allowLaunch(launch, signal)
      }
      if (!pids.length) {
        pausePreview()
        await this.ask({ name: tool, tool, canRemember: false }, signal)
        return
      }
      const apps = await this.resolveApps(pids, signal)
      const keys = apps.map(app => JSON.stringify([app.id, app.instance]))
      const unchecked = apps.filter((_, index) => !admitted.has(keys[index]))
      const trusted = await this.storage.approved(unchecked)
      const remember = new Set<string>()
      let prompted = false
      for (const [index, app] of apps.entries()) {
        signal.throwIfAborted()
        const key = keys[index]
        if (admitted.has(key)) continue
        if (!remember.has(app.id) && !trusted.has(app.id)) {
          prompted = true
          pausePreview()
          const decision = await this.ask(
            {
              name: app.name,
              executable: app.executable,
              identifier: app.id.slice(0, 8),
              tool,
              canRemember: true,
            },
            signal
          )
          if (decision === 'always') remember.add(app.id)
        }
        admitted.add(key)
      }
      // App access never grants a sensitive action, including another step in the same script.
      if (risk !== undefined) {
        prompted = true
        pausePreview()
        const actions = Array.isArray(risk) ? risk : [{ risk, pid: pids[0], step: undefined }]
        if (!actions.length || (!Array.isArray(risk) && pids.length !== 1))
          throw new Error('Invalid approval targets')
        const byPid = new Map(pids.map((pid, index) => [pid, apps[index]]))
        for (const action of actions) {
          const app = byPid.get(action.pid)
          if (!app) throw new Error('Invalid approval target')
          await this.ask(
            {
              tool,
              risk: action.risk,
              step: action.step,
              name: app.name,
              canRemember: false,
              executable: app.executable,
              identifier: app.id.slice(0, 8),
            },
            signal
          )
        }
      }
      // Recheck every target after the last user decision before saving any new grant.
      if (prompted) {
        const live = await this.resolveApps(pids, signal)
        if (apps.some((app, i) => app.id !== live[i]?.id || app.instance !== live[i].instance))
          throw new Error('Target application changed during approval')
        if (trusted.size) {
          const current = await this.storage.approved(unchecked.filter(app => trusted.has(app.id)))
          if (current.size !== trusted.size) throw new Error('Application approval revoked')
        }
        for (const app of apps) {
          if (!remember.delete(app.id)) continue
          signal.throwIfAborted()
          await this.storage.allow(app)
          this.revision++
        }
      }
      signal.throwIfAborted()
    }
  }
}
