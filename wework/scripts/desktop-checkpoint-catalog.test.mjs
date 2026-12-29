import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  buildDesktopCheckpointCatalog,
  loadDesktopCheckpointCatalog,
  readDesktopCheckpointDefinitions,
} from '../e2e/desktop/checkpoint-catalog.mjs'
import { desktopCheckpointArgs, expandDesktopCheckpoints } from '../e2e/desktop/checkpoints.mjs'
import {
  measureResourceUsage,
  parseRedisUsage,
  summarizeResourceBudget,
} from '../e2e/desktop/resource-usage.mjs'
import { UPGRADE_CHECKPOINTS } from '../e2e/desktop/upgrade-suite.mjs'

const root = new URL('../../', import.meta.url)
const definitions = readDesktopCheckpointDefinitions()

test('sequential and parallel cloud scenarios never receive conflicting only modes', () => {
  const catalog = loadDesktopCheckpointCatalog()
  for (const checkpoint of ['connector-oauth']) {
    assert.ok(catalog.SCENARIO_ONLY_CHECKPOINTS.has(checkpoint))
    assert.ok(catalog.CLOUD_ONLY_CHECKPOINTS.has(checkpoint))
    assert.deepEqual(desktopCheckpointArgs(checkpoint), ['--segment', checkpoint])
    assert.deepEqual(desktopCheckpointArgs(checkpoint, 'cloud'), ['--segment', checkpoint])
  }
  const ordinaryCloud = [...catalog.CLOUD_ONLY_CHECKPOINTS].find(
    checkpoint => !catalog.SCENARIO_ONLY_CHECKPOINTS.has(checkpoint)
  )
  assert.ok(ordinaryCloud)
  assert.deepEqual(desktopCheckpointArgs(ordinaryCloud), [
    '--cloud-only',
    '--segment',
    ordinaryCloud,
  ])
  assert.deepEqual(desktopCheckpointArgs(ordinaryCloud, 'core'), ['--segment', ordinaryCloud])
  assert.throws(() => desktopCheckpointArgs(ordinaryCloud, 'unknown'), /scope must be/)
})

test('literal CI targets and segment lists resolve to retained checkpoints or groups', () => {
  const catalog = loadDesktopCheckpointCatalog()
  const known = new Set([
    'all',
    ...catalog.DESKTOP_CHECKPOINTS,
    ...catalog.PLUGIN_SEGMENTS,
    ...catalog.DESKTOP_CHECKPOINT_GROUPS.keys(),
  ])
  const directory = new URL('.github/scripts/desktop-ci/', root)
  const scripts = [
    new URL('.github/scripts/classify-wework-desktop-e2e.sh', root),
    ...readdirSync(directory)
      .filter(name => name.endsWith('.sh'))
      .map(name => new URL(name, directory)),
  ]
  for (const script of scripts) {
    const source = readFileSync(script, 'utf8')
    for (const match of source.matchAll(/select_target "(?:core|cloud|plugins):([a-z0-9-]+)"/g)) {
      assert.ok(known.has(match[1]), `${script.pathname}: ${match[1]}`)
    }
  }
  const workflow = readFileSync(new URL('.github/workflows/wework-e2e.yml', root), 'utf8')
  for (const match of workflow.matchAll(/^\s*segments\+?=,?([a-z][a-z0-9,-]*)$/gm)) {
    for (const checkpoint of match[1].split(',')) {
      assert.ok(known.has(checkpoint), `Wework E2E workflow: ${checkpoint}`)
    }
  }
})

test('HTTP cloud authorization keeps Linux browser coverage outside the Windows Core matrix', () => {
  const { ci } = loadDesktopCheckpointCatalog()
  assert.ok(ci.cloud_segments.includes('cloud-http-authorization'))
  assert.equal(ci.core_segments.includes('cloud-http-authorization'), false)
  assert.equal(
    ci.cloud_shards
      .flatMap(shard => shard.split(','))
      .filter(id => id === 'cloud-http-authorization').length,
    1
  )
  const job = JSON.parse(
    execFileSync(
      'ruby',
      [
        '-ryaml',
        '-rjson',
        '-e',
        "puts JSON.generate(YAML.load_file(ARGV[0])['jobs']['wework-desktop-cloud-e2e'])",
        '.github/workflows/wework-e2e.yml',
      ],
      { cwd: root, encoding: 'utf8' }
    )
  )
  assert.equal(job['runs-on'], 'ubuntu-latest')
  assert.ok(job.container.volumes.includes('/opt/google/chrome:/opt/google/chrome:ro'))
  assert.ok(
    job.container.volumes.includes(
      '/usr/local/share/chromedriver-linux64:/opt/wegent-e2e/chromedriver:ro'
    )
  )
  const verify = job.steps.find(
    step => step.name === 'Verify the existing external browser runtime'
  )
  const run = job.steps.find(step => step.name === 'Run Wework desktop Cloud E2E checkpoints')
  for (const checkpoint of ['cloud-http-authorization', 'connector-oauth']) {
    assert.ok(verify.if.includes(`contains(matrix.segments, '${checkpoint}')`), checkpoint)
    assert.ok(
      run.env.WEWORK_E2E_EXTERNAL_BROWSER_PREREAD.includes(
        `contains(matrix.segments, '${checkpoint}')`
      ),
      checkpoint
    )
  }
})

