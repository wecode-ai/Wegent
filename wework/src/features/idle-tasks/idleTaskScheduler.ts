import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'

const MIN_USER_IDLE_MS = 1_500
const PRESSURE_RETRY_DELAY_MS = 5_000
const FALLBACK_IDLE_DELAY_MS = 250
const MAX_CPU_LOAD_RATIO = 0.75
const MIN_FREE_MEMORY_RATIO = 0.1
const MIN_SYSTEM_IDLE_SECONDS = 2

interface IdleDeadlineLike {
  timeRemaining(): number
}

export interface IdleSystemPressure {
  cpuLoadRatio: number
  freeMemoryRatio: number
  userIdleSeconds: number
  enforceSystemLoadLimits?: boolean
}

export interface IdleTaskSchedulerHost {
  now(): number
  requestIdle(callback: (deadline: IdleDeadlineLike) => void): number
  cancelIdle(handle: number): void
  setTimer(callback: () => void, delayMs: number): number
  clearTimer(handle: number): void
  probeSystemPressure(): Promise<IdleSystemPressure>
}

export type IdleTask = () => void | Promise<void>

interface QueuedIdleTask {
  token: symbol
  run: IdleTask
}

export class IdleTaskScheduler {
  private readonly host: IdleTaskSchedulerHost
  private readonly tasks = new Map<string, QueuedIdleTask>()
  private started = false
  private running = false
  private idleHandle: number | null = null
  private timerHandle: number | null = null
  private idleRevision = 0
  private lastUserActivityAt: number
  private lastPressure: IdleSystemPressure | null = null
  private lastProbeError: string | null = null
  private lastIdleRequestedAt: number | null = null
  private lastIdleCallback: {
    at: number
    timeRemainingMs: number | null
    budgetMs: number | null
    userIdleMs: number
  } | null = null
  private activeTaskId: string | null = null
  private idleCallbacksRequested = 0
  private idleCallbacksReceived = 0
  private insufficientRendererBudgets = 0
  private lastRendererBudgetMs: number | null = null

  constructor(host: IdleTaskSchedulerHost) {
    this.host = host
    this.lastUserActivityAt = host.now()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.scheduleDrain()
  }

  stop(): void {
    this.started = false
    this.idleRevision++
    this.cancelScheduledDrain()
  }

  recordUserActivity(): void {
    this.idleRevision++
    this.lastUserActivityAt = this.host.now()
    if (!this.running) {
      this.cancelScheduledDrain()
      this.scheduleDrain(MIN_USER_IDLE_MS)
    }
  }

  schedule(id: string, run: IdleTask): () => void {
    const normalizedId = id.trim()
    if (!normalizedId) throw new Error('Idle task id is required')
    const token = Symbol(normalizedId)
    this.tasks.set(normalizedId, { token, run })
    this.scheduleDrain()
    return () => {
      if (this.tasks.get(normalizedId)?.token === token) {
        this.tasks.delete(normalizedId)
      }
    }
  }

  diagnostics() {
    return {
      started: this.started,
      running: this.running,
      pendingTaskIds: this.pendingTaskIds(),
      activeTaskId: this.activeTaskId,
      idleCallbackPending: this.idleHandle !== null,
      retryTimerPending: this.timerHandle !== null,
      lastIdleRequestedAt: this.lastIdleRequestedAt,
      lastIdleCallback: this.lastIdleCallback,
      userIdleMs: this.host.now() - this.lastUserActivityAt,
      idleCallbacksRequested: this.idleCallbacksRequested,
      idleCallbacksReceived: this.idleCallbacksReceived,
      insufficientRendererBudgets: this.insufficientRendererBudgets,
      lastRendererBudgetMs: this.lastRendererBudgetMs,
      awaitingIdleCallback: this.idleHandle !== null,
      awaitingRetry: this.timerHandle !== null,
      lastPressure: this.lastPressure,
      lastProbeError: this.lastProbeError,
    }
  }

  pendingTaskIds(): string[] {
    return [...this.tasks.keys()]
  }

  private scheduleDrain(delayMs = 0): void {
    if (
      !this.started ||
      this.running ||
      this.tasks.size === 0 ||
      this.idleHandle !== null ||
      this.timerHandle !== null
    ) {
      return
    }
    if (delayMs > 0) {
      this.timerHandle = this.host.setTimer(() => {
        this.timerHandle = null
        this.scheduleDrain()
      }, delayMs)
      return
    }
    this.lastIdleRequestedAt = this.host.now()
    this.idleCallbacksRequested++
    this.idleHandle = this.host.requestIdle(deadline => {
      this.idleCallbacksReceived++
      this.idleHandle = null
      void this.tryRunNext(deadline)
    })
  }

