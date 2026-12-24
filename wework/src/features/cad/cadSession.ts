import type { Request, Result } from './cad.worker'

// Limit each preview to one operation. Retain the solid briefly for consecutive exports.
export function cadSession(initial: string, receive: (result: Result, edited?: boolean) => void) {
  let content = initial
  let worker: Worker | undefined
  let deadline: number | undefined
  let idle: number | undefined
  function stop() {
    clearTimeout(deadline)
    clearTimeout(idle)
    deadline = undefined
    if (worker) {
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      worker.terminate()
      worker = undefined
    }
  }
  function fail() {
    stop()
    receive({ error: 'engine' })
  }
  function send(job: Omit<Request, 'content'>) {
    if (deadline !== undefined) return
    clearTimeout(idle)
    try {
      worker ??= new Worker(new URL('./cad.worker.ts', import.meta.url), { type: 'module' })
      worker.onerror = fail
      worker.onmessageerror = fail
      worker.onmessage = ({ data }: MessageEvent<Result>) => {
        clearTimeout(deadline)
        deadline = undefined
        if ('error' in data) stop()
        else idle = window.setTimeout(stop, 10000)
        if ('mesh' in data) content = data.content
        receive(data, Boolean(job.parameters || job.feature))
      }
      deadline = window.setTimeout(fail, 30000)
      worker.postMessage({ ...job, content })
    } catch {
      fail()
    }
  }
  return { send, stop }
}
