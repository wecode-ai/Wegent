import assert from 'node:assert/strict'

import { readSnapshot, waitForSnapshot } from '../modules/process-explorer-observation.mjs'

function fixtureRow(snapshot, pid) {
  return snapshot.rows.find(row => row.pid === pid) ?? null
}

/** The process count is the last number of the summary line in every locale. */
function summaryCount(snapshot) {
  const counts = [...snapshot.summary.matchAll(/\d+/g)]
  return counts.length ? Number(counts.at(-1)[0]) : Number.NaN
}

/** Totals count running rows only; other processes may come and go during the check. */
function totalsMatchRows(snapshot) {
  return summaryCount(snapshot) === snapshot.rows.filter(row => !row.exited).length
}

/** Holds a negative observation window open; it never proves an update completed. */
function observeFor(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startObservedFixture(control, timeoutMs) {
  const { pid } = JSON.parse(await control.command('spawnProcessExplorerFixture', 'body'))
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'The fixture process has no PID')
  await waitForSnapshot(
    control,
    snapshot => fixtureRow(snapshot, pid)?.exited === false && totalsMatchRows(snapshot),
    `The forked fixture process ${pid} was not listed and counted by the explorer`,
    timeoutMs
  )
  return pid
}

export async function createDesktopScenario({ uiTimeoutMs }) {
  return {
    // Hiding and showing the explorer window must change its real visibility.
    appEnvironment: { WEWORK_E2E_BACKGROUND_WINDOW: '0' },
    async verify(control) {
      const root = '[data-testid="wework-dsh-root"]'
      await control.command(
        'waitFor',
        root + '[data-wework-dsh-slots*="process-explorer.window"]',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      const slots = JSON.parse(
        await control.command('getAttribute', root, { value: 'data-wework-dsh-slots' })
      )
      assert.ok(
        slots['wework.route']?.includes('process-explorer.window'),
        'The standalone process explorer route is missing from the active DSH profile'
      )
      await control.command('openProcessExplorer', 'body')
      try {
        // Initial Windows collection cold-starts PowerShell + CIM (up to 20s host timeout).
        const initialCollectionTimeoutMs =
          process.platform === 'win32' ? Math.max(uiTimeoutMs, 25_000) : uiTimeoutMs
        await waitForSnapshot(
          control,
          snapshot =>
            snapshot.exists &&
            snapshot.visibility === 'visible' &&
            !snapshot.testIds.includes('process-explorer-collecting') &&
            totalsMatchRows(snapshot),
          'The process explorer did not finish collecting a consistent process table',
          initialCollectionTimeoutMs
        )
        const pid = await startObservedFixture(control, uiTimeoutMs)

        await control.command('setProcessExplorerWindowHidden', 'body', { value: 'true' })
        await waitForSnapshot(
          control,
          snapshot => snapshot.visibility === 'hidden',
          'Hiding the explorer window did not hide its document',
          uiTimeoutMs
        )
        // The sample already in flight when the window was hidden may still land.
        await observeFor(1500)
        const frozen = fixtureRow(await readSnapshot(control), pid).uptime
        await observeFor(3000)
        const hidden = await readSnapshot(control)
        assert.equal(
          hidden.visibility,
          'hidden',
          'The explorer window was shown during the pause check'
        )
        assert.equal(
          fixtureRow(hidden, pid).uptime,
          frozen,
          'The explorer kept sampling while its window was hidden'
        )

        await control.command('setProcessExplorerWindowHidden', 'body', { value: 'false' })
        await waitForSnapshot(
          control,
          snapshot => {
            const row = fixtureRow(snapshot, pid)
            return (
              snapshot.visibility === 'visible' &&
              !snapshot.testIds.includes('process-explorer-collecting') &&
              row !== null &&
              !row.exited &&
              row.uptime !== frozen
            )
          },
          'Showing the explorer window did not resume sampling',
          uiTimeoutMs
        )

        await control.command('stopProcessExplorerFixture', 'body')
        // The first visible sample may reuse the table collected before hiding.
        // A new child can only be listed after a fresh process table is read.
        const exitPid = await startObservedFixture(control, uiTimeoutMs)
        await control.command('stopProcessExplorerFixture', 'body')
        await waitForSnapshot(
          control,
          snapshot => fixtureRow(snapshot, exitPid)?.exited === true && totalsMatchRows(snapshot),
          'An exited process did not linger without changing the explorer totals',
          uiTimeoutMs
        )
      } finally {
        await control.command('stopProcessExplorerFixture', 'body')
        await control.command('closeProcessExplorerWindow', 'body')
      }
    },

    diagnostics() {
      return { processExplorerLifecycle: true }
    },
  }
}
