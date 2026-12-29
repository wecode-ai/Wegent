import { collectCiRun, GITLAB_TERMINAL_PIPELINE_STATUSES } from './ci-run.js'
import {
  pollReviewFeedback,
  collectionErrorCode,
  isBindingError,
  collectionSignal,
  retryAt,
  scheduleReviewFeedback,
} from './review-feedback.js'

const PENDING_STATUS_INTERVAL_MS = 15_000
const STATUS_CHECK_DETAILS_INTERVAL_MS = 60_000

export function changeRequestState(platform, url, data, sha) {
  return {
    kind: 'change_request',
    provider: platform,
    topicId: url,
    observedAt: new Date().toISOString(),
    data:
      platform === 'github'
        ? data
        : {
            iid: data.iid,
            web_url: data.web_url,
            title: data.title,
            state: data.state,
            draft: data.draft,
            merged_at: data.merged_at,
            updated_at: data.updated_at,
            source_branch: data.source_branch,
            sha,
            head_pipeline: data.head_pipeline?.sha === sha ? data.head_pipeline : undefined,
            observedPipeline: data.head_pipeline,
            detailed_merge_status: data.detailed_merge_status,
            has_conflicts: data.has_conflicts,
          },
  }
}

// Each read has its own deadline. Keep a fixed-size sum of the failed check hashes, and
// never compare an incomplete failure set with a previously delivered one.
function collectFailurePage(next, data, fingerprint, invalid) {
  const previous = next.failureScan?.restart ? undefined : next.failureScan
  delete next.failureScan
  const rollup = data.statusCheckRollup
  const page = rollup?.contexts
  if (page) data.statusCheckRollup = { state: rollup.state }
  // An explicit null signals recovery to pending. A missing identity means
  // either an incomplete failure scan or success (handled by its own predicate).
  if (!['SUCCESS', 'FAILURE', 'ERROR'].includes(rollup?.state)) data.ciFailureIdentity = null
  if (!page) return
  if (
    !['FAILURE', 'ERROR'].includes(rollup.state) ||
    data.state !== 'OPEN' ||
    data.mergeable === 'CONFLICTING' ||
    data.mergeStateStatus === 'DIRTY'
  )
    return
  const { nodes, totalCount, pageInfo } = page
  const snapshot = fingerprint([data.headRefOid, rollup.id, rollup.state, totalCount])
  if (previous && previous.snapshot !== snapshot) {
    // Start over from the first page of the new rollup.
    next.failureScan = { restart: true }
    return
  }
  if (
    !Array.isArray(nodes) ||
    !Number.isSafeInteger(totalCount) ||
    typeof pageInfo?.hasNextPage !== 'boolean'
  )
    throw invalid('Invalid GitHub check page')
  let sum = BigInt('0x' + (previous?.sum ?? '0'))
  const count = (previous?.count ?? 0) + nodes.length
  for (const node of nodes) {
    const outcome = node?.conclusion === null ? null : (node?.conclusion ?? node?.state)
    if (!node?.id || (outcome !== null && typeof outcome !== 'string'))
      throw invalid('Invalid GitHub check context')
    if (outcome && !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'PENDING', 'EXPECTED'].includes(outcome))
      sum += BigInt('0x' + fingerprint([node.id, outcome]))
  }
  const digest = BigInt.asUintN(256, sum).toString(16)
  if (pageInfo.hasNextPage) {
    const cursor = pageInfo.endCursor
    if (
      !nodes.length ||
      count >= totalCount ||
      typeof cursor !== 'string' ||
      !cursor ||
      cursor === previous?.cursor
    )
      throw invalid('Invalid GitHub check cursor')
    next.failureScan = { snapshot, count, sum: digest, cursor }
    return
  }
  if (count !== totalCount) throw invalid('Incomplete GitHub check page')
  // Review submissions have their own event stream, independent of optional summaries.
  data.ciFailureIdentity = fingerprint([data.headRefOid, rollup.state, digest])
}

