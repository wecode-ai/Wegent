import type { Installation, WorkbenchClient, WorkbenchParams } from '../client'
import { negotiateCapabilities } from '../protocol'
import { record } from '../../project-integrations/definition'
import { requireValue } from '../../project-integrations/contract'
import { execute } from '../../project-integrations/sandbox'
import { validatePlan } from '../../project-integrations/projection'
import { saveDocuments, sessionData } from '../../project-integrations/workbench'
import type { Observations, DataCall } from '../../project-integrations/cursor.js'
import { eligibleFeed, feedConnection } from './bindings'

type ModelRequest = { instruction: string; input: WorkbenchParams }
export interface FeedModel {
  id: string
  label: string
  generate?(request: ModelRequest, signal: AbortSignal): Promise<string>
}

export interface FeedDevice {
  account: AbortSignal
  userId: string
  models(): Promise<FeedModel[]>
}

export type Progress = 'checking' | 'reading' | 'claiming' | 'analyzing' | 'saving'
export type Outcome = 'updated' | 'same' | 'quiet' | 'empty' | 'occupied'
export interface FeedTarget {
  client: WorkbenchClient
  device: FeedDevice
  installation: Installation
  disabled?: readonly string[]
}

const timeout = 105_000
const programs = new WeakMap<
  Installation,
  { revision: number; release: string; entry: string; program: string }
>()

function decode(encoded?: string) {
  requireValue(encoded && encoded.length <= 4 * Math.ceil((256 * 1024) / 3), 'program')
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export async function syncProjectFeed(
  target: FeedTarget,
  model: FeedModel,
  capture: unknown | undefined,
  cancel: AbortSignal,
  progress: (phase: Progress) => void,
  observations: Observations = new Map(),
  writes = { records: 0 }
): Promise<Outcome> {
  const { client, installation, device } = target
  const signal = AbortSignal.any([cancel, device.account, AbortSignal.timeout(timeout)])
  signal.throwIfAborted()
  progress('checking')
  const id = installation.id
  const summary = await client.read({ summary: '1', installationId: id }, signal)
  const current = summary.installations[0]
  if (
    !summary.canManage ||
    summary.disabled ||
    current?.id !== id ||
    !current.enabled ||
    !current.release.granted ||
    current.archived ||
    !eligibleFeed(current.release.manifest) ||
    current.revision !== installation.revision ||
    current.release.id !== installation.release.id
  )
    throw new Error('FEED_BINDING_CHANGED')
  const manifest = current.release.manifest
  const entry = manifest.projectFeed!
  const saved = programs.get(installation)
  const cached =
    saved?.revision === current.revision &&
    saved.release === current.release.id &&
    saved.entry === entry
      ? saved.program
      : undefined
  const session = await client.launch(id, signal, undefined, !!cached)
  const { context } = session
  const call: DataCall = (method, params) => {
    signal.throwIfAborted()
    return client.call(session.sessionId, method, params, signal)
  }
  try {
    const capabilities = negotiateCapabilities(
      current.release.manifest,
      current.approved,
      target.disabled,
      context.capabilities
    )
    if (
      context.user.id !== device.userId ||
      !['Owner', 'Maintainer'].includes(context.user.role) ||
      context.installationId !== id ||
      context.project.id !== client.projectId ||
      context.version !== current.release.version ||
      !capabilities ||
      !['data.read', 'data.write', 'agents.invoke'].every(cap => capabilities.includes(cap))
    )
      throw new Error('FEED_UNAUTHORIZED')

    const source = feedConnection(manifest.readOperations, {
      capabilities,
      settings: context.settings,
    })
    const importing = capture !== undefined
    if (
      importing
        ? manifest.feedImport !== true
        : !source ||
          source !==
            feedConnection(manifest.readOperations, {
              capabilities,
              settings: installation.settings,
            })
    ) {
      throw new Error('FEED_SOURCE_CHANGED')
    }
    const program = cached ?? decode(session.bundle?.files[entry])
    if (!cached)
      programs.set(installation, {
        revision: current.revision,
        release: current.release.id,
        entry,
        program,
      })
    const collections = manifest.feedCollections!
    const data = sessionData(call, new Set(collections), observations)
    const reads = new AbortController()
    const readSignal = AbortSignal.any([signal, reads.signal])
    let analyzed = false
    let unresolved = false
    let committing = false
    const request = async (method: string, params: unknown) => {
      signal.throwIfAborted()
      requireValue(record(params), 'program')
      if (method === 'sources.read') {
        const { id: operation, args: input = {} } = params
        requireValue(
          !importing &&
            source &&
            typeof operation === 'string' &&
            Object.hasOwn(manifest.readOperations!, operation) &&
            record(input),
          'permission'
        )
        progress('reading')
        return client.call(
          session.sessionId,
          'connectors.invoke',
          { connection: source, operation, input },
          readSignal
        )
      }
      if (method === 'data.get') return data.get(params.collection, params.key)
      if (method === 'data.claim') {
        progress('claiming')
        return data.claim(params)
      }
      requireValue(method === 'model.generate', 'permission')
      const { instruction, input } = params
      requireValue(typeof instruction === 'string' && record(input), 'program')
      progress('analyzing')
      unresolved = true
      const result = model.generate
        ? await model.generate({ instruction, input }, signal)
        : ((await call('agents.invoke', { instruction, input })) as { text: string }).text
      unresolved = false
      analyzed = true
      return result
    }
    progress('reading')
    try {
      const output = await execute(
        program,
        {
          state: {},
          run: { mode: 'sync', revision: current.revision },
          project: {
            id: client.projectId,
            name: context.project.name,
            statuses: [],
            model: true,
            modelLabel: model.label.slice(0, 128),
            now: Date.now(),
            file: capture,
          },
        },
        request,
        signal
      )
      signal.throwIfAborted()
      const plan = validatePlan(
        output,
        {
          definition: {
            version: 1,
            id: current.release.appId,
            name: current.name,
            collections,
            program,
          },
          revision: current.revision,
          installation: { id, revision: current.revision },
        },
        new Set(),
        {}
      )
      if (!plan.incomplete && !plan.data.length && !data.status.claimed)
        return data.status.occupied ? 'occupied' : data.status.seen ? 'same' : 'quiet'
      progress('saving')
      await saveDocuments(data, plan, writes)
      committing = true
      await data.finish(true)
      // A signal may already have been analyzed while its live observations changed.
      if (data.status.seen && !data.status.claimed && !analyzed) return 'same'
      return plan.data.length ? 'updated' : 'empty'
    } finally {
      reads.abort()
      // A lost inference response or sign-out cannot release an in-flight revision.
      if (
        data.status.claimed &&
        !committing &&
        !device.account.aborted &&
        !(signal.aborted && unresolved)
      ) {
        const cleanup = AbortSignal.any([device.account, AbortSignal.timeout(4000)])
        await data
          .finish(false, (method, params) =>
            client.call(session.sessionId, method, params, cleanup)
          )
          .catch(() => undefined)
      }
    }
  } finally {
    await client
      .call(session.sessionId, 'session.close', {}, AbortSignal.timeout(5000))
      .catch(() => undefined)
  }
}

export async function readCapture(file: File): Promise<unknown> {
  if (file.size > 2 * 1024 * 1024) throw new Error('FEED_CAPTURE_TOO_LARGE')
  return JSON.parse(await file.text())
}
