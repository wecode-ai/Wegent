import { randomUUID } from 'node:crypto'
import { guardedPage, privateGitLabPost } from './review-history.js'

const INTERVAL_MS = 60_000
const PAGE_SIZE = 100
const OVERLAP_MS = 60_000
const PHASES = ['issue_comment', 'review_comment', 'review', 'review_thread']
const GITLAB_PHASES = ['discussions', 'reviewers', 'approvals']

function* gitlabDiscussionRows(discussions, invalid, resume) {
  for (let i = resume?.discussion ?? 0; i < discussions.length; i++) {
    const discussion = discussions[i]
    if (typeof discussion.id !== 'string' || !Array.isArray(discussion.notes))
      throw invalid('Invalid GitLab discussion')
    const start = i === resume?.discussion ? resume.note : 0
    for (let j = start; j < discussion.notes.length; j++) {
      const note = discussion.notes[j]
      if (privateGitLabPost(note) || note.system) continue
      yield {
        kind: discussion.individual_note ? 'issue_comment' : 'review_comment',
        row: note,
        resume: { discussion: i, note: j + 1 },
      }
    }
    const resolvable = discussion.notes.filter(
      note => !privateGitLabPost(note) && !note.system && note.resolvable === true
    )
    if (resolvable.length) {
      if (resolvable.some(note => typeof note.resolved !== 'boolean'))
        throw invalid('Invalid GitLab discussion resolution')
      yield {
        kind: 'review_thread',
        row: {
          id: discussion.id,
          isResolved: resolvable.every(note => note.resolved),
          noteId: resolvable[0].id,
        },
        resume: { discussion: i + 1, note: 0 },
      }
    }
  }
}

function paginationError(message) {
  return Object.assign(new Error(message), { code: 'source_read_cursor_invalid' })
}

function secondPrecision(at) {
  return typeof at === 'string' && /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/i.test(at)
}

function atOrAfterActivation(at, activation) {
  const parsed = Date.parse(at)
  return (
    Number.isFinite(parsed) &&
    parsed >= (secondPrecision(at) ? Math.floor(activation / 1000) * 1000 : activation)
  )
}

function latestApprovalAt(approvers, activation) {
  return approvers.reduce((latest, entry) => {
    const at = entry.approved_at
    return atOrAfterActivation(at, activation) &&
      (latest === undefined || Date.parse(at) > Date.parse(latest))
      ? at
      : latest
  }, undefined)
}

function phasesFor(platform) {
  return platform === 'github' ? PHASES : GITLAB_PHASES
}

function initialPhases(feedback, platform, now) {
  // Preserve the last completed watermark and any in-progress page from older checkpoints.
  const names = phasesFor(platform)
  const phases = Object.fromEntries(
    names.map(name => [name, { since: feedback.since, nextAt: now }])
  )
  const active = phases[names[feedback.phase ?? 0]]
  if (active) {
    for (const key of ['until', 'page', 'cursor', 'boundary', 'discussionResume'])
      if (feedback[key] !== undefined) active[key] = feedback[key]
  }
  for (const key of ['since', 'phase', 'until', 'page', 'cursor', 'boundary', 'errorPhase'])
    delete feedback[key]
  return phases
}

export function scheduleReviewFeedback(next, platform, since, summary) {
  const now = Date.now()
  // A new activation after the last CR read has no trustworthy state baseline.
  const previous = next.reviewFeedback
  if (
    previous &&
    Date.parse(since) > Date.parse(previous.activationAfter) &&
    Date.parse(since) > (previous.lastReadAt ?? Date.parse(previous.activationAfter))
  ) {
    delete next.reviewFeedback
  }
  const feedback = (next.reviewFeedback ??= {
    generation: randomUUID(),
    seen: {},
    since,
    activationAfter: since,
  })
  feedback.phases ??= initialPhases(feedback, platform, now)
  if (Date.parse(since) > Date.parse(feedback.activationAfter)) {
    feedback.activationAfter = since
    for (const progress of Object.values(feedback.phases)) {
      if (Date.parse(progress.since) < Date.parse(since)) {
        progress.since = since
        for (const key of ['until', 'page', 'cursor', 'boundary', 'discussionResume'])
          delete progress[key]
        progress.nextAt = Math.min(progress.nextAt, now)
      }
    }
  }
  if (summary !== undefined && feedback.summary !== summary) {
    feedback.summary = summary
    for (const phase of Object.values(feedback.phases)) {
      if (!phase.errorCode) phase.nextAt = Math.min(phase.nextAt, now)
    }
  }
  updateReviewDeadline(feedback)
  return feedback
}

