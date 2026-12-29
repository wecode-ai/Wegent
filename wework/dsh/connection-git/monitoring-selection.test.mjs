import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ConnectionRegistry } from '../plugin-runtime/connections.js'
import { collectObservation } from '../plugin-runtime/connection-observations.js'
import { createConnectionRuntime } from '../plugin-runtime/connection-runtime.js'
import { runCloudObservation } from '../plugin-runtime/cloud-observations.js'
import { createProvider, normalizeWebhook } from './provider.js'
import { bindGitProvider } from './runtime-bridge.js'

const HEAD = 'a'.repeat(40)
const OLD = new Date(Date.now() - 2 * 3600000).toISOString()
const NEW = new Date(Date.now() - 1000).toISOString()
function fixture(platform) {
  const profile = JSON.stringify([`https://${platform}.com`, '7'])
  const calls = []
  const state = {
    repoId: 42,
    repository: 'org/repo',
    mismatch: false,
    issueIsPr: false,
    closed: false,
    changed: false,
    queueState: 'QUEUED',
    pipelineSha: HEAD,
    inaccessible: false,
  }
  const ctx = {
    git: {
      read: async input => {
        calls.push(input)
        if (input.operation === 'identity')
          return { profile, login: 'alice', instance: `https://${platform}.com` }
        assert.equal(input.profile, profile)
        assert.equal(
          input.repository,
          input.operation === 'repository' ? 'org/repo' : state.repository
        )
        if (input.operation === 'change_request_status' && state.statusError)
          throw state.statusError
        let data
        if (input.operation === 'repository')
          data = {
            id: state.repoId,
            full_name: state.repository,
            path_with_namespace: state.repository,
          }
        else if (
          input.operation === 'object' ||
          (platform === 'gitlab' && input.operation === 'change_request_status')
        ) {
          if (state.inaccessible)
            throw Object.assign(new Error('Permission changed'), { code: 'git_permission_denied' })
          data = {
            id: input.number,
            number: state.mismatch ? 999 : input.number,
            iid: state.mismatch ? 999 : input.number,
            ...(state.issueIsPr && input.entityKind === 'issue' ? { pull_request: {} } : {}),
            state: state.closed ? 'closed' : platform === 'gitlab' ? 'opened' : 'open',
            updated_at: state.changed ? NEW : OLD,
            head: { sha: HEAD },
            sha: HEAD,
            head_pipeline: { sha: state.pipelineSha, status: state.changed ? 'failed' : 'success' },
            web_url: `https://${platform}.com/org/repo/${platform === 'github' ? 'pull' : '-/merge_requests'}/${input.number}`,
            ...(platform === 'gitlab' ? state.nativeStatus : {}),
          }
        } else if (input.operation === 'change_request_status')
          data = {
            number: input.number,
            url: `https://github.com/org/repo/pull/${input.number}`,
            title: 'Observed PR',
            state: state.closed ? 'CLOSED' : 'OPEN',
            headRefOid: HEAD,
            statusCheckRollup: { state: state.changed ? 'FAILURE' : 'SUCCESS' },
            mergeQueueEntry: state.closed ? null : { state: state.queueState },
            ...state.nativeStatus,
          }
        else if (input.operation === 'checks') {
          if (state.checkError) throw state.checkError
          const check = {
            id: 7,
            head_sha: HEAD,
            sha: HEAD,
            status: platform === 'github' ? 'completed' : state.changed ? 'failed' : 'success',
            conclusion: state.changed ? 'failure' : 'success',
            completed_at: state.changed ? NEW : OLD,
          }
          data = platform === 'github' ? { check_runs: [check] } : [check]
        } else if (input.operation === 'comments')
          data = state.changed ? [{ id: 8, body: 'New follow-up', updated_at: NEW }] : []
        else if (input.operation === 'api') {
          if (state.feedbackError) throw state.feedbackError
          if (input.path.startsWith('issues/') && state.issueCommentError)
            throw state.issueCommentError
          if (platform === 'gitlab' && input.path.endsWith('/approvals') && state.approvalError)
            throw state.approvalError
          data =
            platform === 'gitlab' && input.path.includes('/discussions')
              ? (state.discussions ?? [])
              : platform === 'gitlab' && input.path.endsWith('/reviewers')
                ? (state.reviewers ?? [])
                : platform === 'gitlab' && input.path.endsWith('/approvals')
                  ? (state.approvals ?? { approved_by: [] })
                  : input.path.startsWith('issues/')
                    ? (state.issueComments ?? [])
                    : input.path.includes('/comments')
                      ? (state.reviewComments ?? [])
                      : (state.reviews ?? [])
        } else if (input.operation === 'change_request_review_threads') {
          data = {
            url: `https://github.com/org/repo/pull/${input.number}`,
            reviewThreads: {
              nodes: state.threads ?? [],
              pageInfo: state.threadPageInfo ?? { hasNextPage: false },
            },
          }
        } else assert.fail('Unexpected operation: ' + input.operation)
        return {
          data,
          profile,
          ...(state.echoEventIds ? { echoEventIds: state.echoEventIds } : {}),
        }
      },
    },
  }
  const discover = async objects =>
    (
      await createProvider(platform).listResources(ctx, {
        kind: 'repository',
        query: JSON.stringify({
          instance: `https://${platform}.com`,
          repository: 'org/repo',
          monitoredObjects: objects,
        }),
      })
    ).items[0]
  const step = (source, checkpoint) =>
    createProvider(platform).collect(ctx, {
      source,
      checkpoint: JSON.parse(JSON.stringify(checkpoint)),
    })
  return { ctx, calls, state, discover, step }
}
const pr = number => ({ entityKind: 'change_request', number })
const issue = number => ({ entityKind: 'issue', number })
async function drain(f, source, checkpoint) {
  const events = []
  for (let i = 0; i < 50; i++) {
    const result = await f.step(source, checkpoint)
    checkpoint = result.nextCheckpoint
    events.push(...result.events)
    if (!result.hasMore) return { events, checkpoint }
  }
  assert.fail('Selected collection did not finish a bounded cycle')
}

test('GitHub shares complete status and emits merge queue changes even when REST details do not change', async () => {
  const f = fixture('github')
  const source = {
    ...(await f.discover([pr(1)])),
    enabledAfter: new Date(Date.now() - 3600000).toISOString(),
  }
  const baseline = await drain(f, source, {})
  assert.deepEqual(baseline.events, [])
  assert.equal(
    baseline.checkpoint.resourceStates['https://github.com/org/repo/pull/1'].data.mergeQueueEntry
      .state,
    'QUEUED'
  )
  f.state.queueState = 'AWAITING_CHECKS'
  const changed = await drain(f, source, { ...baseline.checkpoint, nextCheckAt: 0 })
  assert.equal(changed.events.length, 1)
  assert.equal(changed.events[0].external.objectKind, 'change_request_state')
  assert.equal(changed.events[0].external.payload.mergeQueueEntry.state, 'AWAITING_CHECKS')
  assert.deepEqual((await drain(f, source, { ...changed.checkpoint, nextCheckAt: 0 })).events, [])
})

