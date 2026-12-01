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
  const ids = declaration ? [declaration[1]] : owners.get(path) ?? []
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