function updateReviewDeadline(feedback) {
  feedback.nextAt = Math.min(...Object.values(feedback.phases).map(phase => phase.nextAt))
}

export function isBindingError(error) {
  return [
    'connector_auth_required',
    'git_account_changed',
    'git_connection_invalid',
    'git_cli_missing',
    'connection_tool_denied',
    'git_repository_changed',
  ].includes(error?.code)
}

export function collectionErrorCode(error, fallback) {
  return typeof error.code === 'string'
    ? error.code
    : error.name === 'TimeoutError'
      ? 'request_timeout'
      : fallback
}

export function retryAt(error) {
  return (
    Date.now() +
    Math.max(
      INTERVAL_MS,
      Number.isSafeInteger(error.retryAfterMs) ? Math.min(error.retryAfterMs, 3_600_000) : 0
    )
  )
}

export function collectionSignal() {
  // The event bus has a 15s budget. Commit the failed phase before that deadline.
  return AbortSignal.timeout(10_000)
}

export async function pollReviewFeedback(ctx, platform, source, next, target, helpers) {
  const feedback = next.reviewFeedback
  const names = phasesFor(platform)
  const start = names.indexOf(feedback.lastPhase) + 1
  const phase = [...names.slice(start), ...names.slice(0, start)].reduce((earliest, name) =>
    feedback.phases[name].nextAt < feedback.phases[earliest].nextAt ? name : earliest
  )
  feedback.lastPhase = phase
  const previous = feedback.phases[phase]
  const working = structuredClone(previous)
  let events = []
  try {
    events = await collectReviewFeedback(
      ctx,
      platform,
      source,
      next,
      target,
      helpers,
      phase,
      working
    )
    delete working.errorCode
    feedback.phases[phase] = working
    feedback.lastReadAt = Date.now()
  } catch (error) {
    ctx.signal?.throwIfAborted()
    if (isBindingError(error)) throw error
    previous.errorCode = collectionErrorCode(error, 'git_review_feedback_unavailable')
    previous.nextAt = retryAt(error)
    if (error.code === 'source_read_cursor_invalid') {
      delete previous.page
      delete previous.cursor
      delete previous.boundary
      delete previous.discussionResume
    }
  }
  updateReviewDeadline(feedback)
  const status = next.resourceStates[target.url]
  const error = Object.values(feedback.phases).find(phase => phase.errorCode)
  if (error) status.reviewFeedbackErrorCode = error.errorCode
  else delete status.reviewFeedbackErrorCode
  return events
}

