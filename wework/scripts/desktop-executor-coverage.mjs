// Print all tracked Wework E2E files and their declared checkpoint registrations.
// Placement describes scheduling. Scenario-only checkpoints choose their own executor.
import { execFileSync } from 'node:child_process'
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
  console.error(`${lane}: ${entries.length} entries, ${cases.length} checkpoints, ${files.size} explicit scenario files`)
}

const owners = new Map()
for (const [id, scenario] of Object.entries(catalog.CHECKPOINT_SCENARIO_MODULES)) {
  const path = relative(root, resolve(root, desktop, scenario))
  const ids = owners.get(path) ?? []
  ids.push(id)
  owners.set(path, ids)
}

const files = execFileSync('git', ['ls-files', '-z', '--', 'wework'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0').filter(path => path && /e2e|\.spec\./i.test(path))
console.log('file\tcheckpoint\tCI placement')
for (const path of files) {
  const declaration = path.match(/^wework\/e2e\/desktop\/catalog\/(.+)\.json$/)
  const ids = declaration ? [declaration[1]] : owners.get(path) ?? []
  const placements = new Set(ids.flatMap(id => routes.get(id) ?? []))
  console.log([path, ids.join(','), [...placements].join(',')].join('\t'))
}
console.error(`${files.length} tracked files`)
