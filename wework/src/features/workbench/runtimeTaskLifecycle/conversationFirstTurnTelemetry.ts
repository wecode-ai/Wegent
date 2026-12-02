import { trackBusinessEvent } from '@/telemetry/businessEvents'
import type { TelemetryResult } from '@/telemetry/events'

const FIRST_TURN_OBSERVATION_MS = 24 * 60 * 60 * 1_000

type TurnOutcome = 'succeeded' | 'failed' | 'cancelled'

const telemetryResult: Record<TurnOutcome, TelemetryResult> = {
  succeeded: 'success',
  failed: 'failure',
  cancelled: 'cancelled',
}

interface Launch {
  launchId: string
  messageId: string
  key: string
  turnId?: string
  outcome?: TurnOutcome
  expiry: ReturnType<typeof setTimeout>
}

export class ConversationFirstTurnTelemetry {
  private readonly launchesByTask = new Map<string, Launch>()
  private readonly pendingByMessage = new Map<string, Launch>()

  begin(key: string, messageId: string, launchId: string) {
    const launch: Launch = {
      key,
      launchId,
      messageId,
      expiry: setTimeout(() => this.forget(launch), FIRST_TURN_OBSERVATION_MS),
    }
    this.launchesByTask.set(key, launch)
    this.pendingByMessage.set(messageId, launch)
    return (acceptedKey?: string) => {
      if (this.pendingByMessage.get(messageId) !== launch) return
      if (acceptedKey === undefined) {
        this.forget(launch)
        return
      }
      this.pendingByMessage.delete(messageId)
      this.move(launch, acceptedKey)
      this.publish(launch)
    }
  }

  rename(previousKey: string, nextKey: string): void {
    const launch = this.launchesByTask.get(previousKey)
    if (launch) this.move(launch, nextKey)
  }

  identify(key: string, turnId: string, messageId: string): void {
    // A start notification can identify the resolved task before its create RPC returns.
    const pending = this.pendingByMessage.get(messageId)
    const launch = pending ?? this.launchesByTask.get(key)
    if (launch?.messageId !== messageId || (launch.turnId && launch.turnId !== turnId)) return
    if (pending) this.move(launch, key)
    launch.turnId = turnId
  }

  messageId(key: string): string | undefined {
    return this.launchesByTask.get(key)?.messageId
  }

  settle(
    key: string,
    turnId: string,
    outcome: TurnOutcome,
    history?: { supersededTurnIds?: ReadonlySet<string> }
  ): void {
    const launch = this.launchesByTask.get(key)
    if (!launch || launch.outcome) return
    if (
      launch.turnId !== turnId &&
      !(history && (!launch.turnId || history.supersededTurnIds?.has(launch.turnId)))
    ) {
      return
    }
    launch.outcome = outcome
    this.publish(launch)
  }

  private move(launch: Launch, key: string): void {
    if (launch.key === key) return
    if (this.launchesByTask.get(launch.key) === launch) this.launchesByTask.delete(launch.key)
    launch.key = key
    this.launchesByTask.set(key, launch)
  }

  private forget(launch: Launch): void {
    clearTimeout(launch.expiry)
    if (this.launchesByTask.get(launch.key) === launch) this.launchesByTask.delete(launch.key)
    if (this.pendingByMessage.get(launch.messageId) === launch) {
      this.pendingByMessage.delete(launch.messageId)
    }
  }

  private publish(launch: Launch): void {
    if (!launch.outcome || this.pendingByMessage.get(launch.messageId) === launch) return
    this.forget(launch)
    trackBusinessEvent('conversation_first_turn_settled', {
      launch_id: launch.launchId,
      result: telemetryResult[launch.outcome],
    })
  }
}
