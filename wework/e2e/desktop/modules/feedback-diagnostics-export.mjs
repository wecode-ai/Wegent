import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { extractZipFixture } from './zip-fixtures.mjs'

const OVERSIZED_LOG = 'oversized-e2e.log'
const OVERSIZED_ROTATED_1 = 'oversized-e2e.log.1'
const OVERSIZED_ROTATED_2 = 'oversized-e2e.log.2'
const SYMLINK_LOG = 'symlink-escape.log'
const ARCHIVE_OVERSIZED = `logs/app/${OVERSIZED_LOG}`
const ARCHIVE_DIAGNOSTIC = 'logs/diagnostics/e2e-snapshot/summary.json'
const ARCHIVE_SUBPROCESS = 'logs/subprocesses/codex/e2e-codex.log'

const START_MARKER = 'OVERSIZED_START_MARKER_MUST_BE_OMITTED'
const TAIL_MARKER = 'OVERSIZED_TAIL_MARKER_PRESENT'
const SYNTHETIC_BEARER = 'synthetic-e2e-bearer-999'
const SYNTHETIC_DING_TOKEN = 'ding-e2e-secret-token-42'
const SYNTHETIC_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMSJ9.syntheticJwtSignature1234'
const SYNTHETIC_OPENAI_KEY = 'sk-e2e1234567890abcdefghijkl'
const SYNTHETIC_QUERY_SECRET = 'query-secret-77'
const SYNTHETIC_EMAIL = 'tester@example.org'

