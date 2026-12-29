import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

function workflow(name) {
  return JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
    'puts JSON.generate(YAML.load_file(ARGV[0]))', `.github/workflows/${name}.yml`], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8',
  }))
}

function workflowOutput(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ci-scheduling-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return name => join(directory, name)
}

const desktop = workflow('wework-e2e')
const warmup = workflow('ci-cache-warmup')
const context = (action, label = '') => ({
  workflow: 'Wework E2E', event_name: 'pull_request', run_id: 1, ref: 'refs/pull/1/merge',
  event: { action, label: { name: label }, pull_request: { number: 1 } },
})
const evaluate = (expression, github, inputs = {}) => runInNewContext(expression, {
  github, inputs, always: () => true, cancelled: () => false,
})
const group = (github, inputs, workflow = desktop) => workflow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g,
  (_, expression) => String(evaluate(expression, github, inputs)))

test('ci:all supersedes ordinary work for the same PR; unrelated labels cannot cancel it', () => {
  assert.equal(group(context('synchronize')), group(context('labeled', 'ci:all')))
  assert.notEqual(group(context('synchronize')), group(context('labeled', 'documentation')))
  const another = context('synchronize')
  another.event.pull_request.number = 2
  assert.notEqual(group(context('synchronize')), group(another))
  assert.equal(desktop.concurrency['cancel-in-progress'], true)
})

test('macOS native catalog dispatches do not cancel a full desktop dispatch', () => {
  const github = { ...context(), event_name: 'workflow_dispatch', ref: 'refs/heads/main' }
  const full = group(github, { macos_codex_native_catalog_only: false })
  const catalogOnly = group(github, { macos_codex_native_catalog_only: true })
  assert.notEqual(full, catalogOnly)
})

test('unrelated labels execute neither desktop builds nor a replacement success summary', () => {
  for (const action of ['opened', 'synchronize', 'ready_for_review', 'labeled']) {
    for (const label of ['ci:all', 'documentation']) {
      const expected = action !== 'labeled' || label === 'ci:all'
      for (const job of ['changes', 'wework-e2e-summary']) {
        assert.equal(evaluate(desktop.jobs[job].if, context(action, label)), expected)
      }
    }
  }
})

test('renderer performance runs for affected inputs and explicit full regressions', t => {
  const classify = desktop.jobs.changes.steps.find(step => step.id === 'classify').run
  const outputPath = workflowOutput(t)
  for (const [path, forceAll, expected] of [
    ['.github/workflows/wework-e2e.yml', false, false],
    ['.github/actions/build-wework-macos-e2e/action.yml', false, true],
    ['wework/src/components/chat/ChatInput.test.tsx', false, false],
    ['wework/electron/src/host/tray-icon.test.ts', false, false],
    ['wework/src/components/chat/ChatMessage.tsx', false, true],
    ['wework/scripts/profile-renderer.mjs', false, true],
    ['wework/src/desktop/localExecutor.ts', false, true],
    ['executor/src/local/backend/runtime_rpc_encoding.rs', false, true],
    ['executor/crates/plugin-packages/src/local/plugin_cache.rs', false, true],
    ['wework/dsh/executor-runtime/local-endpoint-transport.js', false, true],
    ['executor/crates/execution-stream/src/lib.rs', false, true],
    ['.github/workflows/wework-e2e.yml', true, true],
  ]) {
    const output = outputPath(path.replaceAll('/', '-') + '-' + forceAll)
    execFileSync('bash', ['-e', '-c',
      'git() { printf "%s\\n" "$CHANGED_PATH"; }\n' + classify,
    ], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        BASE_SHA: 'base',
        HEAD_SHA: 'head',
        CHANGED_PATH: path,
        FORCE_ALL: String(forceAll),
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_OUTPUT: output,
      },
    })
    assert.equal(readFileSync(output, 'utf8').split('\n').includes('renderer_profile=true'), expected, path)
  }
})

