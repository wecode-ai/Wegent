import {
  IntegrationError,
  type Binding,
  type Installed,
  type IntegrationDevice,
  type State,
} from './contract'

export type ProgramRequest = <T>(
  op: string,
  signal: AbortSignal,
  body?: State,
  binding?: Installed
) => Promise<T>
type Store = Pick<
  IntegrationDevice,
  | 'list'
  | 'get'
  | 'save'
  | 'remove'
  | 'checkpoint'
  | 'finish'
  | 'links'
  | 'commit'
  | 'receipts'
  | 'receipt'
  | 'postResult'
  | 'deliver'
  | 'approveMcp'
  | 'revokeMcp'
  | 'authorizeMcp'
  | 'watching'
  | 'watch'
>

/** Both hosts use identical revision references, receipt rules, and bounded index lookups. */
export function programStore(rpc: ProgramRequest): Store {
  // A page of 512 hashed keys and 128-character IDs fits under the 2 MiB
  // bridge limit even if every character in a returned ID requires escaping.
  async function lookup<T>(
    op: 'links' | 'receipts',
    binding: Installed,
    values: unknown[],
    signal: AbortSignal
  ) {
    const results: Record<string, T> = {}
    for (let offset = 0; offset < values.length; offset += 512) {
      signal.throwIfAborted()
      const page = values.slice(offset, offset + 512)
      const rows = await rpc<Record<string, T>>(
        op,
        signal,
        op === 'links' ? { keys: page } : { events: page },
        binding
      )
      Object.assign(results, rows)
    }
    return results
  }
  return {
    authorizeMcp: (id, endpoint, authorization, signal) =>
      rpc('authorizeMcp', signal, { id, endpoint, authorization }),
    approveMcp: (id, ref, tools, signal) => rpc('approveMcp', signal, { id, ref, tools }),
    revokeMcp: (id, ref, signal) => rpc('revokeMcp', signal, { id, ref }),
    list: (signal, query) => rpc('list', signal, query),
    get: (binding, signal) => rpc('get', signal, {}, binding),
    async save(binding, signal) {
      const publication = crypto.randomUUID()
      try {
        return await rpc<Binding>('save', signal, { ...binding, publication }, binding)
      } catch (error) {
        signal.throwIfAborted()
        if (
          error instanceof IntegrationError &&
          !['offline', 'deviceUnavailable', 'storage', 'limit'].includes(error.code)
        )
          throw error
        // A lost reply does not imply a failed publication. Verify this exact write without repeating it.
        try {
          return await rpc<Binding>('get', signal, { checkPublication: publication }, binding)
        } catch {
          signal.throwIfAborted()
          throw new IntegrationError('saveUncertain')
        }
      }
    },
    remove: (binding, signal) => rpc('remove', signal, {}, binding),
    links: (binding, keys, signal) => lookup('links', binding, keys, signal),
    checkpoint: (binding, signal, begin) => rpc('checkpoint', signal, { begin }, binding),
    finish: (binding, signal, report, state) => rpc('finish', signal, { report, state }, binding),
    receipt: (binding, id, key, signal) =>
      rpc('receipt', signal, { payload: { id, key } }, binding),
    postResult: (binding, id, key, signal) =>
      rpc('postResult', signal, { payload: { id, key } }, binding),
    commit: (binding, updates, signal) => rpc('commit', signal, { updates }, binding),
    receipts: (binding, events, signal) => lookup('receipts', binding, events, signal),
    async deliver(binding, payload, signal, reviewed, keepPage) {
      try {
        await rpc('deliver', signal, { payload, reviewed, ...(keepPage && { keepPage }) }, binding)
      } catch (error) {
        signal.throwIfAborted()
        if (
          error instanceof IntegrationError &&
          [
            'permission',
            'conflict',
            'changed',
            'browserBlocked',
            'browserAccount',
            'deviceCapability',
            'arguments',
            'limit',
          ].includes(error.code)
        )
          throw error
        if (reviewed === 'decline') throw new IntegrationError('commit')
        throw new IntegrationError('unconfirmed', payload.eventId)
      }
    },
    watching: (binding, interval, signal) => rpc('watching', signal, { interval }, binding),
    watch: (binding, interval, signal) => rpc('watch', signal, { interval }, binding),
  }
}

export function address(binding?: Installed) {
  return { id: binding?.definition.id, revision: binding?.revision }
}
