const status = document.querySelector('#runtime-status')
const details = document.querySelector('#details')
const reloadButton = document.querySelector('#reload-dsh')
const overlay = document.querySelector('#runtime-overlay')
const runtimeCard = document.querySelector('.runtime-card')
const copyButton = document.querySelector('#copy-diagnostics')
const logsButton = document.querySelector('#open-logs')
const recovery = new URLSearchParams(window.location.search).get('recovery') === '1'
const requestedIpcTimeoutMs = Number(
  new URLSearchParams(window.location.search).get('ipcTimeoutMs')
)
const IPC_TIMEOUT_MS =
  Number.isInteger(requestedIpcTimeoutMs) && requestedIpcTimeoutMs > 0
    ? requestedIpcTimeoutMs
    : 15_000
const chinese = navigator.language.startsWith('zh')
const copy = chinese
  ? {
      title: 'Wework 恢复中心',
      retry: '重试启动',
      diagnostics: '复制诊断信息',
      logs: '打开日志目录',
      ready: '运行时已就绪',
      starting: '正在初始化 Core DSH…',
      failed: '运行时暂不可用',
      unknown: '未知错误',
      stateFailed: '无法读取运行时状态',
      stateTimeout: '读取运行时状态超时，请重试',
      retryFailed: '重试失败',
      retryTimeout: '重试启动超时，请稍后再试',
      copyFailed: '复制失败',
      logsFailed: '无法打开日志',
    }
  : {
      title: 'Wework Recovery Center',
      retry: 'Retry startup',
      diagnostics: 'Copy diagnostics',
      logs: 'Open log folder',
      ready: 'Runtime is ready',
      starting: 'Starting Core DSH…',
      failed: 'Runtime is unavailable',
      unknown: 'Unknown error',
      stateFailed: 'Could not read runtime status',
      stateTimeout: 'Reading runtime status timed out. Try again.',
      retryFailed: 'Retry failed',
      retryTimeout: 'Retry startup timed out. Please try again.',
      copyFailed: 'Copy failed',
      logsFailed: 'Could not open logs',
    }
reloadButton.textContent = copy.retry
copyButton.textContent = copy.diagnostics
logsButton.textContent = copy.logs
if (recovery) {
  document.querySelector('h1').textContent = copy.title
  copyButton.hidden = false
  logsButton.hidden = false
}

async function refreshState() {
  try {
    const state = await withIpcTimeout(() => window.weworkElectron.getRuntimeState())
    overlay.dataset.phase = state.phase
    const failed = state.phase === 'failed'
    runtimeCard.hidden = !failed
    status.textContent = state.ready
      ? copy.ready
      : state.phase === 'failed'
        ? `${copy.failed}: ${state.error || copy.unknown}`
        : copy.starting
    details.textContent = JSON.stringify(state, null, 2)
    details.hidden = state.phase !== 'failed'
    reloadButton.textContent = copy.retry
    reloadButton.hidden = state.phase !== 'failed'
    reloadButton.disabled = false
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError'
    overlay.dataset.phase = 'failed'
    runtimeCard.hidden = false
    status.textContent = timedOut
      ? copy.stateTimeout
      : `${copy.stateFailed}: ${error instanceof Error ? error.message : String(error)}`
    details.hidden = false
    details.textContent = error instanceof Error ? error.stack || error.message : String(error)
    reloadButton.textContent = copy.retry
    reloadButton.hidden = false
    reloadButton.disabled = false
  }
}

function withIpcTimeout(operation) {
  let timer = 0
  return Promise.race([
    Promise.resolve().then(operation),
    new Promise((_resolve, reject) => {
      timer = window.setTimeout(() => {
        const error = new Error('Startup recovery request timed out')
        error.name = 'TimeoutError'
        reject(error)
      }, IPC_TIMEOUT_MS)
    }),
  ]).finally(() => {
    if (timer) window.clearTimeout(timer)
  })
}

reloadButton.addEventListener('click', async () => {
  if (reloadButton.disabled) return
  reloadButton.disabled = true
  try {
    await withIpcTimeout(() => window.weworkElectron.reloadDsh())
  } catch (error) {
    status.textContent =
      error?.name === 'TimeoutError'
        ? copy.retryTimeout
        : `${copy.retryFailed}: ${error instanceof Error ? error.message : String(error)}`
    reloadButton.disabled = false
    return
  }
  await refreshState()
})

copyButton.addEventListener('click', () => {
  void window.weworkElectron.copyStartupDiagnostics().catch(error => {
    status.textContent = `${copy.copyFailed}: ${error instanceof Error ? error.message : String(error)}`
  })
})
logsButton.addEventListener('click', () => {
  void window.weworkElectron.openStartupLogs().catch(error => {
    status.textContent = `${copy.logsFailed}: ${error instanceof Error ? error.message : String(error)}`
  })
})

window.weworkElectron.onRuntimeChanged(refreshState)
void refreshState()