function projectStatus(platform, source, next, target, data, sha, helpers) {
  const { fingerprint, stableValue, objectVersion } = helpers
  const { url } = target
  const previousState = next.resourceStates?.[url]
  next.resourceStates ??= {}
  next.resourceStates[url] = changeRequestState(platform, url, data, sha)
  const projected = next.resourceStates[url]
  for (const key of ['reviewFeedbackErrorCode', 'checkDetailsErrorCode']) {
    if (previousState?.[key]) projected[key] = previousState[key]
  }
  const sampleCurrentStatus = source.observeCurrentStatus === true
  if (
    sampleCurrentStatus ||
    (previousState &&
      fingerprint(stableValue(previousState.data)) !== fingerprint(stableValue(projected.data)))
  ) {
    // Each fresh read is eligible for consumers activated since the previous poll.
    if (sampleCurrentStatus) next.statusSample = (next.statusSample ?? 0) + 1
    const version = objectVersion(
      platform,
      source,
      target.repository,
      sampleCurrentStatus ? 'change_request_status_observation' : 'change_request_state',
      sampleCurrentStatus
        ? [projected.observedAt, next.statusSample, projected.data]
        : projected.data,
      target.number
    )
    return {
      id: `${version.objectId}:${version.version}`,
      ...version,
      eventType: 'git.event',
      at: projected.observedAt,
      topicId: url,
      text: `${url}: change request status updated`,
      external: {
        platform,
        eventType: 'tracked.status',
        entityKind: 'change_request',
        objectKind: 'change_request_state',
        headSha: sha,
        url,
        payload: {
          ...projected.data,
          ...(sampleCurrentStatus &&
          previousState?.data?.state &&
          (platform === 'github'
            ? previousState.data.headRefOid &&
              projected.data.statusCheckRollup?.state === 'SUCCESS' &&
              previousState.data.statusCheckRollup?.state !== 'SUCCESS'
            : previousState.data.sha &&
              projected.data.head_pipeline?.status === 'success' &&
              (previousState.data.head_pipeline?.status !== 'success' ||
                previousState.data.head_pipeline?.id !== projected.data.head_pipeline?.id))
            ? { ciSuccessTransition: true }
            : {}),
          conclusion: String(
            projected.data.statusCheckRollup?.state ?? projected.data.head_pipeline?.status ?? ''
          ).toLowerCase(),
        },
      },
    }
  }
}

