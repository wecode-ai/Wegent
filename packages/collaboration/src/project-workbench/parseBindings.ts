import type { WorkbenchParams } from './client'

function identifier(value: string, max = 128) {
  if (
    !value.length ||
    value.length > max ||
    !/^[A-Za-z0-9_.:-]+$/.test(value) ||
    /^(?:__proto__|prototype|constructor|password|token|secret|authorization|api[_.-]?key)$/i.test(
      value,
    ) ||
    /^(?:sk-|gh[pousr]_|eyJ[A-Za-z0-9_-]+\.)/.test(value)
  )
    throw new Error('INVALID_BINDING')
  return value
}

// Only public identifiers cross the installation boundary. The server owns authentication.
export function invocationBindings(
  form: FormData,
  approved: string[],
): WorkbenchParams {
  const bindings: WorkbenchParams = {}
  if (approved.includes('agents.invoke')) {
    const text = String(form.get('agentIds') ?? '').trim()
    if (text)
      bindings.agentIds = [
        ...new Set(
          text.split(/[\s,，]+/).map((value) => identifier(value, 64)),
        ),
      ]
  }
  if (approved.includes('connectors.invoke')) {
    const entries = form.getAll('connection')
    const operations = form.getAll('operation')
    const tools = form.getAll('tool')
    const connectors: Record<string, Record<string, string>> = Object.create(
      null,
    )
    entries.forEach((entry, index) => {
      const alias = identifier(String(entry).trim())
      const operation = identifier(String(operations[index] ?? '').trim())
      const target = identifier(String(tools[index] ?? '').trim())
      connectors[alias] ??= Object.create(null)
      if (Object.hasOwn(connectors[alias], operation))
        throw new Error('DUPLICATE_BINDING')
      connectors[alias][operation] = target
    })
    if (entries.length) bindings.connectors = connectors
  }
  return bindings
}