test('GitLab keeps a stale pipeline separate from the current merge request head', async () => {
  const f = fixture('gitlab')
  f.state.pipelineSha = 'b'.repeat(40)
  const source = {
    ...(await f.discover([pr(1)])),
    enabledAfter: new Date(Date.now() - 3600000).toISOString(),
  }
  const baseline = await drain(f, source, {})
  const url = 'https://gitlab.com/org/repo/-/merge_requests/1'
  assert.equal(baseline.checkpoint.resourceStates[url].data.head_pipeline, undefined)
  assert.equal(baseline.checkpoint.resourceStates[url].data.observedPipeline.sha, 'b'.repeat(40))
  f.state.changed = true
  const oldFailure = await drain(f, source, { ...baseline.checkpoint, nextCheckAt: 0 })
  assert.equal(oldFailure.checkpoint.resourceStates[url].data.head_pipeline, undefined)
  assert.ok(
    oldFailure.events
      .filter(event => event.external.objectKind === 'change_request_state')
      .every(event => event.external.payload.conclusion === '')
  )
  f.state.pipelineSha = HEAD
  const currentFailure = await drain(f, source, { ...oldFailure.checkpoint, nextCheckAt: 0 })
  assert.equal(currentFailure.checkpoint.resourceStates[url].data.head_pipeline.status, 'failed')
  assert.ok(
    currentFailure.events.some(
      event =>
        event.external.objectKind === 'change_request_state' &&
        event.external.payload.conclusion === 'failed'
    )
  )
})

test('permission loss keeps the last resource snapshot explicitly unavailable instead of healthy', async () => {
  const f = fixture('github')
  const source = {
    ...(await f.discover([pr(1)])),
    enabledAfter: new Date(Date.now() - 3600000).toISOString(),
  }
  const baseline = await drain(f, source, {})
  f.state.inaccessible = true
  const lost = await f.step(source, { ...baseline.checkpoint, nextCheckAt: 0 })
  assert.equal(lost.resourceStates[0].errorCode, 'git_permission_denied')
  assert.deepEqual(
    lost.resourceStates[0].data,
    baseline.checkpoint.resourceStates[lost.resourceStates[0].topicId].data
  )
})

for (const platform of ['github', 'gitlab']) {
  test(
    platform +
      ' discovers canonical monitoring metadata after exact repository/object verification',
    async () => {
      const f = fixture(platform)
      const source = await f.discover([issue(2), pr(1), issue(2)])
      assert.deepEqual(source.monitoredObjects, [pr(1), issue(2)])
      assert.match(source.collectionKey, /^git-monitor:v1:[a-f0-9]{64}$/)
      assert.ok(source.configurationSummary.includes(platform === 'github' ? '#1' : '!1'))
      assert.ok(source.configurationSummary.includes('#2'))
      assert.deepEqual(
        f.calls.map(c => c.operation),
        ['identity', 'repository', 'object', 'object']
      )
      const reordered = await f.discover([pr(1), issue(2)])
      assert.equal(reordered.collectionKey, source.collectionKey)
      assert.equal(reordered.configurationSummary, source.configurationSummary)
      f.state.repository = 'Org/Repo'
      if (platform === 'github') {
        const canonical = await f.discover([pr(1)])
        assert.equal(canonical.name, 'Org/Repo')
        assert.equal(f.calls.at(-1).repository, 'Org/Repo')
      } else {
        await assert.rejects(f.discover([pr(1)]), /Repository discovery identity changed/)
      }
      f.state.repository = 'foreign/repo'
      await assert.rejects(f.discover([pr(1)]), /Repository discovery identity changed/)
      f.state.repository = 'org/repo'
      f.state.mismatch = true
      await assert.rejects(f.discover([pr(1)]), /Selected object does not match/)
      if (platform === 'github') {
        f.state.mismatch = false
        f.state.issueIsPr = true
        await assert.rejects(f.discover([issue(1)]), /object kind/)
      }
    }
  )

  test(
    platform +
      ' validates opaque metadata, keeps read authority unchanged and clears an old selection checkpoint',
    async () => {
      const f = fixture(platform)
      const source = {
        ...(await f.discover([pr(1)])),
        enabledAfter: new Date(Date.now() - 3600000).toISOString(),
      }
      const provider = createProvider(platform)
      for (const patch of [
        { collectionKey: 'forged' },
        { configurationSummary: 'Monitor all objects' },
        { monitoredObjects: [pr(2)] },
      ])
        await assert.rejects(provider.validate(f.ctx, { ...source, ...patch }), /not canonical/)
      for (const objects of [[], [pr(0)], [pr(1.5)], [{ entityKind: 'all', number: 1 }]])
        await assert.rejects(f.discover(objects), /Select/)
      await provider.validate(f.ctx, {
        ...source,
        monitoredObjects: [{ number: 1, entityKind: 'change_request' }],
      })
      const beforeForeign = f.calls.length
      await assert.rejects(
        f.step(source, {
          selectionSignature: source.collectionKey,
          tracked: {
            foreign: {
              ...pr(1),
              repository: 'foreign/repo',
              url: 'https://github.com/foreign/repo/pull/1',
            },
          },
        }),
        /unselected object/
      )
      assert.equal(f.calls.length, beforeForeign)
      const read = await provider.readSource(f.ctx, {
        source,
        query: { entityKind: 'change_request', number: 99, view: 'details' },
      })
      assert.equal(read.items[0].data.number, 99)
      const result = await f.step(source, {
        selectionSignature: 'old',
        tracked: { foreign: { repository: 'org/repo', ...pr(99) } },
        seen: {},
      })
      assert.equal(result.nextCheckpoint.selectionSignature, source.collectionKey)
      assert.deepEqual(
        Object.values(result.nextCheckpoint.tracked).map(t => t.number),
        [1]
      )
      const before = f.calls.length
      f.state.repoId = 43
      await assert.rejects(
        f.step(source, { selectionSignature: 'old' }),
        /Repository identity changed/
      )
      assert.equal(f.calls.length, before + 1)
    }
  )

  test(
    platform +
      ' compares only selected objects and retains a closed object through reopen and new versions',
    async () => {
      const f = fixture(platform)
      const source = {
        ...(await f.discover([pr(1), issue(2)])),
        enabledAfter: new Date(Date.now() - 3600000).toISOString(),
      }
      f.calls.length = 0
      f.state.closed = true
      const first = await drain(f, source, {})
      assert.deepEqual(first.events, [])
      assert.equal(Object.keys(first.checkpoint.tracked).length, 2)
      assert.ok(Object.values(first.checkpoint.tracked).every(t => !t.baseline && t.finished))
      assert.ok(f.calls.every(c => c.operation === 'repository' || [1, 2].includes(c.number)))
      assert.ok(
        !f.calls.some(c => c.operation === 'repository_events' || c.path?.includes('?state='))
      )
      f.state.closed = false
      f.state.changed = true
      const reopened = await drain(f, source, { ...first.checkpoint, nextCheckAt: 0 })
      assert.ok(reopened.events.some(e => e.external.eventType === 'tracked.checks'))
      assert.ok(reopened.events.some(e => e.external.eventType === 'tracked.comments'))
      assert.ok(Object.values(reopened.checkpoint.tracked).every(t => !t.finished && !t.baseline))
      const duplicate = await drain(f, source, { ...reopened.checkpoint, nextCheckAt: 0 })
      assert.deepEqual(duplicate.events, [])
      const changedSource = { ...source, ...(await f.discover([issue(2)])) }
      const narrowed = await f.step(changedSource, reopened.checkpoint)
      assert.deepEqual(
        Object.values(narrowed.nextCheckpoint.tracked).map(t => t.number),
        [2]
      )
    }
  )
}

