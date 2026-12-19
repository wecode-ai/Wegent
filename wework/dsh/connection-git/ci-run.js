import { collectionErrorCode, collectionSignal, retryAt } from './review-feedback.js'

export const GITLAB_TERMINAL_PIPELINE_STATUSES = [
  'success',
  'failed',
  'canceled',
  'skipped',
  'manual',
]

export async function readCiRun(ctx, target, { parseProfile, invalid }) {
  const { instance } = parseProfile(target.profile)
  const github = target.platform === 'github'
  const response = await ctx.git.read({
    ...parseProfile(target.profile),
    profile: target.profile,
    repository: target.repository,
    operation: 'api',
    path: github ? `actions/runs/${target.number}` : `pipelines/${target.number}`,
  })
  const data = response.data
  const url = `${instance}/${target.repository}/${github ? 'actions/runs' : '-/pipelines'}/${target.number}`
  if (
    data?.id !== target.number ||
    (github ? data.html_url : data.web_url) !== url ||
    (github
      ? data.repository?.full_name !== target.repository ||
        String(data.repository?.id) !== String(target.repositoryId)
      : String(data.project_id) !== String(target.repositoryId)) ||
    !/^[a-fA-F0-9]{40}$/.test((github ? data.head_sha : data.sha) ?? '') ||
    (github && (!Number.isSafeInteger(data.run_attempt) || data.run_attempt < 1)) ||
    typeof data.status !== 'string' ||
    response.profile !== target.profile
  )
    throw invalid('Observed workflow run identity or account changed')
  return response
}

export async function collectCiRun(ctx, source, next, target, helpers, resumedPrRead) {
  const platform = target.platform
  const github = platform === 'github'
  const kind = github ? 'workflow_run' : 'pipeline'
  next.resourceStates ??= {}
  const previous = next.resourceStates[target.url]
  if (
    github &&
    !resumedPrRead &&
    next.trackStep === 1 &&
    previous?.data &&
    previous.data.status !== 'completed'
  ) {
    const conflict = await collectWorkflowPrConflict(
      ctx,
      source,
      next,
      target,
      previous.data,
      helpers
    )
    return advance(next, conflict ? [conflict] : [])
  }
  let data
  try {
    data = (
      await readCiRun(ctx, { ...target, repositoryId: source.id, profile: source.profile }, helpers)
    ).data
  } catch (error) {
    if (!['git_not_found', 'git_permission_denied'].includes(error?.code)) throw error
    next.resourceStates[target.url] = {
      ...previous,
      kind,
      provider: platform,
      topicId: target.url,
      observedAt: previous?.observedAt ?? new Date().toISOString(),
      data: previous?.data ?? {},
      errorCode: error.code,
    }
    return advance(next)
  }
  const observedAt = new Date().toISOString()
  next.resourceStates[target.url] = {
    kind,
    provider: platform,
    topicId: target.url,
    observedAt,
    data,
  }
  const version = helpers.fingerprint(helpers.stableValue(data))
  const key = `tracked:${target.url}:${kind}`
  const old = next.seen[key]
  next.seen[key] = { digest: version, at: observedAt }
  // Emit a terminal first observation too: completion can race subscription initialization.
  const changed = old
    ? old.digest !== version
    : github
      ? data.status === 'completed'
      : GITLAB_TERMINAL_PIPELINE_STATUSES.includes(data.status)
  const objectId = helpers.fingerprint([source.profile, source.id, target.url])
  const events = changed
    ? [
        {
          id: `${objectId}:${version}`,
          objectId,
          version,
          eventType: 'git.event',
          at: observedAt,
          topicId: target.url,
          text: `${target.url}: ${kind} ${data.status} (${data.conclusion ?? 'pending'})`,
          external: {
            platform,
            eventType: `tracked.${kind}`,
            entityKind: kind,
            entityId: target.number,
            repositoryPath: target.repository,
            url: target.url,
            headSha: data.head_sha ?? data.sha,
            payload: data,
          },
        },
      ]
    : []
  if (github && data.status !== 'completed' && previous?.relatedChangeRequestRetryAt > Date.now()) {
    next.resourceStates[target.url].relatedChangeRequestRetryAt =
      previous.relatedChangeRequestRetryAt
    next.resourceStates[target.url].relatedChangeRequestErrorCode =
      previous.relatedChangeRequestErrorCode
    return advance(next, events)
  }
  if (
    github &&
    !resumedPrRead &&
    data.status !== 'completed' &&
    linkedWorkflowPr(data, source.id)
  ) {
    // Publish the run snapshot before starting the optional PR read.
    next.trackStep = 1
    return page(next, events)
  }
  return advance(next, events)
}

