type ReadSource = 'account' | 'legacy' | 'local'
type ReadStage = 'read' | 'setup' | 'identity' | 'account' | 'selection' | 'binding' | 'profile'
type InvalidationReason =
  | 'observation'
  | 'devices'
  | 'configured-device'
  | 'stop-intent'
  | 'profile'

const enabled = () => import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true'

/** Keep read scheduling evidence separate from task creation and free of owner payloads. */
export function markStandInReadInvalidation(
  source: ReadSource,
  reason: InvalidationReason,
  revision: number,
  pendingRevision: number | undefined
) {
  if (!enabled()) return
  console.info(
    '[Wework] Stand-in read diagnostic',
    JSON.stringify({
      timestamp: new Date().toISOString(),
      source,
      phase: 'invalidate',
      reason,
      revision,
      pendingRevision: pendingRevision ?? null,
      pending: pendingRevision !== undefined,
    })
  )
}

export function markStandInObservationInvalidation(
  source: ReadSource,
  devicesChanged: boolean,
  configuredDeviceChanged: boolean,
  stopIntentChanged: boolean,
  revision: number,
  pendingRevision: number | undefined
) {
  if (!enabled()) return
  markStandInReadInvalidation(
    source,
    configuredDeviceChanged
      ? 'configured-device'
      : stopIntentChanged
        ? 'stop-intent'
        : devicesChanged
          ? 'devices'
          : 'observation',
    revision,
    pendingRevision
  )
}

export function beginStandInReadDiagnostic(source: ReadSource, revision: number) {
  if (!enabled()) return undefined
  const started = performance.now()
  let stage: ReadStage = 'read'
  let stageStarted = started
  const record = (phase: 'start' | 'end', currentRevision: number) => {
    console.info(
      '[Wework] Stand-in read diagnostic',
      JSON.stringify({
        timestamp: new Date().toISOString(),
        source,
        revision,
        currentRevision,
        stage,
        phase,
        elapsedMs: Math.round(performance.now() - stageStarted),
      })
    )
  }
  record('start', revision)
  return {
    stage(next: ReadStage, currentRevision: number) {
      record('end', currentRevision)
      stage = next
      stageStarted = performance.now()
      record('start', currentRevision)
    },
    finish(currentRevision: number, current: boolean) {
      record('end', currentRevision)
      console.info(
        '[Wework] Stand-in read diagnostic',
        JSON.stringify({
          timestamp: new Date().toISOString(),
          source,
          revision,
          currentRevision,
          phase: 'settled',
          reason: current
            ? 'current'
            : revision !== currentRevision
              ? 'revision-changed'
              : 'owner-changed',
          elapsedMs: Math.round(performance.now() - started),
        })
      )
    },
  }
}