test('GitHub aggregate merge status remains distinct from each successful check', async () => {
  const f = fixture('github')
  f.state.nativeStatus = {
    isDraft: false,
    mergeable: 'CONFLICTING',
    mergeStateStatus: 'DIRTY',
    statusCheckRollup: { state: 'PENDING' },
  }
  const source = {
    ...(await f.discover([pr(1)])),
    enabledAfter: new Date(Date.now() - 3600000).toISOString(),
  }
  const url = 'https://github.com/org/repo/pull/1'
  const baseline = await drain(f, source, {})
  assert.deepEqual(baseline.events, [])
  let checkpoint = baseline.checkpoint
  for (const stage of [
    { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', checks: 'SUCCESS' },
    { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', checks: 'SUCCESS' },
    { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', checks: 'SUCCESS' },
  ]) {
    f.state.nativeStatus = {
      isDraft: false,
      mergeable: stage.mergeable,
      mergeStateStatus: stage.mergeStateStatus,
      statusCheckRollup: { state: stage.checks },
    }
    const result = await drain(f, source, { ...checkpoint, nextCheckAt: 0 })
    checkpoint = result.checkpoint
    const aggregate = result.events.filter(event => event.external.eventType === 'tracked.status')
    assert.equal(aggregate.length, 1)
    assert.equal(aggregate[0].topicId, url)
    assert.equal(aggregate[0].external.headSha, HEAD)
    assert.deepEqual(aggregate[0].external.payload, {
      ...checkpoint.resourceStates[url].data,
      conclusion: 'success',
    })
    assert.equal(aggregate[0].external.payload.mergeStateStatus, stage.mergeStateStatus)
  }
  assert.deepEqual((await drain(f, source, { ...checkpoint, nextCheckAt: 0 })).events, [])
})

test('PR waits observe a failure already present at activation and on later polls', async t => {
  const f = fixture('github')
  f.state.nativeStatus = { statusCheckRollup: { state: 'FAILURE' } }
  const providerId = '@wegent/dsh-connection-git/github'
  const registry = new ConnectionRegistry({
    inventory: async () => [],
    satisfies: () => true,
    context: identity => identity,
  })
  t.after(
    await registry.register({ effect() {} }, new URL('./package.json', import.meta.url), {
      github: bindGitProvider(providerId, createProvider('github'), (method, input) => {
        assert.equal(method, 'runtime.connections.git.read')
        return f.ctx.git.read(input)
      }),
      gitlab: createProvider('gitlab'),
    })
  )
  const source = {
    ...(await f.discover([pr(1)])),
    providerId,
    enabledAfter: new Date().toISOString(),
  }
  const collect = (source, checkpoint) =>
    collectObservation(registry, source.providerId, { source, checkpoint })
  const waitSource = { ...source, observeCurrentStatus: true }
  f.calls.length = 0
  const first = await collect(waitSource, {})
  assert.deepEqual(
    f.calls.map(call => call.operation),
    ['change_request_status']
  )
  assert.equal(f.calls[0].repositoryId, source.id)
  const firstStatus = first.events.find(event => event.external.eventType === 'tracked.status')
  assert.equal(firstStatus?.external.payload.statusCheckRollup.state, 'FAILURE')
  assert.equal(firstStatus.external.payload.headRefOid, HEAD)
  assert.ok(Date.parse(firstStatus.at) >= Date.parse(source.enabledAfter))

  const second = await collect(waitSource, { ...first.nextCheckpoint, nextCheckAt: 0 })
  const secondStatus = second.events.find(event => event.external.eventType === 'tracked.status')
  assert.equal(secondStatus?.external.payload.statusCheckRollup.state, 'FAILURE')
  assert.equal(secondStatus.objectId, firstStatus.objectId)
  assert.notEqual(secondStatus.version, firstStatus.version)

  const historical = await collect(source, {})
  assert.equal(
    historical.events.some(event => event.external.eventType === 'tracked.status'),
    false
  )
})

test('merge waits compare complete failures across pages and review summary outages', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('github')
  const providerId = '@wegent/dsh-connection-git/github'
  const source = { ...(await f.discover([pr(1)])), providerId, observeCurrentStatus: true }
  const provider = bindGitProvider(providerId, createProvider('github'), (_method, input) =>
    f.ctx.git.read(input)
  )
  const context = { providerId, signal: new AbortController().signal }
  let checkpoint = {}
  const read = async (nodes, more = false, extra = {}) => {
    f.state.nativeStatus = {
      statusCheckRollup: {
        id: 'rollup',
        state: 'FAILURE',
        contexts: {
          nodes,
          totalCount: more || checkpoint.failureScan?.cursor ? 101 : nodes.length,
          pageInfo: { hasNextPage: more, endCursor: more ? 'next' : null },
        },
      },
      ...extra,
    }
    const page = await provider.collect(context, {
      source,
      checkpoint,
      force: true,
      includeReviewFeedback: true,
    })
    checkpoint = page.nextCheckpoint
    assert.equal(f.calls.at(-1).includeCheckContexts, true)
    return page.events
  }
  const failure = async (...args) => {
    const events = await read(...args)
    const rollup = events[0].external.payload.statusCheckRollup
    assert.equal(rollup.contexts, undefined)
    const identity = events[0].external.payload.ciFailureIdentity
    assert.match(identity, /^[a-f0-9]{64}$/)
    return identity
  }
  const blocked = { id: 'approval', conclusion: 'ACTION_REQUIRED' }
  const build = { id: 'build', conclusion: null }
  const baseline = await failure([blocked, build], false, { reviewDecision: 'REVIEW_REQUIRED' })
  assert.equal(
    await failure([{ ...build, conclusion: 'SUCCESS' }, blocked], false, {
      reviewFeedbackSummaryUnavailable: true,
    }),
    baseline
  )
  assert.equal(await failure([blocked, build]), baseline)
  assert.equal(f.calls.at(-1).includeReviewFeedback, undefined)
  for (const change of [
    [{ ...blocked, id: 'retry' }],
    [{ ...blocked, conclusion: 'TIMED_OUT' }],
    [blocked, { id: 'legacy', state: 'ERROR' }],
  ])
    assert.notEqual(await failure(change), baseline)
  assert.notEqual(await failure([blocked], false, { headRefOid: 'b'.repeat(40) }), baseline)
  const first = [
    blocked,
    ...Array.from({ length: 99 }, (_, i) => ({ id: String(i), conclusion: 'SUCCESS' })),
  ]
  assert.deepEqual(await read(first, true), [])
  assert.equal(await failure([build]), baseline)
  assert.equal(f.calls.at(-1).cursor, 'next')
  assert.deepEqual(await read(first, true), [])
  f.state.statusError = Object.assign(new Error('timeout'), { code: 'request_timeout' })
  const partial = (await read([]))[0].external.payload
  assert.equal(partial.statusCheckRollup.state, 'FAILURE')
  assert.equal(Object.hasOwn(partial, 'ciFailureIdentity'), false)
  assert.deepEqual(await read([]), [])
  delete f.state.statusError
  assert.equal(await failure([build]), baseline)
  assert.equal(f.calls.at(-1).cursor, 'next')
  assert.deepEqual(await read(first, true), [])
  assert.deepEqual(await read([build], false, { headRefOid: 'b'.repeat(40) }), [])
  assert.equal(await failure([blocked]), baseline)
  assert.equal(f.calls.at(-1).cursor, undefined)
  assert.deepEqual(await read(first, true), [])
  assert.notEqual(await failure([{ ...build, conclusion: 'FAILURE' }]), baseline)
  assert.equal(f.calls.at(-1).cursor, 'next')
  assert.equal(
    (await read(first, true, { mergeable: 'CONFLICTING' }))[0].external.payload.mergeable,
    'CONFLICTING'
  )
  assert.equal(f.calls.at(-1).cursor, undefined)
  const approved = await read([], false, { statusCheckRollup: { state: 'PENDING' } })
  assert.equal(approved[0].external.payload.ciFailureIdentity, null)
})

test('a pending PR refreshes its aggregate after 15 seconds and emits the terminal status', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('github')
  f.state.nativeStatus = { statusCheckRollup: { state: 'PENDING' } }
  const provider = createProvider('github')
  const registry = { call: (_id, operation, input) => provider[operation](f.ctx, input) }
  const source = { ...(await f.discover([pr(1)])), observeCurrentStatus: true }
  const collect = checkpoint =>
    collectObservation(registry, source.providerId, { source, checkpoint })
  const startedAt = Date.now()
  const pending = await collect({})
  assert.equal(pending.nextPollAt, startedAt)
  assert.equal(pending.resourceStates[0].data.statusCheckRollup.state, 'PENDING')
  t.mock.timers.tick(1_000)
  const checks = await collect(pending.nextCheckpoint)
  assert.equal(f.calls.at(-1).operation, 'checks')
  assert.equal(checks.nextPollAt, startedAt + 15_000)

  t.mock.timers.tick(13_999)
  const early = await collect(checks.nextCheckpoint)
  assert.deepEqual(early.events, [])
  t.mock.timers.tick(1)
  const stillPending = await collect(early.nextCheckpoint)
  assert.equal(stillPending.resourceStates[0].data.statusCheckRollup.state, 'PENDING')
  assert.equal(stillPending.nextPollAt, startedAt + 30_000)
  assert.equal(stillPending.nextCheckpoint.pendingStatusChecks, false)

  f.state.nativeStatus.statusCheckRollup.state = 'SUCCESS'
  const done = await collect(early.nextCheckpoint)
  assert.equal(f.calls.at(-1).operation, 'change_request_status')
  assert.equal(done.resourceStates[0].data.statusCheckRollup.state, 'SUCCESS')
  assert.equal(done.events[0].external.eventType, 'tracked.status')
  assert.equal(done.events[0].external.payload.statusCheckRollup.state, 'SUCCESS')
  assert.equal(done.events[0].external.payload.ciSuccessTransition, true)
  assert.equal(done.nextPollAt, undefined)
  assert.equal(done.nextCheckpoint.nextCheckAt, Date.now() + 60_000)
})

test('review feedback is collected on demand without losing CI status or replaying old versions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('github')
  const providerId = '@wegent/dsh-connection-git/github'
  const runtime = createConnectionRuntime({
    dependencies: { inventory: async () => [] },
    satisfies: () => true,
    request: async () => {
      throw new Error('No dependency request expected')
    },
  })
  t.after(() => runtime.dispose())
  t.after(
    await runtime.registry.register({ effect() {} }, new URL('./package.json', import.meta.url), {
      github: bindGitProvider(providerId, createProvider('github'), (_method, input) =>
        f.ctx.git.read(input)
      ),
      gitlab: createProvider('gitlab'),
    })
  )
  const source = {
    ...(await f.discover([pr(1)])),
    observeCurrentStatus: true,
    enabledAfter: OLD,
  }
  let reviewFeedbackSince = new Date().toISOString()
  f.state.threads = [{ id: 'thread', isResolved: false }]
  const collect = (checkpoint, includeReviewFeedback = true) =>
    runtime.collect(source.providerId, {
      source,
      checkpoint,
      includeReviewFeedback,
      reviewFeedbackSince,
    })
  const sidebar = await collect({}, false)
  assert.equal(f.calls.at(-1).includeReviewFeedback, undefined)
  let checkpoint = (await collect(sidebar.nextCheckpoint)).nextCheckpoint
  assert.equal(checkpoint.reviewFeedback?.activationAfter, reviewFeedbackSince)
  const cycle = async () => {
    const events = []
    for (let phase = 0; phase < 4; phase++) {
      const page = await collect(checkpoint)
      assert.equal(page.resourceStates[0].data.statusCheckRollup.state, 'SUCCESS')
      checkpoint = page.nextCheckpoint
      events.push(...page.events)
    }
    return events
  }
  const current = await cycle()
  assert.deepEqual(current, [])
  const nextCycle = async () => {
    t.mock.timers.tick(60_000)
    const status = await collect(checkpoint)
    assert.equal(status.events[0].external.eventType, 'tracked.status')
    checkpoint = status.nextCheckpoint
    return cycle()
  }
  const at = new Date().toISOString()
  const own = { id: 6, body: 'Acknowledged', updated_at: at, user: { id: 7 } }
  f.state.echoEventIds = [
    normalizeWebhook('github', source, {
      id: 'receipt',
      eventType: 'pull_request_review_comment',
      receivedAt: at,
      payload: { pull_request: { number: 1 }, comment: own },
    }).id,
  ]
  f.state.reviewComments = [
    { id: 5, body: 'Fix boundary', updated_at: at, user: { id: 8, type: 'Bot' } },
    own,
  ]
  f.state.issueComments = [
    { id: 7, body: 'Manual feedback on the same account', updated_at: at, user: { id: 7 } },
  ]
  f.state.reviews = [
    { id: 8, body: 'Changes requested', state: 'CHANGES_REQUESTED', submitted_at: at },
  ]
  f.state.threads[0].isResolved = true
  const first = await nextCycle()
  assert.deepEqual(
    first.map(event => event.external.objectKind),
    ['issue_comment', 'review_comment', 'review', 'review_thread']
  )
  assert.ok(first.every(event => event.external.eventType === 'tracked.review_feedback'))
  assert.equal(first[1].senderId, '8')
  assert.equal(first[0].senderId, '7')
  f.state.threads[0].isResolved = false
  const reopened = await nextCycle()
  assert.equal(reopened.length, 1)
  assert.equal(reopened[0].external.objectKind, 'review_thread')
  assert.deepEqual(await nextCycle(), [])
  f.state.reviewComments[0].body = 'Edited feedback'
  f.state.reviewComments[0].updated_at = new Date().toISOString()
  const edited = await nextCycle()
  assert.equal(edited.length, 1)
  assert.notEqual(edited[0].version, first[1].version)
  f.state.threads[0].isResolved = true
  const resolved = await nextCycle()
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].external.payload.isResolved, true)
  checkpoint = JSON.parse(JSON.stringify(checkpoint))
  f.state.threads[0].isResolved = false
  const reopenedAgain = await nextCycle()
  assert.notEqual(reopenedAgain[0].version, reopened[0].version)
  t.mock.timers.tick(60_000)
  checkpoint = (await collect(checkpoint)).nextCheckpoint
  f.state.feedbackError = Object.assign(new Error('read failed'), { code: 'request_timeout' })
  const failed = await collect(checkpoint)
  assert.equal(failed.resourceStates[0].reviewFeedbackErrorCode, 'request_timeout')
  assert.equal(failed.resourceStates[0].data.statusCheckRollup.state, 'SUCCESS')
  assert.equal(
    failed.nextCheckpoint.reviewFeedback.phases.issue_comment.since,
    checkpoint.reviewFeedback.phases.issue_comment.since
  )
  checkpoint = failed.nextCheckpoint
  delete f.state.feedbackError
  // A sidebar retains the observation while review demand is absent.
  checkpoint = (await collect(checkpoint, false)).nextCheckpoint
  assert.equal(checkpoint.reviewFeedback, undefined)
  t.mock.timers.tick(3_600_000)
  f.state.threads[0].isResolved = true
  f.state.reviews[0].body = 'Edited while no review wait was active'
  f.state.issueComments[0].updated_at = new Date().toISOString()
  t.mock.timers.tick(3_600_000)
  reviewFeedbackSince = new Date().toISOString()
  checkpoint = (await collect(checkpoint)).nextCheckpoint
  assert.equal(checkpoint.reviewFeedback.activationAfter, reviewFeedbackSince)
  assert.deepEqual(await cycle(), [])
  f.state.threads[0].isResolved = false
  assert.equal((await nextCycle())[0].external.objectKind, 'review_thread')

  // Also detect an idle gap when no sidebar poll recorded the disabled demand.
  t.mock.timers.tick(3_600_000)
  f.state.threads[0].isResolved = true
  reviewFeedbackSince = new Date().toISOString()
  checkpoint = (await collect(checkpoint)).nextCheckpoint
  assert.deepEqual(await cycle(), [])
  f.state.threads[0].isResolved = false
  assert.equal((await nextCycle())[0].external.objectKind, 'review_thread')
  // The same unresolved thread must remain quiet after observation reclamation.
  reviewFeedbackSince = new Date().toISOString()
  checkpoint = (await collect({})).nextCheckpoint
  assert.deepEqual(await cycle(), [])
  t.mock.timers.tick(60_000)
  checkpoint = (await collect(checkpoint)).nextCheckpoint
  f.state.issueCommentError = Object.assign(new Error('Account changed'), {
    code: 'git_account_changed',
  })
  await assert.rejects(collect(checkpoint), { code: 'git_account_changed' })
})

