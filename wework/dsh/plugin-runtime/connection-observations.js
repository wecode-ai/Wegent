/** A provider explicitly publishes ordered activation; other cursor fields stay opaque. */
export async function initializeObservation(registry, providerId, source, options = {}) {
  const freshSource = { ...source }
  delete freshSource.boundary
  const checkpoint = await registry.call(providerId, 'initialize', freshSource, {
    ...options,
    initializationMode: 'fresh',
  })
  const boundary = checkpoint.activationBoundary
  if (
    boundary !== undefined &&
    (typeof boundary?.partition !== 'string' ||
      !boundary.partition ||
      !Number.isSafeInteger(boundary.sequence) ||
      boundary.sequence < 0)
  )
    throw Object.assign(new Error('Invalid observation activation boundary'), {
      code: 'connection_invalid_activation',
    })
  return { checkpoint, source: { ...freshSource, ...(boundary === undefined ? {} : { boundary }) } }
}

/** Collection demand must survive every transport and the event bus's query key. */
export function collectionOptions(input) {
  return {
    ...(input.observationId && { observationId: input.observationId }),
    force: input.force === true,
    ...(input.includeReviewFeedback === true
      ? { includeReviewFeedback: true, reviewFeedbackSince: input.reviewFeedbackSince }
      : {}),
  }
}

/** Drain a bounded provider cycle in Node; checkpoint and events commit together. */
export async function collectObservation(
  registry,
  providerId,
  input,
  { signal, publishProgress } = {}
) {
  const events = []
  let checkpoint = input.checkpoint
  let resourceStates
  let coverageGap
  const progress = () => ({
    events,
    nextCheckpoint: checkpoint,
    hasMore: true,
    resourceStates,
    ...(coverageGap !== undefined ? { coverageGap } : {}),
  })
  const interrupted = error => ({
    ...progress(),
    errorCode: error.code ?? 'connection_collect_failed',
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  })
  const maxPages =
    registry.entries?.get(providerId)?.provider.collectionPagination === 'staged' ? 8 : 1
  for (let page = 0; page < maxPages; page++) {
    signal?.throwIfAborted()
    let result
    try {
      result = await registry.call(
        providerId,
        'collect',
        {
          source: input.source,
          checkpoint: structuredClone(checkpoint),
          committedCheckpoint: structuredClone(input.checkpoint),
          ...collectionOptions(input),
        },
        { signal }
      )
    } catch (error) {
      signal?.throwIfAborted()
      if (page === 0) throw error
      return interrupted(error)
    }
    signal?.throwIfAborted()
    if (events.length && events.length + result.events.length > 1000) return progress()
    events.push(...result.events)
    checkpoint = result.nextCheckpoint
    resourceStates = result.resourceStates ?? resourceStates
    if (
      result.coverageGap !== undefined &&
      result.coverageGap !== null &&
      typeof result.coverageGap === 'object' &&
      !Array.isArray(result.coverageGap)
    ) {
      coverageGap = result.coverageGap
    }
    if (!result.hasMore || events.length >= 1000)
      return {
        events,
        nextCheckpoint: checkpoint,
        hasMore: result.hasMore,
        resourceStates,
        ...(coverageGap !== undefined ? { coverageGap } : {}),
        ...(Number.isSafeInteger(result.nextPollAt) ? { nextPollAt: result.nextPollAt } : {}),
      }
    publishProgress?.(interrupted)
  }
  return progress()
}
