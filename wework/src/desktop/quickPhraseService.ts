import { defaultQuickPhrases, type QuickPhraseEntry } from './appPreferences'
import type { ServiceRequest } from './workbenchService'

const schema = {
  title: { type: 'string' },
  content: { type: 'string' },
  mode: { enum: ['normal', 'goal', 'plan'] },
  remove: { enum: [true], description: 'Use alone to delete an existing phrase.' },
}
function visible(phrase: QuickPhraseEntry) {
  if (phrase.steps)
    return {
      id: phrase.id,
      title: phrase.title,
      steps: phrase.steps.map(({ mode, content }) => ({ mode, content })),
    }
  const { id, title, content, mode } = phrase
  return { id, title, content, mode }
}
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384)
    throw new Error('Invalid phrase text')
  return value.trim()
}
function change(
  old: QuickPhraseEntry | undefined,
  id: string,
  patch: Record<string, unknown>
): QuickPhraseEntry | null {
  const fields = Object.keys(patch)
  if (old && patch.remove === true && fields.length === 1) return null
  if (!fields.length || fields.some(key => !['title', 'content', 'mode'].includes(key)))
    throw new Error('Invalid phrase field')
  const title = text(Object.hasOwn(patch, 'title') ? patch.title : old?.title)
  if (old?.steps) {
    if (fields.length !== 1 || fields[0] !== 'title')
      throw new Error('Cannot flatten a phrase group')
    return { ...old, title }
  }
  const content = old && !Object.hasOwn(patch, 'content') ? old.content : text(patch.content)
  const mode = Object.hasOwn(patch, 'mode') ? patch.mode : (old?.mode ?? 'normal')
  if (mode !== 'normal' && mode !== 'plan' && mode !== 'goal') throw new Error('Invalid mode')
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
  if (!target || target.startsWith('stash-')) throw new Error('Invalid phrase ID')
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