test('pending CI refreshes at its existing deadline while review pages are due', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('github')
  f.state.nativeStatus = { statusCheckRollup: { state: 'PENDING' } }
  const provider = createProvider('github')
  const source = {
    ...(await f.discover([pr(1)])),
    observeCurrentStatus: true,
    enabledAfter: new Date().toISOString(),
  }
  const collect = checkpoint =>
    provider.collect(f.ctx, { source, checkpoint, includeReviewFeedback: true })
  const started = Date.now()
  const status = await collect({})
  const checks = await collect(status.nextCheckpoint)
  assert.equal(f.calls.at(-1).operation, 'checks')
  const feedback = await collect(checks.nextCheckpoint)
  assert.match(f.calls.at(-1).path, /^issues\/1\/comments\?since=/)
  assert.equal(feedback.nextCheckpoint.statusDueAt, started + 15_000)
  t.mock.timers.tick(15_000)
  f.state.nativeStatus.statusCheckRollup.state = 'SUCCESS'
  const success = await collect(feedback.nextCheckpoint)
  assert.equal(f.calls.at(-1).operation, 'change_request_status')
  assert.equal(success.events[0].external.payload.ciSuccessTransition, true)
  t.mock.timers.tick(60_000)
  const steady = await collect(success.nextCheckpoint)
  assert.equal(steady.events[0].external.payload.statusCheckRollup.state, 'SUCCESS')
  assert.equal(steady.events[0].external.payload.ciSuccessTransition, undefined)
})

