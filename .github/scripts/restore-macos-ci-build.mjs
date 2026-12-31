import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  readFileSync,
  readdirSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  macosRuntimeProducerJob,
  validateMacosRuntimeSteps,
} from './restore-macos-ci-runtimes.mjs'
import { currentIdentity } from './frontend-e2e-build.mjs'
import {
  archiveName,
  manifestName,
  macosBuild,
  describeMacosBuild,
} from './macos-e2e-build.mjs'

const repository = 'wecode-ai/Wegent'
const root = fileURLToPath(new URL('../../', import.meta.url))

export function validateMacosBuildProducer(run, jobs, { optional = false } = {}) {
  const job = macosRuntimeProducerJob(run, jobs)
  assert(Number.isSafeInteger(job.id) && job.id > 0)
  assert.equal(
    job.html_url,
    `https://github.com/${repository}/actions/runs/${run.id}/job/${job.id}`,
  )
  // A post-job failure can invalidate an artifact after the upload completed.
  if (optional && ['failure', 'cancelled', 'timed_out'].includes(job.conclusion))
    return null
  const producer = validateMacosRuntimeSteps(job)
  for (const name of [
    'Archive verified complete macOS E2E build',
    'Upload verified complete macOS E2E build',
  ])
    assert.equal(
      job.steps.find((step) => step.name === name)?.conclusion,
      'success',
    )
  return producer
}

async function githubResponse(path, timeout = 30000) {
  assert(process.env.GITHUB_TOKEN, 'GITHUB_TOKEN is required')
  const response = await fetch(
    `https://api.github.com/repos/${repository}/${path}`,
    {
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(timeout),
    },
  )
  assert(response.ok, `GitHub API returned ${response.status}`)
  return response
}

async function githubJson(path) {
  return (await githubResponse(path)).json()
}

function downloadArtifact(run, directory) {
  execFileSync(
    'bash',
    [
      resolve(root, '.github/scripts/download-actions-artifact.sh'),
      'macos-desktop-e2e-build',
      directory,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        GITHUB_REPOSITORY: repository,
        GITHUB_RUN_ID: String(run.id),
        GITHUB_EVENT_NAME: run.event,
        ACTIONS_ARTIFACT_WORKFLOW: '',
        ACTIONS_ARTIFACT_HEAD_SHA: run.head_sha,
        ACTIONS_ARTIFACT_JOB: 'Wework Desktop macOS E2E',
        ACTIONS_ARTIFACT_WAIT_SECONDS: '0',
      },
    },
  )
}

export async function restoreMacosBuildFromCi(
  runId,
  directory,
  owner,
  {
    json = githubJson,
    download = downloadArtifact,
    metadata = () => macosBuild(root, owner),
    consumer = currentIdentity(),
    previous,
  } = {},
) {
  assert.match(String(runId), /^[1-9][0-9]*$/)
  const [run, payload] = await Promise.all([
    json(`actions/runs/${runId}`),
    json(`actions/runs/${runId}/jobs?per_page=100`),
  ])
  assert.equal(run.id, Number(runId))
  if (previous) {
    assert.equal(run.event, 'pull_request')
    assert.equal(run.head_sha, previous.sha)
    assert.equal(run.head_repository.id, previous.repositoryId)
    assert.equal(run.head_branch, previous.branch)
    if (
      run.status !== 'completed' ||
      ['cancelled', 'timed_out'].includes(run.conclusion)
    )
      return null
  }
  const producer = validateMacosBuildProducer(run, payload.jobs, {
    optional: Boolean(previous),
  })
  if (!producer) return null
  download(run, directory)
  assert.deepEqual(
    readdirSync(directory).sort(),
    [archiveName, manifestName].sort(),
    'Unexpected macOS handoff files',
  )
  const expected = metadata()
  const manifest = describeMacosBuild(directory, expected, consumer, {
    identity: { headSha: producer.sha, runId: String(run.id), repository },
    job: producer.provenance,
  })
  console.log(
    `Verified complete macOS build from ${producer.provenance}, sourceKey=${manifest.sourceKey}, archive-sha256=${manifest.files[0].sha256}, bytes=${manifest.files[0].size}`,
  )
  return { manifest, producer }
}