test('a mixed PR keeps feature, catalog and permission checks across modules', t => {
  const outputPath = workflowOutput(t)
  const paths = [
    'executor/src/agents/codex.rs',
    'backend-rs/be-server/src/startup/routes.rs',
    'wework/src/features/todo/TaskActivityView.tsx',
    'wework/src/features/cloud-connection/CloudConnectionProvider.tsx',
    'wework/e2e/desktop/modules/task-flow-main.mjs',
    'frontend/src/app/page.tsx',
  ]
  const classify = (event, forceAll = false) => {
    const output = outputPath(event + forceAll)
    execFileSync('bash', ['-e', '-c',
      'git() { printf "%s\\n" "$CHANGED_PATHS"; }\n' + desktop.jobs.changes.steps.find(step => step.id === 'classify').run,
    ], {
      cwd: new URL('../../', import.meta.url),
      env: {
        ...process.env, BASE_SHA: 'base', HEAD_SHA: 'head', CHANGED_PATHS: paths.join('\n'),
        FORCE_ALL: String(forceAll), GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output,
      },
    })
    const lines = readFileSync(output, 'utf8').split('\n')
    if (event === 'pull_request' && !forceAll) assert(lines.includes('executor=true'))
    const checkpoints = new Set()
    for (const line of lines) {
      const match = line.match(/^wework_desktop_(core|cloud)_e2e_matrix=(.*)$/)
      if (!match) continue
      for (const row of JSON.parse(match[2]).include) {
        for (const name of row.segments.split(',')) checkpoints.add(match[1] + ':' + name)
      }
    }
    return checkpoints
  }
  const pr = classify('pull_request')
  for (const checkpoint of [
    'core:dots-closed-loops', 'core:project-space-tool-discovery', 'core:security-boundaries',
    'core:project-member-overrides', 'core:subagent-command-approval', 'core:subagent-mcp-approval',
    'core:permission-modes', 'cloud:permission-modes', 'cloud:cloud-http-authorization',
    'cloud:stand-in-permissions', 'cloud:plugin-account-auth-oauth', 'cloud:cloud-project-creation',
    'core:collaboration-issue-assignment-activity', 'cloud:stand-in-connections',
    'core:goal-lifecycle', 'core:workspace-attachments', 'cloud:workspace-attachments',
  ]) assert(pr.has(checkpoint), checkpoint)
  const all = classify('pull_request', true)
  assert.deepEqual(classify('merge_group'), all)
  assert(pr.size < all.size)
  assert(!pr.has('cloud:plugin-uninstall-reinstall-race'))
  for (const name of pr) assert(all.has(name), name)
})

test('main pushes share a queue and let the active warmup publish before the next starts', () => {
  const push = { event_name: 'push', ref: 'refs/heads/main', run_id: 1, sha: 'a'.repeat(40) }
  const next = { ...push, run_id: 2, sha: 'b'.repeat(40) }
  assert.equal(group(push, {}, warmup), group(next, {}, warmup))
  assert.notEqual(group(push, {}, warmup), group({ ...push, ref: 'refs/heads/topic' }, {}, warmup))
  assert.equal(warmup.concurrency['cancel-in-progress'], false)
})

test('branch dispatches cannot populate shared caches', () => {
  const guard = warmup.jobs.changes.if
  const main = { ref: 'refs/heads/main', event_name: 'workflow_dispatch' }
  const topic = { ...main, ref: 'refs/heads/topic' }
  assert.equal(evaluate(guard, { ...main, event_name: 'push' }), true)
  assert.equal(evaluate(guard, main, { prebuild: 'linux' }), true)
  assert.equal(evaluate(guard, topic, { prebuild: 'linux' }), false)
  assert.equal(evaluate(guard, topic), false)
})

test('replacement warmup includes inputs since the last successful push', t => {
  const classify = warmup.jobs.changes.steps.find(step => step.id === 'classify').run
  const lastSuccessful = 'a'.repeat(40)
  const output = workflowOutput(t)('warmup')
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', `
    gh() { printf '%s\\n' "$LAST_SUCCESSFUL"; }
    git() {
      case "$1" in
        cat-file|merge-base) return 0 ;;
        diff)
          [[ "$3" == "$LAST_SUCCESSFUL...$GITHUB_SHA" ]] || return 1
          printf '%s\\n' 'backend-rs/execution-completion/src/persist.rs'
          ;;
      esac
    }
    ${classify}
  `], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
    env: {
      ...process.env,
      BEFORE_SHA: 'b'.repeat(40),
      LAST_SUCCESSFUL: lastSuccessful,
      GITHUB_SHA: 'c'.repeat(40),
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REPOSITORY: 'example/project',
      GITHUB_OUTPUT: output,
    },
  })
  assert.ok(readFileSync(output, 'utf8').split('\n').includes('backend_rs_rust=true'))
})

test('unit, lint and runtime producers survive unrelated label events', () => {
  for (const [name, summary] of [['test', 'test-summary'], ['lint', 'lint-summary'], ['e2e-tests', 'platform-e2e-summary']]) {
    const source = workflow(name)
    const render = github => source.concurrency.group.replace(/\$\{\{(.*?)\}\}/g,
      (_, expression) => String(evaluate(expression, github)))
    assert.equal(render(context('synchronize')), render(context('labeled', 'ci:all')))
    assert.notEqual(render(context('synchronize')), render(context('labeled', 'documentation')))
    for (const job of ['changes', summary]) {
      assert.equal(evaluate(source.jobs[job].if, context('synchronize')), true)
      assert.equal(evaluate(source.jobs[job].if, context('labeled', 'documentation')), false)
    }
  }
})