async function collectReviewFeedback(
  ctx,
  platform,
  source,
  next,
  target,
  helpers,
  phase,
  progress
) {
  const feedback = next.reviewFeedback
  const { parseProfile, invalid, fingerprint, canonicalCommentId, objectVersion } = helpers
  const now = Date.now()
  progress.until ??= new Date(now).toISOString()
  const github = platform === 'github'
  const page = progress.page ?? 1
  const common = {
    ...parseProfile(source.profile),
    profile: source.profile,
    repository: target.repository,
    repositoryId: source.id,
    entityKind: 'change_request',
    number: target.number,
  }
  const since = new Date(Date.parse(progress.since) - OVERLAP_MS).toISOString()
  const route = {
    issue_comment: `issues/${target.number}/comments?since=${since}`,
    review_comment: `pulls/${target.number}/comments?since=${since}`,
    review: `pulls/${target.number}/reviews?per_page=${PAGE_SIZE}`,
    discussions: `merge_requests/${target.number}/discussions?per_page=${PAGE_SIZE}`,
    reviewers: `merge_requests/${target.number}/reviewers`,
    approvals: `merge_requests/${target.number}/approvals`,
  }[phase]
  const signal = collectionSignal()
  const read = async pageNumber =>
    ctx.git.read(
      {
        ...common,
        ...(phase === 'review_thread'
          ? { operation: 'change_request_review_threads', cursor: progress.cursor }
          : {
              operation: 'api',
              path: ['approvals', 'reviewers'].includes(phase)
                ? route
                : `${route}${['review', 'discussions'].includes(phase) ? '' : `&per_page=${PAGE_SIZE}`}&page=${pageNumber}`,
              ...(['issue_comment', 'review_comment', 'discussions'].includes(phase)
                ? { reviewFeedbackComment: true }
                : {}),
            }),
      },
      { signal }
    )
  const result = await read(page)
  if (result.profile !== source.profile) throw invalid('The selected Git account changed')
  const threadPage = phase === 'review_thread'
  const approvalsPage = phase === 'approvals'
  const reviewersPage = phase === 'reviewers'
  if (threadPage && result.data?.url !== target.url)
    throw invalid('Review threads belong to another pull request')
  const rows = threadPage
    ? result.data?.reviewThreads?.nodes
    : approvalsPage
      ? [result.data]
      : result.data
  if (!Array.isArray(rows) || (!reviewersPage && rows.length > PAGE_SIZE))
    throw invalid('Invalid review feedback page')
  if (
    !threadPage &&
    !approvalsPage &&
    !reviewersPage &&
    (rows.length === PAGE_SIZE || progress.boundary)
  ) {
    const { boundary } = await guardedPage(
      async requested => {
        const response = requested === page ? result : await read(requested)
        if (
          response.profile !== source.profile ||
          !Array.isArray(response.data) ||
          response.data.length > PAGE_SIZE
        )
          throw invalid('Invalid review feedback page')
        return response.data
      },
      page,
      progress.boundary
    )
    progress.boundary = boundary
  }
  const events = []
  const echoIds = new Set(result.echoEventIds ?? [])
  const seen = new Map()
  const finishPage = () => {
    for (const [key, value] of seen) feedback.seen[key] = value
    return events
  }
  // Validate the discussion page once per response before jumping to its saved position.
  const discussionDigest = progress.discussionResume ? fingerprint(rows) : undefined
  if (progress.discussionResume && progress.discussionResume.digest !== discussionDigest)
    throw paginationError('GitLab discussion page changed; restart the read')
  const candidates =
    phase === 'discussions'
      ? gitlabDiscussionRows(rows, invalid, progress.discussionResume)
      : rows.map(row => ({
          kind: phase,
          row: approvalsPage
            ? { ...row, id: target.number }
            : reviewersPage
              ? { ...row, id: row?.user?.id }
              : row,
        }))
  for (const { kind, row, resume } of candidates) {
    const threads = kind === 'review_thread'
    const approvals = kind === 'approvals'
    const reviewer = kind === 'reviewers'
    if (
      !['string', 'number'].includes(typeof row.id) ||
      (threads && typeof row.isResolved !== 'boolean') ||
      (reviewer && typeof row.state !== 'string')
    )
      throw invalid('Review feedback has no verifiable identity or state')
    const comment = kind === 'issue_comment' || kind === 'review_comment'
    if (comment && Date.parse(row.updated_at ?? row.created_at) < Date.parse(since)) continue
    const key = `${kind}:${row.id}`
    const previous = seen.get(key) ?? feedback.seen[key]
    if (approvals && !Array.isArray(row.approved_by)) throw invalid('Invalid GitLab approval state')
    const approvalTimes = approvals
      ? row.approved_by
          .map(entry => {
            const time = Date.parse(entry.approved_at)
            return [entry.user?.id, Number.isFinite(time) ? time : null]
          })
          .sort(
            (left, right) =>
              String(left[0]).localeCompare(String(right[0])) || (left[1] ?? 0) - (right[1] ?? 0)
          )
      : undefined
    const digest = fingerprint(
      reviewer
        ? row.state
        : approvals
          ? [row.approved, row.approvals_left, approvalTimes]
          : threads
            ? row.isResolved
            : comment
              ? [row.body, row.updated_at]
              : [row.state, row.body, row.submitted_at]
    )
    if (previous?.digest === digest) continue
    // Older checkpoints recorded only approver IDs. The approval phase's
    // completed watermark cannot be advanced by a later discussion/reviewer read.
    // Preserve an approval that occurred after that phase, otherwise baseline silently.
    if (
      approvals &&
      previous?.digest ===
        fingerprint([
          row.approved,
          row.approvals_left,
          row.approved_by.map(entry => entry.user?.id).sort(),
        ]) &&
      !approvalTimes.some(([, at]) => at !== null && at > Date.parse(progress.since))
    ) {
      seen.set(key, { ...previous, digest })
      continue
    }
    const transitions = (previous?.transitions ?? 0) + 1
    seen.set(key, {
      digest,
      transitions,
      ...(comment ? { updatedAt: row.updated_at ?? row.created_at } : {}),
    })
    const activation = Date.parse(feedback.activationAfter ?? source.enabledAfter)
    // Approvals with a native timestamp inside the activation window are new,
    // even when their first read establishes the state baseline.
    const initialApprovalAt =
      approvals && !previous && !progress.baselineComplete
        ? latestApprovalAt(row.approved_by, activation)
        : undefined
    const at =
      initialApprovalAt ??
      (threads || approvals || reviewer || (kind === 'review' && previous)
        ? new Date(now).toISOString()
        : (row.updated_at ?? row.submitted_at ?? row.created_at))
    const stateOnly = threads || approvals || reviewer
    if (stateOnly && !previous && !progress.baselineComplete && !initialApprovalAt) continue
    if (
      stateOnly &&
      !previous &&
      (threads
        ? row.isResolved
        : reviewer
          ? row.state === 'unreviewed'
          : !row.approved_by.length && row.approved !== true)
    )
      continue
    if (!stateOnly && !atOrAfterActivation(at, activation)) continue
    if (kind === 'review' && row.state === 'PENDING') continue
    const canonical = comment
      ? canonicalCommentId(platform, source, target.repository, row)
      : undefined
    if (canonical && echoIds.has(canonical)) continue
    const version =
      threads || approvals || reviewer
        ? objectVersion(
            platform,
            source,
            target.repository,
            kind,
            initialApprovalAt
              ? [digest, Date.parse(initialApprovalAt)]
              : [feedback.generation, transitions, digest],
            reviewer ? `${target.number}:${row.id}` : row.id
          )
        : objectVersion(
            platform,
            source,
            target.repository,
            comment ? 'comment' : kind,
            row,
            row.id
          )
    events.push({
      id: canonical ?? `${version.objectId}:${version.version}`,
      ...version,
      eventType: 'git.event',
      at,
      topicId: target.url,
      senderId: String(row.user?.id ?? row.author?.id ?? ''),
      text: `${target.url}: ${kind} ${threads ? (row.isResolved ? 'resolved' : previous ? 'reopened' : 'unresolved') : 'updated'}`,
      external: {
        platform,
        ...parseProfile(source.profile),
        eventType: 'tracked.review_feedback',
        ...(secondPrecision(at) ? { timestampPrecision: 'second' } : {}),
        entityKind: 'change_request',
        entityId: target.number,
        repositoryPath: target.repository,
        url: target.url,
        headSha: row.commit_id ?? row.position?.head_sha ?? target.sha,
        objectKind: kind,
        objectUrl:
          row.html_url ??
          (github
            ? row.comments?.nodes?.[0]?.url
            : threads
              ? `${target.url}#note_${row.noteId}`
              : comment
                ? `${target.url}#note_${row.id}`
                : undefined),
        payload: row,
      },
    })
    // GitLab discussions can contain more than one bounded event batch.
    if (!github && events.length >= PAGE_SIZE) {
      if (resume)
        progress.discussionResume = { ...resume, digest: discussionDigest ?? fingerprint(rows) }
      progress.nextAt = Date.now()
      return finishPage()
    }
  }
  delete progress.discussionResume
  const hasMore = threadPage
    ? result.data.reviewThreads.pageInfo?.hasNextPage
    : !approvalsPage && !reviewersPage && rows.length === PAGE_SIZE
  if (hasMore) {
    if (threadPage) {
      const cursor = result.data.reviewThreads.pageInfo.endCursor
      if (typeof cursor !== 'string' || !cursor || cursor === progress.cursor)
        throw paginationError('Invalid review thread cursor')
      progress.cursor = cursor
    } else progress.page = page + 1
  } else {
    progress.since = progress.until
    progress.baselineComplete = true
    delete progress.until
    delete progress.page
    delete progress.cursor
    delete progress.boundary
  }
  progress.nextAt = Date.now() + (hasMore ? 0 : INTERVAL_MS)
  finishPage()
  if (!hasMore && ['issue_comment', 'review_comment', 'discussions'].includes(phase)) {
    const cutoff = Date.parse(progress.since) - OVERLAP_MS
    for (const [key, value] of Object.entries(feedback.seen)) {
      if (
        (phase === 'discussions' || key.startsWith(phase + ':')) &&
        value.updatedAt &&
        Date.parse(value.updatedAt) < cutoff
      )
        delete feedback.seen[key]
    }
  }
  return events
}
