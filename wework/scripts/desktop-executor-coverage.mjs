// Print all tracked Wework E2E files and their declared checkpoint registrations.
// Placement describes scheduling. Scenario-only checkpoints choose their own executor.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadDesktopCheckpointCatalog } from '../e2e/desktop/checkpoint-catalog.mjs'
import { expandDesktopCheckpoints } from '../e2e/desktop/checkpoints.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const desktop = 'wework/e2e/desktop'
const catalog = loadDesktopCheckpointCatalog()
const lanes = Object.entries(catalog.ci).filter(([lane]) => lane.endsWith('_segments'))
const routes = new Map()
for (const [lane, entries] of lanes) {
  const cases = expandDesktopCheckpoints(entries)
  const files = new Set()
  for (const id of cases) {
    const placements = routes.get(id) ?? []
    placements.push(lane)
    routes.set(id, placements)
    const scenario = catalog.CHECKPOINT_SCENARIO_MODULES[id]
    if (scenario) files.add(scenario)
  }
  console.error(
    `${lane}: ${entries.length} entries, ${cases.length} checkpoints, ${files.size} explicit scenario files`
  )
}

const owners = new Map()
for (const [id, scenario] of Object.entries(catalog.CHECKPOINT_SCENARIO_MODULES)) {
  const path = relative(root, resolve(root, desktop, scenario))
  const ids = owners.get(path) ?? []
  ids.push(id)
  owners.set(path, ids)
}

const files = execFileSync('git', ['ls-files', '-z', '--', 'wework', '.github', 'docker'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(path =>
    path.startsWith('wework/')
      ? /e2e|\.spec\.|^wework\/playwright\.config\.ts$/i.test(path)
      : /wework.*e2e|e2e.*wework/i.test(path)
  )
const ledger = readFileSync(
  resolve(root, 'docs/zh/wework/developer-guide/executor-e2e-coverage.md'),
  'utf8'
)
const decisions = new Map()
const rows = ledger.matchAll(/^\| `([^`]+)` \| ([^|]+?) \| (.+?) \|$/gm)
for (const [, path, decision, reason] of rows) {
  if (decisions.has(path)) throw new Error(`Duplicate review for ${path}`)
  decisions.set(path, { decision, reason })
}
console.log('file\tcheckpoint\tCI placement\tcloud review\tevidence')
for (const path of files) {
  const declaration = path.match(/^wework\/e2e\/desktop\/catalog\/(.+)\.json$/)
  const ids = declaration ? [declaration[1]] : (owners.get(path) ?? [])
  const placements = new Set(ids.flatMap(id => routes.get(id) ?? []))
  const review = decisions.get(path)
  if (!review) throw new Error(`Missing executor review for ${path}`)
  decisions.delete(path)
  console.log(
    [path, ids.join(','), [...placements].join(','), review.decision, review.reason].join('\t')
  )
}
if (decisions.size) throw new Error(`Stale review paths: ${[...decisions.keys()].join(', ')}`)
console.error(`${files.length} tracked files`)

const scenarioDirectory = desktop + '/scenarios/'
const pendingScenarios = new Set(
  files
    .filter(path => path.startsWith(scenarioDirectory))
    .map(path => path.slice(scenarioDirectory.length))
)
for (const range of ['a-h', 'i-p', 'q-z']) {
  const audit = readFileSync(
    resolve(root, 'docs/zh/wework/developer-guide/audit-' + range + '-executor.md'),
    'utf8'
  )
  for (const [, name] of audit.matchAll(/^\| `([^`]+)` \|/gm)) {
    if (!pendingScenarios.delete(name))
      throw new Error('Unexpected or duplicate scenario audit: ' + name)
  }
}
if (pendingScenarios.size)
  throw new Error('Missing scenario audits: ' + [...pendingScenarios].join(', '))

const storyTable = ledger.split('## 已追踪到执行断言的用户故事\n')[1].split('\n## ')[0]
const stories = storyTable
  .split('\n')
  .filter(line => line.startsWith('| '))
  .slice(2)
const storyTitles = new Set()
const trackedFiles = new Set(files)
const executorCases = { local: [], cloud: [] }
for (const row of stories) {
  const [story, , , checkpoint, local, cloud] = row
    .slice(1, -1)
    .split('|')
    .map(cell => cell.trim())
  if (storyTitles.has(story)) throw new Error(`Duplicate user story: ${story}`)
  storyTitles.add(story)
  if (!routes.has(checkpoint)) throw new Error(`Unscheduled checkpoint for ${story}: ${checkpoint}`)
  for (const [executor, entry] of Object.entries({ local, cloud })) {
    if (entry === '待核对' || entry === '云端专属') continue
    const match = /^`((?:modules|scenarios)\/[^`]+\.mjs)`$/.exec(entry)
    if (!match || !trackedFiles.has(`${desktop}/${match[1]}`)) {
      throw new Error(`Missing ${executor} entry for ${story}: ${entry}`)
    }
    executorCases[executor].push(match[1])
  }
}
for (const [executor, entries] of Object.entries(executorCases)) {
  console.error(
    `${executor}: ${entries.length} traced user stories, ${new Set(entries).size} entry files`
  )
}

if (process.argv.includes('--by-file')) {
  const counts = new Map()
  for (const [executor, entries] of Object.entries(executorCases)) {
    for (const entry of entries) {
      const row = counts.get(entry) ?? { local: 0, cloud: 0 }
      row[executor] += 1
      counts.set(entry, row)
    }
  }
  console.error('entry file\tlocal stories\tcloud stories')
  for (const entry of [...counts.keys()].sort()) {
    const { local, cloud } = counts.get(entry)
    console.error([entry, local, cloud].join('\t'))
  }
}

// Platform E2E also exercises device APIs from Web, Python, and CI callers.
const allPaths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split(
  '\0'
)
const platformWorkflow = readFileSync(resolve(root, '.github/workflows/e2e-tests.yml'), 'utf8')
const desktopFiles = new Set(files)
const workflowTests = new Set(
  [...platformWorkflow.matchAll(/\b(tests\/[\w./-]+\.py)\b/g)].map(match => match[1])
)
const externalFiles = allPaths.filter(
  path =>
    path &&
    !path.startsWith('wework/') &&
    !path.startsWith('docs/') &&
    !desktopFiles.has(path) &&
    (/e2e|playwright|\.spec\./i.test(path) ||
      (path.startsWith('backend/') && workflowTests.has(path.slice('backend/'.length))) ||
      ((path.startsWith('.github/scripts/') || path.startsWith('scripts/')) &&
        platformWorkflow.includes(path)))
)
const externalAudit = readFileSync(
  resolve(root, 'docs/zh/wework/developer-guide/platform-test-inventory.md'),
  'utf8'
)
const externalRows = new Set()
for (const [, path] of externalAudit.matchAll(/^\| `([^`]+)` \|/gm)) {
  if (externalRows.has(path)) throw new Error('Duplicate platform audit: ' + path)
  externalRows.add(path)
}
for (const path of externalFiles) {
  if (!externalRows.delete(path)) throw new Error('Missing platform audit: ' + path)
}
if (externalRows.size) throw new Error('Stale platform audit: ' + [...externalRows].join(', '))
console.error(externalFiles.length + ' external platform test and support files')
