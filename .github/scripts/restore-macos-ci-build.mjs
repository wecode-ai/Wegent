import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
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
  verifyMacosBuild,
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

async function githubJson(path) {
  assert(process.env.GITHUB_TOKEN, 'GITHUB_TOKEN is required')
  const response = await fetch(
    `https://api.github.com/repos/${repository}/${path}`,
    {
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(30000),
    },
  )
  assert(response.ok, `GitHub API returned ${response.status}`)
  return response.json()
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
    if (run.status !== 'completed' || run.conclusion === 'cancelled') return null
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
  const manifest = verifyMacosBuild(directory, expected, {
    headSha: producer.sha,
    runId: String(run.id),
    repository,
  })
  console.log(
    `Verified complete macOS build from ${producer.provenance}, sourceKey=${manifest.sourceKey}, archive-sha256=${manifest.files[0].sha256}, bytes=${manifest.files[0].size}`,
  )
  return { manifest, metadata: expected, producer }
}

function bindVerifiedBuild(directory, restored, identity) {
  return describeMacosBuild(directory, restored.metadata, identity, {
    identity: restored.manifest.verifiedFor,
    job: restored.producer.provenance,
  })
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
      previous: { sha: before, repositoryId: head.repo.id, branch: head.ref },
    },
  )
  if (!restored) return null
  return bindVerifiedBuild(directory, restored, identity)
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
  if (runId === '--previous-fork') {
    await restorePrevious(resolve(directory))
  } else {
    const restored = await restoreMacosBuildFromCi(
      runId,
      resolve(directory),
      process.env.GITHUB_REPOSITORY_OWNER,
    )
    // Publication preserves the original build and binds its bytes to this publisher.
    bindVerifiedBuild(resolve(directory), restored, currentIdentity())
  }
}