test('GitLab MR discussions and approval changes share the on-demand review collector', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('gitlab')
  const source = {
    ...(await f.discover([pr(1)])),
    observeCurrentStatus: true,
    enabledAfter: OLD,
  }
  const reviewFeedbackSince = new Date().toISOString()
  const runtime = createConnectionRuntime({
    dependencies: { inventory: async () => [] },
    satisfies: () => true,
    request: async () => {
      throw new Error('No dependency request expected')
    },
  })
  t.after(() => runtime.dispose())
  t.after(
    await runtime.registry.register({ effect() {} }, new URL('./package.json', import.meta.url), {
      github: createProvider('github'),
      gitlab: bindGitProvider(source.providerId, createProvider('gitlab'), (_method, input) =>
        f.ctx.git.read(input)
      ),
    })
  )
  const collect = (checkpoint, includeReviewFeedback = true) =>
    runCloudObservation(
      async (action, input) => {
        if (action === 'read_lease')
          return {
            ownerId: 7,
            observation: {
              source,
              checkpoint,
              lease: { forceVersion: 0 },
              collectedForceVersion: 0,
            },
            includeReviewFeedback,
            reviewFeedbackSince,
          }
        assert.equal(action, 'commit')
        return input.page
      },
      runtime.collect,
      { expectedOwnerId: 7 }
    )
  const root = {
    id: 13,
    body: 'Existing review',
    updated_at: OLD,
    author: { id: 9 },
    resolvable: true,
    resolved: false,
  }
  f.state.discussions = [{ id: 'discussion', individual_note: false, notes: [root] }]
  f.state.reviewers = [{ user: { id: 8 }, state: 'unreviewed' }]
  const sidebar = await collect({}, false)
  assert.equal(f.calls.at(-1).operation, 'change_request_status')
  assert.equal(sidebar.nextCheckpoint.reviewFeedback, undefined)
  let checkpoint = (await collect(sidebar.nextCheckpoint)).nextCheckpoint
  assert.equal(checkpoint.reviewFeedback?.activationAfter, reviewFeedbackSince)
  const cycle = async () => {
    let page = await collect(checkpoint)
    assert.match(f.calls.at(-1).path, /merge_requests\/1\/discussions/)
    const events = [...page.events]
    page = await collect(page.nextCheckpoint)
    assert.equal(f.calls.at(-1).path, 'merge_requests/1/reviewers')
    events.push(...page.events)
    page = await collect(page.nextCheckpoint)
    assert.equal(f.calls.at(-1).path, 'merge_requests/1/approvals')
    checkpoint = page.nextCheckpoint
    return [...events, ...page.events]
  }
  f.state.approvals = {
    approved: false,
    approved_by: [
      { user: { id: 8 }, approved_at: OLD },
      { user: { id: 9 }, approved_at: reviewFeedbackSince },
    ],
  }
  const initial = await cycle()
  assert.deepEqual(
    initial.map(event => event.external.objectKind),
    ['approvals']
  )
  assert.equal(initial[0].at, reviewFeedbackSince)
  // A fresh observation must identify equivalent native timestamp formats identically.
  const initialCheckpoint = checkpoint
  f.state.approvals.approved_by[1].approved_at = reviewFeedbackSince.replace('Z', '+00:00')
  checkpoint = (await collect({})).nextCheckpoint
  const reset = await cycle()
  assert.equal(reset.length, 1)
  assert.equal(reset[0].id, initial[0].id)
  assert.equal(reset[0].version, initial[0].version)
  checkpoint = initialCheckpoint
  const nextCycle = async () => {
    t.mock.timers.tick(60_000)
    const status = await collect(checkpoint)
    assert.equal(status.events[0].external.eventType, 'tracked.status')
    checkpoint = status.nextCheckpoint
    return cycle()
  }
  f.state.approvals.approved_by.reverse()
  assert.deepEqual(await nextCycle(), [])
  const at = new Date().toISOString()
  const manual = { id: 14, body: 'Manual feedback', updated_at: at, author: { id: 7 } }
  const own = { id: 15, body: 'Reply', updated_at: at, author: { id: 7 } }
  f.state.echoEventIds = [
    normalizeWebhook('gitlab', source, {
      id: 'own-note',
      eventType: 'Note Hook',
      receivedAt: at,
      payload: {
        object_kind: 'note',
        merge_request: { iid: 1 },
        object_attributes: { ...own, note: own.body },
      },
    }).id,
  ]
  f.state.discussions.push({
    id: 'individual',
    individual_note: true,
    notes: [
      manual,
      own,
      { id: 16, body: 'Internal', updated_at: at, internal: true },
      { id: 17, body: 'System', updated_at: at, system: true },
    ],
  })
  root.resolved = true
  f.state.reviewers[0].state = 'reviewed'
  f.state.approvals = {
    approved: true,
    approvals_left: 0,
    approved_by: [{ user: { id: 8 }, approved_at: at }],
  }
  const first = await nextCycle()
  assert.deepEqual(
    first.map(e => e.external.objectKind),
    ['review_thread', 'issue_comment', 'reviewers', 'approvals']
  )
  assert.equal(first[1].external.payload.body, manual.body)
  assert.equal(first[1].senderId, '7')
  assert.deepEqual(await nextCycle(), [])
  // Legacy checkpoints only hashed approval status and approver IDs.
  const legacyDigest = createHash('sha256')
    .update(JSON.stringify([true, 0, [8]]))
    .digest('hex')
  checkpoint.reviewFeedback.seen['approvals:1'].digest = legacyDigest
  assert.deepEqual(await nextCycle(), [])
  f.state.approvals.approved_by[0].approved_at = at.replace('Z', '+00:00')
  assert.deepEqual(await nextCycle(), [])
  // At the previous approval watermark, and without a native timestamp,
  // upgrading must remain silent.
  checkpoint.reviewFeedback.seen['approvals:1'].digest = legacyDigest
  f.state.approvals.approved_by[0].approved_at = checkpoint.reviewFeedback.phases.approvals.since
  assert.deepEqual(await nextCycle(), [])
  checkpoint.reviewFeedback.seen['approvals:1'].digest = legacyDigest
  delete f.state.approvals.approved_by[0].approved_at
  assert.deepEqual(await nextCycle(), [])
  // A discussion/reviewer read advances the global lastReadAt before approvals.
  // Only the approval phase's watermark can determine whether this is new.
  checkpoint.reviewFeedback.seen['approvals:1'].digest = legacyDigest
  f.state.approvals.approved_by[0].approved_at = new Date(
    Date.parse(checkpoint.reviewFeedback.phases.approvals.since) + 1000
  ).toISOString()
  const recoveredApproval = await nextCycle()
  assert.deepEqual(
    recoveredApproval.map(event => event.external.objectKind),
    ['approvals']
  )
  assert.deepEqual(await nextCycle(), [])
  f.state.approvals.approved_by[0].approved_at = new Date().toISOString()
  const reapproved = await nextCycle()
  assert.deepEqual(
    reapproved.map(event => event.external.objectKind),
    ['approvals']
  )
  assert.notEqual(reapproved[0].version, first[3].version)
  assert.deepEqual(await nextCycle(), [])
  root.resolved = false
  f.state.reviewers[0].state = 'requested_changes'
  root.updated_at = new Date().toISOString()
  root.body = 'Updated review'
  const reopened = await nextCycle()
  assert.deepEqual(
    reopened.map(e => e.external.objectKind),
    ['review_comment', 'review_thread', 'reviewers']
  )
  assert.equal(reopened[1].external.payload.isResolved, false)
  assert.notEqual(reopened[1].version, first[0].version)
  f.state.approvalError = Object.assign(new Error('approvals unavailable'), {
    code: 'git_permission_denied',
  })
  await nextCycle()
  assert.equal(
    checkpoint.resourceStates['https://gitlab.com/org/repo/-/merge_requests/1']
      .reviewFeedbackErrorCode,
    'git_permission_denied'
  )
  manual.body = 'Another comment edit'
  manual.updated_at = new Date().toISOString()
  const updated = await nextCycle()
  assert.ok(updated.some(e => e.external.payload.body === manual.body))
})

