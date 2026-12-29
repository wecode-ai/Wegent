export interface RuntimeConnectorTool {
  name: string
  app_slug: string
  raw_tool_name: string
  annotations?: { readOnlyHint?: boolean } | null
  risk_hints?: { destructive?: boolean; open_world?: boolean }
}

export function readOnlyConnectorTools(slug: string, tools: RuntimeConnectorTool[]) {
  const allowed = tools
    .filter(
      tool =>
        tool.app_slug === slug &&
        tool.annotations?.readOnlyHint === true &&
        tool.risk_hints?.destructive === false &&
        tool.risk_hints.open_world === false
    )
    .map(({ name, raw_tool_name }) => ({ name, raw_tool_name }))
  return allowed
}

/** Only unambiguous aliases from this run's approved catalog can be invoked. */
export function connectorNames(tools: Pick<RuntimeConnectorTool, 'name' | 'raw_tool_name'>[]) {
  const names = new Map<string, string | null>()
  for (const tool of tools) {
    for (const key of new Set([tool.name, tool.raw_tool_name])) {
      if (key) names.set(key, names.has(key) ? null : tool.name)
    }
  }
  return names
}

export function connectorValue(result: Record<string, unknown>) {
  if (result.isError || result.is_error) throw new Error('Connector read failed')
  return result.structuredContent ?? result.structured_content ?? result.content ?? result
}