  private async tryRunNext(deadline: IdleDeadlineLike): Promise<void> {
    if (!this.started || this.running || this.tasks.size === 0) return
    const now = this.host.now()
    const userIdleMs = now - this.lastUserActivityAt
    const rendererBudgetMs = userIdleMs < MIN_USER_IDLE_MS ? null : deadline.timeRemaining()
    this.lastIdleCallback = {
      at: now,
      timeRemainingMs: rendererBudgetMs,
      budgetMs: rendererBudgetMs,
      userIdleMs,
    }
    if (rendererBudgetMs !== null) this.lastRendererBudgetMs = rendererBudgetMs
    // The callback dispatches an asynchronous pressure probe. Maintenance
    // itself does not execute within the renderer's idle slice.
    if (rendererBudgetMs === null || rendererBudgetMs <= 0) {
      if (rendererBudgetMs !== null) this.insufficientRendererBudgets++
      this.scheduleDrain(Math.max(FALLBACK_IDLE_DELAY_MS, MIN_USER_IDLE_MS - userIdleMs))
      return
    }

    const revision = this.idleRevision
    let retryDelay = 0
    this.running = true
    try {
      const pressure = await this.host.probeSystemPressure().catch(error => {
        this.lastProbeError = error instanceof Error ? error.message : String(error)
        console.warn('[IdleTasks] Failed to inspect system pressure', error)
        return null
      })
      this.lastPressure = pressure
      if (pressure) this.lastProbeError = null
      if (
        !this.started ||
        revision !== this.idleRevision ||
        !pressure ||
        (pressure.enforceSystemLoadLimits !== false &&
          (pressure.cpuLoadRatio > MAX_CPU_LOAD_RATIO ||
            pressure.freeMemoryRatio < MIN_FREE_MEMORY_RATIO)) ||
        pressure.userIdleSeconds < MIN_SYSTEM_IDLE_SECONDS
      ) {
        retryDelay = PRESSURE_RETRY_DELAY_MS
        return
      }

      const next = this.tasks.entries().next().value
      if (!next) return
      const [id, task] = next
      this.tasks.delete(id)
      this.activeTaskId = id
      try {
        await task.run()
      } catch (error) {
        console.error(`[IdleTasks] ${id} failed`, error)
      }
    } finally {
      this.activeTaskId = null
      this.running = false
      this.scheduleDrain(retryDelay)
    }
  }

  private cancelScheduledDrain(): void {
    if (this.idleHandle !== null) {
      this.host.cancelIdle(this.idleHandle)
      this.idleHandle = null
    }
    if (this.timerHandle !== null) {
      this.host.clearTimer(this.timerHandle)
      this.timerHandle = null
    }
  }
}

function browserIdleHost(): IdleTaskSchedulerHost {
  return {
    now: () => Date.now(),
    requestIdle: callback => {
      if ('requestIdleCallback' in window) {
        return window.requestIdleCallback(callback)
      }
      return globalThis.setTimeout(
        () => callback({ timeRemaining: () => 1 }),
        FALLBACK_IDLE_DELAY_MS
      ) as unknown as number
    },
    cancelIdle: handle => {
      if ('cancelIdleCallback' in window) {
        window.cancelIdleCallback(handle)
      } else {
        globalThis.clearTimeout(handle)
      }
    },
    setTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimer: handle => window.clearTimeout(handle),
    probeSystemPressure: async () => {
      if (!isElectronRuntime()) {
        return {
          cpuLoadRatio: 0,
          freeMemoryRatio: 1,
          userIdleSeconds: Number.POSITIVE_INFINITY,
        }
      }
      return invokeDesktopHost<IdleSystemPressure>('maintenance.getSystemPressure')
    },
  }
}

const idleTaskScheduler = new IdleTaskScheduler(browserIdleHost())

export function startIdleTaskScheduler(): void {
  idleTaskScheduler.start()
}

export function stopIdleTaskScheduler(): void {
  idleTaskScheduler.stop()
}

export function recordIdleTaskUserActivity(): void {
  idleTaskScheduler.recordUserActivity()
}

export function scheduleIdleTask(id: string, run: IdleTask): () => void {
  return idleTaskScheduler.schedule(id, run)
}

export function getIdleTaskSchedulerDiagnostics() {
  return idleTaskScheduler.diagnostics()
}