test('GitLab MR waits use only the project-bound aggregate read', async () => {
  const f = fixture('gitlab')
  const source = { ...(await f.discover([pr(1)])), observeCurrentStatus: true }
  f.calls.length = 0
  f.state.pipelineSha = 'b'.repeat(40)
  const provider = createProvider('gitlab')
  const first = await provider.collect(f.ctx, { source, checkpoint: {} })
  assert.equal(first.events[0].external.eventType, 'tracked.status')
  assert.equal(first.events[0].external.payload.head_pipeline, undefined)
  assert.equal(first.nextPollAt, Date.parse(first.resourceStates[0].observedAt) + 15_000)
  f.state.pipelineSha = HEAD
  f.state.changed = true
  const second = await provider.collect(f.ctx, {
    source,
    checkpoint: first.nextCheckpoint,
    force: true,
  })
  assert.equal(second.events[0].external.payload.head_pipeline.status, 'failed')
  assert.equal(second.events[0].external.payload.sha, HEAD)
  assert.deepEqual(
    f.calls.map(({ operation, repositoryId, number }) => [operation, repositoryId, number]),
    [
      ['change_request_status', source.id, 1],
      ['change_request_status', source.id, 1],
    ]
  )
  f.state.nativeStatus = { head_pipeline: { id: 10, sha: HEAD, status: 'success' } }
  const success = await provider.collect(f.ctx, {
    source,
    checkpoint: second.nextCheckpoint,
    force: true,
  })
  assert.equal(success.events[0].external.payload.ciSuccessTransition, true)
  const steady = await provider.collect(f.ctx, {
    source,
    checkpoint: success.nextCheckpoint,
    force: true,
  })
  assert.equal(steady.events[0].external.payload.ciSuccessTransition, undefined)
  f.state.nativeStatus = { head_pipeline: { id: 11, sha: HEAD, status: 'success' } }
  const rerun = await provider.collect(f.ctx, {
    source,
    checkpoint: steady.nextCheckpoint,
    force: true,
  })
  assert.equal(rerun.events[0].external.payload.ciSuccessTransition, true)
})