test('every registered checkpoint retains a real module and a CI execution owner', () => {
  const catalog = loadDesktopCheckpointCatalog()
  const ciCheckpoints = expandDesktopCheckpoints([
    ...catalog.ci.core_segments,
    ...catalog.ci.cloud_segments,
    ...catalog.ci.formal_release_segments,
    ...catalog.ci.macos_segments,
    ...UPGRADE_CHECKPOINTS,
  ])
  for (const id of catalog.DESKTOP_CHECKPOINTS) {
    if (catalog.DESKTOP_CHECKPOINT_GROUPS.has(id)) continue
    assert(ciCheckpoints.includes(catalog.DESKTOP_CHECKPOINT_CI_HOSTS.get(id) ?? id), id)
  }
  const core = new Set([
    ...catalog.ci.core_segments,
    ...expandDesktopCheckpoints(catalog.ci.core_segments),
  ])
  const cloud = new Set([
    ...catalog.ci.cloud_segments,
    ...expandDesktopCheckpoints(catalog.ci.cloud_segments),
  ])
  const crossDevice = 'stand-in-role-delegation-cross-device'
  for (const { id } of definitions.filter(entry => /^stand-in(?:-|$)/.test(entry.id))) {
    const host = catalog.DESKTOP_CHECKPOINT_CI_HOSTS.get(id) ?? id
    if (id === crossDevice) {
      assert(core.has(host), id)
      continue
    }
    assert(cloud.has(host), id)
  }
  for (const module of ['stand-in-reciprocal-delegation', 'stand-in-delegation-recovery']) {
    const targets = catalog.PATH_TARGETS.get(`wework/e2e/desktop/modules/${module}.mjs`)
    assert(targets?.includes(`core:${crossDevice}`), module)
    assert(targets.includes('cloud:stand-in-cloud'), module)
  }
  for (const [id, module] of Object.entries(catalog.CHECKPOINT_SCENARIO_MODULES)) {
    assert(existsSync(new URL(`../e2e/desktop/${module}`, import.meta.url)), `${id}: ${module}`)
  }
  for (const lane of ['core', 'cloud']) {
    const assigned = catalog.ci[`${lane}_shards`].flatMap(shard => shard.split(','))
    assert.deepEqual(assigned.toSorted(), catalog.ci[`${lane}_segments`].toSorted())
    assert.equal(new Set(assigned).size, assigned.length)
  }
})

