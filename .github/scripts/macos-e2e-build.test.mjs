import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import {
  statSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  archiveName,
  manifestName,
  artifactType,
  describeMacosBuild,
  verifyMacosBuild,
  macosSpecification,
} from './macos-e2e-build.mjs'
import {
  restoreVerifiedBuild,
  publishVerifiedBuild,
} from './verified-build-oci.mjs'
import {
  forkExecutorKey,
  restoreForkExecutor,
  restoreMacosBuildFromCi,
  restorePreviousForkBuild,
  validateMacosBuildProducer,
} from './restore-macos-ci-build.mjs'

const sourceKey = 'a'.repeat(64)
const metadata = {
  sourceKey,
  image: `ghcr.io/wecode-ai/wegent-wework-macos-e2e-runtime:app-v1-${sourceKey}`,
}
const identity = {
  headSha: 'b'.repeat(40),
  runId: '123',
  repository: 'wecode-ai/Wegent',
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'macos-build-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'source')
  mkdirSync(directory)
  writeFileSync(
    join(directory, archiveName),
    'packaged App and native runtime archive',
  )
  describeMacosBuild(directory, metadata, identity)
  return { root, directory }
}

test('complete macOS reuse binds the same bytes to each producer and preserves the origin', (t) => {
  const { directory } = fixture(t)
  const next = { ...identity, headSha: 'c'.repeat(40), runId: '456' }
  const before = readFileSync(join(directory, archiveName))
  describeMacosBuild(directory, metadata, next)
  const manifest = verifyMacosBuild(directory, metadata, next)
  assert.deepEqual(manifest.origin, identity)
  assert.deepEqual(manifest.verifiedFor, next)
  assert.deepEqual(readFileSync(join(directory, archiveName)), before)
  assert.throws(
    () => verifyMacosBuild(directory, metadata, identity),
    /identity mismatch/,
  )
  assert.throws(
    () => verifyMacosBuild(directory, { sourceKey: 'd'.repeat(64) }),
    /input mismatch/,
  )
})

test('publication retains the tested upstream producer across a later consumer', (t) => {
  const { directory } = fixture(t)
  const source = {
    identity,
    job: 'https://github.com/wecode-ai/Wegent/actions/runs/123/job/789',
  }
  const publication = {
    headSha: 'c'.repeat(40),
    runId: '456',
    repository: 'wecode-ai/Wegent',
  }
  assert.throws(
    () =>
      describeMacosBuild(directory, metadata, publication, {
        ...source,
        identity: { ...identity, headSha: publication.headSha },
      }),
    /producer identity mismatch/,
  )
  verifyMacosBuild(directory, metadata, identity)
  describeMacosBuild(directory, metadata, publication, source)
  describeMacosBuild(directory, metadata, { ...identity, runId: '999' })
  const manifest = verifyMacosBuild(directory, metadata)
  assert.deepEqual(manifest.validatedProducer, source)
  assert.deepEqual(manifest.origin, identity)
  manifest.validatedProducer.job =
    'https://github.com/other/repo/actions/runs/123/job/789'
  writeFileSync(join(directory, manifestName), JSON.stringify(manifest))
  assert.throws(() => verifyMacosBuild(directory, metadata))
})

for (const change of ['bytes', 'inventory', 'platform', 'kind', 'origin']) {
  test(`macOS verification rejects changed ${change}`, (t) => {
    const { directory } = fixture(t)
    const path = join(directory, manifestName)
    const manifest = JSON.parse(readFileSync(path))
    if (change === 'bytes')
      writeFileSync(join(directory, archiveName), 'corrupt')
    if (change === 'inventory') manifest.files.push(manifest.files[0])
    if (change === 'platform') manifest.context.platform = 'linux-x64'
    if (change === 'kind') manifest.kind = 'frontend-e2e'
    if (change === 'origin') manifest.origin.headSha = 'not-a-sha'
    writeFileSync(path, JSON.stringify(manifest))
    assert.throws(() => verifyMacosBuild(directory, metadata, identity))
  })
}

function registry(directory, mutate = () => {}) {
  const calls = []
  const run = (args, options) => {
    calls.push({ args, options })
    if (args[0] === 'manifest') {
      const manifest = {
        artifactType,
        layers: [archiveName, manifestName].map((name) => ({
          annotations: { 'org.opencontainers.image.title': name },
        })),
      }
      mutate(manifest)
      return JSON.stringify(manifest)
    }
    if (args[0] === 'pull') {
      const destination = args[args.indexOf('--output') + 1]
      for (const name of readdirSync(directory))
        copyFileSync(join(directory, name), join(destination, name))
      return ''
    }
    throw Error('Unexpected registry operation')
  }
  return { calls, run }
}