test('check and comment failures preserve independent progress and same-second feedback', async t => {
  const started = Math.floor(Date.now() / 1000) * 1000 + 500
  t.mock.timers.enable({ apis: ['Date'], now: started })
  const f = fixture('github')
  f.state.changed = true
  f.state.nativeStatus = { statusCheckRollup: { state: 'PENDING' } }
  const source = {
    ...(await f.discover([pr(1)])),
    observeCurrentStatus: true,
    enabledAfter: OLD,
  }
  const runtime = createConnectionRuntime({
    dependencies: { inventory: async () => [] },
    satisfies: () => true,
    request: async () => {
      throw new Error('Unexpected dependency request')
    },
  })
  t.after(() => runtime.dispose())
  t.after(
    await runtime.registry.register({ effect() {} }, new URL('./package.json', import.meta.url), {
      github: bindGitProvider(source.providerId, createProvider('github'), (_method, input) =>
        f.ctx.git.read(input)
      ),
      gitlab: createProvider('gitlab'),
    })
  )
  const reviewFeedbackSince = new Date().toISOString()
  let checkpoint = {}
  const collect = async () => {
    const result = await runtime.collect(source.providerId, {
      source,
      checkpoint,
      includeReviewFeedback: true,
      reviewFeedbackSince,
    })
    checkpoint = result.nextCheckpoint
    return result
  }
  f.calls.length = 0
  const status = await collect()
  assert.equal(status.events[0].external.eventType, 'tracked.status')
  assert.equal(status.resourceStates[0].data.statusCheckRollup.state, 'PENDING')
  assert.deepEqual(
    f.calls.map(call => call.operation),
    ['change_request_status']
  )

  const timeout = Object.assign(new Error('Timed out'), { code: 'request_timeout' })
  f.state.checkError = timeout
  f.state.issueCommentError = timeout
  const sameSecond = new Date(started - 500).toISOString().replace('.000Z', 'Z')
  f.state.issueComments = [{ id: 11, body: 'Delayed ordinary comment', updated_at: sameSecond }]
  f.state.reviewComments = [
    { id: 12, body: 'Same-second suggestion', updated_at: sameSecond },
    { id: 13, body: 'Before activation', updated_at: new Date(started - 1500).toISOString() },
  ]
  f.state.reviews = [
    { id: 14, body: 'Review submitted', submitted_at: sameSecond, state: 'COMMENTED' },
  ]
  f.state.threads = [{ id: 'thread', isResolved: false }]

  const failedChecks = await collect()
  assert.equal(failedChecks.resourceStates[0].checkDetailsErrorCode, 'request_timeout')
  assert.equal(failedChecks.resourceStates[0].data.headRefOid, HEAD)
  assert.equal(failedChecks.nextPollAt, started)
  const failedComments = await collect()
  assert.equal(failedComments.resourceStates[0].reviewFeedbackErrorCode, 'request_timeout')
  const originalWatermark = checkpoint.reviewFeedback.phases.issue_comment.since
  const inline = await collect()
  assert.deepEqual(
    inline.events.map(event => event.external.payload.id),
    [12]
  )
  assert.equal(inline.events[0].external.timestampPrecision, 'second')
  assert.equal(inline.events[0].at, sameSecond)
  assert.equal((await collect()).events[0].external.payload.id, 14)
  assert.deepEqual((await collect()).events, [])
  assert.equal(checkpoint.reviewFeedback.phases.issue_comment.since, originalWatermark)

  t.mock.timers.tick(15_000)
  f.state.nativeStatus.reviewFeedbackSummaryUnavailable = true
  const refreshed = await collect()
  assert.equal(refreshed.events[0].external.payload.statusCheckRollup.state, 'PENDING')
  assert.equal(refreshed.nextPollAt, started + 30_000)
  // A second cycle with persistent errors still allows unrelated review feedback.
  t.mock.timers.tick(45_000)
  f.state.threads[0].isResolved = true
  await collect()
  assert.equal(f.calls.at(-1).includeReviewFeedback, undefined)
  assert.equal((await collect()).resourceStates[0].checkDetailsErrorCode, 'request_timeout')
  assert.equal((await collect()).resourceStates[0].reviewFeedbackErrorCode, 'request_timeout')
  assert.deepEqual((await collect()).events, [])
  assert.deepEqual((await collect()).events, [])
  assert.equal((await collect()).events[0].external.payload.isResolved, true)
  assert.equal(checkpoint.reviewFeedback.phases.issue_comment.since, originalWatermark)

  // Both failed reads recover using their own saved progress.
  t.mock.timers.tick(60_000)
  delete f.state.checkError
  delete f.state.issueCommentError
  await collect()
  const checks = await collect()
  assert.equal(checks.events[0].external.eventType, 'tracked.checks')
  assert.equal(checks.events[0].external.payload.conclusion, 'failure')
  assert.equal(checks.resourceStates[0].checkDetailsErrorCode, undefined)
  const ordinary = await collect()
  assert.deepEqual(
    ordinary.events.map(event => event.external.payload.id),
    [11]
  )
  assert.equal(ordinary.resourceStates[0].reviewFeedbackErrorCode, undefined)
  assert.ok(
    Date.parse(checkpoint.reviewFeedback.phases.issue_comment.since) > Date.parse(originalWatermark)
  )
  assert.deepEqual((await collect()).events, [])
  assert.deepEqual((await collect()).events, [])
  assert.deepEqual((await collect()).events, [])

  t.mock.timers.tick(60_000)
  f.state.statusError = timeout
  f.state.issueComments[0].body = 'Updated while status is unavailable'
  f.state.issueComments[0].updated_at = new Date().toISOString()
  const failedStatus = await collect()
  assert.equal(failedStatus.resourceStates[0].errorCode, 'request_timeout')
  const updated = await collect()
  assert.equal(updated.events[0].external.payload.body, f.state.issueComments[0].body)
  assert.equal(updated.resourceStates[0].data.statusCheckRollup.state, 'PENDING')
})

