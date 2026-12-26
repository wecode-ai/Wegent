import { defaultQuickPhrases, type QuickPhraseEntry } from './appPreferences'
import {
  normalizeQuickPhraseStep,
  type QuickPhraseStep,
} from '@wegent/chat-core/composer-quick-phrases'
import { InvalidServiceInput, type ServiceRequest } from './workbenchService'

// A reference belongs only to this immutable snapshot. Never expose a path
// or use a position that can refer to another file after a concurrent edit.
const references = new WeakMap<QuickPhraseStep, string>()
function attachmentRef(step: QuickPhraseStep) {
  let ref = references.get(step)
  if (!ref) {
    ref = crypto.randomUUID()
    references.set(step, ref)
  }
  return ref
}

const schema = {
  title: { type: 'string' },
  content: { type: 'string' },
  mode: { enum: ['normal', 'goal', 'plan'] },
  steps: {
    type: 'array',
    minItems: 1,
    description:
      'Ordered group steps with content and mode. Preserve each attached step via its returned attachmentRef. Read again after a change.',
    items: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        mode: { enum: ['normal', 'goal', 'plan'] },
        attachmentRef: { type: 'string' },
      },
    },
  },
  remove: { enum: [true], description: 'Use alone to delete an existing phrase.' },
}
function visible(phrase: QuickPhraseEntry) {
  if (phrase.steps)
    return {
      id: phrase.id,
      title: phrase.title,
      steps: phrase.steps.map(step => ({
        mode: step.mode,
        content: step.content,
        ...(step.attachmentPaths?.length && { attachmentRef: attachmentRef(step) }),
      })),
    }
  const { id, title, content, mode } = phrase
  return { id, title, content, mode }
}
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384)
    throw new InvalidServiceInput('Invalid phrase text')
  return value.trim()
}
function groupSteps(
  input: unknown,
  previous: QuickPhraseStep[] = []
): [QuickPhraseStep, ...QuickPhraseStep[]] {
  if (!Array.isArray(input) || !input.length) throw new InvalidServiceInput('Empty group')
  const attached = new Map(
    previous.flatMap(step =>
      step.attachmentPaths?.length ? [[attachmentRef(step), step.attachmentPaths] as const] : []
    )
  )
  let remaining = 16384
  const steps = input.map(item => {
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).some(key => !['content', 'mode', 'attachmentRef'].includes(key))
    )
      throw new InvalidServiceInput('Invalid step fields')
    const attachmentPaths = attached.get(item.attachmentRef)
    if (Object.hasOwn(item, 'attachmentRef') && !attached.delete(item.attachmentRef))
      throw new InvalidServiceInput('Unknown attached step')
    const content = attachmentPaths && item.content === '' ? '' : text(item.content)
    remaining -= content.length
    if (remaining < 0) throw new InvalidServiceInput('Group text too long')
    const step = normalizeQuickPhraseStep({
      content,
      mode: item.mode,
      attachmentPaths,
    })
    if (!step) throw new InvalidServiceInput('Invalid step')
    return step
  })
  if (attached.size) throw new InvalidServiceInput('Missing attached step')
  return steps as [QuickPhraseStep, ...QuickPhraseStep[]]
}
function change(
  old: QuickPhraseEntry | undefined,
  id: string,
  patch: Record<string, unknown>
): QuickPhraseEntry | null {
  const fields = Object.keys(patch)
  if (old && patch.remove === true && fields.length === 1) return null
  if (!fields.length || fields.some(key => !['title', 'content', 'mode', 'steps'].includes(key)))
    throw new InvalidServiceInput('Invalid phrase field')
  const title = text(Object.hasOwn(patch, 'title') ? patch.title : old?.title)
  if (Object.hasOwn(patch, 'steps')) {
    if ((old && !old.steps) || fields.some(key => key !== 'title' && key !== 'steps'))
      throw new InvalidServiceInput('Mixed phrase types')
    return { ...old, id, title, steps: groupSteps(patch.steps, old?.steps) }
  }
  if (old?.steps) {
    if (fields.length !== 1 || fields[0] !== 'title')
      throw new InvalidServiceInput('Cannot flatten a phrase group')
    return { ...old, title }
  }
  const content = old && !Object.hasOwn(patch, 'content') ? old.content : text(patch.content)
  const mode = Object.hasOwn(patch, 'mode') ? patch.mode : (old?.mode ?? 'normal')
  if (mode !== 'normal' && mode !== 'plan' && mode !== 'goal')
    throw new InvalidServiceInput('Invalid mode')
  return { ...old, id, title, mode, content }
}

const index = new WeakMap<
  QuickPhraseEntry[],
  { named: QuickPhraseEntry[]; byId: Map<string, QuickPhraseEntry> }
>()
export function quickPhraseService(
  { target, offset = 0, patch }: ServiceRequest,
  quickPhrases: QuickPhraseEntry[]
) {
  let indexed = index.get(quickPhrases)
  if (!indexed) {
    const named = quickPhrases.filter(item => !item.id.startsWith('stash-'))
    indexed = { named, byId: new Map(named.map(item => [item.id, item])) }
    index.set(quickPhrases, indexed)
  }
  const { named, byId } = indexed
  if (!target && !patch) {
    const items = named.slice(offset, offset + 25).map(({ id, title }) => ({ id, title }))
    return {
      schema,
      settings: { items, nextOffset: offset + 25 < named.length ? offset + 25 : null },
    }
  }
  if (!target || target.startsWith('stash-')) throw new InvalidServiceInput('Invalid phrase ID')
  const current = byId.get(target)
  if (!patch)
    return { schema, settings: current ? visible(current) : { id: target, exists: false } }
  const changed = change(current, target, patch)
  return {
    schema,
    settings: changed ? visible(changed) : { id: target, exists: false },
    edit: { previous: current ?? null, next: changed, defaults: defaultQuickPhrases },
  }
}