export function createTrackedCollector(helpers) {
  return async function collectTracked(
    ctx,
    platform,
    source,
    next,
    { statusWait, force, includeReviewFeedback, reviewFeedbackSince, committedCheckpoint } = {}
  ) {
    const {
      parseProfile,
      invalid,
      fingerprint,
      objectVersion,
      stableValue,
      renderEvent,
      canonicalCommentId,
    } = helpers
    const targets = Object.values(next.tracked)
    const target = targets[statusWait ? 0 : (next.trackIndex ?? 0)]
    if (!target) {
      if (next.openChanges?.phase === 'compare') {
        next.tracked = Object.fromEntries(
          Object.entries(next.tracked).filter(
            ([, target]) => next.selectionSignature || !target.finished
          )
        )
        next.trackIndex = 0
        next.trackStep = 0
        next.page = 1
        if (next.openChanges.complete) delete next.openChanges.phase
        else next.openChanges.phase = 'discover'
        return { events: [], nextCheckpoint: next, hasMore: true }
      }
      next.tracked = Object.fromEntries(
        Object.entries(next.tracked).filter(
          ([, target]) => next.selectionSignature || !target.finished
        )
      )
      next.after = next.until
      delete next.until
      next.stream = 0
      if (source.transport === 'cli') next.activityComplete = false
      next.page = 1
      next.trackIndex = 0
      next.trackStep = 0
      next.nextCheckAt = Date.now() + Math.max(60, next.pollIntervalSeconds ?? 60) * 1000
      const cutoff = Date.now() - 30 * 86400000
      const active = Object.keys(next.tracked).map(url => `tracked:${url}:`)
      next.seen = Object.fromEntries(
        Object.entries(next.seen).filter(
          ([key, value]) =>
            key.startsWith('activity:') ||
            active.some(prefix => key.startsWith(prefix)) ||
            Date.parse(value.at) >= cutoff
        )
      )
      return { events: [], nextCheckpoint: next, hasMore: false }
    }
    if (['workflow_run', 'pipeline'].includes(target.entityKind))
      return collectCiRun(
        ctx,
        source,
        next,
        { ...target, platform },
        {
          parseProfile,
          invalid,
          fingerprint,
          stableValue,
        },
        committedCheckpoint?.trackStep === 1 &&
          (committedCheckpoint.trackIndex ?? 0) === (next.trackIndex ?? 0)
      )
    const github = platform === 'github'
    const currentStatus = next.resourceStates?.[target.url]
    const reviewEnabled = statusWait && includeReviewFeedback === true
    const openState = github ? 'OPEN' : 'opened'
    const reviewOpen = () => {
      const state = next.resourceStates?.[target.url]?.data?.state
      return reviewEnabled && (state === openState || !state)
    }
    const now = Date.now()
    if (statusWait && next.pendingStatusChecks === true && !next.statusDueAt) {
      next.statusDueAt = Date.parse(currentStatus?.observedAt) + PENDING_STATUS_INTERVAL_MS
      next.nextStatusChecksAt ??= now
    }
    if (reviewOpen() && next.reviewFeedback)
      scheduleReviewFeedback(next, platform, reviewFeedbackSince ?? source.enabledAfter)
    const reviewAt = () => (reviewOpen() ? (next.reviewFeedback?.nextAt ?? Infinity) : Infinity)
    const checksAt = () => next.nextStatusChecksAt ?? Infinity
    const statusPage = (events, pending = true) => {
      next.nextCheckAt = Math.min(next.statusDueAt, checksAt(), reviewAt())
      return {
        events,
        nextCheckpoint: next,
        resourceStates: Object.values(next.resourceStates ?? {}),
        hasMore: false,
        ...(pending ? { nextPollAt: next.nextCheckAt } : {}),
      }
    }
    const statusDue =
      force ||
      !currentStatus ||
      !next.statusDueAt ||
      next.statusDueAt <= now ||
      (reviewOpen() && !next.reviewFeedback)
    const readChecks =
      statusWait &&
      !statusDue &&
      checksAt() <= now &&
      (checksAt() < reviewAt() || (checksAt() === reviewAt() && next.pendingStatusChecks === true))
    if (statusWait && !statusDue && !readChecks && reviewAt() <= now) {
      const events = await pollReviewFeedback(ctx, platform, source, next, target, helpers)
      return statusPage(events)
    }
    if (statusWait && !readChecks) {
      if (!reviewEnabled) delete next.failureScan
      const querySummary = reviewEnabled && (!github || !(next.reviewSummaryRetryAt > now))
      let data
      try {
        const response = await ctx.git.read(
          {
            ...target,
            ...parseProfile(source.profile),
            profile: source.profile,
            operation: 'change_request_status',
            repositoryId: source.id,
            ...(querySummary ? { includeReviewFeedback: true } : {}),
            ...(github && reviewEnabled ? { includeCheckContexts: true } : {}),
            ...(next.failureScan?.cursor ? { cursor: next.failureScan.cursor } : {}),
          },
          { signal: collectionSignal() }
        )
        data = { ...response.data }
        if (github && querySummary) {
          if (data.reviewFeedbackSummaryUnavailable) next.reviewSummaryRetryAt = Date.now() + 60_000
          else delete next.reviewSummaryRetryAt
        }
      } catch (error) {
        if (
          !reviewOpen() ||
          isBindingError(error) ||
          ['git_permission_denied', 'git_not_found'].includes(error?.code)
        )
          throw error
        ctx.signal?.throwIfAborted()
        // A failed aggregate read must not suspend the independently bound CR reads.
        next.resourceStates ??= {}
        const status = (next.resourceStates[target.url] ??= changeRequestState(
          platform,
          target.url,
          {},
          target.sha
        ))
        status.errorCode = collectionErrorCode(error, 'git_status_unavailable')
        next.statusDueAt = retryAt(error)
        scheduleReviewFeedback(next, platform, reviewFeedbackSince ?? source.enabledAfter)
        // A failed continuation must not strand the verified aggregate from page one.
        const pending = next.failureScan?.event
        if (pending) delete next.failureScan.event
        return statusPage(pending ? [pending] : [])
      }
      const sha = github ? data.headRefOid : (data.sha ?? data.diff_refs?.head_sha)
      if ((github ? data.url : data.web_url) !== target.url || !/^[0-9a-f]{40}$/i.test(sha ?? ''))
        throw invalid('Observed change request identity or revision changed during collection')
      if (github && reviewEnabled) collectFailurePage(next, data, fingerprint, invalid)
      const event = projectStatus(platform, source, next, target, data, sha, helpers)
      if (target.sha !== sha) {
        next.page = 1
        delete next.nextStatusChecksAt
        delete next.resourceStates[target.url].checkDetailsErrorCode
      }
      target.sha = sha
      delete target.baseline
      const statusPending = github
        ? data.state === 'OPEN' &&
          !['SUCCESS', 'FAILURE', 'ERROR'].includes(data.statusCheckRollup?.state)
        : data.state === 'opened' &&
          (data.head_pipeline?.sha !== sha ||
            !GITLAB_TERMINAL_PIPELINE_STATUSES.includes(data.head_pipeline?.status))
      const observedAt = Date.parse(next.resourceStates[target.url].observedAt)
      if (github && statusPending) next.nextStatusChecksAt ??= observedAt
      else {
        delete next.nextStatusChecksAt
        next.page = 1
        delete next.resourceStates[target.url].checkDetailsErrorCode
      }
      next.pendingStatusChecks = github && statusPending && next.nextStatusChecksAt <= observedAt
      next.statusDueAt = observedAt + (statusPending ? PENDING_STATUS_INTERVAL_MS : 60_000)
      if (reviewOpen()) {
        scheduleReviewFeedback(
          next,
          platform,
          reviewFeedbackSince ?? source.enabledAfter,
          github && (!querySummary || data.reviewFeedbackSummaryUnavailable)
            ? undefined
            : fingerprint(
                github
                  ? [
                      data.reviewDecision,
                      data.comments?.totalCount,
                      data.reviews?.totalCount,
                      data.reviewThreads?.totalCount,
                    ]
                  : data.updated_at
              )
        )
      }
      if (next.failureScan) {
        next.failureScan.event = event
        next.statusDueAt = observedAt
        return statusPage([])
      }
      return statusPage([event], statusPending || reviewEnabled)
    }
    const step = statusWait ? 2 : (next.trackStep ?? 0)
    const steps = target.entityKind === 'change_request' ? 4 : 2
    const operation =
      step === 0 ? 'object' : step === 1 ? 'comments' : step === 2 ? 'checks' : 'api'
    const extra = statusWait
      ? { repositoryId: source.id }
      : step === 3
        ? {
            path:
              platform === 'github'
                ? `pulls/${target.number}/reviews`
                : `merge_requests/${target.number}/approvals`,
          }
        : {}
    let response
    try {
      response = await ctx.git.read(
        {
          ...target,
          ...parseProfile(source.profile),
          profile: source.profile,
          operation,
          page: next.page ?? 1,
          sha: target.sha,
          ...extra,
        },
        statusWait ? { signal: collectionSignal() } : undefined
      )
    } catch (error) {
      if (statusWait) {
        ctx.signal?.throwIfAborted()
        if (isBindingError(error)) throw error
        currentStatus.checkDetailsErrorCode = collectionErrorCode(
          error,
          'git_check_details_unavailable'
        )
        next.pendingStatusChecks = false
        next.nextStatusChecksAt = retryAt(error)
        // Retry the same page after a transient failure.
        return statusPage([])
      }
      if (!['git_not_found', 'git_permission_denied'].includes(error?.code)) throw error
      if (step === 0) {
        if (target.entityKind === 'change_request' && source.monitoredObjects) {
          next.resourceStates ??= {}
          const previous = next.resourceStates[target.url]
          next.resourceStates[target.url] = {
            kind: 'change_request',
            provider: platform,
            topicId: target.url,
            observedAt: previous?.observedAt ?? new Date().toISOString(),
            data: previous?.data ?? {},
            errorCode: error.code,
          }
        }
        next.tracked[target.url].finished = true
        next.trackIndex = (next.trackIndex ?? 0) + 1
        next.trackStep = 0
        next.page = 1
      } else if (!statusWait) advanceTracked(next, steps)
      return {
        events: [],
        nextCheckpoint: next,
        hasMore: !statusWait,
        resourceStates: Object.values(next.resourceStates ?? {}),
      }
    }
    const stateEvents = []
    if (step === 0) {
      next.tracked[target.url].sha =
        response.data.head?.sha ?? response.data.sha ?? response.data.diff_refs?.head_sha
      if (response.data.state === 'closed' || response.data.state === 'merged')
        next.tracked[target.url].finished = true
      else delete next.tracked[target.url].finished
      if (target.entityKind === 'change_request' && source.monitoredObjects) {
        const data =
          platform === 'github'
            ? (
                await ctx.git.read({
                  ...target,
                  ...parseProfile(source.profile),
                  profile: source.profile,
                  operation: 'change_request_status',
                })
              ).data
            : response.data
        const url = data.url ?? data.web_url
        const sha = data.headRefOid ?? data.sha ?? data.diff_refs?.head_sha
        if (url !== target.url || (sha && sha !== next.tracked[target.url].sha))
          throw invalid('Observed change request identity or revision changed during collection')
        const event = projectStatus(platform, source, next, target, data, sha, helpers)
        if (event) stateEvents.push(event)
      }
    }
    const rows = Array.isArray(response.data)
      ? response.data
      : (response.data.check_runs ?? [response.data])
    const events = stateEvents
    for (const row of rows) {
      const sourceAt = row.updated_at ?? row.completed_at ?? row.submitted_at ?? row.created_at
      const credibleTime = Number.isFinite(Date.parse(sourceAt))
      const at = credibleTime ? sourceAt : new Date().toISOString()
      const checkSha = row.head_sha ?? row.sha
      if (step === 2 && checkSha && target.sha && checkSha !== target.sha) continue
      const key = `tracked:${target.url}:${step}:${row.id ?? 'state'}`
      const digest = fingerprint(row)
      if (next.seen[key]?.digest === digest) continue
      if (target.baseline) {
        next.seen[key] = { digest, at }
        if (!credibleTime || Date.parse(sourceAt) < Date.parse(source.enabledAfter)) continue
      } else {
        if (!Number.isFinite(Date.parse(at)) || Date.parse(at) < Date.parse(source.enabledAfter))
          continue
        next.seen[key] = { digest, at }
      }
      events.push({
        id:
          step === 1
            ? (canonicalCommentId(platform, source, target.repository, row) ??
              `${platform}:${key}:${digest}`)
            : `${platform}:${key}:${digest}`,
        ...objectVersion(
          platform,
          source,
          target.repository,
          step === 1
            ? 'comment'
            : step === 2
              ? platform === 'github'
                ? 'check_run'
                : 'pipeline'
              : step === 0
                ? target.entityKind
                : 'review',
          row,
          step === 0 ? target.number : (row.id ?? target.number)
        ),
        eventType: 'git.event',
        at,
        topicId: target.url,
        senderId: String(row.user?.id ?? row.author?.id ?? ''),
        text: renderEvent(platform, target.repository, `tracked.${operation}`, row),
        external: {
          platform,
          ...parseProfile(source.profile),
          eventType: `tracked.${operation}`,
          repositoryPath: target.repository,
          entityKind: target.entityKind,
          entityId: target.number,
          url: target.url,
          headSha: row.head_sha ?? row.sha ?? target.sha,
          objectKind: step === 1 ? 'comment' : operation,
          objectUrl: row.html_url ?? row.web_url,
          objectVersion: row.updated_at ?? row.created_at,
          timestampBasis: credibleTime ? 'source' : 'observed_change',
          payload: row,
        },
      })
    }
    if (statusWait) {
      delete currentStatus.checkDetailsErrorCode
      next.pendingStatusChecks = false
      next.page = rows.length === 100 ? (next.page ?? 1) + 1 : 1
      next.nextStatusChecksAt =
        Date.now() + (rows.length === 100 ? 0 : STATUS_CHECK_DETAILS_INTERVAL_MS)
      return statusPage(events)
    } else if (rows.length === 100) next.page = (next.page ?? 1) + 1
    else advanceTracked(next, steps)
    return {
      events,
      nextCheckpoint: next,
      hasMore: !statusWait,
      resourceStates: Object.values(next.resourceStates ?? {}),
    }
  }
}

function advanceTracked(next, steps) {
  next.page = 1
  const target = Object.values(next.tracked)[next.trackIndex ?? 0]
  next.trackStep = (next.trackStep ?? 0) + (target?.baseline ? 2 : 1)
  if (next.trackStep >= steps) {
    if (target) delete target.baseline
    next.trackIndex = (next.trackIndex ?? 0) + 1
    next.trackStep = 0
  }
}