export async function verifyLocalFeedbackDiagnosticsExport(
  control,
  { electronUserDataDirectory, executorHome, uiTimeoutMs }
) {
  const logsDir = join(electronUserDataDirectory, 'logs')
  const diagDir = join(electronUserDataDirectory, 'diagnostics', 'e2e-snapshot')
  const codexLogDir = join(executorHome, 'codex', 'log')
  const oversizedPath = join(logsDir, OVERSIZED_LOG)
  const rotated1Path = join(logsDir, OVERSIZED_ROTATED_1)
  const rotated2Path = join(logsDir, OVERSIZED_ROTATED_2)
  const outsideTargetPath = join(electronUserDataDirectory, '.e2e-outside-secret.log')
  const symlinkPath = join(logsDir, SYMLINK_LOG)
  const diagFilePath = join(diagDir, 'summary.json')
  const codexLogPath = join(codexLogDir, 'e2e-codex.log')

  await mkdir(logsDir, { recursive: true })
  await mkdir(diagDir, { recursive: true })
  await mkdir(codexLogDir, { recursive: true })

  // Exceed the 5 MiB per-family tail budget so the manager tails the newest bytes without failing.
  const fillerLine = `${'E2E_LOG_FILLER_LINE_'.repeat(5)}\n`
  const fillerChunk = fillerLine.repeat(56_000)
  const tailLines = [
    `Authorization: Bearer ${SYNTHETIC_BEARER}`,
    `x-acs-dingtalk-access-token: ${SYNTHETIC_DING_TOKEN}`,
    `jwt=${SYNTHETIC_JWT} key=${SYNTHETIC_OPENAI_KEY}`,
    `url=https://api.example.com/hook?access_token=${SYNTHETIC_QUERY_SECRET}&page=1`,
    `contact=${SYNTHETIC_EMAIL} path=/Users/tester/secret-repo`,
    TAIL_MARKER,
  ].join('\n')
  await writeFile(oversizedPath, `${START_MARKER}\n${fillerChunk}${tailLines}\n`, 'utf8')
  await writeFile(rotated1Path, 'ROTATED_ONE_SHOULD_BE_SKIPPED\n'.repeat(100), 'utf8')
  await writeFile(rotated2Path, 'ROTATED_TWO_SHOULD_BE_SKIPPED\n', 'utf8')
  await writeFile(outsideTargetPath, 'OUTSIDE_SYMLINK_SECRET\n', 'utf8')
  await rm(symlinkPath, { force: true })
  await symlink(outsideTargetPath, symlinkPath)
  await writeFile(
    diagFilePath,
    JSON.stringify({ status: 'ok', contact: SYNTHETIC_EMAIL, root: '/Users/tester/diag-root' }),
    'utf8'
  )
  await writeFile(
    codexLogPath,
    `Authorization: Bearer ${SYNTHETIC_BEARER}\nworkspace=/home/tester/codex-work\nCODEX_SUBPROCESS_MARKER\n`,
    'utf8'
  )

  const extractionDirectory = await mkdtemp(
    join(electronUserDataDirectory, '.feedback-diagnostics-export-')
  )
  try {
    await control.command('navigate', 'body', { value: '/' })
    await control.command('waitFor', '[data-testid="topnav-feedback-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-note"]', {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })

    // Local-only workbench must not show the remote device selector.
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          '[data-testid="task-feedback-remote-device-select"]'
        )
      ),
      0,
      'Remote device selector should stay hidden when no cloud or remote devices exist'
    )

    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value:
        'Local diagnostics export E2E: oversized tail, diagnostics, subprocesses, and redaction.',
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-list"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', '[data-testid="task-feedback-warnings-notice"]', {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-preview-category-logs"]')
    await control.command(
      'waitFor',
      `[data-testid="task-feedback-preview-entry-${ARCHIVE_OVERSIZED}"]`,
      {
        timeoutMs: uiTimeoutMs,
      }
    )
    await control.command(
      'waitFor',
      `[data-testid="task-feedback-preview-entry-${ARCHIVE_DIAGNOSTIC}"]`,
      { timeoutMs: uiTimeoutMs }
    )
    await control.command(
      'waitFor',
      `[data-testid="task-feedback-preview-entry-${ARCHIVE_SUBPROCESS}"]`,
      { timeoutMs: uiTimeoutMs }
    )

    await control.command('clickWhenEnabled', '[data-testid="task-feedback-confirm-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-cancel-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    const exportedPath = (
      await control.command('getText', '[data-testid="task-feedback-dialog-overlay"] p.break-all')
    ).trim()
    await extractZipFixture(exportedPath, extractionDirectory)

    const manifest = JSON.parse(await readFile(join(extractionDirectory, 'manifest.json'), 'utf8'))
    assert.ok(
      manifest.warnings.some(
        warning => warning.includes(ARCHIVE_OVERSIZED) && warning.includes('truncated')
      ),
      `Expected truncation warning for ${ARCHIVE_OVERSIZED}; warnings=${JSON.stringify(manifest.warnings)}`
    )
    assert.ok(
      manifest.warnings.some(warning => warning.includes('older rotated')),
      `Expected skipped rotated file warning; warnings=${JSON.stringify(manifest.warnings)}`
    )

    const exportedOversized = await readFile(join(extractionDirectory, ARCHIVE_OVERSIZED), 'utf8')
    assert.ok(exportedOversized.startsWith('[truncated: omitted '))
    assert.ok(exportedOversized.includes(TAIL_MARKER))
    assert.equal(exportedOversized.includes(START_MARKER), false)
    for (const secret of [
      SYNTHETIC_BEARER,
      SYNTHETIC_DING_TOKEN,
      SYNTHETIC_JWT,
      SYNTHETIC_OPENAI_KEY,
      SYNTHETIC_QUERY_SECRET,
      SYNTHETIC_EMAIL,
      '/Users/tester',
    ]) {
      assert.equal(
        exportedOversized.includes(secret),
        false,
        `Exported log leaked secret pattern: ${secret}`
      )
    }
    assert.ok(exportedOversized.includes('page=1'))
    assert.ok(exportedOversized.includes('~/secret-repo'))

    await assert.rejects(stat(join(extractionDirectory, `logs/app/${OVERSIZED_ROTATED_2}`)), {
      code: 'ENOENT',
    })
    await assert.rejects(stat(join(extractionDirectory, `logs/app/${SYMLINK_LOG}`)), {
      code: 'ENOENT',
    })

    const exportedDiag = await readFile(join(extractionDirectory, ARCHIVE_DIAGNOSTIC), 'utf8')
    assert.equal(exportedDiag.includes(SYNTHETIC_EMAIL), false)
    assert.ok(exportedDiag.includes('[REDACTED_EMAIL]'))
    assert.ok(exportedDiag.includes('~/diag-root'))

    const exportedSubprocess = await readFile(join(extractionDirectory, ARCHIVE_SUBPROCESS), 'utf8')
    assert.ok(exportedSubprocess.includes('CODEX_SUBPROCESS_MARKER'))
    assert.equal(exportedSubprocess.includes(SYNTHETIC_BEARER), false)
    assert.ok(exportedSubprocess.includes('~/codex-work'))

    const redactionReport = JSON.parse(
      await readFile(join(extractionDirectory, 'redaction-report.json'), 'utf8')
    )
    for (const rule of ['jwt', 'prefixedKeys', 'querySecrets', 'emails', 'homePaths']) {
      assert.ok(redactionReport.rules.includes(rule), `redaction-report.json omitted rule ${rule}`)
    }

    await control.command('clickWhenEnabled', '[data-testid="task-feedback-cancel-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    console.log(
      '[desktop-e2e] PASS local feedback diagnostics: oversized tail, rotated budget, diagnostics, subprocesses and redaction'
    )
  } finally {
    await rm(extractionDirectory, { recursive: true, force: true })
    await rm(oversizedPath, { force: true })
    await rm(rotated1Path, { force: true })
    await rm(rotated2Path, { force: true })
    await rm(symlinkPath, { force: true })
    await rm(outsideTargetPath, { force: true })
    await rm(diagDir, { recursive: true, force: true })
    await rm(codexLogPath, { force: true })
  }
}
