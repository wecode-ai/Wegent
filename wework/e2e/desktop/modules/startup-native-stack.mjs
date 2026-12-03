import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

/** Inspect only the failed probe's synthetic child, before its cleanup. */
export async function captureStartupNativeStack(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'linux' && process.platform !== 'darwin') return
  let command = process.platform === 'linux' ? 'gdb' : '/usr/bin/sample'
  const args =
    process.platform === 'linux'
      ? [
          '--quiet',
          '--nx',
          '--batch',
          '-ex',
          'set pagination off',
          '-ex',
          'set debuginfod enabled off',
          '-ex',
          'set print frame-arguments none',
          '-ex',
          'thread apply all bt',
          '-p',
          String(child.pid),
        ]
      : [String(child.pid), '1', '-file', '/dev/stdout']
  if (process.platform === 'linux' && process.getuid?.() !== 0) {
    args.unshift('-n', command)
    command = 'sudo'
  }
  try {
    const { stdout, stderr } = await promisify(execFile)(command, args, {
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    console.error('Isolated startup native stack:', stdout, stderr)
  } catch (error) {
    console.error('Isolated startup native stack unavailable:', {
      code: error.code,
      stdout: error.stdout,
      stderr: error.stderr,
    })
  }
}

// Inspector requests need a responsive event loop. Sample the owned Electron
// processes directly when command delivery and renderer diagnostics stall.
export async function captureCommandDeliveryStacks(app) {
  if (!app?.pid || app.exitCode !== null) return
  if (process.platform === 'win32') {
    // Target enumeration timed out in the host before the renderer profiler could attach.
    const debuggerRoot = process.env['ProgramFiles(x86)']
    if (!debuggerRoot) return
    const debuggerPath = join(debuggerRoot, 'Windows Kits', '10', 'Debuggers', 'x64', 'cdb.exe')
    try {
      const { stdout } = await promisify(execFile)(
        debuggerPath,
        ['-pv', '-p', String(app.pid), '-c', '~* k 24;qd'],
        { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
      )
      console.error('Electron command delivery native stack:', app.pid, stdout)
    } catch (error) {
      console.error('Windows host stack sampling unavailable:', error.code, error.stdout)
    }
    return
  }
  if (process.platform !== 'darwin') return
  try {
    const { stdout } = await promisify(execFile)('/bin/ps', ['-axo', 'pid=,ppid=,args='])
    const renderers = stdout.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      return Number(match?.[2]) === app.pid && /(?:^|\s)--type=renderer(?:\s|$)/.test(match[3])
        ? [Number(match[1])]
        : []
    })
    await Promise.all([app.pid, ...renderers].map(pid => sampleMacProcess(pid)))
  } catch (error) {
    console.error('Electron command delivery stack sampling unavailable:', error.message)
  }
}

async function sampleMacProcess(pid) {
  const { stdout } = await promisify(execFile)('/usr/bin/sample', [String(pid), '1', '-file', '/dev/stdout'], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  })
  console.error('Electron command delivery native stack:', pid, stdout)
}
