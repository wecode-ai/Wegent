import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const TIMING_HEADER = /^Wall time: \d+(?:\.\d+)? seconds\nOutput:(?:\n|$)/
const CODE_MODE_HEADER = /^Script completed[\s\S]*\nOutput:\n$/

export function isDetachedResponsesContext(item) {
  return (
    item?.type === 'message' &&
    item.role === 'user' &&
    item.content?.[0]?.type === 'input_text' &&
    item.content[0].text === '[tool_result without a matching tool_call]'
  )
}

export function modelToolOutputText(output) {
  if (typeof output === 'string')
    return output
      .replace(TIMING_HEADER, '')
      .replace(/^Script completed\nWall time [^\n]+\nOutput:\n*/, '')
  if (!Array.isArray(output)) return JSON.stringify(output)
  return output
    .filter(part => ['text', 'input_text'].includes(part?.type) && typeof part.text === 'string')
    .map(part => part.text.replace(TIMING_HEADER, ''))
    .filter(text => !CODE_MODE_HEADER.test(text))
    .join('\n')
}

export function modelRequestTexts(body, role) {
  const { input } = body
  if (typeof input === 'string') return !role || role === 'user' ? input : ''
  return (input ?? [])
    .filter(item => !role || item.role === role)
    .flatMap(item =>
      Array.isArray(item.content)
        ? item.content.map(part => part.text ?? '')
        : [item.output === undefined ? (item.content ?? '') : modelToolOutputText(item.output)]
    )
    .join('\n')
}

export function currentSavedAssistantInstructions(body) {
  const parts = [
    ...modelRequestTexts(body, 'developer').matchAll(
      /<wework\.stand-in\.instructions\.\d+>Current saved assistant instructions \(revision ([a-f\d]{64}), part (\d+)\)\.[^\n]*\n([\s\S]*?)<\/wework\.stand-in\.instructions\.\d+>/g
    ),
  ]
  const revision = parts.at(-1)?.[1]
  assert.ok(revision, 'The native model must receive a saved assistant instruction revision')
  // Native history can contain multiple turns with the same revision, including
  // earlier turns before a saved prompt was changed and restored.
  const current = new Map()
  for (const [, partRevision, index, content] of parts) {
    if (partRevision !== revision) continue
    const previous = current.get(Number(index))
    if (previous !== undefined) assert.equal(previous, content, 'Conflicting instruction parts')
    current.set(Number(index), content)
  }
  const instructions = [...current.keys()]
    .sort((a, b) => a - b)
    .map(part => current.get(part))
    .join('')
  assert.equal(
    createHash('sha256').update(instructions).digest('hex'),
    revision,
    'The native model must receive all bytes of the latest saved assistant instructions'
  )
  return instructions
}

export function readPreparedQuestionAttachmentPath(answers, filename) {
  const prefix = `- ${filename} (`
  const paths = answers
    .flatMap(answer => answer.split('\n'))
    .filter(line => line.startsWith(prefix))
    .map(line => line.match(/\): (.+)$/)?.[1])
    .filter(Boolean)
  assert.equal(paths.length, 1, `Expected one prepared question attachment: ${filename}`)
  return paths[0]
}
