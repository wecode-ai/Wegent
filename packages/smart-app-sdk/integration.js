/**
 * Optional helpers for the project program protocol. A plain default export
 * accepting { call, browser, run, project, state } can return the same JSON without this SDK.
 */
export function defineIntegration(run) {
  return async ({ call, state, project, browser, run: execution }) => {
    // Preserve duplicate keys for the host's whole-plan validation.
    const issues = []
    const data = []
    const actions = []
    const next = new Map(Object.entries(state))
    const read = (id, args = {}) => call('sources.read', { id, args })
    const generate = (instruction, input, options) =>
      call('model.generate', { instruction, input, cache: options?.cache })
    const get = (collection, key) => call('data.get', { collection, key })
    const result = await run({
      call,
      run: execution,
      browser,
      project,
      async debug(label, value) {
        if (execution.mode === 'preview') await call('debug.inspect', { label, value })
      },
      sources: {
        read,
        async *pages(id, first, nextPage) {
          let args = first
          const visited = new Set()
          while (args != null) {
            const key = JSON.stringify(args)
            if (visited.has(key)) throw new RangeError('Repeated cursor')
            visited.add(key)
            const page = await read(id, args)
            yield page
            args = await nextPage(page, args)
          }
        },
      },
      model: {
        generate,
        async json(instruction, input, options) {
          const answer = (await generate(instruction, input, options)).trim()
          const fenced = /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(answer)
          return JSON.parse(fenced ? fenced[1] : answer)
        },
      },
      issues: {
        get: key => call('issues.get', { key }),
        upsert: (key, fields) => {
          issues.push({ ...fields, key })
        },
      },
      data: {
        get,
        async upsert(collection, key, update) {
          const previous = await get(collection, key)
          const value = typeof update === 'function' ? await update(previous?.value) : update
          data.push({ collection, key, value, revision: previous?.revision ?? 0 })
        },
        claim: (collection, key, signature, output, options) =>
          call('data.claim', { collection, key, signature, output, detail: options?.detail }),
        put: (collection, key, value, revision = 0, options) => {
          data.push({
            collection,
            key,
            value,
            revision,
            newerBy: options?.newerBy,
            issueKey: options?.issueKey,
          })
        },
      },
      actions: {
        status: (id, key) => call('actions.status', { id, key }),
        result: (id, key) => call('actions.result', { id, key }),
        propose: (id, key, body) => {
          actions.push({ id, key, body })
        },
      },
      state: {
        get: key => next.get(key),
        changed(key, fingerprint) {
          if (next.get(key) === fingerprint) return false
          next.set(key, fingerprint)
          return true
        },
        set: (key, value) => {
          next.set(key, value)
        },
        delete: key => {
          next.delete(key)
        },
      },
    })
    return {
      issues,
      data,
      actions,
      ...(result?.incomplete === undefined
        ? { state: Object.fromEntries(next) }
        : { incomplete: result.incomplete }),
    }
  }
}