// A fork cannot publish to GHCR. Its previous complete build may only flow
// back to the same unprivileged fork after the workflow has checked ancestry.
export async function restorePreviousForkBuild(
  event,
  before,
  directory,
  metadata,
  identity,
  { json = githubJson, download } = {},
) {
  const { head, base } = event.pull_request
  assert.equal(event.action, 'synchronize')
  assert.equal(event.repository.full_name, repository)
  assert.equal(event.repository.id, base.repo.id)
  assert.equal(head.repo.fork, true)
  assert(Number.isSafeInteger(head.repo.id) && head.repo.id > 0)
  assert.notEqual(head.repo.id, base.repo.id)
  assert.match(head.ref, /./)
  assert.match(before, /^[a-f0-9]{40}$/)
  assert.equal(event.before, before)
  assert.equal(event.after, head.sha)
  assert.equal(identity.headSha, head.sha)
  assert.equal(identity.repository, repository)
  const name = 'macos-desktop-e2e-build'
  const { artifacts } = await json(
    `actions/artifacts?name=${name}&per_page=100`,
  )
  const candidate = artifacts.find(
    ({ name: label, expired, workflow_run: source }) =>
      label === name &&
      expired === false &&
      source?.head_sha === before &&
      source.repository_id === base.repo.id &&
      source.head_repository_id === head.repo.id &&
      source.head_branch === head.ref,
  )
  if (!candidate) return null
  const restored = await restoreMacosBuildFromCi(
    candidate.workflow_run.id,
    directory,
    event.repository.owner.login,
    {
      json,
      download,
      metadata: () => metadata,
      consumer: identity,
      previous: { sha: before, repositoryId: head.repo.id, branch: head.ref },
    },
  )
  return restored?.manifest ?? null
}

// A regular fork PR has no backend or complete app to hand off. Keep this
// optimized binary private to its PR's build path, never main or ci:all.
export function forkExecutorKey(number, digest) {
  assert(Number.isSafeInteger(number) && number > 0)
  assert.match(digest, /^[a-f0-9]{64}$/)
  const hash = createHash('sha256').update(digest)
  for (const path of [
    '.github/actions/build-wework-macos-e2e/action.yml',
    '.github/scripts/macos-e2e-source-digest.mjs',
    '.github/scripts/restore-macos-ci-build.mjs',
    '.github/workflows/wework-e2e.yml',
  ])
    hash.update('\0').update(readFileSync(resolve(root, path)))
  return `macos-arm64-pr-${number}-executor-min-opt1-${hash.digest('hex')}`
}

async function findForkExecutor(event, key, json) {
  const { head, base } = event.pull_request
  assert.equal(event.repository.full_name, repository)
  assert.equal(event.repository.id, base.repo.id)
  assert.equal(head.repo.fork, true)
  assert(Number.isSafeInteger(head.repo.id) && head.repo.id > 0)
  assert.notEqual(head.repo.id, base.repo.id)
  assert.match(head.ref, /./)
  assert.match(head.sha, /^[a-f0-9]{40}$/)
  const { artifacts } = await json(`actions/artifacts?name=${key}&per_page=100`)
  const artifact = artifacts.find(
    ({ name, expired, workflow_run: source }) =>
      name === key &&
      expired === false &&
      source?.repository_id === base.repo.id &&
      source.head_repository_id === head.repo.id &&
      source.head_branch === head.ref &&
      source.head_sha !== head.sha,
  )
  if (!artifact) return null
  const source = artifact.workflow_run
  assert(Number.isSafeInteger(source.id) && source.id > 0)
  const path = `actions/runs/${source.id}`
  const [run, { jobs }] = await Promise.all([
    json(path),
    json(`${path}/jobs?per_page=100`),
  ])
  assert.equal(run.id, source.id)
  assert.equal(run.head_sha, source.head_sha)
  assert.equal(run.head_repository.id, head.repo.id)
  assert.equal(run.head_branch, head.ref)
  assert.equal(run.event, 'pull_request')
  if (
    run.status !== 'completed' ||
    run.run_attempt !== 1 ||
    !['success', 'failure'].includes(run.conclusion)
  )
    return null
  const job = macosRuntimeProducerJob(run, jobs)
  if (job.conclusion !== 'success') return null
  for (const name of [
    'Prepare shared macOS desktop E2E build',
    'Enforce renderer performance budgets',
    'Enforce Executor performance budgets',
    'Upload verified fork macOS Executor',
  ])
    assert.equal(
      job.steps.find((step) => step.name === name)?.conclusion,
      'success',
      name,
    )
  const comparison = await json(
    `compare/${run.head_sha}...${head.sha}?per_page=1`,
  )
  return comparison.status === 'ahead' ? artifact : null
}

