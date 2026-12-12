import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// A byte-preserving JSON-lines relay around the real, isolated Codex binary.
// Hold or interrupt an original transport delivery without synthesizing a reply.
const [binary, directory, ...command] = process.argv.slice(2)
const faultFork = command[0] === '--fork-disconnect'
const args = faultFork ? command.slice(1) : command
const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'inherit'] })
const pending = new Map()
const timers = new Set()
let input
let disconnecting = false

function whenReleased(deliver) {
  const timer = setInterval(() => {
    if (!existsSync(join(directory, 'released'))) return
    clearInterval(timer)
    timers.delete(timer)
    deliver()
  }, 10)
  timers.add(timer)
}

function disconnectBeforeNativeFork({ id, method, params }) {
  if (method !== 'thread/fork' || !params?.lastTurnId) return false
  try {
    renameSync(join(directory, 'armed'), join(directory, 'claimed'))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  // The Executor has sent the request to this relay, which has not written it
  // to Codex. Stop the real child so the Executor gets its normal EOF outcome.
  writeFileSync(
    join(directory, 'held.tmp'),
    JSON.stringify({ method, id, threadId: params.threadId, lastTurnId: params.lastTurnId })
  )
  renameSync(join(directory, 'held.tmp'), join(directory, 'held.json'))
  whenReleased(() => child.kill())
  return true
}

if (!args.includes('app-server')) {
  process.stdin.pipe(child.stdin)
  child.stdout.pipe(process.stdout)
} else {
  input = createInterface({ input: process.stdin })
    .on('line', line => {
      if (disconnecting) return
      if (faultFork) {
        disconnecting =
          line.includes('"thread/fork"') && disconnectBeforeNativeFork(JSON.parse(line))
        if (disconnecting) return
      } else {
        const request = JSON.parse(line)
        if (request.id !== undefined && request.method)
          pending.set(String(request.id), request.method)
      }
      child.stdin.write(`${line}\n`)
    })
    .on('close', () => child.stdin.end())

  createInterface({ input: child.stdout }).on('line', line => {
    if (faultFork) {
      process.stdout.write(`${line}\n`)
      return
    }
    const response = JSON.parse(line)
    const method = pending.get(String(response.id))
    pending.delete(String(response.id))
    const armed = join(directory, 'armed')
    const rule = existsSync(armed) ? JSON.parse(readFileSync(armed, 'utf8')) : null
    const matches =
      rule?.kind === 'overload-terminal'
        ? response.method === 'turn/completed' && response.params?.turn?.status === 'failed'
        : rule?.kind === 'model-list' && method === 'model/list'
    if (!matches) {
      process.stdout.write(`${line}\n`)
      return
    }
    renameSync(armed, join(directory, 'claimed'))
    writeFileSync(
      join(directory, 'held.tmp'),
      JSON.stringify({
        method,
        id: response.id,
        notification: response.method,
        turnId: response.params?.turn?.id,
        status: response.params?.turn?.status,
        capturedAt: Date.now(),
        modelIds: (response.result?.data ?? []).map(model => model.id),
      })
    )
    renameSync(join(directory, 'held.tmp'), join(directory, 'held.json'))
    whenReleased(() => process.stdout.write(`${line}\n`))
  })
}

child.once('error', error => {
  console.error(error.message)
  process.exitCode = 1
})
child.once('close', (code, signal) => {
  for (const timer of timers) clearInterval(timer)
  input?.close()
  process.stdin.unpipe(child.stdin)
  process.stdin.pause()
  // Let Node drain forwarded output before exiting, including large CLI catalogs.
  process.exitCode = code ?? (signal ? 1 : 0)
})
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