function linkedWorkflowPr(run, repositoryId) {
  const candidates = (Array.isArray(run.pull_requests) ? run.pull_requests : []).filter(
    pr =>
      Number.isSafeInteger(pr?.number) &&
      pr.number > 0 &&
      String(pr.base?.repo?.id) === String(repositoryId) &&
      pr.head?.sha === run.head_sha
  )
  return candidates.length === 1 ? candidates[0] : undefined
}

async function collectWorkflowPrConflict(ctx, source, next, target, run, helpers) {
  const linked = linkedWorkflowPr(run, source.id)
  if (!linked) return
  const { number } = linked
  const profile = helpers.parseProfile(source.profile)
  const url = `${profile.instance}/${target.repository}/pull/${number}`
  let response
  try {
    response = await ctx.git.read(
      {
        ...profile,
        profile: source.profile,
        repository: target.repository,
        entityKind: 'change_request',
        number,
        operation: 'change_request_status',
      },
      { signal: collectionSignal() }
    )
  } catch (error) {
    ctx.signal?.throwIfAborted()
    next.resourceStates[target.url].relatedChangeRequestErrorCode = collectionErrorCode(
      error,
      'git_status_unavailable'
    )
    if (error.code === 'git_rate_limited')
      next.resourceStates[target.url].relatedChangeRequestRetryAt = retryAt(error)
    return
  }
  const pr = response.data
  if (response.profile !== source.profile || pr?.number !== number || pr.url !== url) {
    next.resourceStates[target.url].relatedChangeRequestErrorCode = 'git_connection_invalid'
    return
  }
  if (
    pr.headRefOid !== run.head_sha ||
    pr.state !== 'OPEN' ||
    (pr.mergeable !== 'CONFLICTING' && pr.mergeStateStatus !== 'DIRTY')
  )
    return

  const key = `tracked:${target.url}:pr-conflict`
  const version = helpers.fingerprint([number, run.head_sha, run.run_attempt])
  if (next.seen[key]?.digest === version) return
  const at = next.resourceStates[target.url].observedAt
  next.seen[key] = { digest: version, at }
  const objectId = helpers.fingerprint([source.profile, source.id, target.url, number])
  return {
    id: `${objectId}:${version}`,
    objectId,
    version,
    eventType: 'git.event',
    at,
    topicId: target.url,
    text: `${url}: merge conflict while workflow ${target.url} is running`,
    external: {
      platform: 'github',
      eventType: 'tracked.workflow_run_pr_conflict',
      entityKind: 'change_request',
      entityId: number,
      repositoryPath: target.repository,
      url,
      headSha: run.head_sha,
      payload: { id: run.id, head_sha: run.head_sha, run_attempt: run.run_attempt },
    },
  }
}

function advance(next, events = []) {
  const target = Object.values(next.tracked)[next.trackIndex ?? 0]
  if (target) delete target.baseline
  next.trackIndex = (next.trackIndex ?? 0) + 1
  next.trackStep = 0
  next.page = 1
  return page(next, events)
}

function page(next, events) {
  return {
    events,
    nextCheckpoint: next,
    hasMore: true,
    resourceStates: Object.values(next.resourceStates),
  }
}