test('complete macOS OCI reuse enforces anonymous exact inventory before restoring', (t) => {
  const { root, directory } = fixture(t)
  const { calls, run } = registry(directory)
  const restored = join(root, 'restored')
  assert.equal(
    restoreVerifiedBuild(
      restored,
      metadata.image,
      macosSpecification(metadata),
      run,
    ),
    true,
  )
  verifyMacosBuild(restored, metadata, identity)
  assert(calls.every(({ args }) => args.includes('--registry-config')))
  for (const mutate of [
    (m) => {
      m.artifactType = 'wrong'
    },
    (m) => {
      m.layers.pop()
    },
    (m) => {
      m.layers.push(m.layers[0])
    },
  ]) {
    assert.throws(() =>
      restoreVerifiedBuild(
        join(root, 'bad'),
        metadata.image,
        macosSpecification(metadata),
        registry(directory, mutate).run,
      ),
    )
  }
  writeFileSync(join(directory, 'extra-file'), 'unexpected')
  assert.throws(
    () =>
      restoreVerifiedBuild(
        join(root, 'extra'),
        metadata.image,
        macosSpecification(metadata),
        run,
      ),
    /Unexpected macOS files/,
  )
})

test('immutable seed failures do not silently fall back to a compilation', (t) => {
  const { root } = fixture(t)
  const missing = () => {
    throw Object.assign(Error('not found'), { stderr: 'MANIFEST_UNKNOWN' })
  }
  const destination = join(root, 'absent')
  assert.equal(
    restoreVerifiedBuild(
      destination,
      metadata.image,
      macosSpecification(metadata),
      missing,
    ),
    false,
  )
  assert.throws(() =>
    restoreVerifiedBuild(
      destination,
      `${metadata.image.split(':app-v1-')[0]}@sha256:${sourceKey}`,
      macosSpecification(metadata),
      missing,
    ),
  )
  assert.throws(() =>
    restoreVerifiedBuild(
      destination,
      metadata.image,
      macosSpecification(metadata),
      () => {
        throw Error('connection reset')
      },
    ),
  )
})

test('existing complete builds are verified without being overwritten', (t) => {
  const { root, directory } = fixture(t)
  const { calls, run } = registry(directory)
  const local = join(root, 'local')
  mkdirSync(local)
  copyFileSync(join(directory, archiveName), join(local, archiveName))
  const publisher = { ...identity, runId: '456' }
  describeMacosBuild(local, metadata, publisher)
  assert.throws(
    () =>
      publishVerifiedBuild(
        local,
        metadata.image,
        macosSpecification(metadata),
        identity,
        run,
      ),
    /producer identity mismatch/,
  )
  assert.equal(calls.length, 0)
  // A remote seed with the same inputs belongs to its own successful run.
  publishVerifiedBuild(
    local,
    metadata.image,
    macosSpecification(metadata),
    publisher,
    run,
  )
  assert.ok(calls.some(({ args }) => args[0] === 'pull'))
  assert.equal(
    calls.some(({ args }) => args[0] === 'push'),
    false,
  )
})

const requiredSteps = [
  'Run Wework desktop macOS Inspector E2E',
  'Describe verified native macOS runtimes',
  'Upload verified macOS Executor runtime',
  'Upload verified macOS Backend runtime',
  'Archive verified complete macOS E2E build',
  'Upload verified complete macOS E2E build',
]

test('Inspector failures archive bounded evidence before cleanup can stall', () => {
  const workflow = readFileSync(
    new URL('../workflows/wework-e2e.yml', import.meta.url),
    'utf8',
  )
  const job = workflow.slice(workflow.indexOf('  wework-desktop-memory-e2e:'))
  const inspector = job.indexOf('- name: Run Wework desktop macOS Inspector E2E')
  const evidence = job.indexOf('- name: Upload macOS Inspector failure evidence before cleanup')
  const cleanup = job.indexOf('- name: Prune transient Wework desktop E2E caches')
  assert.ok(inspector >= 0 && evidence > inspector && cleanup > evidence)
  const cleanupStep = job.slice(cleanup, job.indexOf('      - name:', cleanup + 1))
  assert.match(cleanupStep, /timeout-minutes: 2/)
  assert.doesNotMatch(cleanupStep, /continue-on-error/)
  const step = job.slice(evidence, job.indexOf('      - name:', evidence + 1))
  assert.match(step, /if: always\(\) && failure\(\)/)
  const paths = step.split('\n').map(line => line.trim()).filter(line =>
    line.startsWith('wework/test-results/'),
  )
  assert.deepEqual(paths, [
    'wework/test-results/desktop-e2e/*/failure.txt',
    'wework/test-results/desktop-e2e/*/renderer-threshold-measurements.json',
    'wework/test-results/desktop-e2e/*/executor-plugin-sync-performance.json',
    'wework/test-results/desktop-e2e/*/executor-task-list-performance.json',
    'wework/test-results/desktop-e2e/*/scenario-state.json',
    'wework/test-results/desktop-e2e/*/model-requests.json',
    'wework/test-results/desktop-e2e/*/*.log',
    'wework/test-results/desktop-e2e/*/*.png',
    'wework/test-results/desktop-e2e/*/*.png.conversation-diagnostics.json',
  ])
})