for (const platform of ['github', 'gitlab']) {
  test(platform + ' first status failure does not manufacture a CI success transition', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = fixture(platform)
    const provider = createProvider(platform)
    const source = {
      ...(await f.discover([pr(1)])),
      observeCurrentStatus: true,
      enabledAfter: new Date().toISOString(),
    }
    let checkpoint = {}
    const collect = async (force = false) => {
      const page = await provider.collect(f.ctx, {
        source,
        checkpoint,
        includeReviewFeedback: true,
        force,
      })
      checkpoint = page.nextCheckpoint
      return page
    }
    f.state.statusError = Object.assign(new Error('Timeout'), { code: 'request_timeout' })
    assert.equal((await collect()).resourceStates[0].errorCode, 'request_timeout')
    delete f.state.statusError
    const recovered = await collect(true)
    assert.equal(recovered.events[0].external.payload.conclusion, 'success')
    assert.equal(recovered.events[0].external.payload.ciSuccessTransition, undefined)
    f.state.statusError = Object.assign(new Error('Login expired'), {
      code: 'connector_auth_required',
    })
    await assert.rejects(collect(true), { code: 'connector_auth_required' })
  })
}

test('GitLab discussion batches resume the validated note position', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const f = fixture('gitlab')
  const provider = createProvider('gitlab')
  const source = {
    ...(await f.discover([pr(1)])),
    observeCurrentStatus: true,
    enabledAfter: new Date().toISOString(),
  }
  const notes = Array.from({ length: 205 }, (_, index) => ({
    id: index + 1,
    body: 'Note ' + index,
    updated_at: source.enabledAfter,
  }))
  f.state.discussions = [{ id: 'large-discussion', individual_note: false, notes }]
  let checkpoint = {}
  const collect = async () => {
    const page = await provider.collect(f.ctx, { source, checkpoint, includeReviewFeedback: true })
    checkpoint = page.nextCheckpoint
    return page
  }
  await collect()
  const first = await collect()
  assert.equal(first.events.length, 100)
  assert.equal(checkpoint.reviewFeedback.phases.discussions.discussionResume.note, 100)
  // Other independent endpoints get a turn before the next discussion batch.
  await collect()
  await collect()
  const second = await collect()
  assert.equal(second.events.length, 100)
  assert.equal(checkpoint.reviewFeedback.phases.discussions.discussionResume.note, 200)
  const third = await collect()
  assert.deepEqual(
    [...first.events, ...second.events, ...third.events].map(event => event.external.payload.id),
    notes.map(note => note.id)
  )
  assert.equal(checkpoint.reviewFeedback.phases.discussions.discussionResume, undefined)
})

for (const badCursor of ['same-cursor', '']) {
  test(`an invalid GitHub thread cursor (${badCursor || 'empty'}) backs off only the thread phase`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const f = fixture('github')
    const provider = createProvider('github')
    const source = {
      ...(await f.discover([pr(1)])),
      observeCurrentStatus: true,
      enabledAfter: new Date().toISOString(),
    }
    f.state.threads = [{ id: 'thread', isResolved: false }]
    f.state.threadPageInfo = { hasNextPage: true, endCursor: 'same-cursor' }
    let checkpoint = {}
    const collect = async () => {
      const page = await provider.collect(f.ctx, {
        source,
        checkpoint,
        includeReviewFeedback: true,
      })
      checkpoint = page.nextCheckpoint
      return page
    }
    await collect()
    for (let phase = 0; phase < 4; phase++) await collect()
    assert.equal(checkpoint.reviewFeedback.phases.review_thread.cursor, 'same-cursor')
    f.state.threadPageInfo.endCursor = badCursor
    const failed = await collect()
    assert.equal(failed.resourceStates[0].reviewFeedbackErrorCode, 'source_read_cursor_invalid')
    assert.equal(checkpoint.reviewFeedback.phases.review_thread.cursor, undefined)
    assert.ok(checkpoint.reviewFeedback.seen['review_thread:thread'])
    f.state.threadPageInfo = { hasNextPage: false }
    t.mock.timers.tick(60_000)
    f.state.issueComments = [{ id: 91, body: 'New comment', updated_at: new Date().toISOString() }]
    await collect()
    assert.equal((await collect()).events[0].external.payload.id, 91)
  })
}