test('independent new files register runner and CI metadata without editing shared lists', () => {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-catalog-'))
  try {
    for (const id of ['new-feature-b', 'new-feature-a']) {
      writeFileSync(
        join(directory, `${id}.json`),
        JSON.stringify({
          order: 31001,
          resourceBudget: 'local',
          scenario: `./scenarios/${id}.scenario.mjs`,
          scenarioOnly: true,
          paths: ['wework/src/features/new-feature/*'],
          ci: { core: { order: 38001, shard: 3, position: 9001 } },
        })
      )
    }
    const added = readDesktopCheckpointDefinitions(pathToFileURL(`${directory}/`))
    const catalog = buildDesktopCheckpointCatalog([...definitions, ...added])
    assert.deepEqual(
      catalog.DESKTOP_CHECKPOINTS.filter(id => id.startsWith('new-feature-')),
      ['new-feature-a', 'new-feature-b']
    )
    assert.equal(
      catalog.CHECKPOINT_SCENARIO_MODULES['new-feature-a'],
      './scenarios/new-feature-a.scenario.mjs'
    )
    assert(catalog.SCENARIO_ONLY_CHECKPOINTS.has('new-feature-b'))
    const coreShard = catalog.ci.core_shards[2].split(',')
    assert.equal(coreShard.indexOf('new-feature-b'), coreShard.indexOf('new-feature-a') + 1)
    assert.ok(coreShard.includes('new-feature-a'))
    assert.deepEqual(
      catalog.PATH_TARGETS.get('wework/e2e/desktop/scenarios/new-feature-a.scenario.mjs'),
      ['core:new-feature-a']
    )
    assert.deepEqual(catalog.ADDITIONAL_PATH_TARGETS.get('wework/src/features/new-feature/*'), [
      'core:new-feature-a',
      'core:new-feature-b',
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('invalid metadata fails instead of silently omitting coverage', () => {
  const mutations = [
    [entries => entries.push(entries[0]), /duplicate desktop checkpoint/],
    [
      entries => {
        entries[0].scenarioOnly = 'true'
      },
      /Invalid checkpoint flag/,
    ],
    [
      entries => {
        entries[0].typo = true
      },
      /Unknown checkpoint field/,
    ],
    [
      entries => {
        entries[0].members = ['missing-checkpoint']
      },
      /Unknown checkpoint reference/,
    ],
    [
      entries => {
        entries.find(entry => entry.id === 'stand-in-email').ci.cloud.shard = 0
      },
      /Cloud segment missing/,
    ],
    [
      entries => {
        entries[0].ci = { typo: { order: 1 } }
      },
      /Unknown CI lane/,
    ],
    [
      entries => {
        entries[0].order = NaN
      },
      /Invalid checkpoint order/,
    ],
    [
      entries => {
        delete entries.find(entry => entry.id === 'core-task-flow').resourceBudget
      },
      /Missing resourceBudget|missing resourceBudget/,
    ],
  ]
  for (const [mutate, message] of mutations) {
    const entries = structuredClone(definitions)
    mutate(entries)
    assert.throws(() => buildDesktopCheckpointCatalog(entries), message)
  }
})

test('a child config selects its composite CI owner and hosted checkpoints select their host', () => {
  const catalog = loadDesktopCheckpointCatalog()
  assert.deepEqual(
    catalog.PATH_TARGETS.get('wework/e2e/desktop/catalog/stand-in-profile-settings.json'),
    ['cloud:stand-in-profile']
  )
  assert.deepEqual(
    catalog.PATH_TARGETS.get('wework/e2e/desktop/catalog/plugin-account-auth-dws.json'),
    ['cloud:plugin-account-auth-dws']
  )
})

function classified(path, script = '.github/scripts/classify-wework-desktop-e2e.sh') {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-classifier-'))
  try {
    // Match GitHub's file-based output protocol; child stdout can be a socket.
    const outputFile = join(directory, 'github-output')
    execFileSync('bash', [script, path], {
      cwd: root,
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
      encoding: 'utf8',
    })
    return Object.fromEntries(
      readFileSync(outputFile, 'utf8')
        .trim()
        .split('\n')
        .map(line => {
          const separator = line.indexOf('=')
          return [line.slice(0, separator), line.slice(separator + 1)]
        })
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('a feature config selects its existing shard rather than all desktop suites', () => {
  const result = classified('wework/e2e/desktop/catalog/stand-in-email.json')
  assert.deepEqual(JSON.parse(result.wework_desktop_cloud_e2e_matrix), {
    include: [{ id: 'cloud-8', name: 'Cloud / shard 8', segments: 'stand-in-email' }],
  })
  assert.equal(result.wework_desktop_core_e2e, 'false')
  assert.equal(result.wework_desktop_other_e2e, 'false')
})

test('Connector fixture and OAuth checkpoint edits select only their existing cloud host', () => {
  for (const path of [
    'wework/e2e/desktop/catalog/connector-oauth.json',
    'wework/e2e/desktop/modules/connector-account-switch.mjs',
    'wework/e2e/desktop/modules/connector-oauth-provider.mjs',
  ]) {
    const result = classified(path)
    assert.deepEqual(JSON.parse(result.wework_desktop_cloud_e2e_matrix), {
      include: [{ id: 'cloud-8', name: 'Cloud / shard 8', segments: 'connector-oauth' }],
    })
    assert.equal(result.wework_desktop_core_e2e, 'false')
    assert.equal(result.wework_desktop_other_e2e, 'false')
  }
})

test('embedded browser helper edits select the actual browser checkpoints', () => {
  for (const path of [
    'wework/e2e/desktop/modules/browser-full-control.mjs',
    'wework/e2e/desktop/scenarios/browser-annotation-regression.mjs',
    'wework/e2e/desktop/scenarios/browser-chrome-focus.mjs',
    'wework/e2e/desktop/scenarios/browser-document-exports.mjs',
    'wework/e2e/desktop/scenarios/browser-profile-boundaries.mjs',
    'wework/e2e/desktop/scenarios/browser-video-settings-regression.mjs',
  ]) {
    const result = classified(path)
    for (const [matrix, id] of [
      ['wework_desktop_core_e2e_matrix', 'core-3'],
      ['wework_desktop_cloud_e2e_matrix', 'cloud-1'],
    ]) {
      assert.ok(
        JSON.parse(result[matrix]).include.some(
          shard => shard.id === id && shard.segments.split(',').includes('embedded-browser')
        ),
        `Browser checkpoint is missing from CI for ${path} on ${id}`
      )
    }
  }
})

test('plugin cache changes retain the recovery scenario in its existing cloud shard', () => {
  for (const path of [
    'executor/crates/plugin-packages/src/services/workbench.rs',
    'executor/crates/plugin-packages/src/services/workbench_recovery.rs',
    'executor/crates/plugin-packages/src/local/capabilities/plugin_preparation.rs',
    'wework/e2e/desktop/catalog/plugin-package-integrity-recovery.json',
  ]) {
    const result = classified(path)
    const shards = JSON.parse(result.wework_desktop_cloud_e2e_matrix).include
    assert.ok(
      shards.some(
        shard =>
          shard.id === 'cloud-7' &&
          shard.segments.split(',').includes('plugin-package-integrity-recovery')
      ),
      `Plugin cache recovery is missing from CI for ${path}`
    )
  }
})

test('theme changes retain real content and auxiliary window regressions', () => {
  const result = classified('wework/dsh/ui-core-settings/src/ThemeSelector.tsx')
  const checkpoints = JSON.parse(result.wework_desktop_core_e2e_matrix).include.flatMap(shard =>
    shard.segments.split(',')
  )
  for (const id of ['window-lifecycle', 'streaming-content']) {
    assert.ok(checkpoints.includes(id), `Theme changes omit the ${id} CI checkpoint`)
  }
})

test('routing and classifier test changes select the desktop smoke checkpoints', () => {
  for (const path of [
    '.github/scripts/desktop-ci/workbench-paths.sh',
    '.github/scripts/ci-classification-tests/new-feature.sh',
  ]) {
    const desktop = classified(path)
    assert.deepEqual(
      JSON.parse(desktop.wework_desktop_core_e2e_matrix).include.map(shard => shard.segments),
      ['release-package-startup,native-lifecycle']
    )
    assert.deepEqual(
      JSON.parse(desktop.wework_desktop_cloud_e2e_matrix).include.map(shard => shard.segments),
      ['plugin-runtime-route-refresh']
    )
    const modules = classified(path, '.github/scripts/classify-ci-changes.sh')
    assert.equal(modules.wework_e2e, 'true')
  }
})

test('database counters exclude the sampler and enforce declared limits', () => {
  const before = {
    mysql: {
      processId: 1,
      lost: 0,
      digests: [
        { digest: 'a', statements: 0, rowsExamined: 0, firstTableFullScans: 0 },
        { digest: 'a', statements: 2, rowsExamined: 10, firstTableFullScans: 1 },
      ],
    },
    redis: parseRedisUsage('run_id:abc\r\n# Commandstats\r\ncmdstat_info:calls=2,usec=0\r\n', 1),
  }
  const after = {
    mysql: {
      ...before.mysql,
      digests: [
        {
          digest: 'a',
          statementPattern: 'EXECUTE SELECT ?',
          statements: 0,
          rowsExamined: 0,
          firstTableFullScans: 0,
        },
        { digest: 'a', statements: 3, rowsExamined: 14, firstTableFullScans: 2 },
        {
          digest: 'b',
          statementPattern: 'SELECT ?',
          statements: 2,
          rowsExamined: 7,
          firstTableFullScans: 0,
        },
      ],
    },
    redis: parseRedisUsage(
      'run_id:abc\r\n# Commandstats\r\ncmdstat_info:calls=3,usec=0\r\ncmdstat_get:calls=4,usec=0\r\n',
      2
    ),
  }
  const actual = measureResourceUsage(before, after)
  assert.equal(actual.mysqlStatements, 3)
  assert.equal(actual.mysqlRowsExamined, 11)
  assert.deepEqual(
    actual.digests.map(({ digest, firstTableFullScans }) => [digest, firstTableFullScans]),
    [
      ['a', 1],
      ['b', 0],
    ]
  )
  assert.equal(actual.redisCommands, 4)
  assert.deepEqual(actual.commands, { get: 4 })
  assert.deepEqual(actual.mysqlPreparedStatementDigests, {
    prepare: 0,
    execute: 1,
    deallocate: 0,
    rowsExamined: 4,
  })
  const budget = {
    mode: 'enforce',
    reason: 'Two reads over fixed fixture rows and four cache operations',
    mysqlStatements: { expected: 2, max: 2 },
    mysqlRowsExamined: { expected: 10, max: 11 },
    redisCommands: { expected: 4, max: 4 },
  }
  assert.deepEqual(summarizeResourceBudget(budget, actual, true).exceeded, ['mysqlStatements'])
  assert.throws(
    () => measureResourceUsage(after, before),
    /reset resource counter: COUNT_STAR a \(before=3, after=2\)/
  )
  assert.throws(
    () => measureResourceUsage(before, { ...after, redis: { ...after.redis, identity: 'new' } }),
    /service restarted/
  )
})