function producer() {
  const run = {
    id: 123,
    head_sha: identity.headSha,
    repository: { full_name: identity.repository },
    path: '.github/workflows/wework-e2e.yml',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
  }
  const job = {
    id: 789,
    run_id: 123,
    head_sha: run.head_sha,
    name: 'Wework Desktop macOS E2E',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/wecode-ai/Wegent/actions/runs/123/job/789',
    steps: requiredSteps.map((name) => ({ name, conclusion: 'success' })),
  }
  return { run, job }
}

test('a read-only fork update only reuses a complete build from its previous head', async (t) => {
  const { root, directory } = fixture(t)
  const { run, job } = producer()
  const head = {
    repo: { id: 42, fork: true },
    ref: 'fix/example',
    sha: 'c'.repeat(40),
  }
  const event = {
    action: 'synchronize',
    before: identity.headSha,
    after: head.sha,
    repository: {
      id: 11,
      full_name: identity.repository,
      owner: { login: 'example' },
    },
    pull_request: { head, base: { repo: { id: 11 } } },
  }
  run.head_repository = head.repo
  run.head_branch = head.ref
  const source = {
    id: run.id,
    head_sha: run.head_sha,
    head_branch: head.ref,
    head_repository_id: head.repo.id,
    repository_id: event.repository.id,
  }
  const artifact = {
    name: 'macos-desktop-e2e-build',
    expired: false,
    workflow_run: source,
  }
  let downloads = 0
  const consumer = { ...identity, headSha: head.sha, runId: '456' }
  const restore = (candidate = artifact, expected = metadata) =>
    restorePreviousForkBuild(
      event,
      event.before,
      join(root, 'fork-' + downloads),
      expected,
      consumer,
      {
        json: async (path) => {
          if (path.startsWith('actions/artifacts?'))
            return { artifacts: [candidate] }
          if (path.includes('/jobs?')) return { jobs: [job] }
          return run
        },
        download: (_run, target) => {
          downloads++
          mkdirSync(target)
          for (const name of [archiveName, manifestName])
            copyFileSync(join(directory, name), join(target, name))
        },
      },
    )
  for (const mismatch of [
    { head_repository_id: 99 },
    { repository_id: 99 },
    { head_sha: head.sha },
    { head_branch: 'fix/different' },
  ]) {
    assert.equal(
      await restore({ ...artifact, workflow_run: { ...source, ...mismatch } }),
      null,
    )
  }
  assert.equal(await restore({ ...artifact, expired: true }), null)
  const conclusion = run.conclusion
  for (const result of ['cancelled', 'timed_out']) {
    run.conclusion = result
    job.conclusion = result
    assert.equal(await restore(), null)
    assert.throws(() => validateMacosBuildProducer(run, [job]))
  }
  run.conclusion = conclusion
  job.conclusion = 'success'
  run.head_repository = { id: 99 }
  await assert.rejects(restore())
  run.head_repository = head.repo
  run.conclusion = 'failure'
  job.conclusion = 'failure'
  // The upload can succeed before a failing cleanup invalidates the producer.
  assert.equal(await restore(), null)
  assert.throws(() => validateMacosBuildProducer(run, [job]))
  job.head_sha = head.sha
  await assert.rejects(restore())
  job.head_sha = run.head_sha
  run.repository.full_name = 'other/project'
  await assert.rejects(restore())
  run.repository.full_name = identity.repository
  job.conclusion = 'unknown'
  await assert.rejects(restore())
  job.conclusion = 'success'
  assert.equal(downloads, 0)
  await restore()
  const verified = verifyMacosBuild(join(root, 'fork-0'), metadata, consumer)
  assert.deepEqual(verified.origin, identity)
  assert.deepEqual(verified.validatedProducer.identity, identity)
  assert.equal(verified.validatedProducer.job, job.html_url)
  await assert.rejects(
    restore(artifact, { sourceKey: 'f'.repeat(64) }),
    /input mismatch/,
  )
  assert.equal(downloads, 2)
})