export async function restoreForkExecutor(
  event,
  digest,
  destination,
  {
    json = githubJson,
    download = async (id, path) => {
      const response = await githubResponse(
        `actions/artifacts/${id}/zip`,
        120000,
      )
      await pipeline(response.body, createWriteStream(path, { flags: 'wx' }))
    },
  } = {},
) {
  const key = forkExecutorKey(event.pull_request.number, digest)
  const artifact = await findForkExecutor(event, key, json)
  if (!artifact) return false
  assert(Number.isSafeInteger(artifact.id) && artifact.id > 0)
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/)
  mkdirSync(dirname(destination), { recursive: true })
  const temp = mkdtempSync(destination + '.restore-')
  try {
    const archive = resolve(temp, 'executor.zip')
    await download(artifact.id, archive)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(archive)) hash.update(chunk)
    assert.equal(
      'sha256:' + hash.digest('hex'),
      artifact.digest,
      'Executor archive digest mismatch',
    )
    assert.equal(
      execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }),
      'wegent-executor\n',
    )
    const binary = resolve(temp, 'wegent-executor')
    const fd = openSync(binary, 'wx', 0o755)
    try {
      execFileSync('unzip', ['-p', archive, 'wegent-executor'], {
        stdio: ['ignore', fd, 'inherit'],
      })
    } finally {
      closeSync(fd)
    }
    assert(statSync(binary).size > 0)
    renameSync(binary, destination)
    console.log(
      `Restored optimized Executor from run ${artifact.workflow_run.id}, artifact ${artifact.id}`,
    )
    return true
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function forkExecutor(destination) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'pull_request')
  assert.equal(process.env.GITHUB_REPOSITORY, repository)
  if (existsSync(destination)) return
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const digest = process.env.EXECUTOR_SOURCE_DIGEST
  if (!(await restoreForkExecutor(event, digest, destination))) {
    const key = forkExecutorKey(event.pull_request.number, digest)
    appendFileSync(process.env.GITHUB_OUTPUT, `key=${key}\n`)
  }
}

async function restorePrevious(directory) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'pull_request')
  assert.equal(process.env.GITHUB_REPOSITORY, repository)
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const metadata = macosBuild(root, process.env.GITHUB_REPOSITORY_OWNER, {
    executor: process.env.EXECUTOR_SOURCE_DIGEST,
    'backend-rs': process.env.BACKEND_RS_SOURCE_DIGEST,
  })
  const restored = await restorePreviousForkBuild(
    event,
    process.env.PREVIOUS_FORK_HEAD,
    directory,
    metadata,
    currentIdentity(),
  )
  if (restored)
    appendFileSync(process.env.GITHUB_OUTPUT, `reference=${metadata.image}\n`)
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [runId, directory] = process.argv.slice(2)
  if (runId === '--fork-executor') {
    await forkExecutor(resolve(directory))
  } else if (runId === '--previous-fork') {
    await restorePrevious(resolve(directory))
  } else {
    await restoreMacosBuildFromCi(
      runId,
      resolve(directory),
      process.env.GITHUB_REPOSITORY_OWNER,
    )
  }
}
