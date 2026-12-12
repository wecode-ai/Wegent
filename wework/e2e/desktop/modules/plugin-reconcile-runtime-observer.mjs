import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

function incrementalLog(path, observe) {
  let handle
  let inode
  let offset = 0
  let partial = ''
  let dropping = false
  let decoder = new StringDecoder('utf8')
  let refreshing
  const buffer = Buffer.alloc(64 * 1024)
  const read = async () => {
    const info = await stat(path).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return
    if (!handle || inode !== info.ino || offset > info.size) {
      await handle?.close()
      handle = await open(path, 'r')
      inode = info.ino
      offset = 0
      partial = ''
      dropping = false
      decoder = new StringDecoder('utf8')
    }
    while (offset < info.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, info.size - offset),
        offset
      )
      if (!bytesRead) break
      offset += bytesRead
      const lines = decoder.write(buffer.subarray(0, bytesRead)).split('\n')
      for (const [index, line] of lines.entries()) {
        if (index === lines.length - 1) {
          if (!dropping) partial += line
          break
        }
        if (!dropping) observe(partial + line)
        partial = ''
        dropping = false
      }
      if (partial.length > buffer.length) {
        partial = ''
        dropping = true
      }
    }
  }
  return {
    refresh() {
      refreshing ??= read().finally(() => {
        refreshing = null
      })
      return refreshing
    },
    async close() {
      try {
        await refreshing
      } finally {
        await handle?.close()
        handle = null
      }
    },
  }
}

export const requestIdHash = value => createHash('sha256').update(value).digest('hex')

export function observeReconcileRuntime(path) {
  const schedules = new Map()
  const workers = new Map()
  const sequences = new Map()
  const phases = new Map()
  const connections = new Map()
  let registrationCheckpoint = null
  let latestRegistration = null
  const reader = incrementalLog(path, line => {
    const marker = 'plugin_reconcile_diagnostic '
    const start = line.indexOf(marker)
    if (start === -1) return
    if (
      !/^(?:\d{4}-\d\d-\d\dT\S+ \[(?:stdout|stderr)\] )?\d{4}-\d\d-\d\d \d\d:\d\d:\d\d $/.test(
        line.slice(0, start)
      )
    )
      return
    const event = JSON.parse(line.slice(start + marker.length))
    assert.ok(Number.isSafeInteger(event.at_ms) && Number.isSafeInteger(event.elapsed_ms))
    const connection = connections.get(event.connection_id) ?? {
      schedules: [],
      observedAt: connections.size,
    }
    connections.set(event.connection_id, connection)
    if (event.event === 'schedule') {
      if (schedules.has(event.schedule_id)) return
      const schedule = { ...event, ticks: new Map() }
      schedules.set(event.schedule_id, schedule)
      connection.schedules.push(schedule)
      connection.schedule = schedule
    } else if (event.event === 'tick') {
      const schedule = schedules.get(event.schedule_id)
      assert.ok(schedule, 'A Runtime tick arrived without its real schedule')
      const existing = schedule.ticks.get(event.tick)
      if (existing) {
        assert.deepEqual(existing, event)
        return
      }
      schedule.ticks.set(event.tick, event)
      if (
        event.outcome === 'admitted' &&
        event.admission_elapsed_ms >= (connection.workerAdmittedElapsed ?? -1)
      ) {
        workers.set(event.worker_id, workers.get(event.worker_id) ?? {})
        connection.workerId = event.worker_id
        connection.workerAdmittedElapsed = event.admission_elapsed_ms
      }
    } else if (event.event === 'worker_admitted') {
      const worker = workers.get(event.worker_id) ?? {}
      worker.admitted = event
      workers.set(event.worker_id, worker)
      if (!worker.released && event.elapsed_ms >= (connection.workerAdmittedElapsed ?? -1)) {
        connection.workerId = event.worker_id
        connection.workerAdmittedElapsed = event.elapsed_ms
      }
    } else if (event.event === 'worker_released') {
      const worker = workers.get(event.worker_id) ?? {}
      worker.released = event
      workers.set(event.worker_id, worker)
      if (connection.workerId === event.worker_id) connection.workerId = null
    } else if (event.event === 'sequence_started') {
      const sequence = sequences.get(event.sequence_id) ?? { phases: new Map() }
      if (
        !sequence.started &&
        registrationCheckpoint !== null &&
        connection.observedAt >= registrationCheckpoint &&
        event.trigger === 'registration'
      ) {
        latestRegistration = sequence
      }
      sequence.started = event
      sequences.set(event.sequence_id, sequence)
      if (event.elapsed_ms >= (connection.sequenceStartedElapsed ?? -1)) {
        connection.sequenceId = event.sequence_id
        connection.sequenceStartedElapsed = event.elapsed_ms
      }
    } else if (event.event === 'phase_started') {
      const sequence = sequences.get(event.sequence_id)
      assert.ok(sequence, 'A Runtime HTTP phase arrived without its real sequence')
      const phase = sequence.phases.get(event.phase) ?? {}
      phase.started = event
      phase.requestIdHash = requestIdHash(event.request_id)
      sequence.phases.set(event.phase, phase)
      phases.set(phase.requestIdHash, phase)
    } else if (event.event === 'phase_finished') {
      const phase = sequences.get(event.sequence_id)?.phases.get(event.phase)
      assert.ok(phase, 'A Runtime HTTP completion arrived without its real phase')
      phase.finished = event
    }
  })
  return {
    ...reader,
    schedules,
    workers,
    sequences,
    phases,
    connections,
    markRegistrationCheckpoint() {
      registrationCheckpoint = connections.size
      latestRegistration = null
    },
    get latestRegistration() {
      return latestRegistration
    },
    forRegistration(registration) {
      return [...schedules.values()].find(
        value =>
          value.runtime_instance_id === registration.runtimeInstanceId &&
          value.at_ms >= registration.acknowledgedAt
      )
    },
    snapshot() {
      return {
        schedules: [...schedules.values()].map(value => ({
          ...value,
          ticks: [...value.ticks.values()],
        })),
        workers: [...workers.values()],
        sequences: [...sequences.values()].map(value => ({
          ...value,
          phases: [...value.phases.values()],
        })),
      }
    },
  }
}

export function observeBuiltinBackendCompletion(path) {
  const started = new Map()
  const finished = new Map()
  const reader = incrementalLog(path, line => {
    const event = line.includes('builtin_cloud_reconcile_finish')
      ? 'finish'
      : line.includes('builtin_cloud_reconcile_start')
        ? 'start'
        : null
    if (!event) return
    const hash = line.match(/request_id_hash["\s]*[=:]\s*"?([a-f0-9]{64})/)?.[1]
    assert.ok(hash, 'Builtin Backend completion omitted its opaque request identity')
    const record = {
      requestIdHash: hash,
      userId: Number(line.match(/user_id["\s]*[=:]\s*(\d+)/)?.[1]),
      deviceRecordId: Number(line.match(/device_record_id["\s]*[=:]\s*(\d+)/)?.[1]),
      success: /success["\s]*[=:]\s*true/.test(line),
    }
    const target = event === 'start' ? started : finished
    target.set(hash, record)
  })
  return { ...reader, started, finished }
}