test('promotion requires the exact successful Inspector, archive and upload producer', async (t) => {
  const { root, directory } = fixture(t)
  const { run, job } = producer()
  let downloads = 0
  const options = {
    json: async (path) => (path.includes('/jobs?') ? { jobs: [job] } : run),
    consumer: { ...identity, runId: '456' },
    metadata: () => metadata,
    download: (_run, target) => {
      downloads++
      mkdirSync(target)
      for (const name of [archiveName, manifestName])
        copyFileSync(join(directory, name), join(target, name))
    },
  }
  const restored = await restoreMacosBuildFromCi(
    '123',
    join(root, 'promotion'),
    'wecode-ai',
    options,
  )
  assert.equal(restored.producer.sha, identity.headSha)
  const rebound = verifyMacosBuild(
    join(root, 'promotion'),
    metadata,
    options.consumer,
  )
  assert.deepEqual(rebound.validatedProducer.identity, identity)
  assert.equal(downloads, 1)
  for (const name of requiredSteps) {
    const step = job.steps.find((step) => step.name === name)
    step.conclusion = 'skipped'
    assert.throws(() => validateMacosBuildProducer(run, [job]))
    step.conclusion = 'success'
  }
  for (const modify of [
    (r) => {
      r.repository.full_name = 'wrong/repo'
    },
    (r) => {
      r.path = '.github/workflows/wework-app.yml'
    },
    (r) => {
      r.event = 'workflow_dispatch'
    },
    (r) => {
      r.status = 'in_progress'
    },
  ]) {
    const wrong = structuredClone(run)
    modify(wrong)
    assert.throws(() => validateMacosBuildProducer(wrong, [job]))
  }
  job.head_sha = 'c'.repeat(40)
  await assert.rejects(
    restoreMacosBuildFromCi(
      '123',
      join(root, 'bad-source'),
      'wecode-ai',
      options,
    ),
  )
  assert.equal(downloads, 1)
})

test('a fork can reuse only its own verified ancestor Executor with matching inputs', async (t) => {
  const { root } = fixture(t)
  const { run, job } = producer()
  const head = {
    repo: { id: 42, fork: true },
    ref: 'fix/example',
    sha: 'c'.repeat(40),
  }
  const event = {
    repository: { id: 11, full_name: identity.repository },
    pull_request: { number: 7, head, base: { repo: { id: 11 } } },
  }
  Object.assign(run, {
    head_repository: head.repo,
    head_branch: head.ref,
    run_attempt: 1,
  })
  job.steps = [
    'Prepare shared macOS desktop E2E build',
    'Enforce renderer performance budgets',
    'Enforce Executor performance budgets',
    'Upload verified fork macOS Executor',
  ].map((name) => ({ name, conclusion: 'success' }))
  const archive = join(root, 'build.zip')
  writeFileSync(join(root, 'wegent-executor'), 'compiled binary')
  execFileSync('zip', ['-q', archive, 'wegent-executor'], { cwd: root })
  const artifact = {
    name: forkExecutorKey(7, sourceKey),
    id: 23,
    expired: false,
    digest:
      'sha256:' +
      createHash('sha256').update(readFileSync(archive)).digest('hex'),
    workflow_run: {
      id: run.id,
      head_sha: run.head_sha,
      head_branch: head.ref,
      repository_id: 11,
      head_repository_id: 42,
    },
  }
  const destination = join(root, 'restored', 'wegent-executor')
  const comparison = { status: 'ahead' }
  const restore = (key = sourceKey) =>
    restoreForkExecutor(event, key, destination, {
      json: async (path) => {
        if (path.startsWith('actions/artifacts?'))
          return { artifacts: [artifact] }
        if (path === 'actions/runs/123') return run
        if (path === 'actions/runs/123/jobs?per_page=100')
          return { jobs: [job] }
        assert.equal(path, `compare/${run.head_sha}...${head.sha}?per_page=1`)
        return comparison
      },
      download: async (id, file) => {
        assert.equal(id, 23)
        copyFileSync(archive, file)
      },
    })
  assert.equal(await restore('d'.repeat(64)), false)
  for (const [obj, field, value] of [
    [event.pull_request, 'number', 8],
    [artifact.workflow_run, 'head_repository_id', 43],
    [artifact.workflow_run, 'head_branch', 'other'],
    [artifact, 'expired', true],
    [run, 'run_attempt', 2],
    [job, 'conclusion', 'failure'],
    [comparison, 'status', 'diverged'],
  ]) {
    const original = obj[field]
    obj[field] = value
    assert.equal(await restore(), false)
    obj[field] = original
  }
  job.steps[1].conclusion = 'skipped'
  await assert.rejects(restore(), /renderer performance/)
  job.steps[1].conclusion = 'success'
  const digest = artifact.digest
  artifact.digest = 'sha256:' + '0'.repeat(64)
  await assert.rejects(restore(), /digest mismatch/)
  assert.deepEqual(readdirSync(join(root, 'restored')), [])
  artifact.digest = digest
  run.conclusion = 'failure'
  assert.equal(await restore(), true)
  assert.equal(readFileSync(destination, 'utf8'), 'compiled binary')
  assert.ok(statSync(destination).mode & 0o100)
})
