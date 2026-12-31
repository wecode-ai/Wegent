// Closed, flat input schemas used by host-owned MCP tools.
type Field = (
  | { type: 'string'; pattern?: string; minLength?: number; maxLength?: number }
  | { type: 'integer'; minimum: number; maximum: number }
  | { enum: readonly string[] }
) & { description?: string }

type Schema = {
  properties: Record<string, Field>
  required?: readonly string[]
  additionalProperties: false
}

function expected(field: Field) {
  if ('enum' in field) return field.enum.join(' | ')
  if (field.type === 'integer') return `an integer from ${field.minimum} to ${field.maximum}`
  if (field.maxLength) return `a string of ${field.minLength ?? 0} to ${field.maxLength} characters`
  return field.pattern ? `a string matching ${field.pattern}` : 'a string'
}

function accepts(field: Field, value: unknown) {
  if ('enum' in field) return typeof value === 'string' && field.enum.includes(value)
  if (field.type === 'integer')
    return (
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= field.minimum &&
      value <= field.maximum
    )
  return (
    typeof value === 'string' &&
    value.length >= (field.minLength ?? 0) &&
    value.length <= (field.maxLength ?? Infinity) &&
    (!field.pattern || new RegExp(field.pattern).test(value))
  )
}

// Only report names and constraints from the trusted catalog, never caller-supplied keys or data.
export function toolArgumentError(schema: Schema, args: Record<string, unknown>) {
  for (const [name, field] of Object.entries(schema.properties)) {
    const present = Object.hasOwn(args, name)
    if (!present && !schema.required?.includes(name)) continue
    if (!present || !accepts(field, args[name]))
      return `arguments.${name} must be ${expected(field)}. ${field.description ?? ''}`.trimEnd()
  }
  if (Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) {
    const names = Object.keys(schema.properties)
    return names.length
      ? `Use only these arguments: ${names.join(', ')}.`
      : 'Pass {} without arguments.'
  }
}
