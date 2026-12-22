import { recoverable, IntegrationError, type RunMode } from './contract'
import variant from '@jitl/quickjs-singlefile-browser-release-sync'
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core'

export interface Input {
  run: { mode: RunMode; revision: number }
  project: {
    id: string
    name: string
    statuses: string[]
    model: boolean
    now: number
    modelLabel?: string
    file?: unknown
  }
  state: Record<string, unknown>
}
export type Request = (method: string, params: unknown) => Promise<unknown>

// Only JSON crosses the VM boundary. The guest has no native callbacks,
// module loader, DOM, environment, disk, timers or network.
const bootstrap = `
;(() => {
  const pending = new Map()
  const queue = []
  let id = 0
  const errors = new WeakMap()
  const call = (method, params) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    queue.push({ id, method, params })
  })
  // The same primitives are available in plain JS and bundled programs.
  const browser = id => {
    const step = (action, args = {}) => call('browser.' + action, { id, ...args })
    return {
      goto: url => step('goto', { url }),
      get: url => step('get', { url }),
      watch: url => step('watch', { url }),
      response: () => step('response'),
      inspect: () => step('inspect'),
      text: (selector = 'body') => step('text', { selector }),
      html: (selector = 'body') => step('html', { selector }),
      queryAll: (selector, children) => step('queryAll', { selector, children }),
      waitFor: condition => step('waitFor', typeof condition === 'string' ? { selector: condition } : { selector: condition.selector, text: condition.text }),
      click: target => step('click', { target }),
      fill: (target, text) => step('fill', { target, text }),
      select: (target, text) => step('select', { target, text }),
      scroll: (pixels, selector) => step('scroll', { pixels, selector }),
      close: () => step('close'),
    }
  }
  const deliver = message => {
    const promise = pending.get(message.id)
    if (message.error) {
      const error = Object.assign(new Error(message.error.code), message.error)
      errors.set(error, message.id)
      promise.reject(error)
    } else promise.resolve(message.value)
    pending.delete(message.id)
  }
  return text => {
    if (text) {
      const message = JSON.parse(text)
      if (message.start) {
        Promise.resolve().then(() => projectProgram({ ...message.start, call, browser }))
          .then(result => queue.push({ result }), error => {
            let name, stack
            try {
              name = error?.name
              stack = String(error?.stack ?? '').slice(0, 2048)
            } catch {}
            queue.push({ failed: true, request: errors.get(error), name, stack })
          })
      } else if (Array.isArray(message)) message.forEach(deliver)
      else deliver(message)
    }
    if (queue[0]?.method === 'sources.read' && queue[1]?.method === 'sources.read')
      return JSON.stringify([queue.shift(),queue.shift()])
    return JSON.stringify(queue.shift() ?? null)
  }
})()
`

// Only fixed exception categories and source coordinates may leave the interpreter.
function diagnostic(name: unknown, stack: unknown) {
  const category =
    typeof name === 'string' && /^(Syntax|Reference|Type|Range|URI|Eval|Input)Error$/.test(name)
      ? name
      : ''
  const points: string[] = []
  if (typeof stack === 'string') {
    for (const match of stack.matchAll(/integration\.js:(\d{1,6})(?::(\d{1,6}))?/g)) {
      const line = Number(match[1]) - 1
      if (line > 0) points.push('L' + line + (match[2] ? ':' + match[2] : ''))
      // Input guards are shared. Include the guard's caller without revealing its inputs.
      if (points.length === (category === 'InputError' ? 3 : 1)) break
    }
  }
  return new IntegrationError(
    'program',
    [category, ...points].filter(Boolean).join(' ') || undefined
  )
}

function unwrap(result: ReturnType<QuickJSContext['evalCode']>, vm?: QuickJSContext) {
  if (result.error) {
    try {
      if (vm) {
        const name = vm.getProp(result.error, 'name').consume(handle => vm.getString(handle))
        const stack = vm.getProp(result.error, 'stack').consume(handle => vm.getString(handle))
        throw diagnostic(name, stack)
      }
      throw new IntegrationError('program')
    } finally {
      result.error.dispose()
    }
  }
  return result.value
}

function exchange(vm: QuickJSContext, bridge: QuickJSHandle, input: string) {
  const message = vm.newString(input)
  try {
    const output = unwrap(vm.callFunction(bridge, vm.undefined, message))
    try {
      if (vm.typeof(output) !== 'string') throw new Error('program')
      const text = vm.getString(output)
      if (text.length > 2 * 1024 * 1024) throw new Error('limit')
      return JSON.parse(text)
    } finally {
      output.dispose()
    }
  } finally {
    message.dispose()
  }
}

function drain(vm: QuickJSContext) {
  const jobs = vm.runtime.executePendingJobs(8192)
  if (jobs.error) {
    jobs.error.dispose()
    throw new Error('program')
  }
  if (jobs.value === 8192) throw new Error('limit')
}

async function run(vm: QuickJSContext, program: string, input: Input, request: Request) {
  let remaining = 2000
  let start = performance.now()
  vm.runtime.setInterruptHandler(() => performance.now() - start > remaining)
  const bridge = unwrap(
    vm.evalCode('const projectProgram = (\n' + program + '\n)\n' + bootstrap, 'integration.js', {
      type: 'global',
    }),
    vm
  )
  try {
    const failures = new Map<number, IntegrationError>()
    const respond = async ({
      id,
      method,
      params,
    }: {
      id: number
      method: string
      params: unknown
    }) => {
      try {
        return { id, value: await request(method, params) }
      } catch (error) {
        if (!recoverable(error)) throw error
        failures.set(id, error)
        return { id, error: { code: error.code, source: error.source } }
      }
    }
    let reply = JSON.stringify({ start: input })
    let calls = 0
    while (true) {
      const queued = exchange(vm, bridge, reply)
      drain(vm)
      const message = queued ?? exchange(vm, bridge, '')
      if (message?.failed && failures.has(message.request)) throw failures.get(message.request)
      if (!message || message.failed) throw diagnostic(message?.name, message?.stack)
      if (Object.hasOwn(message, 'result')) return message.result as unknown
      // Only adjacent, already-issued source reads can overlap. Deliver results in
      // request order and count both calls. Claims, browser steps and writes stay serial.
      const pair = Array.isArray(message)
      const requests = pair ? message : [message]
      if (
        (pair && requests.length !== 2) ||
        requests.some(
          row =>
            !Number.isSafeInteger(row?.id) ||
            typeof row.method !== 'string' ||
            (pair && row.method !== 'sources.read')
        )
      )
        throw new Error('program')
      remaining -= performance.now() - start
      calls += requests.length
      if (remaining <= 0 || calls > 128) throw new Error('limit')
      reply = JSON.stringify(
        pair ? await Promise.all(requests.map(respond)) : await respond(message)
      )
      start = performance.now()
    }
  } finally {
    bridge.dispose()
  }
}

export async function evaluate(program: string, input: Input, request: Request) {
  const engine = await newQuickJSWASMModuleFromVariant(variant)
  const vm = engine.newContext()
  vm.runtime.setMemoryLimit(32 * 1024 * 1024)
  vm.runtime.setMaxStackSize(512 * 1024)
  try {
    return await run(vm, program, input, request)
  } finally {
    vm.dispose()
  }
}
